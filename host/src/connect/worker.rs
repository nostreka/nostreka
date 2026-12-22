// SPDX-License-Identifier: MPL-2.0
//! The bridge to `connect/worker.mjs`. The listener keeps the directory, the
//! transport and the sessions; the conversation services still run as
//! JavaScript, in one Node process that exists only while a channel is open.
//! Every byte passes through the Rust channel, which enforces each grant.
//!
//! Frames: a 4-byte little-endian length, then kind 0 with UTF-8 JSON, or kind 1
//! with a binary chunk: channel (u32 LE), sequence (u32 LE), ID length (u16 LE),
//! the JSON ID and the bytes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

use super::channel::{Channel, ChannelEvent, MessageId};
use super::{Route, Stop};

const IDLE: Duration = Duration::from_secs(30);
const MAX_FRAME: usize = 80 * 1024 * 1024;

/// Called when the service failed before it bound the channel.
pub type OnFail = Box<dyn FnOnce() + Send>;

struct Slot {
    generation: u64,
    channel: Channel,
    opened: Option<oneshot::Sender<bool>>,
    consumed: HashMap<u32, oneshot::Sender<()>>,
    on_fail: Option<OnFail>,
}

struct Process {
    out: mpsc::UnboundedSender<Vec<u8>>,
    generation: u64,
    started: Instant,
}

/// After a crash or a failed spawn with a local host attached, wait at least this
/// long before starting Node again, doubling after each quick exit up to `RESTART_MAX`.
const RESTART_MIN: Duration = Duration::from_secs(1);
const RESTART_MAX: Duration = Duration::from_secs(60);

/// One device-side guidance channel: `guidanceSession` in `shared/channel.mjs`.
struct Guidance {
    channel: Channel,
    grant: Value,
    next: u32,
    waiting: HashMap<u32, oneshot::Sender<Value>>,
}

#[derive(Default)]
struct State {
    process: Option<Process>,
    generation: u64,
    next: u32,
    sequence: u32,
    channels: HashMap<u32, Slot>,
    guidance: HashMap<String, Guidance>,
    local_host: Option<Value>,
    confirmed_sync_routes: Option<Vec<String>>,
    confirmed_import_sources: Option<Vec<String>>,
    /// Devices with a host route here: the phones that may keep a notification key.
    confirmed_devices: Option<Vec<String>>,
    aborts: HashMap<(u64, u32), Arc<Stop>>,
    idle_since: Option<Instant>,
    restart_delay: Duration,
    restarting: bool,
}

struct Inner {
    node: PathBuf,
    script: PathBuf,
    init: Value,
    state: Mutex<State>,
    on_owner_library_need: Option<mpsc::UnboundedSender<bool>>,
    notify: OnceLock<Notify>,
}

/// Sends a phone notification on the listener's control socket.
pub type Notify = Box<dyn Fn(&Value) -> bool + Send + Sync>;

#[derive(Clone)]
pub struct Worker(Arc<Inner>);

fn frame(kind: u8, body: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(5 + body.len());
    frame.extend_from_slice(&(1 + body.len() as u32).to_le_bytes());
    frame.push(kind);
    frame.extend_from_slice(body);
    frame
}

fn json_frame(value: &Value) -> Vec<u8> {
    frame(0, value.to_string().as_bytes())
}

impl Worker {
    /// `root` is the installation directory with `node` and `connect/worker.mjs`.
    pub fn new(
        root: &Path,
        home: &Path,
        saved: &Value,
        external: bool,
        on_owner_library_need: Option<mpsc::UnboundedSender<bool>>,
    ) -> Self {
        let worker = Self(Arc::new(Inner {
            node: root.join("node"),
            script: root.join("connect/worker.mjs"),
            init: json!({ "t": "init", "home": home, "saved": saved, "external": external }),
            state: Mutex::new(State::default()),
            on_owner_library_need,
            notify: OnceLock::new(),
        }));
        let idle = worker.clone();
        tokio::spawn(async move { idle.retire_when_idle().await });
        worker
    }

    fn post(&self, state: &mut State, message: &Value) {
        if let Some(process) = &state.process {
            let _ = process.out.send(json_frame(message));
        }
    }

    /// Reply to the process that asked; a newer process never sees it.
    fn reply(&self, generation: u64, message: &Value) {
        let mut state = self.0.state.lock().unwrap();
        if state.process.as_ref().is_some_and(|p| p.generation == generation) {
            self.post(&mut state, message);
        }
    }

    /// Start Node unless it runs. Returns the generation to tag channels with.
    fn ensure(&self, state: &mut State) -> Option<u64> {
        if let Some(process) = &state.process {
            return Some(process.generation);
        }
        let mut child = Command::new(&self.0.node)
            .env_remove("NOSTREKA_TET_OPENAI_KEY")
            .arg(&self.0.script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        let mut stdin = child.stdin.take()?;
        let mut stdout = child.stdout.take()?;
        state.generation += 1;
        let generation = state.generation;
        let (out, mut outgoing) = mpsc::unbounded_channel::<Vec<u8>>();
        tokio::spawn(async move {
            while let Some(bytes) = outgoing.recv().await {
                if stdin.write_all(&bytes).await.is_err() {
                    break;
                }
            }
            // Closing stdin tells the worker that nothing is authorized any more.
        });
        let reader = self.clone();
        tokio::spawn(async move {
            let mut length = [0u8; 4];
            while stdout.read_exact(&mut length).await.is_ok() {
                let size = u32::from_le_bytes(length) as usize;
                if size == 0 || size > MAX_FRAME {
                    break;
                }
                let mut body = vec![0u8; size];
                if stdout.read_exact(&mut body).await.is_err() {
                    break;
                }
                reader.receive(generation, body[0], &body[1..]);
            }
            let _ = child.kill().await;
            reader.exited(generation);
        });
        state.process = Some(Process { out, generation, started: Instant::now() });
        let _ = state.process.as_ref().unwrap().out.send(json_frame(&self.0.init));
        if let Some(host) = &state.local_host {
            let message = json!({ "t": "local-host", "host": host });
            let _ = state.process.as_ref().unwrap().out.send(json_frame(&message));
        }
        if let Some(active) = &state.confirmed_sync_routes {
            let message = json!({
                "t": "sync-routes",
                "active": active,
                "importSources": state.confirmed_import_sources.as_deref().unwrap_or(&[]),
            });
            let _ = state.process.as_ref().unwrap().out.send(json_frame(&message));
        }
        if let Some(devices) = &state.confirmed_devices {
            let message = json!({ "t": "notify-devices", "devices": devices });
            let _ = state.process.as_ref().unwrap().out.send(json_frame(&message));
        }
        for (route, guidance) in &state.guidance {
            let message = json!({ "t": "guidance", "route": route, "grant": guidance.grant });
            let _ = state.process.as_ref().unwrap().out.send(json_frame(&message));
        }
        Some(generation)
    }

    fn exited(&self, generation: u64) {
        let (slots, restart): (Vec<Slot>, Option<Duration>) = {
            let mut state = self.0.state.lock().unwrap();
            let mut restart = None;
            // The local host's work (owner library, phone notifications) runs here and
            // must outlive a crash. A retired process was taken out of state first.
            if let Some(process) = state.process.take_if(|p| p.generation == generation)
                && state.local_host.is_some()
            {
                if process.started.elapsed() >= RESTART_MAX {
                    state.restart_delay = Duration::ZERO;
                }
                restart = Some(Self::backoff(&mut state));
            }
            state.aborts.retain(|(g, _), stop| {
                if *g == generation {
                    stop.stop();
                }
                *g != generation
            });
            let ended: Vec<u32> = state.channels.iter().filter(|(_, s)| s.generation == generation).map(|(ch, _)| *ch).collect();
            (ended.into_iter().filter_map(|ch| state.channels.remove(&ch)).collect(), restart)
        };
        for mut slot in slots {
            if let Some(opened) = slot.opened.take() {
                let _ = opened.send(false);
            }
            slot.channel.close();
        }
        if let Some(delay) = restart {
            self.restart_later(delay);
        }
    }

    /// The next delay: 1 s after a long run, doubling after each quick exit up to 60 s.
    fn backoff(state: &mut State) -> Duration {
        state.restart_delay = (state.restart_delay * 2).clamp(RESTART_MIN, RESTART_MAX);
        state.restart_delay
    }

    /// Start Node again while a local host is attached. A failed spawn counts as another
    /// quick exit. One loop at a time.
    fn restart_later(&self, delay: Duration) {
        if std::mem::replace(&mut self.0.state.lock().unwrap().restarting, true) {
            return;
        }
        let worker = self.clone();
        tokio::spawn(async move {
            let mut delay = delay;
            loop {
                tokio::time::sleep(delay).await;
                let mut state = worker.0.state.lock().unwrap();
                if state.process.is_some() || state.local_host.is_none() || worker.ensure(&mut state).is_some() {
                    state.restarting = false;
                    return;
                }
                delay = Self::backoff(&mut state);
            }
        });
    }

    async fn retire_when_idle(self) {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let mut state = self.0.state.lock().unwrap();
            if state.process.is_none() {
                continue;
            }
            let has_persistent_guidance = state.guidance.values().any(|g| {
                matches!(g.grant.pointer("/guidance/access").and_then(Value::as_str), Some("sync" | "import"))
            });
            if !state.channels.is_empty() || !state.aborts.is_empty() || state.local_host.is_some() || has_persistent_guidance {
                state.idle_since = None;
                continue;
            }
            let since = *state.idle_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= IDLE {
                state.idle_since = None;
                state.process = None;
            }
        }
    }

    /// Serve one confirmed host channel in JavaScript with the session acquired
    /// for its grant. Resolves once the service bound the channel.
    pub async fn serve(
        &self,
        route: &Route,
        host: Value,
        tet: Option<Value>,
        channel: Channel,
        events: mpsc::UnboundedReceiver<ChannelEvent>,
        on_fail: OnFail,
        on_close: Box<dyn FnOnce() + Send>,
    ) -> bool {
        self.open_channel(
            |ch| json!({ "t": "open", "ch": ch, "route": route, "host": host, "tet": tet }),
            channel,
            events,
            on_fail,
            on_close,
        )
        .await
    }

    /// Hand an outbound device-side Storage or Browser channel (JSON + binary frames) to the worker.
    pub async fn open_outbound(
        &self,
        route: &Route,
        channel: Channel,
        events: mpsc::UnboundedReceiver<ChannelEvent>,
        server: Option<Value>,
    ) -> bool {
        self.open_channel(
            |ch| json!({ "t": format!("{}-open", route.service), "ch": ch, "route": route, "server": server }),
            channel,
            events,
            Box::new(|| {}),
            Box::new(|| {}),
        )
        .await
    }

    /// Notify the worker that a storage route went down or was permanently removed.
    pub fn storage_down(&self, route_id: &str, removed: bool) {
        let mut state = self.0.state.lock().unwrap();
        self.post(&mut state, &json!({ "t": "storage-down", "routeId": route_id, "removed": removed }));
    }

    async fn open_channel(
        &self,
        open_message: impl FnOnce(u32) -> Value,
        channel: Channel,
        mut events: mpsc::UnboundedReceiver<ChannelEvent>,
        on_fail: OnFail,
        on_close: Box<dyn FnOnce() + Send>,
    ) -> bool {
        let (opened, opening) = oneshot::channel();
        let ch = {
            let mut state = self.0.state.lock().unwrap();
            let Some(generation) = self.ensure(&mut state) else {
                drop(state);
                on_close();
                return false;
            };
            state.next = state.next.wrapping_add(1).max(1);
            let ch = state.next;
            state.channels.insert(
                ch,
                Slot { generation, channel: channel.clone(), opened: Some(opened), consumed: HashMap::new(), on_fail: Some(on_fail) },
            );
            let message = open_message(ch);
            self.post(&mut state, &message);
            ch
        };
        let pump = self.clone();
        tokio::spawn(async move {
            let mut on_close = Some(on_close);
            while let Some(event) = events.recv().await {
                let mut state = pump.0.state.lock().unwrap();
                // Only the process that opened this channel hears about it.
                let generation = state.process.as_ref().map(|p| p.generation);
                let owned = state.channels.get(&ch).is_some_and(|s| Some(s.generation) == generation);
                match event {
                    ChannelEvent::Message(value) if owned => {
                        pump.post(&mut state, &json!({ "t": "message", "ch": ch, "value": value }))
                    }
                    ChannelEvent::Message(_) => {}
                    ChannelEvent::Binary(_, _, done) if !owned => {
                        let _ = done.send(());
                    }
                    ChannelEvent::Binary(id, bytes, done) => {
                        state.sequence = state.sequence.wrapping_add(1);
                        let seq = state.sequence;
                        let Some(slot) = state.channels.get_mut(&ch) else { continue };
                        slot.consumed.insert(seq, done);
                        let name = id.to_value().to_string();
                        let mut body = Vec::with_capacity(10 + name.len() + bytes.len());
                        body.extend_from_slice(&ch.to_le_bytes());
                        body.extend_from_slice(&seq.to_le_bytes());
                        body.extend_from_slice(&(name.len() as u16).to_le_bytes());
                        body.extend_from_slice(name.as_bytes());
                        body.extend_from_slice(&bytes);
                        if let Some(process) = &state.process {
                            let _ = process.out.send(frame(1, &body));
                        }
                    }
                    ChannelEvent::Closed { code, .. } => {
                        if let Some(mut slot) = state.channels.remove(&ch)
                            && let Some(opened) = slot.opened.take()
                        {
                            let _ = opened.send(false);
                        }
                        if owned {
                            pump.post(&mut state, &json!({ "t": "closed", "ch": ch, "code": code }));
                        }
                        drop(state);
                        if let Some(on_close) = on_close.take() {
                            on_close();
                        }
                        return;
                    }
                    ChannelEvent::Open(_) | ChannelEvent::Path(_) => {}
                }
            }
            if let Some(on_close) = on_close.take() {
                on_close();
            }
        });
        tokio::select! {
            ok = opening => ok.unwrap_or(false),
            _ = channel_closed(&channel) => false,
        }
    }

    fn receive(&self, generation: u64, kind: u8, body: &[u8]) {
        if kind == 1 {
            return self.receive_binary(generation, body);
        }
        let Ok(message) = serde_json::from_slice::<Value>(body) else { return };
        let ch = message.get("ch").and_then(Value::as_u64).unwrap_or(0) as u32;
        let seq = message.get("seq").and_then(Value::as_u64).unwrap_or(0) as u32;
        let mut state = self.0.state.lock().unwrap();
        if ch != 0 && state.channels.get(&ch).is_some_and(|s| s.generation != generation) {
            return;
        }
        match message.get("t").and_then(Value::as_str).unwrap_or("") {
            "opened" => {
                let ok = message.get("ok") == Some(&Value::Bool(true));
                if let Some(opened) = state.channels.get_mut(&ch).and_then(|s| s.opened.take()) {
                    let _ = opened.send(ok);
                }
            }
            "failed" => {
                if let Some(mut slot) = state.channels.remove(&ch) {
                    drop(state);
                    if let Some(on_fail) = slot.on_fail.take() {
                        on_fail();
                    }
                    if let Some(opened) = slot.opened.take() {
                        let _ = opened.send(false);
                    }
                    slot.channel.close();
                }
            }
            "close" => {
                if let Some(slot) = state.channels.remove(&ch) {
                    drop(state);
                    slot.channel.close();
                }
            }
            "expires" => {
                if let (Some(slot), Some(at)) = (state.channels.get(&ch), message.get("at").and_then(Value::as_f64)) {
                    slot.channel.set_expires(at as i64);
                }
            }
            "send" => {
                let Some(slot) = state.channels.get(&ch) else {
                    drop(state);
                    return self.reply(generation, &json!({ "t": "sent", "seq": seq, "ok": false }));
                };
                let sending = slot.channel.send(message.get("value").unwrap_or(&Value::Null));
                drop(state);
                self.reply_sent(generation, seq, sending);
            }
            "consumed" => {
                if let Some(done) = state.channels.get_mut(&ch).and_then(|s| s.consumed.remove(&seq)) {
                    let _ = done.send(());
                }
            }
            "guidance-request" => {
                let route = message.get("route").and_then(Value::as_str).unwrap_or("").to_owned();
                let call = message.get("call").cloned().unwrap_or(Value::Null);
                let stop = Stop::new();
                state.aborts.insert((generation, seq), stop.clone());
                drop(state);
                let worker = self.clone();
                tokio::spawn(async move {
                    let reply = worker.guidance_request(&route, call, &stop).await;
                    let pending = worker.0.state.lock().unwrap().aborts.remove(&(generation, seq)).is_some();
                    if pending {
                        worker.reply(generation, &json!({ "t": "guidance-reply", "seq": seq, "reply": reply }));
                    }
                });
            }
            "guidance-abort" => {
                if let Some(stop) = state.aborts.remove(&(generation, seq)) {
                    stop.stop();
                }
            }
            "log" => {
                drop(state);
                if let Some(line) = message.get("line").and_then(Value::as_str) {
                    let line: String = line.chars().filter(|c| !c.is_control()).take(300).collect();
                    crate::sys::log_error(&format!("Nostreka AI worker: {line}"));
                }
            }
            "notify" => {
                drop(state);
                let event = message.get("message").unwrap_or(&Value::Null);
                let ok = self.0.notify.get().is_some_and(|notify| notify(event));
                self.reply(generation, &json!({ "t": "sent", "seq": seq, "ok": ok }));
            }
            "ownerLibraryNeed" => {
                let needed = message.get("needed") == Some(&Value::Bool(true));
                drop(state);
                if let Some(tx) = &self.0.on_owner_library_need {
                    let _ = tx.send(needed);
                }
            }
            _ => {}
        }
    }

    fn receive_binary(&self, generation: u64, body: &[u8]) {
        if body.len() < 10 {
            return;
        }
        let ch = u32::from_le_bytes(body[0..4].try_into().unwrap());
        let seq = u32::from_le_bytes(body[4..8].try_into().unwrap());
        let length = u16::from_le_bytes(body[8..10].try_into().unwrap()) as usize;
        let id = body
            .get(10..10 + length)
            .and_then(|name| serde_json::from_slice::<Value>(name).ok())
            .and_then(|id| MessageId::from_value(&id));
        let state = self.0.state.lock().unwrap();
        let (Some(slot), Some(id)) = (state.channels.get(&ch).filter(|s| s.generation == generation), id) else {
            drop(state);
            return self.reply(generation, &json!({ "t": "sent", "seq": seq, "ok": false }));
        };
        let sending = slot.channel.send_binary(id, body[10 + length..].to_vec());
        drop(state);
        self.reply_sent(generation, seq, sending);
    }

    fn reply_sent(&self, generation: u64, seq: u32, sending: futures_util::future::BoxFuture<'static, Result<(), super::channel::Disconnected>>) {
        let worker = self.clone();
        tokio::spawn(async move {
            let ok = sending.await.is_ok();
            worker.reply(generation, &json!({ "t": "sent", "seq": seq, "ok": ok }));
        });
    }

    /// Provide or clear the local Seszat host session used for owner-library registration.
    pub fn set_local_host(&self, host: Option<Value>) {
        let mut state = self.0.state.lock().unwrap();
        let was_running = state.process.is_some();
        state.local_host = host.clone();
        if host.is_some() && !was_running {
            // ensure() replays state.local_host immediately after init; do not post twice.
            if self.ensure(&mut state).is_none() {
                let delay = Self::backoff(&mut state);
                drop(state);
                self.restart_later(delay);
            }
            return;
        }
        self.post(&mut state, &json!({ "t": "local-host", "host": host }));
    }

    /// Deliver the confirmed connected list of active `access: "sync"` route IDs and
    /// `access: "import"` source IDs so the worker can retire revoked grants.
    pub fn sync_routes(&self, active: Vec<String>, import_sources: Vec<String>, has_cache_file: bool) {
        let mut state = self.0.state.lock().unwrap();
        state.confirmed_sync_routes = Some(active.clone());
        state.confirmed_import_sources = Some(import_sources.clone());
        if state.process.is_none() && !has_cache_file {
            return;
        }
        if state.process.is_none() {
            let _ = self.ensure(&mut state);
        }
        self.post(&mut state, &json!({ "t": "sync-routes", "active": active, "importSources": import_sources }));
    }

    /// Where the worker's phone notifications go. Set once, after the directory exists.
    pub fn set_notify(&self, notify: Notify) {
        let _ = self.0.notify.set(notify);
    }

    /// Deliver the devices of a confirmed connected list that hold a host route
    /// here. The worker drops the notification keys of every other device.
    pub fn notify_devices(&self, devices: Vec<String>) {
        let mut state = self.0.state.lock().unwrap();
        state.confirmed_devices = Some(devices.clone());
        self.post(&mut state, &json!({ "t": "notify-devices", "devices": devices }));
    }

    // ---- Tet guidance this host receives as a device ---------------------

    /// Hold a confirmed device-side guidance channel for tools jobs, library sync, or repo import.
    pub fn add_guidance(&self, route: &Route, channel: Channel, mut events: mpsc::UnboundedReceiver<ChannelEvent>) {
        let is_persistent = matches!(
            route.guidance.as_ref().and_then(|g| g.get("access")).and_then(Value::as_str),
            Some("sync" | "import")
        );
        let grant = json!({ "guidance": route.guidance, "peer": route.host });
        {
            let mut state = self.0.state.lock().unwrap();
            if is_persistent {
                let _ = self.ensure(&mut state);
            }
            state.guidance.insert(route.id.clone(), Guidance { channel: channel.clone(), grant: grant.clone(), next: 0, waiting: HashMap::new() });
            self.post(&mut state, &json!({ "t": "guidance", "route": route.id, "grant": grant }));
        }
        let worker = self.clone();
        let id = route.id.clone();
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                match event {
                    ChannelEvent::Message(reply) => {
                        let mut state = worker.0.state.lock().unwrap();
                        let key = reply.get("id").and_then(Value::as_u64).map(|k| k as u32);
                        if let Some(waiter) = state
                            .guidance
                            .get_mut(&id)
                            .filter(|g| g.channel.same(&channel))
                            .and_then(|g| key.and_then(|k| g.waiting.remove(&k)))
                        {
                            let _ = waiter.send(json!({ "status": reply.get("status"), "data": reply.get("data") }));
                        }
                    }
                    ChannelEvent::Closed { .. } => {
                        worker.remove_guidance(&id, Some(&channel));
                        return;
                    }
                    _ => {}
                }
            }
        });
    }

    /// The guidance channel closed (transiently or on route drop).
    /// Confirmed sync revocations are reconciled separately via `sync_routes()`.
    pub fn remove_guidance(&self, route: &str, channel: Option<&Channel>) {
        let mut state = self.0.state.lock().unwrap();
        if state.guidance.get(route).is_some_and(|g| channel.is_none_or(|c| g.channel.same(c))) {
            state.guidance.remove(route);
            self.post(&mut state, &json!({ "t": "guidance", "route": route, "grant": Value::Null }));
        }
    }

    async fn guidance_request(&self, route: &str, call: Value, stop: &Stop) -> Value {
        let (id, channel, reply) = {
            let mut state = self.0.state.lock().unwrap();
            let Some(guidance) = state.guidance.get_mut(route) else { return Value::Null };
            if !guidance.channel.active() || guidance.waiting.len() >= 16 {
                return Value::Null;
            }
            guidance.next += 1;
            let id = guidance.next;
            let (tx, rx) = oneshot::channel();
            guidance.waiting.insert(id, tx);
            (id, guidance.channel.clone(), rx)
        };
        if channel.send(&json!({ "id": id, "call": call })).await.is_err() {
            return Value::Null;
        }
        let result = tokio::select! {
            reply = reply => reply.ok(),
            _ = tokio::time::sleep(Duration::from_secs(30)) => None,
            _ = stop.wait() => None,
        };
        match result {
            Some(reply) if channel.active() => reply,
            _ => {
                if let Some(guidance) = self.0.state.lock().unwrap().guidance.get_mut(route) {
                    guidance.waiting.remove(&id);
                }
                let _ = channel.send(&json!({ "id": id, "abort": true })).await;
                Value::Null
            }
        }
    }
}

async fn channel_closed(channel: &Channel) {
    while channel.active() {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}
