// SPDX-License-Identifier: MPL-2.0
//! Start a personal Seszat host and attach local clients to it and Tet.

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::net::TcpListener;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::addon::{self, AddonSupervisor};
use crate::error::{AppError, AppResult};
use crate::http::HttpConnection;
use crate::service::ready as service_ready;
use crate::sys::{self, FileKind, ProcessExit, SignalWakeup};
use crate::update;

pub const HOST: &str = "127.0.0.1";
/// How long a stopping registered service waits for its engine before killing it.
const ENGINE_STOP: Duration = Duration::from_secs(60);
/// How long a Tet of a previous engine may keep the Tet lock while it stops.
const PREVIOUS_TET_GRACE: Duration = Duration::from_secs(30);
pub const SCOPES: [&str; 2] = ["orchestration:read", "orchestration:operate"];
pub(crate) const VIEW_SCOPES: [&str; 3] = [SCOPES[0], SCOPES[1], "preview:operate"];

// Installed desktop clients verify both arrays exactly. Keep --manage on its original pair.
const PROVIDER_SCOPES: [&str; 2] = [SCOPES[0], "providers:manage"];
pub(crate) const MANAGE_SCOPES: [&str; 4] = [
    SCOPES[0], "providers:manage", "settings:write", "diagnostics:read",
];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ManagedConfig {
    pub home: String,
    pub project: String,
    pub role: String,
    pub port: u16,
    #[serde(rename = "environmentId")]
    pub environment_id: String,
    #[serde(default)]
    pub initializing: bool,
    pub operator: String,
    #[serde(default)]
    pub external: bool,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

#[derive(Clone, Debug)]
pub struct HostDescriptor {
    pub origin: String,
    pub environment_id: String,
}

#[derive(Clone, Debug)]
pub struct TetDevice {
    pub socket: String,
    pub token: String,
    pub owner: String,
    pub home_environment_id: String,
}

pub fn verify(conn: &mut HttpConnection, secret: &str) -> AppResult<()> {
    if secret.len() != 64 {
        return Err(AppError::msg("Invalid local service state"));
    }
    let challenge = sys::token_hex(32)?;
    let path = format!("/.well-known/seszat/desktop-readiness?challenge={challenge}");
    let proof = conn.request(&path, None, &[])?;
    let msg = format!("t3-desktop-readiness:{challenge}");
    if !sys::hmac_verify_hex(secret.as_bytes(), msg.as_bytes(), &proof) {
        return Err(AppError::msg("Port belongs to a different service"));
    }
    Ok(())
}

fn expires_from_value(value: &Value) -> AppResult<f64> {
    let s = value
        .get("expiresAt")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::internal("Missing expiresAt"))?;
    sys::parse_iso8601_epoch(s)
}

pub(crate) fn scopes_match(value: Option<&Value>, scopes: &[&str]) -> bool {
    let Some(arr) = value.and_then(Value::as_array) else {
        return false;
    };
    let got: HashSet<&str> = arr.iter().filter_map(Value::as_str).collect();
    let expected: HashSet<&str> = scopes.iter().copied().collect();
    arr.len() == expected.len() && got == expected
}

/// The subject under which Seszat takes a message for the owner's own words. With a Tet home beside it,
/// Seszat accepts only that home's owner.
pub(crate) fn owner_subject(scoped_guidance: bool) -> &'static str {
    if scoped_guidance { "local-home-owner" } else { "local-owner" }
}

fn json_string_field<'a>(value: &'a Value, key: &str) -> AppResult<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::internal(format!("Missing string field {key}")))
}

fn json_i32_field(value: &Value, key: &str) -> AppResult<i32> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .and_then(|n| i32::try_from(n).ok())
        .ok_or_else(|| AppError::internal(format!("Missing integer field {key}")))
}

fn read_json_file(path: &Path) -> io::Result<Value> {
    let text = fs::read_to_string(path)?;
    serde_json::from_str(&text).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
enum SessionMode {
    Default,
    Headless,
    Attach,
    Pairing,
    Tet,
}

pub struct LocalHost {
    pub home: PathBuf,
    pub binary: PathBuf,
    pub project: PathBuf,
    pub state: PathBuf,
    pub runtime: PathBuf,
    pub clients: PathBuf,
    pub tet_folder: PathBuf,
    pub process: Option<Child>,
    pub managed: Option<ManagedConfig>,
    pub maintenance_socket: Option<OsString>,
    pub wakeup_fd: RawFd,
    pub pid: i32,
    pub port: u16,
    pub secret: String,
    pub host_only: bool,
    pub tet_only: bool,
    pub scoped_guidance: bool,
}

/// The Tasks and integrations bridge descriptor a paired host's Connect listener writes. The listener
/// runs in the operator's home, which differs from the engine's when the service adopted an existing
/// Seszat data directory.
fn host_tasks_bridge(home: &Path, managed: Option<&ManagedConfig>) -> PathBuf {
    managed
        .map(|config| Path::new(&config.operator))
        .unwrap_or(home)
        .join("userdata/secrets/tasks-bridge.json")
}

fn is_engine_setting(key: &str) -> bool {
    key.starts_with("T3CODE_") || key.starts_with("SESZAT_") || key == "VITE_DEV_SERVER_URL"
}

// Only the Tet supervisor passes its Work credentials on to the home.
fn without_tet_access(cmd: &mut Command) -> &mut Command {
    cmd.env_remove("NOSTREKA_TET_OPENAI_KEY")
        .env_remove("NOSTREKA_TASKS_TOKEN")
        .env_remove("NOSTREKA_DOCUMENTS_MCP_TOKEN")
        .env_remove("NOSTREKA_TET_LISTEN")
}

enum AgentEnv {
    Full,
    Git,
}

fn apply_agent_env(cmd: &mut Command, path: &Path, scope: AgentEnv) -> io::Result<()> {
    // Follow operator-managed symlinks and check the same file we read.
    let mut file = match File::options()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    let info = file.metadata()?;
    if !info.is_file() || info.uid() != sys::getuid() || info.mode() & 0o022 != 0 {
        return Err(io::Error::other(
            "expected a regular file owned by the current user and not writable by group or others",
        ));
    }

    let mut contents = Vec::new();
    file.read_to_end(&mut contents)?;
    for (index, bytes) in contents.split(|&b| b == b'\n').enumerate() {
        let line = bytes.strip_suffix(b"\r").unwrap_or(bytes);
        let trimmed = line.trim_ascii_start();
        if trimmed.is_empty() || trimmed.starts_with(b"#") {
            continue;
        }
        let assignment = std::str::from_utf8(line)
            .ok()
            .and_then(|s| s.split_once('='));
        if let Some((key, value)) = assignment
            && key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            && !value.contains('\0')
        {
            if matches!(scope, AgentEnv::Git) && !key.starts_with("GIT_") && key != "SSH_AUTH_SOCK" {
                continue;
            }
            // Preserve the launch environment prepared by run_session.
            if !is_engine_setting(key) && !matches!(key, "PATH" | "NOSTREKA_HOME") {
                cmd.env(key, value);
            }
        } else {
            sys::log_error(&format!(
                "{}:{}: skipping malformed assignment",
                path.display(),
                index + 1
            ));
        }
    }
    Ok(())
}

/// Apply the operator's `agent.env` next to `hosting.json` (or in the data directory).
/// Callers set their own host-controlled variables afterwards so those stay authoritative.
fn apply_host_agent_env(
    cmd: &mut Command,
    config_path: Option<&Path>,
    scope: AgentEnv,
) -> AppResult<()> {
    let agent_env = match config_path {
        Some(path) => path.with_file_name("agent.env"),
        None => crate::install::data_dir()?.join("agent.env"),
    };
    if let Err(err) = apply_agent_env(cmd, &agent_env, scope) {
        sys::log_error(&format!("Ignoring {}: {err}", agent_env.display()));
    }
    Ok(())
}

// A migration can keep writing for much longer than a normal launch. Observe
// the files without opening SQLite or competing for its locks.
const STARTUP_IDLE: Duration = Duration::from_secs(90);

struct StartupWatch {
    files: [PathBuf; 5],
    stamps: [Option<(std::time::SystemTime, u64)>; 5],
    bytes_read: u64,
    last_change: Instant,
}

impl StartupWatch {
    fn new(home: &Path) -> Self {
        let data = home.join("userdata");
        Self {
            files: [
                "state.sqlite",
                "state.sqlite-wal",
                "state.sqlite-journal",
                "environment-id",
                "server-runtime.json",
            ]
            .map(|name| data.join(name)),
            stamps: [None; 5],
            bytes_read: 0,
            last_change: Instant::now(),
        }
    }

    fn stalled(&mut self, now: Instant, bytes_read: Option<u64>) -> bool {
        let stamps = self.files.each_ref().map(|path| {
            let meta = fs::metadata(path).ok()?;
            Some((meta.modified().ok()?, meta.len()))
        });
        // Ignore small background reads, including our own readiness probes.
        let bytes = bytes_read.unwrap_or(self.bytes_read);
        if stamps != self.stamps || bytes.saturating_sub(self.bytes_read) >= 256 * 1024 {
            self.bytes_read = bytes;
            self.stamps = stamps;
            self.last_change = now;
        }
        now.duration_since(self.last_change) >= STARTUP_IDLE
    }
}

impl LocalHost {
    pub fn new(home: PathBuf, binary: PathBuf, project: PathBuf) -> Self {
        let state = home.join("service.json");
        let runtime = home.join("userdata/server-runtime.json");
        let clients = home.join("clients");
        // Seszat excludes its secrets directory from client file reads.
        let tet_folder = home.join("userdata/secrets/tet");
        Self {
            home,
            binary,
            project,
            state,
            runtime,
            clients,
            tet_folder,
            process: None,
            managed: None,
            maintenance_socket: None,
            wakeup_fd: -1,
            pid: 0,
            port: 0,
            secret: String::new(),
            host_only: false,
            tet_only: false,
            scoped_guidance: true,
        }
    }

    pub fn connect(&self) -> AppResult<HttpConnection> {
        HttpConnection::connect_tcp(HOST, self.port)
    }

    pub fn save(&self) -> AppResult<()> {
        let supervisor: Value = if self.managed.is_some() {
            json!(sys::getpid())
        } else {
            Value::Null
        };
        sys::write_state_atomic(
            &self.state,
            &json!({
                "port": self.port,
                "pid": self.pid,
                "secret": self.secret,
                "supervisor": supervisor,
                "hostOnly": self.host_only,
                "tetOnly": self.tet_only,
                "scopedGuidance": self.scoped_guidance,
            }),
        )
    }

    pub fn shutdown(&mut self) -> AppResult<()> {
        sys::terminate_child(&mut self.process);
        // A later launch may have started a replacement Tet supervisor.
        // Both it and its child hold this lock until they finish shutting down.
        let lock = match sys::open_no_follow(&self.tet_folder.join("lock"), libc::O_RDONLY, 0o600) {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err.into()),
        };
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            match sys::flock_ex_nb(lock.as_raw_fd()) {
                Ok(()) => return Ok(()),
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    if let Ok(state) = read_json_file(&self.state)
                        && state.get("pid").and_then(Value::as_i64) != Some(self.pid as i64)
                    {
                        return Ok(());
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(err) => return Err(err.into()),
            }
        }
        Err(AppError::internal("Local Tet did not stop"))
    }

    fn start(&mut self, browser_tabs: bool, config_path: Option<&Path>) -> AppResult<HostDescriptor> {
        self.secret = sys::token_hex(32)?;
        let mut cmd = Command::new(&self.binary);
        // An operator may set an agent-specific Tasks author. Never inherit the caller's.
        cmd.env_remove("NTSK_AUTHOR");
        apply_host_agent_env(&mut cmd, config_path, AgentEnv::Full)?;

        without_tet_access(&mut cmd).args([
            "serve",
            "--mode",
            "web",
            "--host",
            HOST,
            "--port",
            &self.port.to_string(),
            "--base-dir",
        ])
        .arg(&self.home)
        .args(["--bootstrap-fd", "0"])
        .arg(&self.project)
        .env_remove("NTSK_SERVER")
        .env_remove("NTSK_AUTH_TOKEN")
        .env_remove("NOSTREKA_LOCAL_TASKS_FILE")
        .env_remove("NOSTREKA_MCP_COMMAND")
        .env_remove("NOSTREKA_PEER_BINDING")
        .env("SESZAT_PRIVATE_CONTEXT_KIND", "tet")
        .current_dir(&self.project)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        // Only personal hosts with a local Tet home scope owner guidance to tet.sqlite's
        // Personal Space view. Host-only work hosts have no local tet.sqlite.
        if self.scoped_guidance {
            cmd.env(
                "SESZAT_PERSONAL_THREADS_DB",
                self.tet_folder.join("tet.sqlite"),
            );
        }
        if let Some(ref socket) = self.maintenance_socket {
            cmd.env("SESZAT_MAINTENANCE_SOCKET", socket);
        }
        let mut peer_binding = None;
        if !self.tet_only {
            cmd.env(
                "NOSTREKA_LOCAL_TASKS_FILE",
                if self.scoped_guidance {
                    self.tet_folder.join("tasks-local.json")
                } else {
                    host_tasks_bridge(&self.home, self.managed.as_ref())
                },
            );
            // The engine gives owner turns the `nostreka` MCP server (`nostreka-ai mcp`) over that bridge.
            if let Some(root) = self.binary.parent() {
                cmd.env("NOSTREKA_MCP_COMMAND", root.join("nostreka-ai"));
                let (operator, external) = self.managed.as_ref()
                    .map(|config| (Path::new(&config.operator), config.external))
                    .unwrap_or((&self.home, false));
                let path = crate::connect::binding::binding_path(operator, external);
                cmd.env("NOSTREKA_PEER_BINDING", &path);
                peer_binding = Some(path);
            }
        }
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = cmd.spawn()?;
        self.pid = child.id() as i32;
        if let Some(mut stdin) = child.stdin.take() {
            let bootstrap = json!({
                "mode": "desktop",
                "host": HOST,
                "port": self.port,
                "desktopBootstrapToken": "",
                "desktopReadinessSecret": self.secret,
                "browserTabs": browser_tabs,
                "tailscaleServeEnabled": false,
                "tailscaleServePort": 443,
            });
            let mut line = serde_json::to_vec(&bootstrap)?;
            line.push(b'\n');
            stdin.write_all(&line)?;
            stdin.flush()?;
        }
        self.process = Some(child);

        let mut watch = self.managed.is_none().then(|| StartupWatch::new(&self.home));
        while !sys::is_stopping() {
            if let Some(proc) = self.process.as_mut()
                && proc.try_wait()?.is_some()
            {
                return Err(AppError::msg("Local service failed to start"));
            }
            if let Ok(mut conn) = self.connect() {
                match verify(&mut conn, &self.secret) {
                    Ok(()) => {
                        if let Ok(runtime) = read_json_file(&self.runtime)
                            && runtime.get("pid").and_then(Value::as_i64) == Some(self.pid as i64)
                        {
                            let host = self.identify(&mut conn)?;
                            self.save()?;
                            if let Some(path) = &peer_binding
                                && crate::connect::listener::peer_available(path, &self.home) != Some(true)
                            {
                                sys::log_error("Seszat started without Connect links.");
                            }
                            return Ok(host);
                        }
                    }
                    Err(AppError::Message(m)) => return Err(AppError::Message(m)),
                    Err(_) => {}
                }
            }
            if watch
                .as_mut()
                .is_some_and(|w| w.stalled(Instant::now(), sys::process_bytes_read(self.pid)))
            {
                return Err(AppError::msg("Local service startup stalled"));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Err(AppError::internal("Local service did not become ready"))
    }

    pub fn identify(&self, conn: &mut HttpConnection) -> AppResult<HostDescriptor> {
        let runtime = read_json_file(&self.runtime)?;
        let origin = format!("http://{HOST}:{}", self.port);
        if runtime.get("origin").and_then(Value::as_str) != Some(origin.as_str())
            || runtime.get("pid").and_then(Value::as_i64) != Some(self.pid as i64)
        {
            return Err(AppError::msg("Unexpected local server process"));
        }
        let body = conn.request("/.well-known/seszat/environment", None, &[])?;
        let environment: Value = serde_json::from_slice(&body)?;
        let identity = fs::read_to_string(self.home.join("userdata/environment-id"))?
            .trim()
            .to_string();
        if environment
            .get("orchestrationProtocolVersion")
            .and_then(Value::as_i64)
            != Some(2)
            || identity.is_empty()
            || environment.get("environmentId").and_then(Value::as_str) != Some(identity.as_str())
        {
            return Err(AppError::msg("Unexpected local environment"));
        }
        Ok(HostDescriptor {
            origin,
            environment_id: identity,
        })
    }

    fn ensure(
        &mut self,
        mode: SessionMode,
        host_only: bool,
        tet_only: bool,
        config_path: Option<&Path>,
    ) -> AppResult<HostDescriptor> {
        let mut config = match read_json_file(&self.state) {
            Ok(Value::Object(map)) => map,
            Ok(_) => return Err(AppError::msg("Invalid local service state")),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Map::new(),
            Err(err) => return Err(err.into()),
        };

        // A previous execution host may already have outstanding grants. Never
        // repurpose it, or attach a browser to a private engine as a worker.
        if config.is_empty() && self.home.join("userdata/environment-id").exists() {
            let saved = self.tet_folder.join("config.json");
            if saved.exists() {
                let saved_val = read_json_file(&saved)?;
                let flag = saved_val
                    .get("tetOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                config.insert("tetOnly".to_string(), Value::Bool(flag));
            } else if !self.managed.as_ref().is_some_and(|m| m.initializing) {
                config.insert("tetOnly".to_string(), Value::Bool(false));
            }
        }
        if !config.is_empty() {
            let existing_tet_only = config
                .get("tetOnly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if existing_tet_only != tet_only {
                return Err(AppError::msg(
                    "Use the original host role or a separate data directory for --tet-only",
                ));
            }
        }
        self.tet_only = tet_only;

        let mut port_opt: Option<u16> = match config.get("port") {
            Some(Value::Number(n)) => n
                .as_u64()
                .filter(|&p| p > 0 && p <= 65535)
                .map(|p| p as u16),
            _ => None,
        };
        if let Some(managed) = self.managed.as_ref() {
            if let Some(p) = port_opt
                && p != managed.port
            {
                return Err(AppError::msg(
                    "Configured port differs from the original host",
                ));
            }
            port_opt = Some(managed.port);
        }
        self.host_only = config
            .get("hostOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.scoped_guidance = config
            .get("scopedGuidance")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        if let Some(port) = port_opt {
            self.port = port;
            match self.connect() {
                Ok(mut conn) => {
                    if self.managed.is_some() {
                        return Err(AppError::msg("The original endpoint is still in use"));
                    }
                    let secret = config
                        .get("secret")
                        .and_then(Value::as_str)
                        .ok_or_else(|| AppError::msg("Invalid local service state"))?;
                    self.secret = secret.to_string();
                    verify(&mut conn, &self.secret)?;
                    self.pid = config
                        .get("pid")
                        .and_then(Value::as_i64)
                        .and_then(|p| i32::try_from(p).ok())
                        .ok_or_else(|| AppError::msg("Invalid local service state"))?;
                    return self.identify(&mut conn);
                }
                Err(_) => {
                    // Only treat connection refused as "not running"; other connect errors bubble up
                    // unless port is simply closed. TcpStream::connect_timeout maps refused cleanly.
                    if let Err(io_err) = std::net::TcpStream::connect((HOST, port))
                        && io_err.kind() != io::ErrorKind::ConnectionRefused
                    {
                        return Err(io_err.into());
                    }
                }
            }
        }

        let has_supervisor = config
            .get("supervisor")
            .is_some_and(|v| !v.is_null() && v != &Value::Bool(false) && v != &json!(0));
        if mode == SessionMode::Attach || (has_supervisor && self.managed.is_none()) {
            return Err(AppError::msg("No running local service"));
        }

        if port_opt.is_none() {
            // Never replace the readiness secret of an existing server when
            // its launcher record has been lost or damaged.
            if self.runtime.exists()
                && let Ok(rt) = read_json_file(&self.runtime)
                && let Some(pid) = rt.get("pid").and_then(Value::as_i64)
                && sys::kill_exists(pid as i32)
            {
                return Err(AppError::msg("Cannot identify the running local service"));
            }
            let listener = TcpListener::bind((HOST, 0))?;
            self.port = listener.local_addr()?.port();
            drop(listener);
        }

        // A browser with a remote Tet skips local Tet for that session only.
        if mode == SessionMode::Headless && host_only {
            self.host_only = true;
        }
        self.scoped_guidance = !host_only && !self.host_only;
        let result = self.start(mode != SessionMode::Headless, config_path);
        if result.is_err() {
            sys::terminate_child(&mut self.process);
        }
        result
    }

    fn auth_cli(&self, args: &[&str]) -> AppResult<Value> {
        let mut child = without_tet_access(&mut Command::new(&self.binary))
            .arg("auth")
            .args(args)
            .arg("--base-dir")
            .arg(&self.home)
            .arg("--json")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(status) = child.try_wait()? {
                if !status.success() {
                    return Err(AppError::internal("seszat auth failed"));
                }
                let mut out = Vec::new();
                if let Some(mut stdout) = child.stdout.take() {
                    stdout.read_to_end(&mut out)?;
                }
                return Ok(serde_json::from_slice(&out)?);
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AppError::internal("seszat auth timed out"));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn issue(&self, extra_args: &[&str], label: &str) -> AppResult<Value> {
        let mut args = vec!["session", "issue", "--label", label];
        args.extend_from_slice(extra_args);
        self.auth_cli(&args)
    }

    fn open_revoker(&self) -> AppResult<Revoker> {
        // The Seszat revoke CLI trusts the recorded port. Use the same verified TCP
        // connection for the request instead. The browser never sees this authority.
        let mut conn = self.connect()?;
        verify(&mut conn, &self.secret)?;
        let admin = self.issue(&["--scope", "access:write", "--ttl", "10s"], "Nostreka")?;
        let token = json_string_field(&admin, "token")?.to_string();
        Ok(Revoker {
            conn,
            auth_header: format!("Bearer {token}"),
        })
    }

    fn revoke(&self, session_id: &str, pairing: bool) -> AppResult<()> {
        let mut revoker = self.open_revoker()?;
        revoker.revoke(session_id, pairing)
    }

    fn pairing(&self, host: &HostDescriptor, command: &Value) -> AppResult<Value> {
        if command.get("environmentId").and_then(Value::as_str)
            != Some(host.environment_id.as_str())
        {
            return Err(AppError::msg("The local host changed"));
        }
        let revoke_val = command.get("revoke");
        if revoke_val.is_none() || revoke_val == Some(&Value::Null) {
            let tag = sys::token_hex(16)?;
            let label = format!("Nostreka {tag}");
            let link = self.auth_cli(&[
                "pairing", "create", "--ttl", "5m", "--label", &label, "--scope", SCOPES[0],
                "--scope", SCOPES[1],
            ])?;
            if !scopes_match(link.get("scopes"), &SCOPES) {
                return Err(AppError::msg("Unexpected pairing scopes"));
            }
            let credential = json_string_field(&link, "credential")?;
            return Ok(json!({ "credential": credential, "tag": tag }));
        }

        let Some(tag) = revoke_val.and_then(Value::as_str) else {
            return Err(AppError::msg("Unknown device"));
        };
        if tag.len() != 32 || !tag.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(AppError::msg("Unknown device"));
        }
        let label = format!("Nostreka {tag}");
        if let Some(links) = self.auth_cli(&["pairing", "list"])?.as_array() {
            for link in links {
                if link.get("label").and_then(Value::as_str) == Some(label.as_str())
                    && let Some(id) = link.get("id").and_then(Value::as_str)
                {
                    self.revoke(id, true)?;
                }
            }
        }
        if let Some(clients) = self.auth_cli(&["session", "list"])?.as_array() {
            for client in clients {
                if client
                    .get("client")
                    .and_then(|c| c.get("label"))
                    .and_then(Value::as_str)
                    == Some(label.as_str())
                    && let Some(id) = client.get("sessionId").and_then(Value::as_str)
                {
                    self.revoke(id, false)?;
                }
            }
        }
        Ok(json!({ "revoked": true }))
    }

    fn client_lock(&self) -> AppResult<File> {
        // A concurrent scan must not see a session file until its monitor has locked it.
        let file = sys::open_no_follow(
            &self.home.join("clients.lock"),
            libc::O_WRONLY | libc::O_CREAT | libc::O_APPEND,
            0o600,
        )?;
        sys::flock_ex(file.as_raw_fd())?;
        Ok(file)
    }

    fn reap_clients(&self) -> AppResult<()> {
        // A dead monitor (or a dead server during revoke) leaves only a session ID.
        // Live monitors keep their own file locked, including during normal revoke.
        if !self.clients.exists() {
            sys::mkdir_p_private(&self.clients)?;
        }
        let mut revoker: Option<Revoker> = None;
        for entry in fs::read_dir(&self.clients)? {
            let entry = match entry {
                Ok(e) => e,
                Err(_) => continue,
            };
            let path = entry.path();
            let file = match File::open(&path) {
                Ok(f) => f,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            };
            // After a server restart all previous clients are disconnected.
            if self.process.is_none() {
                match sys::flock_ex_nb(file.as_raw_fd()) {
                    Ok(()) => {}
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                    Err(e) => return Err(e.into()),
                }
            }
            if revoker.is_none() {
                revoker = Some(self.open_revoker()?);
            }
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                revoker.as_mut().unwrap().revoke(name, false)?;
            }
            let _ = fs::remove_file(&path);
        }
        Ok(())
    }

    fn check_grant(&self, session_id: Option<&str>, expires_at: Option<&Value>, token: Option<&str>, scopes: &[&str]) -> AppResult<()> {
        // Only send a bearer on the connection that answered the readiness challenge.
        let mut conn = self.connect()?;
        verify(&mut conn, &self.secret)?;
        let token = token.ok_or_else(|| AppError::msg("Invalid local Tet authorization"))?;
        let auth = format!("Bearer {token}");
        let body = conn.request("/api/auth/session", None, &[("Authorization", &auth)])?;
        let grant: Value = serde_json::from_slice(&body)?;
        let authenticated = grant
            .get("authenticated")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let sid_ok = grant.get("sessionId").and_then(Value::as_str) == session_id
            && session_id.is_some();
        let exp_ok = expires_from_value(&grant)?
            == expires_from_value(expires_at.ok_or_else(|| AppError::msg("Invalid local Tet authorization"))?)?;
        if !authenticated || !sid_ok || !scopes_match(grant.get("scopes"), scopes) || !exp_ok
            || (scopes.contains(&"providers:manage") && !scopes_match(grant.get("permissions"), scopes))
        {
            return Err(AppError::msg("Invalid local Tet authorization"));
        }
        Ok(())
    }

    fn check_tet_grant(&self, config: &Value) -> AppResult<()> {
        let token = config
            .get("hosts")
            .and_then(|h| h.get(0))
            .and_then(|h| h.get("auth"))
            .and_then(|a| a.get("token"))
            .and_then(Value::as_str);
        self.check_grant(
            config.get("sessionId").and_then(Value::as_str),
            Some(config),
            token,
            &SCOPES,
        )
    }

    fn probe_standalone_library(&self, host: &HostDescriptor) -> Option<Value> {
        let path = self.home.join("userdata/secrets/standalone-library.json");
        sys::private(&path, FileKind::Regular).ok()?;
        let config = read_json_file(&path).ok()?;
        if config.get("environmentId").and_then(Value::as_str) != Some(host.environment_id.as_str()) {
            return None;
        }
        let socket_str = config.get("socket").and_then(Value::as_str)?;
        let token = config.get("token").and_then(Value::as_str).filter(|t| !t.is_empty())?;
        let pid = config.get("pid").and_then(Value::as_i64).and_then(|p| i32::try_from(p).ok())?;
        let socket = Path::new(socket_str);
        sys::private(socket.parent()?, FileKind::Dir).ok()?;
        sys::private(socket, FileKind::Socket).ok()?;
        let conn = HttpConnection::connect_unix(socket).ok()?;
        if conn.peer_pid().ok()? != pid {
            return None;
        }
        Some(json!({
            "socket": socket_str,
            "token": token,
            "environmentId": host.environment_id,
        }))
    }

    fn attach(
        &self,
        host: &HostDescriptor,
        launch_lock: File,
        pidfd: RawFd,
        tet: Option<&TetDevice>,
        tet_fd: Option<RawFd>,
        native: bool,
        owner_library: bool,
        owner_session: bool,
        management: Option<&[&str]>,
    ) -> AppResult<()> {
        let mut watched = vec![pidfd];
        if let Some(fd) = tet_fd {
            watched.push(fd);
        }

        // Only the owner's attached browser or web client operates shared previews.
        // Tet's separate long-lived grant keeps its conversation scopes without an owner subject
        // so Tet-dispatched work briefs never qualify as owner messages for edit_guidance.
        // Internal --owner-library attaches (daemon/listener only) use SCOPES + owner subject.
        // Owner conversation sessions (native browser, approved local web, or Connect `host`
        // routes — never Connect `tools` routes) carry VIEW_SCOPES + matching owner subject.
        let expected_scopes = management.unwrap_or(if owner_library { &SCOPES } else { &VIEW_SCOPES });
        let mut args: Vec<_> = expected_scopes.iter().flat_map(|s| ["--scope", *s]).collect();
        if owner_library || owner_session || (native && (tet.is_some() || !self.scoped_guidance)) {
            args.extend_from_slice(&["--subject", owner_subject(self.scoped_guidance)]);
        }
        let session = self.issue(&args, if owner_library { "Nostreka Library" } else { "Nostreka" })?;
        let session_id = json_string_field(&session, "sessionId")?.to_string();
        let token = json_string_field(&session, "token")?;
        let expires_at = json_string_field(&session, "expiresAt")?;
        let path = self.clients.join(&session_id);

        let registry = self.client_lock()?;
        let client_file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        sys::flock_ex(client_file.as_raw_fd())?;
        drop(registry);
        drop(launch_lock);

        let result = (|| -> AppResult<()> {
            if management.is_some() {
                self.check_grant(Some(&session_id), Some(&session), Some(token), expected_scopes)?;
            }
            if !scopes_match(session.get("scopes"), expected_scopes)
                || sys::is_stopping()
                || sys::any_ready(&watched)?
            {
                return Err(AppError::msg("Local session unavailable"));
            }

            let tet_json = match tet {
                Some(t) => json!({
                    "socket": t.socket,
                    "token": t.token,
                    "owner": t.owner,
                    "homeEnvironmentId": t.home_environment_id,
                }),
                None => Value::Null,
            };
            let mut frame = Map::new();
            frame.insert("origin".to_string(), json!(host.origin));
            frame.insert("environmentId".to_string(), json!(host.environment_id));
            frame.insert("access".to_string(), json!(token));
            frame.insert("expiresAt".to_string(), json!(expires_at));
            frame.insert("tet".to_string(), tet_json);
            if management.is_none() && !owner_library
                && tet.is_none()
                && self.host_only
                && let Some(standalone) = self.probe_standalone_library(host)
            {
                frame.insert("standaloneLibrary".to_string(), standalone);
            }
            // Only the native browser can host agent tabs.
            if native {
                let proof = sys::hmac_sha256_hex(
                    self.secret.as_bytes(),
                    format!("browser:{session_id}").as_bytes(),
                )?;
                frame.insert("browserProof".to_string(), json!(proof));
            }
            let payload = serde_json::to_vec(&Value::Object(frame))?;
            let len_bytes = (payload.len() as u32).to_ne_bytes();
            let mut stdout = io::stdout().lock();
            stdout.write_all(&len_bytes)?;
            stdout.write_all(&payload)?;
            stdout.flush()?;
            drop(stdout);

            // EOF makes the browser request a fresh frame after either service
            // exits or before its own bearer expires.
            watched.push(0); // stdin
            watched.push(self.wakeup_fd);
            let renew_at = expires_from_value(&session)? - 30.0;
            while !sys::is_stopping() && sys::now_epoch_secs() < renew_at {
                let remaining = (renew_at - sys::now_epoch_secs()).clamp(0.0, 3600.0);
                let timeout_ms = (remaining * 1000.0) as i32;
                let ready = sys::poll_fds(&watched, Some(timeout_ms))?;
                if ready.into_iter().any(|r| r) {
                    break;
                }
            }
            Ok(())
        })();

        // EOF tells the browser to drop the grant before waiting for cleanup.
        unsafe {
            libc::close(1);
        }
        if !sys::any_ready(&[pidfd]).unwrap_or(true) {
            let _ = self.revoke(&session_id, false);
            let _ = fs::remove_file(&path);
        }
        drop(client_file);
        result
    }
}

struct Revoker {
    conn: HttpConnection,
    auth_header: String,
}

impl Revoker {
    fn revoke(&mut self, session_id: &str, pairing: bool) -> AppResult<()> {
        let (path, field) = if pairing {
            ("pairing-links", "id")
        } else {
            ("clients", "sessionId")
        };
        let body = serde_json::to_vec(&json!({ field: session_id }))?;
        let url = format!("/api/auth/{path}/revoke");
        let _ = self.conn.request(
            &url,
            Some(&body),
            &[
                ("Content-Type", "application/json"),
                ("Authorization", &self.auth_header),
            ],
        )?;
        Ok(())
    }
}

pub struct LocalTet<'a> {
    service: &'a LocalHost,
    host: &'a HostDescriptor,
    attach_only: bool,
    folder: PathBuf,
    config: PathBuf,
    owner: String,
    contact_id: String,
}

impl<'a> LocalTet<'a> {
    pub fn new(
        service: &'a LocalHost,
        host: &'a HostDescriptor,
        attach_only: bool,
    ) -> AppResult<Self> {
        let folder = service.tet_folder.clone();
        let parent = folder
            .parent()
            .ok_or_else(|| AppError::msg("Unsafe local service path"))?;
        sys::private(parent, FileKind::Dir)?;
        if !attach_only {
            sys::mkdir_p_private(&folder)?;
        }
        sys::private(&folder, FileKind::Dir)?;
        let config = folder.join("config.json");
        // An offline merge keeps the original Tet device grants bound to the contact.
        // Only the engine that received that home's threads may serve it.
        let contact_id = if config.exists() {
            sys::private(&config, FileKind::Regular)?;
            let saved = read_json_file(&config)?;
            if let Some(engine) = saved.get("mergedEngineId") {
                if service.tet_only || engine.as_str() != Some(&host.environment_id)
                    || saved.get("tetOnly") != Some(&Value::Bool(false))
                    || saved.get("connectFile").is_some()
                {
                    return Err(AppError::msg("Unexpected merged Tet engine"));
                }
                json_string_field(&saved, "homeEnvironmentId")?.to_string()
            } else {
                host.environment_id.clone()
            }
        } else {
            host.environment_id.clone()
        };
        if service.managed.as_ref().is_some_and(|m| m.external && m.role == "both")
            && contact_id == host.environment_id
        {
            return Err(AppError::msg("Missing the merged Tet configuration"));
        }
        let owner = format!("local:{contact_id}");
        Ok(Self {
            service,
            host,
            attach_only,
            folder,
            config,
            owner,
            contact_id,
        })
    }

    pub fn read(&self) -> AppResult<Value> {
        sys::private(&self.config, FileKind::Regular)?;
        let config = read_json_file(&self.config)?;
        let environment = &self.host.environment_id;
        let hosts = config.get("hosts").and_then(Value::as_array);
        let devices = config.get("devices").and_then(Value::as_array);
        let valid = config.get("owner").and_then(Value::as_str) == Some(self.owner.as_str())
            && config.get("homeEnvironmentId").and_then(Value::as_str)
                == Some(self.contact_id.as_str())
            && (hosts.is_some_and(|h| {
                h.len() == 1
                    && h[0].get("environmentId").and_then(Value::as_str)
                        == Some(environment.as_str())
            }) || (config.get("mergedEngineId").and_then(Value::as_str) == Some(environment.as_str())
                && !config.as_object().is_some_and(|m| m.contains_key("hosts") || m.contains_key("sessionId"))))
            && devices.is_some_and(|d| d.len() == 1);
        if !valid {
            return Err(AppError::msg("Unexpected local Tet home"));
        }
        Ok(config)
    }

    pub fn start_if_idle(&self, config_path: Option<&Path>) -> AppResult<Option<Child>> {
        // The launch lock serializes browsers. This second lock outlives every
        // browser and is inherited by the independent home and its supervisor.
        let lock = sys::open_no_follow(
            &self.folder.join("lock"),
            libc::O_WRONLY | libc::O_CREAT | libc::O_APPEND,
            0o600,
        )?;
        match sys::flock_ex_nb(lock.as_raw_fd()) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => return Ok(None),
            Err(err) => return Err(err.into()),
        }
        let child = self.supervisor_command(lock.as_raw_fd(), config_path)?.spawn()?;
        drop(lock);
        Ok(Some(child))
    }

    fn supervisor_command(&self, lock_fd: RawFd, config_path: Option<&Path>) -> AppResult<Command> {
        let mut cmd = Command::new(sys::canonical_exe()?);
        // The home fetches Rules & Skills itself. Keep Tet's own provider and Work settings.
        apply_host_agent_env(&mut cmd, config_path, AgentEnv::Git)?;
        if let Some(base) = config_path.and_then(Path::parent) {
            cmd.env("NOSTREKA_TET_DATA_ROOT", base);
        } else {
            cmd.env_remove("NOSTREKA_TET_DATA_ROOT");
        }
        cmd.args(["session", "--tet", &lock_fd.to_string()])
            .arg(&self.service.home)
            .arg(&self.service.binary)
            .arg(&self.service.project)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        unsafe {
            cmd.pre_exec(move || {
                sys::clear_cloexec(lock_fd)?;
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        Ok(cmd)
    }

    /// Wait for Tet while the engine watched by `host_fd` runs.
    pub fn connect(
        &self,
        host_fd: RawFd,
        config_path: Option<&Path>,
    ) -> AppResult<(TetDevice, i32)> {
        let mut supervisor: Option<Child> = None;
        // Like the engine, a registered service's Tet has no startup limit.
        let deadline = self
            .service
            .managed
            .is_none()
            .then(|| Instant::now() + Duration::from_secs(20));
        let mut previous: Option<Instant> = None;
        while !sys::is_stopping() && deadline.is_none_or(|d| Instant::now() < d) {
            if sys::any_ready(&[host_fd])? {
                break;
            }
            if !self.attach_only {
                if supervisor.is_none() {
                    supervisor = self.start_if_idle(config_path)?;
                }
                if let Some(proc) = supervisor.as_mut()
                    && proc.try_wait()?.is_some()
                {
                    break;
                }
            }
            match self.read() {
                Ok(config) => {
                    let pid = config.get("pid").and_then(Value::as_i64).unwrap_or(0) as i32;
                    let host_pid =
                        config.get("hostPid").and_then(Value::as_i64).unwrap_or(0) as i32;
                    // Another Tet holds the lock for a previous engine. Its supervisor stops it
                    // once that engine is gone. One that outlived its supervisor never stops.
                    if supervisor.is_none() && !self.attach_only && host_pid != self.service.pid {
                        let since = *previous.get_or_insert_with(Instant::now);
                        if since.elapsed() >= PREVIOUS_TET_GRACE {
                            return Err(AppError::msg(
                                "A Tet started for a previous engine still holds the Tet lock. Stop that Tet process, then restart.",
                            ));
                        }
                    }
                    let url_ok = config
                        .get("hosts")
                        .and_then(|h| h.get(0))
                        .and_then(|h| h.get("url"))
                        .and_then(Value::as_str)
                        == Some(self.host.origin.as_str());
                    let unexpired = expires_from_value(&config)
                        .map(|exp| sys::now_epoch_secs() < exp)
                        .unwrap_or(false);
                    if pid > 0 && host_pid == self.service.pid && url_ok && unexpired {
                        match self.probe(&config) {
                            Ok(()) => match self.service.check_tet_grant(&config) {
                                Ok(()) => {
                                    let socket = json_string_field(&config, "socket")?.to_string();
                                    let token = config["devices"][0]
                                        .as_str()
                                        .ok_or_else(|| AppError::msg("Unexpected local Tet home"))?
                                        .to_string();
                                    return Ok((
                                        TetDevice {
                                            socket,
                                            token,
                                            owner: self.owner.clone(),
                                            home_environment_id: self.contact_id.clone(),
                                        },
                                        pid,
                                    ));
                                }
                                Err(AppError::Message(m)) => return Err(AppError::Message(m)),
                                Err(_) => {}
                            },
                            Err(AppError::Message(m)) => return Err(AppError::Message(m)),
                            Err(_) => {}
                        }
                    }
                }
                Err(AppError::Message(m)) => return Err(AppError::Message(m)),
                Err(_) => {}
            }
            if self.attach_only {
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        Err(AppError::msg("Local Tet unavailable"))
    }

    pub fn probe(&self, config: &Value) -> AppResult<()> {
        let socket_str = json_string_field(config, "socket")?;
        let path = Path::new(socket_str);
        let parent = path
            .parent()
            .ok_or_else(|| AppError::msg("Unsafe local service path"))?;
        sys::private(parent, FileKind::Dir)?;
        sys::private(path, FileKind::Socket)?;
        let mut conn = HttpConnection::connect_unix(path)?;
        let pid = conn.peer_pid()?;
        if pid != json_i32_field(config, "pid")? {
            return Err(AppError::msg("Unexpected local Tet process"));
        }
        let token = config
            .get("devices")
            .and_then(|d| d.get(0))
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::msg("Unexpected local Tet home"))?;
        let auth = format!("Bearer {token}");
        let body = serde_json::to_vec(&json!({ "method": "changes" }))?;
        let _ = conn.request(
            "/call",
            Some(&body),
            &[
                ("Content-Type", "application/json"),
                ("Authorization", &auth),
            ],
        )?;
        Ok(())
    }

    fn socket_path(&self) -> AppResult<String> {
        // Never remove an existing socket. A fresh name also handles SIGKILL.
        let name = format!("{}.sock", sys::token_hex(8)?);
        let mut folder = self.folder.clone();
        if sys::path_bytes(&folder.join(&name)).len() >= 104 {
            // Keep the short private parent after shutdown. Browsers briefly
            // retry the old socket while switching to the new monitor frame.
            let hash = sys::sha256_hex(sys::path_bytes(&folder));
            let tag = format!("tet-{}", &hash[..16]);
            folder = std::env::temp_dir().join(&tag);
            if sys::path_bytes(&folder.join(&name)).len() >= 104 {
                folder = PathBuf::from("/tmp").join(&tag);
            }
            sys::mkdir_p_private(&folder)?;
            sys::private(&folder, FileKind::Dir)?;
        }
        let path = folder.join(&name);
        if fs::symlink_metadata(&path).is_ok() {
            return Err(AppError::msg("Local Tet socket already exists"));
        }
        Ok(path.to_string_lossy().into_owned())
    }

    fn serve(&self, lock_fd: RawFd, host_fd: RawFd) -> AppResult<()> {
        if !sys::same_stat(lock_fd, &self.folder.join("lock"))? {
            return Err(AppError::msg("Invalid local Tet lock"));
        }
        sys::flock_ex_nb(lock_fd)?;
        let mut config = match self.read() {
            Ok(Value::Object(map)) => map,
            Ok(_) => return Err(AppError::msg("Unexpected local Tet home")),
            Err(AppError::Internal(_)) if !self.config.exists() => {
                let mut m = Map::new();
                m.insert("owner".to_string(), json!(self.owner));
                m.insert(
                    "homeEnvironmentId".to_string(),
                    json!(self.host.environment_id),
                );
                m.insert("devices".to_string(), json!([sys::token_urlsafe(32)?]));
                m
            }
            Err(err) => return Err(err),
        };
        let root = self
            .service
            .binary
            .parent()
            .ok_or_else(|| AppError::internal("Missing binary directory"))?;

        while !sys::is_stopping() && !sys::any_ready(&[host_fd])? {
            // Reuse an unexpired grant across host restarts. A revoked grant is
            // not an expired grant and must not silently authorize a replacement.
            // Keep Tet's dispatch grant without an owner subject so Tet's model-written
            // startWork briefs never count as the owner's own words for edit_guidance.
            config.remove("ownerSubject");
            let needs_issue = !config.contains_key("hosts")
                || sys::now_epoch_secs() >= expires_from_value(&Value::Object(config.clone()))?;
            if needs_issue {
                let session = self
                    .service
                    .issue(&["--scope", SCOPES[0], "--scope", SCOPES[1]], "Local Tet")?;
                let sid = json_string_field(&session, "sessionId")?.to_string();
                let exp = json_string_field(&session, "expiresAt")?.to_string();
                let tok = json_string_field(&session, "token")?.to_string();
                config.insert("sessionId".to_string(), json!(sid));
                config.insert("expiresAt".to_string(), json!(exp));
                config.insert(
                    "hosts".to_string(),
                    json!([{
                        "environmentId": self.host.environment_id,
                        "name": "This computer",
                        "auth": { "type": "bearer", "token": tok },
                    }]),
                );
            }
            // Issue a separate local-home-owner session exclusively for registering the unified
            // Rules & Skills owner library and migrating legacy local_guidance (never for dispatch).
            if self.service.tet_only {
                config.remove("ownerLibrary");
            } else {
                let lib_valid = config
                    .get("ownerLibrary")
                    .and_then(|lib| {
                        let exp = expires_from_value(lib).ok()?;
                        if sys::now_epoch_secs() >= exp {
                            return None;
                        }
                        let sid = lib.get("sessionId").and_then(Value::as_str);
                        let tok = lib.pointer("/auth/token").and_then(Value::as_str);
                        self.service.check_grant(sid, Some(lib), tok, &SCOPES).ok()
                    })
                    .is_some();
                if !lib_valid {
                    let lib_session = self.service.issue(
                        &[
                            "--scope",
                            SCOPES[0],
                            "--scope",
                            SCOPES[1],
                            "--subject",
                            "local-home-owner",
                        ],
                        "Local Tet Library",
                    )?;
                    let sid = json_string_field(&lib_session, "sessionId")?.to_string();
                    let exp = json_string_field(&lib_session, "expiresAt")?.to_string();
                    let tok = json_string_field(&lib_session, "token")?.to_string();
                    config.insert(
                        "ownerLibrary".to_string(),
                        json!({
                            "sessionId": sid,
                            "expiresAt": exp,
                            "url": self.host.origin,
                            "auth": { "type": "bearer", "token": tok },
                        }),
                    );
                } else if let Some(Value::Object(lib)) = config.get_mut("ownerLibrary") {
                    lib.insert("url".to_string(), json!(self.host.origin));
                }
            }
            if let Some(Value::Object(host0)) = config
                .get_mut("hosts")
                .and_then(Value::as_array_mut)
                .and_then(|a| a.first_mut())
            {
                host0.insert("url".to_string(), json!(self.host.origin));
                host0.insert("personal".to_string(), Value::Bool(true));
            }
            let val = Value::Object(config.clone());
            self.service.check_tet_grant(&val)?;
            // A private engine pairs only the contact, like a standalone home.
            if !self.service.tet_only && !config.contains_key("mergedEngineId")
                && let Some(parent) = self.folder.parent()
            {
                config.insert(
                    "connectFile".to_string(),
                    json!(parent.join("connect.json").to_string_lossy().into_owned()),
                );
            }
            config.insert("connect".to_string(), Value::Bool(true));
            config.insert("tetOnly".to_string(), Value::Bool(self.service.tet_only));
            config.insert("socket".to_string(), json!(self.socket_path()?));
            config.insert("hostPid".to_string(), json!(self.service.pid));
            config.insert("pid".to_string(), Value::Null);
            sys::write_state_atomic(&self.config, &Value::Object(config.clone()))?;

            let mut cmd = Command::new(root.join("node"));
            cmd.arg(root.join("tet/main.mjs"))
                .arg(&self.config)
                .current_dir(&self.folder);
            unsafe {
                cmd.pre_exec(move || {
                    sys::clear_cloexec(lock_fd)?;
                    Ok(())
                });
            }
            let mut child = Some(cmd.spawn()?);
            let child_pid = child.as_ref().unwrap().id() as i32;
            let result = (|| -> AppResult<bool> {
                config.insert("pid".to_string(), json!(child_pid));
                sys::write_state_atomic(&self.config, &Value::Object(config.clone()))?;
                let mut deadline = expires_from_value(&Value::Object(config.clone()))?;
                if let Some(lib) = config.get("ownerLibrary")
                    && let Ok(lib_exp) = expires_from_value(lib)
                {
                    deadline = deadline.min(lib_exp);
                }
                let child_exit = ProcessExit::open(child_pid)?;
                let watched = [host_fd, child_exit.raw_fd(), self.service.wakeup_fd];
                while !sys::is_stopping() && sys::now_epoch_secs() < deadline {
                    let remaining = (deadline - sys::now_epoch_secs()).clamp(0.0, 3600.0);
                    let ready = sys::poll_fds(&watched, Some((remaining * 1000.0) as i32))?;
                    if ready.into_iter().any(|r| r) {
                        return Ok(true);
                    }
                }
                Ok(false)
            })();
            sys::terminate_child(&mut child);
            if result? {
                return Ok(());
            }
        }
        Ok(())
    }
}

fn serve_headless(
    service: &mut LocalHost,
    host: &HostDescriptor,
    launch_lock: File,
    pidfd: RawFd,
    host_only: bool,
    mut attempt: bool,
    config_path: Option<&Path>,
) -> AppResult<()> {
    let mut listener: Option<Child> = None;
    let mut standalone_library: Option<Child> = None;
    let mut addons: Option<AddonSupervisor> = None;
    let result = (|| -> AppResult<()> {
        service.reap_clients()?;
        let has_tet = if host_only {
            if !service.host_only {
                return Err(AppError::msg("A personal host is already running"));
            }
            false
        } else {
            let tet = LocalTet::new(service, host, false)?;
            tet.connect(pidfd, config_path)?;
            if service.host_only {
                // Only an explicit personal launch can promote an execution host.
                service.host_only = false;
                service.save()?;
            }
            true
        };
        if sys::is_stopping() || sys::any_ready(&[pidfd])? {
            return Err(AppError::msg("Local service unavailable"));
        }
        drop(launch_lock);
        if service.process.is_none() {
            println!("Nostreka host already running at {}", host.origin);
            let _ = io::stdout().flush();
            return Ok(());
        }
        println!("Nostreka host ready at {}", host.origin);
        let _ = io::stdout().flush();

        let managed_meta = service.managed.as_ref().map(|cfg| {
            let operator = PathBuf::from(&cfg.operator);
            let external = cfg.external;
            let binding = operator.join("userdata/secrets").join(if external {
                "seszat.json"
            } else {
                "connect.json"
            });
            (operator, external, binding)
        });
        let root = service
            .binary
            .parent()
            .ok_or_else(|| AppError::internal("Missing binary directory"))?
            .to_path_buf();
        let base = root
            .parent()
            .ok_or_else(|| AppError::internal("Missing installation directory"))?
            .to_path_buf();
        let operator_home = service
            .managed
            .as_ref()
            .map(|cfg| PathBuf::from(&cfg.operator))
            .unwrap_or_else(|| service.home.clone());
        if service.tet_only {
            AddonSupervisor::cleanup_orphans_in(&operator_home);
            AddonSupervisor::clear_secrets(&operator_home);
            if addon::has_enabled_addons(&operator_home) {
                sys::log_error("Add-ons cannot run on a dedicated Tet home (--tet-only).");
            }
        } else {
            let bridge_path = if has_tet {
                service.tet_folder.join("tasks-local.json")
            } else {
                host_tasks_bridge(&service.home, service.managed.as_ref())
            };
            let mut sup = AddonSupervisor::new(operator_home, bridge_path);
            sup.prepare_startup();
            addons = Some(sup);
        }

        let mut retry = Instant::now();
        // An attempt's window starts once its required children run and the host is
        // ready. A failed readiness check starts it again.
        let mut window: Option<(Instant, std::time::SystemTime)> = None;

        while !sys::is_stopping() {
            if let Some(sup) = addons.as_mut() {
                sup.tick();
            }
            if let Some((operator, external, binding)) = managed_meta.as_ref()
                && Instant::now() >= retry
            {
                let mut started = false;
                // Tet holds its lock while it runs, so starting it again means it was lost.
                let mut lost = false;
                if has_tet {
                    let tet = LocalTet::new(service, host, false)?;
                    if tet.start_if_idle(config_path)?.is_some() {
                        started = true;
                        lost = true;
                    }
                }
                // Pairing can finish after startup. The listener also takes its
                // own lock so a pre-existing operator cannot be duplicated.
                let listener_dead = match listener.as_mut() {
                    None => true,
                    Some(proc) => proc.try_wait()?.is_some(),
                };
                lost |= listener.is_some() && listener_dead;
                if attempt && let Some(cfg) = service.managed.as_ref() {
                    if lost {
                        return Err(AppError::msg(
                            "A required process exited before the update was confirmed",
                        ));
                    }
                    // A listener for a new pairing starts below and joins the window next time.
                    let waiting =
                        listener.is_none() && (*external || service.host_only) && binding.is_file();
                    let ready = || service_ready(&base, cfg);
                    match window {
                        _ if waiting || !ready() => window = None,
                        None => window = Some((Instant::now(), std::time::SystemTime::now())),
                        Some((since, at)) if since.elapsed() >= update::CONFIRM_AFTER => {
                            // A paired host also reached Connect during the window.
                            let healthy = || ready() && update::connected_since(cfg, at);
                            match update::confirm(&base, &root, cfg, &healthy) {
                                Ok(true) => attempt = false,
                                Ok(false) => window = None,
                                Err(err) => eprintln!("Could not confirm the update: {err}"),
                            }
                        }
                        Some(_) => {}
                    }
                }
                if (*external || service.host_only) && listener_dead && binding.is_file() {
                    sys::terminate_child(&mut standalone_library);
                    let mut cmd = Command::new(root.join("nostreka-ai"));
                    // Git sources fetched by the Connect worker use the same credentials.
                    apply_host_agent_env(&mut cmd, config_path, AgentEnv::Full)?;
                    without_tet_access(&mut cmd)
                        .arg("listen")
                        .arg(operator);
                    if *external {
                        cmd.arg("--seszat");
                    }
                    cmd.stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null());
                    listener = Some(cmd.spawn()?);
                    started = true;
                } else if !*external && service.host_only && !binding.is_file() {
                    let lib_dead = match standalone_library.as_mut() {
                        None => true,
                        Some(proc) => proc.try_wait()?.is_some(),
                    };
                    if lib_dead {
                        let mut cmd = Command::new(root.join("node"));
                        apply_host_agent_env(&mut cmd, config_path, AgentEnv::Full)?;
                        without_tet_access(&mut cmd)
                            .arg(root.join("tet/library-main.mjs"))
                            .arg(operator)
                            .arg(&host.environment_id)
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null());
                        standalone_library = Some(cmd.spawn()?);
                        started = true;
                    }
                }
                retry = Instant::now() + Duration::from_secs(if started { 5 } else { 15 });
            }
            let managed_timeout = managed_meta
                .is_some()
                .then(|| retry.saturating_duration_since(Instant::now()));
            let addon_timeout = addons.as_ref().map(AddonSupervisor::next_poll_timeout);
            let timeout_ms = match (managed_timeout, addon_timeout) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            }
            .map(|d| d.as_millis().min(i32::MAX as u128) as i32);
            let ready = sys::poll_fds(&[pidfd, service.wakeup_fd], timeout_ms)?;
            if ready[0] {
                let code = service
                    .process
                    .as_mut()
                    .and_then(|p| p.wait().ok())
                    .and_then(|s| s.code())
                    .unwrap_or(1);
                return Err(AppError::ExitCode(code));
            }
        }
        Ok(())
    })();

    // Stop the children together. The engine may take up to a minute to save
    // continuations, and the whole stop stays under the service manager's 90 s.
    // Signal add-ons alongside them so add-ons never extend the shutdown budget.
    let addon_shutdown = addons.as_mut().map(AddonSupervisor::begin_shutdown);
    let started = service.process.is_some();
    sys::terminate_children(
        &mut [&mut standalone_library, &mut listener, &mut service.process],
        ENGINE_STOP,
    );
    if started {
        let _ = service.shutdown();
    }
    if let (Some(sup), Some(when)) = (addons.as_mut(), addon_shutdown) {
        sup.finish_shutdown(when);
    }
    result
}

/// `attempt` is set when a registered service runs an attempt of an armed release,
/// which `serve_headless` confirms after its window.
pub fn run_session(
    raw_args: &[String],
    mut managed: Option<ManagedConfig>,
    config_path: Option<&Path>,
    attempt: bool,
) -> AppResult<()> {
    let wakeup = SignalWakeup::install()?;
    let mut args: Vec<&str> = raw_args.iter().map(String::as_str).collect();
    let mode = match args.first().copied() {
        Some("--headless") => {
            args.remove(0);
            SessionMode::Headless
        }
        Some("--attach") => {
            args.remove(0);
            SessionMode::Attach
        }
        Some("--pairing") => {
            args.remove(0);
            SessionMode::Pairing
        }
        Some("--tet") => {
            args.remove(0);
            SessionMode::Tet
        }
        _ => SessionMode::Default,
    };
    let headless = mode == SessionMode::Headless;
    let mut attach_only = mode == SessionMode::Attach;
    let host_only = matches!(
        mode,
        SessionMode::Default | SessionMode::Headless | SessionMode::Attach
    ) && args.first().copied() == Some("--host-only");
    if host_only {
        args.remove(0);
    }
    let owner_library = mode == SessionMode::Attach && args.first().copied() == Some("--owner-library");
    if owner_library {
        args.remove(0);
    }
    let owner_session = mode == SessionMode::Attach && !owner_library && args.first().copied() == Some("--owner-session");
    if owner_session {
        args.remove(0);
    }
    let management: Option<&[&str]> = if mode == SessionMode::Attach && !owner_library && !owner_session {
        match args.first().copied() {
            Some("--manage") => Some(&PROVIDER_SCOPES),
            Some("--manage-settings") => Some(&MANAGE_SCOPES),
            _ => None,
        }
    } else {
        None
    };
    let manage = management.is_some();
    if manage {
        args.remove(0);
    }
    let tet_only = (headless || manage) && !host_only && args.first().copied() == Some("--tet-only");
    if tet_only {
        args.remove(0);
    }
    let tet_lock: RawFd = if mode == SessionMode::Tet {
        if args.is_empty() {
            return Err(AppError::internal("Missing tet lock fd"));
        }
        args.remove(0)
            .parse()
            .map_err(|_| AppError::internal("Invalid tet lock fd"))?
    } else {
        if !headless && !(sys::client_pipe(0, attach_only) && sys::client_pipe(1, attach_only)) {
            return Err(AppError::msg("This helper requires private client pipes"));
        }
        -1
    };

    sys::umask_private();
    if args.len() != 3 {
        return Err(AppError::internal("Expected HOME BINARY PROJECT arguments"));
    }
    let home = resolve_path(Path::new(args[0]))?;
    let binary = resolve_path(Path::new(args[1]))?;
    let project = resolve_path(Path::new(args[2]))?;

    // Clients of a managed installation may attach, never bootstrap another
    // engine or mint a local owner session for a shared Desktop installation.
    if managed.is_none()
        && mode != SessionMode::Tet
        && let Some(hosting) = binary
            .parent()
            .and_then(Path::parent)
            .map(|p| p.join("hosting.json"))
        && hosting.exists()
    {
        let assigned = read_json_file(&hosting)?;
        let assigned_home = assigned
            .get("home")
            .and_then(Value::as_str)
            .map(PathBuf::from);
        let assigned_external = assigned
            .get("external")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if assigned_home.as_deref() != Some(home.as_path()) || assigned_external || headless {
            return Err(AppError::msg(
                "Use the configured service and its authorized client connection",
            ));
        }
        attach_only = true;
    }

    if !project.is_dir() {
        return Err(AppError::msg("Expected a project directory"));
    }

    let maintenance_socket = managed.as_ref().and_then(|_| {
        std::env::var_os("SESZAT_MAINTENANCE_SOCKET").filter(|v| !v.is_empty())
    });

    let keys_to_remove: Vec<String> = std::env::vars()
        .map(|(k, _)| k)
        .filter(|k| is_engine_setting(k))
        .collect();
    for key in keys_to_remove {
        unsafe { std::env::remove_var(&key) };
    }

    // Finder and desktop launchers often omit the Codex installer and Homebrew paths.
    // Keep an explicit PATH first and allow a first-time install while the host is up.
    let current_path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string());
    let mut search: Vec<String> = current_path.split(':').map(String::from).collect();
    let local_bin = sys::home_dir()?
        .join(".local/bin")
        .to_string_lossy()
        .into_owned();
    let mut extras = vec![local_bin];
    if let Some(root) = binary.parent() {
        extras.push(root.to_string_lossy().into_owned());
    }
    extras.push("/opt/homebrew/bin".to_string());
    extras.push("/usr/local/bin".to_string());
    for extra in extras {
        if !search.contains(&extra) {
            search.push(extra);
        }
    }
    unsafe {
        std::env::set_var("PATH", search.join(":"));
        std::env::set_var("SESZAT_HOME", &home);
    }
    if let Some(ref cfg) = managed
        && let Some(origin) = cfg.env.get("SESZAT_PUBLIC_ORIGIN")
    {
        unsafe { std::env::set_var("SESZAT_PUBLIC_ORIGIN", origin) };
    }

    if !attach_only {
        sys::mkdir_p_private(&home)?;
    }
    let info = fs::metadata(&home)?;
    if info.uid() != sys::getuid() || (info.mode() & 0o022) != 0 {
        return Err(AppError::msg("Unsafe local service directory"));
    }
    let userdata = home.join("userdata");
    if !attach_only {
        sys::mkdir_p_private(&userdata)?;
    }
    sys::private(&userdata, FileKind::Dir)?;

    let mut service = LocalHost::new(home.clone(), binary.clone(), project);
    service.managed = managed.clone();
    service.maintenance_socket = maintenance_socket;
    service.wakeup_fd = wakeup.raw_fd();

    if mode == SessionMode::Tet {
        let state = read_json_file(&service.state)?;
        service.pid = json_i32_field(&state, "pid")?;
        service.port = state
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|p| u16::try_from(p).ok())
            .ok_or_else(|| AppError::msg("Invalid local service state"))?;
        service.secret = json_string_field(&state, "secret")?.to_string();
        service.tet_only = state
            .get("tetOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let pidfd = ProcessExit::open(service.pid)?;
        let host = {
            let mut conn = service.connect()?;
            verify(&mut conn, &service.secret)?;
            service.identify(&mut conn)?
        };
        let tet = LocalTet::new(&service, &host, false)?;
        // Tet runs without its log when the file cannot be opened.
        let _ = crate::service::keep_log(tet.folder.join("tet.log"));
        return tet.serve(tet_lock, pidfd.raw_fd());
    }

    let lock_flags = if attach_only {
        libc::O_RDWR
    } else {
        libc::O_WRONLY | libc::O_CREAT | libc::O_APPEND
    };
    let launch_lock = sys::open_no_follow(&home.join("launch.lock"), lock_flags, 0o600)?;
    // Connect can attach the host and Tet in parallel while startup stays exclusive.
    if mode == SessionMode::Attach {
        sys::flock_sh(launch_lock.as_raw_fd())?;
    } else {
        sys::flock_ex(launch_lock.as_raw_fd())?;
    }

    if let Some(ref cfg) = managed {
        // Setup reserves a UUID in hosting.json before the first engine
        // launch. Publish it exclusively, using the engine's on-disk format.
        let marker = home.join("userdata/environment-id");
        let userdata_empty = fs::read_dir(&userdata)?.next().is_none();
        if cfg.initializing && !marker.exists() && userdata_empty {
            let suffix = sys::token_hex(8)?;
            let temp = home.join(format!(".env-id-{suffix}"));
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?;
            writeln!(file, "{}", cfg.environment_id)?;
            file.flush()?;
            drop(file);
            let link_res = fs::hard_link(&temp, &marker);
            let _ = fs::remove_file(&temp);
            link_res?;
        }
        let actual = fs::read_to_string(&marker)?.trim().to_string();
        if actual != cfg.environment_id {
            return Err(AppError::msg("Unexpected host identity"));
        }
    }

    let settings = home.join("userdata/settings.json");
    let is_managed_external = managed.as_ref().is_some_and(|m| m.external);
    if !attach_only && !settings.exists() && !is_managed_external {
        let data = serde_json::to_vec(&json!({
            "defaultRuntimeMode": "auto",
            "sidebarAutoSettleAfterDays": null,
            "sidebarAutoSettleOnMerge": false,
        }))?;
        fs::write(&settings, data)?;
    }

    let effective_mode = if attach_only {
        SessionMode::Attach
    } else {
        mode
    };
    // Management attaches to the existing role without attaching a Tet contact or starting a worker.
    let tet_only = tet_only || (manage && read_json_file(&service.state)?.get("tetOnly") == Some(&Value::Bool(true)));
    let host = service.ensure(effective_mode, host_only, tet_only, config_path)?;

    if let Some(ref mut cfg) = managed {
        let check = (|| -> AppResult<()> {
            if host.environment_id != cfg.environment_id {
                return Err(AppError::msg("Unexpected host identity"));
            }
            if cfg.initializing {
                cfg.initializing = false;
                if let Some(cp) = config_path {
                    let mut val = serde_json::to_value(&*cfg)?;
                    if let Some(obj) = val.as_object_mut() {
                        obj.remove("initializing");
                    }
                    sys::write_state_atomic(cp, &val)?;
                }
                service.managed = Some(cfg.clone());
            }
            Ok(())
        })();
        if let Err(err) = check {
            let _ = service.shutdown();
            return Err(err);
        }
    }

    if managed.is_none()
        && !attach_only
        && !tet_only
        && matches!(mode, SessionMode::Default | SessionMode::Headless)
        && home.join("userdata/secrets/connect.json").is_file()
        && let Some(root) = binary.parent()
    {
        let mut cmd = Command::new(root.join("nostreka-ai"));
        apply_host_agent_env(&mut cmd, config_path, AgentEnv::Full)?;
        without_tet_access(&mut cmd)
            .arg("listen")
            .arg(&home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let _ = cmd.spawn();
    }

    if mode == SessionMode::Pairing {
        let mut buf = Vec::new();
        io::stdin().take(2048).read_to_end(&mut buf)?;
        let command: Value = serde_json::from_slice(&buf)?;
        let result = service.pairing(&host, &command)?;
        serde_json::to_writer(io::stdout(), &result)?;
        io::stdout().flush()?;
        return Ok(());
    }

    let pidfd = ProcessExit::open(service.pid)?;
    if headless {
        return serve_headless(
            &mut service,
            &host,
            launch_lock,
            pidfd.raw_fd(),
            host_only,
            attempt,
            config_path,
        );
    }

    {
        let _cl = service.client_lock()?;
        service.reap_clients()?;
    }
    if service.host_only && mode == SessionMode::Attach && !host_only && !manage {
        return Err(AppError::msg("The running host has no Tet home"));
    }
    let native = mode != SessionMode::Attach;
    if manage || host_only || service.host_only {
        return service.attach(
            &host,
            launch_lock,
            pidfd.raw_fd(),
            None,
            None,
            native,
            owner_library,
            owner_session,
            management,
        );
    }
    let (device, tet_pid) =
        LocalTet::new(&service, &host, attach_only)?.connect(pidfd.raw_fd(), config_path)?;
    let tet_fd = ProcessExit::open(tet_pid)?;
    service.attach(
        &host,
        launch_lock,
        pidfd.raw_fd(),
        Some(&device),
        Some(tet_fd.raw_fd()),
        native,
        owner_library,
        owner_session,
        None,
    )
}

/// Resolve a path like Python's `Path.resolve()` — canonicalizing existing prefixes while
/// still allowing non-existent final components (e.g. a brand-new `NOSTREKA_HOME`).
pub fn resolve_path(path: &Path) -> io::Result<PathBuf> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    if let Ok(canon) = fs::canonicalize(&abs) {
        return Ok(canon);
    }
    let mut missing = Vec::new();
    let mut cur = abs.as_path();
    while !cur.exists() {
        if let Some(name) = cur.file_name() {
            missing.push(name.to_os_string());
        } else {
            break;
        }
        match cur.parent() {
            Some(parent) => cur = parent,
            None => break,
        }
    }
    let mut resolved = if cur.exists() {
        fs::canonicalize(cur)?
    } else {
        cur.to_path_buf()
    };
    for part in missing.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tet_supervisor_gets_git_settings_without_replacing_home_settings() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "tet-git-").unwrap();
        let service = LocalHost::new(tmp.path().into(), "engine".into(), tmp.path().into());
        sys::mkdir_p_private(&service.tet_folder).unwrap();
        let host = HostDescriptor {
            origin: "http://127.0.0.1".into(),
            environment_id: "work".into(),
        };
        let tet = LocalTet::new(&service, &host, false).unwrap();
        let env = tmp.path().join("agent.env");
        fs::write(&env, concat!(
            "GIT_SSH_COMMAND=ssh -o BatchMode=yes\nSSH_AUTH_SOCK=/run/test-agent\n",
            "NOSTREKA_TET_LISTEN=other\nNOSTREKA_TASKS_TOKEN=other\nANTHROPIC_BASE_URL=other\n",
        )).unwrap();
        fs::set_permissions(&env, fs::Permissions::from_mode(0o600)).unwrap();
        let config = tmp.path().join("hosting.json");
        let cmd = tet.supervisor_command(3, Some(&config)).unwrap();
        let vars: BTreeMap<_, _> = cmd.get_envs().map(|(k, v)| {
            (k.to_str().unwrap(), v.unwrap().to_str().unwrap())
        }).collect();
        assert_eq!(vars, BTreeMap::from([
            ("GIT_SSH_COMMAND", "ssh -o BatchMode=yes"),
            ("NOSTREKA_TET_DATA_ROOT", tmp.path().to_str().unwrap()),
            ("SSH_AUTH_SOCK", "/run/test-agent"),
        ]));
    }

    #[test]
    fn merged_contact_uses_the_work_engine_without_reusing_its_old_local_grant() {
        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "merged-home-").unwrap();
        let service = LocalHost::new(tmp.path().into(), "engine".into(), tmp.path().into());
        sys::mkdir_p_private(&service.tet_folder).unwrap();
        let config = service.tet_folder.join("config.json");
        let mut saved = json!({"owner":"local:contact", "homeEnvironmentId":"contact",
            "mergedEngineId":"work", "tetOnly":false, "devices":["test"]});
        sys::write_state_atomic(&config, &saved).unwrap();
        let host = HostDescriptor { origin: "http://127.0.0.1".into(), environment_id: "work".into() };
        let tet = LocalTet::new(&service, &host, false).unwrap();
        assert_eq!(tet.contact_id, "contact");
        assert!(tet.read().is_ok());
        saved["hosts"] = json!([{"environmentId":"contact"}]);
        sys::write_state_atomic(&config, &saved).unwrap();
        assert!(tet.read().is_err());
        saved["hosts"] = json!([{"environmentId":"work"}]);
        sys::write_state_atomic(&config, &saved).unwrap();
        assert!(tet.read().is_ok());
        saved["mergedEngineId"] = json!("another");
        sys::write_state_atomic(&config, &saved).unwrap();
        assert!(LocalTet::new(&service, &host, false).is_err());
    }

    #[test]
    fn startup_waits_for_migration_writes_but_expires_after_silence() {
        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "nostreka-start-").unwrap();
        let data = tmp.path().join("userdata");
        fs::create_dir(&data).unwrap();
        let mut watch = StartupWatch::new(tmp.path());
        let mut now = Instant::now();
        assert!(!watch.stalled(now + Duration::from_secs(46), None));
        for name in ["state.sqlite", "state.sqlite-wal", "state.sqlite-wal"] {
            now += STARTUP_IDLE - Duration::from_secs(1);
            fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(data.join(name))
                .unwrap()
                .write_all(b"page")
                .unwrap();
            assert!(!watch.stalled(now, None));
        }
        // An index scan reads pages without changing the database.
        now += STARTUP_IDLE - Duration::from_secs(1);
        assert!(!watch.stalled(now, Some(1_000_000)));
        assert!(!watch.stalled(now + STARTUP_IDLE - Duration::from_secs(1), None));
        assert!(watch.stalled(now + STARTUP_IDLE, Some(1_000_100)));
    }

    /// Catches a paired host with an adopted Seszat home pointing its engine at a bridge descriptor
    /// the Connect listener never writes, which leaves owner turns without Tasks or integrations.
    #[test]
    fn host_bridge_follows_the_operator_home() {
        let config = ManagedConfig {
            home: "/data/seszat".into(),
            project: "/data".into(),
            role: "agent".into(),
            port: 3773,
            environment_id: "e".into(),
            initializing: false,
            operator: "/data/nostreka/host".into(),
            external: true,
            env: BTreeMap::new(),
        };
        assert_eq!(
            host_tasks_bridge(Path::new("/data/seszat"), Some(&config)),
            Path::new("/data/nostreka/host/userdata/secrets/tasks-bridge.json")
        );
        assert_eq!(
            host_tasks_bridge(Path::new("/data/host"), None),
            Path::new("/data/host/userdata/secrets/tasks-bridge.json")
        );
    }
}
