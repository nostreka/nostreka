// SPDX-License-Identifier: MPL-2.0
//! One authenticated Connect v2 control socket and its shared relay socket, as
//! `attachControl` in `shared/control.mjs`. One generation per endpoint: only
//! single-use tickets cross this boundary, and a reconnection gets a fresh
//! grant snapshot and fresh keys.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

use super::channel::{Channel, ChannelEvent, ChannelRoute, Link};
use super::{Route, Stop, encode, now_ms, valid_id};

const LEASE: Duration = Duration::from_secs(15);
const RELAY_CAPACITY: usize = 1024 * 1024;
const SOCKET_BUFFER: usize = 128 * 1024;

/// Notifications for the directory that owns this control socket.
#[derive(Debug)]
pub enum ControlEvent {
    /// The directory changed; fetch it again.
    Changed,
    /// A peer calls the grant `id` on a new channel.
    Offer { id: String, channel: u32 },
    /// The socket ended without `close()`.
    Lost(u16),
    /// Peers watch these services.
    Watch(Vec<String>),
    Hint(Value),
}

#[derive(Debug)]
pub struct ControlError(pub &'static str);

impl std::fmt::Display for ControlError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for ControlError {}

#[derive(Clone, Copy)]
struct Stamp {
    mono: Instant,
    wall: i64,
}

impl Stamp {
    fn now() -> Self {
        Self { mono: Instant::now(), wall: now_ms() }
    }

    fn fresh(&self) -> bool {
        let wall = now_ms() - self.wall;
        self.mono.elapsed() < LEASE && (0..LEASE.as_millis() as i64).contains(&wall)
    }
}

fn nonce() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("system randomness");
    encode(&bytes)
}

fn valid_channel(value: &Value) -> Option<u32> {
    let id = value.as_u64()?;
    (1..=0xffff_ffff).contains(&id).then_some(id as u32)
}

struct LinkEntry {
    id: AtomicU32,
    nonce: String,
    route: String,
    operator: bool,
    lease: Mutex<Stamp>,
    /// Set as soon as anyone stops the link; `alive()` turns false at once.
    closed: AtomicBool,
    finished: AtomicBool,
    accepted: AtomicBool,
    wants: AtomicBool,
    bound: AtomicBool,
    channel: OnceLock<Channel>,
}

impl LinkEntry {
    fn channel(&self) -> &Channel {
        self.channel.get().expect("channel is set before the link is shared")
    }
}

struct Relay {
    out: mpsc::UnboundedSender<Message>,
    cancel: Arc<Stop>,
    generation: u64,
    /// Bytes handed to this socket's writer and not yet sent: `bufferedAmount`.
    buffered: Arc<AtomicUsize>,
}

#[derive(Default)]
struct State {
    channels: HashMap<u32, Arc<LinkEntry>>,
    pending: HashMap<String, Arc<LinkEntry>>,
    offers: HashSet<u32>,
    sequence: i64,
    version: Value,
    relay: Option<Relay>,
    relay_generation: u64,
    bound: bool,
    requesting: bool,
    ticket_deadline: Option<Instant>,
    idle_deadline: Option<Instant>,
    retry_deadline: Option<Instant>,
    failures: u32,
    leasing: bool,
    previous: Option<Instant>,
    /// Outstanding lease challenges: when each was sent and the links it covered.
    challenges: HashMap<String, (Stamp, HashMap<u32, String>)>,
    queues: [VecDeque<(Arc<LinkEntry>, Arc<Vec<u8>>)>; 2],
    queued: usize,
    quick: u32,
}

struct Inner {
    origin: String,
    relay_url: String,
    state: Mutex<State>,
    out: mpsc::UnboundedSender<Message>,
    buffered: Arc<AtomicUsize>,
    relay_wake: Notify,
    events: mpsc::UnboundedSender<ControlEvent>,
    can_open: Option<CanOpen>,
    closed: AtomicBool,
    started: AtomicBool,
    socket_open: AtomicBool,
    ended: Arc<Stop>,
    ready: Mutex<Option<oneshot::Sender<bool>>>,
}

/// The control socket. Cloning shares it.
#[derive(Clone)]
pub struct Control(Arc<Inner>);

struct ControlLink {
    control: Arc<Inner>,
    entry: Arc<LinkEntry>,
}

impl Link for ControlLink {
    fn alive(&self) -> bool {
        let entry = &self.entry;
        !self.control.closed.load(Ordering::SeqCst)
            && !entry.closed.load(Ordering::SeqCst)
            && self.control.socket_open.load(Ordering::SeqCst)
            && (!entry.operator || entry.lease.lock().unwrap().fresh())
    }

    fn stop(&self, code: u16, reason: Option<&str>, retry_at: Option<i64>) {
        if self.entry.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let control = Control(self.control.clone());
        let entry = self.entry.clone();
        let reason = reason.map(str::to_owned);
        tokio::spawn(async move { control.stop_link(&entry, code, reason, retry_at, true) });
    }

    fn signal(&self, data: String) {
        let id = self.entry.id.load(Ordering::SeqCst);
        Control(self.control.clone()).send(&json!({ "type": "signal", "channel": id, "data": data }));
    }

    fn forward(&self, packet: Arc<Vec<u8>>) {
        Control(self.control.clone()).forward(&self.entry, packet);
    }

    fn use_relay(&self, want: bool) {
        let control = Control(self.control.clone());
        if self.entry.closed.load(Ordering::SeqCst) {
            return;
        }
        self.entry.wants.store(want, Ordering::SeqCst);
        if want {
            control.request_relay();
            if !self.entry.bound.load(Ordering::SeqCst) {
                let id = self.entry.id.load(Ordering::SeqCst);
                control.send(&json!({ "type": "relay", "channel": id }));
            }
        } else {
            control.check_idle();
        }
    }
}

/// How the caller wants one channel to behave.
pub struct OpenOptions {
    pub brief: bool,
    pub direct: bool,
    /// The grant's deadline, checked on every frame. An unauthorized directory reports 0.
    pub expires: Arc<dyn Fn() -> Option<i64> + Send + Sync>,
}

/// The directory's `canOpen()`: whether its snapshot may authorize a new channel.
pub type CanOpen = Arc<dyn Fn() -> bool + Send + Sync>;

impl Control {
    /// `attachControl(origin, info, { services, canOpen })`: resolves once Connect sends `ready`.
    pub async fn attach(
        origin: &str,
        info: &Value,
        services: &[String],
        peer: bool,
        events: mpsc::UnboundedSender<ControlEvent>,
        can_open: Option<CanOpen>,
    ) -> Result<Self, ControlError> {
        let base = origin.replacen("http", "ws", 1);
        let ticket = info.get("ticket").and_then(Value::as_str).unwrap_or("");
        if info.get("wire") != Some(&json!(2))
            || !valid_id(ticket)
            || info.get("relay").and_then(Value::as_str) != Some(&format!("{base}/v2/relay"))
        {
            return Err(ControlError("Unsupported Connect endpoint."));
        }
        let (socket, _) = tokio::time::timeout(Duration::from_secs(10), connect_async(format!("{base}/v2/control")))
            .await
            .map_err(|_| ControlError("Cannot attach to Connect."))?
            .map_err(|_| ControlError("Cannot attach to Connect."))?;
        let (mut sink, mut stream) = socket.split();
        let (out, mut outgoing) = mpsc::unbounded_channel::<Message>();
        let (ready_tx, ready_rx) = oneshot::channel();
        let inner = Arc::new(Inner {
            origin: origin.to_owned(),
            relay_url: format!("{base}/v2/relay"),
            state: Mutex::new(State { version: Value::Null, ..Default::default() }),
            out,
            buffered: Arc::new(AtomicUsize::new(0)),
            relay_wake: Notify::new(),
            events,
            can_open,
            closed: AtomicBool::new(false),
            started: AtomicBool::new(false),
            socket_open: AtomicBool::new(true),
            ended: Stop::new(),
            ready: Mutex::new(Some(ready_tx)),
        });
        let control = Self(inner);
        struct CancelGuard(Option<Control>);
        impl Drop for CancelGuard {
            fn drop(&mut self) {
                if let Some(control) = self.0.take() {
                    control.close_intentionally();
                }
            }
        }
        let mut guard = CancelGuard(Some(control.clone()));

        // The writer holds only the byte count, so a closed control can be dropped.
        let buffered = control.0.buffered.clone();
        tokio::spawn(async move {
            while let Some(message) = outgoing.recv().await {
                let size = message.len();
                let closing = message.is_close();
                let sent = sink.send(message).await;
                buffered.fetch_sub(size, Ordering::SeqCst);
                if sent.is_err() || closing {
                    break;
                }
            }
            let _ = sink.close().await;
        });
        let reader = control.clone();
        tokio::spawn(async move {
            let mut code = 1006;
            loop {
                let next = tokio::select! {
                    next = stream.next() => next,
                    _ = reader.0.ended.wait() => break,
                };
                match next {
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<Value>(&text) {
                            Ok(value) => reader.message(value),
                            Err(_) => reader.close(4000, false),
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        code = frame.map(|f| u16::from(f.code)).unwrap_or(1005);
                        break;
                    }
                    Some(Ok(Message::Binary(_))) => reader.close(4000, false),
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                }
                if reader.0.closed.load(Ordering::SeqCst) {
                    break;
                }
            }
            reader.0.socket_open.store(false, Ordering::SeqCst);
            reader.close(code, false);
        });
        let timers = control.clone();
        tokio::spawn(async move { timers.timers().await });
        tokio::spawn(control.clone().relay_writer());

        let mut hello = json!({ "ticket": ticket, "wire": 2, "services": services, "sessionManage": 1, "resumes": 1 });
        if peer {
            hello["peer"] = json!(1);
        }
        control.send(&hello);
        let auth = control.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(10)) => {
                    if !auth.0.started.load(Ordering::SeqCst) {
                        auth.close(4008, false);
                    }
                }
                _ = auth.0.ended.wait() => {}
            }
        });
        match ready_rx.await {
            Ok(true) => {
                guard.0 = None;
                Ok(control)
            }
            _ => Err(ControlError("Cannot attach to Connect.")),
        }
    }

    /// `control.active`.
    pub fn active(&self) -> bool {
        self.0.started.load(Ordering::SeqCst) && !self.0.closed.load(Ordering::SeqCst)
    }

    /// `control.version`.
    pub fn version(&self) -> Value {
        self.0.state.lock().unwrap().version.clone()
    }

    /// `control.close()`: an intentional close, reported to nobody.
    pub fn close_intentionally(&self) {
        self.close(4000, true);
    }

    pub fn subscribe(&self, ids: &[&str]) {
        self.send(&json!({ "type": "subscribe", "ids": ids }));
    }

    /// `control.hint(service)`.
    pub fn hint(&self, service: &str) {
        self.send(&json!({ "type": "hint", "service": service }));
    }

    /// `notify`: ask Connect to push sealed boxes to these devices. Only the
    /// fields of the wire contract leave this host; Connect never sees content.
    pub fn notify(&self, event: &Value) -> bool {
        let text = |name: &str| event.get(name).and_then(Value::as_str).filter(|s| !s.is_empty());
        let (Some(event_id), Some(kind), Some(conversation), Some(recipients)) =
            (text("eventId"), text("kind"), text("conversation"), event.get("recipients").and_then(Value::as_array))
        else {
            return false;
        };
        if !self.active() || recipients.is_empty() {
            return false;
        }
        self.send(&json!({
            "type": "notify", "eventId": event_id, "kind": kind, "conversation": conversation, "recipients": recipients,
        }));
        self.active()
    }

    /// Whether two handles share one socket.
    pub fn same(&self, other: &Control) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    /// `control.open(route, options, offer)`. A host answers an offered
    /// channel; a device opens one and waits for Connect to assign it.
    pub fn open(
        &self,
        route: &Route,
        offer: Option<u32>,
        options: OpenOptions,
        events: mpsc::UnboundedSender<ChannelEvent>,
    ) -> Result<Channel, ControlError> {
        let host_side = route.side == "host";
        if self.0.closed.load(Ordering::SeqCst)
            || !self.0.started.load(Ordering::SeqCst)
            || self.0.can_open.as_ref().is_some_and(|can_open| !can_open())
            || route.origin != self.0.origin
            || host_side != offer.is_some()
        {
            return Err(ControlError("Connect endpoint unavailable."));
        }
        let entry = Arc::new(LinkEntry {
            id: AtomicU32::new(offer.unwrap_or(0)),
            nonce: nonce(),
            route: route.id.clone(),
            operator: offer.is_some(),
            lease: Mutex::new(Stamp::now()),
            closed: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            accepted: AtomicBool::new(false),
            wants: AtomicBool::new(false),
            bound: AtomicBool::new(false),
            channel: OnceLock::new(),
        });
        let mut state = self.0.state.lock().unwrap();
        if let Some(offer) = offer
            && !state.offers.remove(&offer)
        {
            return Err(ControlError("Expired channel request."));
        }
        let link = Arc::new(ControlLink { control: self.0.clone(), entry: entry.clone() });
        let channel = Channel::new(
            ChannelRoute {
                id: route.id.clone(),
                host: route.host.clone(),
                device: route.device.clone(),
                service: route.service.clone(),
                secret: route.secret.clone(),
                host_side,
                stun: route.stun.clone(),
                brief: options.brief,
                direct: options.direct,
                expires: options.expires,
            },
            entry.nonce.clone(),
            link,
            events,
        );
        let _ = entry.channel.set(channel.clone());
        match offer {
            Some(offer) => {
                state.channels.insert(offer, entry.clone());
                if !state.leasing {
                    state.leasing = true;
                    state.previous = Some(Instant::now());
                }
            }
            None => {
                state.pending.insert(entry.nonce.clone(), entry.clone());
            }
        }
        drop(state);
        let mut message = json!({
            "type": if offer.is_some() { "accept" } else { "open" },
            "wire": 2, "required": ["binary"], "id": route.id, "token": route.token, "nonce": entry.nonce,
        });
        if let Some(offer) = offer {
            message["channel"] = json!(offer);
        }
        self.send(&message);
        Ok(channel)
    }

    /// Refuse an offer nobody accepted: `refuse()` in `attachControl`.
    pub fn refuse(&self, channel: u32) {
        if self.0.state.lock().unwrap().offers.remove(&channel) {
            self.send(&json!({ "type": "close", "channel": channel }));
        }
    }

    fn send(&self, message: &Value) {
        if self.0.closed.load(Ordering::SeqCst) {
            return;
        }
        if !self.0.socket_open.load(Ordering::SeqCst) || self.0.buffered.load(Ordering::SeqCst) > SOCKET_BUFFER {
            return self.close(4008, false);
        }
        let text = message.to_string();
        self.0.buffered.fetch_add(text.len(), Ordering::SeqCst);
        if self.0.out.send(Message::text(text)).is_err() {
            self.close(4000, false);
        }
    }

    fn stop_link(&self, entry: &Arc<LinkEntry>, code: u16, reason: Option<String>, retry_at: Option<i64>, notify: bool) {
        entry.closed.store(true, Ordering::SeqCst);
        if entry.finished.swap(true, Ordering::SeqCst) {
            return;
        }
        let id = entry.id.load(Ordering::SeqCst);
        let mut state = self.0.state.lock().unwrap();
        state.pending.remove(&entry.nonce);
        let owned = state.channels.get(&id).is_some_and(|e| Arc::ptr_eq(e, entry));
        if owned {
            state.channels.remove(&id);
        }
        drop(state);
        if owned && notify {
            self.send(&json!({ "type": "close", "channel": id }));
        }
        if let Some(channel) = entry.channel.get() {
            channel.finish(code, reason, retry_at);
        }
        self.check_idle();
    }

    fn close(&self, code: u16, intentional: bool) {
        if self.0.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut state = self.0.state.lock().unwrap();
        if let Some(relay) = state.relay.take() {
            relay.cancel.stop();
        }
        // A control socket can expire independently of every underlying grant.
        // Only a scoped revocation or the next authenticated directory may remove it.
        let links: Vec<_> = state.channels.values().chain(state.pending.values()).cloned().collect();
        state.offers.clear();
        state.challenges.clear();
        state.queues.iter_mut().for_each(VecDeque::clear);
        state.queued = 0;
        drop(state);
        let _ = self.0.out.send(Message::Close(None));
        for link in links {
            self.stop_link(&link, 4000, Some("offline".into()), None, true);
        }
        let ready = self.0.ready.lock().unwrap().take();
        if let Some(ready) = ready {
            let _ = ready.send(false);
        } else if !intentional {
            let _ = self.0.events.send(ControlEvent::Lost(code));
        }
        self.0.ended.stop();
    }

    /// Resolves once this control socket closed, for any reason.
    pub async fn closed(&self) {
        self.0.ended.wait().await;
    }

    fn wants_relay(state: &State) -> bool {
        state.channels.values().chain(state.pending.values()).any(|l| l.wants.load(Ordering::SeqCst))
    }

    fn check_idle(&self) {
        let mut state = self.0.state.lock().unwrap();
        if self.0.closed.load(Ordering::SeqCst)
            || state.idle_deadline.is_some()
            || Self::wants_relay(&state)
            || state.relay.is_none()
        {
            return;
        }
        state.idle_deadline = Some(Instant::now() + Duration::from_secs(3));
    }

    fn request_relay(&self) {
        let mut state = self.0.state.lock().unwrap();
        state.idle_deadline = None;
        if self.0.closed.load(Ordering::SeqCst)
            || state.relay.is_some()
            || state.requesting
            || state.retry_deadline.is_some()
            || !Self::wants_relay(&state)
        {
            return;
        }
        state.requesting = true;
        state.ticket_deadline = Some(Instant::now() + Duration::from_secs(10));
        drop(state);
        self.send(&json!({ "type": "ticket" }));
    }

    fn lost_relay(&self, generation: u64) {
        let mut state = self.0.state.lock().unwrap();
        if state.relay.as_ref().is_some_and(|r| r.generation != generation) {
            return;
        }
        state.ticket_deadline = None;
        state.requesting = false;
        state.bound = false;
        state.relay = None;
        state.queued = 0;
        state.queues.iter_mut().for_each(VecDeque::clear);
        let links: Vec<_> = state.channels.values().chain(state.pending.values()).cloned().collect();
        for link in &links {
            link.bound.store(false, Ordering::SeqCst);
        }
        let retry = !self.0.closed.load(Ordering::SeqCst) && Self::wants_relay(&state) && state.retry_deadline.is_none();
        if retry {
            let ms = 8000.min(250 * 2u64.pow(state.failures.min(5)));
            state.failures += 1;
            let jitter = rand_unit() * ms as f64 / 2.0;
            state.retry_deadline = Some(Instant::now() + Duration::from_millis(ms + jitter as u64));
        }
        drop(state);
        for link in links {
            if let Some(channel) = link.channel.get() {
                channel.relayed(false);
            }
        }
    }

    fn open_relay(&self, ticket: String) {
        let mut state = self.0.state.lock().unwrap();
        if !state.requesting || state.relay.is_some() || self.0.closed.load(Ordering::SeqCst) {
            return;
        }
        state.requesting = false;
        if !Self::wants_relay(&state) {
            state.ticket_deadline = None;
            return;
        }
        state.relay_generation += 1;
        let generation = state.relay_generation;
        let (out, outgoing) = mpsc::unbounded_channel();
        let cancel = Stop::new();
        let buffered = Arc::new(AtomicUsize::new(0));
        state.relay = Some(Relay { out, cancel: cancel.clone(), generation, buffered: buffered.clone() });
        drop(state);
        let control = self.clone();
        tokio::spawn(async move { control.run_relay(ticket, generation, outgoing, cancel, buffered).await });
    }

    async fn run_relay(
        self,
        ticket: String,
        generation: u64,
        mut outgoing: mpsc::UnboundedReceiver<Message>,
        cancel: Arc<Stop>,
        buffered: Arc<AtomicUsize>,
    ) {
        let connected = tokio::select! {
            connected = connect_async(self.0.relay_url.as_str()) => connected.ok(),
            _ = cancel.wait() => None,
        };
        let Some((socket, _)) = connected else { return self.lost_relay(generation) };
        let (mut sink, mut stream) = socket.split();
        if sink.send(Message::text(json!({ "wire": 2, "ticket": ticket }).to_string())).await.is_err() {
            return self.lost_relay(generation);
        }
        let writer = tokio::spawn(async move {
            while let Some(message) = outgoing.recv().await {
                let size = message.len();
                let sent = sink.send(message).await;
                buffered.fetch_sub(size, Ordering::SeqCst);
                if sent.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });
        let mut bound = false;
        loop {
            let next = tokio::select! {
                next = stream.next() => next,
                _ = cancel.wait() => None,
            };
            let current = self.0.state.lock().unwrap().relay.as_ref().is_some_and(|r| r.generation == generation);
            if !current || self.0.closed.load(Ordering::SeqCst) {
                break;
            }
            match next {
                Some(Ok(Message::Text(text))) if !bound && text.as_str() == r#"{"type":"ready"}"# => {
                    bound = true;
                    let mut state = self.0.state.lock().unwrap();
                    state.bound = true;
                    state.failures = 0;
                    state.ticket_deadline = None;
                    let links: Vec<_> = state.channels.values().filter(|l| l.bound.load(Ordering::SeqCst)).cloned().collect();
                    drop(state);
                    for link in links {
                        link.channel().relayed(true);
                    }
                    self.0.relay_wake.notify_one();
                }
                Some(Ok(Message::Binary(bytes))) if bound && (5..=65536).contains(&bytes.len()) => {
                    let key = u32::from_be_bytes(bytes[0..4].try_into().unwrap());
                    let link = self.0.state.lock().unwrap().channels.get(&key).cloned();
                    if let Some(link) = link {
                        link.channel().receive(bytes.to_vec());
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => break,
            }
        }
        writer.abort();
        self.lost_relay(generation);
    }

    fn forward(&self, entry: &Arc<LinkEntry>, packet: Arc<Vec<u8>>) {
        let mut state = self.0.state.lock().unwrap();
        let Some(buffered) = state.relay.as_ref().map(|r| r.buffered.load(Ordering::SeqCst)) else { return };
        if !entry.bound.load(Ordering::SeqCst) || !state.bound {
            return;
        }
        if state.queued + buffered + packet.len() > RELAY_CAPACITY {
            drop(state);
            // The channel calls this while holding its own state, so finish it later.
            if !entry.closed.swap(true, Ordering::SeqCst) {
                let (control, entry) = (self.clone(), entry.clone());
                tokio::spawn(async move { control.stop_link(&entry, 4008, Some("overloaded".into()), None, true) });
            }
            return;
        }
        let priority = usize::from(packet[4] != 0);
        state.queued += packet.len();
        state.queues[priority].push_back((entry.clone(), packet));
        drop(state);
        self.0.relay_wake.notify_one();
    }

    /// Drains both relay queues. ACKs and requests (lane 0) go first, but
    /// never more than eight in a row while file data waits.
    async fn relay_writer(self) {
        loop {
            tokio::select! {
                _ = self.0.relay_wake.notified() => {}
                _ = self.0.ended.wait() => return,
            }
            loop {
                if self.0.closed.load(Ordering::SeqCst) {
                    return;
                }
                match self.next_relay_frame() {
                    RelayStep::Idle => break,
                    RelayStep::Full => tokio::time::sleep(Duration::from_millis(4)).await,
                    RelayStep::Skip => {}
                    RelayStep::Send(out, buffered, packet) => {
                        buffered.fetch_add(packet.len(), Ordering::SeqCst);
                        let _ = out.send(Message::binary(packet.as_slice().to_vec()));
                    }
                }
            }
        }
    }

    fn next_relay_frame(&self) -> RelayStep {
        let mut state = self.0.state.lock().unwrap();
        if state.queued == 0 || !state.bound {
            return RelayStep::Idle;
        }
        let Some((out, buffered)) = state.relay.as_ref().map(|r| (r.out.clone(), r.buffered.clone())) else {
            return RelayStep::Idle;
        };
        if buffered.load(Ordering::SeqCst) > SOCKET_BUFFER {
            return RelayStep::Full;
        }
        let priority = !state.queues[0].is_empty() && (state.quick < 8 || state.queues[1].is_empty());
        state.quick = if priority { state.quick + 1 } else { 0 };
        let Some((link, packet)) = state.queues[usize::from(!priority)].pop_front() else {
            return RelayStep::Idle;
        };
        state.queued -= packet.len();
        drop(state);
        if link.closed.load(Ordering::SeqCst) || !link.bound.load(Ordering::SeqCst) || !link.channel().live() {
            return RelayStep::Skip;
        }
        RelayStep::Send(out, buffered, packet)
    }

    /// Leases start when the operator *sends* a challenge. Neither a delayed
    /// answer nor a sleeping event loop can grant another 15 seconds on wake.
    /// Whether an operator link may keep or renew its lease: `link.alive() && link.live()`.
    fn lease_alive(link: &LinkEntry) -> bool {
        !link.closed.load(Ordering::SeqCst) && link.lease.lock().unwrap().fresh() && link.channel().live()
    }

    fn renew(&self) {
        let links: Vec<Arc<LinkEntry>> = {
            let state = self.0.state.lock().unwrap();
            if !state.leasing {
                return;
            }
            state.channels.values().filter(|l| l.operator).cloned().collect()
        };
        // Channels lock their own state before control's, so ask them without control's lock.
        let mut active = HashMap::new();
        let mut dead = Vec::new();
        for link in links {
            if !Self::lease_alive(&link) {
                dead.push(link);
            } else if link.accepted.load(Ordering::SeqCst) {
                active.insert(link.id.load(Ordering::SeqCst), link.nonce.clone());
            }
        }
        let mut state = self.0.state.lock().unwrap();
        state.challenges.retain(|_, (sent, _)| sent.fresh());
        let mut message = None;
        if active.is_empty() {
            if !state.channels.values().any(|l| l.operator) {
                state.leasing = false;
                state.challenges.clear();
            }
        } else if state.previous.is_none_or(|p| p.elapsed() >= Duration::from_millis(4900)) {
            // Each challenge renews only the exact links it named, even when an
            // answer arrives after the next challenge was sent.
            let challenge = nonce();
            let sent = Stamp::now();
            state.previous = Some(sent.mono);
            let channels: Vec<u32> = active.keys().copied().collect();
            state.challenges.insert(challenge.clone(), (sent, active));
            message = Some(json!({ "type": "lease", "channels": channels, "challenge": challenge }));
        }
        drop(state);
        for link in dead {
            link.closed.store(true, Ordering::SeqCst);
            self.stop_link(&link, 4000, None, None, true);
        }
        if let Some(message) = message {
            self.send(&message);
        }
    }

    async fn timers(self) {
        let mut interval = tokio::time::interval(Duration::from_millis(250));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = interval.tick() => {}
                _ = self.0.ended.wait() => return,
            }
            if self.0.closed.load(Ordering::SeqCst) {
                return;
            }
            self.renew();
            let now = Instant::now();
            let mut state = self.0.state.lock().unwrap();
            if state.ticket_deadline.is_some_and(|d| now >= d) {
                state.ticket_deadline = None;
                if let Some(relay) = &state.relay {
                    relay.cancel.stop();
                } else if state.requesting {
                    let generation = state.relay_generation;
                    drop(state);
                    self.lost_relay(generation);
                    state = self.0.state.lock().unwrap();
                }
            }
            if state.idle_deadline.is_some_and(|d| now >= d) {
                state.idle_deadline = None;
                if !Self::wants_relay(&state)
                    && let Some(relay) = &state.relay
                {
                    relay.cancel.stop();
                }
            }
            if state.retry_deadline.is_some_and(|d| now >= d) {
                state.retry_deadline = None;
                drop(state);
                self.request_relay();
            }
        }
    }

    fn message(&self, v: Value) {
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        if !self.0.started.load(Ordering::SeqCst) {
            if kind != "ready"
                || v.get("wire") != Some(&json!(2))
                || v.get("leaseMs") != Some(&json!(15000))
                || !v.get("maxFrame").and_then(Value::as_f64).is_some_and(|f| f >= 16384.0)
            {
                return self.close(4000, false);
            }
            self.0.state.lock().unwrap().version = v.get("version").cloned().unwrap_or(Value::Null);
            self.0.started.store(true, Ordering::SeqCst);
            if let Some(ready) = self.0.ready.lock().unwrap().take() {
                let _ = ready.send(true);
            }
            return;
        }
        match kind {
            "changed" => {
                let Some(sequence) = v.get("sequence").and_then(Value::as_i64) else { return };
                let mut state = self.0.state.lock().unwrap();
                if sequence <= state.sequence {
                    return;
                }
                state.sequence = sequence;
                state.version = v.get("version").cloned().unwrap_or(Value::Null);
                drop(state);
                let _ = self.0.events.send(ControlEvent::Changed);
                return;
            }
            "hint" => {
                let _ = self.0.events.send(ControlEvent::Hint(v.get("id").cloned().unwrap_or(Value::Null)));
                return;
            }
            "watch" => {
                let services = v
                    .get("services")
                    .and_then(Value::as_array)
                    .map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                    .unwrap_or_default();
                let _ = self.0.events.send(ControlEvent::Watch(services));
                return;
            }
            "ticket" => {
                if let Some(ticket) = v.get("ticket").and_then(Value::as_str) {
                    self.open_relay(ticket.to_owned());
                }
                return;
            }
            "lease" => {
                let (sent, links) = {
                    let mut state = self.0.state.lock().unwrap();
                    let challenge = v.get("challenge").and_then(Value::as_str).unwrap_or("");
                    let Some((sent, active)) = state.challenges.remove(challenge) else { return };
                    if !sent.fresh() {
                        return;
                    }
                    let links: Vec<_> = v
                        .get("channels")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|key| {
                            let key = valid_channel(key)?;
                            let link = state.channels.get(&key)?;
                            (active.get(&key) == Some(&link.nonce)).then(|| link.clone())
                        })
                        .collect();
                    (sent, links)
                };
                // An expired lease or a dead channel is never revived by a late reply.
                for link in links {
                    if link.operator && Self::lease_alive(&link) {
                        let mut lease = link.lease.lock().unwrap();
                        if lease.mono < sent.mono {
                            *lease = sent;
                        }
                    }
                }
                return;
            }
            "pending" | "refused" => {
                let request = v.get("request").and_then(Value::as_str).unwrap_or("");
                let mut state = self.0.state.lock().unwrap();
                let route = v.get("id").and_then(Value::as_str).unwrap_or("");
                let Some(link) = state.pending.get(request).filter(|l| l.route == route).cloned() else {
                    let stray = kind == "pending"
                        && valid_channel(v.get("channel").unwrap_or(&Value::Null)).is_some_and(|c| !state.channels.contains_key(&c));
                    drop(state);
                    if stray {
                        self.send(&json!({ "type": "close", "channel": v["channel"] }));
                    }
                    return;
                };
                state.pending.remove(request);
                if kind == "refused" {
                    drop(state);
                    let revoked = v.get("reason").and_then(Value::as_str) == Some("revoked");
                    let reason = v.get("reason").and_then(Value::as_str).map(str::to_owned);
                    link.closed.store(true, Ordering::SeqCst);
                    return self.stop_link(&link, if revoked { 4003 } else { 4000 }, reason, None, true);
                }
                match valid_channel(v.get("channel").unwrap_or(&Value::Null)) {
                    Some(channel) if !state.channels.contains_key(&channel) => {
                        link.id.store(channel, Ordering::SeqCst);
                        state.channels.insert(channel, link);
                    }
                    _ => {
                        drop(state);
                        self.close(4000, false);
                    }
                }
                return;
            }
            _ => {}
        }
        let Some(channel) = valid_channel(v.get("channel").unwrap_or(&Value::Null)) else {
            return self.close(4000, false);
        };
        if kind == "open" {
            let mut state = self.0.state.lock().unwrap();
            if state.channels.contains_key(&channel) || !state.offers.insert(channel) {
                return;
            }
            drop(state);
            let id = v.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
            let _ = self.0.events.send(ControlEvent::Offer { id, channel });
            return;
        }
        let mut state = self.0.state.lock().unwrap();
        if kind == "closed" {
            state.offers.remove(&channel);
        }
        let Some(link) = state.channels.get(&channel).cloned() else { return };
        drop(state);
        match kind {
            "closed" => {
                let code = v.get("code").and_then(Value::as_u64).map(|c| c as u16).unwrap_or(4000);
                let reason = v.get("reason").and_then(Value::as_str).map(str::to_owned);
                link.closed.store(true, Ordering::SeqCst);
                self.stop_link(&link, code, reason, None, false);
            }
            "connected" => {
                let route = v.get("id").and_then(Value::as_str).unwrap_or("");
                if link.accepted.swap(true, Ordering::SeqCst) || link.route != route {
                    link.closed.store(true, Ordering::SeqCst);
                    return self.stop_link(&link, 4000, None, None, true);
                }
                let peer = v.get("nonce").and_then(Value::as_str).unwrap_or("").to_owned();
                link.channel().connected(channel, peer, v.get("resumes") == Some(&json!(true)));
            }
            "signal" => link.channel().signaled(v.get("data").and_then(Value::as_str).unwrap_or("").to_owned()),
            "relay" => {
                link.wants.store(true, Ordering::SeqCst);
                self.request_relay();
            }
            "relayed" => {
                if !link.bound.swap(true, Ordering::SeqCst) && self.0.state.lock().unwrap().bound {
                    link.channel().relayed(true);
                }
            }
            "unrelayed" => {
                link.bound.store(false, Ordering::SeqCst);
                link.channel().relayed(false);
            }
            "relay_limited" => {
                link.wants.store(false, Ordering::SeqCst);
                link.bound.store(false, Ordering::SeqCst);
                link.channel().limited(v.get("retryAt").and_then(Value::as_i64).unwrap_or(0));
                self.check_idle();
            }
            _ => {
                link.closed.store(true, Ordering::SeqCst);
                self.stop_link(&link, 4000, None, None, true);
            }
        }
    }
}

enum RelayStep {
    Idle,
    Full,
    Skip,
    Send(mpsc::UnboundedSender<Message>, Arc<AtomicUsize>, Arc<Vec<u8>>),
}

fn rand_unit() -> f64 {
    let mut bytes = [0u8; 8];
    let _ = getrandom::fill(&mut bytes);
    (u64::from_le_bytes(bytes) >> 11) as f64 / (1u64 << 53) as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    // Cancelling Control::attach while waiting for `ready` must close the socket instead of leaking tasks.
    #[tokio::test]
    async fn cancelled_attach_closes_socket_and_tasks() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (ticket_tx, ticket_rx) = oneshot::channel();
        let (closed_tx, closed_rx) = oneshot::channel();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let first = ws.next().await.unwrap().unwrap();
            assert!(matches!(first, Message::Text(_)));
            let _ = ticket_tx.send(());
            while let Some(msg) = ws.next().await {
                if matches!(msg, Ok(Message::Close(_)) | Err(_)) {
                    let _ = closed_tx.send(true);
                    return;
                }
            }
            let _ = closed_tx.send(true);
        });

        let origin = format!("http://{addr}");
        let info = json!({
            "wire": 2,
            "ticket": encode(&[7u8; 32]),
            "relay": format!("ws://{addr}/v2/relay"),
        });
        let (events, _rx) = mpsc::unbounded_channel();
        let mut attach = Box::pin(Control::attach(&origin, &info, &[], false, events, None));
        tokio::select! {
            _ = &mut attach => panic!("attach resolved before ready"),
            res = ticket_rx => res.unwrap(),
        }
        drop(attach);
        let closed = tokio::time::timeout(Duration::from_secs(2), closed_rx).await.unwrap().unwrap();
        assert!(closed);
    }
}
