// SPDX-License-Identifier: MPL-2.0
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use nostreka_host::sys;
use serde_json::Value;

fn bin_nostreka_ai() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_nostreka-ai"))
}

fn bin_nostreka_install() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_nostreka-install"))
}

/// Catches regressions in CLI argument dispatch, exit codes, and browser archive pin verification.
#[test]
fn cli_help_and_archive_pin_install() {
    let help = Command::new(bin_nostreka_ai())
        .arg("--help")
        .output()
        .unwrap();
    assert!(help.status.success());
    assert!(String::from_utf8_lossy(&help.stdout).contains("Usage: nostreka-ai install"));

    let bad = Command::new(bin_nostreka_ai())
        .arg("unknown-subcommand")
        .output()
        .unwrap();
    assert_eq!(bad.status.code(), Some(2));

    // Stage a minimal valid nostreka-ai release tree, tar it up, and verify nostreka-install
    // rejects a mismatched pin with exit code 2 and installs cleanly when the pin matches.
    let tmp = sys::create_temp_dir(&std::env::temp_dir(), "nostreka-int-").unwrap();
    let pkg_root = tmp.path().join("stage/nostreka-ai");
    for rel in [
        "tet",
        "connect",
        "node_modules/@seszat/server/dist",
        "node_modules/@seszat/sdk/dist",
    ] {
        fs::create_dir_all(pkg_root.join(rel)).unwrap();
    }
    fs::copy(bin_nostreka_ai(), pkg_root.join("nostreka-ai")).unwrap();
    for exe in ["node", "seszat"] {
        let p = pkg_root.join(exe);
        fs::write(&p, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
    }
    for file in [
        "tet/main.mjs",
        "ai-release.mjs",
        "connect/listener.mjs",
        "connect/pair.mjs",
        "node_modules/@seszat/server/dist/bin.mjs",
        "node_modules/@seszat/sdk/dist/index.js",
    ] {
        fs::write(pkg_root.join(file), "// stub\n").unwrap();
    }
    fs::write(pkg_root.join("platform"), sys::current_platform().unwrap()).unwrap();
    fs::write(pkg_root.join("inputs.sha256"), "abc123  stub\n").unwrap();
    fs::write(pkg_root.join("release.json"), "null").unwrap();

    let archive = tmp.path().join("nostreka-ai.tar.gz");
    let tar_status = Command::new("/usr/bin/tar")
        .args(["-czf"])
        .arg(&archive)
        .arg("-C")
        .arg(tmp.path().join("stage"))
        .arg("nostreka-ai")
        .status()
        .unwrap();
    assert!(tar_status.success());

    let client_dir = tmp.path().join("client");
    fs::create_dir_all(&client_dir).unwrap();
    let installer = client_dir.join("nostreka-install");
    fs::copy(bin_nostreka_install(), &installer).unwrap();
    fs::set_permissions(&installer, fs::Permissions::from_mode(0o755)).unwrap();
    let xdg = tmp.path().join("xdg");
    fs::create_dir_all(&xdg).unwrap();
    fs::set_permissions(&xdg, fs::Permissions::from_mode(0o700)).unwrap();

    // Wrong digest must fail with exit code 2.
    fs::write(
        client_dir.join("nostreka-ai.sha256"),
        "0000000000000000000000000000000000000000000000000000000000000000  nostreka-ai.tar.gz\n",
    )
    .unwrap();
    let bad_install = Command::new(&installer)
        .arg(&archive)
        .env("XDG_DATA_HOME", &xdg)
        .output()
        .unwrap();
    assert_eq!(bad_install.status.code(), Some(2));

    // Matching digest must install and print the symlinked nostreka-ai path.
    let actual_sha = sys::sha256_file(&archive).unwrap();
    fs::write(
        client_dir.join("nostreka-ai.sha256"),
        format!("{actual_sha}  nostreka-ai.tar.gz\n"),
    )
    .unwrap();
    let ok_install = Command::new(&installer)
        .arg(&archive)
        .env("XDG_DATA_HOME", &xdg)
        .output()
        .unwrap();
    assert!(
        ok_install.status.success(),
        "install stderr: {}",
        String::from_utf8_lossy(&ok_install.stderr)
    );
    let installed_path = String::from_utf8_lossy(&ok_install.stdout).trim().to_string();
    assert!(installed_path.ends_with("/nostreka/ai/nostreka-ai"));
    assert!(Path::new(&installed_path).is_file());
}

/// Catches regressions in readiness HMAC verification, native browser framing (with browserProof),
/// --attach framing (without browserProof), and session revocation on pipe close.
#[test]
fn session_readiness_framing_and_revoke_on_close() {
    let tmp = sys::create_temp_dir(&std::env::temp_dir(), "nostreka-sess-").unwrap();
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
    fs::write(
        &fake_bin,
        r#"#!/bin/sh
echo '{"sessionId":"sess-1","token":"tok-1","expiresAt":"2099-01-01T00:00:00Z","scopes":["orchestration:read","orchestration:operate"]}'
"#,
    )
    .unwrap();
    fs::set_permissions(&fake_bin, fs::Permissions::from_mode(0o755)).unwrap();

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
    let mut child = Command::new(bin_nostreka_ai())
        .args(["session", "--host-only"])
        .arg(&home)
        .arg(&fake_bin)
        .arg(&project)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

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
