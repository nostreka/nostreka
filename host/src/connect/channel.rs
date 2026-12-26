// SPDX-License-Identifier: MPL-2.0
//! One end-to-end encrypted Connect v2 channel, as `encryptedChannel` in
//! `shared/channel.mjs`. Both peers derive directional AES-GCM keys from the
//! grant secret and their nonces. Messages travel in two ordered lanes with
//! credit windows, over the relay or a WebRTC data channel, and the same
//! authenticated bytes can move between paths within one generation.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use futures_util::future::BoxFuture;
use hkdf::Hkdf;
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::sync::{Notify, mpsc, oneshot};

use super::direct::{DirectEvent, DirectPath};
use super::{decode, encode, now_ms};

const CHUNK: usize = 12 * 1024;
const MAX_MESSAGE: usize = 75 * 1024 * 1024;
const MAX_BINARY: usize = 48 * 1024;
const MAX_NAME: usize = 512;
const WINDOW: usize = 8;
// A model's answer is many small frames. Let more of them travel at once, but no
// more bytes than eight full ones, or input would wait behind them on a slow link.
const SMALL_WINDOW: usize = 32;
const WINDOW_BYTES: usize = WINDOW * CHUNK;
// Match the optional Browser receive window in shared/channel.mjs. Only the
// device receives images. The broker keeps the default until we opt in.
const IMAGE_WINDOW: usize = 64;
const MAX_PENDING_BYTES: usize = 512 * 1024;
const MAX_PENDING_FRAMES: usize = 128;
const MAX_DELAY: Duration = Duration::from_secs(8);

/// The control socket's side of a channel: `link` in `shared/control.mjs`.
pub trait Link: Send + Sync {
    /// The control socket is up and, for an operator, the lease is fresh.
    fn alive(&self) -> bool;
    /// Close this channel on control. The control socket then calls `finish`.
    fn stop(&self, code: u16, reason: Option<&str>, retry_at: Option<i64>);
    /// Send an encrypted signal through the control socket.
    fn signal(&self, data: String);
    /// Send an encrypted frame through the relay.
    fn forward(&self, packet: Arc<Vec<u8>>);
    /// Ask for (or release) a relay binding.
    fn use_relay(&self, want: bool);
}

/// The ID that orders an RPC's messages across lanes: `value.request ?? value.id`
/// for JSON and the frame ID for binary. JavaScript keys `undefined` too.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum MessageId {
    None,
    Num(i64),
    Str(String),
}

impl MessageId {
    pub fn of(value: &Value) -> Self {
        let id = match value.get("request") {
            Some(v) if !v.is_null() => v,
            _ => value.get("id").unwrap_or(&Value::Null),
        };
        Self::from_value(id).unwrap_or(Self::None)
    }

    /// A binary frame ID: a string or a safe integer.
    pub fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::String(s) => Some(Self::Str(s.clone())),
            Value::Number(n) => {
                let v = n.as_i64()?;
                (v.unsigned_abs() <= (1 << 53) - 1 && n.is_i64() && !n.is_f64()).then_some(Self::Num(v))
            }
            _ => None,
        }
    }

    pub fn to_value(&self) -> Value {
        match self {
            Self::None => Value::Null,
            Self::Num(n) => json!(n),
            Self::Str(s) => json!(s),
        }
    }
}

/// What a channel reports to the code that serves it.
pub enum ChannelEvent {
    /// Both peers proved the keys. Reply `true` once handlers are ready; on the
    /// host side no message is delivered before that reply.
    Open(oneshot::Sender<bool>),
    Message(Value),
    /// One binary frame. Reply once it is consumed; that holds the window.
    Binary(MessageId, Vec<u8>, oneshot::Sender<()>),
    Path(&'static str),
    Closed { code: u16, reason: Option<String>, retry_at: Option<i64> },
}

/// What the channel needs from its grant.
#[derive(Clone)]
pub struct ChannelRoute {
    pub id: String,
    pub host: String,
    pub device: String,
    pub service: String,
    pub secret: String,
    /// True on the host side.
    pub host_side: bool,
    pub stun: Option<String>,
    /// A short navigation request skips WebRTC while the relay works.
    pub brief: bool,
    /// Whether this end can use WebRTC at all.
    pub direct: bool,
    /// The grant's current deadline. An unauthorized directory reports 0.
    pub expires: Arc<dyn Fn() -> Option<i64> + Send + Sync>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum PathKind {
    Direct,
    Relay,
}

/// Set once; any number of waiters.
struct Done {
    flag: AtomicBool,
    notify: Notify,
}

impl Done {
    fn new() -> Arc<Self> {
        Arc::new(Self { flag: AtomicBool::new(false), notify: Notify::new() })
    }

    fn set(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn is_set(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    async fn wait(&self) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_set() {
                return;
            }
            notified.await;
        }
    }
}

/// The outcome of one `send`, shared by its caller and a later message with the same ID.
struct Sent {
    lane: usize,
    binary: bool,
    result: Mutex<Option<Option<Arc<Done>>>>,
    ready: Done,
}

impl Sent {
    fn finish(&self, last: Option<Arc<Done>>) {
        *self.result.lock().unwrap() = Some(last);
        self.ready.set();
    }

    async fn wait(&self) -> Option<Arc<Done>> {
        self.ready.wait().await;
        self.result.lock().unwrap().clone().flatten()
    }
}

struct WindowItem {
    packet: Arc<Vec<u8>>,
    at: Instant,
    last: Instant,
    retries: u32,
    done: Arc<Done>,
}

struct Lane {
    sent: u32,
    incoming: u32,
    window: BTreeMap<u32, WindowItem>,
    buffered: BTreeMap<u32, (u8, Vec<u8>)>,
    parts: Vec<Vec<u8>>,
    size: usize,
    unacked: u32,
    /// When an ACK last moved this lane's window.
    progress: Option<Instant>,
    /// The retransmission delay, adapted from unambiguous round trips.
    delay: Duration,
}

impl Default for Lane {
    fn default() -> Self {
        Self {
            sent: 0,
            incoming: 0,
            window: BTreeMap::new(),
            buffered: BTreeMap::new(),
            parts: Vec::new(),
            size: 0,
            unacked: 0,
            progress: None,
            delay: Duration::from_millis(1000),
        }
    }
}

struct WriteJob {
    lane: usize,
    binary: bool,
    bytes: Vec<u8>,
    /// Binary frames only: the JSON-encoded frame ID.
    name: Vec<u8>,
    reply: oneshot::Sender<Option<Arc<Done>>>,
}

enum Control {
    Connected(u32, String, bool),
    Signaled(String),
}

struct State {
    closed: bool,
    ready: bool,
    relayed: bool,
    limited_until: i64,
    path: Option<PathKind>,
    link_id: u32,
    /// Connect holds the channel while its recipient changes connections.
    resumes: bool,
    /// How many messages the peer takes ahead of the oldest unacknowledged one.
    message_window: usize,
    /// Whether the peer accepts multi-chunk JSON messages on lane 1.
    bulk_messages: bool,
    counter: u64,
    signal_number: u32,
    last_signal: u32,
    keys: Option<(Aes256Gcm, Aes256Gcm)>,
    local_expiry: i64,
    lanes: [Lane; 2],
    barriers: HashMap<MessageId, Arc<Sent>>,
    queued_bytes: usize,
    pending_bytes: usize,
    pending_frames: usize,
    binary_active: usize,
    ack_scheduled: bool,
    brief: bool,
    started: Instant,
    retry_at: Option<Instant>,
}

struct Inner {
    route: ChannelRoute,
    nonce: String,
    link: Arc<dyn Link>,
    state: Mutex<State>,
    events: mpsc::UnboundedSender<ChannelEvent>,
    confirmed: Done,
    stopped: Done,
    direct: Option<DirectPath>,
    writers: [mpsc::UnboundedSender<WriteJob>; 2],
    incoming: mpsc::UnboundedSender<Vec<u8>>,
    deliver: [Notify; 2],
    control: mpsc::UnboundedSender<Control>,
}

/// The control socket's handle: what `link.connected`, `link.signaled`,
/// `link.receive`, `link.relayed`, `link.limited` and `link.finish` do in JS.
#[derive(Clone)]
pub struct Channel(Arc<Inner>);

#[derive(Debug)]
pub struct Disconnected;

impl std::fmt::Display for Disconnected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Disconnected.")
    }
}

impl std::error::Error for Disconnected {}

impl Channel {
    /// Create the channel for one link. `nonce` is the link's own nonce, sent on control.
    pub fn new(
        route: ChannelRoute,
        nonce: String,
        link: Arc<dyn Link>,
        events: mpsc::UnboundedSender<ChannelEvent>,
    ) -> Self {
        let (direct_tx, direct_rx) = mpsc::unbounded_channel();
        let direct = route
            .direct
            .then(|| DirectPath::new(!route.host_side, route.stun.clone(), direct_tx));
        let (w0, r0) = mpsc::unbounded_channel();
        let (w1, r1) = mpsc::unbounded_channel();
        let (incoming, incoming_rx) = mpsc::unbounded_channel();
        let (control, control_rx) = mpsc::unbounded_channel();
        let brief = route.brief;
        let inner = Arc::new(Inner {
            route,
            nonce,
            link,
            state: Mutex::new(State {
                closed: false,
                ready: false,
                relayed: false,
                limited_until: 0,
                path: None,
                link_id: 0,
                resumes: false,
                message_window: WINDOW,
                bulk_messages: false,
                counter: 0,
                signal_number: 0,
                last_signal: 0,
                keys: None,
                local_expiry: i64::MAX,
                lanes: Default::default(),
                barriers: HashMap::new(),
                queued_bytes: 0,
                pending_bytes: 0,
                pending_frames: 0,
                binary_active: 0,
                ack_scheduled: false,
                brief,
                started: Instant::now(),
                retry_at: None,
            }),
            events,
            confirmed: Done { flag: AtomicBool::new(false), notify: Notify::new() },
            stopped: Done { flag: AtomicBool::new(false), notify: Notify::new() },
            direct,
            writers: [w0, w1],
            incoming,
            deliver: [Notify::new(), Notify::new()],
            control,
        });
        let channel = Self(inner);
        tokio::spawn(channel.clone().write_lane(r0));
        tokio::spawn(channel.clone().write_lane(r1));
        tokio::spawn(channel.clone().read_packets(incoming_rx));
        tokio::spawn(channel.clone().deliver_lane(0));
        tokio::spawn(channel.clone().deliver_lane(1));
        tokio::spawn(channel.clone().handle_control(control_rx));
        tokio::spawn(channel.clone().direct_events(direct_rx));
        tokio::spawn(channel.clone().tick());
        channel
    }

    // ---- Application side ------------------------------------------------

    /// Whether two handles are the same channel.
    pub fn same(&self, other: &Channel) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    /// `channel.active`.
    pub fn active(&self) -> bool {
        self.live()
    }

    pub fn path(&self) -> Option<&'static str> {
        match self.0.state.lock().unwrap().path {
            Some(PathKind::Direct) => Some("direct"),
            Some(PathKind::Relay) => Some("relay"),
            None => None,
        }
    }

    /// `channel.expires = value`: the served session's own deadline.
    pub fn set_expires(&self, value: i64) {
        self.0.state.lock().unwrap().local_expiry = value;
    }

    /// `channel.relayOnly(value)`.
    pub fn relay_only(&self, value: bool) {
        if let Some(direct) = &self.0.direct {
            direct.only_relay(value);
        }
    }

    /// `channel.close()`.
    pub fn close(&self) {
        self.0.link.stop(4000, None, None);
    }

    /// `channel.send(value)`: resolves once the message is in the window.
    /// The message takes its place in order when this is called, not when polled.
    pub fn send(&self, value: &Value) -> BoxFuture<'static, Result<(), Disconnected>> {
        let Ok(bytes) = serde_json::to_vec(value) else { return Box::pin(async { Err(Disconnected) }) };
        if bytes.len() > MAX_MESSAGE {
            return Box::pin(async { Err(Disconnected) });
        }
        let abort = value.get("abort") == Some(&Value::Bool(true));
        self.send_lane(false, MessageId::of(value), bytes, abort)
    }

    /// `channel.sendBinary(id, bytes)`, ordered like `send`.
    pub fn send_binary(&self, id: MessageId, bytes: Vec<u8>) -> BoxFuture<'static, Result<(), Disconnected>> {
        if bytes.is_empty() || bytes.len() > MAX_BINARY || id == MessageId::None {
            return Box::pin(async { Err(Disconnected) });
        }
        self.send_lane(true, id, bytes, false)
    }

    // ---- Control side ----------------------------------------------------

    /// `link.live`.
    pub fn live(&self) -> bool {
        let state = self.0.state.lock().unwrap();
        self.live_locked(&state)
    }

    /// `link.connected(nonce)` with the channel ID control assigned.
    pub fn connected(&self, link_id: u32, peer_nonce: String, resumes: bool) {
        let _ = self.0.control.send(Control::Connected(link_id, peer_nonce, resumes));
    }

    /// `link.signaled(data)`.
    pub fn signaled(&self, data: String) {
        let _ = self.0.control.send(Control::Signaled(data));
    }

    fn receives_images(&self) -> bool {
        !self.0.route.host_side && self.0.route.service == "browser"
    }

    /// `link.receive(packet)`: one frame from the relay or the direct path.
    pub fn receive(&self, packet: Vec<u8>) {
        let mut state = self.0.state.lock().unwrap();
        let pending_limit = if self.receives_images() { 1024 * 1024 } else { MAX_PENDING_BYTES };
        if !self.live_locked(&state)
            || state.pending_bytes + packet.len() > pending_limit
            || state.pending_frames >= MAX_PENDING_FRAMES
        {
            drop(state);
            return self.0.link.stop(4000, None, None);
        }
        state.pending_bytes += packet.len();
        state.pending_frames += 1;
        drop(state);
        let _ = self.0.incoming.send(packet);
    }

    /// `link.relayed(value)`.
    pub fn relayed(&self, value: bool) {
        let mut state = self.0.state.lock().unwrap();
        state.relayed = value;
        if state.path != Some(PathKind::Direct) {
            self.switch_to(&mut state, value.then_some(PathKind::Relay));
        }
    }

    /// `link.limited(retryAt)`: the relay refused this channel until then.
    pub fn limited(&self, retry_at: i64) {
        let mut state = self.0.state.lock().unwrap();
        state.limited_until = retry_at;
        state.relayed = false;
        if state.path == Some(PathKind::Direct) {
            return;
        }
        self.switch_to(&mut state, None);
        state.brief = false;
        drop(state);
        if let Some(direct) = &self.0.direct {
            direct.start();
        }
        self.wait_for_direct();
    }

    /// `link.finish(code, reason, retryAt)`.
    pub fn finish(&self, code: u16, reason: Option<String>, retry_at: Option<i64>) {
        let mut state = self.0.state.lock().unwrap();
        if state.closed {
            return;
        }
        state.closed = true;
        for lane in &mut state.lanes {
            for item in lane.window.values() {
                item.done.set();
            }
            lane.window.clear();
            lane.buffered.clear();
            lane.parts.clear();
            lane.size = 0;
        }
        state.barriers.clear();
        state.binary_active = 0;
        drop(state);
        self.0.confirmed.set();
        self.0.stopped.set();
        for notify in &self.0.deliver {
            notify.notify_one();
        }
        if let Some(direct) = &self.0.direct {
            direct.close();
        }
        let _ = self.0.events.send(ChannelEvent::Closed { code, reason, retry_at });
    }

    /// The link's own nonce.
    pub fn nonce(&self) -> &str {
        &self.0.nonce
    }

    // ---- Internals -------------------------------------------------------

    fn live_locked(&self, state: &State) -> bool {
        let now = now_ms();
        !state.closed
            && self.0.link.alive()
            && now < state.local_expiry
            && (self.0.route.expires)().is_none_or(|expires| expires > now)
    }

    fn check(&self) -> Result<(), Disconnected> {
        if self.live() { Ok(()) } else { Err(Disconnected) }
    }

    fn derive(&self, link_id: u32, peer_nonce: &str) -> Result<(Aes256Gcm, Aes256Gcm), Disconnected> {
        let route = &self.0.route;
        let own = &self.0.nonce;
        let peer_bytes = decode(peer_nonce).filter(|_| super::valid_id(peer_nonce)).ok_or(Disconnected)?;
        if peer_bytes.len() != 32 || peer_nonce == own {
            return Err(Disconnected);
        }
        let secret = decode(&route.secret).ok_or(Disconnected)?;
        let salt = decode(&route.id).ok_or(Disconnected)?;
        let (first, second) = if route.host_side { (own.as_str(), peer_nonce) } else { (peer_nonce, own.as_str()) };
        let side = if route.host_side { "host" } else { "device" };
        let other = if route.host_side { "device" } else { "host" };
        let hk = Hkdf::<Sha256>::new(Some(&salt), &secret);
        let key = |sender: &str| -> Result<Aes256Gcm, Disconnected> {
            let info = serde_json::to_vec(&json!([
                "nostreka/2", "binary", link_id, route.id, route.host, route.device, route.service,
                first, second, sender
            ]))
            .map_err(|_| Disconnected)?;
            let mut okm = [0u8; 32];
            hk.expand(&info, &mut okm).map_err(|_| Disconnected)?;
            Aes256Gcm::new_from_slice(&okm).map_err(|_| Disconnected)
        };
        Ok((key(side)?, key(other)?))
    }

    /// The five public bytes are the channel and class. Every encryption under
    /// a directional key consumes a fresh IV, including signals and ACKs.
    fn pack(&self, state: &mut State, priority: u8, kind: u8, n: u32, bytes: &[u8]) -> Result<Vec<u8>, Disconnected> {
        if !self.live_locked(state) {
            return Err(Disconnected);
        }
        state.counter += 1;
        if state.counter > 0xffff_ffff {
            return Err(Disconnected);
        }
        let mut header = [0u8; 17];
        header[0..4].copy_from_slice(&state.link_id.to_be_bytes());
        header[4] = priority;
        header[13..17].copy_from_slice(&(state.counter as u32).to_be_bytes());
        let mut plain = Vec::with_capacity(5 + bytes.len());
        plain.push(kind);
        plain.extend_from_slice(&n.to_be_bytes());
        plain.extend_from_slice(bytes);
        let (encrypt, _) = state.keys.as_ref().ok_or(Disconnected)?;
        let sealed = encrypt
            .encrypt(Nonce::from_slice(&header[5..17]), Payload { msg: &plain, aad: &header[0..5] })
            .map_err(|_| Disconnected)?;
        let mut packet = Vec::with_capacity(17 + sealed.len());
        packet.extend_from_slice(&header);
        packet.extend_from_slice(&sealed);
        Ok(packet)
    }

    fn unpack(&self, state: &State, packet: &[u8]) -> Result<(u8, u32, Vec<u8>), Disconnected> {
        if !self.live_locked(state)
            || packet.len() < 38
            || packet.len() > 65536
            || u32::from_be_bytes(packet[0..4].try_into().unwrap()) != state.link_id
        {
            return Err(Disconnected);
        }
        let (_, decrypt) = state.keys.as_ref().ok_or(Disconnected)?;
        let plain = decrypt
            .decrypt(Nonce::from_slice(&packet[5..17]), Payload { msg: &packet[17..], aad: &packet[0..5] })
            .map_err(|_| Disconnected)?;
        if plain.len() < 5 {
            return Err(Disconnected);
        }
        let n = u32::from_be_bytes(plain[1..5].try_into().unwrap());
        Ok((plain[0], n, plain[5..].to_vec()))
    }

    fn signal(&self, message: &Value) {
        let mut state = self.0.state.lock().unwrap();
        state.signal_number += 1;
        let n = state.signal_number;
        let bytes = serde_json::to_vec(message).unwrap_or_default();
        match self.pack(&mut state, 2, 0, n, &bytes) {
            Ok(packet) => {
                drop(state);
                self.0.link.signal(encode(&packet));
            }
            Err(_) => {
                drop(state);
                self.0.link.stop(4000, None, None);
            }
        }
    }

    fn send_frame(&self, state: &State, packet: &Arc<Vec<u8>>) {
        if !self.live_locked(state) {
            return self.0.link.stop(4000, None, None);
        }
        if state.path == Some(PathKind::Direct)
            && let Some(direct) = &self.0.direct
            && direct.send(packet)
        {
            return;
        }
        if state.path == Some(PathKind::Relay) && state.relayed {
            self.0.link.forward(packet.clone());
        }
    }

    fn switch_to(&self, state: &mut State, next: Option<PathKind>) {
        if state.path == next || !self.live_locked(state) {
            return;
        }
        state.path = next;
        let Some(next) = next else { return };
        // The same ciphertext can move between paths only within this generation.
        let now = Instant::now();
        let mut resend = Vec::new();
        let resumes = state.resumes;
        for lane in &mut state.lanes {
            lane.delay = Duration::from_millis(1000);
            if resumes {
                lane.progress = Some(now);
            }
            for item in lane.window.values_mut() {
                item.last = now;
                item.retries = 0;
                resend.push(item.packet.clone());
            }
        }
        for packet in &resend {
            self.send_frame(state, packet);
        }
        let _ = self.0.events.send(ChannelEvent::Path(match next {
            PathKind::Direct => "direct",
            PathKind::Relay => "relay",
        }));
    }

    fn wait_for_direct(&self) {
        let mut state = self.0.state.lock().unwrap();
        let delay = if self.0.direct.is_some() {
            (state.limited_until - now_ms()).clamp(0, 12_000) as u64
        } else {
            0
        };
        state.retry_at = Some(Instant::now() + Duration::from_millis(delay));
    }

    fn send_lane(&self, binary: bool, id: MessageId, bytes: Vec<u8>, abort: bool) -> BoxFuture<'static, Result<(), Disconnected>> {
        let channel = self.clone();
        let len = bytes.len();
        let mut state = self.0.state.lock().unwrap();
        let rejected = !state.ready
            || !self.live_locked(&state)
            || state.queued_bytes + len > MAX_MESSAGE
            || state.barriers.len() > 1024;
        if rejected {
            // A refused message leaves the channel and its other messages alone.
            return Box::pin(async { Err(Disconnected) });
        }
        let previous = state.barriers.get(&id).cloned();
        // Multi-chunk host responses use the bulk lane so small messages overtake them on a slow link.
        // Keep same-id follow-ups on lane 1 to avoid lane-switch round trips, and fall back to lane 0
        // while binary frames are active on lane 1 so a slow reader never stalls JSON.
        let bulk = !binary
            && !abort
            && self.0.route.host_side
            && state.bulk_messages
            && state.binary_active == 0
            && (len > CHUNK || previous.as_ref().is_some_and(|p| p.lane == 1 && !p.binary));
        let lane = usize::from(binary || bulk);
        let entry = Arc::new(Sent { lane, binary, result: Mutex::new(None), ready: Done { flag: AtomicBool::new(false), notify: Notify::new() } });
        state.queued_bytes += len;
        if binary {
            state.binary_active += 1;
        }
        state.barriers.insert(id.clone(), entry.clone());
        drop(state);
        let name = if binary { serde_json::to_vec(&id.to_value()).unwrap_or_default() } else { Vec::new() };
        let (reply, written) = oneshot::channel();
        let job = WriteJob { lane, binary, bytes, name, reply };
        {
            match previous.filter(|_| !abort) {
                // When the same RPC switches lanes, wait for its metadata or last body
                // chunk to be consumed. A cancellation must still reach a blocked writer.
                Some(previous) => {
                    let writer = self.0.writers[lane].clone();
                    let waiter = self.clone();
                    tokio::spawn(async move {
                        let last = previous.wait().await;
                        if previous.lane != lane
                            && let Some(last) = last
                        {
                            last.wait().await;
                        }
                        if waiter.check().is_ok() {
                            let _ = writer.send(job);
                        }
                    });
                }
                None => {
                    let _ = self.0.writers[lane].send(job);
                }
            }
        }
        let task_entry = entry.clone();
        let completion = tokio::spawn(async move {
            let last = written.await.ok().flatten();
            {
                let mut state = channel.0.state.lock().unwrap();
                state.queued_bytes = state.queued_bytes.saturating_sub(len);
            }
            task_entry.finish(last.clone());
            match last {
                Some(last) => {
                    let channel = channel.clone();
                    tokio::spawn(async move {
                        last.wait().await;
                        let mut state = channel.0.state.lock().unwrap();
                        if state.barriers.get(&id).is_some_and(|e| Arc::ptr_eq(e, &task_entry)) {
                            state.barriers.remove(&id);
                        }
                        if binary {
                            state.binary_active = state.binary_active.saturating_sub(1);
                        }
                    });
                    true
                }
                None => {
                    if binary {
                        let mut state = channel.0.state.lock().unwrap();
                        state.binary_active = state.binary_active.saturating_sub(1);
                    }
                    channel.0.link.stop(4000, None, None);
                    false
                }
            }
        });
        Box::pin(async move {
            match completion.await {
                Ok(true) => Ok(()),
                _ => Err(Disconnected),
            }
        })
    }

    /// One writer per lane keeps its messages in order.
    async fn write_lane(self, mut jobs: mpsc::UnboundedReceiver<WriteJob>) {
        loop {
            let job = tokio::select! {
                job = jobs.recv() => match job { Some(job) => job, None => return },
                _ = self.0.stopped.wait() => return,
            };
            let result = tokio::select! {
                result = self.write(&job) => result,
                _ = self.0.stopped.wait() => None,
            };
            let failed = result.is_none();
            let _ = job.reply.send(result);
            if failed {
                self.0.link.stop(4000, None, None);
            }
        }
    }

    async fn write(&self, job: &WriteJob) -> Option<Arc<Done>> {
        if job.binary && job.name.len() > MAX_NAME {
            return None;
        }
        let mut last = None;
        let pieces = job.bytes.len().div_ceil(CHUNK).max(1);
        for index in 0..pieces {
            let piece = &job.bytes[index * CHUNK..((index + 1) * CHUNK).min(job.bytes.len())];
            let (kind, payload) = if !job.binary {
                (if index + 1 == pieces { 2 } else { 1 }, piece.to_vec())
            } else {
                let mut payload = Vec::with_capacity(2 + job.name.len() + piece.len());
                payload.extend_from_slice(&(job.name.len() as u16).to_be_bytes());
                payload.extend_from_slice(&job.name);
                payload.extend_from_slice(piece);
                (4, payload)
            };
            last = Some(self.transmit(job.lane, kind, &payload).await.ok()?);
        }
        last
    }

    async fn transmit(&self, lane: usize, kind: u8, bytes: &[u8]) -> Result<Arc<Done>, Disconnected> {
        loop {
            let oldest = {
                let state = self.0.state.lock().unwrap();
                let window = &state.lanes[lane].window;
                let bytes = || window.values().map(|item| item.packet.len()).sum::<usize>();
                if window.len() < WINDOW || lane == 0 && window.len() < state.message_window && bytes() < WINDOW_BYTES {
                    break;
                }
                state.lanes[lane].window.values().next().unwrap().done.clone()
            };
            oldest.wait().await;
            self.check()?;
        }
        let mut state = self.0.state.lock().unwrap();
        state.lanes[lane].sent += 1;
        let n = state.lanes[lane].sent;
        let packet = Arc::new(self.pack(&mut state, lane as u8, kind, n, bytes)?);
        let at = Instant::now();
        let done = Done::new();
        state.lanes[lane].window.insert(n, WindowItem { packet: packet.clone(), at, last: at, retries: 0, done: done.clone() });
        self.send_frame(&state, &packet);
        Ok(done)
    }

    fn ack(&self, state: &mut State, lane: usize) {
        let n = state.lanes[lane].incoming;
        state.lanes[lane].unacked = 0;
        match self.pack(state, 0, 3, n, &[lane as u8]) {
            Ok(packet) => self.send_frame(state, &Arc::new(packet)),
            Err(_) => self.0.link.stop(4000, None, None),
        }
    }

    fn accept_ack(&self, state: &mut State, n: u32, lane: u8) -> Result<(), Disconnected> {
        let lane = state.lanes.get_mut(lane as usize).ok_or(Disconnected)?;
        if n > lane.sent {
            return Err(Disconnected);
        }
        let Some(latest) = lane.window.get(&n) else { return Ok(()) };
        let now = Instant::now();
        // Sample one unambiguous round trip per cumulative ACK. Adapt quickly
        // to queueing and decay gradually as the path clears.
        if latest.retries == 0 && latest.at == latest.last {
            let sample = now.duration_since(latest.at).mul_f64(1.5);
            lane.delay = sample.max(lane.delay.mul_f64(0.875)).clamp(Duration::from_millis(1000), MAX_DELAY);
        } else {
            // A link slower than the delay would otherwise repeat every frame and never be measured.
            lane.delay = lane.delay.mul_f64(1.5).min(MAX_DELAY);
        }
        lane.progress = Some(now);
        let acknowledged: Vec<u32> = lane.window.range(..=n).map(|(k, _)| *k).collect();
        for k in acknowledged {
            if let Some(item) = lane.window.remove(&k) {
                item.done.set();
            }
        }
        Ok(())
    }

    async fn read_packets(self, mut packets: mpsc::UnboundedReceiver<Vec<u8>>) {
        loop {
            let packet = tokio::select! {
                packet = packets.recv() => match packet { Some(packet) => packet, None => return },
                _ = self.0.stopped.wait() => return,
            };
            self.0.confirmed.wait().await;
            let ok = self.accept(&packet).is_ok();
            {
                let mut state = self.0.state.lock().unwrap();
                state.pending_bytes = state.pending_bytes.saturating_sub(packet.len());
                state.pending_frames = state.pending_frames.saturating_sub(1);
            }
            if !ok {
                self.0.link.stop(4000, None, None);
            }
        }
    }

    fn accept(&self, packet: &[u8]) -> Result<(), Disconnected> {
        let mut state = self.0.state.lock().unwrap();
        let (kind, n, bytes) = self.unpack(&state, packet)?;
        let lane = packet[4] as usize;
        if lane > 1 {
            return Err(Disconnected);
        }
        if kind == 3 && lane == 0 && bytes.len() == 1 {
            return self.accept_ack(&mut state, n, bytes[0]);
        }
        let incoming = state.lanes[lane].incoming;
        let window = match lane {
            0 => SMALL_WINDOW,
            _ if self.receives_images() => IMAGE_WINDOW,
            _ => WINDOW,
        };
        let valid = if lane == 1 { matches!(kind, 1 | 2 | 4) } else { matches!(kind, 1 | 2) };
        if !valid || n == 0 || n as u64 > incoming as u64 + window as u64 {
            return Err(Disconnected);
        }
        if n <= incoming {
            self.ack(&mut state, lane);
            return Ok(());
        }
        state.lanes[lane].buffered.entry(n).or_insert((kind, bytes));
        drop(state);
        self.0.deliver[lane].notify_one();
        Ok(())
    }

    /// Delivers one lane in order. A blocked file reader holds only its own lane.
    async fn deliver_lane(self, lane: usize) {
        loop {
            tokio::select! {
                _ = self.0.deliver[lane].notified() => {}
                _ = self.0.stopped.wait() => return,
            }
            loop {
                // The frame stays buffered until it is delivered, so a retransmission
                // arriving meanwhile is recognized as a duplicate.
                let (n, next) = {
                    let state = self.0.state.lock().unwrap();
                    if state.closed {
                        return;
                    }
                    let n = state.lanes[lane].incoming + 1;
                    (n, state.lanes[lane].buffered.get(&n).cloned())
                };
                let Some((kind, bytes)) = next else { break };
                if self.deliver(lane, kind, bytes).await.is_err() || self.check().is_err() {
                    return self.0.link.stop(4000, None, None);
                }
                let mut state = self.0.state.lock().unwrap();
                state.lanes[lane].buffered.remove(&n);
                state.lanes[lane].incoming += 1;
                state.lanes[lane].unacked += 1;
                if kind == 2 || state.lanes[lane].unacked >= 4 {
                    self.ack(&mut state, lane);
                } else {
                    // The next write may block on a different file's reader.
                    drop(state);
                    self.schedule_ack();
                }
            }
        }
    }

    fn schedule_ack(&self) {
        let mut state = self.0.state.lock().unwrap();
        if state.ack_scheduled || state.lanes.iter().all(|lane| lane.unacked == 0) {
            return;
        }
        state.ack_scheduled = true;
        drop(state);
        let channel = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(8)).await;
            let mut state = channel.0.state.lock().unwrap();
            state.ack_scheduled = false;
            for lane in 0..2 {
                if state.lanes[lane].unacked > 0 && !state.closed {
                    channel.ack(&mut state, lane);
                }
            }
        });
    }

    async fn deliver(&self, lane: usize, kind: u8, bytes: Vec<u8>) -> Result<(), Disconnected> {
        self.check()?;
        if kind == 4 {
            if !self.0.state.lock().unwrap().lanes[lane].parts.is_empty() {
                return Err(Disconnected);
            }
            if bytes.len() < 2 {
                return Err(Disconnected);
            }
            let length = u16::from_be_bytes([bytes[0], bytes[1]]) as usize;
            if length == 0 || length > MAX_NAME || length + 2 >= bytes.len() {
                return Err(Disconnected);
            }
            let id: Value = serde_json::from_slice(&bytes[2..2 + length]).map_err(|_| Disconnected)?;
            let id = MessageId::from_value(&id).ok_or(Disconnected)?;
            let (done, consumed) = oneshot::channel();
            self.0
                .events
                .send(ChannelEvent::Binary(id, bytes[2 + length..].to_vec(), done))
                .map_err(|_| Disconnected)?;
            tokio::select! {
                _ = consumed => Ok(()),
                _ = self.0.stopped.wait() => Err(Disconnected),
            }
        } else {
            let mut state = self.0.state.lock().unwrap();
            let lane = &mut state.lanes[lane];
            lane.size += bytes.len();
            if bytes.is_empty() || lane.size > MAX_MESSAGE {
                return Err(Disconnected);
            }
            lane.parts.push(bytes);
            if kind != 2 {
                return Ok(());
            }
            let parts = std::mem::take(&mut lane.parts);
            lane.size = 0;
            drop(state);
            let full = parts.concat();
            let text = std::str::from_utf8(&full).map_err(|_| Disconnected)?;
            let value: Value = serde_json::from_str(text).map_err(|_| Disconnected)?;
            self.0.events.send(ChannelEvent::Message(value)).map_err(|_| Disconnected)
        }
    }

    /// Key confirmation and WebRTC descriptions, strictly in order.
    async fn handle_control(self, mut messages: mpsc::UnboundedReceiver<Control>) {
        loop {
            let message = tokio::select! {
                message = messages.recv() => match message { Some(message) => message, None => return },
                _ = self.0.stopped.wait() => return,
            };
            let result = match message {
                Control::Connected(link_id, nonce, resumes) => self.on_connected(link_id, &nonce, resumes),
                Control::Signaled(data) => self.on_signaled(&data).await,
            };
            if result.is_err() {
                self.0.link.stop(4000, None, None);
            }
        }
    }

    fn on_connected(&self, link_id: u32, peer_nonce: &str, resumes: bool) -> Result<(), Disconnected> {
        let keys = self.derive(link_id, peer_nonce)?;
        {
            let mut state = self.0.state.lock().unwrap();
            state.link_id = link_id;
            state.resumes = resumes;
            state.keys = Some(keys);
        }
        let side = if self.0.route.host_side { "host" } else { "device" };
        let mut hello = json!({ "hello": side, "window": SMALL_WINDOW, "bulk": true });
        if self.receives_images() {
            hello["imageWindow"] = json!(IMAGE_WINDOW);
        }
        self.signal(&hello);
        Ok(())
    }

    async fn on_signaled(&self, data: &str) -> Result<(), Disconnected> {
        let packet = decode(data).ok_or(Disconnected)?;
        let (message, ready) = {
            let mut state = self.0.state.lock().unwrap();
            let (kind, n, bytes) = self.unpack(&state, &packet)?;
            // A description can be lost with the socket that carried it. Never accept an old one.
            let next = if state.resumes { n > state.last_signal } else { n == state.last_signal + 1 };
            if packet[4] != 2 || kind != 0 || !next {
                return Err(Disconnected);
            }
            state.last_signal = n;
            let message: Value = serde_json::from_slice(&bytes).map_err(|_| Disconnected)?;
            (message, state.ready)
        };
        if ready {
            if let Some(direct) = &self.0.direct {
                direct.description(message);
            }
            return Ok(());
        }
        let expected = if self.0.route.host_side { "device" } else { "host" };
        if message.get("hello").and_then(Value::as_str) != Some(expected) {
            return Err(Disconnected);
        }
        let brief = {
            let mut state = self.0.state.lock().unwrap();
            if message.get("window") == Some(&json!(SMALL_WINDOW)) {
                state.message_window = SMALL_WINDOW;
            }
            if message.get("bulk") == Some(&json!(true)) {
                state.bulk_messages = true;
            }
            state.ready = true;
            state.brief
        };
        self.0.link.use_relay(true);
        if !brief && let Some(direct) = &self.0.direct {
            direct.start();
        }
        let (opened, opening) = oneshot::channel();
        self.0.events.send(ChannelEvent::Open(opened)).map_err(|_| Disconnected)?;
        if self.0.route.host_side {
            let accepted = tokio::select! {
                accepted = opening => accepted.unwrap_or(false),
                _ = self.0.stopped.wait() => false,
            };
            if !accepted {
                return Err(Disconnected);
            }
            self.check()?;
        } else {
            let link = self.0.link.clone();
            tokio::spawn(async move {
                if !opening.await.unwrap_or(false) {
                    link.stop(4000, None, None);
                }
            });
        }
        self.0.confirmed.set();
        Ok(())
    }

    async fn direct_events(self, mut events: mpsc::UnboundedReceiver<DirectEvent>) {
        loop {
            let event = tokio::select! {
                event = events.recv() => match event { Some(event) => event, None => return },
                _ = self.0.stopped.wait() => return,
            };
            match event {
                DirectEvent::Signal(message) => self.signal(&message),
                DirectEvent::Receive(bytes) => self.receive(bytes),
                DirectEvent::Up => {
                    let mut state = self.0.state.lock().unwrap();
                    state.retry_at = None;
                    self.switch_to(&mut state, Some(PathKind::Direct));
                    drop(state);
                    self.0.link.use_relay(false);
                }
                DirectEvent::Down => {
                    let mut state = self.0.state.lock().unwrap();
                    if !self.live_locked(&state) {
                        continue;
                    }
                    let next = state.relayed.then_some(PathKind::Relay);
                    self.switch_to(&mut state, next);
                    let limited = state.limited_until > now_ms();
                    drop(state);
                    if limited {
                        self.wait_for_direct();
                    } else {
                        self.0.link.use_relay(true);
                    }
                }
            }
        }
    }

    /// The 500 ms housekeeping of `encryptedChannel`.
    async fn tick(self) {
        let mut interval = tokio::time::interval(Duration::from_millis(500));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = interval.tick() => {}
                _ = self.0.stopped.wait() => return,
            }
            if let Some(stop) = self.housekeeping() {
                let (code, reason, retry_at) = stop;
                self.0.link.stop(code, reason, retry_at);
            }
        }
    }

    fn housekeeping(&self) -> Option<(u16, Option<&'static str>, Option<i64>)> {
        let mut state = self.0.state.lock().unwrap();
        if !self.live_locked(&state) || (!state.ready && state.started.elapsed() > Duration::from_secs(30)) {
            return Some((4000, None, None));
        }
        let now = Instant::now();
        if let Some(at) = state.retry_at
            && now >= at
        {
            state.retry_at = None;
            if state.path != Some(PathKind::Direct) {
                if now_ms() >= state.limited_until {
                    drop(state);
                    self.0.link.use_relay(true);
                    state = self.0.state.lock().unwrap();
                } else {
                    return Some((4008, Some("relay_limited"), Some(state.limited_until)));
                }
            }
        }
        let mut start_direct = false;
        // A short navigation request can skip WebRTC only while the relay works.
        // Even after the request was acknowledged, its reply may still need a path.
        if state.brief && state.ready && state.path.is_none() && state.started.elapsed() >= Duration::from_secs(1) {
            state.brief = false;
            start_direct = true;
        }
        let mut drop_direct = false;
        let mut resend = Vec::new();
        let path = state.path;
        // Connect holds the channel of a peer that lost its connection and closes it
        // when that peer stays away. Frames wait in the window until then.
        let stalled = Duration::from_secs(match path {
            _ if !state.resumes => 15,
            Some(_) => 60,
            None => 200,
        });
        for (index, lane) in state.lanes.iter_mut().enumerate() {
            let (progress, delay) = (lane.progress, lane.delay);
            let Some(item) = lane.window.values_mut().next() else { continue };
            let since = |at: Instant| now.duration_since(progress.map_or(at, |p| p.max(at)));
            if since(item.at) >= stalled {
                return Some((4008, Some("stalled"), None));
            }
            let idle = since(item.last);
            // Binary ACKs also wait for the file reader. Give its timeout a chance
            // to release the window before abandoning a reliable WebRTC path.
            let patience = if index == 1 { Duration::from_secs(10) } else { delay * 2 };
            let backoff = (delay * 2u32.saturating_pow(item.retries)).min(MAX_DELAY);
            if path == Some(PathKind::Direct) && idle > patience {
                drop_direct = true;
            } else if path == Some(PathKind::Relay) && idle >= backoff {
                // The relay can shed a frame under pressure, or its ACK can be lost.
                // Retry only the oldest gap and reuse the exact authenticated bytes.
                item.last = now;
                item.retries += 1;
                resend.push(item.packet.clone());
            }
        }
        if !resend.is_empty() && state.brief {
            state.brief = false;
            start_direct = true;
        }
        for packet in &resend {
            self.send_frame(&state, packet);
        }
        drop(state);
        if let Some(direct) = &self.0.direct {
            if drop_direct {
                direct.drop_path();
            }
            if start_direct {
                direct.start();
            }
        }
        None
    }
}
