// SPDX-License-Identifier: MPL-2.0
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use nostreka_host::connect::channel::{Channel, ChannelEvent, ChannelRoute, Link};
use nostreka_host::connect::worker::Worker;
use nostreka_host::connect::{Route, encode};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

struct PipeLink {
    alive: AtomicBool,
    out: mpsc::UnboundedSender<Value>,
}

impl Link for PipeLink {
    fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
    fn stop(&self, _code: u16, _reason: Option<&str>, _retry_at: Option<i64>) {
        self.alive.store(false, Ordering::SeqCst);
    }
    fn signal(&self, data: String) {
        let _ = self.out.send(json!({ "op": "signaled", "data": data }));
    }
    fn forward(&self, packet: Arc<Vec<u8>>) {
        let _ = self.out.send(json!({ "op": "receive", "packet": STANDARD.encode(packet.as_slice()) }));
    }
    fn use_relay(&self, _want: bool) {}
}

fn random() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).unwrap();
    encode(&bytes)
}

/// Catches framing, ordering, binary backpressure or session hand-off bugs
/// between the Rust listener and `connect/worker.mjs`.
#[tokio::test]
async fn worker_serves_a_rust_channel_with_the_javascript_service_code() {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let root = std::env::temp_dir().join(format!("nostreka-worker-{}", &random()[..12]));
    std::fs::create_dir_all(root.join("connect")).unwrap();
    let node = String::from_utf8(std::process::Command::new("sh").args(["-c", "command -v node"]).output().unwrap().stdout).unwrap();
    std::os::unix::fs::symlink(node.trim(), root.join("node")).unwrap();
    std::fs::copy(manifest.join("../connect/worker.mjs"), root.join("connect/worker.mjs")).unwrap();
    // A stand-in for the conversation services: echo with the session it was given.
    std::fs::write(
        root.join("connect/listener.mjs"),
        r#"export async function serveHost({ channel, route, host }) {
  channel.expires = Date.now() + 60_000;
  channel.onmessage = value => void channel.send({ request: value.request, echo: value, host: host.name, route: route.id });
  channel.onbinary = async (id, bytes) => { await channel.sendBinary(id, bytes); };
}
"#,
    )
    .unwrap();

    let grant = json!({ "id": random(), "host": random(), "device": random(), "service": "host", "secret": random() });
    let mut peer = Command::new("node")
        .arg(manifest.join("tests/channel-peer.mjs"))
        .arg(grant.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = peer.stdin.take().unwrap();
    let mut lines = BufReader::new(peer.stdout.take().unwrap()).lines();
    let (out, mut outgoing) = mpsc::unbounded_channel::<Value>();
    tokio::spawn(async move {
        while let Some(value) = outgoing.recv().await {
            if stdin.write_all(format!("{value}\n").as_bytes()).await.is_err() {
                return;
            }
        }
    });
    let first: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    let link = Arc::new(PipeLink { alive: AtomicBool::new(true), out: out.clone() });
    let (events_tx, mut events) = mpsc::unbounded_channel();
    let channel = Channel::new(
        ChannelRoute {
            id: grant["id"].as_str().unwrap().into(),
            host: grant["host"].as_str().unwrap().into(),
            device: grant["device"].as_str().unwrap().into(),
            service: "host".into(),
            secret: grant["secret"].as_str().unwrap().into(),
            host_side: true,
            stun: None,
            brief: false,
            direct: false,
            expires: Arc::new(|| None),
        },
        random(),
        link,
        events_tx,
    );
    out.send(json!({ "op": "connected", "nonce": channel.nonce() })).unwrap();
    channel.connected(1, first["nonce"].as_str().unwrap().into());
    let (device_tx, mut device) = mpsc::unbounded_channel::<Value>();
    let reader = channel.clone();
    tokio::spawn(async move {
        while let Ok(Some(line)) = lines.next_line().await {
            let value: Value = serde_json::from_str(&line).unwrap();
            match value["op"].as_str().unwrap() {
                "signal" => reader.signaled(value["data"].as_str().unwrap().into()),
                "forward" => reader.receive(STANDARD.decode(value["packet"].as_str().unwrap()).unwrap()),
                _ => {
                    let _ = device_tx.send(value);
                }
            }
        }
    });
    let mut device_event = async || tokio::time::timeout(Duration::from_secs(10), device.recv()).await.unwrap().unwrap();

    let opened = loop {
        match tokio::time::timeout(Duration::from_secs(10), events.recv()).await.unwrap().unwrap() {
            ChannelEvent::Open(reply) => break reply,
            _ => continue,
        }
    };
    let route: Route = serde_json::from_value(json!({
        "id": grant["id"], "host": grant["host"], "device": grant["device"], "service": "host", "side": "host",
        "mode": "control", "origin": "https://connect.invalid", "secret": grant["secret"], "token": random(),
    }))
    .unwrap();
    let worker = Worker::new(&root, &root, &json!({ "environmentId": "test" }), true);
    let served = worker.serve(&route, json!({ "name": "Synthetic" }), None, channel.clone(), events, Box::new(|| {}), Box::new(|| {})).await;
    assert!(served);
    opened.send(true).unwrap();
    channel.relayed(true);
    out.send(json!({ "op": "relayed" })).unwrap();
    assert_eq!(device_event().await["op"], "open");

    for request in 1..=3 {
        out.send(json!({ "op": "send", "value": { "request": request, "text": "x".repeat(20_000 * request) } })).unwrap();
    }
    for request in 1..=3 {
        let reply = device_event().await;
        assert_eq!(reply["value"]["request"], request);
        assert_eq!(reply["value"]["host"], "Synthetic");
        assert_eq!(reply["value"]["route"], grant["id"]);
        assert_eq!(reply["value"]["echo"]["text"].as_str().unwrap().len(), 20_000 * request as usize);
    }

    let file: Vec<u8> = (0..40_000).map(|i| (i % 249) as u8).collect();
    out.send(json!({ "op": "sendBinary", "id": 9, "bytes": STANDARD.encode(&file) })).unwrap();
    let mut echoed = Vec::new();
    while echoed.len() < file.len() {
        let value = device_event().await;
        assert_eq!((value["op"].as_str(), &value["id"]), (Some("binary"), &json!(9)));
        echoed.extend(STANDARD.decode(value["bytes"].as_str().unwrap()).unwrap());
    }
    assert_eq!(echoed, file);
    assert!(channel.active());
    let _ = std::fs::remove_dir_all(root);
}
