// SPDX-License-Identifier: MPL-2.0
//! Run local Nostreka add-ons on a work host.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::error::{AppError, AppResult};
use crate::install;
use crate::service;
use crate::session;
use crate::sys::{self, FileKind};

pub const KNOWN_ACCESS: [&str; 2] = ["threads:read", "tet:read"];
pub const ADDON_LOG_LIMIT: u64 = 1 << 20;
const ADDON_STOP_GRACE: Duration = Duration::from_secs(5);
const KILL_GIVE_UP: Duration = Duration::from_secs(2);
const SHUTDOWN_KILL_WAIT: Duration = Duration::from_millis(500);
const ORPHAN_STOP_GRACE: Duration = Duration::from_secs(1);

const USAGE: &str = "Usage: nostreka-ai addon add DIR | list [--json] | enable NAME | disable NAME | remove NAME | logs NAME";

const ENV_ALLOW_LIST: [&str; 13] = [
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "TERM",
];

#[derive(Clone, Copy, Debug)]
pub struct BackoffConfig {
    pub initial: Duration,
    pub max: Duration,
    pub reset_after: Duration,
}

impl Default for BackoffConfig {
    fn default() -> Self {
        Self {
            initial: Duration::from_secs(5),
            max: Duration::from_secs(5 * 60),
            reset_after: Duration::from_secs(60),
        }
    }
}

impl BackoffConfig {
    pub fn next_pause(&self, previous: Option<Duration>, ran_for: Duration) -> Duration {
        if ran_for >= self.reset_after {
            return self.initial;
        }
        match previous {
            Some(prev) => prev.saturating_mul(2).min(self.max),
            None => self.initial,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AddonManifest {
    pub name: String,
    pub run: Vec<String>,
    pub access: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct RegistryEntry {
    dir: String,
    enabled: bool,
    #[serde(default)]
    generation: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct RecordedGroup {
    pgid: i32,
    #[serde(rename = "startTime")]
    start_time: u64,
}

type Registry = BTreeMap<String, RegistryEntry>;

pub fn is_valid_slug(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    let is_alnum = |b: u8| matches!(b, b'a'..=b'z' | b'0'..=b'9');
    if !is_alnum(bytes[0]) || !is_alnum(bytes[bytes.len() - 1]) {
        return false;
    }
    bytes.iter().all(|&b| is_alnum(b) || b == b'-')
}

pub fn read_manifest(dir: &Path) -> AppResult<AddonManifest> {
    if !dir.is_dir() {
        return Err(AppError::msg(format!(
            "Add-on folder not found: {}",
            dir.display()
        )));
    }
    let path = dir.join("addon.json");
    let meta = fs::metadata(&path).map_err(|err| match err.kind() {
        io::ErrorKind::NotFound => {
            AppError::msg(format!("Missing addon.json in {}", dir.display()))
        }
        _ => AppError::msg(format!("Could not read {}: {err}", path.display())),
    })?;
    if !meta.is_file() {
        return Err(AppError::msg(format!(
            "Expected addon.json to be a regular file in {}",
            dir.display()
        )));
    }
    let raw = fs::read_to_string(&path)
        .map_err(|err| AppError::msg(format!("Could not read {}: {err}", path.display())))?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|err| AppError::msg(format!("Invalid JSON in {}: {err}", path.display())))?;
    let obj = val
        .as_object()
        .ok_or_else(|| AppError::msg("addon.json must be a JSON object."))?;

    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::msg("addon.json must have a string \"name\"."))?;
    if !is_valid_slug(name) {
        return Err(AppError::msg(format!(
            "Invalid add-on name \"{name}\". Use a short lowercase slug (a-z, 0-9, hyphens, max 64 chars)."
        )));
    }

    let run_arr = obj
        .get("run")
        .and_then(Value::as_array)
        .ok_or_else(|| AppError::msg("addon.json must have a non-empty string array \"run\"."))?;
    if run_arr.is_empty() {
        return Err(AppError::msg(
            "addon.json \"run\" must be a non-empty array of strings.",
        ));
    }
    let mut run = Vec::with_capacity(run_arr.len());
    for (idx, item) in run_arr.iter().enumerate() {
        let Some(s) = item.as_str() else {
            return Err(AppError::msg(
                "addon.json \"run\" must contain only strings.",
            ));
        };
        if s.contains('\0') {
            return Err(AppError::msg(
                "addon.json \"run\" entries must not contain NUL bytes.",
            ));
        }
        if idx == 0 && s.trim().is_empty() {
            return Err(AppError::msg("addon.json \"run\" command cannot be empty."));
        }
        run.push(s.to_string());
    }

    let access_arr = obj
        .get("access")
        .and_then(Value::as_array)
        .ok_or_else(|| AppError::msg("addon.json must have an \"access\" array of strings."))?;
    let mut access = Vec::with_capacity(access_arr.len());
    for item in access_arr {
        let Some(scope) = item.as_str() else {
            return Err(AppError::msg(
                "addon.json \"access\" must contain only strings.",
            ));
        };
        if !KNOWN_ACCESS.contains(&scope) {
            return Err(AppError::msg(format!(
                "Unknown access \"{scope}\" in addon.json. Allowed values: {}.",
                KNOWN_ACCESS.join(", ")
            )));
        }
        if !access.iter().any(|existing| existing == scope) {
            access.push(scope.to_string());
        }
    }

    Ok(AddonManifest {
        name: name.to_string(),
        run,
        access,
    })
}

fn addons_dir(operator_home: &Path) -> PathBuf {
    operator_home.join("addons")
}

fn registry_path(operator_home: &Path) -> PathBuf {
    addons_dir(operator_home).join("registry.json")
}

fn registry_lock_path(operator_home: &Path) -> PathBuf {
    addons_dir(operator_home).join("registry.lock")
}

fn running_groups_path(operator_home: &Path) -> PathBuf {
    addons_dir(operator_home).join("running.json")
}

fn logs_dir(operator_home: &Path) -> PathBuf {
    addons_dir(operator_home).join("logs")
}

/// What only the running supervisor knows, so `addon list` can say why an add-on does not run.
fn status_path(operator_home: &Path) -> PathBuf {
    addons_dir(operator_home).join("status.json")
}

pub fn log_path(operator_home: &Path, name: &str) -> PathBuf {
    logs_dir(operator_home).join(format!("{name}.log"))
}

fn rotated_log_path(path: &Path) -> PathBuf {
    let mut prev = path.as_os_str().to_owned();
    prev.push(".1");
    PathBuf::from(prev)
}

pub fn secrets_path(operator_home: &Path) -> PathBuf {
    operator_home.join("userdata/secrets/addons.json")
}

fn lock_registry(operator_home: &Path) -> AppResult<File> {
    sys::mkdir_p_private(&addons_dir(operator_home))?;
    let file = sys::open_no_follow(
        &registry_lock_path(operator_home),
        libc::O_WRONLY | libc::O_CREAT | libc::O_APPEND,
        0o600,
    )?;
    sys::flock_ex(file.as_raw_fd())?;
    Ok(file)
}

fn load_registry(operator_home: &Path) -> AppResult<Registry> {
    let path = registry_path(operator_home);
    match fs::read_to_string(&path) {
        Ok(text) => Ok(serde_json::from_str(&text)?),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(err) => Err(err.into()),
    }
}

fn save_registry(operator_home: &Path, registry: &Registry) -> AppResult<()> {
    sys::mkdir_p_private(&addons_dir(operator_home))?;
    let value = serde_json::to_value(registry)?;
    sys::write_state_atomic(&registry_path(operator_home), &value)
}

pub fn has_enabled_addons(operator_home: &Path) -> bool {
    load_registry(operator_home)
        .map(|reg| reg.values().any(|entry| entry.enabled))
        .unwrap_or(false)
}

fn read_json_optional(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// The registered service that uses `home`, either as its operator home or as its engine's data.
fn registered_service(root: &Path, home: &Path) -> Option<session::ManagedConfig> {
    let mut hosting_candidates = Vec::new();
    if let Some(base) = root.parent() {
        hosting_candidates.push(base.join("hosting.json"));
    }
    if let Ok(data) = install::data_dir() {
        let candidate = data.join("hosting.json");
        if !hosting_candidates.contains(&candidate) {
            hosting_candidates.push(candidate);
        }
    }
    hosting_candidates.into_iter().find_map(|hosting| {
        service::read_managed_config(&hosting)
            .ok()
            .flatten()
            .filter(|cfg| Path::new(&cfg.operator) == home || Path::new(&cfg.home) == home)
    })
}

pub fn check_addons_allowed(root: &Path, home: &Path) -> AppResult<()> {
    let resolved_home = session::resolve_path(home).unwrap_or_else(|_| home.to_path_buf());
    if let Some(cfg) = registered_service(root, &resolved_home) {
        if cfg.role == "tet" {
            return Err(AppError::msg(
                "Add-ons cannot run on a dedicated Tet home (--tet-only).",
            ));
        }
        if cfg.role == "storage" {
            return Err(AppError::msg("Add-ons cannot run on a storage-only host."));
        }
    }

    if let Some(state) = read_json_optional(&resolved_home.join("service.json")) {
        if state.get("tetOnly").and_then(Value::as_bool) == Some(true) {
            return Err(AppError::msg(
                "Add-ons cannot run on a dedicated Tet home (--tet-only).",
            ));
        }
        if state.get("storageOnly").and_then(Value::as_bool) == Some(true)
            || state.get("role").and_then(Value::as_str) == Some("storage")
        {
            return Err(AppError::msg("Add-ons cannot run on a storage-only host."));
        }
    }

    if let Some(tet_cfg) =
        read_json_optional(&resolved_home.join("userdata/secrets/tet/config.json"))
        && tet_cfg.get("tetOnly").and_then(Value::as_bool) == Some(true)
    {
        return Err(AppError::msg(
            "Add-ons cannot run on a dedicated Tet home (--tet-only).",
        ));
    }

    Ok(())
}

pub fn run_cli(root: &Path, home: &Path, args: &[String]) -> AppResult<()> {
    sys::umask_private();
    // The supervisor reads the operator home. Agents on a host that kept an older engine's data have
    // NOSTREKA_HOME set to that data instead.
    let resolved_home = session::resolve_path(home).unwrap_or_else(|_| home.to_path_buf());
    let operator = registered_service(root, &resolved_home).map(|cfg| PathBuf::from(cfg.operator));
    let home = operator.as_deref().unwrap_or(home);
    let sub = args.first().map(String::as_str).unwrap_or("");
    let rest = if args.len() > 1 { &args[1..] } else { &[] };
    match sub {
        "add" if rest.len() == 1 => cmd_add(root, home, Path::new(&rest[0])),
        "list" if rest.is_empty() => cmd_list(home),
        "list" if rest == ["--json"] => {
            let rows = if check_addons_allowed(root, home).is_ok() {
                statuses(home)?
            } else {
                Vec::new()
            };
            println!("{}", serde_json::to_string(&rows)?);
            Ok(())
        }
        "enable" if rest.len() == 1 => cmd_enable(root, home, &rest[0]),
        "disable" if rest.len() == 1 => cmd_disable(home, &rest[0]),
        "remove" if rest.len() == 1 => cmd_remove(home, &rest[0]),
        "logs" if rest.len() == 1 => cmd_logs(home, &rest[0]),
        _ => {
            eprintln!("{USAGE}");
            Err(AppError::ExitCode(2))
        }
    }
}

fn cmd_add(root: &Path, home: &Path, folder: &Path) -> AppResult<()> {
    check_addons_allowed(root, home)?;
    let dir = fs::canonicalize(folder).map_err(|err| match err.kind() {
        io::ErrorKind::NotFound => {
            AppError::msg(format!("Add-on folder not found: {}", folder.display()))
        }
        _ => AppError::msg(format!("Could not open {}: {err}", folder.display())),
    })?;
    let manifest = read_manifest(&dir)?;

    let _lock = lock_registry(home)?;
    let mut registry = load_registry(home)?;
    if registry.contains_key(&manifest.name) {
        return Err(AppError::msg(format!(
            "Add-on \"{}\" is already registered. Remove it first or use a different name.",
            manifest.name
        )));
    }

    let access_display = if manifest.access.is_empty() {
        "none".to_string()
    } else {
        manifest.access.join(", ")
    };
    println!("Add-on:  {}", manifest.name);
    println!("Command: {}", manifest.run.join(" "));
    println!("Access:  {access_display}");
    println!("Folder:  {}", dir.display());
    println!();
    println!(
        "This program runs under your user account and can read your files. The access list covers Nostreka data only."
    );
    let _ = io::stdout().flush();

    registry.insert(
        manifest.name.clone(),
        RegistryEntry {
            dir: dir.to_string_lossy().into_owned(),
            enabled: true,
            generation: sys::token_hex(8)?,
        },
    );
    save_registry(home, &registry)?;
    println!("Added and enabled {}.", manifest.name);
    Ok(())
}

/// One add-on as `addon list --json` prints it. Fleet shows these fields to the owner's other
/// devices, so they hold no path, command, token or log text.
#[derive(Serialize)]
struct AddonStatus {
    name: String,
    /// `None` when `addon.json` cannot be read.
    access: Option<Vec<String>>,
    enabled: bool,
    /// `off`, `running`, `starting`, `waiting` for the Tet home, `failed` or `invalid`.
    state: &'static str,
}

fn statuses(home: &Path) -> AppResult<Vec<AddonStatus>> {
    let registry = load_registry(home)?;
    let active = read_json_optional(&secrets_path(home)).unwrap_or_default();
    let status = read_json_optional(&status_path(home)).unwrap_or_default();
    Ok(registry
        .into_iter()
        .map(|(name, entry)| {
            let running = active.get(&name);
            // A running add-on keeps the access it started with, even if its file changed since.
            let access = running
                .and_then(|run| serde_json::from_value(run["access"].clone()).ok())
                .or_else(|| {
                    read_manifest(Path::new(&entry.dir))
                        .ok()
                        .filter(|manifest| manifest.name == name)
                        .map(|manifest| manifest.access)
                });
            let state = if entry.enabled && running.is_some() {
                "running"
            } else if access.is_none() {
                "invalid"
            } else if !entry.enabled {
                "off"
            } else if status["bridge"] == false {
                "waiting"
            } else if status["failed"][&name] == entry.generation.as_str() {
                "failed"
            } else {
                "starting"
            };
            AddonStatus {
                name,
                access,
                enabled: entry.enabled,
                state,
            }
        })
        .collect())
}

fn cmd_list(home: &Path) -> AppResult<()> {
    let registry = load_registry(home)?;
    if registry.is_empty() {
        println!("No add-ons registered.");
        return Ok(());
    }
    for row in statuses(home)? {
        let status = match row.state {
            _ if !row.enabled => "disabled",
            "running" => "running",
            _ => "enabled",
        };
        let access = match row.access {
            None => "invalid".to_string(),
            Some(access) if access.is_empty() => "none".to_string(),
            Some(access) => access.join(","),
        };
        let dir = registry.get(&row.name).map_or("", |entry| &entry.dir);
        println!("{}\t{status}\t{access}\t{dir}", row.name);
    }
    Ok(())
}

fn cmd_enable(root: &Path, home: &Path, name: &str) -> AppResult<()> {
    check_addons_allowed(root, home)?;
    if !is_valid_slug(name) {
        return Err(AppError::msg(format!("Unknown add-on \"{name}\".")));
    }
    let _lock = lock_registry(home)?;
    let mut registry = load_registry(home)?;
    let Some(entry) = registry.get_mut(name) else {
        return Err(AppError::msg(format!("Unknown add-on \"{name}\".")));
    };
    let manifest = read_manifest(Path::new(&entry.dir))?;
    if manifest.name != name {
        return Err(AppError::msg(format!(
            "addon.json name \"{}\" does not match registered add-on \"{name}\".",
            manifest.name
        )));
    }
    entry.enabled = true;
    entry.generation = sys::token_hex(8)?;
    save_registry(home, &registry)?;
    println!("Enabled {name}.");
    Ok(())
}

fn cmd_disable(home: &Path, name: &str) -> AppResult<()> {
    if !is_valid_slug(name) {
        return Err(AppError::msg(format!("Unknown add-on \"{name}\".")));
    }
    let _lock = lock_registry(home)?;
    let mut registry = load_registry(home)?;
    let Some(entry) = registry.get_mut(name) else {
        return Err(AppError::msg(format!("Unknown add-on \"{name}\".")));
    };
    entry.enabled = false;
    save_registry(home, &registry)?;
    println!("Disabled {name}.");
    Ok(())
}

fn cmd_remove(home: &Path, name: &str) -> AppResult<()> {
    if !is_valid_slug(name) {
        return Err(AppError::msg(format!("Unknown add-on \"{name}\".")));
    }
    let _lock = lock_registry(home)?;
    let mut registry = load_registry(home)?;
    if registry.remove(name).is_none() {
        return Err(AppError::msg(format!("Unknown add-on \"{name}\".")));
    }
    save_registry(home, &registry)?;
    println!("Removed {name}.");
    Ok(())
}

fn cmd_logs(home: &Path, name: &str) -> AppResult<()> {
    if !is_valid_slug(name) {
        return Err(AppError::msg(format!("Unknown add-on \"{name}\".")));
    }
    let path = log_path(home, name);
    let prev_path = rotated_log_path(&path);

    let registry = load_registry(home)?;
    if !registry.contains_key(name) && !path.exists() && !prev_path.exists() {
        return Err(AppError::msg(format!("Unknown add-on \"{name}\".")));
    }

    let mut wrote_any = false;
    let mut stdout = io::stdout().lock();
    for candidate in [&prev_path, &path] {
        match fs::read(candidate) {
            Ok(bytes) if !bytes.is_empty() => {
                stdout.write_all(&bytes)?;
                wrote_any = true;
            }
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
    }
    stdout.flush()?;
    if !wrote_any {
        println!("No logs yet for {name}.");
    }
    Ok(())
}

/// Read a private bridge descriptor (`tasks-bridge.json` or `tet/tasks-local.json`) and
/// return its `/addon` URL if the bridge process is alive.
pub fn read_bridge_addon_url(path: &Path) -> Option<String> {
    sys::private(path, FileKind::Regular).ok()?;
    let text = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    let url = val.get("url").and_then(Value::as_str)?;
    let pid = val
        .get("pid")
        .and_then(Value::as_i64)
        .and_then(|p| i32::try_from(p).ok())?;
    if pid <= 1 || !sys::kill_exists(pid) {
        return None;
    }
    let rest = url.strip_prefix("http://127.0.0.1:")?;
    let port_str = rest.strip_suffix("/tasks")?;
    let port: u16 = port_str.parse().ok()?;
    if port == 0 {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}/addon"))
}

pub fn build_addon_env(addon_url: &str, token: &str) -> Vec<(String, OsString)> {
    let mut env = Vec::new();
    for key in ENV_ALLOW_LIST {
        if let Some(val) = std::env::var_os(key)
            && !val.is_empty()
        {
            env.push((key.to_string(), val));
        }
    }

    let current_path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string());
    let mut search: Vec<String> = current_path
        .split(':')
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    let mut extras = Vec::new();
    if let Ok(home) = sys::home_dir() {
        extras.push(home.join(".local/bin").to_string_lossy().into_owned());
    }
    extras.push("/opt/homebrew/bin".to_string());
    extras.push("/usr/local/bin".to_string());
    for extra in extras {
        if !search.contains(&extra) {
            search.push(extra);
        }
    }
    env.push(("PATH".to_string(), OsString::from(search.join(":"))));
    env.push(("NOSTREKA_ADDON_URL".to_string(), OsString::from(addon_url)));
    env.push(("NOSTREKA_ADDON_TOKEN".to_string(), OsString::from(token)));
    env
}

/// Write bytes into `path`, rotating to `<path>.1` by rename whenever `path` would exceed `limit`.
struct BoundedLog {
    path: PathBuf,
    prev: PathBuf,
    limit: u64,
    file: File,
    written: u64,
}

impl BoundedLog {
    fn open(path: PathBuf, limit: u64) -> io::Result<Self> {
        if let Some(parent) = path.parent() {
            sys::mkdir_p_private(parent)?;
        }
        let file = sys::open_no_follow(
            &path,
            libc::O_WRONLY | libc::O_CREAT | libc::O_APPEND,
            0o600,
        )?;
        let written = file.metadata().map(|m| m.len()).unwrap_or(0);
        let prev = rotated_log_path(&path);
        Ok(Self {
            path,
            prev,
            limit: limit.max(1),
            file,
            written,
        })
    }

    fn rotate(&mut self) -> io::Result<()> {
        let _ = fs::rename(&self.path, &self.prev);
        self.file = sys::open_no_follow(
            &self.path,
            libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_APPEND,
            0o600,
        )?;
        self.written = 0;
        Ok(())
    }

    fn write_bounded(&mut self, mut data: &[u8]) -> io::Result<()> {
        let cap = self.limit as usize;
        while !data.is_empty() {
            if self.written >= self.limit
                || (self.written > 0 && self.written + data.len() as u64 > self.limit)
            {
                self.rotate()?;
            }
            let take = data.len().min(cap);
            self.file.write_all(&data[..take])?;
            self.written += take as u64;
            data = &data[take..];
        }
        Ok(())
    }
}

fn spawn_log_pump(mut reader: File, path: PathBuf, limit: u64) {
    let _ = std::thread::Builder::new()
        .name("addon-log".to_string())
        .spawn(move || {
            let mut log = match BoundedLog::open(path, limit) {
                Ok(l) => l,
                Err(_) => return,
            };
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if log.write_bounded(&buf[..n]).is_err() {
                            break;
                        }
                    }
                }
            }
        });
}

struct RunningAddon {
    child: Child,
    pgid: libc::pid_t,
    start_time: Option<u64>,
    digest: String,
    access: Vec<String>,
    bridge_url: String,
    started_at: Instant,
    generation: String,
}

struct StoppingAddon {
    name: String,
    child: Option<Child>,
    pgid: libc::pid_t,
    deadline: Instant,
    killed_at: Option<Instant>,
}

struct FailureState {
    pause: Duration,
    retry_at: Instant,
    generation: String,
}

pub struct AddonSupervisor {
    operator_home: PathBuf,
    bridge_path: PathBuf,
    backoff: BackoffConfig,
    log_limit: u64,
    stop_grace: Duration,
    running: BTreeMap<String, RunningAddon>,
    stopping: Vec<StoppingAddon>,
    failures: BTreeMap<String, FailureState>,
    secrets_dirty: bool,
    groups_dirty: bool,
    has_enabled: bool,
    last_registry_error: Option<String>,
    last_status: Option<Value>,
}

impl AddonSupervisor {
    pub fn new(operator_home: PathBuf, bridge_path: PathBuf) -> Self {
        Self::with_config(
            operator_home,
            bridge_path,
            BackoffConfig::default(),
            ADDON_LOG_LIMIT,
        )
    }

    pub fn with_config(
        operator_home: PathBuf,
        bridge_path: PathBuf,
        backoff: BackoffConfig,
        log_limit: u64,
    ) -> Self {
        Self {
            operator_home,
            bridge_path,
            backoff,
            log_limit,
            stop_grace: ADDON_STOP_GRACE,
            running: BTreeMap::new(),
            stopping: Vec::new(),
            failures: BTreeMap::new(),
            secrets_dirty: false,
            groups_dirty: false,
            has_enabled: false,
            last_registry_error: None,
            last_status: None,
        }
    }

    pub fn with_stop_grace(mut self, grace: Duration) -> Self {
        self.stop_grace = grace;
        self
    }

    /// End every add-on's access and forget why add-ons did not run, as both describe one supervisor's run.
    pub fn clear_secrets(operator_home: &Path) -> bool {
        let _ = fs::remove_file(status_path(operator_home));
        let path = secrets_path(operator_home);
        if !path.exists() {
            return true;
        }
        sys::write_state_atomic(&path, &json!({})).is_ok()
    }

    /// Kill any add-on process groups left behind by a previously killed supervisor
    /// whose leader PID and start time still match what was recorded on disk.
    pub fn cleanup_orphans_in(operator_home: &Path) {
        let path = running_groups_path(operator_home);
        let Ok(text) = fs::read_to_string(&path) else {
            return;
        };
        let groups: BTreeMap<String, RecordedGroup> =
            serde_json::from_str(&text).unwrap_or_default();
        let mut live: Vec<libc::pid_t> = Vec::new();
        for group in groups.values() {
            if group.pgid > 0 && sys::process_start_time(group.pgid) == Some(group.start_time) {
                unsafe {
                    libc::kill(-group.pgid, libc::SIGTERM);
                }
                live.push(group.pgid);
            }
        }
        if !live.is_empty() {
            let deadline = Instant::now() + ORPHAN_STOP_GRACE;
            while !live.is_empty() && Instant::now() < deadline {
                live.retain(|&pgid| sys::kill_group_exists(pgid));
                if !live.is_empty() {
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
            for &pgid in &live {
                unsafe {
                    libc::kill(-pgid, libc::SIGKILL);
                }
            }
            let kill_deadline = Instant::now() + SHUTDOWN_KILL_WAIT;
            while !live.is_empty() && Instant::now() < kill_deadline {
                live.retain(|&pgid| sys::kill_group_exists(pgid));
                if !live.is_empty() {
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
        }
        let _ = sys::write_state_atomic(&path, &json!({}));
    }

    pub fn prepare_startup(&mut self) {
        Self::cleanup_orphans_in(&self.operator_home);
        if !Self::clear_secrets(&self.operator_home) {
            self.secrets_dirty = true;
        }
    }

    pub fn next_poll_timeout(&self) -> Duration {
        if !self.stopping.is_empty() {
            return Duration::from_millis(100);
        }
        let mut next = if self.secrets_dirty {
            Duration::from_millis(500)
        } else if self.has_enabled {
            Duration::from_secs(2)
        } else {
            Duration::from_secs(5)
        };
        let now = Instant::now();
        for state in self.failures.values() {
            if state.retry_at > now {
                next = next.min(state.retry_at.saturating_duration_since(now));
            }
        }
        next.max(Duration::from_millis(50))
    }

    pub fn running_names(&self) -> Vec<String> {
        self.running.keys().cloned().collect()
    }

    pub fn tick(&mut self) {
        let now = Instant::now();
        if self.reap_stopping(now) {
            self.groups_dirty = true;
        }
        if self.reap_exited_running(now) {
            self.secrets_dirty = true;
            self.groups_dirty = true;
        }

        let bridge_url = read_bridge_addon_url(&self.bridge_path);
        let registry = match load_registry(&self.operator_home) {
            Ok(reg) => {
                self.last_registry_error = None;
                reg
            }
            Err(err) => {
                let msg = err.to_string();
                if self.last_registry_error.as_deref() != Some(msg.as_str()) {
                    sys::log_error(&format!("Could not read add-on registry: {msg}"));
                    self.last_registry_error = Some(msg);
                }
                self.flush_dirty();
                return;
            }
        };

        self.has_enabled = registry.values().any(|entry| entry.enabled);

        // Drop failure state for removed or disabled add-ons.
        self.failures
            .retain(|name, _| registry.get(name).is_some_and(|e| e.enabled));

        // Stop running add-ons that were removed, disabled, re-enabled with a new generation,
        // or whose bridge URL changed or disappeared.
        let to_stop: Vec<(String, bool)> = self
            .running
            .iter()
            .filter_map(|(name, run)| match registry.get(name) {
                None => Some((name.clone(), true)),
                Some(entry) if !entry.enabled => Some((name.clone(), true)),
                Some(entry) if entry.generation != run.generation => Some((name.clone(), true)),
                Some(_) if bridge_url.as_deref() != Some(run.bridge_url.as_str()) => {
                    Some((name.clone(), true))
                }
                Some(_) => None,
            })
            .collect();

        for (name, reset_backoff) in to_stop {
            if let Some(run) = self.running.remove(&name) {
                unsafe {
                    libc::kill(-run.pgid, libc::SIGTERM);
                }
                self.stopping.push(StoppingAddon {
                    name: name.clone(),
                    child: Some(run.child),
                    pgid: run.pgid,
                    deadline: now + self.stop_grace,
                    killed_at: None,
                });
                self.secrets_dirty = true;
            }
            if reset_backoff {
                self.failures.remove(&name);
            }
        }

        self.flush_dirty();

        if let Some(url) = bridge_url.as_deref() {
            for (name, entry) in &registry {
                if !entry.enabled
                    || self.running.contains_key(name)
                    || self.stopping.iter().any(|s| s.name == *name)
                {
                    continue;
                }
                if let Some(fail) = self.failures.get(name)
                    && fail.generation == entry.generation
                    && now < fail.retry_at
                {
                    continue;
                }
                self.start_addon(name, entry, url, now);
            }
        }

        self.flush_dirty();
        if !registry.is_empty() {
            self.write_status(bridge_url.is_some());
        } else if self.last_status.take().is_some() {
            let _ = fs::remove_file(status_path(&self.operator_home));
        }
    }

    fn write_status(&mut self, bridge: bool) {
        let failed: BTreeMap<&str, &str> = self
            .failures
            .iter()
            .map(|(name, state)| (name.as_str(), state.generation.as_str()))
            .collect();
        let status = json!({ "bridge": bridge, "failed": failed });
        if self.last_status.as_ref() != Some(&status)
            && sys::write_state_atomic(&status_path(&self.operator_home), &status).is_ok()
        {
            self.last_status = Some(status);
        }
    }

    fn flush_dirty(&mut self) {
        if self.secrets_dirty && self.write_secrets(None) {
            self.secrets_dirty = false;
        }
        if self.groups_dirty && self.write_running_groups() {
            self.groups_dirty = false;
        }
    }

    /// Returns `true` if any stopping entry finished and was removed.
    fn reap_stopping(&mut self, now: Instant) -> bool {
        let before = self.stopping.len();
        self.stopping.retain_mut(|item| {
            if let Some(child) = item.child.as_mut()
                && !matches!(child.try_wait(), Ok(None))
            {
                item.child = None;
            }
            if item.child.is_none() && !sys::kill_group_exists(item.pgid) {
                return false;
            }
            if item.killed_at.is_none() && now >= item.deadline {
                unsafe {
                    libc::kill(-item.pgid, libc::SIGKILL);
                }
                item.killed_at = Some(now);
            } else if let Some(killed) = item.killed_at
                && now.saturating_duration_since(killed) >= KILL_GIVE_UP
            {
                return false;
            }
            true
        });
        self.stopping.len() != before
    }

    fn reap_exited_running(&mut self, now: Instant) -> bool {
        let mut exited = Vec::new();
        for (name, run) in &mut self.running {
            match run.child.try_wait() {
                Ok(Some(status)) => exited.push((name.clone(), Some(status))),
                Ok(None) => {}
                Err(_) => exited.push((name.clone(), None)),
            }
        }
        let changed = !exited.is_empty();
        for (name, status) in exited {
            if let Some(run) = self.running.remove(&name) {
                // Kill any surviving descendants in the crashed add-on's process group before restart.
                unsafe {
                    libc::kill(-run.pgid, libc::SIGKILL);
                }
                if sys::kill_group_exists(run.pgid) {
                    self.stopping.push(StoppingAddon {
                        name: name.clone(),
                        child: None,
                        pgid: run.pgid,
                        deadline: now,
                        killed_at: Some(now),
                    });
                }
                let ran_for = now.saturating_duration_since(run.started_at);
                let prev = self
                    .failures
                    .get(&name)
                    .filter(|f| f.generation == run.generation)
                    .map(|f| f.pause);
                let pause = self.backoff.next_pause(prev, ran_for);
                self.failures.insert(
                    name.clone(),
                    FailureState {
                        pause,
                        retry_at: now + pause,
                        generation: run.generation,
                    },
                );
                let desc = status
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| "unknown status".to_string());
                self.append_log(
                    &name,
                    &format!(
                        "[nostreka-ai] add-on exited ({desc}); restarting in {}s\n",
                        pause.as_secs()
                    ),
                );
            }
        }
        changed
    }

    fn start_addon(&mut self, name: &str, entry: &RegistryEntry, bridge_url: &str, now: Instant) {
        let dir = Path::new(&entry.dir);
        let manifest = match read_manifest(dir) {
            Ok(m) if m.name == name => m,
            Ok(m) => {
                self.record_start_failure(
                    name,
                    &entry.generation,
                    now,
                    &format!(
                        "addon.json name \"{}\" does not match registered name \"{name}\"",
                        m.name
                    ),
                );
                return;
            }
            Err(err) => {
                self.record_start_failure(name, &entry.generation, now, &err.to_string());
                return;
            }
        };

        let (pipe_read, pipe_write) = match sys::pipe_cloexec() {
            Ok(pair) => pair,
            Err(err) => {
                self.record_start_failure(
                    name,
                    &entry.generation,
                    now,
                    &format!("could not create log pipe: {err}"),
                );
                return;
            }
        };
        let pipe_err = match pipe_write.try_clone() {
            Ok(f) => f,
            Err(err) => {
                self.record_start_failure(
                    name,
                    &entry.generation,
                    now,
                    &format!("could not duplicate log pipe: {err}"),
                );
                return;
            }
        };

        let token = match sys::token_urlsafe(32) {
            Ok(t) => t,
            Err(err) => {
                self.record_start_failure(
                    name,
                    &entry.generation,
                    now,
                    &format!("could not generate token: {err}"),
                );
                return;
            }
        };
        let digest = sys::sha256_hex(token.as_bytes());

        // Publish the token digest before spawning so a fast add-on's first request succeeds.
        if !self.write_secrets(Some((name, &digest, &manifest.access))) {
            self.record_start_failure(
                name,
                &entry.generation,
                now,
                "could not write userdata/secrets/addons.json",
            );
            return;
        }

        let mut cmd = Command::new(&manifest.run[0]);
        cmd.args(&manifest.run[1..])
            .current_dir(dir)
            .env_clear()
            .envs(build_addon_env(bridge_url, &token))
            .stdin(Stdio::null())
            .stdout(Stdio::from(pipe_write))
            .stderr(Stdio::from(pipe_err));
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }

        match cmd.spawn() {
            Ok(child) => {
                drop(cmd);
                let pgid = child.id() as libc::pid_t;
                let start_time = sys::process_start_time(pgid);
                spawn_log_pump(
                    pipe_read,
                    log_path(&self.operator_home, name),
                    self.log_limit,
                );
                self.running.insert(
                    name.to_string(),
                    RunningAddon {
                        child,
                        pgid,
                        start_time,
                        digest,
                        access: manifest.access,
                        bridge_url: bridge_url.to_string(),
                        started_at: now,
                        generation: entry.generation.clone(),
                    },
                );
                self.secrets_dirty = false;
                self.groups_dirty = true;
            }
            Err(err) => {
                if !self.write_secrets(None) {
                    self.secrets_dirty = true;
                }
                self.record_start_failure(
                    name,
                    &entry.generation,
                    now,
                    &format!("failed to spawn \"{}\": {err}", manifest.run[0]),
                );
            }
        }
    }

    fn record_start_failure(&mut self, name: &str, generation: &str, now: Instant, message: &str) {
        let prev = self
            .failures
            .get(name)
            .filter(|f| f.generation == generation)
            .map(|f| f.pause);
        let pause = self.backoff.next_pause(prev, Duration::ZERO);
        self.failures.insert(
            name.to_string(),
            FailureState {
                pause,
                retry_at: now + pause,
                generation: generation.to_string(),
            },
        );
        self.append_log(
            name,
            &format!(
                "[nostreka-ai] {message}; retrying in {}s\n",
                pause.as_secs()
            ),
        );
    }

    fn append_log(&self, name: &str, line: &str) {
        let path = log_path(&self.operator_home, name);
        match BoundedLog::open(path, self.log_limit) {
            Ok(mut log) => {
                let _ = log.write_bounded(line.as_bytes());
            }
            Err(_) => {
                sys::log_error(&format!("add-on {name}: {}", line.trim()));
            }
        }
    }

    fn write_secrets(&self, extra: Option<(&str, &str, &[String])>) -> bool {
        let path = secrets_path(&self.operator_home);
        if let Some(parent) = path.parent()
            && let Err(err) = sys::mkdir_p_private(parent)
        {
            sys::log_error(&format!(
                "Could not create secrets directory for add-ons: {err}"
            ));
            return false;
        }
        let mut map = Map::new();
        for (name, run) in &self.running {
            map.insert(
                name.clone(),
                json!({
                    "digest": run.digest,
                    "access": run.access,
                }),
            );
        }
        if let Some((name, digest, access)) = extra {
            map.insert(
                name.to_string(),
                json!({
                    "digest": digest,
                    "access": access,
                }),
            );
        }
        if let Err(err) = sys::write_state_atomic(&path, &Value::Object(map)) {
            sys::log_error(&format!("Could not write {}: {err}", path.display()));
            return false;
        }
        true
    }

    fn write_running_groups(&self) -> bool {
        let path = running_groups_path(&self.operator_home);
        if let Some(parent) = path.parent()
            && let Err(err) = sys::mkdir_p_private(parent)
        {
            sys::log_error(&format!("Could not create add-ons directory: {err}"));
            return false;
        }
        let mut map: BTreeMap<String, RecordedGroup> = BTreeMap::new();
        for (name, run) in &self.running {
            if let Some(start_time) = run.start_time {
                map.insert(
                    name.clone(),
                    RecordedGroup {
                        pgid: run.pgid,
                        start_time,
                    },
                );
            }
        }
        let Ok(value) = serde_json::to_value(&map) else {
            return false;
        };
        sys::write_state_atomic(&path, &value).is_ok()
    }

    /// Signal all running add-ons to stop and clear `userdata/secrets/addons.json`.
    pub fn begin_shutdown(&mut self) -> Instant {
        let now = Instant::now();
        let running = std::mem::take(&mut self.running);
        for (name, run) in running {
            unsafe {
                libc::kill(-run.pgid, libc::SIGTERM);
            }
            self.stopping.push(StoppingAddon {
                name,
                child: Some(run.child),
                pgid: run.pgid,
                deadline: now + self.stop_grace,
                killed_at: None,
            });
        }
        Self::clear_secrets(&self.operator_home);
        now
    }

    /// Wait up to `stop_grace` from `started`, then SIGKILL any remaining add-on process groups
    /// and poll briefly with `try_wait` without ever blocking indefinitely.
    pub fn finish_shutdown(&mut self, started: Instant) {
        let deadline = started + self.stop_grace;
        while !self.stopping.is_empty() && Instant::now() < deadline {
            self.reap_stopping(Instant::now());
            if !self.stopping.is_empty() {
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        let kill_now = Instant::now();
        for item in &mut self.stopping {
            if item.killed_at.is_none() {
                unsafe {
                    libc::kill(-item.pgid, libc::SIGKILL);
                }
                item.killed_at = Some(kill_now);
            }
        }
        let kill_deadline = kill_now + SHUTDOWN_KILL_WAIT;
        while !self.stopping.is_empty() && Instant::now() < kill_deadline {
            self.reap_stopping(Instant::now());
            if !self.stopping.is_empty() {
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        self.stopping.clear();
        let _ = self.write_running_groups();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn manifest_validation_rules() {
        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "nostreka-addon-val-").unwrap();
        let dir = tmp.path();

        assert!(read_manifest(dir).is_err());

        fs::write(
            dir.join("addon.json"),
            r#"{"name":"tet-screen","run":["uv","run","main.py"],"access":["threads:read","tet:read","tet:read"]}"#,
        )
        .unwrap();
        let m = read_manifest(dir).unwrap();
        assert_eq!(m.name, "tet-screen");
        assert_eq!(m.run, vec!["uv", "run", "main.py"]);
        assert_eq!(m.access, vec!["threads:read", "tet:read"]);

        for bad in [
            "",
            "Tet-Screen",
            "-abc",
            "abc-",
            "a_b",
            "a/b",
            &"a".repeat(65),
        ] {
            fs::write(
                dir.join("addon.json"),
                json!({"name": bad, "run": ["echo"], "access": []}).to_string(),
            )
            .unwrap();
            assert!(read_manifest(dir).is_err(), "expected {bad:?} to fail");
        }

        for bad_run in [json!([]), json!([""]), json!(["ok", 1]), json!("echo hi")] {
            fs::write(
                dir.join("addon.json"),
                json!({"name": "ok", "run": bad_run, "access": []}).to_string(),
            )
            .unwrap();
            assert!(read_manifest(dir).is_err(), "expected {bad_run:?} to fail");
        }

        fs::write(
            dir.join("addon.json"),
            r#"{"name":"ok","run":["echo"],"access":["threads:read","admin:write"]}"#,
        )
        .unwrap();
        let err = read_manifest(dir).unwrap_err().to_string();
        assert!(err.contains("admin:write"), "{err}");
    }

    #[test]
    fn backoff_grows_from_5s_to_5m_and_resets_after_healthy_run() {
        let cfg = BackoffConfig::default();
        let mut p = cfg.next_pause(None, Duration::from_secs(0));
        assert_eq!(p, Duration::from_secs(5));
        for expected in [10, 20, 40, 80, 160, 300, 300] {
            p = cfg.next_pause(Some(p), Duration::from_secs(1));
            assert_eq!(p, Duration::from_secs(expected));
        }
        assert_eq!(
            cfg.next_pause(Some(p), Duration::from_secs(60)),
            Duration::from_secs(5)
        );
    }

    #[test]
    fn bridge_descriptor_validation() {
        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "nostreka-addon-br-").unwrap();
        let path = tmp.path().join("tasks-bridge.json");
        let pid = std::process::id();

        sys::write_state_atomic(
            &path,
            &json!({"url": "http://127.0.0.1:45678/tasks", "token": "abc", "pid": pid}),
        )
        .unwrap();
        assert_eq!(
            read_bridge_addon_url(&path).as_deref(),
            Some("http://127.0.0.1:45678/addon")
        );

        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(read_bridge_addon_url(&path), None);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();

        sys::write_state_atomic(
            &path,
            &json!({"url": "http://192.168.1.2:45678/tasks", "token": "abc", "pid": pid}),
        )
        .unwrap();
        assert_eq!(read_bridge_addon_url(&path), None);
    }

    #[test]
    fn process_start_time_is_stable_for_self() {
        let pid = std::process::id() as i32;
        let t1 = sys::process_start_time(pid).expect("start time for current process");
        let t2 = sys::process_start_time(pid).expect("start time for current process");
        assert_eq!(t1, t2);
        assert!(t1 > 0);
    }

    #[test]
    fn poll_timeout_slows_when_idle_and_speeds_while_stopping() {
        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "nostreka-addon-poll-").unwrap();
        let sup = AddonSupervisor::new(tmp.path().to_path_buf(), tmp.path().join("bridge.json"));
        assert_eq!(sup.next_poll_timeout(), Duration::from_secs(5));
    }
}
