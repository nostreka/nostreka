// SPDX-License-Identifier: MPL-2.0
//! Sessions on an existing Seszat installation, as `connect/existing.mjs` and
//! the parts of `shared/host-grant.mjs` it uses. The listener keeps each
//! credential in this process only. The random labels let the next listener
//! retire its own sessions after a crash without touching other users.

use std::collections::HashMap;
use std::net::IpAddr;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::Url;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use tokio::process::Command;
use tokio::sync::Mutex as AsyncMutex;

use super::{Route, now_ms};
use crate::session::{MANAGE_SCOPES, SCOPES, VIEW_SCOPES, scopes_match};
use crate::seszat::{SeszatClient, SeszatError, require_personal};

const RENEW_MARGIN: i64 = 60_000;

#[derive(Debug, Clone)]
pub struct SessionError(pub String);

impl std::fmt::Display for SessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

fn fail<T>(message: &str) -> Result<T, SessionError> {
    Err(SessionError(message.into()))
}

/// `requireWorkHost(home)`: a dedicated Tet home exposes Tet only.
pub fn require_work_host(home: &Path) -> Result<(), SessionError> {
    for file in ["service.json", "userdata/secrets/tet/config.json"] {
        let state = match std::fs::read_to_string(home.join(file)) {
            Ok(state) => state,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return fail("Cannot read the host configuration."),
        };
        // Do not quote the private launcher state.
        if serde_json::from_str::<Value>(&state).is_ok_and(|v| !super::truthy(v.get("tetOnly"))) {
            return Ok(());
        }
        return fail("This host serves Tet only. Pair the Tet contact instead.");
    }
    Ok(())
}

fn local_addresses() -> Vec<IpAddr> {
    let mut list = Vec::new();
    unsafe {
        let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut head) != 0 {
            return list;
        }
        let mut cursor = head;
        while !cursor.is_null() {
            let addr = (*cursor).ifa_addr;
            if !addr.is_null() {
                match (*addr).sa_family as i32 {
                    libc::AF_INET => {
                        let v4 = &*(addr as *const libc::sockaddr_in);
                        list.push(IpAddr::from(u32::from_be(v4.sin_addr.s_addr).to_be_bytes()));
                    }
                    libc::AF_INET6 => {
                        let v6 = &*(addr as *const libc::sockaddr_in6);
                        list.push(IpAddr::from(v6.sin6_addr.s6_addr));
                    }
                    _ => {}
                }
            }
            cursor = (*cursor).ifa_next;
        }
        libc::freeifaddrs(head);
    }
    list
}

/// `endpoint(value, local)` in `shared/seszat.mjs`: HTTPS, or HTTP on this machine.
pub fn endpoint(value: &str, local: bool) -> Result<String, SessionError> {
    let url = Url::parse(value).map_err(|_| SessionError("A trusted HTTPS host or a local service is required.".into()))?;
    let host = url.host_str().unwrap_or("");
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let on_machine = host == "127.0.0.1"
        || host == "[::1]"
        || (local && bare.parse::<IpAddr>().is_ok_and(|ip| local_addresses().contains(&ip)));
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || (url.scheme() != "https" && !(url.scheme() == "http" && on_machine))
    {
        return fail("A trusted HTTPS host or a local service is required.");
    }
    Ok(url.origin().ascii_serialization())
}

/// `runtimeOrigin({ origin, port })`.
pub fn runtime_origin(record: &Value) -> Result<String, SessionError> {
    let origin = record.get("origin").and_then(Value::as_str).unwrap_or("");
    let checked = endpoint(origin, true)?;
    let url = Url::parse(&checked).map_err(|_| SessionError("Expected a local Seszat server.".into()))?;
    let port = record.get("port").and_then(Value::as_u64);
    match port {
        Some(port) if origin == format!("http://{}:{port}", url.host_str().unwrap_or("")) => Ok(origin.to_owned()),
        _ => fail("Expected a local Seszat server."),
    }
}

struct Installation {
    environment_id: String,
    local: String,
    owner_id: Value,
    label: String,
}

/// Runs the Seszat CLI of this release against one installation.
struct Cli {
    node: PathBuf,
    script: PathBuf,
}

impl Cli {
    async fn auth(&self, home: &Path, group: &str, action: &str, args: &[&str]) -> Result<Value, SessionError> {
        let json = action != "revoke";
        let mut command = Command::new(&self.node);
        command
            .arg(&self.script)
            .args(["auth", group, action, "--base-dir"])
            .arg(home)
            .args(args)
            .current_dir(home)
            .env_clear()
            .env("SESZAT_HOME", home)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for name in ["HOME", "PATH"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        if json {
            command.arg("--json");
        }
        // The CLI's output can contain credentials; never include it in an error.
        let failed = || SessionError(format!("Seszat auth {group} {action} failed."));
        let output = tokio::time::timeout(Duration::from_secs(15), command.output())
            .await
            .map_err(|_| failed())?
            .map_err(|_| failed())?;
        if !output.status.success() {
            return Err(failed());
        }
        if json { serde_json::from_slice(&output.stdout).map_err(|_| failed()) } else { Ok(Value::Null) }
    }
}

async fn verify(origin: &str, environment_id: &str) -> Result<(), SessionError> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| SessionError("Unexpected Seszat environment.".into()))?;
    let descriptor: Value = match client.get(format!("{origin}/.well-known/seszat/environment")).send().await {
        Ok(response) if response.status().is_success() => response.json().await.unwrap_or(Value::Null),
        _ => Value::Null,
    };
    if descriptor.get("environmentId").and_then(Value::as_str) != Some(environment_id)
        || descriptor.get("orchestrationProtocolVersion") != Some(&json!(2))
    {
        return fail("Unexpected Seszat environment.");
    }
    Ok(())
}

/// `host(home, tag, revoking)`: the running installation and its identity.
async fn installation(home: &Path, tag: &str, revoking: bool) -> Result<Installation, SessionError> {
    if !home.is_absolute() || tag.len() != 32 || !tag.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
        return fail("Expected an absolute operator home and random device tag.");
    }
    let dir = home.join("userdata");
    if !revoking {
        require_work_host(home)?;
    }
    for path in [home, dir.as_path()] {
        let info = std::fs::symlink_metadata(path).map_err(|_| SessionError("Unsafe Seszat home.".into()))?;
        if !info.is_dir() || info.uid() != crate::sys::getuid() || info.mode() & 0o022 != 0 {
            return fail("Unsafe Seszat home.");
        }
    }
    let environment_id = std::fs::read_to_string(dir.join("environment-id"))
        .map_err(|_| SessionError("Missing Seszat identity.".into()))?
        .trim()
        .to_owned();
    let runtime: Value = std::fs::read_to_string(dir.join("server-runtime.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .ok_or_else(|| SessionError("Missing Seszat identity.".into()))?;
    let local = runtime_origin(&runtime)?;
    let owner_id = runtime.get("ownerId").cloned().unwrap_or(Value::Null);
    if environment_id.is_empty() || !super::truthy(Some(&owner_id)) {
        return fail("Missing Seszat identity.");
    }
    // The stock revoke CLI contacts the runtime port. Reject stale records using
    // the server's own ownership check before trusting that port.
    let lock = Connection::open_with_flags(dir.join("server-owner.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| SessionError("The Seszat host is offline.".into()))?;
    lock.busy_timeout(Duration::ZERO).map_err(|_| SessionError("The Seszat host is offline.".into()))?;
    match lock.query_row("SELECT 1 FROM sqlite_schema", [], |_| Ok(())).optional() {
        Err(rusqlite::Error::SqliteFailure(error, _)) if error.code == rusqlite::ErrorCode::DatabaseBusy => {}
        _ => return fail("The Seszat host is offline."),
    }
    drop(lock);
    verify(&local, &environment_id).await?;
    Ok(Installation { environment_id, local, owner_id, label: format!("Connect {tag}") })
}

// Browser has one private endpoint per environment. A per-person pairing
// may serve that endpoint only while its subject is the admitted owner.
fn browser_owner(person: &Value, people: &Value) -> bool {
    let subject = str_of(person, "subject");
    !subject.is_empty()
        && str_of(people, "environmentOwnerSubject") == subject
        && people["people"].as_array().is_some_and(|rows| rows.iter().any(|p| str_of(p, "subject") == subject))
}

/// `personSession(session, tag)`: OIDC clients can present the same label;
/// the CLI has no HTTP request metadata.
fn person_session(session: &Value, tag: &str) -> bool {
    let client = session.get("client").unwrap_or(&Value::Null);
    let subject = session.get("subject").and_then(Value::as_str).unwrap_or("");
    let namespaced = subject.split_once(':').is_some_and(|(prefix, rest)| {
        !rest.is_empty()
            && prefix.chars().next().is_some_and(|c| c.is_ascii_lowercase())
            && prefix.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
    });
    client.get("label").and_then(Value::as_str) == Some(&format!("Connect person {tag}"))
        && client.get("deviceType").and_then(Value::as_str) == Some("bot")
        && !super::truthy(client.get("ipAddress"))
        && !super::truthy(client.get("userAgent"))
        && session.get("method").and_then(Value::as_str) == Some("bearer-access-token")
        && (subject == "cli-issued-session" || subject == "local-owner" || namespaced)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AttachMode {
    Tools,
    Host,
    Manage,
    OwnerLibrary,
}

fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

struct Held {
    host: Arc<AsyncMutex<Option<Result<Value, SessionError>>>>,
    session_id: Option<String>,
    expires: Option<i64>,
}

/// `existingSessions(db, saved)`.
pub struct Existing {
    db: Arc<Mutex<Connection>>,
    saved: Value,
    home: PathBuf,
    binding_home: PathBuf,
    cli: Cli,
    sessions: Mutex<HashMap<String, Held>>,
    retiring: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    active: Mutex<HashMap<String, Route>>,
    server: Mutex<Option<Value>>,
    /// Cached `(owner_id, environmentOwnerSubject)` for the running Seszat process.
    owner_subject: Mutex<Option<(Value, String)>>,
}

impl Existing {
    pub fn new(db: Arc<Mutex<Connection>>, saved: Value, root: &Path, binding_home: PathBuf) -> Result<Arc<Self>, SessionError> {
        db.lock()
            .unwrap()
            .execute_batch("CREATE TABLE IF NOT EXISTS sessions (tag TEXT PRIMARY KEY, route TEXT UNIQUE)")
            .map_err(|_| SessionError("Cannot open the session record.".into()))?;
        let home = PathBuf::from(str_of(&saved, "home"));
        Ok(Arc::new(Self {
            db,
            saved,
            home,
            binding_home,
            cli: Cli { node: root.join("node"), script: root.join("node_modules/@seszat/server/dist/bin.mjs") },
            sessions: Mutex::new(HashMap::new()),
            retiring: Mutex::new(HashMap::new()),
            active: Mutex::new(HashMap::new()),
            server: Mutex::new(None),
            owner_subject: Mutex::new(None),
        }))
    }

    fn cached_owner_subject(&self, owner_id: &Value) -> Option<String> {
        let slot = self.owner_subject.lock().unwrap();
        slot.as_ref().filter(|(id, _)| id == owner_id).map(|(_, s)| s.clone())
    }

    fn cache_owner_subject(&self, owner_id: &Value, subject: &str) {
        if !subject.is_empty() {
            *self.owner_subject.lock().unwrap() = Some((owner_id.clone(), subject.to_owned()));
        }
    }

    fn runtime(&self) -> Option<Value> {
        std::fs::read_to_string(self.home.join("userdata/server-runtime.json")).ok().and_then(|s| serde_json::from_str(&s).ok())
    }

    fn allowed(&self, id: &str, service: Option<&str>, device: Option<&str>) -> bool {
        let active = self.active.lock().unwrap();
        let now = now_ms();
        if id == ":navigation" {
            return active.values().any(|r| r.service == "host" && r.expires.is_none_or(|e| e > now));
        }
        if id == ":owner-library" {
            let env = self.saved.get("environmentId").and_then(Value::as_str);
            return active.values().any(|r| {
                r.side == "device"
                    && r.service == "guidance"
                    && r.guidance.as_ref().and_then(|g| g.get("access")).and_then(Value::as_str) == Some("sync")
                    && r.guidance.as_ref().and_then(|g| g.get("environmentId")).and_then(Value::as_str) == env
                    && r.expires.is_none_or(|e| e > now)
            }) || super::listener::needs_local_host(&self.binding_home);
        }
        active.get(id).is_some_and(|grant| {
            Some(grant.service.as_str()) == service && Some(grant.device.as_str()) == device && grant.expires.is_none_or(|e| e > now)
        })
    }

    /// `online()`: the same server still runs; otherwise forget every grant.
    pub fn online(&self) -> bool {
        let ok = (|| {
            let record = self.runtime()?;
            runtime_origin(&record).ok()?;
            let pid = record.get("pid").and_then(Value::as_i64)?;
            if !crate::sys::kill_exists(pid as i32) {
                return None;
            }
            let owner = record.get("ownerId").cloned().filter(|o| super::truthy(Some(o)))?;
            let mut server = self.server.lock().unwrap();
            if server.as_ref() == Some(&owner) {
                return Some(true);
            }
            *server = Some(owner);
            Some(false)
        })();
        if ok == Some(true) {
            return true;
        }
        if ok.is_none() {
            *self.server.lock().unwrap() = None;
        }
        self.active.lock().unwrap().clear();
        false
    }

    /// `release(id)`. Concurrent releases of one grant wait for each other, so
    /// none of them revokes by tag while another still awaits the session it issues.
    pub async fn release(&self, id: &str) {
        let turn = self.retiring.lock().unwrap().entry(id.to_owned()).or_default().clone();
        {
            let _turn = turn.lock().await;
            self.release_now(id).await;
        }
        let mut retiring = self.retiring.lock().unwrap();
        if retiring.get(id).is_some_and(|t| Arc::ptr_eq(t, &turn) && Arc::strong_count(t) == 2) {
            retiring.remove(id);
        }
    }

    async fn release_now(&self, id: &str) {
        let held = self.sessions.lock().unwrap().remove(id);
        let tag: Option<String> = self
            .db
            .lock()
            .unwrap()
            .query_row("SELECT tag FROM sessions WHERE route=?", [id], |row| row.get(0))
            .optional()
            .ok()
            .flatten();
        let Some(tag) = tag else { return };
        let mut session_id = held.as_ref().and_then(|h| h.session_id.clone());
        if session_id.is_none()
            && let Some(held) = &held
            && let Some(Ok(host)) = held.host.lock().await.as_ref()
        {
            session_id = host.get("sessionId").and_then(Value::as_str).map(str::to_owned);
        }
        let revoked = match session_id {
            Some(session_id) => self.revoke_session(&session_id).await,
            None => self.revoke_tag(&tag).await,
        };
        if revoked.is_ok() {
            let _ = self.db.lock().unwrap().execute("DELETE FROM sessions WHERE tag=?", [&tag]);
        }
    }

    /// `reconcile(routes)`.
    pub async fn reconcile(&self, routes: &[Route]) {
        *self.active.lock().unwrap() = routes.iter().map(|r| (r.id.clone(), r.clone())).collect();
        let rows: Vec<String> = {
            let db = self.db.lock().unwrap();
            let Ok(mut query) = db.prepare("SELECT route FROM sessions") else { return };
            query
                .query_map([], |row| row.get::<_, String>(0))
                .map(|rows| rows.filter_map(Result::ok).collect())
                .unwrap_or_default()
        };
        for route in rows {
            let live = {
                let sessions = self.sessions.lock().unwrap();
                sessions.get(&route).is_some_and(|held| held.expires.is_none_or(|e| e > now_ms()))
            };
            let granted = self.active.lock().unwrap().contains_key(&route)
                || ((route == ":navigation" || route == ":owner-library") && self.allowed(&route, None, None));
            if granted && live {
                continue;
            }
            self.release(&route).await;
        }
    }

    /// `acquire(route, currentGrant)`: the host credential for one grant.
    pub async fn acquire(&self, id: &str, service: Option<&str>, device: Option<&str>, current: &(dyn Fn() -> bool + Sync)) -> Result<Value, SessionError> {
        let stale = {
            let sessions = self.sessions.lock().unwrap();
            let expiring = sessions.get(id).and_then(|h| h.expires).is_some_and(|e| e <= now_ms() + RENEW_MARGIN);
            let orphan = !sessions.contains_key(id)
                && self.db.lock().unwrap().query_row("SELECT 1 FROM sessions WHERE route=?", [id], |_| Ok(())).optional().ok().flatten().is_some();
            expiring || orphan
        };
        if stale {
            self.release(id).await;
        }
        if !current() || !self.allowed(id, service, device) {
            return fail("Grant unavailable.");
        }
        let (cell, issuing) = {
            let mut sessions = self.sessions.lock().unwrap();
            match sessions.get(id) {
                Some(held) => (held.host.clone(), None),
                None => {
                    let mut bytes = [0u8; 16];
                    getrandom::fill(&mut bytes).map_err(|_| SessionError("Grant unavailable.".into()))?;
                    let tag = crate::sys::hex_encode(&bytes);
                    self.db
                        .lock()
                        .unwrap()
                        .execute("INSERT INTO sessions VALUES (?,?)", [&tag, id])
                        .map_err(|_| SessionError("Grant unavailable.".into()))?;
                    // Hold the new cell before anyone can see it: a concurrent
                    // acquire waits for this session instead of finding it empty.
                    let cell = Arc::new(AsyncMutex::new(None));
                    let guard = cell.clone().try_lock_owned().map_err(|_| SessionError("Grant unavailable.".into()))?;
                    sessions.insert(id.to_owned(), Held { host: cell.clone(), session_id: None, expires: None });
                    (cell, Some((tag, guard)))
                }
            }
        };
        let mode = if id == ":owner-library" {
            AttachMode::OwnerLibrary
        } else if service == Some("manage") {
            AttachMode::Manage
        } else if service == Some("host") {
            AttachMode::Host
        } else {
            AttachMode::Tools
        };
        let host = match issuing {
            Some((tag, mut slot)) => {
                let host = self.attach(&tag, mode).await;
                *slot = Some(host.clone());
                host
            }
            None => cell.lock().await.clone().unwrap_or_else(|| fail("Grant unavailable.")),
        };
        let host = match host {
            Ok(host) => host,
            Err(error) => {
                let mut sessions = self.sessions.lock().unwrap();
                if sessions.get(id).is_some_and(|h| Arc::ptr_eq(&h.host, &cell)) {
                    sessions.remove(id);
                }
                return Err(error);
            }
        };
        let expires = host
            .pointer("/person/expiresAt")
            .or_else(|| host.get("expiresAt"))
            .and_then(Value::as_str)
            .and_then(parse_time);
        let still = {
            let mut sessions = self.sessions.lock().unwrap();
            match sessions.get_mut(id).filter(|h| Arc::ptr_eq(&h.host, &cell)) {
                Some(held) => {
                    held.session_id = host.get("sessionId").and_then(Value::as_str).map(str::to_owned);
                    held.expires = expires;
                    true
                }
                None => false,
            }
        };
        if !current() || !self.allowed(id, service, device) || !still || !expires.is_some_and(|e| e > now_ms()) {
            return fail("Session ended.");
        }
        let mut grant = host;
        if let Some(map) = grant.as_object_mut() {
            map.remove("sessionId");
        }
        Ok(grant)
    }

    async fn issue(
        &self,
        tag: &str,
        subject: Option<&str>,
        scopes: &[&str],
    ) -> Result<Value, SessionError> {
        let label = format!("Connect person {tag}");
        let mut args = vec!["--label", &label, "--ttl", "30d"];
        if let Some(person) = subject {
            args.extend(["--subject", person]);
        }
        for scope in scopes {
            args.extend(["--scope", *scope]);
        }
        self.cli.auth(&self.home, "session", "issue", &args).await
    }

    // Check the live roster before granting owner privileges, including an unmapped personal host.
    async fn probe_owner<T>(
        &self,
        installation: &Installation,
        check: impl AsyncFnOnce(&SeszatClient) -> Result<T, SeszatError>,
    ) -> Result<T, SessionError> {
        let probe = self
            .cli
            .auth(
                &self.home,
                "session",
                "issue",
                &["--scope", SCOPES[0], "--ttl", "30s"],
            )
            .await?;
        let owner = async {
            let client = SeszatClient::connect(
                &installation.local,
                str_of(&probe, "token"),
                &installation.environment_id,
            )
            .await?;
            let result = check(&client).await;
            client.close().await;
            result
        }
        .await;
        self.revoke_session(str_of(&probe, "sessionId")).await?;
        owner.map_err(|_| SessionError("Could not verify the Seszat owner.".into()))
    }

    pub async fn browser_server(&self) -> Result<Value, SessionError> {
        let tag = "00000000000000000000000000000000";
        let server = installation(&self.home, tag, false).await?;
        if server.environment_id != str_of(&self.saved, "environmentId") {
            return fail("Seszat installation changed.");
        }
        if let Some(person) = self.saved.get("person").filter(|p| super::truthy(Some(p))) {
            let owner = self.probe_owner(&server, async |client| {
                let people = client.rpc("people.get", json!({})).await?;
                Ok(browser_owner(person, &people))
            }).await?;
            if !owner {
                return fail("Only the environment owner can connect a Browser.");
            }
        } else {
            self.probe_owner(&server, require_personal).await?;
        }
        if self.runtime().as_ref().and_then(|r| r.get("ownerId")) != Some(&server.owner_id) {
            return fail("Seszat server changed.");
        }
        Ok(server.owner_id)
    }

    /// `attachSeszat(saved, tag)`.
    async fn attach(&self, tag: &str, mode: AttachMode) -> Result<Value, SessionError> {
        let installation = installation(&self.home, tag, false).await?;
        if installation.environment_id != str_of(&self.saved, "environmentId") {
            return fail("Seszat installation changed.");
        }
        let name = self.saved.pointer("/credentials/name").and_then(Value::as_str).unwrap_or("").to_owned();
        if let Some(person) = self.saved.get("person").filter(|p| super::truthy(Some(p))) {
            let session = self
                .issue_person(&installation, tag, person, mode)
                .await?;
            return Ok(json!({
                "name": name, "environmentId": installation.environment_id, "url": installation.local, "local": true,
                "auth": { "type": "bearer", "token": session["token"] }, "sessionId": session["sessionId"],
                "person": { "subject": session["subject"], "expiresAt": session["expiresAt"] },
            }));
        }
        // A namespaced subject denotes a person even on a single-user server.
        // An owner-library attachment uses `local-owner` so Seszat authorizes owner-scoped registration.
        let (subject, scopes): (Option<&str>, &[&str]) = match mode {
            AttachMode::Manage => {
                self.probe_owner(&installation, require_personal).await?;
                (None, &MANAGE_SCOPES)
            }
            AttachMode::Host => (None, &VIEW_SCOPES),
            AttachMode::Tools => (None, &SCOPES),
            AttachMode::OwnerLibrary => (Some("local-owner"), &SCOPES),
        };
        let expected_subject = subject.unwrap_or("cli-issued-session");
        let session = self.issue(tag, subject, scopes).await?;
        let expires = parse_time(str_of(&session, "expiresAt"));
        if str_of(&session, "subject") != expected_subject
            || !person_session(&session, tag)
            || !scopes_match(session.get("scopes"), scopes)
            || !expires.is_some_and(|e| e > now_ms())
        {
            let _ = self.cli.auth(&self.home, "session", "revoke", &[str_of(&session, "sessionId")]).await;
            return fail("Unexpected Seszat session.");
        }
        Ok(json!({
            "name": name, "environmentId": installation.environment_id, "url": installation.local, "local": true,
            "auth": { "type": "bearer", "token": session["token"] }, "personal": true,
            "sessionId": session["sessionId"], "expiresAt": session["expiresAt"],
        }))
    }

    /// `issuePerson`: the operator supplies the mapping; only the authenticated
    /// Connect account can use it.
    async fn issue_person(
        &self,
        installation: &Installation,
        tag: &str,
        person: &Value,
        mode: AttachMode,
    ) -> Result<Value, SessionError> {
        let verified = str_of(&self.saved, "accountId");
        let (account, subject, prefix) = (str_of(person, "accountId"), str_of(person, "subject"), str_of(person, "prefix"));
        let prefix_ok = prefix.ends_with(':')
            && prefix.len() > 1
            && prefix.chars().next().is_some_and(|c| c.is_ascii_lowercase())
            && prefix[..prefix.len() - 1].chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
            && prefix != "peer:"
            && prefix != "mcp-approval:";
        if account.is_empty()
            || account != verified
            || !super::valid_id(account)
            || subject.is_empty()
            || subject.trim() != subject
            || subject.contains(['\0', '\r', '\n', '\u{2028}', '\u{2029}'])
            || !prefix_ok
        {
            return fail("Expected a verified Connect account and a configured Seszat person.");
        }
        if self.saved.pointer("/credentials/name").and_then(Value::as_str).is_none_or(|n| n.trim().is_empty()) {
            return fail("Missing host name.");
        }
        let mut probe_session_id: Option<String> = None;
        let is_env_owner = if matches!(mode, AttachMode::Host | AttachMode::OwnerLibrary | AttachMode::Manage) {
            if let Some(env_owner) = self.cached_owner_subject(&installation.owner_id) {
                env_owner == subject
            } else {
                let probe = self
                    .cli
                    .auth(
                        &self.home,
                        "session",
                        "issue",
                        &["--scope", SCOPES[0], "--ttl", "30s"],
                    )
                    .await?;
                let probe_id = str_of(&probe, "sessionId").to_owned();
                let probed = async {
                    let client = SeszatClient::connect(
                        &installation.local,
                        str_of(&probe, "token"),
                        &installation.environment_id,
                    )
                    .await?;
                    let people = client.rpc("people.get", json!({})).await;
                    client.close().await;
                    people
                }
                .await;
                match probed {
                    Ok(people) => {
                        let env_owner = str_of(&people, "environmentOwnerSubject");
                        self.cache_owner_subject(&installation.owner_id, env_owner);
                        probe_session_id = Some(probe_id);
                        env_owner == subject
                    }
                    Err(_) => {
                        let _ = self.revoke_session(&probe_id).await;
                        return fail("Could not verify the Seszat owner.");
                    }
                }
            }
        } else {
            false
        };
        let scopes: &[&str] = if mode == AttachMode::Manage {
            if !is_env_owner {
                if let Some(probe_id) = probe_session_id {
                    let _ = self.revoke_session(&probe_id).await;
                }
                return fail("Only the environment owner can manage providers.");
            }
            &MANAGE_SCOPES
        } else if mode == AttachMode::Host && is_env_owner {
            &VIEW_SCOPES
        } else {
            &SCOPES
        };
        let start = now_ms();
        // Seszat maps the environment owner's OIDC subject to `person = null` and requires
        // `subject = "local-owner"` (or full standard scopes) to authorize guidance/owner-library
        // on a 2- or 3-scope bearer token. `Tools` grants never get `local-owner` so delegated
        // Tet briefs cannot count as direct owner turns for `edit_guidance`.
        let full = if is_env_owner {
            "local-owner".to_owned()
        } else {
            format!("{prefix}{subject}")
        };
        let grant = if let Some(probe_id) = probe_session_id {
            // Revoke the short-lived probe while issuing the session instead of running 3 CLI starts in series.
            let (revoked, issued) = tokio::join!(self.revoke_session(&probe_id), self.issue(tag, Some(&full), scopes));
            match (revoked, issued) {
                (Ok(()), Ok(grant)) => grant,
                (Err(err), Ok(grant)) => {
                    let _ = self.cli.auth(&self.home, "session", "revoke", &[str_of(&grant, "sessionId")]).await;
                    return Err(err);
                }
                (_, Err(err)) => return Err(err),
            }
        } else {
            self.issue(tag, Some(&full), scopes).await?
        };
        let checked = self
            .check_person(installation, tag, &grant, &full, subject, start, scopes)
            .await;
        if checked.is_err() {
            let _ = self.cli.auth(&self.home, "session", "revoke", &[str_of(&grant, "sessionId")]).await;
            return fail("Could not verify the Seszat person and session.");
        }
        Ok(json!({ "token": grant["token"], "subject": subject, "expiresAt": grant["expiresAt"], "sessionId": grant["sessionId"] }))
    }

    async fn check_person(
        &self,
        installation: &Installation,
        tag: &str,
        grant: &Value,
        full: &str,
        subject: &str,
        start: i64,
        scopes: &[&str],
    ) -> Result<(), ()> {
        let (token, expires_at, session_id) = (
            str_of(grant, "token"),
            str_of(grant, "expiresAt"),
            str_of(grant, "sessionId"),
        );
        let issued_at = parse_time(expires_at).map(|e| e - 30 * 86_400_000);
        if token.is_empty()
            || session_id.is_empty()
            || str_of(grant, "subject") != full
            || !person_session(grant, tag)
            || !scopes_match(grant.get("scopes"), scopes)
            || !issued_at.is_some_and(|i| i >= start && i <= now_ms())
        {
            return Err(());
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| ())?;
        let response = client.get(format!("{}/api/auth/session", installation.local)).bearer_auth(token).send().await.map_err(|_| ())?;
        if !response.status().is_success() {
            return Err(());
        }
        let state: Value = response.json().await.map_err(|_| ())?;
        if state.get("authenticated") != Some(&Value::Bool(true))
            || str_of(&state, "sessionId") != session_id
            || state.get("sessionMethod") != grant.get("method")
            || str_of(&state, "expiresAt") != expires_at
            || !scopes_match(state.get("scopes"), scopes)
            || !scopes_match(state.get("permissions"), scopes)
        {
            return Err(());
        }
        let seszat = SeszatClient::connect(&installation.local, token, &installation.environment_id).await.map_err(|_| ())?;
        // A CLI subject alone proves neither admission nor the prefix in use by the running server.
        let people = seszat.rpc("people.get", json!({})).await;
        seszat.close().await;
        let people = people.map_err(|_| ())?;
        let requires_env_owner = scopes != SCOPES || full == "local-owner";
        let admitted = super::truthy(people.get("environmentOwnerSubject"))
            && (!requires_env_owner || str_of(&people, "environmentOwnerSubject") == subject)
            && str_of(&people, "selfSubject") == subject
            && people.get("people").and_then(Value::as_array).is_some_and(|l| l.iter().any(|p| str_of(p, "subject") == subject));
        let owner = installation_owner(&self.home, tag).await;
        if !admitted || owner.as_ref() != Some(&installation.owner_id) {
            return Err(());
        }
        self.cache_owner_subject(&installation.owner_id, str_of(&people, "environmentOwnerSubject"));
        Ok(())
    }

    async fn revoke_session(&self, session_id: &str) -> Result<(), SessionError> {
        if session_id.is_empty() || session_id.len() > 128 || !session_id.bytes().all(|b| b.is_ascii_alphanumeric() || b"_:-".contains(&b)) {
            return fail("Expected a valid Seszat session ID.");
        }
        installation(&self.home, &"0".repeat(32), true).await?;
        self.cli.auth(&self.home, "session", "revoke", &[session_id]).await.map(|_| ())
    }

    async fn revoke_tag(&self, tag: &str) -> Result<(), SessionError> {
        let installation = installation(&self.home, tag, true).await?;
        // Spend unredeemed offers first, then look for sessions. The server persists
        // the grant label over the exchanging client's label and across restarts.
        let links = self.cli.auth(&self.home, "pairing", "list", &[]).await?;
        for link in links.as_array().into_iter().flatten() {
            if str_of(link, "label") == installation.label {
                self.cli.auth(&self.home, "pairing", "revoke", &[str_of(link, "id")]).await?;
            }
        }
        let sessions = self.cli.auth(&self.home, "session", "list", &[]).await?;
        for session in sessions.as_array().into_iter().flatten() {
            let one_time = str_of(session, "subject") == "one-time-token"
                && session.pointer("/client/label").and_then(Value::as_str) == Some(installation.label.as_str());
            if one_time || person_session(session, tag) {
                self.cli.auth(&self.home, "session", "revoke", &[str_of(session, "sessionId")]).await?;
            }
        }
        Ok(())
    }
}

async fn installation_owner(home: &Path, tag: &str) -> Option<Value> {
    installation(home, tag, false).await.ok().map(|i| i.owner_id)
}

/// `Date.parse` for the ISO timestamps Seszat writes, in milliseconds.
pub fn parse_time(value: &str) -> Option<i64> {
    crate::sys::parse_iso8601_epoch(value).ok().map(|seconds| (seconds * 1000.0).round() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A shared host must not expose its Browser via another person's or a removed owner's pairing.
    #[test]
    fn browser_requires_the_admitted_environment_owner() {
        let owner = json!({"subject": "owner"});
        let other = json!({"subject": "other"});
        let mut people = json!({"environmentOwnerSubject": "owner", "people": [owner, other]});
        assert!(browser_owner(&owner, &people));
        assert!(!browser_owner(&other, &people));
        people["people"] = json!([other]);
        assert!(!browser_owner(&owner, &people));
        assert!(!browser_owner(&Value::Null, &Value::Null));
    }

    /// Catches session expiries read differently from `Date.parse`, which decides renewal.
    #[test]
    fn parses_iso_times_like_javascript() {
        assert_eq!(super::parse_time("2026-12-17T10:00:00.000Z"), Some(1_797_501_600_000));
        assert_eq!(super::parse_time("1970-01-01T00:00:01.5Z"), Some(1_500));
        assert_eq!(super::parse_time("2026-12-17"), None);
    }

    /// Catches `--seszat` `:owner-library` sessions being issued without a matching sync grant or local state,
    /// or rejecting the single-user `local-owner` subject.
    #[test]
    fn owner_library_requires_sync_grant_or_local_state_and_accepts_local_owner() {
        let db = Arc::new(Mutex::new(Connection::open_in_memory().unwrap()));
        let missing = PathBuf::from("/nonexistent-nostreka-binding-home");
        let saved = json!({
            "environmentId": "env-a",
            "home": "/nonexistent-seszat-home",
            "accountId": "acct-1",
            "person": { "accountId": "acct-1", "subject": "sub-1", "prefix": "nostreka:" },
        });
        let existing = Existing::new(db, saved, Path::new("/nonexistent-root"), missing).unwrap();
        assert!(!existing.allowed(":owner-library", None, None));

        let wrong_env: Route = serde_json::from_value(json!({
            "id": "r-wrong", "host": "h1", "device": "d1", "service": "guidance", "side": "device",
            "mode": "control", "origin": "https://connect.invalid", "secret": "s", "token": "t",
            "guidance": { "access": "sync", "homeEnvironmentId": "home-1", "spaceId": "personal", "environmentId": "env-b" },
        }))
        .unwrap();
        existing.active.lock().unwrap().insert(wrong_env.id.clone(), wrong_env);
        assert!(!existing.allowed(":owner-library", None, None));

        let matching: Route = serde_json::from_value(json!({
            "id": "r-ok", "host": "h1", "device": "d1", "service": "guidance", "side": "device",
            "mode": "control", "origin": "https://connect.invalid", "secret": "s", "token": "t",
            "guidance": { "access": "sync", "homeEnvironmentId": "home-1", "spaceId": "personal", "environmentId": "env-a" },
        }))
        .unwrap();
        existing.active.lock().unwrap().insert(matching.id.clone(), matching);
        assert!(existing.allowed(":owner-library", None, None));

        let tag = "0123456789abcdef0123456789abcdef";
        let local_owner_session = json!({
            "method": "bearer-access-token",
            "subject": "local-owner",
            "client": { "label": format!("Connect person {tag}"), "deviceType": "bot" },
        });
        assert!(person_session(&local_owner_session, tag));
        let bogus_session = json!({
            "method": "bearer-access-token",
            "subject": "untrusted-subject",
            "client": { "label": format!("Connect person {tag}"), "deviceType": "bot" },
        });
        assert!(!person_session(&bogus_session, tag));
    }
}
