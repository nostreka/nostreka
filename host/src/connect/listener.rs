// SPDX-License-Identifier: MPL-2.0
//! The operator listener for a host-only binding, as `main()` in the former
//! `connect/listener.mjs`. It holds the binding's lock, follows the directory,
//! accepts channels and acquires one scoped session per channel. The services
//! themselves run in `connect/worker.mjs` while a channel is open.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use futures_util::future::BoxFuture;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::mpsc;

use super::api::ConnectClient;
use super::binding::{binding_path, read_binding, require_binding};
use super::channel::{Channel, ChannelEvent};
use super::directory::{Directory, Observer, Options, Reconcile};
use super::existing::{Existing, parse_time, require_work_host};
use super::routes::{Current, Routes, Service};
use super::worker::Worker;
use super::{Route, Stop, truthy};
use crate::error::{AppError, AppResult};
use crate::seszat::{SeszatClient, require_person, require_personal};

/// The Seszat subscription behind `client.shell.subscribe()`.
const SHELL: &str = "orchestration.subscribeShell";

/// A scoped session of the local service, held by a `nostreka-ai session
/// --attach` child until its input closes: `attach()` in `web/host.mjs`.
/// Closing its input lets the child revoke the session and exit on its own.
struct Attached {
    frame: Value,
    stdin: Mutex<Option<ChildStdin>>,
}

impl Attached {
    fn close(&self) {
        self.stdin.lock().unwrap().take();
    }
}

async fn attach_with_flags(
    root: &Path,
    home: &Path,
    environment_id: &str,
    flag: Option<&str>,
    timeout: Duration,
    ended: impl FnOnce() + Send + 'static,
) -> Result<Arc<Attached>, ()> {
    let mut cmd = Command::new(root.join("nostreka-ai"));
    cmd.args(["session", "--attach", "--host-only"]);
    if let Some(flag) = flag {
        cmd.arg(flag);
    }
    let mut child = cmd
        .arg(home)
        .arg(root.join("seszat"))
        .arg(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ())?;
    let stdin = child.stdin.take().ok_or(())?;
    let mut stdout = child.stdout.take().ok_or(())?;
    let reap = |mut child: Child| {
        tokio::spawn(async move {
            let _ = child.wait().await;
        })
    };
    let read = async {
        let mut length = [0u8; 4];
        stdout.read_exact(&mut length).await.ok()?;
        let length = u32::from_le_bytes(length) as usize;
        if length > 65_536 {
            return None;
        }
        let mut body = vec![0u8; length];
        stdout.read_exact(&mut body).await.ok()?;
        serde_json::from_slice::<Value>(&body).ok()
    };
    let frame = tokio::time::timeout(timeout, read).await.ok().flatten();
    let Some(frame) = frame.filter(|frame| {
        frame.get("environmentId").and_then(Value::as_str) == Some(environment_id)
            && truthy(frame.get("access"))
            && !truthy(frame.get("browserProof"))
    }) else {
        drop(stdin);
        reap(child);
        return Err(());
    };
    tokio::spawn(async move {
        let mut rest = Vec::new();
        let _ = stdout.read_to_end(&mut rest).await;
        ended();
        let _ = child.wait().await;
    });
    Ok(Arc::new(Attached { frame, stdin: Mutex::new(Some(stdin)) }))
}

async fn attach(root: &Path, home: &Path, environment_id: &str, flag: Option<&str>, ended: impl FnOnce() + Send + 'static) -> Result<Arc<Attached>, ()> {
    attach_with_flags(root, home, environment_id, flag, Duration::from_secs(35), ended).await
}

fn synced_cache_path(home: &Path) -> PathBuf {
    home.join("userdata/secrets/synced-library-cache.sqlite")
}

fn tasks_bridge_path(home: &Path) -> PathBuf {
    home.join("userdata/secrets/tasks-bridge.json")
}

/// Check whether a valid, non-expired, non-retired opt-in offline cache exists on disk.
fn has_valid_synced_cache(home: &Path) -> bool {
    let path = synced_cache_path(home);
    if !path.is_file() {
        return false;
    }
    let Ok(db) = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return false;
    };
    let _ = db.busy_timeout(Duration::from_millis(500));
    let meta = |key: &str| -> Option<String> {
        db.query_row("SELECT value FROM tet_guide_cache_state WHERE key = ?", [key], |r| r.get(0))
            .optional()
            .ok()
            .flatten()
    };
    if meta("cache_enabled").as_deref() != Some("1") {
        return false;
    }
    let Some(route_id) = meta("route_id").filter(|s| !s.is_empty()) else {
        return false;
    };
    let retired = db
        .query_row("SELECT 1 FROM tet_guide_retired_routes WHERE route_id = ?", [&route_id], |_| Ok(()))
        .optional()
        .ok()
        .flatten()
        .is_some();
    if retired {
        return false;
    }
    let synced_at = meta("synced_at").and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
    let max_age_ms = meta("max_age_ms").and_then(|s| s.parse::<i64>().ok()).unwrap_or(7 * 24 * 60 * 60 * 1000);
    let age_ms = (super::now_ms() - synced_at).max(0);
    synced_at > 0 && age_ms <= max_age_ms
}

/// Check whether this host has local-only Git repository entries stored on disk.
fn has_local_repo_entries(home: &Path) -> bool {
    let path = synced_cache_path(home);
    if !path.is_file() {
        return false;
    }
    let Ok(db) = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return false;
    };
    let _ = db.busy_timeout(Duration::from_millis(500));
    db.query_row("SELECT 1 FROM tet_guide_repo_entries LIMIT 1", [], |_| Ok(()))
        .optional()
        .ok()
        .flatten()
        .is_some()
}

fn has_owner_library_local_state(home: &Path) -> bool {
    has_valid_synced_cache(home) || has_local_repo_entries(home)
}

fn notifications_path(home: &Path) -> PathBuf {
    home.join("userdata/secrets/notifications.sqlite")
}

/// Whether a paired phone registered a notification key with this host (`connect/notifier.mjs`).
fn has_notification_keys(home: &Path) -> bool {
    let path = notifications_path(home);
    if !path.is_file() {
        return false;
    }
    let Ok(db) = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return false;
    };
    let _ = db.busy_timeout(Duration::from_millis(500));
    db.query_row("SELECT 1 FROM notification_keys LIMIT 1", [], |_| Ok(()))
        .optional()
        .ok()
        .flatten()
        .is_some()
}

/// The worker keeps the local host session for the owner library and for the
/// thread watch behind phone notifications.
pub(super) fn needs_local_host(home: &Path) -> bool {
    has_owner_library_local_state(home) || has_notification_keys(home)
}

const OWNER_LIBRARY_RENEW_MARGIN_MS: i64 = 60_000;
const OWNER_LIBRARY_RETRY_BACKOFF_MS: i64 = 60_000;

enum OwnerLibraryLink {
    Managed(Arc<Attached>),
    Existing { expires: Option<i64> },
}

struct Listener {
    root: PathBuf,
    home: PathBuf,
    saved: Value,
    existing: Option<Arc<Existing>>,
    worker: Worker,
    owner_library_link: Mutex<Option<OwnerLibraryLink>>,
    owner_library_lock: tokio::sync::Mutex<()>,
    owner_library_retry_after: Mutex<i64>,
    owner_need_tx: mpsc::UnboundedSender<bool>,
}

impl Listener {
    fn environment_id(&self) -> &str {
        self.saved.get("environmentId").and_then(Value::as_str).unwrap_or("")
    }

    fn receives_guidance(&self, route: &Route) -> bool {
        route.side == "device"
            && route.service == "guidance"
            && matches!(
                route.guidance.as_ref().and_then(|g| g.get("access")).and_then(Value::as_str),
                Some("use" | "sync" | "import")
            )
            && route.guidance.as_ref().and_then(|g| g.get("environmentId")).and_then(Value::as_str) == Some(self.environment_id())
    }

    fn receives_outbound(&self, route: &Route) -> bool {
        route.side == "device" && matches!(route.service.as_str(), "storage" | "browser")
    }

    fn owner_library_needs_attach(&self) -> bool {
        let slot = self.owner_library_link.lock().unwrap();
        match slot.as_ref() {
            None => true,
            Some(OwnerLibraryLink::Managed(_)) => false,
            Some(OwnerLibraryLink::Existing { expires }) => {
                expires.is_some_and(|e| e <= super::now_ms() + OWNER_LIBRARY_RENEW_MARGIN_MS)
            }
        }
    }

    fn reset_owner_library_backoff(&self) {
        *self.owner_library_retry_after.lock().unwrap() = 0;
    }

    fn request_owner_library_host(&self) {
        if !self.owner_library_needs_attach() {
            return;
        }
        if super::now_ms() < *self.owner_library_retry_after.lock().unwrap() {
            return;
        }
        let _ = self.owner_need_tx.send(true);
    }

    async fn ensure_owner_library_host(self: &Arc<Self>, timeout: Duration) {
        let _guard = self.owner_library_lock.lock().await;
        if !self.owner_library_needs_attach() {
            return;
        }
        if super::now_ms() < *self.owner_library_retry_after.lock().unwrap() {
            return;
        }
        // If an existing-Seszat session is approaching expiry, release it before re-acquiring.
        let expired_existing = matches!(
            self.owner_library_link.lock().unwrap().as_ref(),
            Some(OwnerLibraryLink::Existing { .. })
        );
        if expired_existing {
            self.owner_library_link.lock().unwrap().take();
            self.worker.set_local_host(None);
            if let Some(existing) = &self.existing {
                existing.release(":owner-library").await;
            }
        }
        if let Some(existing) = &self.existing {
            let Ok(Ok(host)) = tokio::time::timeout(
                timeout,
                existing.acquire(":owner-library", None, None, &|| true),
            )
            .await
            else {
                *self.owner_library_retry_after.lock().unwrap() =
                    super::now_ms() + OWNER_LIBRARY_RETRY_BACKOFF_MS;
                return;
            };
            let expires = host
                .pointer("/person/expiresAt")
                .or_else(|| host.get("expiresAt"))
                .and_then(Value::as_str)
                .and_then(parse_time);
            *self.owner_library_retry_after.lock().unwrap() = 0;
            *self.owner_library_link.lock().unwrap() = Some(OwnerLibraryLink::Existing { expires });
            self.worker.set_local_host(Some(host));
            return;
        }
        let listener = self.clone();
        let Ok(link) = attach_with_flags(&self.root, &self.home, self.environment_id(), Some("--owner-library"), timeout, move || {
            listener.owner_library_link.lock().unwrap().take();
            listener.worker.set_local_host(None);
        })
        .await
        else {
            *self.owner_library_retry_after.lock().unwrap() =
                super::now_ms() + OWNER_LIBRARY_RETRY_BACKOFF_MS;
            return;
        };
        let host = json!({
            "name": self.saved.pointer("/credentials/name"),
            "environmentId": self.environment_id(),
            "url": link.frame["origin"],
            "auth": { "type": "bearer", "token": link.frame["access"] },
            "personal": true,
        });
        *self.owner_library_retry_after.lock().unwrap() = 0;
        let mut slot = self.owner_library_link.lock().unwrap();
        if slot.is_none() {
            *slot = Some(OwnerLibraryLink::Managed(link));
            drop(slot);
            self.worker.set_local_host(Some(host));
        } else {
            link.close();
        }
    }

    async fn detach_owner_library_host(&self) {
        let _guard = self.owner_library_lock.lock().await;
        *self.owner_library_retry_after.lock().unwrap() = 0;
        let previous = self.owner_library_link.lock().unwrap().take();
        self.worker.set_local_host(None);
        match previous {
            Some(OwnerLibraryLink::Managed(link)) => link.close(),
            Some(OwnerLibraryLink::Existing { .. }) => {
                if let Some(existing) = &self.existing {
                    existing.release(":owner-library").await;
                }
            }
            None => {}
        }
    }

    async fn reconcile_sync_routes(self: &Arc<Self>, wanted: &[Route]) {
        let active_sync: Vec<String> = wanted
            .iter()
            .filter(|r| {
                self.receives_guidance(r)
                    && r.guidance.as_ref().and_then(|g| g.get("access")).and_then(Value::as_str) == Some("sync")
            })
            .map(|r| r.id.clone())
            .collect();
        let active_import_sources: Vec<String> = wanted
            .iter()
            .filter(|r| {
                self.receives_guidance(r)
                    && r.guidance.as_ref().and_then(|g| g.get("access")).and_then(Value::as_str) == Some("import")
            })
            .filter_map(|r| r.guidance.as_ref()?.get("sourceId")?.as_str().map(String::from))
            .collect();
        let has_cache_file = synced_cache_path(&self.home).is_file() || tasks_bridge_path(&self.home).is_file();
        self.worker.sync_routes(active_sync.clone(), active_import_sources, has_cache_file);
        if active_sync.is_empty() {
            let _ = std::fs::remove_file(tasks_bridge_path(&self.home));
        }
        if active_sync.is_empty() && !has_local_repo_entries(&self.home) && !has_notification_keys(&self.home) {
            self.detach_owner_library_host().await;
        } else {
            self.request_owner_library_host();
        }
    }

    /// A phone keeps its notification key only while it has a host route here.
    fn reconcile_notifications(&self, wanted: &[Route]) {
        let mut devices: Vec<String> = wanted
            .iter()
            .filter(|r| r.side == "host" && r.service == "host" && !r.web.unwrap_or(false))
            .map(|r| r.device.clone())
            .collect();
        devices.sort();
        devices.dedup();
        self.worker.notify_devices(devices);
    }

    async fn serve(self: Arc<Self>, route: Route, channel: Channel, events: mpsc::UnboundedReceiver<ChannelEvent>, current: Current) -> bool {
        if !current.get() || route.side != "host" || !["host", "tools", "manage"].contains(&route.service.as_str()) {
            channel.close();
            return false;
        }
        let (host, tet, link) = match &self.existing {
            Some(existing) => {
                let check = current.clone();
                match existing.acquire(&route.id, Some(&route.service), Some(&route.device), &move || check.get()).await {
                    Ok(host) => (host, None, None),
                    Err(_) => {
                        channel.close();
                        return false;
                    }
                }
            }
            None => {
                let closing = channel.clone();
                // Direct owner conversation routes (`host`) carry an owner session subject so
                // coding agents can invoke edit_guidance on the owner's direct turns.
                // Work delegation routes (`tools`) never get an owner subject so Tet's briefs
                // cannot count as the owner's own words.
                let flag = match route.service.as_str() {
                    "host" => Some("--owner-session"),
                    "manage" => Some("--manage-settings"),
                    _ => None,
                };
                let Ok(link) = attach(&self.root, &self.home, self.environment_id(), flag, move || closing.close()).await else {
                    channel.close();
                    return false;
                };
                let host = json!({
                    "name": self.saved.pointer("/credentials/name"), "environmentId": self.environment_id(),
                    "url": link.frame["origin"], "auth": { "type": "bearer", "token": link.frame["access"] }, "personal": true,
                });
                let tet = link.frame.get("tet").cloned();
                (host, tet, Some(link))
            }
        };
        let expiry = host
            .pointer("/person/expiresAt")
            .or_else(|| host.get("expiresAt"))
            .or_else(|| link.as_ref().and_then(|l| l.frame.get("expiresAt")))
            .and_then(Value::as_str)
            .and_then(parse_time);
        if let Some(expiry) = expiry {
            channel.set_expires(expiry);
        }
        if !current.get() {
            if let Some(link) = &link {
                link.close();
            }
            channel.close();
            return false;
        }
        let on_fail: Box<dyn FnOnce() + Send> = match &self.existing {
            Some(existing) => {
                let (existing, current, id) = (existing.clone(), current.clone(), route.id.clone());
                Box::new(move || {
                    if current.get() {
                        tokio::spawn(async move { existing.release(&id).await });
                    }
                })
            }
            None => Box::new(|| {}),
        };
        // The session ends with its channel, including a refused one.
        let on_close: Box<dyn FnOnce() + Send> = match &link {
            Some(link) => {
                let link = link.clone();
                Box::new(move || link.close())
            }
            None => Box::new(|| {}),
        };
        let bound = self.worker.serve(&route, host, tet, channel.clone(), events, on_fail, on_close).await;
        if !bound && let Some(link) = link {
            link.close();
        }
        bound
    }
}

struct ListenerService(Arc<Listener>);

impl Service for ListenerService {
    fn open(&self, route: Route, channel: Channel, events: mpsc::UnboundedReceiver<ChannelEvent>, current: Current) -> BoxFuture<'static, bool> {
        let listener = self.0.clone();
        Box::pin(async move {
            if route.service == "peer" {
                if !current.get() {
                    channel.close();
                    return false;
                }
                return listener.worker.open_outbound(&route, channel, events, None).await;
            }
            if matches!(route.service.as_str(), "storage" | "browser") {
                if !listener.receives_outbound(&route) || !current.get() {
                    channel.close();
                    return false;
                }
                let server = if let (Some(existing), "browser") = (&listener.existing, route.service.as_str()) {
                    let Ok(server) = existing.browser_server().await else {
                        channel.close();
                        return false;
                    };
                    if !current.get() {
                        channel.close();
                        return false;
                    }
                    Some(server)
                } else {
                    None
                };
                return listener.worker.open_outbound(&route, channel, events, server).await;
            }
            if route.service != "guidance" {
                return listener.serve(route, channel, events, current).await;
            }
            if !listener.receives_guidance(&route) || !current.get() {
                channel.close();
                return false;
            }
            if route.guidance.as_ref().and_then(|g| g.get("access")).and_then(Value::as_str) == Some("sync") {
                listener.reset_owner_library_backoff();
                listener.request_owner_library_host();
            }
            listener.worker.add_guidance(&route, channel, events);
            true
        })
    }

    fn down(&self, route: &Route, removed: bool) {
        if route.service == "browser" {
            // Closing the channel invalidates the run bindings in the worker.
            return;
        }
        if route.service == "storage" {
            self.0.worker.storage_down(&route.id, removed);
        } else if route.service == "guidance" {
            // Never treat transient disconnects or directory reset() as permanent sync revocation.
            // Confirmed connected listings retire sync routes through reconcile_sync_routes().
            self.0.worker.remove_guidance(&route.id, None);
        } else if (removed || route.service == "manage") && let Some(existing) = self.0.existing.clone() {
            let id = route.id.clone();
            tokio::spawn(async move { existing.release(&id).await });
        }
    }
}

/// `observe(home, saved, existing, service, signal, hint)`: one coalesced
/// change bit per visible service. Titles and previews stay end to end.
struct ListenerObserver(Arc<Listener>);

impl Observer for ListenerObserver {
    fn observe(&self, _service: String, stop: Arc<Stop>, hint: Arc<dyn Fn() + Send + Sync>) -> BoxFuture<'static, ()> {
        let listener = self.0.clone();
        Box::pin(async move {
            let lifetime = Stop::new();
            let link = match &listener.existing {
                Some(_) => None,
                None => {
                    let ended = lifetime.clone();
                    match attach(&listener.root, &listener.home, listener.environment_id(), None, move || ended.stop()).await {
                        Ok(link) => Some(link),
                        Err(()) => return,
                    }
                }
            };
            let watching = async {
                let host = match (&listener.existing, &link) {
                    (Some(existing), _) => {
                        let check = stop.clone();
                        existing.acquire(":navigation", None, None, &move || !check.stopped()).await.ok()?
                    }
                    (None, Some(link)) => json!({
                        "url": link.frame["origin"], "auth": { "type": "bearer", "token": link.frame["access"] }, "personal": true,
                    }),
                    (None, None) => return None,
                };
                let url = host.get("url").and_then(Value::as_str)?.to_owned();
                let token = host.pointer("/auth/token").and_then(Value::as_str)?.to_owned();
                let client = SeszatClient::connect(&url, &token, listener.environment_id()).await.ok()?;
                let checked = match host.get("person") {
                    Some(person) if truthy(Some(person)) => require_person(&client, &url, &token, person).await,
                    _ => require_personal(&client).await,
                };
                if checked.is_ok()
                    && let Ok(mut changes) = client.stream(SHELL, client.shell_trim_options()).await
                {
                    while let Some(Ok(_)) = changes.next().await {
                        hint();
                    }
                }
                client.close().await;
                Some(())
            };
            tokio::select! {
                _ = watching => {}
                _ = stop.wait() => {}
                _ = lifetime.wait() => {}
            }
            if let Some(link) = link {
                link.close();
            }
            if let Some(existing) = &listener.existing {
                existing.release(":navigation").await;
            }
        })
    }
}

fn runtime_pid(home: &Path) -> Option<i64> {
    let record: Value = serde_json::from_str(&std::fs::read_to_string(home.join("userdata/server-runtime.json")).ok()?).ok()?;
    record.get("pid").and_then(Value::as_i64)
}

// An adopted data folder can also be served by an independent or older
// engine. Advertise links only for the bridge in the running process.
pub(crate) fn peer_available(binding: &Path, home: &Path) -> Option<bool> {
    use std::os::unix::fs::FileTypeExt;
    let mut path = binding.as_os_str().to_owned();
    path.push(".peer");
    let marker: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    Some(marker["pid"].as_i64()? == runtime_pid(home)?
        && std::fs::metadata(marker["path"].as_str()?).ok()?.file_type().is_socket())
}

/// Run the listener for the operator at `home` until the binding changes, the
/// service it serves exits, or a signal arrives. `external` selects an existing
/// Seszat installation (`seszat.json`) rather than this host's own service.
pub async fn run(root: &Path, home: &Path, external: bool) -> AppResult<()> {
    let path = binding_path(home, external);
    let denied = |_| AppError::msg("Pair this host again.");
    let Some(saved) = read_binding(&path).map_err(denied)? else { return Ok(()) };
    // On a personal host the local Tet process owns the whole binding;
    // storage-only bindings are owned exclusively by storage/main.mjs.
    if !truthy(saved.get("hostOnly")) || truthy(saved.get("storageOnly")) || truthy(saved.get("browserOnly")) {
        return Ok(());
    }
    require_binding(&saved).map_err(denied)?;
    if truthy(saved.get("home")) != external || truthy(saved.get("owner")) || (!external && truthy(saved.get("person"))) {
        return Err(AppError::msg("Wrong host binding."));
    }
    let work_home = saved.get("home").and_then(Value::as_str).map(PathBuf::from).unwrap_or_else(|| home.to_owned());
    require_work_host(&work_home).map_err(|e| AppError::msg(e.0))?;
    // A replaced listener can still be finishing a status request (30 s) or its
    // polling delay. Wait for its exclusive lock before serving the new key.
    let mut lock_path = path.as_os_str().to_owned();
    lock_path.push(".lock");
    let lock = Connection::open(PathBuf::from(lock_path)).map_err(|_| AppError::internal("lock"))?;
    lock.busy_timeout(Duration::from_secs(35)).map_err(|_| AppError::internal("lock"))?;
    if let Err(error) = lock.execute_batch("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT") {
        // Another listener for this binding is already running.
        if matches!(&error, rusqlite::Error::SqliteFailure(e, _) if e.code == rusqlite::ErrorCode::DatabaseBusy) {
            return Ok(());
        }
        return Err(AppError::internal("lock"));
    }
    let lock = Arc::new(Mutex::new(lock));
    // Clear any stale Tasks bridge descriptor left behind by a previous crashed listener.
    let _ = std::fs::remove_file(tasks_bridge_path(home));
    let client = ConnectClient::restore(saved.get("credentials").unwrap_or(&Value::Null)).map_err(denied)?;
    let device = client.id.clone();
    let existing = if external {
        let existing = Existing::new(lock.clone(), saved.clone(), root, home.to_owned()).map_err(|e| AppError::msg(e.0))?;
        let _ = existing.online();
        // After a crash no channel survived. Retire orphaned engine sessions even if Connect is offline.
        existing.reconcile(&[]).await;
        Some(existing)
    } else {
        None
    };
    let (owner_need_tx, mut owner_need_rx) = mpsc::unbounded_channel::<bool>();
    let listener = Arc::new(Listener {
        root: root.to_owned(),
        home: home.to_owned(),
        saved: saved.clone(),
        existing: existing.clone(),
        worker: Worker::new(root, home, &saved, external, Some(owner_need_tx.clone())),
        owner_library_link: Mutex::new(None),
        owner_library_lock: tokio::sync::Mutex::new(()),
        owner_library_retry_after: Mutex::new(0),
        owner_need_tx,
    });
    {
        let listener = listener.clone();
        tokio::spawn(async move {
            while let Some(needed) = owner_need_rx.recv().await {
                if needed {
                    listener.ensure_owner_library_host(Duration::from_secs(15)).await;
                }
            }
        });
    }
    // If a valid, non-expired, non-retired opt-in offline Rules & Skills cache, a local Git repo
    // or a phone's notification key exists on disk, request local Seszat attachment immediately
    // so worker turns continue while offline and phones hear about threads.
    if needs_local_host(home) {
        listener.request_owner_library_host();
    }
    let routes = Routes::new(Arc::new(ListenerService(listener.clone())));
    let services = vec!["host".to_owned(), "tools".to_owned()];
    let peer = Arc::new(AtomicBool::new(false));
    let select = {
        let peer = peer.clone();
        let (listener, services) = (listener.clone(), services.clone());
        Arc::new(move |r: &Route| {
            if r.service == "peer" {
                peer.load(Ordering::SeqCst)
            } else if r.side == "host" {
                r.service == "manage" || services.contains(&r.service)
            } else {
                listener.receives_guidance(r) || listener.receives_outbound(r)
            }
        })
    };
    let reconcile: Option<Reconcile> = {
        let existing = existing.clone();
        let listener = listener.clone();
        Some(Arc::new(move |list: Vec<Route>| {
            let existing = existing.clone();
            let listener = listener.clone();
            Box::pin(async move {
                if let Some(existing) = existing {
                    existing.reconcile(&list).await;
                }
                listener.reconcile_sync_routes(&list).await;
                listener.reconcile_notifications(&list);
                Ok(())
            })
        }))
    };
    let directory = Directory::new(
        saved.clone(),
        &path,
        client,
        routes,
        Options { services, peer: peer.clone(), select, reconcile, observer: Some(Arc::new(ListenerObserver(listener.clone()))) },
    )
    .map_err(denied)?;
    {
        let directory = directory.clone();
        listener.worker.set_notify(Box::new(move |event| directory.notify(event)));
    }

    let stop = Stop::new();
    for kind in [tokio::signal::unix::SignalKind::terminate(), tokio::signal::unix::SignalKind::interrupt()] {
        let mut signal = tokio::signal::unix::signal(kind).map_err(|_| AppError::internal("signal"))?;
        let stop = stop.clone();
        tokio::spawn(async move {
            signal.recv().await;
            stop.stop();
        });
    }
    let pid = if external { None } else { runtime_pid(home) };
    let browser_dir = work_home.join("userdata/browser");
    let mut asked: Option<Instant> = None;
    let result = async {
        while !stop.stopped() && read_binding(&path).ok().flatten().as_ref() == Some(&saved) {
            let available = peer_available(&path, &work_home).unwrap_or(false);
            if peer.swap(available, Ordering::SeqCst) != available {
                directory.reset();
            }
            if !external && (runtime_pid(home) != pid || !pid.is_some_and(|p| crate::sys::kill_exists(p as i32))) {
                return Ok(());
            }
            match &existing {
                Some(existing) if !existing.online() => {
                    listener.detach_owner_library_host().await;
                    directory.reset();
                }
                _ => {
                    if needs_local_host(home) {
                        listener.request_owner_library_host();
                    }
                    // A signal ends the loop at once; close() below cancels the refresh.
                    let tick = tokio::select! {
                        tick = directory.tick() => tick,
                        _ = stop.wait() => break,
                    };
                    if let Err(error) = tick
                        && matches!(error.status, Some(401 | 403))
                    {
                        if error.revoked {
                            listener.reconcile_sync_routes(&[]).await;
                            listener.reconcile_notifications(&[]);
                        }
                        return Ok(());
                    }
                    if directory.grants_browser() == Some(false) && browser_dir.exists() {
                        let ours = match browser_device(&browser_dir) {
                            Some(owner) => owner == device,
                            // An empty directory from AI .59 names nobody. On a shared
                            // server only the environment owner's pairing may remove it.
                            // A failed check can be temporary, so ask again later.
                            None => match &existing {
                                Some(existing) if saved.get("person").is_some_and(|p| truthy(Some(p))) => {
                                    let ask = asked.is_none_or(|at| at.elapsed() >= Duration::from_secs(60));
                                    if ask {
                                        asked = Some(Instant::now());
                                    }
                                    ask && existing.browser_server().await.is_ok()
                                }
                                _ => true,
                            },
                        };
                        if ours && directory.grants_browser() == Some(false) {
                            forget_browser(&browser_dir);
                        }
                    }
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(1500)) => {}
                _ = stop.wait() => {}
            }
        }
        Ok(())
    }
    .await;
    directory.close();
    let _ = std::fs::remove_file(tasks_bridge_path(home));
    listener.detach_owner_library_host().await;
    if let Some(existing) = &existing {
        existing.reconcile(&[]).await;
    }
    result
}

/// The Connect device whose grant set up Browser here, as in `connect/gecko.mjs`. Before the
/// device file, only saved tabs named it. An empty name matches no device.
fn browser_device(dir: &Path) -> Option<String> {
    use std::io::ErrorKind::NotFound;
    match std::fs::read_to_string(dir.join("device")) {
        Err(error) if error.kind() == NotFound => {}
        device => return Some(device.unwrap_or_default()),
    }
    let tabs = match std::fs::read(dir.join("tabs.json")) {
        Err(error) if error.kind() == NotFound => return None,
        tabs => tabs.ok().and_then(|tabs| serde_json::from_slice::<Value>(&tabs).ok()),
    };
    let Some(tabs) = tabs.as_ref().and_then(|t| t["tabs"].as_array()) else { return Some(String::new()) };
    let peer = tabs.first()?["peer"].as_str().unwrap_or_default();
    Some(if tabs.iter().all(|t| t["peer"] == peer) { peer.to_owned() } else { String::new() })
}

/// Seszat uses Browser instead of Chromium while this directory exists, so remove it only
/// when Connect confirms that this device has no Browser grant.
fn forget_browser(dir: &Path) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let unfinished = name.strip_prefix("tabs.json.").is_some_and(|id| {
            id.len() == 36 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
        });
        if ["agent.sock", "device", "tabs.json"].contains(&&*name) || unfinished {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    let _ = std::fs::remove_dir(dir);
}

/// Entry point for `nostreka-ai listen HOME [--seszat]`.
// The JS listener passes the accepted Unix connection as stdin. A process
// with the same uid as Seszat is not necessarily the authenticated server.
fn check_browser_peer(home: &Path) -> AppResult<()> {
    #[cfg(target_os = "linux")]
    let (level, option, mut value) = (libc::SOL_SOCKET, libc::SO_PEERCRED, libc::ucred { pid: 0, uid: 0, gid: 0 });
    #[cfg(target_os = "macos")]
    let (level, option, mut value) = (libc::SOL_LOCAL, libc::LOCAL_PEERPID, 0 as libc::pid_t);
    let mut size = std::mem::size_of_val(&value) as libc::socklen_t;
    // SAFETY: value is writable and size matches the platform's getsockopt payload.
    let result = unsafe {
        libc::getsockopt(0, level, option, std::ptr::addr_of_mut!(value).cast(), &mut size)
    };
    #[cfg(target_os = "linux")]
    let pid = value.pid;
    #[cfg(target_os = "macos")]
    let pid = value;
    if result != 0 || pid <= 0 || runtime_pid(home) != Some(i64::from(pid)) {
        return Err(AppError::msg("Browser connection requires the local Seszat server."));
    }
    Ok(())
}

pub fn main(root: &Path, args: &[String]) -> AppResult<()> {
    if let [operation, home] = args && operation == "--check-browser-peer" {
        return check_browser_peer(Path::new(home));
    }
    let (home, external) = match args {
        [home] => (home, false),
        [home, flag] if flag == "--seszat" => (home, true),
        _ => return Err(AppError::ExitCode(2)),
    };
    crate::sys::umask_private();
    let home = std::path::absolute(home)?;
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime.block_on(run(root, &home, external))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches another person's listener turning off the environment owner's Browser, a pairing from
    /// before the device file staying offline forever, and cleanup taking files it does not know.
    #[test]
    fn browser_cleanup_needs_its_own_device() {
        let dir = std::env::temp_dir().join(format!("nostreka-forget-{}", crate::sys::token_hex(8).unwrap()));
        std::fs::create_dir(&dir).unwrap();
        let tabs = |peers: &[&str]| {
            let tabs: Vec<_> = peers.iter().map(|peer| serde_json::json!({ "peer": peer })).collect();
            std::fs::write(dir.join("tabs.json"), serde_json::json!({ "tabs": tabs }).to_string()).unwrap();
        };
        assert_eq!(browser_device(&dir), None);
        tabs(&[]);
        assert_eq!(browser_device(&dir), None);
        tabs(&["old", "old"]);
        assert_eq!(browser_device(&dir).as_deref(), Some("old"));
        tabs(&["old", "other"]);
        assert_eq!(browser_device(&dir).as_deref(), Some(""));
        std::fs::write(dir.join("tabs.json"), "{").unwrap();
        assert_eq!(browser_device(&dir).as_deref(), Some(""));
        std::fs::write(dir.join("device"), "new").unwrap();
        assert_eq!(browser_device(&dir).as_deref(), Some("new"));
        std::fs::write(dir.join("tabs.json.0b9f5c1e-6a57-4c1b-9a51-0d5f4f0e7a11"), "").unwrap();
        std::fs::write(dir.join("tabs.json.backup"), "mine").unwrap();
        forget_browser(&dir);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_file(dir.join("tabs.json.backup")).unwrap();
        forget_browser(&dir);
        assert!(!dir.exists());
    }
}
