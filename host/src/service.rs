// SPDX-License-Identifier: MPL-2.0
//! Set up and supervise a single user service. Never stop or replace a running owner.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value};

use crate::error::{AppError, AppResult};
use crate::install;
use crate::session::{self, LocalHost, LocalTet, ManagedConfig};
use crate::sys::{self, FileKind};

#[cfg(target_os = "macos")]
const LABEL: &str = "org.nostreka.ai";
#[cfg(not(target_os = "macos"))]
const UNIT: &str = "nostreka-ai.service";

fn role_flags(role: &str) -> AppResult<&'static [&'static str]> {
    match role {
        "agent" => Ok(&["--host-only"]),
        "tet" => Ok(&["--tet-only"]),
        "both" => Ok(&[]),
        _ => Err(AppError::msg("Invalid role. Expected agent, tet or both.")),
    }
}

fn require(condition: bool, message: &str) -> AppResult<()> {
    if !condition {
        return Err(AppError::msg(message));
    }
    Ok(())
}

fn read_json_map(path: &Path) -> AppResult<Map<String, Value>> {
    if !path.exists() {
        return Ok(Map::new());
    }
    let text = fs::read_to_string(path)?;
    match serde_json::from_str(&text)? {
        Value::Object(map) => Ok(map),
        _ => Err(AppError::internal("Expected JSON object")),
    }
}

fn read_managed_config(path: &Path) -> AppResult<Option<ManagedConfig>> {
    if !path.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(path)?;
    Ok(Some(serde_json::from_str(&text)?))
}

fn prompt_line(prompt: &str) -> AppResult<String> {
    print!("{prompt}");
    io::stdout().flush()?;
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    Ok(line.trim().to_string())
}

fn choose<'a>(options: &[&'a str], prompt: &str) -> AppResult<String> {
    for (i, value) in options.iter().enumerate() {
        println!("{}. {value}", i + 1);
    }
    let answer = if sys::is_tty(0) {
        prompt_line(&format!("{prompt}: "))?
    } else {
        String::new()
    };
    if !answer.is_empty() && answer.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(idx) = answer.parse::<usize>()
            && (1..=options.len()).contains(&idx)
        {
            return Ok(options[idx - 1].to_string());
        }
    }
    require(options.contains(&answer.as_str()), prompt)?;
    Ok(answer)
}

fn sqlite_uri(path: &Path, immutable: bool) -> String {
    let mut encoded = String::from("file:");
    for &b in sys::path_bytes(path) {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(b as char);
            }
            _ => {
                encoded.push_str(&format!("%{b:02X}"));
            }
        }
    }
    encoded.push_str("?mode=ro");
    if immutable {
        encoded.push_str("&immutable=1");
    }
    encoded
}

fn open_sqlite_ro(path: &Path, immutable: bool) -> Result<Connection, rusqlite::Error> {
    let uri = sqlite_uri(path, immutable);
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI;
    let conn = Connection::open_with_flags(&uri, flags)?;
    conn.busy_timeout(Duration::ZERO)?;
    Ok(conn)
}

fn check_lock(lock: &Path, message: &str) -> AppResult<()> {
    if !lock.exists() {
        return Ok(());
    }
    let res = (|| -> Result<(), rusqlite::Error> {
        let db = open_sqlite_ro(lock, false)?;
        let mut stmt = db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1")?;
        let mut rows = stmt.query([])?;
        let _ = rows.next()?;
        Ok(())
    })();
    if res.is_err() {
        return Err(AppError::msg(message));
    }
    Ok(())
}

fn has_sqlite_journal(data: &Path) -> io::Result<bool> {
    for entry in fs::read_dir(data)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == "state.sqlite-wal" || name == "state.sqlite-journal" {
            return Ok(true);
        }
    }
    Ok(false)
}

fn identity(home: &Path, initializing: Option<&str>) -> AppResult<Option<String>> {
    let data = home.join("userdata");
    if home.exists() {
        let info = fs::metadata(home)?;
        require(
            info.uid() == sys::getuid() && (info.mode() & 0o022) == 0,
            "Unsafe host directory.",
        )?;
    }
    if data.exists() {
        sys::private(&data, FileKind::Dir)?;
    }
    let data_empty = !data.exists() || fs::read_dir(&data)?.next().is_none();
    if data_empty {
        require(!home.join("service.json").exists(), "Missing host data.")?;
        return Ok(None);
    }
    check_lock(
        &data.join("server-owner.sqlite"),
        "Another server owns this installation or its lock is unavailable. Let work finish and close the previous host before setup.",
    )?;
    let marker = data.join("environment-id");
    let state = data.join("state.sqlite");
    let value = if marker.is_file() {
        let s = fs::read_to_string(&marker)?.trim().to_string();
        if s.is_empty() { None } else { Some(s) }
    } else {
        None
    };
    require(
        value.is_some() && (state.is_file() || value.as_deref() == initializing),
        "Incomplete installation. Check the original data directory.",
    )?;
    if !state.exists() {
        return Ok(value);
    }
    // Apple SQLite cannot open a checkpointed WAL database read-only when
    // its sidecars are gone. Immutable readers ignore pending transactions,
    // so only use one for an idle database without a journal.
    let cold = !has_sqlite_journal(&data)?;
    let db = open_sqlite_ro(&state, cold)
        .map_err(|e| AppError::internal(format!("sqlite open failed: {e}")))?;
    let format_id: i64 = db
        .query_row("PRAGMA application_id", [], |row| row.get(0))
        .map_err(|e| AppError::internal(format!("sqlite pragma failed: {e}")))?;
    require(
        !cold || !has_sqlite_journal(&data)?,
        "Host data changed during setup. Retry when idle.",
    )?;
    if value.as_deref() == initializing && format_id == 0 {
        let has_schema: bool = db
            .query_row("SELECT 1 FROM sqlite_schema LIMIT 1", [], |_| Ok(true))
            .unwrap_or(false);
        if !has_schema {
            return Ok(value);
        }
    }
    require(
        format_id == 0x535A_5431,
        "This installation requires a separate data conversion.",
    )?;
    Ok(value)
}

fn bind_loopback_port(port: u16) -> io::Result<u16> {
    let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let _guard = unsafe { OwnedFd::from_raw_fd(fd) };
    let yes: libc::c_int = 1;
    unsafe {
        libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_REUSEADDR,
            (&yes as *const libc::c_int).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        );
    }
    let mut addr: libc::sockaddr_in = unsafe { std::mem::zeroed() };
    addr.sin_family = libc::AF_INET as libc::sa_family_t;
    addr.sin_port = port.to_be();
    addr.sin_addr = libc::in_addr {
        s_addr: u32::from_be_bytes([127, 0, 0, 1]).to_be(),
    };
    let len = std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t;
    if unsafe { libc::bind(fd, (&addr as *const libc::sockaddr_in).cast(), len) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut bound: libc::sockaddr_in = unsafe { std::mem::zeroed() };
    let mut bound_len = len;
    if unsafe {
        libc::getsockname(
            fd,
            (&mut bound as *mut libc::sockaddr_in).cast(),
            &mut bound_len,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(u16::from_be(bound.sin_port))
}

fn available_port(home: &Path, mut port: Option<u16>, fresh: bool) -> AppResult<u16> {
    let runtime = read_json_map(&home.join("userdata/server-runtime.json"))?;
    // A recorded PID may belong to another process after a crash. Check the
    // engine's ownership lock and actual endpoint, never signal that PID.
    if !runtime.is_empty() {
        let rt_port = runtime
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|p| u16::try_from(p).ok())
            .ok_or_else(|| AppError::msg("Preserve the original loopback endpoint."))?;
        let target_port = port.unwrap_or(rt_port);
        port = Some(target_port);
        let rt_host = runtime
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or("127.0.0.1");
        let expected_origin = format!("http://127.0.0.1:{target_port}");
        require(
            rt_host == "127.0.0.1"
                && rt_port == target_port
                && runtime.get("origin").and_then(Value::as_str) == Some(expected_origin.as_str()),
            "Preserve the original loopback endpoint.",
        )?;
    }
    if port.is_none() && !fresh && sys::is_tty(0) {
        let raw = prompt_line("Original loopback port: ")?;
        let parsed: u16 = raw
            .parse()
            .map_err(|_| AppError::msg("Supply the original loopback port with --port."))?;
        port = Some(parsed);
    }
    require(
        (fresh && port.is_none()) || port.is_some_and(|p| p > 0),
        "Supply the original loopback port with --port.",
    )?;
    bind_loopback_port(port.unwrap_or(0))
        .map_err(|_| AppError::msg("The original endpoint is unavailable. No service was changed."))
}

fn check_home(config: &ManagedConfig) -> AppResult<()> {
    let home = Path::new(&config.home);
    let _ = available_port(home, Some(config.port), false)?;
    let expected = &config.environment_id;
    let initial = if config.initializing {
        Some(expected.as_str())
    } else {
        None
    };
    let actual = identity(home, initial)?;
    require(
        !expected.is_empty()
            && (actual.as_deref() == Some(expected.as_str())
                || (initial.is_some() && actual.is_none())),
        "Original host identity unavailable.",
    )
}

fn unit_folder() -> AppResult<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        Ok(sys::home_dir()?.join("Library/LaunchAgents"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let config_home = match std::env::var_os("XDG_CONFIG_HOME") {
            Some(v) if !v.is_empty() => PathBuf::from(v),
            _ => sys::home_dir()?.join(".config"),
        };
        Ok(config_home.join("systemd/user"))
    }
}

fn check_previous() -> AppResult<()> {
    #[cfg(target_os = "macos")]
    {
        let folder = unit_folder()?;
        for name in ["dev.seszat.service.plist", "org.nostreka.connect.plist"] {
            let stem = name.trim_end_matches(".plist");
            let agent = format!("gui/{}/{stem}", sys::getuid());
            let loaded = Command::new("launchctl")
                .args(["print", &agent])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if !folder.join(name).exists() && !loaded {
                continue;
            }
            return Err(AppError::msg(format!(
                "Previous startup entry {name} exists. Retire its autostart before setup. No service was changed."
            )));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let folder = unit_folder()?;
        if let Some(config_dir) = folder.parent().and_then(Path::parent) {
            let autostart = config_dir.join("autostart");
            if let Ok(entries) = fs::read_dir(&autostart) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) == Some("desktop")
                        && path
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .is_some_and(|s| s.eq_ignore_ascii_case("seszat"))
                    {
                        return Err(AppError::msg(
                            "Check the existing Desktop login entry before switching.",
                        ));
                    }
                }
            }
        }
        for name in ["seszat.service", "nostreka-connect.service"] {
            let output = Command::new("systemctl")
                .args([
                    "--user",
                    "show",
                    name,
                    "--property=LoadState,UnitFileState,ActiveState",
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .output()?;
            let text = String::from_utf8_lossy(&output.stdout);
            let mut state = BTreeMap::new();
            for line in text.lines() {
                if let Some((k, v)) = line.split_once('=') {
                    state.insert(k.to_string(), v.to_string());
                }
            }
            require(!state.is_empty(), "A running systemd user manager is required.")?;
            if state.get("ActiveState").map(String::as_str) == Some("inactive")
                && (state.get("LoadState").map(String::as_str) == Some("not-found")
                    || state.get("UnitFileState").map(String::as_str) == Some("disabled"))
            {
                continue;
            }
            return Err(AppError::msg(format!(
                "Previous startup entry {name} exists. Retire its autostart before setup. No service was changed."
            )));
        }
        Ok(())
    }
}

pub fn https_origin(value: &str) -> AppResult<String> {
    let rest = value
        .strip_prefix("https://")
        .ok_or_else(|| AppError::msg("Use a trusted HTTPS origin."))?;
    if rest.contains('?') || rest.contains('#') {
        return Err(AppError::msg("Use a trusted HTTPS origin."));
    }
    let (netloc, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if netloc.is_empty()
        || netloc.contains('@')
        || (path != "" && path != "/")
        || netloc.starts_with(':')
    {
        return Err(AppError::msg("Use a trusted HTTPS origin."));
    }
    // Check non-empty hostname (IPv6 bracket or host[:port])
    let host_ok = if let Some(after_open) = netloc.strip_prefix('[') {
        if let Some((ip, tail)) = after_open.split_once(']') {
            !ip.is_empty()
                && (tail.is_empty()
                    || tail
                        .strip_prefix(':')
                        .is_some_and(|p| p.parse::<u16>().is_ok()))
        } else {
            false
        }
    } else {
        let (host, port_opt) = match netloc.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (netloc, None),
        };
        !host.is_empty()
            && !host.chars().any(char::is_whitespace)
            && port_opt.is_none_or(|p| p.parse::<u16>().is_ok())
    };
    require(host_ok, "Use a trusted HTTPS origin.")?;
    Ok(value.trim_end_matches('/').to_string())
}

struct SetupArgs {
    command: String,
    role: Option<String>,
    home: Option<PathBuf>,
    port: Option<u16>,
    origin: Option<String>,
}

fn select_home(args: &SetupArgs, base: &Path) -> AppResult<ManagedConfig> {
    let operator = match std::env::var_os("NOSTREKA_HOME") {
        Some(v) if !v.is_empty() => session::resolve_path(Path::new(&v))?,
        _ => session::resolve_path(&base.join("host"))?,
    };
    let saved = read_json_map(&operator.join("userdata/secrets/seszat.json"))?;
    let mut choices = vec![operator.clone()];
    if let Some(parent) = base.parent() {
        choices.push(parent.join("seszat"));
    }
    let home_root = sys::home_dir()?;
    choices.push(home_root.join(".local/share/seszat"));
    choices.push(home_root.join(".t3"));
    if let Some(v) = std::env::var_os("SESZAT_HOME")
        && !v.is_empty()
    {
        choices.push(PathBuf::from(v));
    }
    if let Some(saved_home) = saved.get("home").and_then(Value::as_str) {
        choices.push(PathBuf::from(saved_home));
    }

    let mut homes: Vec<PathBuf> = Vec::new();
    for c in choices {
        if c.join("userdata/state.sqlite").exists() || c.join("userdata/environment-id").exists() {
            let resolved = session::resolve_path(&c)?;
            if !homes.contains(&resolved) {
                homes.push(resolved);
            }
        }
    }

    let home = if let Some(arg_home) = &args.home {
        let resolved = session::resolve_path(arg_home)?;
        require(
            homes.is_empty() || homes.contains(&resolved) || identity(&resolved, None)?.is_some(),
            "Select an existing installation with --home.",
        )?;
        resolved
    } else if homes.len() > 1 {
        let strs: Vec<String> = homes.iter().map(|p| p.display().to_string()).collect();
        let refs: Vec<&str> = strs.iter().map(String::as_str).collect();
        PathBuf::from(choose(&refs, "Choose the original installation (--home DIR)")?)
    } else if let Some(first) = homes.first() {
        first.clone()
    } else {
        operator.clone()
    };

    let environment = identity(&home, None)?;
    if !saved.is_empty() {
        let saved_env = saved.get("environmentId").and_then(Value::as_str);
        let saved_home = saved
            .get("home")
            .and_then(Value::as_str)
            .map(Path::new)
            .and_then(|p| session::resolve_path(p).ok());
        require(
            environment.is_some()
                && saved_env == environment.as_deref()
                && saved_home.as_deref() == Some(home.as_path()),
            "Existing Connect access belongs to another installation.",
        )?;
    }

    let previous = read_json_map(&home.join("service.json"))?;
    let data = home.join("userdata");
    let external = !saved.is_empty() || (environment.is_some() && previous.is_empty());
    let binding = if external {
        operator.join("userdata/secrets/seszat.json.lock")
    } else {
        data.join("secrets/connect.json.lock")
    };
    check_lock(
        &binding,
        "The previous Connect listener is still running. No service was changed.",
    )?;
    check_lock(
        &data.join("secrets/tet/tet.sqlite.lock"),
        "The previous Tet home is still running.",
    )?;

    let mut prior: Option<&str> = if external { Some("agent") } else { None };
    if !previous.is_empty() {
        prior = if previous.get("tetOnly").and_then(Value::as_bool).unwrap_or(false) {
            Some("tet")
        } else if previous.get("hostOnly").and_then(Value::as_bool).unwrap_or(false) {
            Some("agent")
        } else {
            Some("both")
        };
    }

    let role = if let Some(r) = &args.role {
        r.clone()
    } else if let Some(p) = prior {
        p.to_string()
    } else {
        choose(
            &["agent", "tet", "both"],
            "Run agents, Tet or both (--role agent|tet|both)",
        )?
    };
    if let Some(p) = prior {
        require(
            role == p,
            &format!("Keep the existing {p} role to preserve access."),
        )?;
    }
    require(
        !external || role == "agent",
        "Keep the original agent role for an existing operator.",
    )?;

    let pairing = read_json_map(&data.join("secrets/connect.json"))?;
    if !pairing.is_empty() {
        let pairing_env = pairing.get("environmentId").and_then(Value::as_str);
        let pairing_host_only = pairing
            .get("hostOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let expected_role = if pairing_host_only { "agent" } else { "both" };
        require(
            !external && pairing_env == environment.as_deref() && role == expected_role,
            "Existing Connect roles differ.",
        )?;
    }
    if data.join("oidc.json").exists() {
        require(
            role == "agent" && external,
            "A shared installation requires individual grants.",
        )?;
    }

    let expected_port: Option<u16> = if external {
        match std::env::var("SESZAT_PORT") {
            Ok(v) if !v.is_empty() => Some(
                v.parse()
                    .map_err(|_| AppError::msg("Preserve the original loopback endpoint."))?,
            ),
            _ => None,
        }
    } else {
        None
    };
    let prev_port = previous
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p > 0);
    let port = available_port(
        &home,
        prev_port.or(args.port).or(expected_port),
        environment.is_none(),
    )?;
    let seszat_host = std::env::var("SESZAT_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    require(
        (!external || seszat_host == "127.0.0.1")
            && args.port.is_none_or(|p| p == port)
            && expected_port.is_none_or(|p| p == port),
        "Preserve the original loopback endpoint.",
    )?;

    let project = match std::env::var_os("NOSTREKA_PROJECT") {
        Some(v) if !v.is_empty() => session::resolve_path(Path::new(&v))?,
        _ => {
            let default_project = base.join("Conversations");
            if !default_project.exists() {
                fs::create_dir(&default_project)?;
            }
            session::resolve_path(&default_project)?
        }
    };
    require(project.is_dir(), "Choose an existing startup directory.")?;

    let mut env = BTreeMap::new();
    for key in [
        "PATH",
        "CODEX_HOME",
        "CLAUDE_CONFIG_DIR",
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "XDG_STATE_HOME",
    ] {
        if let Ok(val) = std::env::var(key)
            && !val.is_empty()
        {
            if key != "PATH" && !Path::new(&val).is_absolute() {
                return Err(AppError::msg("Use absolute provider and data paths."));
            }
            env.insert(key.to_string(), val);
        }
    }
    if external
        && let Ok(pub_origin) = std::env::var("SESZAT_PUBLIC_ORIGIN")
        && !pub_origin.is_empty()
    {
        env.insert("SESZAT_PUBLIC_ORIGIN".to_string(), https_origin(&pub_origin)?);
    }

    let initializing = environment.is_none();
    let environment_id = match environment {
        Some(id) => id,
        None => sys::uuid_v4()?,
    };
    let effective_operator = if external { operator } else { home.clone() };
    Ok(ManagedConfig {
        home: home.to_string_lossy().into_owned(),
        project: project.to_string_lossy().into_owned(),
        role,
        port,
        environment_id,
        initializing,
        operator: effective_operator.to_string_lossy().into_owned(),
        external,
        env,
    })
}

#[cfg(target_os = "macos")]
fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn unit(base: &Path) -> AppResult<(PathBuf, Vec<u8>)> {
    // Use the stable symlink only at startup. The supervisor resolves one release
    // for the entire lifetime of its engine, assistant and listener.
    let exe = base.join("ai/nostreka-ai").to_string_lossy().into_owned();
    #[cfg(target_os = "macos")]
    {
        let home = sys::home_dir()?.to_string_lossy().into_owned();
        let plist = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
\t<key>ExitTimeOut</key>\n\
\t<integer>90</integer>\n\
\t<key>KeepAlive</key>\n\
\t<true/>\n\
\t<key>Label</key>\n\
\t<string>{LABEL}</string>\n\
\t<key>ProgramArguments</key>\n\
\t<array>\n\
\t\t<string>{}</string>\n\
\t\t<string>service-run</string>\n\
\t</array>\n\
\t<key>RunAtLoad</key>\n\
\t<true/>\n\
\t<key>ThrottleInterval</key>\n\
\t<integer>10</integer>\n\
\t<key>WorkingDirectory</key>\n\
\t<string>{}</string>\n\
</dict>\n\
</plist>\n",
            xml_escape(&exe),
            xml_escape(&home),
        );
        Ok((unit_folder()?.join(format!("{LABEL}.plist")), plist.into_bytes()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let base_str = base.to_string_lossy();
        require(
            !base_str.chars().any(|c| matches!(c, '\n' | '\r' | '\0')),
            "Invalid installation path",
        )?;
        let quote = |arg: &str| -> AppResult<String> {
            let quoted = serde_json::to_string(arg)?;
            Ok(quoted.replace('%', "%%").replace('$', "$$"))
        };
        let command = format!("{} {}", quote(&exe)?, quote("service-run")?);
        let content = format!(
            "[Unit]\n\
Description=Nostreka AI\n\
[Service]\n\
WorkingDirectory=%h\n\
ExecStart={command}\n\
KillMode=mixed\n\
Restart=always\n\
RestartSec=10\n\
[Install]\n\
WantedBy=default.target\n"
        );
        Ok((unit_folder()?.join(UNIT), content.into_bytes()))
    }
}

fn enable(base: &Path) -> AppResult<()> {
    let (path, content) = unit(base)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    if path.exists() {
        require(
            fs::read(&path)? == content,
            "Existing startup entry differs. No service was changed.",
        )?;
    } else {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        file.write_all(&content)?;
    }
    #[cfg(target_os = "macos")]
    {
        let domain = format!("gui/{}", sys::getuid());
        let printed = Command::new("launchctl")
            .args(["print", &format!("{domain}/{LABEL}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?
            .success();
        if !printed {
            let status = Command::new("launchctl")
                .args(["bootstrap", &domain])
                .arg(&path)
                .status()?;
            if !status.success() {
                return Err(AppError::internal("launchctl bootstrap failed"));
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let reload = Command::new("systemctl")
            .args(["--user", "daemon-reload"])
            .status()?;
        if !reload.success() {
            return Err(AppError::internal("systemctl daemon-reload failed"));
        }
        let enable_now = Command::new("systemctl")
            .args(["--user", "enable", "--now", UNIT])
            .status()?;
        if !enable_now.success() {
            return Err(AppError::internal("systemctl enable failed"));
        }
    }
    Ok(())
}

fn ready(base: &Path, config: &ManagedConfig) -> bool {
    let home = PathBuf::from(&config.home);
    let Ok(state) = read_json_map(&home.join("service.json")) else {
        return false;
    };
    let supervisor = state
        .get("supervisor")
        .and_then(Value::as_i64)
        .and_then(|p| i32::try_from(p).ok())
        .unwrap_or(0);
    let state_port = state
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(0);
    let state_pid = state
        .get("pid")
        .and_then(Value::as_i64)
        .and_then(|p| i32::try_from(p).ok())
        .unwrap_or(0);
    let Some(secret) = state.get("secret").and_then(Value::as_str) else {
        return false;
    };
    if supervisor <= 0 || state_port != config.port || !sys::kill_exists(supervisor) {
        return false;
    }
    let mut host = LocalHost::new(home, base.join("ai/seszat"), PathBuf::from(&config.project));
    host.pid = state_pid;
    host.port = state_port;
    let Ok(mut conn) = host.connect() else {
        return false;
    };
    if session::verify(&mut conn, secret).is_err() {
        return false;
    }
    let Ok(descriptor) = host.identify(&mut conn) else {
        return false;
    };
    if descriptor.environment_id != config.environment_id {
        return false;
    }
    if config.role != "agent" {
        let Ok(tet) = LocalTet::new(&host, &descriptor, true) else {
            return false;
        };
        let Ok(current) = tet.read() else {
            return false;
        };
        let tet_host_pid = current
            .get("hostPid")
            .and_then(Value::as_i64)
            .and_then(|p| i32::try_from(p).ok())
            .unwrap_or(0);
        let tet_pid = current
            .get("pid")
            .and_then(Value::as_i64)
            .and_then(|p| i32::try_from(p).ok())
            .unwrap_or(0);
        if tet_host_pid != state_pid || tet_pid <= 0 {
            return false;
        }
        if tet.probe(&current).is_err() {
            return false;
        }
    }
    true
}

pub fn run_from_unit(root: &Path) -> AppResult<()> {
    sys::umask_private();
    let base = root
        .parent()
        .ok_or_else(|| AppError::internal("Missing installation directory"))?;
    let path = base.join("hosting.json");
    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(base.join("supervisor.lock"))?;
    sys::flock_ex_nb(lock.as_raw_fd())?;

    let config = read_managed_config(&path)?
        .ok_or_else(|| AppError::msg("Missing hosting configuration."))?;
    check_home(&config)?;
    install::activate(base)?;

    for (k, v) in &config.env {
        unsafe { std::env::set_var(k, v) };
    }
    unsafe { std::env::set_var("NOSTREKA_HOME", &config.home) };

    let mut session_args = vec!["--headless".to_string()];
    for flag in role_flags(&config.role)? {
        session_args.push((*flag).to_string());
    }
    session_args.push(config.home.clone());
    session_args.push(root.join("seszat").to_string_lossy().into_owned());
    session_args.push(config.project.clone());

    session::run_session(&session_args, Some(config), Some(&path))
}

fn parse_setup_args(raw: &[String]) -> AppResult<SetupArgs> {
    let command = raw
        .first()
        .cloned()
        .ok_or_else(|| AppError::msg("Expected setup or pair command."))?;
    if command != "setup" && command != "pair" {
        return Err(AppError::msg("Expected setup or pair command."));
    }
    let mut role = None;
    let mut home = None;
    let mut port = None;
    let mut origin = None;
    let mut i = 1;
    while i < raw.len() {
        let arg = &raw[i];
        let (flag, inline_val) = match arg.split_once('=') {
            Some((f, v)) => (f, Some(v)),
            None => (arg.as_str(), None),
        };
        let next_val = |idx: &mut usize| -> AppResult<String> {
            if let Some(v) = inline_val {
                Ok(v.to_string())
            } else {
                *idx += 1;
                raw.get(*idx)
                    .cloned()
                    .ok_or_else(|| AppError::msg(format!("Missing value for {flag}")))
            }
        };
        match flag {
            "--role" => {
                let v = next_val(&mut i)?;
                let _ = role_flags(&v)?;
                role = Some(v);
            }
            "--home" => {
                home = Some(PathBuf::from(next_val(&mut i)?));
            }
            "--port" => {
                let v = next_val(&mut i)?;
                let p: u16 = v
                    .parse()
                    .map_err(|_| AppError::msg("Invalid --port value."))?;
                port = Some(p);
            }
            "--origin" => {
                origin = Some(next_val(&mut i)?);
            }
            "-h" | "--help" => {
                println!("Usage: nostreka-ai setup [--role agent|tet|both] [--origin HTTPS_URL] [--home DIR] [--port PORT]");
                println!("       nostreka-ai pair --origin HTTPS_URL");
                return Err(AppError::ExitCode(0));
            }
            other => {
                return Err(AppError::msg(format!("Unknown argument: {other}")));
            }
        }
        i += 1;
    }
    Ok(SetupArgs {
        command,
        role,
        home,
        port,
        origin,
    })
}

pub fn run_setup_or_pair(root: &Path, raw_args: &[String]) -> AppResult<()> {
    sys::umask_private();
    let mut args = parse_setup_args(raw_args)?;
    let base = install::installation()?;
    let path = base.join("hosting.json");
    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(base.join("setup.lock"))?;
    sys::flock_ex(lock.as_raw_fd())?;

    let mut config = read_managed_config(&path)?;
    if args.command == "pair" {
        require(
            config.is_some() && args.origin.as_deref().is_some_and(|s| !s.is_empty()),
            "Run setup first, then pair --origin HTTPS_URL.",
        )?;
    }
    if let Some(ref cfg) = config {
        let home_ok = match &args.home {
            None => true,
            Some(h) => session::resolve_path(h)?.to_string_lossy() == cfg.home,
        };
        require(
            args.role.as_deref().is_none_or(|r| r == cfg.role)
                && args.port.is_none_or(|p| p == cfg.port)
                && home_ok,
            "Keep the original data directory, roles and port.",
        )?;
    }

    if args.command == "setup" {
        let already_ready = config.as_ref().is_some_and(|cfg| ready(&base, cfg));
        if !already_ready {
            check_previous()?;
            let cfg = if let Some(existing) = config {
                check_home(&existing)?;
                existing
            } else {
                select_home(&args, &base)?
            };
            let _ = install::install(&base, None, None, root)?;
            if !path.exists() {
                sys::write_state_atomic(&path, &serde_json::to_value(&cfg)?)?;
            }
            enable(&base)?;
            let deadline = Instant::now() + Duration::from_secs(60);
            let mut latest = cfg;
            while Instant::now() < deadline {
                if let Some(reloaded) = read_managed_config(&path)? {
                    latest = reloaded;
                }
                if ready(&base, &latest) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
            config = Some(latest);
        }
        let cfg = config
            .as_ref()
            .ok_or_else(|| AppError::msg("Service unavailable. Check the user service and retry setup."))?;
        require(
            ready(&base, cfg),
            "Service unavailable. Check the user service and retry setup.",
        )?;
        println!(
            "Nostreka AI ready ({}) at http://127.0.0.1:{}",
            cfg.role, cfg.port
        );
        let _ = io::stdout().flush();
        println!("{}", base.join("ai/nostreka-ai").display());
        if args.origin.is_none() && sys::is_tty(0) {
            let entered = prompt_line("Connect HTTPS address (Enter for local use only): ")?;
            if !entered.is_empty() {
                args.origin = Some(entered);
            }
        }
    }

    if let Some(origin_raw) = args.origin.as_deref().filter(|s| !s.is_empty()) {
        let cfg = config
            .as_ref()
            .ok_or_else(|| AppError::msg("Start the configured installation before pairing."))?;
        require(
            ready(&base, cfg),
            "Start the configured installation before pairing.",
        )?;
        let mut flags: Vec<String> = if cfg.external {
            vec!["--seszat".to_string()]
        } else if cfg.role == "tet" {
            vec![
                "--tet".to_string(),
                Path::new(&cfg.home)
                    .join("userdata/secrets/tet/config.json")
                    .to_string_lossy()
                    .into_owned(),
            ]
        } else {
            role_flags(&cfg.role)?
                .iter()
                .map(|s| (*s).to_string())
                .collect()
        };
        let validated_origin = https_origin(origin_raw)?;
        let mut cmd = Command::new(base.join("ai/nostreka-ai"));
        cmd.args([
            "connect",
            "pair",
            "--origin",
            &validated_origin,
            "--no-listen",
        ]);
        cmd.args(&mut flags);
        cmd.env("NOSTREKA_HOME", &cfg.operator)
            .env("SESZAT_HOME", &cfg.home);
        let status = cmd.status()?;
        if !status.success() {
            return Err(AppError::internal("connect pair failed"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_https_origin() {
        assert_eq!(
            https_origin("https://connect.example.com/").unwrap(),
            "https://connect.example.com"
        );
        assert_eq!(
            https_origin("https://connect.example.com:8443").unwrap(),
            "https://connect.example.com:8443"
        );
        assert!(https_origin("http://connect.example.com").is_err());
        assert!(https_origin("https://user@connect.example.com").is_err());
        assert!(https_origin("https://connect.example.com/path").is_err());
        assert!(https_origin("https://connect.example.com?q=1").is_err());
    }
}
