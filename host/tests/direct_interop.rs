// SPDX-License-Identifier: MPL-2.0
//! Interoperability tests for `connect::direct::DirectPath` against `werift`
//! 0.29.4 (via `shared/transport.mjs`) and headless Chromium (via `playwright-core`).
//!
//! ```sh
//! TMP=$(mktemp -d) && (cd "$TMP" && npm init -y && npm install werift@0.29.4)
//! WERIFT_DIR="$TMP" cargo test --manifest-path host/Cargo.toml --test direct_interop werift -- --ignored --nocapture --test-threads=1
//!
//! # Optional Chromium answerer check:
//! (cd "$TMP" && npm install playwright-core)
//! PLAYWRIGHT_DIR="$TMP" CHROMIUM_BIN=/path/to/chrome-headless-shell \
//!   cargo test --manifest-path host/Cargo.toml --test direct_interop chromium -- --ignored --nocapture
//! ```

use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use nostreka_host::connect::direct::{DirectEvent, DirectPath};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

async fn send_cmd(stdin: &mut tokio::process::ChildStdin, value: Value) {
    let mut line = value.to_string();
    line.push('\n');
    stdin.write_all(line.as_bytes()).await.unwrap();
}

async fn run_werift_interop(rust_is_offerer: bool) {
    let werift_dir = std::env::var("WERIFT_DIR").expect("WERIFT_DIR pointing to temp dir with werift@0.29.4");
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let js_role = if rust_is_offerer { "answerer" } else { "offerer" };
    let mut node = Command::new("node")
        .arg(root.join("tests/direct-peer.mjs"))
        .arg(js_role)
        .arg(&werift_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .expect("node on PATH");
    let mut stdin = node.stdin.take().unwrap();
    let mut lines = BufReader::new(node.stdout.take().unwrap()).lines();
    let (js_tx, mut js_rx) = mpsc::unbounded_channel::<Value>();
    tokio::spawn(async move {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let _ = js_tx.send(v);
            }
        }
    });

    let ready = tokio::time::timeout(Duration::from_secs(10), js_rx.recv()).await.unwrap().unwrap();
    assert_eq!(ready["op"], "ready");

    let (rust_tx, mut rust_rx) = mpsc::unbounded_channel::<DirectEvent>();
    let direct = DirectPath::new(rust_is_offerer, None, rust_tx);

    // Start both sides (answerer start() is a no-op).
    direct.start();
    send_cmd(&mut stdin, json!({ "op": "start" })).await;

    // Pump signals until both sides report Up.
    let mut rust_up = false;
    let mut js_up = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !(rust_up && js_up) {
        tokio::select! {
            ev = rust_rx.recv() => match ev.expect("rust stream open") {
                DirectEvent::Signal(msg) => send_cmd(&mut stdin, json!({ "op": "description", "message": msg })).await,
                DirectEvent::Up => rust_up = true,
                DirectEvent::Down => panic!("unexpected rust Down during setup"),
                DirectEvent::Receive(_) => panic!("unexpected rust Receive before Up"),
            },
            ev = js_rx.recv() => match ev.expect("js stream open") {
                v if v["op"] == "signal" => direct.description(v["message"].clone()),
                v if v["op"] == "up" => js_up = true,
                v if v["op"] == "down" => panic!("unexpected js Down during setup"),
                _ => {}
            },
            _ = tokio::time::sleep_until(deadline) => panic!("timed out establishing werift interop (rust_up={rust_up}, js_up={js_up})"),
        }
    }

    // Binary messages both ways.
    let from_rust: Vec<u8> = (0..16_384).map(|i| (i % 251) as u8).collect();
    assert!(direct.send(&from_rust));
    let got_js = tokio::time::timeout(Duration::from_secs(5), js_rx.recv()).await.unwrap().unwrap();
    assert_eq!(got_js["op"], "receive");
    assert_eq!(STANDARD.decode(got_js["bytes"].as_str().unwrap()).unwrap(), from_rust);

    let from_js: Vec<u8> = (0..16_384).map(|i| ((i * 7 + 3) % 251) as u8).collect();
    send_cmd(&mut stdin, json!({ "op": "send", "bytes": STANDARD.encode(&from_js) })).await;
    let sent = tokio::time::timeout(Duration::from_secs(5), js_rx.recv()).await.unwrap().unwrap();
    assert_eq!(sent["op"], "sent");
    assert_eq!(sent["ok"], true);
    let DirectEvent::Receive(got_rust) = tokio::time::timeout(Duration::from_secs(5), rust_rx.recv()).await.unwrap().unwrap() else {
        panic!("expected Receive on rust");
    };
    assert_eq!(got_rust, from_js);

    // ~1 MiB burst in 60 KiB messages (18 * 60 KiB = 1,105,920 bytes = 1.05 MiB) both ways.
    let msg_size = 60 * 1024;
    let count = 18usize;
    let total_bytes = msg_size * count;

    // Rust -> werift burst.
    let t0 = Instant::now();
    for i in 0..count {
        let mut msg = vec![0u8; msg_size];
        msg[0] = (i & 0xff) as u8;
        msg[1] = ((i >> 8) & 0xff) as u8;
        msg[msg_size - 1] = ((i ^ 0x5a) & 0xff) as u8;
        assert!(direct.send(&msg));
    }
    for i in 0..count {
        let v = tokio::time::timeout(Duration::from_secs(15), js_rx.recv()).await.unwrap().unwrap();
        assert_eq!(v["op"], "receive");
        let bytes = STANDARD.decode(v["bytes"].as_str().unwrap()).unwrap();
        assert_eq!(bytes.len(), msg_size);
        assert_eq!(bytes[0], (i & 0xff) as u8);
        assert_eq!(bytes[msg_size - 1], ((i ^ 0x5a) & 0xff) as u8);
    }
    let dt_r2j = t0.elapsed();
    let mbps_r2j = (total_bytes as f64 / (1024.0 * 1024.0)) / dt_r2j.as_secs_f64();

    // werift -> Rust burst.
    let t1 = Instant::now();
    send_cmd(&mut stdin, json!({ "op": "burst", "size": msg_size, "count": count })).await;
    let mut got_burst_sent = false;
    let mut received_count = 0usize;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while received_count < count || !got_burst_sent {
        tokio::select! {
            ev = rust_rx.recv(), if received_count < count => {
                let DirectEvent::Receive(bytes) = ev.unwrap() else { panic!("expected Receive") };
                assert_eq!(bytes.len(), msg_size);
                assert_eq!(bytes[0], (received_count & 0xff) as u8);
                assert_eq!(bytes[msg_size - 1], ((received_count ^ 0x5a) & 0xff) as u8);
                received_count += 1;
            }
            ev = js_rx.recv(), if !got_burst_sent => {
                let v = ev.unwrap();
                if v["op"] == "burstSent" {
                    assert_eq!(v["ok"], true);
                    got_burst_sent = true;
                }
            }
            _ = tokio::time::sleep_until(deadline) => panic!("timed out on werift->rust burst ({received_count}/{count})"),
        }
    }
    let dt_j2r = t1.elapsed();
    let mbps_j2r = (total_bytes as f64 / (1024.0 * 1024.0)) / dt_j2r.as_secs_f64();
    eprintln!(
        "[werift interop rust_offerer={rust_is_offerer}] 1.05 MiB (18x60KiB): Rust->werift {:.2} MiB/s ({:.1} ms), werift->Rust {:.2} MiB/s ({:.1} ms)",
        mbps_r2j,
        dt_r2j.as_secs_f64() * 1000.0,
        mbps_j2r,
        dt_j2r.as_secs_f64() * 1000.0,
    );

    // Drop and renegotiation cycle: drop the offerer side so it retries after backoff.
    if rust_is_offerer {
        direct.drop_path();
    } else {
        send_cmd(&mut stdin, json!({ "op": "drop" })).await;
    }

    let mut rust_reup = false;
    let mut js_reup = false;
    let mut saw_down = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !(rust_reup && js_reup) {
        tokio::select! {
            ev = rust_rx.recv() => match ev.expect("rust open") {
                DirectEvent::Down => saw_down = true,
                DirectEvent::Signal(msg) => send_cmd(&mut stdin, json!({ "op": "description", "message": msg })).await,
                DirectEvent::Up => rust_reup = true,
                DirectEvent::Receive(_) => {}
            },
            ev = js_rx.recv() => match ev.expect("js open") {
                v if v["op"] == "down" => saw_down = true,
                v if v["op"] == "signal" => direct.description(v["message"].clone()),
                v if v["op"] == "up" => js_reup = true,
                _ => {}
            },
            _ = tokio::time::sleep_until(deadline) => panic!("timed out on renegotiation (saw_down={saw_down}, rust_reup={rust_reup}, js_reup={js_reup})"),
        }
    }
    assert!(saw_down, "expected Down before renegotiated Up");

    // Verify traffic flows on the renegotiated connection.
    assert!(direct.send(b"after-renegotiation"));
    let v = tokio::time::timeout(Duration::from_secs(5), js_rx.recv()).await.unwrap().unwrap();
    assert_eq!(v["op"], "receive");
    assert_eq!(STANDARD.decode(v["bytes"].as_str().unwrap()).unwrap(), b"after-renegotiation");

    direct.close();
    send_cmd(&mut stdin, json!({ "op": "close" })).await;
    let _ = tokio::time::timeout(Duration::from_secs(5), node.wait()).await;
}

/// Catches ICE/DTLS/SCTP interoperability regressions between Rust answerer and werift 0.29.4 offerer.
#[tokio::test]
#[ignore = "requires WERIFT_DIR with werift@0.29.4 installed"]
async fn rust_answerer_interops_with_werift_offerer() {
    run_werift_interop(false).await;
}

/// Catches ICE/DTLS/SCTP interoperability regressions between Rust offerer and werift 0.29.4 answerer.
#[tokio::test]
#[ignore = "requires WERIFT_DIR with werift@0.29.4 installed"]
async fn rust_offerer_interops_with_werift_answerer() {
    run_werift_interop(true).await;
}

/// Catches ICE/DTLS/SCTP interoperability regressions between Rust answerer and headless Chromium.
#[tokio::test]
#[ignore = "requires PLAYWRIGHT_DIR and CHROMIUM_BIN"]
async fn rust_answerer_interops_with_chromium_offerer() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let pw_dir = std::env::var("PLAYWRIGHT_DIR").expect("PLAYWRIGHT_DIR");
    let bin = std::env::var("CHROMIUM_BIN").expect("CHROMIUM_BIN");
    let mut node = Command::new("node")
        .arg(root.join("tests/direct-chromium.mjs"))
        .arg(pw_dir)
        .arg(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .expect("node on PATH");
    let mut stdin = node.stdin.take().unwrap();
    let mut lines = BufReader::new(node.stdout.take().unwrap()).lines();
    let (js_tx, mut js_rx) = mpsc::unbounded_channel::<Value>();
    tokio::spawn(async move {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let _ = js_tx.send(v);
            }
        }
    });

    let ready = tokio::time::timeout(Duration::from_secs(20), js_rx.recv()).await.unwrap().unwrap();
    assert_eq!(ready["op"], "ready");

    let (rust_tx, mut rust_rx) = mpsc::unbounded_channel::<DirectEvent>();
    let direct = DirectPath::new(false, None, rust_tx);
    direct.start();
    send_cmd(&mut stdin, json!({ "op": "start" })).await;

    let mut rust_up = false;
    let mut js_up = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !(rust_up && js_up) {
        tokio::select! {
            ev = rust_rx.recv() => match ev.expect("rust stream") {
                DirectEvent::Signal(msg) => send_cmd(&mut stdin, json!({ "op": "description", "message": msg })).await,
                DirectEvent::Up => rust_up = true,
                DirectEvent::Down => panic!("unexpected rust Down"),
                DirectEvent::Receive(_) => panic!("unexpected Receive before Up"),
            },
            ev = js_rx.recv() => match ev.expect("chromium stream") {
                v if v["op"] == "signal" => direct.description(v["message"].clone()),
                v if v["op"] == "up" => js_up = true,
                v if v["op"] == "down" => panic!("unexpected chromium Down: {v}"),
                _ => {}
            },
            _ = tokio::time::sleep_until(deadline) => panic!("timed out establishing Chromium interop (rust_up={rust_up}, js_up={js_up})"),
        }
    }

    // Exchange 60 KiB binary frames both ways with real Chromium.
    let payload: Vec<u8> = (0..60 * 1024).map(|i| (i % 251) as u8).collect();
    assert!(direct.send(&payload));
    let got_js = tokio::time::timeout(Duration::from_secs(5), js_rx.recv()).await.unwrap().unwrap();
    assert_eq!(got_js["op"], "receive");
    assert_eq!(STANDARD.decode(got_js["bytes"].as_str().unwrap()).unwrap(), payload);

    send_cmd(&mut stdin, json!({ "op": "send", "bytes": STANDARD.encode(&payload) })).await;
    let sent = tokio::time::timeout(Duration::from_secs(5), js_rx.recv()).await.unwrap().unwrap();
    assert_eq!(sent["op"], "sent");
    let DirectEvent::Receive(got_rust) = tokio::time::timeout(Duration::from_secs(5), rust_rx.recv()).await.unwrap().unwrap() else {
        panic!("expected Receive from Chromium");
    };
    assert_eq!(got_rust, payload);

    direct.close();
    send_cmd(&mut stdin, json!({ "op": "close" })).await;
    let _ = tokio::time::timeout(Duration::from_secs(10), node.wait()).await;
}
