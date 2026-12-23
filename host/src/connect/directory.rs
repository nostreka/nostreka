// SPDX-License-Identifier: MPL-2.0
//! The operator's view of the Connect directory, as `operator()` in
//! `connect/directory.mjs`. A directory can withdraw authority, never restore
//! it: withdrawals are recorded before a channel opens, including after a crash.
//! Every verified snapshot stays valid for at most 15 seconds.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;
use tokio::sync::mpsc;

use super::api::{ApiError, ConnectClient};
use super::binding::{check_operator, read_binding, require_binding};
use super::control::{CanOpen, Control, ControlEvent};
use super::routes::Routes;
use super::{Route, Stop, now_ms, valid_id};

fn error(status: u16, message: &str) -> ApiError {
    ApiError { status: Some(status), message: message.into(), revoked: matches!(status, 401 | 403) }
}

fn internal(message: &str) -> ApiError {
    ApiError { status: None, message: message.into(), revoked: false }
}

/// The local record of retired grants and blocked devices: `history()`.
struct History {
    db: Connection,
    operator: String,
}

impl History {
    fn open(file: &Path, operator: &str) -> Result<Self, ApiError> {
        let mut path = file.as_os_str().to_owned();
        path.push(".fleet.sqlite");
        let db = Connection::open(PathBuf::from(path)).map_err(|_| internal("Cannot open the Fleet history."))?;
        db.busy_timeout(Duration::from_secs(1)).map_err(|_| internal("Cannot open the Fleet history."))?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS routes (id TEXT PRIMARY KEY, operator TEXT, retired INTEGER);
             CREATE TABLE IF NOT EXISTS blocked (id TEXT PRIMARY KEY)",
        )
        .map_err(|_| internal("Cannot open the Fleet history."))?;
        Ok(Self { db, operator: operator.to_owned() })
    }

    fn block(&self, id: &str) -> rusqlite::Result<()> {
        self.db.execute("INSERT OR IGNORE INTO blocked VALUES (?)", [id]).map(|_| ())
    }

    fn blocked(&self, id: &str) -> rusqlite::Result<bool> {
        self.db.query_row("SELECT 1 FROM blocked WHERE id=?", [id], |_| Ok(())).optional().map(|r| r.is_some())
    }

    fn revoke(&self, id: &str) -> rusqlite::Result<()> {
        self.db.execute("INSERT OR REPLACE INTO routes VALUES (?,?,1)", params![id, self.operator]).map(|_| ())
    }

    fn retired(&self, id: &str) -> rusqlite::Result<bool> {
        self.db
            .query_row("SELECT 1 FROM routes WHERE id=? AND retired=1", [id], |_| Ok(()))
            .optional()
            .map(|r| r.is_some())
    }

    fn observe(&self, status: &Value, manager: &str) -> Result<HashSet<String>, ApiError> {
        let failed = |_| internal("Cannot update the Fleet history.");
        let mut live = HashSet::new();
        self.db.execute_batch("BEGIN IMMEDIATE").map_err(failed)?;
        let result = (|| -> rusqlite::Result<()> {
            for device in status.get("devices").and_then(Value::as_array).into_iter().flatten() {
                if device.get("blocked").is_some_and(truthy)
                    && let Some(id) = device.get("id").and_then(Value::as_str)
                {
                    self.block(id)?;
                }
            }
            for route in status.get("routes").and_then(Value::as_array).into_iter().flatten() {
                let host = route.get("host").and_then(Value::as_str);
                let device = route.get("device").and_then(Value::as_str);
                if route.is_null() || (host != Some(&self.operator) && device != Some(&self.operator)) {
                    continue;
                }
                let Some(id) = route.get("id").and_then(Value::as_str).filter(|id| valid_id(id)) else { continue };
                let (Some(host), Some(device)) = (host, device) else {
                    self.revoke(id)?;
                    continue;
                };
                if route.get("pending").is_some_and(truthy) || self.blocked(host)? || self.blocked(device)? || self.retired(id)? {
                    self.revoke(id)?;
                } else {
                    live.insert(id.to_owned());
                }
            }
            let mut active = self.db.prepare("SELECT id FROM routes WHERE operator=? AND retired=0")?;
            let ids: Vec<String> = active.query_map([&self.operator], |row| row.get(0))?.collect::<Result<_, _>>()?;
            for id in ids {
                if !live.contains(&id) {
                    self.revoke(&id)?;
                }
            }
            Ok(())
        })();
        match result {
            Ok(()) => self.db.execute_batch("COMMIT").map_err(failed)?,
            Err(_) => {
                let _ = self.db.execute_batch("ROLLBACK");
                return Err(internal("Cannot update the Fleet history."));
            }
        }
        if self.blocked(&self.operator).map_err(failed)? || self.blocked(manager).map_err(failed)? {
            return Err(error(403, "Blocked operator or owner."));
        }
        Ok(live)
    }

    fn allow(&self, route: &Route) -> rusqlite::Result<bool> {
        if self.retired(&route.id)? || self.blocked(&route.host)? || self.blocked(&route.device)? {
            return Ok(false);
        }
        // A new edit envelope cannot revive a contact this operator already retired.
        if let Some(tet) = &route.tet_route_id
            && self.retired(tet)?
        {
            return Ok(false);
        }
        if route.expires.is_some_and(|e| e <= now_ms()) {
            self.revoke(&route.id)?;
            return Ok(false);
        }
        self.db.execute("INSERT OR IGNORE INTO routes VALUES (?,?,0)", params![route.id, self.operator])?;
        Ok(true)
    }
}

fn truthy(value: &Value) -> bool {
    super::truthy(Some(value))
}

/// Change hints for one watched service: `observe(service, signal, hint)`.
pub trait Observer: Send + Sync + 'static {
    fn observe(&self, service: String, stop: Arc<Stop>, hint: Arc<dyn Fn() + Send + Sync>) -> BoxFuture<'static, ()>;
}

pub type Reconcile = Arc<dyn Fn(Vec<Route>) -> BoxFuture<'static, Result<(), ApiError>> + Send + Sync>;

// Do not acknowledge a withdrawal until the engine has stopped the linked
// work and removed the grant from its private session store.
fn peer_retired(file: &Path, id: &str) -> bool {
    let mut path = file.as_os_str().to_owned();
    path.push(".peers.sqlite");
    let path = PathBuf::from(path);
    if !path.exists() {
        return true;
    }
    let Ok(db) = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return false;
    };
    db.query_row("SELECT NOT EXISTS(SELECT 1 FROM peers WHERE id=?)", [id], |row| row.get::<_, bool>(0))
        .unwrap_or(false)
}

pub struct Options {
    pub services: Vec<String>,
    pub peer: Arc<AtomicBool>,
    pub select: Arc<dyn Fn(&Route) -> bool + Send + Sync>,
    pub reconcile: Option<Reconcile>,
    pub observer: Option<Arc<dyn Observer>>,
}

#[derive(Default)]
struct State {
    control: Option<Control>,
    version: Option<Value>,
    dirty: bool,
    terminal: Option<ApiError>,
    retry_at: i64,
    backoff: u64,
    generation: u64,
    requested: Vec<String>,
    allowed: Vec<Route>,
    browser: bool,
    checked: i64,
    mono: Option<Instant>,
    watchers: HashMap<String, Arc<Stop>>,
    /// Cancels the refresh of the current generation, as `attemptController`.
    attempt: Arc<Stop>,
    /// When `<binding>.connected` last recorded a verified refresh.
    marked: Option<Instant>,
}

struct Inner {
    saved: Value,
    file: PathBuf,
    client: ConnectClient,
    local: Mutex<History>,
    routes: Routes,
    options: Options,
    state: Mutex<State>,
    refresh: tokio::sync::Mutex<()>,
    stopped: AtomicBool,
}

#[derive(Clone)]
pub struct Directory(Arc<Inner>);

impl Directory {
    pub fn new(saved: Value, file: &Path, client: ConnectClient, routes: Routes, options: Options) -> Result<Self, ApiError> {
        require_binding(&saved)?;
        let local = History::open(file, &client.id)?;
        Ok(Self(Arc::new(Inner {
            saved,
            file: file.to_owned(),
            client,
            local: Mutex::new(local),
            routes,
            options,
            state: Mutex::new(State { dirty: true, backoff: 500, attempt: Stop::new(), ..Default::default() }),
            refresh: tokio::sync::Mutex::new(()),
            stopped: AtomicBool::new(false),
        })))
    }

    fn stopped(&self) -> bool {
        self.0.stopped.load(Ordering::SeqCst)
    }

    /// Bound directory freshness by the same 15 s as a control lease.
    pub fn authorized(&self) -> bool {
        let state = self.0.state.lock().unwrap();
        Self::authorized_locked(&self.0, &state)
    }

    fn authorized_locked(inner: &Inner, state: &State) -> bool {
        let age = now_ms() - state.checked;
        !inner.stopped.load(Ordering::SeqCst)
            && state.version.is_some()
            && state.control.as_ref().is_some_and(Control::active)
            && (0..15_000).contains(&age)
            && state.mono.is_some_and(|m| m.elapsed() < Duration::from_secs(15))
    }

    /// Whether the last confirmed listing grants this device a Browser. None without a current one.
    /// A single withdrawal does not count: the next listing can name a replacement.
    pub fn grants_browser(&self) -> Option<bool> {
        let state = self.0.state.lock().unwrap();
        Self::authorized_locked(&self.0, &state).then_some(state.browser)
    }

    /// `canOpen()`: a new channel needs a fresh snapshot that matches control.
    pub fn can_open(&self) -> bool {
        let state = self.0.state.lock().unwrap();
        Self::authorized_locked(&self.0, &state)
            && state.control.as_ref().map(Control::version) == state.version
            && !state.dirty
            && state.retry_at == 0
    }

    /// Send a phone notification on the current control socket. False when
    /// there is no fresh snapshot or socket, so the caller can retry later.
    pub fn notify(&self, event: &Value) -> bool {
        let control = {
            let state = self.0.state.lock().unwrap();
            if !Self::authorized_locked(&self.0, &state) {
                return false;
            }
            state.control.clone()
        };
        control.is_some_and(|control| control.notify(event))
    }

    fn check_binding(&self) -> Result<(), ApiError> {
        match read_binding(&self.0.file) {
            Ok(Some(current)) if current == self.0.saved => Ok(()),
            _ => Err(error(403, "Binding changed.")),
        }
    }

    fn invalidate(&self, state: &mut State) {
        state.dirty = true;
        state.version = None;
        state.checked = 0;
        state.mono = None;
        state.allowed.clear();
    }

    /// Drop the control socket and every channel; the next tick starts over.
    pub fn reset(&self) {
        let old = {
            let mut state = self.0.state.lock().unwrap();
            state.generation += 1;
            state.attempt.stop();
            state.attempt = Stop::new();
            state.requested.clear();
            self.invalidate(&mut state);
            state.control.take()
        };
        self.0.routes.update(Vec::new(), None, None, None);
        self.watch(Vec::new());
        if let Some(old) = old {
            old.close_intentionally();
        }
    }

    pub fn close(&self) {
        if self.0.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        self.reset();
    }

    fn watch(&self, requested: Vec<String>) {
        let Some(observer) = self.0.options.observer.clone() else { return };
        let mut state = self.0.state.lock().unwrap();
        state.watchers.retain(|service, stop| {
            let keep = requested.contains(service);
            if !keep {
                stop.stop();
            }
            keep
        });
        for service in requested {
            if state.watchers.contains_key(&service) || !self.0.options.services.contains(&service) || self.stopped() {
                continue;
            }
            let stop = Stop::new();
            state.watchers.insert(service.clone(), stop.clone());
            let directory = self.clone();
            let observer = observer.clone();
            tokio::spawn(async move {
                let pending = Arc::new(AtomicBool::new(false));
                let hint: Arc<dyn Fn() + Send + Sync> = {
                    let (directory, stop, service, pending) = (directory.clone(), stop.clone(), service.clone(), pending.clone());
                    Arc::new(move || {
                        if stop.stopped() || pending.swap(true, Ordering::SeqCst) {
                            return;
                        }
                        let (directory, stop, service, pending) = (directory.clone(), stop.clone(), service.clone(), pending.clone());
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(300)).await;
                            pending.store(false, Ordering::SeqCst);
                            if stop.stopped() || !directory.authorized() {
                                return;
                            }
                            let control = directory.0.state.lock().unwrap().control.clone();
                            if let Some(control) = control {
                                control.hint(&service);
                            }
                        });
                    })
                };
                while !stop.stopped() {
                    // Errors are ignored here: recheck the local session before resuming.
                    observer.observe(service.clone(), stop.clone(), hint.clone()).await;
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(4)) => {}
                        _ = stop.wait() => {}
                    }
                }
            });
        }
    }

    fn watch_allowed(&self) {
        let requested = {
            let state = self.0.state.lock().unwrap();
            let now = now_ms();
            state
                .requested
                .iter()
                .filter(|service| {
                    *service != "tools"
                        && state.allowed.iter().any(|r| {
                            r.side == "host" && &r.service == *service && r.expires.is_none_or(|e| e > now)
                        })
                })
                .cloned()
                .collect()
        };
        self.watch(requested);
    }

    fn revoked(&self, id: &str) {
        if self.stopped() {
            return;
        }
        let failed = {
            let local = self.0.local.lock().unwrap();
            let state = self.0.state.lock().unwrap();
            std::iter::once(id.to_owned())
                .chain(state.allowed.iter().filter(|r| r.tet_route_id.as_deref() == Some(id)).map(|r| r.id.clone()))
                .try_for_each(|id| local.revoke(&id))
                .is_err()
        };
        if failed {
            self.0.state.lock().unwrap().terminal = Some(internal("Cannot record a withdrawal."));
            return self.reset();
        }
        let allowed = {
            let mut state = self.0.state.lock().unwrap();
            state.allowed.retain(|r| r.id != id && r.tet_route_id.as_deref() != Some(id));
            state.allowed.clone()
        };
        self.0.routes.prune(&allowed);
        self.watch_allowed();
        let has_control = {
            let mut state = self.0.state.lock().unwrap();
            state.dirty = true;
            state.control.is_some()
        };
        if has_control && !self.stopped() {
            let directory = self.clone();
            tokio::spawn(async move {
                let _ = directory.tick().await;
            });
        }
    }

    async fn incoming(&self, id: String, offer: u32, source: Control) {
        let refuse = |source: &Control| source.refuse(offer);
        let retired = self.0.local.lock().unwrap().retired(&id).unwrap_or(true);
        {
            let mut state = self.0.state.lock().unwrap();
            if self.stopped() || !state.control.as_ref().is_some_and(|c| c.same(&source)) || retired {
                drop(state);
                return refuse(&source);
            }
            if Some(source.version()) != state.version || !state.allowed.iter().any(|r| r.id == id) {
                state.dirty = true;
            }
        }
        let _ = self.tick().await;
        let ready = self.0.state.lock().unwrap().control.as_ref().is_some_and(|c| c.same(&source)) && self.can_open();
        let retired = self.0.local.lock().unwrap().retired(&id).unwrap_or(true);
        if ready && !retired {
            self.0.routes.incoming(&id, offer, &source).await;
        }
        refuse(&source);
    }

    async fn events(self, source: Control, mut events: mpsc::UnboundedReceiver<ControlEvent>) {
        loop {
            // A closed socket reports everything before it ends; then this loop ends with it.
            let event = tokio::select! {
                biased;
                event = events.recv() => match event { Some(event) => event, None => return },
                _ = source.closed() => match events.try_recv() { Ok(event) => event, Err(_) => return },
            };
            let current = self.0.state.lock().unwrap().control.as_ref().is_some_and(|c| c.same(&source));
            match event {
                ControlEvent::Changed if current && !self.stopped() => {
                    // A notification says the directory changed, not which grants ended.
                    // Keep serving verified routes inside their existing 15-second lease.
                    {
                        let mut state = self.0.state.lock().unwrap();
                        state.dirty = true;
                        state.retry_at = 0;
                    }
                    let directory = self.clone();
                    tokio::spawn(async move {
                        let _ = directory.tick().await;
                    });
                }
                ControlEvent::Offer { id, channel } => {
                    let directory = self.clone();
                    let source = source.clone();
                    tokio::spawn(async move { directory.incoming(id, channel, source).await });
                }
                ControlEvent::Lost(_) => {
                    if current {
                        self.reset();
                    }
                    return;
                }
                ControlEvent::Watch(list) if current => {
                    self.0.state.lock().unwrap().requested = list;
                    self.watch_allowed();
                }
                _ => {}
            }
        }
    }

    /// One refresh when the directory is dirty or older than 10 seconds.
    /// Boxed: refreshes, control events and revocations schedule each other.
    pub fn tick(&self) -> BoxFuture<'static, Result<(), ApiError>> {
        let directory = self.clone();
        Box::pin(async move { directory.tick_now().await })
    }

    async fn tick_now(&self) -> Result<(), ApiError> {
        if let Some(terminal) = self.0.state.lock().unwrap().terminal.clone() {
            return Err(terminal);
        }
        if self.stopped() {
            return Ok(());
        }
        if let Err(error) = self.check_binding() {
            self.reset();
            return Err(error);
        }
        {
            let has_version = self.0.state.lock().unwrap().version.is_some();
            if has_version && !self.authorized() {
                self.reset();
            }
        }
        let _guard = self.0.refresh.lock().await;
        let attempt = {
            let mut state = self.0.state.lock().unwrap();
            if now_ms() < state.retry_at {
                return Ok(());
            }
            if now_ms() - state.checked >= 6_000 || state.mono.is_none_or(|m| m.elapsed() >= Duration::from_secs(6)) {
                state.dirty = true;
            }
            if !state.dirty {
                return Ok(());
            }
            (state.generation, state.attempt.clone())
        };
        let (attempt, cancel) = attempt;
        // A reset or close cancels the attempt, including a request in flight.
        let result = tokio::select! {
            result = self.refresh(attempt) => result,
            _ = cancel.wait() => Ok(()),
        };
        if let Err(error) = &result {
            let mut state = self.0.state.lock().unwrap();
            if self.stopped() || attempt != state.generation {
                return Ok(());
            }
            drop(state);
            self.reset();
            state = self.0.state.lock().unwrap();
            if matches!(error.status, Some(401 | 403)) {
                state.terminal = Some(error.clone());
            }
            state.retry_at = now_ms() + (state.backoff as f64 * (0.8 + rand_unit() * 0.4)) as i64;
            state.backoff = (state.backoff * 2).min(30_000);
        }
        result
    }

    async fn refresh(&self, attempt: u64) -> Result<(), ApiError> {
        let current = || !self.stopped() && self.0.state.lock().unwrap().generation == attempt;
        let manager = self.0.saved.get("managerId").and_then(Value::as_str).unwrap_or("").to_owned();
        loop {
            {
                let mut state = self.0.state.lock().unwrap();
                if !state.dirty || !current_locked(&self.0, &state, attempt) {
                    return Ok(());
                }
                state.dirty = false;
            }
            let start = now_ms();
            let started = Instant::now();
            // Leave room for another poll before the previous snapshot expires.
            let verified = self.0.state.lock().unwrap().version.is_some();
            let poll = async {
                if verified {
                    tokio::time::timeout(Duration::from_secs(6), self.0.client.status()).await.ok()
                } else {
                    Some(self.0.client.status().await)
                }
            };
            let status = match poll.await {
                Some(Ok(status)) => status,
                failure => {
                    if !current() {
                        return Ok(());
                    }
                    let error = failure.and_then(Result::err);
                    if error.as_ref().is_some_and(|e| e.status == Some(401)) {
                        let _ = self.0.local.lock().unwrap().block(&self.0.client.id);
                    }
                    // A timeout, a lost connection or an overloaded server keeps the
                    // verified snapshot for its remaining lease and polls again soon.
                    let transient = error.as_ref().is_none_or(|e| {
                        matches!(e.status, Some(408 | 429 | 500 | 502 | 503 | 504)) || e.is_unreachable()
                    });
                    if transient && self.authorized() {
                        self.check_binding()?;
                        let mut state = self.0.state.lock().unwrap();
                        state.dirty = true;
                        state.retry_at = now_ms() + 500;
                        return Ok(());
                    }
                    return Err(error.unwrap_or_else(|| internal("Connect request failed.")));
                }
            };
            if !current() {
                return Ok(());
            }
            if status.get("status").and_then(Value::as_str) != Some("connected") {
                self.0.local.lock().unwrap().observe(&serde_json::json!({ "devices": [], "routes": [] }), &manager)?;
                if let Some(reconcile) = &self.0.options.reconcile {
                    let _ = reconcile(Vec::new()).await;
                }
                self.reset();
                self.0.state.lock().unwrap().retry_at = now_ms() + 2000;
                return Ok(());
            }
            let live = self.0.local.lock().unwrap().observe(&status, &manager)?;
            check_operator(&self.0.saved, &self.0.client.id, &status)?;
            // A slow or malformed unrelated envelope cannot delay a withdrawal.
            let allowed = {
                let mut state = self.0.state.lock().unwrap();
                state.allowed.retain(|r| live.contains(&r.id) && r.tet_route_id.as_ref().is_none_or(|t| live.contains(t)));
                state.allowed.clone()
            };
            self.0.routes.prune(&allowed);
            self.watch_allowed();
            if self.0.state.lock().unwrap().dirty {
                continue;
            }
            let list = self.0.client.routes(&status, &manager).await?;
            if !current() {
                return Ok(());
            }
            let mut wanted = Vec::new();
            for route in list {
                if !(self.0.options.select)(&route) {
                    continue;
                }
                if route.mode != "control" && route.mode != "offline" {
                    return Err(internal("Unsupported route."));
                }
                if self.0.local.lock().unwrap().allow(&route).map_err(|_| internal("Cannot update the Fleet history."))? {
                    wanted.push(route);
                }
            }
            let allowed = {
                let mut state = self.0.state.lock().unwrap();
                state.allowed.retain(|r| wanted.iter().any(|w| w.id == r.id));
                state.allowed.clone()
            };
            self.0.routes.prune(&allowed);
            self.watch_allowed();
            if let Some(reconcile) = &self.0.options.reconcile {
                reconcile(wanted.clone()).await?;
            }
            if !current() {
                return Ok(());
            }
            for route in status.get("routes").and_then(Value::as_array).into_iter().flatten() {
                if route.get("host").and_then(Value::as_str) == Some(&self.0.client.id)
                    && route.get("pending").is_some_and(truthy)
                    && let Some(id) = route.get("id").and_then(Value::as_str)
                {
                    if route["service"] == "peer" && !peer_retired(&self.0.file, id) {
                        continue;
                    }
                    self.0.client.retire(id).await?;
                    if !current() {
                        return Ok(());
                    }
                }
            }
            let control = self.0.state.lock().unwrap().control.clone();
            let control = match control {
                Some(control) => control,
                None => {
                    let info = self.0.client.attach().await?;
                    if !current() {
                        return Ok(());
                    }
                    if info.get("instance") != status.get("instance") {
                        return Err(internal("Connect installation changed."));
                    }
                    let (events_tx, events) = mpsc::unbounded_channel();
                    let can_open: CanOpen = {
                        let directory = Arc::downgrade(&self.0);
                        Arc::new(move || directory.upgrade().is_some_and(|d| Directory(d).can_open()))
                    };
                    let peer = self.0.options.peer.load(Ordering::SeqCst);
                    let next = Control::attach(&self.0.client.origin, &info, &self.0.options.services, peer, events_tx, Some(can_open))
                        .await
                        .map_err(|e| internal(e.0))?;
                    if !current() {
                        next.close_intentionally();
                        return Ok(());
                    }
                    self.0.state.lock().unwrap().control = Some(next.clone());
                    let events: BoxFuture<'static, ()> = Box::pin(self.clone().events(next.clone(), events));
                    tokio::spawn(events);
                    if Some(&next.version()) != status.get("version") {
                        self.0.state.lock().unwrap().dirty = true;
                    }
                    next
                }
            };
            if !control.active() {
                return Err(internal("Connect disconnected."));
            }
            if self.0.state.lock().unwrap().dirty {
                continue;
            }
            self.check_binding()?;
            let age = now_ms() - start;
            let version = status.get("version").cloned().unwrap_or(Value::Null);
            {
                let state = self.0.state.lock().unwrap();
                if (state.version.is_some() && !Self::authorized_locked(&self.0, &state))
                    || version.is_null()
                    || (Some(&version) == state.version.as_ref() && Some(control.version()) != state.version)
                    || !(0..15_000).contains(&age)
                    || started.elapsed() >= Duration::from_secs(15)
                {
                    return Err(internal("Stale directory."));
                }
            }
            // HTTP can overtake the matching control event. Do not renew the
            // lease or authorize a new channel until both snapshots agree.
            if control.version() != version {
                self.0.state.lock().unwrap().dirty = true;
                return Ok(());
            }
            {
                let mut state = self.0.state.lock().unwrap();
                state.version = Some(version);
                state.checked = start;
                state.mono = Some(started);
                if !Self::authorized_locked(&self.0, &state) {
                    return Err(internal("Stale directory."));
                }
                state.allowed = wanted.clone();
                state.browser = wanted.iter().any(|r| r.side == "device" && r.service == "browser");
                // Before the update: outbound channels check canOpen() as they open.
                state.retry_at = 0;
                // The supervisor confirms an update only after such a refresh.
                if state.marked.is_none_or(|at| at.elapsed() >= Duration::from_secs(60)) {
                    state.marked = Some(Instant::now());
                    let mut mark = self.0.file.clone().into_os_string();
                    mark.push(".connected");
                    let _ = std::fs::write(mark, b"");
                }
            }
            let authorized: Arc<dyn Fn() -> bool + Send + Sync> = {
                let directory = Arc::downgrade(&self.0);
                Arc::new(move || directory.upgrade().is_some_and(|d| Directory(d).authorized()))
            };
            let revoked: Arc<dyn Fn(&str) + Send + Sync> = {
                let directory = Arc::downgrade(&self.0);
                Arc::new(move |id: &str| {
                    if let Some(d) = directory.upgrade() {
                        Directory(d).revoked(id);
                    }
                })
            };
            let subscriptions: Vec<_> = wanted.iter().filter(|r| r.side == "device" && r.service == "browser")
                .map(|r| r.id.as_str()).collect();
            control.subscribe(&subscriptions);
            self.0.routes.update(wanted, Some(control), Some(authorized), Some(revoked));
            self.watch_allowed();
            self.0.state.lock().unwrap().backoff = 500;
        }
    }
}

fn current_locked(inner: &Inner, state: &State, attempt: u64) -> bool {
    !inner.stopped.load(Ordering::SeqCst) && state.generation == attempt
}

fn rand_unit() -> f64 {
    let mut bytes = [0u8; 8];
    let _ = getrandom::fill(&mut bytes);
    (u64::from_le_bytes(bytes) >> 11) as f64 / (1u64 << 53) as f64
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn id() -> String {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).unwrap();
        super::super::encode(&bytes)
    }

    fn route(id: &str, host: &str, device: &str, side: &str, service: &str, tet: Option<&str>) -> Route {
        serde_json::from_value(json!({
            "id": id, "host": host, "device": device, "side": side, "service": service, "mode": "control",
            "origin": "https://connect.invalid", "secret": id, "token": id, "tetRouteId": tet,
        }))
        .unwrap()
    }

    /// Catches a rolled-back directory reviving deleted, retired or blocked grants after a restart.
    #[test]
    fn history_never_restores_withdrawn_grants() {
        let dir = std::env::temp_dir().join(format!("nostreka-history-{}", id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("seszat.json");
        let (me, manager, other, device) = (id(), id(), id(), id());
        let a = route(&id(), &me, &device, "host", "host", None);
        let b = route(&id(), &me, &device, "host", "host", None);
        let c = route(&id(), &other, &me, "device", "guidance", None);
        let row = |r: &Route| json!({ "id": r.id, "host": r.host, "device": r.device });
        let history = History::open(&file, &me).unwrap();
        let live = history.observe(&json!({ "devices": [], "routes": [row(&a), row(&b), row(&c)] }), &manager).unwrap();
        assert_eq!(live.len(), 3);
        assert!(history.allow(&a).unwrap() && history.allow(&b).unwrap() && history.allow(&c).unwrap());
        drop(history);

        // A restart sees `a` pending, `b` gone and `c`'s host blocked.
        let history = History::open(&file, &me).unwrap();
        let mut pending = row(&a);
        pending["pending"] = json!(true);
        let status = json!({ "devices": [{ "id": other, "blocked": true }], "routes": [pending, row(&c)] });
        assert!(history.observe(&status, &manager).unwrap().is_empty());
        drop(history);

        // The old snapshot comes back: only a new grant is accepted.
        let history = History::open(&file, &me).unwrap();
        let fresh = route(&id(), &me, &device, "host", "host", None);
        let edit = route(&id(), &me, &device, "host", "guidance", Some(&a.id));
        let all = [&a, &b, &c, &edit, &fresh];
        let live = history.observe(&json!({ "devices": [], "routes": all.iter().map(|r| row(r)).collect::<Vec<_>>() }), &manager).unwrap();
        let accepted: Vec<&str> = all.iter().filter(|r| live.contains(&r.id) && history.allow(r).unwrap()).map(|r| r.id.as_str()).collect();
        assert_eq!(accepted, [fresh.id.as_str()]);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
