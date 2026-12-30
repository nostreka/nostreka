// SPDX-License-Identifier: MPL-2.0
mod support;

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};

use nostreka_host::sys;
use serde_json::Value;

fn bin_nostreka_ai() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_nostreka-ai"))
}

fn bin_nostreka_install() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_nostreka-install"))
}

/// Serializes writing executable files against spawning child processes in this test binary.
///
/// On Linux, `fork`/`posix_spawn` in another test thread duplicates open file descriptors into
/// the child until `execve` closes `O_CLOEXEC` descriptors. If a writable fd to a newly written
/// or copied executable is inherited by a concurrent fork, `execve` on that executable fails
/// with `ETXTBSY` ("Text file busy") even after the writer closed its fd.
/// Holding the write lock while writing/copying executables and the read lock around `spawn`
/// (not `wait`) ensures no child process can inherit a writable fd to any test executable.
static EXEC_LOCK: RwLock<()> = RwLock::new(());

fn write_executable(path: &Path, content: impl AsRef<[u8]>, mode: u32) {
    let _guard = EXEC_LOCK.write().unwrap_or_else(|e| e.into_inner());
    fs::write(path, content).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

fn copy_executable(src: &Path, dst: &Path, mode: Option<u32>) {
    let _guard = EXEC_LOCK.write().unwrap_or_else(|e| e.into_inner());
    support::copy_binary(src, dst);
    if let Some(mode) = mode {
        fs::set_permissions(dst, fs::Permissions::from_mode(mode)).unwrap();
    }
}

fn spawn(cmd: &mut Command) -> std::process::Child {
    let _guard = EXEC_LOCK.read().unwrap_or_else(|e| e.into_inner());
    cmd.spawn().unwrap()
}

fn status(cmd: &mut Command) -> std::process::ExitStatus {
    spawn(cmd).wait().unwrap()
}

fn output(cmd: &mut Command) -> std::process::Output {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    spawn(cmd).wait_with_output().unwrap()
}

/// Catches regressions in CLI dispatch, signed browser install/update, ai-next staging, and tagless
/// update asking a registered service to install a staged release now.
#[test]
fn cli_help_and_signed_browser_install_update() {
    let help = output(Command::new(bin_nostreka_ai()).arg("--help"));
    assert!(help.status.success());
    assert!(String::from_utf8_lossy(&help.stdout).contains("Usage: nostreka-ai install"));

    let bad = output(Command::new(bin_nostreka_ai()).arg("unknown-subcommand"));
    assert_eq!(bad.status.code(), Some(2));

    let bad_install = output(Command::new(bin_nostreka_install()).arg("--bogus"));
    assert_eq!(bad_install.status.code(), Some(2));

    let tmp = support::temp_dir("nostreka-int-");
    let platform = sys::current_platform().unwrap();
    let pub_key = "-----BEGIN PUBLIC KEY-----\nTESTKEY1\n-----END PUBLIC KEY-----\n";

    let build_archive = |label: &str, build: u64, key: &str, real_ai: bool| {
        let stage = tmp.path().join(format!("stage-{label}"));
        let pkg_root = stage.join("nostreka-ai");
        let meta = serde_json::json!({ "build": build, "key": key }).to_string();
        stage_pkg(
            &pkg_root,
            &meta,
            &format!("inputs-{label}\n"),
            if real_ai {
                Some(bin_nostreka_ai())
            } else {
                None
            },
            false,
        );
        // Stub node inside installed package so tagless `nostreka-ai update` returns up-to-date.
        write_executable(
            &pkg_root.join("node"),
            "#!/bin/sh\necho up-to-date\n",
            0o755,
        );
        let archive = tmp.path().join(format!("nostreka-ai-{label}.tar.gz"));
        let status = status(
            Command::new("/usr/bin/tar")
                .args(["-czf"])
                .arg(&archive)
                .arg("-C")
                .arg(&stage)
                .arg("nostreka-ai"),
        );
        assert!(status.success());
        fs::remove_dir_all(&stage).unwrap();
        archive
    };

    let arc_100 = build_archive("b100", 100, pub_key, false);
    // macOS marks what the browser downloads, and tar passes the mark on.
    #[cfg(target_os = "macos")]
    assert!(
        status(
            Command::new("/usr/bin/xattr")
                .args(["-w", "com.apple.quarantine", "0081;00000000;Nostreka;"])
                .arg(&arc_100),
        )
        .success()
    );
    let arc_101 = build_archive("b101", 101, pub_key, true);
    let arc_102 = build_archive("b102", 102, pub_key, false);
    let arc_wrong_key = build_archive(
        "wrong-key",
        103,
        "-----BEGIN PUBLIC KEY-----\nOTHERKEY\n-----END PUBLIC KEY-----\n",
        false,
    );

    let client_dir = tmp.path().join("client");
    fs::create_dir_all(&client_dir).unwrap();
    let installer = client_dir.join("nostreka-install");
    copy_executable(bin_nostreka_install(), &installer, Some(0o755));
    fs::write(client_dir.join("platform"), platform).unwrap();
    fs::write(client_dir.join("nostreka-ai.pub.pem"), pub_key).unwrap();
    fs::write(client_dir.join("ai-release.mjs"), "// stub\n").unwrap();

    // Stub node script in client_dir that copies TEST_ARCHIVE and prints TEST_BUILD (or up-to-date).
    let node_stub = format!(
        "#!/bin/sh\nset -eu\n[ \"$1\" != --version ] || exit 0\ncmd=\"$2\"\ndir=\"$3\"\nmin=\"${{4:-0}}\"\nif [ \"$cmd\" = fetch ]; then\n  if [ \"$min\" -gt 0 ] && [ \"$TEST_BUILD\" -le \"$min\" ]; then\n    echo up-to-date\n    exit 0\n  fi\n  cp \"$TEST_ARCHIVE\" \"$dir/nostreka-ai-{platform}.tar.gz\"\n  echo \"$TEST_BUILD\"\n  exit 0\nfi\nexit 1\n"
    );
    write_executable(&client_dir.join("node"), node_stub, 0o755);

    let xdg = tmp.path().join("xdg");
    fs::create_dir_all(&xdg).unwrap();
    fs::set_permissions(&xdg, fs::Permissions::from_mode(0o700)).unwrap();

    // Mismatched signing key inside extracted archive must fail.
    let bad_key = output(
        Command::new(&installer)
            .env("XDG_DATA_HOME", &xdg)
            .env("TEST_ARCHIVE", &arc_wrong_key)
            .env("TEST_BUILD", "103"),
    );
    assert!(!bad_key.status.success());

    // Fresh signed install (build 100).
    let ok_install = output(
        Command::new(&installer)
            .env("XDG_DATA_HOME", &xdg)
            .env("TEST_ARCHIVE", &arc_100)
            .env("TEST_BUILD", "100"),
    );
    assert!(
        ok_install.status.success(),
        "install stderr: {}",
        String::from_utf8_lossy(&ok_install.stderr)
    );
    let installed_path = String::from_utf8_lossy(&ok_install.stdout)
        .trim()
        .to_string();
    assert!(installed_path.ends_with("/nostreka/ai/nostreka-ai"));
    assert!(Path::new(&installed_path).is_file());
    // Catches a host that waits for a Gatekeeper answer once the browser starts it.
    #[cfg(target_os = "macos")]
    {
        let marks = output(
            Command::new("/usr/bin/xattr")
                .arg("-r")
                .arg(fs::canonicalize(xdg.join("nostreka/ai")).unwrap()),
        );
        let marks = String::from_utf8_lossy(&marks.stdout).into_owned();
        assert!(!marks.contains("com.apple.quarantine"), "{marks}");
    }

    // Background --update when already on build 100 prints up-to-date.
    let up_to_date = output(
        Command::new(&installer)
            .arg("--update")
            .env("XDG_DATA_HOME", &xdg)
            .env("TEST_ARCHIVE", &arc_100)
            .env("TEST_BUILD", "100"),
    );
    assert!(up_to_date.status.success());
    assert_eq!(
        String::from_utf8_lossy(&up_to_date.stdout).trim(),
        "up-to-date"
    );

    // Background --update to build 101 flips ai symlink when unmanaged.
    let updated = output(
        Command::new(&installer)
            .arg("--update")
            .env("XDG_DATA_HOME", &xdg)
            .env("TEST_ARCHIVE", &arc_101)
            .env("TEST_BUILD", "101"),
    );
    assert!(
        updated.status.success(),
        "update stderr: {}",
        String::from_utf8_lossy(&updated.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&updated.stdout).trim(), "updated");
    assert_eq!(
        nostreka_host::install::metadata(&xdg.join("nostreka/ai"))
            .unwrap()
            .unwrap()
            .build,
        101
    );

    // Managed service (hosting.json present) stages build 102 into ai-next instead of flipping ai.
    fs::write(xdg.join("nostreka/hosting.json"), "{}\n").unwrap();
    let staged = output(
        Command::new(&installer)
            .arg("--update")
            .env("XDG_DATA_HOME", &xdg)
            .env("TEST_ARCHIVE", &arc_102)
            .env("TEST_BUILD", "102"),
    );
    assert!(
        staged.status.success(),
        "staged stderr: {}",
        String::from_utf8_lossy(&staged.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&staged.stdout).trim(), "staged");
    assert_eq!(
        nostreka_host::install::metadata(&xdg.join("nostreka/ai"))
            .unwrap()
            .unwrap()
            .build,
        101
    );
    assert_eq!(
        nostreka_host::install::metadata(&xdg.join("nostreka/ai-next"))
            .unwrap()
            .unwrap()
            .build,
        102
    );

    // Re-running --update sees pending ai-next build 102 and skips re-downloading.
    let staged_noop = output(
        Command::new(&installer)
            .arg("--update")
            .env("XDG_DATA_HOME", &xdg)
            .env("TEST_ARCHIVE", &arc_102)
            .env("TEST_BUILD", "102"),
    );
    assert!(staged_noop.status.success());
    assert_eq!(
        String::from_utf8_lossy(&staged_noop.stdout).trim(),
        "up-to-date"
    );

    // With build 102 staged, a tagless `nostreka-ai update` on a registered service asks
    // the service to install it now instead of after 30 minutes of uptime.
    let cli_upd = output(
        Command::new(&installed_path)
            .arg("update")
            .env("XDG_DATA_HOME", &xdg),
    );
    assert!(
        cli_upd.status.success(),
        "cli update stderr: {}",
        String::from_utf8_lossy(&cli_upd.stderr)
    );
    assert!(
        String::from_utf8_lossy(&cli_upd.stdout).contains("as soon as it holds the update slot")
    );
    assert!(
        nostreka_host::update::read(&xdg.join("nostreka"))
            .unwrap()
            .now
    );
}

/// Catches regressions in readiness HMAC verification, native browser framing (with browserProof),
/// --attach framing (without browserProof), and session revocation on pipe close.
#[test]
fn session_readiness_framing_and_revoke_on_close() {
    let tmp = support::temp_dir("nostreka-sess-");
    let home = tmp.path().join("host");
    let userdata = home.join("userdata");
    let project = tmp.path().join("project");
    fs::create_dir_all(&userdata).unwrap();
    fs::create_dir_all(&project).unwrap();
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&userdata, fs::Permissions::from_mode(0o700)).unwrap();

    let env_id = "env-test-1234";
    let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let pid = std::process::id() as i32;

    fs::write(userdata.join("environment-id"), format!("{env_id}\n")).unwrap();
    fs::write(
        userdata.join("server-runtime.json"),
        serde_json::json!({
            "origin": format!("http://127.0.0.1:{port}"),
            "pid": pid,
            "port": port,
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        home.join("service.json"),
        serde_json::json!({
            "port": port,
            "pid": pid,
            "secret": secret,
            "supervisor": null,
            "hostOnly": true,
            "tetOnly": false,
        })
        .to_string(),
    )
    .unwrap();

    // Fake seszat CLI that answers `auth session issue`.
    let fake_bin = tmp.path().join("seszat");
    write_executable(
        &fake_bin,
        r#"#!/bin/sh
echo '{"sessionId":"sess-1","token":"tok-1","expiresAt":"2099-01-01T00:00:00Z","scopes":["orchestration:read","orchestration:operate","preview:operate"]}'
"#,
        0o755,
    );

    let revoked = Arc::new(Mutex::new(Vec::<String>::new()));
    let revoked_srv = Arc::clone(&revoked);
    let secret_srv = secret.to_string();
    let server = thread::spawn(move || {
        // Handle 2 connections: (1) readiness + environment, (2) readiness + revoke
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            loop {
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                    break;
                }
                let path = req_line.split_whitespace().nth(1).unwrap_or("");
                let mut content_len = 0usize;
                loop {
                    let mut h = String::new();
                    if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" || h == "\n" {
                        break;
                    }
                    if let Some((k, v)) = h.split_once(':')
                        && k.eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; content_len];
                if content_len > 0 {
                    reader.read_exact(&mut body).unwrap();
                }

                let resp_body = if let Some(ch) =
                    path.strip_prefix("/.well-known/seszat/desktop-readiness?challenge=")
                {
                    sys::hmac_sha256_hex(
                        secret_srv.as_bytes(),
                        format!("t3-desktop-readiness:{ch}").as_bytes(),
                    )
                    .unwrap()
                } else if path == "/.well-known/seszat/environment" {
                    serde_json::json!({
                        "orchestrationProtocolVersion": 2,
                        "environmentId": env_id,
                    })
                    .to_string()
                } else if path == "/api/auth/clients/revoke" {
                    let v: Value = serde_json::from_slice(&body).unwrap();
                    revoked_srv
                        .lock()
                        .unwrap()
                        .push(v["sessionId"].as_str().unwrap().to_string());
                    "{}".to_string()
                } else {
                    "{}".to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                stream.write_all(resp.as_bytes()).unwrap();
                stream.flush().unwrap();
            }
        }
    });

    // Spawn native browser session mode (`--host-only` via pipes).
    let mut child = spawn(
        Command::new(bin_nostreka_ai())
            .args(["session", "--host-only"])
            .arg(&home)
            .arg(&fake_bin)
            .arg(&project)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    );

    let mut stdout = child.stdout.take().unwrap();
    let mut len_buf = [0u8; 4];
    stdout.read_exact(&mut len_buf).unwrap();
    let len = u32::from_ne_bytes(len_buf) as usize;
    let mut frame_buf = vec![0u8; len];
    stdout.read_exact(&mut frame_buf).unwrap();
    let frame: Value = serde_json::from_slice(&frame_buf).unwrap();

    assert_eq!(frame["environmentId"], env_id);
    assert_eq!(frame["access"], "tok-1");
    let expected_proof = sys::hmac_sha256_hex(secret.as_bytes(), b"browser:sess-1").unwrap();
    assert_eq!(frame["browserProof"], expected_proof);

    // Close stdin to signal browser disconnect; helper must close stdout and revoke sess-1.
    drop(child.stdin.take());
    let mut rest = Vec::new();
    stdout.read_to_end(&mut rest).unwrap();
    assert!(rest.is_empty());
    let status = child.wait().unwrap();
    assert!(status.success());

    server.join().unwrap();
    assert_eq!(*revoked.lock().unwrap(), vec!["sess-1".to_string()]);
}

fn stage_pkg(dest: &Path, release_json: &str, inputs: &str, ai_bin: Option<&Path>, legacy: bool) {
    for rel in [
        "tet",
        "shared",
        "connect",
        "node_modules/@seszat/server/dist",
        "node_modules/@seszat/sdk/dist",
    ] {
        fs::create_dir_all(dest.join(rel)).unwrap();
    }
    if let Some(bin) = ai_bin {
        copy_executable(bin, &dest.join("nostreka-ai"), None);
    } else {
        write_executable(&dest.join("nostreka-ai"), "#!/bin/sh\nexit 0\n", 0o755);
    }
    for exe in ["node", "ntsk", "seszat"] {
        write_executable(&dest.join(exe), "#!/bin/sh\nexit 0\n", 0o755);
    }
    for file in [
        "tet/main.mjs",
        "tet/tasks.mjs",
        "tet/library-main.mjs",
        "shared/library-store.mjs",
        "shared/owner-library.mjs",
        "shared/providers.mjs",
        "ai-release.mjs",
        "connect/listener.mjs",
        "connect/worker.mjs",
        "connect/move.mjs",
        "connect/pair.mjs",
        "node_modules/@seszat/server/dist/bin.mjs",
        "node_modules/@seszat/sdk/dist/index.js",
    ] {
        fs::write(dest.join(file), "// stub\n").unwrap();
    }
    if legacy {
        for py in ["install.py", "service.py", "local-session.py"] {
            fs::write(dest.join(py), "# legacy\n").unwrap();
        }
    }
    fs::write(dest.join("platform"), sys::current_platform().unwrap()).unwrap();
    fs::write(dest.join("inputs.sha256"), inputs).unwrap();
    fs::write(dest.join("release.json"), release_json).unwrap();
}

/// Arm `release` as the supervisor's update cycle does once it holds the update slot.
fn arm(base: &Path, release: &str) {
    let mut record = nostreka_host::update::read(base).unwrap();
    record.armed = Some(release.to_string());
    record.attempts = 0;
    fs::write(
        base.join("update.json"),
        serde_json::to_string(&record).unwrap(),
    )
    .unwrap();
}

fn wait_exit(child: &mut std::process::Child, limit: Duration) -> std::process::ExitStatus {
    let deadline = Instant::now() + limit;
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        assert!(Instant::now() < deadline, "process did not exit");
        thread::sleep(Duration::from_millis(50));
    }
}

/// Catches a registered service killing an engine that needs more than 30 seconds to become
/// ready (a long migration), and a stop request during such a startup no longer stopping it.
#[test]
fn registered_service_waits_for_slow_engine() {
    let tmp = support::temp_dir("nostreka-slow-");
    let xdg = tmp.path().join("xdg");
    let base = xdg.join("nostreka");
    let home = base.join("host");
    let userdata = home.join("userdata");
    let project = base.join("Conversations");
    for d in [&xdg, &base, &home, &userdata, &project] {
        fs::create_dir_all(d).unwrap();
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let env_id = "env-slow-1";
    fs::write(userdata.join("environment-id"), format!("{env_id}\n")).unwrap();
    rusqlite::Connection::open(userdata.join("state.sqlite"))
        .unwrap()
        .execute_batch("PRAGMA application_id = 0x535A5431;")
        .unwrap();

    let release = base.join("ai-slow");
    stage_pkg(&release, "null", "islow\n", Some(bin_nostreka_ai()), false);
    std::os::unix::fs::symlink("ai-slow", base.join("ai")).unwrap();
    // A fake engine that answers readiness only after 31 seconds.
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
  setTimeout(() => http.createServer((req, res) => {{
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/.well-known/seszat/desktop-readiness") {{
      const proof = "t3-desktop-readiness:" + url.searchParams.get("challenge");
      res.end(crypto.createHmac("sha256", secret).update(proof).digest("hex"));
    }} else {{
      res.end(JSON.stringify({{ orchestrationProtocolVersion: 2, environmentId: "{env_id}" }}));
    }}
  }}).listen(port, "127.0.0.1", () => fs.writeFileSync(runtime, JSON.stringify(
    {{ origin: `http://127.0.0.1:${{port}}`, pid: process.pid, port }}))), 46000);
}});
"#
        ),
        0o755,
    );
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    fs::write(
        base.join("hosting.json"),
        serde_json::json!({
            "home": home.to_string_lossy(),
            "project": project.to_string_lossy(),
            "role": "agent",
            "port": port,
            "environmentId": env_id,
            "operator": home.to_string_lossy(),
            "env": {}
        })
        .to_string(),
    )
    .unwrap();
    let service = || {
        spawn(
            Command::new(base.join("ai/nostreka-ai"))
                .arg("service-run")
                .stdout(Stdio::piped())
                .stderr(Stdio::null()),
        )
    };
    let stop = |child: &std::process::Child| unsafe {
        libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
    };

    let mut starting = service();
    thread::sleep(Duration::from_secs(2));
    stop(&starting);
    wait_exit(&mut starting, Duration::from_secs(15));

    let started = Instant::now();
    let mut running = service();
    let mut line = String::new();
    if cfg!(target_os = "macos") {
        // launchd would discard the output, so the service writes its own log.
        while !line.contains("ready at") && started.elapsed() < Duration::from_secs(90) {
            thread::sleep(Duration::from_millis(200));
            line = fs::read_to_string(base.join("supervisor.log")).unwrap_or_default();
        }
    } else {
        BufReader::new(running.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
    }
    assert!(line.contains("Nostreka host ready at"), "{line:?}");
    assert!(started.elapsed() > Duration::from_secs(45));
    stop(&running);
    assert!(wait_exit(&mut running, Duration::from_secs(15)).success());
}

/// Catches regressions in the one-time legacy signed upgrade, a storage host that needs an engine
/// database to start, a reboot during an update attempt counting as a failure, an armed release
/// that cannot start or breaks the host's identity blocking its rollback, and a newer staged
/// release erasing the failure of the armed one.
#[test]
fn legacy_upgrade_and_armed_release_attempts() {
    let tmp = support::temp_dir("nostreka-upg-");
    let xdg = tmp.path().join("xdg");
    let base = xdg.join("nostreka");
    let home = base.join("host");
    let userdata = home.join("userdata");
    let project = base.join("Conversations");
    for d in [&xdg, &base, &home, &userdata, &project] {
        fs::create_dir_all(d).unwrap();
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    // A storage host has its identity and no engine database.
    let env_id = "env-upg-1";
    fs::write(userdata.join("environment-id"), format!("{env_id}\n")).unwrap();

    // 1. Legacy signed 0.1a6 (build 87) rejects unsigned/older direct install, accepts newer same-key,
    //    then re-enforces update-only on Rust.
    let key = "-----BEGIN PUBLIC KEY-----\nK1\n-----END PUBLIC KEY-----\n";
    let m87 = serde_json::json!({ "build": 87, "key": key }).to_string();
    let m95 = serde_json::json!({ "build": 95, "key": key }).to_string();
    let m96 = serde_json::json!({ "build": 96, "key": key }).to_string();
    let m97 = serde_json::json!({ "build": 97, "key": key }).to_string();
    let m98 = serde_json::json!({ "build": 98, "key": key }).to_string();

    let place = |meta: &str, inp: &str, ai: Option<&Path>, legacy: bool| {
        let s = sys::create_temp_dir(&base, ".s-").unwrap();
        let d = s.path().join("p");
        stage_pkg(&d, meta, inp, ai, legacy);
        let name = format!("ai-{}", &nostreka_host::install::digest(&d).unwrap()[..16]);
        fs::rename(&d, base.join(&name)).unwrap();
        name
    };
    let old68 = place(&m87, "i68\n", None, true);
    let cur87 = place(&m87, "i87\n", None, true);
    let decoy = base.join("ai-aaaaaaaaaaaaaaaa");
    fs::create_dir_all(&decoy).unwrap();
    std::os::unix::fs::symlink(&cur87, base.join("ai")).unwrap();

    let pkg_dev = tmp.path().join("dev");
    let pkg_95 = tmp.path().join("r95");
    let pkg_96 = tmp.path().join("r96");
    stage_pkg(&pkg_dev, "null", "idev\n", Some(bin_nostreka_ai()), false);
    stage_pkg(&pkg_95, &m95, "i95\n", Some(bin_nostreka_ai()), false);
    stage_pkg(&pkg_96, &m96, "i96\n", Some(bin_nostreka_ai()), false);

    let bin_dir = tmp.path().join("bin");
    assert!(
        !status(
            Command::new(pkg_dev.join("nostreka-ai"))
                .arg("install")
                .env("XDG_DATA_HOME", &xdg)
                .env("NOSTREKA_BIN_DIR", &bin_dir),
        )
        .success()
    );
    let ok = output(
        Command::new(pkg_95.join("nostreka-ai"))
            .arg("install")
            .env("XDG_DATA_HOME", &xdg)
            .env("NOSTREKA_BIN_DIR", &bin_dir),
    );
    assert!(
        ok.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&ok.stderr)
    );
    let canonical_base = fs::canonicalize(&base).unwrap();
    assert_eq!(
        fs::read_link(bin_dir.join("nostreka-ai")).unwrap(),
        canonical_base.join("ai/nostreka-ai")
    );
    assert_eq!(
        fs::read_link(bin_dir.join("ntsk")).unwrap(),
        canonical_base.join("ai/ntsk")
    );
    let cur95 = format!(
        "ai-{}",
        &nostreka_host::install::digest(&pkg_95).unwrap()[..16]
    );
    assert_eq!(fs::read_link(base.join("ai")).unwrap(), Path::new(&cur95));
    assert!(base.join(&cur87).exists() && !base.join(&old68).exists() && decoy.exists());
    assert!(
        !status(
            Command::new(pkg_96.join("nostreka-ai"))
                .arg("install")
                .env("XDG_DATA_HOME", &xdg)
                .env("NOSTREKA_BIN_DIR", &bin_dir),
        )
        .success()
    );

    // 2. Every start runs the known-good build 95 first. A clean stop of the armed
    //    release, like a reboot, gives its attempt back.
    fs::write(
        base.join("hosting.json"),
        serde_json::json!({
            "home": home.to_string_lossy(),
            "project": project.to_string_lossy(),
            "role": "storage",
            "port": 0,
            "environmentId": env_id,
            "operator": home.to_string_lossy(),
            "env": {}
        })
        .to_string(),
    )
    .unwrap();
    // Updaters stage a release as `ai-next`. The update cycle arms it.
    let stage = |release: &str| {
        let _ = fs::remove_file(base.join("ai-next"));
        std::os::unix::fs::symlink(release, base.join("ai-next")).unwrap();
        arm(&base, release);
    };
    let record = || nostreka_host::update::read(&base).unwrap();
    let service = || {
        let mut cmd = Command::new(base.join("ai/nostreka-ai"));
        cmd.arg("service-run").stderr(Stdio::null());
        cmd
    };
    let up97 = place(&m97, "i97\n", Some(bin_nostreka_ai()), false);
    write_executable(
        &base.join(&up97).join("node"),
        "#!/bin/sh\nexec sleep 30\n",
        0o755,
    );
    stage(&up97);
    let mut armed = spawn(&mut service());
    let pid = armed.id().to_string();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !status(
        Command::new("pgrep")
            .args(["-P", &pid])
            .stdout(Stdio::null()),
    )
    .success()
    {
        assert!(Instant::now() < deadline, "the armed release did not start");
        thread::sleep(Duration::from_millis(50));
    }
    unsafe { libc::kill(armed.id() as libc::pid_t, libc::SIGTERM) };
    assert!(wait_exit(&mut armed, Duration::from_secs(15)).success());
    assert_eq!(record().armed.as_deref(), Some(up97.as_str()));
    assert_eq!(record().attempts, 0);

    // 3. An armed build 96 that cannot start and leaves the host identity broken still
    //    uses up its three attempts. A build 98 armed meanwhile replaces it only after
    //    build 96 is recorded as failed.
    let marker = tmp.path().join("exec.txt");
    let nxt_stub = tmp.path().join("nxt-bin");
    write_executable(
        &nxt_stub,
        format!(
            "#!/bin/sh\necho \"$*\" >> \"{}\"\necho other > \"{}\"\nexit 1\n",
            marker.display(),
            userdata.join("environment-id").display()
        ),
        0o755,
    );
    let nxt96 = place(&m96, "i96\n", Some(&nxt_stub), false);
    stage(&nxt96);
    for attempt in 1..=3 {
        assert!(!status(&mut service()).success());
        assert_eq!(record().attempts, attempt);
    }
    fs::write(userdata.join("environment-id"), format!("{env_id}\n")).unwrap();
    let up98 = place(&m98, "i98\n", Some(bin_nostreka_ai()), false);
    let _ = fs::remove_file(base.join("ai-next"));
    std::os::unix::fs::symlink(&up98, base.join("ai-next")).unwrap();
    let next = output(service().stderr(Stdio::piped()));
    assert!(
        next.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&next.stderr)
    );
    assert_eq!(record().failed, [96]);
    assert!(record().armed.is_none());
    assert_eq!(
        fs::read_to_string(&marker).unwrap(),
        "service-run\n".repeat(3)
    );
    assert_eq!(fs::read_link(base.join("ai")).unwrap(), Path::new(&cur95));
    assert!(decoy.exists());
}

/// Catches a migrating release whose failed attempts leave the known-good release on its
/// migrated database, a restore that reapplies the failed release's WAL or rolls back the
/// Connect directory, and an engine database copy for a release without a migration.
#[test]
fn failed_migrating_release_restores_its_database_copies() {
    let tmp = support::temp_dir("nostreka-copy-");
    let base = tmp.path().join("xdg/nostreka");
    let home = base.join("host");
    let userdata = home.join("userdata");
    let secrets = userdata.join("secrets");
    let tet = secrets.join("tet");
    for d in [&base, &home, &userdata, &secrets, &tet] {
        fs::create_dir_all(d).unwrap();
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(userdata.join("environment-id"), "env-copy\n").unwrap();
    let engine = userdata.join("state.sqlite");
    let migrated = tmp.path().join("migrated.sqlite");
    let tet_db = tet.join("tet.sqlite");
    let fleet = secrets.join("connect.json.fleet.sqlite");
    let database = |path: &Path, head: i64, value: &str| {
        let db = rusqlite::Connection::open(path).unwrap();
        db.execute_batch(
            "PRAGMA application_id = 0x535A5431;
             CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT);
             CREATE TABLE note (value TEXT);",
        )
        .unwrap();
        for id in 1..=head {
            db.execute("INSERT INTO effect_sql_migrations VALUES (?1, 'm')", [id])
                .unwrap();
        }
        db.execute("INSERT INTO note VALUES (?1)", [value]).unwrap();
    };
    database(&engine, 5, "known-good");
    database(&migrated, 6, "migrated");
    database(&tet_db, 0, "known-good");
    fs::write(&fleet, "granted").unwrap();
    let read = |path: &Path| -> (i64, String) {
        let db = rusqlite::Connection::open(path).unwrap();
        db.query_row(
            "SELECT (SELECT max(migration_id) FROM effect_sql_migrations), value FROM note",
            [],
            |row| Ok((row.get::<_, Option<i64>>(0)?.unwrap_or(0), row.get(1)?)),
        )
        .unwrap()
    };
    let copy = |path: &Path| PathBuf::from(format!("{}.update-copy", path.display()));

    let key = "-----BEGIN PUBLIC KEY-----\nK1\n-----END PUBLIC KEY-----\n";
    let place = |build: u64, head: u64, ai: &Path| {
        let meta = serde_json::json!({ "build": build, "key": key, "migrationHead": head });
        let s = sys::create_temp_dir(&base, ".s-").unwrap();
        let d = s.path().join("p");
        stage_pkg(
            &d,
            &meta.to_string(),
            &format!("i{build}\n"),
            Some(ai),
            false,
        );
        let name = format!("ai-{}", &nostreka_host::install::digest(&d).unwrap()[..16]);
        fs::rename(&d, base.join(&name)).unwrap();
        name
    };
    let good = place(95, 5, bin_nostreka_ai());
    std::os::unix::fs::symlink(&good, base.join("ai")).unwrap();
    fs::write(
        base.join("hosting.json"),
        serde_json::json!({
            "home": home, "project": home, "role": "storage", "port": 0,
            "environmentId": "env-copy", "operator": home, "env": {}
        })
        .to_string(),
    )
    .unwrap();
    let stage = |release: &str| {
        let _ = fs::remove_file(base.join("ai-next"));
        std::os::unix::fs::symlink(release, base.join("ai-next")).unwrap();
        arm(&base, release);
    };
    let service = || {
        status(
            Command::new(base.join("ai/nostreka-ai"))
                .arg("service-run")
                .stderr(Stdio::null()),
        )
        .success()
    };

    // A release without a higher migration head copies only the small databases.
    let crash = tmp.path().join("crash");
    write_executable(&crash, "#!/bin/sh\nexit 1\n", 0o755);
    stage(&place(96, 5, &crash));
    assert!(!service());
    assert!(!copy(&engine).exists() && copy(&tet_db).exists());

    // A migrating release staged in its place keeps those copies and adds the engine's.
    // Each attempt migrates the engine database, changes Tet and revokes a Connect grant.
    let migrate = tmp.path().join("migrate");
    write_executable(
        &migrate,
        format!(
            "#!/bin/sh\ncp '{m}' '{e}'\n: > '{e}-wal'\ncp '{m}' '{t}'\necho revoked > '{f}'\nexit 1\n",
            m = migrated.display(),
            e = engine.display(),
            t = tet_db.display(),
            f = fleet.display()
        ),
        0o755,
    );
    stage(&place(97, 6, &migrate));
    for _ in 0..3 {
        assert!(!service());
        assert!(copy(&engine).exists() && copy(&tet_db).exists());
    }
    assert_eq!(read(&engine), (6, "migrated".to_string()));

    // After three unclean attempts the known-good release starts on its own databases.
    assert!(service());
    assert_eq!(read(&engine), (5, "known-good".to_string()));
    assert_eq!(read(&tet_db), (0, "known-good".to_string()));
    assert!(!PathBuf::from(format!("{}-wal", engine.display())).exists());
    assert!(!copy(&engine).exists() && !copy(&tet_db).exists());
    assert_eq!(fs::read_to_string(&fleet).unwrap(), "revoked\n");
    let record = nostreka_host::update::read(&base).unwrap();
    assert!(record.armed.is_none() && record.failed == [97]);
}

/// Catches a rollback that leaves the broken release armed or installed, skips restoring the
/// engine database copy, keeps the failed release's WAL, or forgets to record the failure.
#[test]
fn rollback_disarms_or_switches_back_and_records_the_failure() {
    let tmp = support::temp_dir("nostreka-rollback-");
    let base = fs::canonicalize(tmp.path()).unwrap().join("nostreka");
    let home = base.join("host");
    let userdata = home.join("userdata");
    fs::create_dir_all(&userdata).unwrap();
    let key = "-----BEGIN PUBLIC KEY-----\nK1\n-----END PUBLIC KEY-----\n";
    let place = |build: u64, head: u64| {
        let meta = serde_json::json!({ "build": build, "key": key, "migrationHead": head });
        let s = sys::create_temp_dir(&base, ".s-").unwrap();
        let d = s.path().join("p");
        stage_pkg(&d, &meta.to_string(), &format!("i{build}\n"), None, false);
        let name = format!("ai-{}", &nostreka_host::install::digest(&d).unwrap()[..16]);
        fs::rename(&d, base.join(&name)).unwrap();
        name
    };
    let point = |link: &str, release: &str| {
        let _ = fs::remove_file(base.join(link));
        std::os::unix::fs::symlink(release, base.join(link)).unwrap();
    };
    let config: nostreka_host::session::ManagedConfig = serde_json::from_value(serde_json::json!({
        "home": home, "project": home, "role": "agent", "port": 0,
        "environmentId": "env", "operator": home,
    }))
    .unwrap();
    let record = || nostreka_host::update::read(&base).unwrap();
    let good = place(95, 5);
    let broken = place(96, 6);
    let engine = userdata.join("state.sqlite");
    let wal = userdata.join("state.sqlite-wal");

    // An armed release in its attempts: disarm it and restore the engine database copy.
    point("ai", &good);
    point("ai-next", &broken);
    fs::write(&engine, "migrated").unwrap();
    fs::write(&wal, "new").unwrap();
    fs::write(userdata.join("state.sqlite.update-copy"), "known-good").unwrap();
    fs::write(
        base.join("update.json"),
        serde_json::json!({ "armed": broken, "attempts": 2 }).to_string(),
    )
    .unwrap();
    let report = nostreka_host::update::roll_back(&base, &config).unwrap();
    assert!(report.contains("Disarmed build 96"), "{report}");
    assert_eq!(fs::read_to_string(&engine).unwrap(), "known-good");
    assert!(!wal.exists());
    assert!(record().armed.is_none() && record().failed == [96]);
    assert_eq!(fs::read_link(base.join("ai")).unwrap(), Path::new(&good));

    // A confirmed migrating release: switch back to `ai-prev` and warn about the schema.
    let _ = fs::remove_file(base.join("ai-next"));
    let confirmed = place(97, 7);
    point("ai", &confirmed);
    point("ai-prev", &good);
    let report = nostreka_host::update::roll_back(&base, &config).unwrap();
    assert!(
        report.contains("from build 97 to build 95") && report.contains("Warning"),
        "{report}"
    );
    assert_eq!(fs::read_link(base.join("ai")).unwrap(), Path::new(&good));
    assert!(fs::symlink_metadata(base.join("ai-prev")).is_err());
    assert_eq!(record().failed, [96, 97]);

    // Nothing armed and no previous release: nothing changes.
    assert!(nostreka_host::update::roll_back(&base, &config).is_err());
    assert_eq!(fs::read_link(base.join("ai")).unwrap(), Path::new(&good));
}

/// Catches lost overrides, shell expansion, unsafe symlink targets and a missing `nostreka-ai mcp` path when starting an engine.
#[test]
fn engine_reads_trusted_agent_env_at_start() {
    let tmp = support::temp_dir("nostreka-env-");
    let root = tmp.path();
    let base = root.join("nostreka");
    fs::create_dir(&base).unwrap();
    copy_executable(bin_nostreka_ai(), &root.join("nostreka-ai"), None);
    let engine = root.join("seszat");
    write_executable(
        &engine,
        r#"#!/bin/sh
cat >/dev/null
test "$SESZAT_PRIVATE_CONTEXT_KIND" = tet || exit 1
test -z "${NTSK_AUTH_TOKEN+x}${T3CODE_TEST+x}${SESZAT_PERSONAL_THREADS_DB+x}${SESZAT_MAINTENANCE_SOCKET+x}" || exit 1
test -z "${NOSTREKA_TASKS_TOKEN+x}${NOSTREKA_DOCUMENTS_MCP_TOKEN+x}${NOSTREKA_TET_LISTEN+x}" || exit 1
test "$NOSTREKA_MCP_COMMAND" = "$(dirname "$0")/nostreka-ai" || exit 1
printf '%s\n' "$GIT_SSH_COMMAND" "$NOSTREKA_AGENT_SESSION" "$NTSK_AUTHOR" > observed
"#,
        0o700,
    );
    let run = || {
        let output = output(
            Command::new(root.join("nostreka-ai"))
                .args(["serve", "--host-only"])
                .arg(root)
                .env("XDG_DATA_HOME", root)
                .env("NOSTREKA_HOME", base.join("host"))
                .env("GIT_SSH_COMMAND", "inherited")
                .env("NOSTREKA_TASKS_TOKEN", "fixture")
                .env("NOSTREKA_DOCUMENTS_MCP_TOKEN", "fixture")
                .env("NOSTREKA_TET_LISTEN", "127.0.0.1:4823")
                .env("SESZAT_MAINTENANCE_SOCKET", "/run/seszat-process-preview.sock")
                .env_remove("NOSTREKA_AGENT_SESSION")
                .env("NTSK_AUTHOR", "caller"),
        );
        let observed = fs::read_to_string(root.join("observed")).unwrap();
        fs::remove_file(root.join("observed")).unwrap();
        (observed, String::from_utf8(output.stderr).unwrap())
    };
    let (observed, log) = run();
    assert_eq!(observed, "inherited\n\n\n");
    assert!(!log.contains("agent.env"));

    let payload = root.join("payload");
    fs::write(
        &payload,
        "# comment\n\nGIT_SSH_COMMAND=\"$HOME\" a=b # x \ninvalid\nNOSTREKA_AGENT_SESSION=1\n\
         SESZAT_PRIVATE_CONTEXT_KIND=other\nSESZAT_PERSONAL_THREADS_DB=other\nSESZAT_MAINTENANCE_SOCKET=/tmp/other.sock\nT3CODE_TEST=other\n\
         NTSK_AUTHOR=agent\nNTSK_AUTH_TOKEN=unused\n",
    )
    .unwrap();
    fs::set_permissions(&payload, fs::Permissions::from_mode(0o600)).unwrap();
    std::os::unix::fs::symlink(&payload, base.join("agent.env")).unwrap();
    let (observed, log) = run();
    assert_eq!(observed, "\"$HOME\" a=b # x \n1\nagent\n");
    assert!(log.contains("agent.env:4:"));

    fs::set_permissions(&payload, fs::Permissions::from_mode(0o620)).unwrap();
    let (observed, log) = run();
    assert_eq!(observed, "inherited\n\n\n");
    assert!(log.contains("agent.env") && log.contains("writable"));
}

/// Catches `service-run` stripping the operator-configured maintenance socket before starting Seszat,
/// or letting `agent.env` override it.
#[test]
fn service_run_forwards_maintenance_socket_to_engine() {
    let tmp = support::temp_dir("nostreka-maint-sock-");
    let root = tmp.path();
    let base = root.join("nostreka");
    let home = base.join("host");
    let userdata = home.join("userdata");
    let project = base.join("Conversations");
    for d in [&base, &home, &userdata, &project] {
        fs::create_dir_all(d).unwrap();
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let env_id = "11111111-1111-4111-8111-111111111111";
    fs::write(userdata.join("environment-id"), format!("{env_id}\n")).unwrap();
    rusqlite::Connection::open(userdata.join("state.sqlite"))
        .unwrap()
        .execute_batch("PRAGMA application_id = 0x535A5431;")
        .unwrap();
    let release = base.join("ai-test");
    stage_pkg(&release, "null", "itest\n", Some(bin_nostreka_ai()), false);
    std::os::unix::fs::symlink("ai-test", base.join("ai")).unwrap();
    let observed_path = root.join("observed");
    write_executable(
        &release.join("seszat"),
        &format!(
            "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n%s\\n' \"$SESZAT_MAINTENANCE_SOCKET\" \"$T3CODE_TEST\" > {}\nexit 1\n",
            observed_path.display()
        ),
        0o700,
    );
    let agent_env = base.join("agent.env");
    fs::write(&agent_env, "SESZAT_MAINTENANCE_SOCKET=/tmp/from-agent-env.sock\n").unwrap();
    fs::set_permissions(&agent_env, fs::Permissions::from_mode(0o600)).unwrap();
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    fs::write(
        base.join("hosting.json"),
        serde_json::json!({
            "home": home.to_string_lossy(),
            "project": project.to_string_lossy(),
            "role": "agent",
            "port": port,
            "environmentId": env_id,
            "operator": home.to_string_lossy(),
            "env": {}
        })
        .to_string(),
    )
    .unwrap();

    let status = Command::new(base.join("ai/nostreka-ai"))
        .arg("service-run")
        .env("SESZAT_MAINTENANCE_SOCKET", "/run/seszat-process-preview.sock")
        .env("T3CODE_TEST", "strip-me")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(!status.success());
    let observed = fs::read_to_string(&observed_path).unwrap();
    assert_eq!(observed, "/run/seszat-process-preview.sock\n\n");
}

/// Catches an install that blames the network, or goes on to register a service that cannot
/// start, on a computer without the library the bundled Node needs.
#[test]
fn missing_libatomic_is_named_before_anything_is_installed() {
    let tmp = support::temp_dir("nostreka-libs-");
    let pkg = tmp.path().join("pkg");
    stage_pkg(&pkg, "null", "i1\n", Some(bin_nostreka_ai()), false);
    copy_executable(bin_nostreka_install(), &pkg.join("nostreka-install"), None);
    write_executable(
        &pkg.join("node"),
        "#!/bin/sh\necho 'node: error while loading shared libraries: libatomic.so.1: cannot open shared object file' >&2\nexit 127\n",
        0o755,
    );
    let xdg = tmp.path().join("xdg");
    for (bin, args, code) in [
        ("nostreka-ai", &["install"][..], 1),
        ("nostreka-ai", &["setup", "--role", "agent"][..], 1),
        ("nostreka-install", &[][..], 3),
    ] {
        let out = output(
            Command::new(pkg.join(bin))
                .args(args)
                .env("XDG_DATA_HOME", &xdg)
                .env("NOSTREKA_BIN_DIR", tmp.path().join("bin")),
        );
        assert_eq!(out.status.code(), Some(code), "{bin} {args:?}");
        assert!(String::from_utf8_lossy(&out.stderr).contains("apt install libatomic1"));
    }
    assert!(!xdg.join("nostreka/ai").exists() && !xdg.join("nostreka/hosting.json").exists());
}

/// Catches a Connect listener (which fetches Rules & Skills Git sources) started without the
/// variables from `agent.env`, or with a file value overriding the host's own settings.
#[test]
fn connect_listener_reads_agent_env() {
    let tmp = support::temp_dir("nostreka-listen-env-");
    let root = tmp.path();
    let home = root.join("host");
    let userdata = home.join("userdata");
    let bin = root.join("bin");
    fs::create_dir_all(userdata.join("secrets")).unwrap();
    fs::create_dir_all(root.join("nostreka")).unwrap();
    fs::create_dir(&bin).unwrap();
    for dir in [&home, &userdata] {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(userdata.join("secrets/connect.json"), "{}").unwrap();

    // An engine that is already running, so the session only starts the listener.
    let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = server.local_addr().unwrap().port();
    let pid = std::process::id();
    fs::write(userdata.join("environment-id"), "env\n").unwrap();
    let runtime = serde_json::json!({ "origin": format!("http://127.0.0.1:{port}"), "pid": pid });
    fs::write(userdata.join("server-runtime.json"), runtime.to_string()).unwrap();
    let state = serde_json::json!({ "port": port, "pid": pid, "secret": secret, "hostOnly": true, "tetOnly": false });
    fs::write(home.join("service.json"), state.to_string()).unwrap();
    thread::spawn(move || {
        let (stream, _) = server.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut stream = stream;
        for _ in 0..2 {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let path = line.split_whitespace().nth(1).unwrap().to_string();
            while line != "\r\n" {
                line.clear();
                reader.read_line(&mut line).unwrap();
            }
            let body = match path.split_once("challenge=") {
                Some((_, ch)) => sys::hmac_sha256_hex(
                    secret.as_bytes(),
                    format!("t3-desktop-readiness:{ch}").as_bytes(),
                )
                .unwrap(),
                None => r#"{"orchestrationProtocolVersion":2,"environmentId":"env"}"#.to_string(),
            };
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });

    let listener = bin.join("nostreka-ai");
    write_executable(
        &listener,
        format!(
            "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$GIT_SSH_COMMAND\" \"${{NOSTREKA_TET_OPENAI_KEY-unset}}\" \"$NOSTREKA_HOME\" > {0}.tmp && mv {0}.tmp {0}\n",
            root.join("observed").display()
        ),
        0o700,
    );
    let agent_env = root.join("nostreka/agent.env");
    fs::write(
        &agent_env,
        "GIT_SSH_COMMAND=agent-ssh\nNOSTREKA_TET_OPENAI_KEY=key\nNOSTREKA_HOME=other\n",
    )
    .unwrap();
    fs::set_permissions(&agent_env, fs::Permissions::from_mode(0o600)).unwrap();

    let output = output(
        Command::new(bin_nostreka_ai())
            .args(["session", "--headless", "--host-only"])
            .arg(&home)
            .arg(bin.join("seszat"))
            .arg(root)
            .env("XDG_DATA_HOME", root)
            .env("NOSTREKA_HOME", &home)
            .env("GIT_SSH_COMMAND", "inherited"),
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    let observed = loop {
        if let Ok(observed) = fs::read_to_string(root.join("observed")) {
            break observed;
        }
        assert!(Instant::now() < deadline, "listener did not start");
        thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(observed, format!("agent-ssh|unset|{}\n", home.display()));
}

/// A minimal Connect for the update slot: `POST /v1/status` and `POST /v1/updates`.
#[derive(Default)]
struct FakeConnect {
    slot: bool,
    other: bool,
    holder: Option<u64>,
    failed: Vec<u64>,
    log: Vec<String>,
}

fn serve_connect(state: Arc<Mutex<FakeConnect>>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
            let mut length = 0;
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                    break;
                }
                if let Some((name, value)) = header.split_once(':')
                    && name.eq_ignore_ascii_case("content-length")
                {
                    length = value.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let mut fake = state.lock().unwrap();
            let (code, reply) = if path == "/v1/status" {
                let updates = serde_json::json!({
                    "busy": fake.other || fake.holder.is_some(),
                    "failedBuilds": fake.failed,
                });
                (
                    200,
                    if fake.slot {
                        serde_json::json!({ "updates": updates })
                    } else {
                        serde_json::json!({})
                    },
                )
            } else {
                let build = body["build"].as_u64().unwrap();
                let op = body["op"].as_str().unwrap().to_string();
                fake.log.push(format!("{op} {build}"));
                let ok = match op.as_str() {
                    "take" => {
                        !fake.other
                            && !fake.failed.contains(&build)
                            && fake.holder.is_none_or(|held| held == build)
                            && {
                                fake.holder = Some(build);
                                true
                            }
                    }
                    _ if fake.holder == Some(build) => {
                        if op == "fail" {
                            fake.failed.push(build);
                        }
                        fake.holder = None;
                        true
                    }
                    _ => false,
                };
                (if ok { 204 } else { 409 }, Value::Null)
            };
            let text = if reply.is_null() {
                String::new()
            } else {
                reply.to_string()
            };
            let response = format!(
                "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                text.len()
            );
            let _ = stream.write_all(response.as_bytes());
        }
    });
    port
}

/// Catches a paired host that arms a release without holding the account's update slot
/// (Connect without slot support, or another host holding it), one that does not take the
/// free slot and restart into the release, and a failure report that is lost instead of
/// being delivered once Connect can record it.
#[test]
fn update_cycle_waits_for_the_slot_and_reports_failures() {
    let tmp = support::temp_dir("nostreka-slot-");
    let base = fs::canonicalize(tmp.path()).unwrap().join("nostreka");
    let home = base.join("host");
    let secrets = home.join("userdata/secrets");
    for d in [&base, &home, &home.join("userdata"), &secrets] {
        fs::create_dir_all(d).unwrap();
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(home.join("userdata/environment-id"), "env-slot\n").unwrap();
    let key = "-----BEGIN PUBLIC KEY-----\nK1\n-----END PUBLIC KEY-----\n";
    let place = |build: u64| {
        let meta = serde_json::json!({ "build": build, "key": key });
        let s = sys::create_temp_dir(&base, ".s-").unwrap();
        let d = s.path().join("p");
        stage_pkg(
            &d,
            &meta.to_string(),
            &format!("i{build}\n"),
            Some(bin_nostreka_ai()),
            false,
        );
        // The feed has nothing newer. The storage process runs until the supervisor stops it.
        write_executable(
            &d.join("node"),
            "#!/bin/sh\n[ \"$2\" = download ] && echo up-to-date && exit 0\nexec sleep 30\n",
            0o755,
        );
        let name = format!("ai-{}", &nostreka_host::install::digest(&d).unwrap()[..16]);
        fs::rename(&d, base.join(&name)).unwrap();
        name
    };
    std::os::unix::fs::symlink(place(95), base.join("ai")).unwrap();
    let staged = place(96);
    std::os::unix::fs::symlink(&staged, base.join("ai-next")).unwrap();
    fs::write(
        base.join("hosting.json"),
        serde_json::json!({
            "home": home, "project": home, "role": "storage", "port": 0,
            "environmentId": "env-slot", "operator": home, "env": {}
        })
        .to_string(),
    )
    .unwrap();
    let state = Arc::new(Mutex::new(FakeConnect::default()));
    let port = serve_connect(state.clone());
    let pairing = secrets.join("connect.json");
    fs::write(
        &pairing,
        serde_json::json!({ "credentials": {
            "origin": format!("http://127.0.0.1:{port}"),
            "publicKey": "test-device",
            "access": "a".repeat(43),
            "privateKey": "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgw2tROg7PoyQzS_i3W5269_xd02tXfAxTzBkNHNROMc6hRANCAAS32SfZLycmyfYoqmXC1c_Z45EuCucbsc-9yPQ9IuH77X7ygOr49r_xKxdxDmq_X5aGVetkyva1MooX6jDJaG5a",
        }})
        .to_string(),
    )
    .unwrap();
    fs::set_permissions(&pairing, fs::Permissions::from_mode(0o600)).unwrap();
    let record = || nostreka_host::update::read(&base).unwrap();
    let edit = |change: &dyn Fn(&mut nostreka_host::update::UpdateRecord)| {
        let mut current = record();
        change(&mut current);
        fs::write(
            base.join("update.json"),
            serde_json::to_string(&current).unwrap(),
        )
        .unwrap();
    };
    // Run the service until `done` holds, or until it stops on its own.
    let run = |done: &dyn Fn() -> bool| {
        let mut child = spawn(
            Command::new(base.join("ai/nostreka-ai"))
                .arg("service-run")
                .stderr(Stdio::null()),
        );
        let deadline = Instant::now() + Duration::from_secs(30);
        while !done() && child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "the update cycle did not act");
            thread::sleep(Duration::from_millis(100));
        }
        unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
        assert!(wait_exit(&mut child, Duration::from_secs(15)).success());
    };
    let waits = |text: &'static str| move || record().waiting.is_some_and(|w| w.contains(text));

    // `nostreka-ai update` skips the uptime wait. Without slot support the host does not arm.
    edit(&|r| r.now = true);
    run(&waits("offers no update slot"));
    assert!(record().armed.is_none() && record().now);

    // Another host holds the slot.
    state.lock().unwrap().slot = true;
    state.lock().unwrap().other = true;
    run(&waits("another host holds"));
    assert!(record().armed.is_none() && record().slot.is_none());

    // A free slot, while a lost reply left this host holding it for a superseded build 95:
    // release that first, then take the slot for 96, arm the release and stop for the
    // service manager's restart.
    {
        let mut fake = state.lock().unwrap();
        fake.other = false;
        fake.holder = Some(95);
    }
    edit(&|r| r.slot = Some(95));
    run(&|| false);
    assert!(
        state
            .lock()
            .unwrap()
            .log
            .ends_with(&["release 95".into(), "take 96".into()])
    );
    let armed = record();
    assert_eq!(armed.armed.as_deref(), Some(staged.as_str()));
    assert!(armed.slot == Some(96) && !armed.now && armed.waiting.is_none());
    assert_eq!(state.lock().unwrap().holder, Some(96));

    // A failure this host no longer holds the slot for, as after `rollback` of a
    // confirmed release, is recorded through the free slot and then dropped.
    state.lock().unwrap().holder = None;
    edit(&|r| {
        r.armed = None;
        r.slot = None;
        r.reports = vec![nostreka_host::update::Report {
            op: nostreka_host::update::Outcome::Fail,
            build: 94,
        }];
    });
    run(&|| record().reports.is_empty());
    let fake = state.lock().unwrap();
    assert_eq!(fake.failed, [94]);
    assert!(
        fake.log
            .ends_with(&["fail 94".into(), "take 94".into(), "fail 94".into()])
    );
}

/// Catches Fleet update operations that start an update during an attempt, accept a
/// rollback with nothing to roll back, or leave a requested rollback undone: the running
/// service must stop by itself, and the known-good release must roll back at its next start
/// and record the outcome for a later status read.
#[test]
fn fleet_update_control_rolls_back_at_the_next_start() {
    let tmp = support::temp_dir("nostreka-control-");
    let base = fs::canonicalize(tmp.path()).unwrap().join("nostreka");
    let home = base.join("host");
    for d in [&base, &home, &home.join("userdata")] {
        fs::create_dir_all(d).unwrap();
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(home.join("userdata/environment-id"), "env-control\n").unwrap();
    let key = "-----BEGIN PUBLIC KEY-----\nK1\n-----END PUBLIC KEY-----\n";
    let place = |build: u64| {
        let meta = serde_json::json!({ "build": build, "key": key });
        let s = sys::create_temp_dir(&base, ".s-").unwrap();
        let d = s.path().join("p");
        stage_pkg(
            &d,
            &meta.to_string(),
            &format!("i{build}\n"),
            Some(bin_nostreka_ai()),
            false,
        );
        write_executable(&d.join("node"), "#!/bin/sh\nexec sleep 60\n", 0o755);
        let name = format!("ai-{}", &nostreka_host::install::digest(&d).unwrap()[..16]);
        fs::rename(&d, base.join(&name)).unwrap();
        name
    };
    let older = place(94);
    let good = place(95);
    let broken = place(96);
    std::os::unix::fs::symlink(&good, base.join("ai")).unwrap();
    let control = |op: &str| -> Value {
        let out = output(Command::new(base.join("ai/nostreka-ai")).args(["update-control", op]));
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    };
    assert_eq!(
        control("status"),
        serde_json::json!({ "registered": false })
    );
    fs::write(
        base.join("hosting.json"),
        serde_json::json!({
            "home": home, "project": home, "role": "storage", "port": 0,
            "environmentId": "env-control", "operator": home, "env": {}
        })
        .to_string(),
    )
    .unwrap();
    let record = || nostreka_host::update::read(&base).unwrap();
    let service = || {
        spawn(
            Command::new(base.join("ai/nostreka-ai"))
                .arg("service-run")
                .stderr(Stdio::null()),
        )
    };
    // The storage process starts once the service handles a stop gracefully.
    let started = |child: &std::process::Child| {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !status(
            Command::new("pgrep")
                .args(["-P", &child.id().to_string()])
                .stdout(Stdio::null()),
        )
        .success()
        {
            assert!(Instant::now() < deadline, "the service did not start");
            thread::sleep(Duration::from_millis(50));
        }
    };
    let stop = |mut child: std::process::Child| {
        started(&child);
        unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
        assert!(wait_exit(&mut child, Duration::from_secs(15)).success());
    };

    // Nothing armed and no previous release: nothing to roll back.
    assert_eq!(control("rollback")["accepted"], false);

    // An armed release in its attempt: no update now, but a rollback at the next start.
    std::os::unix::fs::symlink(&broken, base.join("ai-next")).unwrap();
    arm(&base, &broken);
    let status = control("status");
    assert_eq!(
        (&status["running"], &status["staged"], &status["armed"]),
        (
            &serde_json::json!(95),
            &serde_json::json!(96),
            &serde_json::json!(96)
        )
    );
    assert_eq!(control("now")["accepted"], false);
    assert_eq!(control("rollback"), serde_json::json!({ "accepted": true }));
    assert_eq!(control("now")["reason"], "A rollback is pending.");
    stop(service());
    let after = control("status");
    assert!(
        after["armed"].is_null()
            && after["rollback"] == false
            && after["failed"] == serde_json::json!([96])
    );
    assert!(
        after["rolledBack"]
            .as_str()
            .unwrap()
            .contains("Disarmed build 96")
    );

    // A confirmed release: the running service accepts the rollback, stops by itself,
    // and switches back to `ai-prev` when the service manager starts it again.
    std::os::unix::fs::symlink(&older, base.join("ai-prev")).unwrap();
    let mut running = service();
    started(&running);
    assert_eq!(control("rollback")["accepted"], true);
    wait_exit(&mut running, Duration::from_secs(25));
    stop(service());
    assert_eq!(fs::read_link(base.join("ai")).unwrap(), Path::new(&older));
    let after = record();
    assert!(!after.rollback && after.failed == [96, 95]);
    assert!(
        after
            .rolled_back
            .unwrap()
            .contains("from build 95 to build 94")
    );
    assert_eq!(control("status")["running"], 94);
}
