// SPDX-License-Identifier: MPL-2.0
//! Runs the Rust operator against a real Connect server and the JavaScript
//! device and owner clients. It needs a Connect source tree and builds it, so
//! it is ignored by default:
//!
//! ```sh
//! git clone https://github.com/nostreka/connect /tmp/connect
//! CONNECT_SRC=/tmp/connect cargo test --manifest-path host/Cargo.toml --test connect_e2e -- --ignored
//! ```
//!
//! The direct-path variant also needs `WERIFT_DIR` pointing to a temp dir where
//! `werift@0.29.4` is installed.

use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use nostreka_host::connect::Route;
use nostreka_host::connect::api::ConnectClient;
use nostreka_host::connect::binding::{check_operator, require_binding};
use nostreka_host::connect::channel::{ChannelEvent, MessageId};
use nostreka_host::connect::control::{Control, ControlEvent, OpenOptions};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

async fn within<T>(future: impl Future<Output = Option<T>>) -> T {
    tokio::time::timeout(Duration::from_secs(20), future).await.expect("timely event").expect("open stream")
}

async fn run_e2e(direct: bool) {
    let source = std::env::var("CONNECT_SRC").expect("CONNECT_SRC");
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut cmd = Command::new("node");
    cmd.arg(root.join("tests/connect-e2e.mjs")).arg(source);
    if direct {
        let werift_dir = std::env::var("WERIFT_DIR").expect("WERIFT_DIR for direct E2E test");
        cmd.arg(werift_dir);
    }
    let mut node = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("node on PATH");
    let mut stdin = node.stdin.take().unwrap();
    let mut lines = BufReader::new(node.stdout.take().unwrap()).lines();
    let (device_tx, mut device) = mpsc::unbounded_channel::<Value>();
    tokio::spawn(async move {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                let _ = device_tx.send(value);
            }
        }
    });
    let setup = tokio::time::timeout(Duration::from_secs(300), device.recv()).await.unwrap().unwrap();
    assert_eq!(setup["op"], "setup");
    let origin = setup["origin"].as_str().unwrap();
    let route: Route = serde_json::from_value(setup["route"].clone()).unwrap();

    let info: Value = reqwest::Client::new()
        .post(format!("{origin}/v2/attach"))
        .bearer_auth(setup["operatorToken"].as_str().unwrap())
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let (control_tx, mut control_events) = mpsc::unbounded_channel();
    let control = Control::attach(origin, &info, &["host".into()], false, control_tx, None).await.unwrap();
    assert!(control.active());

    let (offer, channel_id) = loop {
        if let ControlEvent::Offer { id, channel } = within(control_events.recv()).await {
            break (id, channel);
        }
    };
    assert_eq!(offer, route.id);
    let (events_tx, mut events) = mpsc::unbounded_channel();
    let options = OpenOptions { brief: false, direct, expires: Arc::new(|| None) };
    let channel = control.open(&route, Some(channel_id), options, events_tx).unwrap();
    control.refuse(channel_id);

    let mut reached_direct = false;
    let ChannelEvent::Open(opened) = (loop {
        match within(events.recv()).await {
            ChannelEvent::Path("direct") => reached_direct = true,
            ChannelEvent::Path(_) => continue,
            event => break event,
        }
    }) else {
        panic!("expected open")
    };
    opened.send(true).unwrap();

    let mut device_event = async || loop {
        let value = within(device.recv()).await;
        if value["op"] != "failed" {
            break value;
        }
        panic!("device send failed");
    };
    assert_eq!(device_event().await["op"], "open");

    if direct && !reached_direct {
        loop {
            match within(events.recv()).await {
                ChannelEvent::Path("direct") => break,
                ChannelEvent::Path(_) => continue,
                other => panic!("unexpected event waiting for direct path: {:?}", std::mem::discriminant(&other)),
            }
        }
        assert_eq!(channel.path(), Some("direct"));
    }

    let mut next = async || loop {
        match within(events.recv()).await {
            ChannelEvent::Path(_) => continue,
            event => break event,
        }
    };

    let send = |value: Value| {
        let mut line = value.to_string();
        line.push('\n');
        line
    };
    stdin.write_all(send(json!({ "op": "send", "value": { "request": 1, "action": "navigation" } })).as_bytes()).await.unwrap();
    let ChannelEvent::Message(request) = next().await else { panic!("expected message") };
    assert_eq!(request, json!({ "request": 1, "action": "navigation" }));
    channel.send(&json!({ "request": 1, "status": 200, "value": "x".repeat(200_000) })).await.unwrap();
    let reply = device_event().await;
    assert_eq!(reply["value"]["value"].as_str().unwrap().len(), 200_000);
    assert_eq!(channel.path(), Some(if direct { "direct" } else { "relay" }));

    let upload: Vec<u8> = (0..30_000).map(|i| (i % 253) as u8).collect();
    stdin
        .write_all(send(json!({ "op": "sendBinary", "id": 3, "bytes": STANDARD.encode(&upload) })).as_bytes())
        .await
        .unwrap();
    let mut received = Vec::new();
    while received.len() < upload.len() {
        let ChannelEvent::Binary(id, bytes, done) = next().await else { panic!("expected binary") };
        assert_eq!(id, MessageId::Num(3));
        received.extend(bytes);
        done.send(()).unwrap();
    }
    assert_eq!(received, upload);
    if direct {
        assert_eq!(channel.path(), Some("direct"));
    }

    stdin.write_all(send(json!({ "op": "revoke" })).as_bytes()).await.unwrap();
    loop {
        if let ChannelEvent::Closed { .. } = next().await {
            break;
        }
    }
    assert!(!channel.active());
    stdin.write_all(send(json!({ "op": "exit" })).as_bytes()).await.unwrap();
    control.close_intentionally();
    let _ = tokio::time::timeout(Duration::from_secs(30), node.wait()).await;
}

/// Catches any disagreement with the Connect server or `shared/control.mjs` on
/// attachment, offers, key confirmation, relay binding, delivery and revocation.
#[tokio::test]
#[ignore = "needs CONNECT_SRC and builds the Connect server"]
async fn rust_operator_serves_a_javascript_device_through_connect() {
    run_e2e(false).await;
}

/// Catches end-to-end regressions in direct WebRTC upgrade, signaling through
/// Connect, large message delivery and binary file transfer against werift.
#[tokio::test]
#[ignore = "needs CONNECT_SRC and WERIFT_DIR"]
async fn rust_operator_serves_a_javascript_device_over_direct_webrtc() {
    run_e2e(true).await;
}

/// Catches any disagreement with `restore`, `status()`, `routes()` or `attach()`
/// in NostrekaConnect.sys.mjs, or with `checkOperator`, on grant envelopes the
/// JavaScript owner wrapped for this operator.
#[tokio::test]
#[ignore = "needs CONNECT_SRC and builds the Connect server"]
async fn rust_directory_client_matches_javascript_on_real_grants() {
    let source = std::env::var("CONNECT_SRC").expect("CONNECT_SRC");
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut node = Command::new("node")
        .arg(root.join("tests/connect-grants.mjs"))
        .arg(source)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("node on PATH");
    let stdin = node.stdin.take().unwrap();
    let mut lines = BufReader::new(node.stdout.take().unwrap()).lines();
    let setup: Value = loop {
        let line = tokio::time::timeout(Duration::from_secs(300), lines.next_line()).await.unwrap().unwrap();
        let line = line.expect("setup");
        if let Ok(value) = serde_json::from_str(&line) {
            break value;
        }
    };
    let manager = setup["managerId"].as_str().unwrap();

    let client = ConnectClient::restore(&setup["credentials"]).unwrap();
    let status = client.status().await.unwrap();
    let saved = json!({
        "managerId": manager, "accountId": status["accountId"], "hostOnly": true, "credentials": setup["credentials"],
    });
    require_binding(&saved).unwrap();
    check_operator(&saved, &client.id, &status).unwrap();
    let sorted = |routes: &Value| {
        let mut list = routes.as_array().unwrap().clone();
        list.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        list
    };
    let routes = serde_json::to_value(client.routes(&status, manager).await.unwrap()).unwrap();
    assert!(sorted(&routes) == sorted(&setup["routes"]), "Decrypted grants differ");
    let mut kinds: Vec<String> = sorted(&routes)
        .iter()
        .map(|r| format!("{}/{}", r["service"].as_str().unwrap(), r["side"].as_str().unwrap()))
        .collect();
    kinds.sort();
    assert_eq!(kinds, ["guidance/device", "host/host", "manage/host", "tools/host"]);

    let ticket = client.attach().await.unwrap();
    assert!(ticket["ticket"].is_string());
    assert_eq!(ticket["instance"], status["instance"]);
    drop(stdin);
    let _ = tokio::time::timeout(Duration::from_secs(30), node.wait()).await;
}
