// SPDX-License-Identifier: MPL-2.0
mod support;

use std::fs;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use nostreka_host::addon::{AddonSupervisor, BackoffConfig};
use nostreka_host::service;
use nostreka_host::session::ManagedConfig;
use nostreka_host::sys;
use nostreka_host::update;
use serde_json::{Value, json};

fn bin_nostreka_ai() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_nostreka-ai"))
}

fn write_executable(path: &Path, content: impl AsRef<[u8]>) {
    fs::write(path, content).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

fn stage_fake_release(release: &Path, env_id: &str) {
    fs::create_dir_all(release).unwrap();
    support::copy_binary(bin_nostreka_ai(), &release.join("nostreka-ai"));
    fs::set_permissions(
        release.join("nostreka-ai"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    fs::write(release.join("release.json"), "null").unwrap();
    fs::write(release.join("inputs"), "test-inputs\n").unwrap();
    write_executable(&release.join("node"), "#!/bin/sh\nexec sleep 300\n");
    write_executable(
        &release.join("seszat"),
        format!(
            r#"#!/usr/bin/env node
const fs = require("fs"), http = require("http"), crypto = require("crypto");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const runtime = args[args.indexOf("--base-dir") + 1] + "/userdata/server-runtime.json";
let input = "";
process.stdin.on("data", (chunk) => {{
  input += chunk;
  if (!input.includes("\n")) return;
  process.stdin.pause();
  const secret = JSON.parse(input).desktopReadinessSecret;
  http.createServer((req, res) => {{
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/.well-known/seszat/desktop-readiness") {{
      const proof = "t3-desktop-readiness:" + url.searchParams.get("challenge");
      res.end(crypto.createHmac("sha256", secret).update(proof).digest("hex"));
    }} else {{
      res.end(JSON.stringify({{ orchestrationProtocolVersion: 2, environmentId: "{env_id}" }}));
    }}
  }}).listen(port, "127.0.0.1", () => fs.writeFileSync(runtime, JSON.stringify(
    {{ origin: `http://127.0.0.1:${{port}}`, pid: process.pid, port }})));
}});
"#
        ),
    );
}

fn wait_ready(child: &mut Child, base: &Path) {
    let deadline = Instant::now() + Duration::from_secs(20);
    if cfg!(target_os = "macos") {
        while Instant::now() < deadline {
            if let Ok(text) = fs::read_to_string(base.join("supervisor.log"))
                && text.contains("Nostreka host ready at")
            {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        panic!("timed out waiting for macOS supervisor.log ready line");
    } else {
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert!(line.contains("Nostreka host ready at"), "got: {line:?}");
    }
}

fn wait_exit(child: &mut Child, limit: Duration) -> std::process::ExitStatus {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    panic!("child did not exit within {limit:?}");
}

fn wait_for<F: FnMut() -> bool>(limit: Duration, mut cond: F) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if cond() {
            return true;
        }
        thread::sleep(Duration::from_millis(50));
    }
    cond()
}

fn read_complete_pid(path: &Path) -> Option<i32> {
    let text = fs::read_to_string(path).ok()?;
    if !text.ends_with('\n') {
        return None;
    }
    text.trim().parse().ok()
}

fn setup_managed_home(tmp: &Path, role: &str, env_id: &str) -> (PathBuf, PathBuf, ManagedConfig) {
    let xdg = tmp.join("xdg");
    let base = xdg.join("nostreka");
    let home = base.join("host");
    let userdata = home.join("userdata");
    let secrets = userdata.join("secrets");
    let project = base.join("Conversations");
    for d in [&xdg, &base, &home, &userdata, &secrets, &project] {
        fs::create_dir_all(d).unwrap();
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(userdata.join("environment-id"), format!("{env_id}\n")).unwrap();
    rusqlite::Connection::open(userdata.join("state.sqlite"))
        .unwrap()
        .execute_batch("PRAGMA application_id = 0x535A5431;")
        .unwrap();
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let cfg = ManagedConfig {
        home: home.to_string_lossy().into_owned(),
        project: project.to_string_lossy().into_owned(),
        role: role.to_string(),
        port,
        environment_id: env_id.to_string(),
        initializing: false,
        operator: home.to_string_lossy().into_owned(),
        external: false,
        env: Default::default(),
    };
    fs::write(
        base.join("hosting.json"),
        serde_json::to_string(&cfg).unwrap(),
    )
    .unwrap();
    (base, home, cfg)
}

#[test]
fn cli_uses_the_operator_home_of_a_service_with_separate_engine_data() {
    let tmp = support::temp_dir("nostreka-addon-operator-");
    let (base, operator, mut cfg) = setup_managed_home(tmp.path(), "agent", "env-addon-operator");
    let engine = tmp.path().join("engine");
    fs::create_dir_all(&engine).unwrap();
    cfg.home = engine.to_string_lossy().into_owned();
    cfg.external = true;
    fs::write(
        base.join("hosting.json"),
        serde_json::to_string(&cfg).unwrap(),
    )
    .unwrap();
    let addon_dir = tmp.path().join("my-addon");
    fs::create_dir_all(&addon_dir).unwrap();
    fs::write(
        addon_dir.join("addon.json"),
        r#"{"name":"lamp","run":["true"],"access":[]}"#,
    )
    .unwrap();

    let add = Command::new(bin_nostreka_ai())
        .args(["addon", "add", addon_dir.to_str().unwrap()])
        .env("NOSTREKA_HOME", &engine)
        .env("XDG_DATA_HOME", tmp.path().join("xdg"))
        .output()
        .unwrap();
    assert!(add.status.success());
    assert!(operator.join("addons/registry.json").is_file());
    assert!(!engine.join("addons").exists());
}

#[test]
fn cli_lifecycle_validation_and_role_refusal() {
    let tmp = support::temp_dir("nostreka-addon-cli-");
    let xdg = tmp.path().join("xdg");
    let home = xdg.join("nostreka/host");
    fs::create_dir_all(&home).unwrap();
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();

    let addon_dir = tmp.path().join("my-addon");
    fs::create_dir_all(&addon_dir).unwrap();
    fs::write(
        addon_dir.join("addon.json"),
        r#"{"name":"tet-screen","run":["echo","hello"],"access":["threads:read","tet:read"]}"#,
    )
    .unwrap();

    let run = |args: &[&str]| {
        Command::new(bin_nostreka_ai())
            .arg("addon")
            .args(args)
            .env("NOSTREKA_HOME", &home)
            .env("XDG_DATA_HOME", &xdg)
            .output()
            .unwrap()
    };

    // Add shows name, command, access, and the user-files notice.
    let add = run(&["add", addon_dir.to_str().unwrap()]);
    assert!(
        add.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&add.stderr)
    );
    let out = String::from_utf8_lossy(&add.stdout);
    assert!(out.contains("tet-screen"), "{out}");
    assert!(out.contains("echo hello"), "{out}");
    assert!(out.contains("threads:read, tet:read"), "{out}");
    assert!(out.contains("read your files"), "{out}");

    // Duplicate add fails.
    assert!(!run(&["add", addon_dir.to_str().unwrap()]).status.success());

    // List shows enabled.
    let list = run(&["list"]);
    assert!(list.status.success());
    let list_out = String::from_utf8_lossy(&list.stdout);
    assert!(list_out.contains("tet-screen\tenabled"), "{list_out}");

    // Disable & enable.
    assert!(run(&["disable", "tet-screen"]).status.success());
    let list2 = run(&["list"]);
    assert!(String::from_utf8_lossy(&list2.stdout).contains("tet-screen\tdisabled"));
    assert!(run(&["enable", "tet-screen"]).status.success());

    // Logs when none yet.
    let logs = run(&["logs", "tet-screen"]);
    assert!(logs.status.success());
    assert!(String::from_utf8_lossy(&logs.stdout).contains("No logs yet"));

    // Remove keeps the folder intact.
    assert!(run(&["remove", "tet-screen"]).status.success());
    assert!(addon_dir.join("addon.json").is_file());

    // Unknown access is rejected.
    let bad_dir = tmp.path().join("bad-addon");
    fs::create_dir_all(&bad_dir).unwrap();
    fs::write(
        bad_dir.join("addon.json"),
        r#"{"name":"bad","run":["echo"],"access":["secrets:all"]}"#,
    )
    .unwrap();
    let bad = run(&["add", bad_dir.to_str().unwrap()]);
    assert!(!bad.status.success());
    assert!(String::from_utf8_lossy(&bad.stderr).contains("secrets:all"));

    // --tet-only host refuses add-ons with a clear message.
    let tet_home = tmp.path().join("tet-home");
    fs::create_dir_all(&tet_home).unwrap();
    fs::write(tet_home.join("service.json"), r#"{"tetOnly":true}"#).unwrap();
    let tet_add = Command::new(bin_nostreka_ai())
        .args(["addon", "add", addon_dir.to_str().unwrap()])
        .env("NOSTREKA_HOME", &tet_home)
        .env("XDG_DATA_HOME", &xdg)
        .output()
        .unwrap();
    assert!(!tet_add.status.success());
    assert!(
        String::from_utf8_lossy(&tet_add.stderr).contains("--tet-only"),
        "stderr: {}",
        String::from_utf8_lossy(&tet_add.stderr)
    );

    // Storage role host refuses add-ons with a clear message.
    let storage_home = tmp.path().join("storage-home");
    fs::create_dir_all(&storage_home).unwrap();
    fs::write(
        storage_home.join("service.json"),
        r#"{"role":"storage","storageOnly":true}"#,
    )
    .unwrap();
    let storage_add = Command::new(bin_nostreka_ai())
        .args(["addon", "add", addon_dir.to_str().unwrap()])
        .env("NOSTREKA_HOME", &storage_home)
        .env("XDG_DATA_HOME", &xdg)
        .output()
        .unwrap();
    assert!(!storage_add.status.success());
    assert!(
        String::from_utf8_lossy(&storage_add.stderr).contains("storage"),
        "stderr: {}",
        String::from_utf8_lossy(&storage_add.stderr)
    );
}

#[test]
fn supervisor_runs_isolates_restarts_and_stops_process_group() {
    let tmp = support::temp_dir("nostreka-addon-run-");
    let (base, home, _cfg) = setup_managed_home(tmp.path(), "agent", "env-addon-run");
    let release = base.join("ai-test");
    stage_fake_release(&release, "env-addon-run");
    std::os::unix::fs::symlink("ai-test", base.join("ai")).unwrap();

    // Put a secret in agent.env next to hosting.json to verify add-ons do not inherit it.
    let agent_env = base.join("agent.env");
    fs::write(&agent_env, "AGENT_ENV_SECRET=must-not-leak\n").unwrap();
    fs::set_permissions(&agent_env, fs::Permissions::from_mode(0o600)).unwrap();

    // Create an add-on that dumps its env, records its spawned child PID, and waits.
    let addon_dir = tmp.path().join("sample-addon");
    fs::create_dir_all(&addon_dir).unwrap();
    let dump_file = addon_dir.join("dump.json");
    let child_pid_file = addon_dir.join("child.pid");
    let shell_marker = addon_dir.join("shell-should-not-exist");
    write_executable(
        &addon_dir.join("run.cjs"),
        format!(
            r#"#!/usr/bin/env node
const fs = require("fs");
const {{ spawn }} = require("child_process");
const child = spawn("sleep", ["60"], {{ stdio: "ignore" }});
fs.writeFileSync({child_pid:?}, String(child.pid));
fs.writeFileSync({dump:?}, JSON.stringify({{
  pid: process.pid,
  childPid: child.pid,
  argv: process.argv.slice(2),
  env: process.env,
}}));
console.log("addon started on " + process.env.NOSTREKA_ADDON_URL);
setInterval(() => {{}}, 10000);
"#,
            child_pid = child_pid_file.to_string_lossy(),
            dump = dump_file.to_string_lossy(),
        ),
    );
    fs::write(
        addon_dir.join("addon.json"),
        json!({
            "name": "sample",
            "run": [
                addon_dir.join("run.cjs").to_string_lossy(),
                format!("; touch {}", shell_marker.display()),
            ],
            "access": ["threads:read", "tet:read"]
        })
        .to_string(),
    )
    .unwrap();

    // Register add-on via CLI.
    let add = Command::new(base.join("ai/nostreka-ai"))
        .args(["addon", "add", addon_dir.to_str().unwrap()])
        .env("NOSTREKA_HOME", &home)
        .env("XDG_DATA_HOME", tmp.path().join("xdg"))
        .output()
        .unwrap();
    assert!(
        add.status.success(),
        "{}",
        String::from_utf8_lossy(&add.stderr)
    );

    // Start the managed host service with extra host secrets in its environment.
    let mut svc = Command::new(base.join("ai/nostreka-ai"))
        .arg("service-run")
        .env("NOSTREKA_TET_OPENAI_KEY", "openai-secret")
        .env("NTSK_AUTH_TOKEN", "ntsk-secret")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    wait_ready(&mut svc, &base);

    // Without a bridge file, the add-on waits and does not start.
    thread::sleep(Duration::from_millis(800));
    assert!(!dump_file.exists(), "add-on should wait without a bridge");

    // Write tasks-bridge.json with port 41111.
    let bridge_path = home.join("userdata/secrets/tasks-bridge.json");
    let test_pid = std::process::id();
    sys::write_state_atomic(
        &bridge_path,
        &json!({
            "url": "http://127.0.0.1:41111/tasks",
            "token": "bridge-master-token-0123456789abcdef0123456789abcdef",
            "pid": test_pid,
        }),
    )
    .unwrap();

    // Add-on starts promptly.
    assert!(
        wait_for(Duration::from_secs(8), || dump_file.exists()),
        "add-on did not start after bridge appeared; svc={:?}, log={:?}, secrets={:?}",
        svc.try_wait(),
        fs::read_to_string(home.join("addons/logs/sample.log")),
        fs::read_to_string(home.join("userdata/secrets/addons.json")),
    );
    let dump1: Value = serde_json::from_str(&fs::read_to_string(&dump_file).unwrap()).unwrap();
    let token1 = dump1["env"]["NOSTREKA_ADDON_TOKEN"]
        .as_str()
        .unwrap()
        .to_string();
    let child_pid1 = dump1["childPid"].as_i64().unwrap() as i32;
    assert_eq!(
        dump1["env"]["NOSTREKA_ADDON_URL"].as_str(),
        Some("http://127.0.0.1:41111/addon")
    );
    assert!(!token1.is_empty());
    assert!(dump1["env"].get("PATH").is_some());
    assert!(dump1["env"].get("HOME").is_some());
    assert!(dump1["env"].get("NOSTREKA_TET_OPENAI_KEY").is_none());
    assert!(dump1["env"].get("NTSK_AUTH_TOKEN").is_none());
    assert!(dump1["env"].get("AGENT_ENV_SECRET").is_none());
    assert!(dump1["env"].get("NOSTREKA_LOCAL_TASKS_FILE").is_none());
    assert!(!shell_marker.exists(), "run args were passed to a shell");
    assert!(sys::kill_exists(child_pid1));

    // userdata/secrets/addons.json has mode 0600 and the SHA-256 digest of token1.
    let secrets_path = home.join("userdata/secrets/addons.json");
    let meta = fs::symlink_metadata(&secrets_path).unwrap();
    assert_eq!(meta.permissions().mode() & 0o777, 0o600);
    let secrets1: Value =
        serde_json::from_str(&fs::read_to_string(&secrets_path).unwrap()).unwrap();
    assert_eq!(
        secrets1["sample"]["digest"].as_str(),
        Some(sys::sha256_hex(token1.as_bytes()).as_str())
    );
    assert_eq!(
        secrets1["sample"]["access"],
        json!(["threads:read", "tet:read"])
    );

    // Bridge restarts on a new port -> add-on restarts with new URL and fresh token, old child dies.
    fs::remove_file(&dump_file).unwrap();
    sys::write_state_atomic(
        &bridge_path,
        &json!({
            "url": "http://127.0.0.1:42222/tasks",
            "token": "bridge-master-token-0123456789abcdef0123456789abcdef",
            "pid": test_pid,
        }),
    )
    .unwrap();
    assert!(
        wait_for(Duration::from_secs(8), || dump_file.exists()),
        "add-on did not restart after bridge port changed"
    );
    let dump2: Value = serde_json::from_str(&fs::read_to_string(&dump_file).unwrap()).unwrap();
    let token2 = dump2["env"]["NOSTREKA_ADDON_TOKEN"]
        .as_str()
        .unwrap()
        .to_string();
    let child_pid2 = dump2["childPid"].as_i64().unwrap() as i32;
    assert_eq!(
        dump2["env"]["NOSTREKA_ADDON_URL"].as_str(),
        Some("http://127.0.0.1:42222/addon")
    );
    assert_ne!(token1, token2, "token must rotate on every start");
    assert!(
        wait_for(Duration::from_secs(3), || !sys::kill_exists(child_pid1)),
        "old add-on grandchild was not stopped on restart"
    );

    // Disabling takes effect promptly without restarting the host, kills process group, clears addons.json.
    let dis = Command::new(base.join("ai/nostreka-ai"))
        .args(["addon", "disable", "sample"])
        .env("NOSTREKA_HOME", &home)
        .env("XDG_DATA_HOME", tmp.path().join("xdg"))
        .output()
        .unwrap();
    assert!(dis.status.success());
    assert!(
        wait_for(Duration::from_secs(5), || !sys::kill_exists(child_pid2)),
        "disabled add-on grandchild was not stopped"
    );
    assert!(
        wait_for(Duration::from_secs(3), || {
            fs::read_to_string(&secrets_path)
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .is_some_and(|v| v.get("sample").is_none())
        }),
        "disabled add-on remained in userdata/secrets/addons.json"
    );

    // Logs command shows add-on output.
    let logs = Command::new(base.join("ai/nostreka-ai"))
        .args(["addon", "logs", "sample"])
        .env("NOSTREKA_HOME", &home)
        .env("XDG_DATA_HOME", tmp.path().join("xdg"))
        .output()
        .unwrap();
    assert!(logs.status.success());
    let log_out = String::from_utf8_lossy(&logs.stdout);
    assert!(
        log_out.contains("http://127.0.0.1:41111/addon")
            && log_out.contains("http://127.0.0.1:42222/addon"),
        "{log_out}"
    );

    unsafe {
        libc::kill(svc.id() as libc::pid_t, libc::SIGTERM);
    }
    assert!(wait_exit(&mut svc, Duration::from_secs(15)).success());
}

#[test]
fn crashing_addon_backs_off_without_harming_host_or_update_confirmation() {
    let tmp = support::temp_dir("nostreka-addon-crash-");
    let (base, home, cfg) = setup_managed_home(tmp.path(), "agent", "env-addon-crash");
    let prev = base.join("ai-old");
    let armed = base.join("ai-armed");
    stage_fake_release(&prev, "env-addon-crash");
    stage_fake_release(&armed, "env-addon-crash");
    std::os::unix::fs::symlink("ai-old", base.join("ai")).unwrap();
    std::os::unix::fs::symlink("ai-armed", base.join("ai-next")).unwrap();
    let mut record = update::read(&base).unwrap();
    record.armed = Some("ai-armed".to_string());
    record.attempts = 0;
    sys::write_state_atomic(
        &base.join("update.json"),
        &serde_json::to_value(&record).unwrap(),
    )
    .unwrap();

    // Live bridge descriptor so the crashing add-on starts immediately.
    let bridge_path = home.join("userdata/secrets/tasks-bridge.json");
    sys::write_state_atomic(
        &bridge_path,
        &json!({
            "url": "http://127.0.0.1:43333/tasks",
            "token": "bridge-master-token-0123456789abcdef0123456789abcdef",
            "pid": std::process::id(),
        }),
    )
    .unwrap();

    // Add-on that exits immediately with code 1 and records each start timestamp (ms).
    let addon_dir = tmp.path().join("crash-addon");
    fs::create_dir_all(&addon_dir).unwrap();
    let starts_file = addon_dir.join("starts.log");
    write_executable(
        &addon_dir.join("crash.cjs"),
        format!(
            "#!/usr/bin/env node\nconst fs = require('fs');\nfs.appendFileSync({:?}, Date.now() + '\\n');\nprocess.exit(1);\n",
            starts_file.to_string_lossy()
        ),
    );
    fs::write(
        addon_dir.join("addon.json"),
        json!({
            "name": "crasher",
            "run": [addon_dir.join("crash.cjs").to_string_lossy()],
            "access": ["threads:read"]
        })
        .to_string(),
    )
    .unwrap();

    let add = Command::new(armed.join("nostreka-ai"))
        .args(["addon", "add", addon_dir.to_str().unwrap()])
        .env("NOSTREKA_HOME", &home)
        .env("XDG_DATA_HOME", tmp.path().join("xdg"))
        .output()
        .unwrap();
    assert!(add.status.success());

    // Start the armed release (attempt = true).
    let mut svc = Command::new(armed.join("nostreka-ai"))
        .arg("service-run")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    wait_ready(&mut svc, &base);

    // Wait for 3 starts: t≈0, t≈5s, t≈15s (growing pause: 5s then 10s).
    let read_starts = || -> Vec<i64> {
        fs::read_to_string(&starts_file)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.parse::<i64>().ok())
            .collect()
    };
    assert!(
        wait_for(Duration::from_secs(40), || read_starts().len() >= 3),
        "expected 3 crash starts within 40s, got {:?}",
        read_starts()
    );
    let starts = read_starts();
    let gap1 = starts[1] - starts[0];
    let gap2 = starts[2] - starts[1];
    assert!(gap1 >= 4500, "first pause should be ~5s, got {gap1}ms");
    assert!(
        gap2 >= 9500,
        "second pause should grow to ~10s, got gap1={gap1}ms gap2={gap2}ms"
    );

    // Host is still running and healthy despite repeated add-on crashes.
    assert!(
        svc.try_wait().unwrap().is_none(),
        "host exited on add-on crash"
    );
    assert!(service::ready(&base, &cfg), "host should remain ready");

    // Update confirmation succeeds while the add-on is crash-looping.
    assert!(
        update::confirm(&base, &armed, &cfg, &|| service::ready(&base, &cfg)).unwrap(),
        "update confirmation should succeed"
    );
    assert_eq!(
        fs::read_link(base.join("ai")).unwrap(),
        PathBuf::from("ai-armed")
    );

    unsafe {
        libc::kill(svc.id() as libc::pid_t, libc::SIGTERM);
    }
    assert!(wait_exit(&mut svc, Duration::from_secs(15)).success());
}

#[test]
fn supervisor_rotates_large_addon_logs() {
    let tmp = support::temp_dir("nostreka-addon-logrot-");
    let home = tmp.path().join("host");
    let secrets = home.join("userdata/secrets");
    fs::create_dir_all(&secrets).unwrap();
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&secrets, fs::Permissions::from_mode(0o700)).unwrap();

    let bridge_path = secrets.join("tasks-bridge.json");
    sys::write_state_atomic(
        &bridge_path,
        &json!({
            "url": "http://127.0.0.1:44444/tasks",
            "token": "bridge-master-token-0123456789abcdef0123456789abcdef",
            "pid": std::process::id(),
        }),
    )
    .unwrap();

    let addon_dir = tmp.path().join("noisy");
    fs::create_dir_all(&addon_dir).unwrap();
    fs::write(
        addon_dir.join("addon.json"),
        r#"{"name":"noisy","run":["sh","-c","printf '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789\\n'"],"access":[]}"#,
    )
    .unwrap();

    let add = Command::new(bin_nostreka_ai())
        .args(["addon", "add", addon_dir.to_str().unwrap()])
        .env("NOSTREKA_HOME", &home)
        .output()
        .unwrap();
    assert!(add.status.success());

    let mut sup = AddonSupervisor::with_config(
        home.clone(),
        bridge_path,
        BackoffConfig {
            initial: Duration::from_millis(50),
            max: Duration::from_millis(200),
            reset_after: Duration::from_secs(60),
        },
        64,
    );
    // First start writes > 64 bytes and exits; second start rotates the log before spawning.
    for _ in 0..10 {
        sup.tick();
        thread::sleep(Duration::from_millis(60));
    }
    let started = sup.begin_shutdown();
    sup.finish_shutdown(started);

    let log = home.join("addons/logs/noisy.log");
    let rotated = home.join("addons/logs/noisy.log.1");
    assert!(log.is_file(), "expected noisy.log");
    assert!(rotated.is_file(), "expected noisy.log.1 after rotation");
    assert!(fs::metadata(&log).unwrap().len() <= 64);
    assert!(fs::metadata(&rotated).unwrap().len() <= 64);
}

fn setup_local_supervisor_home(tmp: &Path) -> (PathBuf, PathBuf) {
    let home = tmp.join("host");
    let secrets = home.join("userdata/secrets");
    fs::create_dir_all(&secrets).unwrap();
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&secrets, fs::Permissions::from_mode(0o700)).unwrap();
    let bridge_path = secrets.join("tasks-bridge.json");
    sys::write_state_atomic(
        &bridge_path,
        &json!({
            "url": "http://127.0.0.1:44555/tasks",
            "token": "bridge-master-token-0123456789abcdef0123456789abcdef",
            "pid": std::process::id(),
        }),
    )
    .unwrap();
    (home, bridge_path)
}

fn run_addon_cli(home: &Path, args: &[&str]) {
    let out = Command::new(bin_nostreka_ai())
        .arg("addon")
        .args(args)
        .env("NOSTREKA_HOME", home)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "addon {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

/// Fleet shows this list on the owner's other devices. It must tell a crash from a missing Tet
/// home, follow the switch, and never carry a path, a command, a digest or log text.
#[test]
fn json_list_explains_each_state_without_leaking_host_details() {
    let tmp = support::temp_dir("nostreka-addon-json-");
    let (home, bridge) = setup_local_supervisor_home(tmp.path());
    let list = || -> Value {
        let out = Command::new(bin_nostreka_ai())
            .args(["addon", "list", "--json"])
            .env("NOSTREKA_HOME", &home)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    };
    let row = |name: &str, access: Value, enabled: bool, state: &str| json!({ "name": name, "access": access, "enabled": enabled, "state": state });
    assert_eq!(list(), json!([]));

    for (name, script) in [
        ("broken", "exit 3"),
        ("crash", "echo private-log; exit 3"),
        ("screen", "exec sleep 60"),
    ] {
        let dir = tmp.path().join(name);
        fs::create_dir(&dir).unwrap();
        fs::write(
            dir.join("addon.json"),
            json!({ "name": name, "run": ["/bin/sh", "-c", script], "access": ["tet:read"] })
                .to_string(),
        )
        .unwrap();
        run_addon_cli(&home, &["add", dir.to_str().unwrap()]);
    }
    fs::remove_dir_all(tmp.path().join("broken")).unwrap();
    let access = json!(["tet:read"]);
    let broken = row("broken", Value::Null, true, "invalid");
    let away = tmp.path().join("away.json");
    let mut sup = AddonSupervisor::new(home.clone(), away.clone());
    sup.tick();
    assert_eq!(
        list(),
        json!([
            broken,
            row("crash", access.clone(), true, "waiting"),
            row("screen", access.clone(), true, "waiting"),
        ])
    );

    fs::copy(&bridge, &away).unwrap();
    fs::set_permissions(&away, fs::Permissions::from_mode(0o600)).unwrap();
    let running = json!([
        broken,
        row("crash", access.clone(), true, "failed"),
        row("screen", access.clone(), true, "running"),
    ]);
    assert!(
        wait_for(Duration::from_secs(5), || {
            sup.tick();
            list() == running
        }),
        "{}",
        list()
    );

    // A new attempt is not the old failure, and switching off ends the access at the next tick.
    run_addon_cli(&home, &["enable", "crash"]);
    run_addon_cli(&home, &["disable", "screen"]);
    assert_eq!(
        list(),
        json!([
            broken,
            row("crash", access.clone(), true, "starting"),
            row("screen", access, false, "off"),
        ])
    );
    sup.tick();
    let secrets = fs::read_to_string(home.join("userdata/secrets/addons.json")).unwrap();
    assert!(!secrets.contains("screen"), "{secrets}");

    // A stopped or killed supervisor's reasons must not describe the next one.
    let status = home.join("addons/status.json");
    let stale = fs::read(&status).unwrap();
    let started = sup.begin_shutdown();
    sup.finish_shutdown(started);
    assert!(!status.exists());
    fs::write(&status, stale).unwrap();
    let mut sup = AddonSupervisor::new(home.clone(), tmp.path().join("no-bridge.json"));
    sup.prepare_startup();
    assert!(!status.exists());
    sup.tick();
    assert_eq!(list()[1]["state"], "waiting");
    for name in ["broken", "crash", "screen"] {
        run_addon_cli(&home, &["remove", name]);
    }
    sup.tick();
    let dir = tmp.path().join("crash");
    run_addon_cli(&home, &["add", dir.to_str().unwrap()]);
    assert_eq!(list()[0]["state"], "starting");

    fs::write(home.join("service.json"), r#"{"tetOnly":true}"#).unwrap();
    assert_eq!(list(), json!([]));
}

#[test]
fn wrapper_crash_and_sigterm_ignoring_child_groups_are_killed() {
    let tmp = support::temp_dir("nostreka-addon-pgrp-");
    let (home, bridge_path) = setup_local_supervisor_home(tmp.path());

    // Part A: wrapper spawns a child and immediately exits with code 1.
    let crash_dir = tmp.path().join("wrapper-crash");
    fs::create_dir_all(&crash_dir).unwrap();
    let crash_child_pid_file = crash_dir.join("child.pid");
    write_executable(
        &crash_dir.join("run.sh"),
        format!(
            "#!/bin/sh\nsleep 60 </dev/null >/dev/null 2>&1 &\necho $! > {:?}\nexit 1\n",
            crash_child_pid_file.to_string_lossy()
        ),
    );
    fs::write(
        crash_dir.join("addon.json"),
        json!({
            "name": "wrapper-crash",
            "run": [crash_dir.join("run.sh").to_string_lossy()],
            "access": []
        })
        .to_string(),
    )
    .unwrap();
    run_addon_cli(&home, &["add", crash_dir.to_str().unwrap()]);

    let mut sup = AddonSupervisor::with_config(
        home.clone(),
        bridge_path.clone(),
        BackoffConfig {
            initial: Duration::from_secs(30),
            max: Duration::from_secs(60),
            reset_after: Duration::from_secs(60),
        },
        4096,
    )
    .with_stop_grace(Duration::from_millis(300));

    sup.tick();
    let mut orphan_pid = None;
    assert!(wait_for(Duration::from_secs(3), || {
        orphan_pid = read_complete_pid(&crash_child_pid_file);
        orphan_pid.is_some()
    }));
    let orphan_pid = orphan_pid.unwrap();
    // Tick until wrapper exit is reaped and the surviving child is SIGKILLed.
    assert!(
        wait_for(Duration::from_secs(3), || {
            sup.tick();
            !sys::kill_exists(orphan_pid)
        }),
        "child {orphan_pid} survived wrapper crash"
    );
    run_addon_cli(&home, &["remove", "wrapper-crash"]);
    sup.tick();

    // Part B: wrapper exits on SIGTERM while its child ignores SIGTERM (tested on disable and shutdown).
    let stubborn_dir = tmp.path().join("stubborn");
    fs::create_dir_all(&stubborn_dir).unwrap();
    let stubborn_pid_file = stubborn_dir.join("child.pid");
    write_executable(
        &stubborn_dir.join("run.sh"),
        format!(
            "#!/bin/sh\ntrap 'exit 0' TERM\nsh -c 'trap \"\" TERM; sleep 60' </dev/null >/dev/null 2>&1 &\necho $! > {:?}\nwhile :; do sleep 1; done\n",
            stubborn_pid_file.to_string_lossy()
        ),
    );
    fs::write(
        stubborn_dir.join("addon.json"),
        json!({
            "name": "stubborn",
            "run": [stubborn_dir.join("run.sh").to_string_lossy()],
            "access": []
        })
        .to_string(),
    )
    .unwrap();
    run_addon_cli(&home, &["add", stubborn_dir.to_str().unwrap()]);
    sup.tick();
    let mut child_pid1 = None;
    assert!(wait_for(Duration::from_secs(3), || {
        child_pid1 = read_complete_pid(&stubborn_pid_file);
        child_pid1.is_some()
    }));
    let child_pid1 = child_pid1.unwrap();
    assert!(sys::kill_exists(child_pid1));

    // Disable: wrapper exits on SIGTERM, child ignores SIGTERM -> supervisor SIGKILLs group at deadline.
    run_addon_cli(&home, &["disable", "stubborn"]);
    assert!(
        wait_for(Duration::from_secs(4), || {
            sup.tick();
            !sys::kill_exists(child_pid1)
        }),
        "SIGTERM-ignoring child {child_pid1} survived disable"
    );

    // Re-enable, then test host shutdown kills a SIGTERM-ignoring child too.
    fs::remove_file(&stubborn_pid_file).unwrap();
    run_addon_cli(&home, &["enable", "stubborn"]);
    let mut child_pid2 = None;
    assert!(wait_for(Duration::from_secs(3), || {
        sup.tick();
        child_pid2 = read_complete_pid(&stubborn_pid_file);
        child_pid2.is_some()
    }));
    let child_pid2 = child_pid2.unwrap();
    assert!(sys::kill_exists(child_pid2));
    let started = sup.begin_shutdown();
    sup.finish_shutdown(started);
    assert!(
        wait_for(Duration::from_secs(2), || !sys::kill_exists(child_pid2)),
        "SIGTERM-ignoring child {child_pid2} survived shutdown"
    );
}

#[test]
fn dropped_supervisor_orphans_are_killed_on_next_startup() {
    let tmp = support::temp_dir("nostreka-addon-orphan-");
    let (home, bridge_path) = setup_local_supervisor_home(tmp.path());

    let addon_dir = tmp.path().join("sleeper");
    fs::create_dir_all(&addon_dir).unwrap();
    let pid_file = addon_dir.join("self.pid");
    write_executable(
        &addon_dir.join("run.sh"),
        format!(
            "#!/bin/sh\necho $$ > {:?}\nexec sleep 60\n",
            pid_file.to_string_lossy()
        ),
    );
    fs::write(
        addon_dir.join("addon.json"),
        json!({
            "name": "sleeper",
            "run": [addon_dir.join("run.sh").to_string_lossy()],
            "access": []
        })
        .to_string(),
    )
    .unwrap();
    run_addon_cli(&home, &["add", addon_dir.to_str().unwrap()]);

    let mut sup1 = AddonSupervisor::new(home.clone(), bridge_path.clone());
    sup1.prepare_startup();
    sup1.tick();
    let mut pid1 = None;
    assert!(wait_for(Duration::from_secs(3), || {
        pid1 = read_complete_pid(&pid_file);
        pid1.is_some()
    }));
    let pid1 = pid1.unwrap();
    assert!(sys::kill_exists(pid1));

    // Drop sup1 without shutdown (simulates SIGKILLed supervisor).
    drop(sup1);
    assert!(
        sys::kill_exists(pid1),
        "add-on should still be alive when supervisor is dropped without shutdown"
    );

    // Next supervisor cleans up the orphaned group at startup before starting a new copy.
    // Because pid1 is a direct child of this test process, reap the zombie after prepare_startup kills it.
    let mut sup2 = AddonSupervisor::new(home.clone(), bridge_path);
    sup2.prepare_startup();
    let mut status: libc::c_int = 0;
    let reaped = unsafe { libc::waitpid(pid1, &mut status, libc::WNOHANG) };
    assert_eq!(
        reaped, pid1,
        "orphaned add-on {pid1} was not killed on next supervisor startup"
    );
    assert!(!sys::kill_exists(pid1));
    let started = sup2.begin_shutdown();
    sup2.finish_shutdown(started);
}

#[test]
fn remove_followed_by_add_replaces_running_addon() {
    let tmp = support::temp_dir("nostreka-addon-swap-");
    let (home, bridge_path) = setup_local_supervisor_home(tmp.path());

    let marker = tmp.path().join("version.txt");
    let make_dir = |label: &str| {
        let dir = tmp.path().join(label);
        fs::create_dir_all(&dir).unwrap();
        write_executable(
            &dir.join("run.sh"),
            format!(
                "#!/bin/sh\necho {label} > {:?}\nexec sleep 60\n",
                marker.to_string_lossy()
            ),
        );
        fs::write(
            dir.join("addon.json"),
            json!({
                "name": "swapper",
                "run": [dir.join("run.sh").to_string_lossy()],
                "access": []
            })
            .to_string(),
        )
        .unwrap();
        dir
    };
    let dir_v1 = make_dir("v1");
    let dir_v2 = make_dir("v2");

    run_addon_cli(&home, &["add", dir_v1.to_str().unwrap()]);
    let mut sup = AddonSupervisor::new(home.clone(), bridge_path);
    sup.tick();
    assert!(wait_for(Duration::from_secs(3), || {
        fs::read_to_string(&marker).unwrap_or_default().trim() == "v1"
    }));

    // Remove and immediately re-add with the same name before the supervisor ticks.
    run_addon_cli(&home, &["remove", "swapper"]);
    run_addon_cli(&home, &["add", dir_v2.to_str().unwrap()]);
    assert!(
        wait_for(Duration::from_secs(5), || {
            sup.tick();
            fs::read_to_string(&marker).unwrap_or_default().trim() == "v2"
        }),
        "supervisor kept v1 running after remove + add"
    );

    let started = sup.begin_shutdown();
    sup.finish_shutdown(started);
}

#[test]
fn streaming_log_pump_bounds_disk_usage_while_running() {
    let tmp = support::temp_dir("nostreka-addon-streamlog-");
    let (home, bridge_path) = setup_local_supervisor_home(tmp.path());

    let addon_dir = tmp.path().join("spammer");
    fs::create_dir_all(&addon_dir).unwrap();
    let done = addon_dir.join("done");
    write_executable(
        &addon_dir.join("run.sh"),
        format!(
            "#!/bin/sh\ni=0\nwhile [ $i -lt 80 ]; do\n  echo '0123456789abcdef0123456789abcdef0123456789abcdef'\n  i=$((i+1))\ndone\necho 'END_OF_SPAM'\ntouch {:?}\nexec sleep 60\n",
            done.to_string_lossy()
        ),
    );
    fs::write(
        addon_dir.join("addon.json"),
        json!({
            "name": "spammer",
            "run": [addon_dir.join("run.sh").to_string_lossy()],
            "access": []
        })
        .to_string(),
    )
    .unwrap();
    run_addon_cli(&home, &["add", addon_dir.to_str().unwrap()]);

    let limit = 256u64;
    let mut sup =
        AddonSupervisor::with_config(home.clone(), bridge_path, BackoffConfig::default(), limit);
    sup.tick();
    assert!(wait_for(Duration::from_secs(5), || done.exists()));

    // Wait until the pump thread drains the final marker so it is no longer
    // rotating spammer.log while we inspect its metadata.
    let log = home.join("addons/logs/spammer.log");
    let rotated = home.join("addons/logs/spammer.log.1");
    assert!(wait_for(Duration::from_secs(5), || {
        let Ok(prev) = fs::read_to_string(&rotated) else {
            return false;
        };
        let Ok(curr) = fs::read_to_string(&log) else {
            return false;
        };
        format!("{prev}{curr}").contains("END_OF_SPAM\n")
    }));
    assert!(fs::metadata(&log).unwrap().len() <= limit);
    assert!(fs::metadata(&rotated).unwrap().len() <= limit);

    let logs_out = Command::new(bin_nostreka_ai())
        .args(["addon", "logs", "spammer"])
        .env("NOSTREKA_HOME", &home)
        .output()
        .unwrap();
    assert!(logs_out.status.success());
    assert!(logs_out.stdout.len() as u64 <= limit * 2);

    let started = sup.begin_shutdown();
    sup.finish_shutdown(started);
}

#[test]
fn failed_addons_json_write_retries_until_writable() {
    let tmp = support::temp_dir("nostreka-addon-retry-");
    let (home, bridge_path) = setup_local_supervisor_home(tmp.path());

    let addon_dir = tmp.path().join("tokened");
    fs::create_dir_all(&addon_dir).unwrap();
    fs::write(
        addon_dir.join("addon.json"),
        r#"{"name":"tokened","run":["sleep","60"],"access":["threads:read"]}"#,
    )
    .unwrap();
    run_addon_cli(&home, &["add", addon_dir.to_str().unwrap()]);

    let mut sup = AddonSupervisor::new(home.clone(), bridge_path);
    sup.tick();
    let secrets_dir = home.join("userdata/secrets");
    let secrets_file = secrets_dir.join("addons.json");
    let before: Value = serde_json::from_str(&fs::read_to_string(&secrets_file).unwrap()).unwrap();
    assert!(before.get("tokened").is_some());

    // Make userdata/secrets read-only so atomic write fails during disable.
    fs::set_permissions(&secrets_dir, fs::Permissions::from_mode(0o500)).unwrap();
    run_addon_cli(&home, &["disable", "tokened"]);
    sup.tick();

    // Restore permissions; next tick must retry and clear the disabled token.
    fs::set_permissions(&secrets_dir, fs::Permissions::from_mode(0o700)).unwrap();
    sup.tick();
    let after: Value = serde_json::from_str(&fs::read_to_string(&secrets_file).unwrap()).unwrap();
    assert!(
        after.get("tokened").is_none(),
        "disabled token should be cleared once secrets dir is writable again"
    );

    let started = sup.begin_shutdown();
    sup.finish_shutdown(started);
}
