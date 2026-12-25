// SPDX-License-Identifier: MPL-2.0
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use nostreka_host::connect::channel::{Channel, ChannelEvent, ChannelRoute, Link, MessageId};
use nostreka_host::connect::encode;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

struct PipeLink {
    alive: AtomicBool,
    out: mpsc::UnboundedSender<Value>,
    stopped: mpsc::UnboundedSender<()>,
}

impl Link for PipeLink {
    fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
    fn stop(&self, _code: u16, _reason: Option<&str>, _retry_at: Option<i64>) {
        if self.alive.swap(false, Ordering::SeqCst) {
            let _ = self.stopped.send(());
        }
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

async fn next(events: &mut mpsc::UnboundedReceiver<ChannelEvent>) -> ChannelEvent {
    loop {
        let event = tokio::time::timeout(Duration::from_secs(10), events.recv()).await.expect("channel event");
        if !matches!(event, Some(ChannelEvent::Path(_))) {
            return event.expect("open channel");
        }
    }
}

/// Catches any disagreement with `shared/channel.mjs` on key derivation, framing,
/// chunking, credit windows, ACKs, binary frames or cross-lane ordering.
#[tokio::test]
async fn rust_host_and_javascript_device_exchange_messages_and_files() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let grant = json!({ "id": random(), "host": random(), "device": random(), "service": "host", "secret": random() });
    let mut node = Command::new("node")
        .arg(root.join("tests/channel-peer.mjs"))
        .arg(grant.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("node on PATH");
    let mut stdin = node.stdin.take().unwrap();
    let mut lines = BufReader::new(node.stdout.take().unwrap()).lines();
    let (out, mut outgoing) = mpsc::unbounded_channel::<Value>();
    tokio::spawn(async move {
        while let Some(value) = outgoing.recv().await {
            let mut line = value.to_string();
            line.push('\n');
            if stdin.write_all(line.as_bytes()).await.is_err() {
                return;
            }
        }
    });

    let first: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    let device_nonce = first["nonce"].as_str().unwrap().to_string();
    let (stopped, _stops) = mpsc::unbounded_channel();
    let link = Arc::new(PipeLink { alive: AtomicBool::new(true), out: out.clone(), stopped });
    let (events_tx, mut events) = mpsc::unbounded_channel();
    let route = ChannelRoute {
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
    };
    let channel = Channel::new(route, random(), link, events_tx);
    out.send(json!({ "op": "connected", "nonce": channel.nonce() })).unwrap();
    channel.connected(1, device_nonce, false);

    // The JavaScript side reports on stdout; feed its frames to the Rust channel.
    let (from_device, mut device) = mpsc::unbounded_channel::<Value>();
    let reader = channel.clone();
    tokio::spawn(async move {
        while let Ok(Some(line)) = lines.next_line().await {
            let value: Value = serde_json::from_str(&line).unwrap();
            match value["op"].as_str().unwrap() {
                "signal" => reader.signaled(value["data"].as_str().unwrap().into()),
                "forward" => reader.receive(STANDARD.decode(value["packet"].as_str().unwrap()).unwrap()),
                _ => {
                    let _ = from_device.send(value);
                }
            }
        }
    });

    let ChannelEvent::Open(opened) = next(&mut events).await else { panic!("expected open") };
    opened.send(true).unwrap();
    channel.relayed(true);
    out.send(json!({ "op": "relayed" })).unwrap();
    let device_open = tokio::time::timeout(Duration::from_secs(10), device.recv()).await.unwrap().unwrap();
    assert_eq!(device_open["op"], "open");

    // Larger than the 8-frame window, so delivery depends on ACKs in both directions.
    let text = "ä".repeat(70_000);
    out.send(json!({ "op": "send", "value": { "request": 1, "action": "call", "data": text } })).unwrap();
    let ChannelEvent::Message(message) = next(&mut events).await else { panic!("expected message") };
    assert_eq!(message["data"].as_str().unwrap(), text);

    let file: Vec<u8> = (0..48 * 1024).map(|i| (i % 251) as u8).collect();
    out.send(json!({ "op": "sendBinary", "id": 7, "bytes": STANDARD.encode(&file) })).unwrap();
    out.send(json!({ "op": "sendBinary", "id": "upload", "bytes": STANDARD.encode(&file[..100]) })).unwrap();
    // Each 12 KiB piece of a binary frame arrives as its own frame, in order.
    let mut seven = Vec::new();
    while seven.len() < file.len() {
        let ChannelEvent::Binary(id, bytes, done) = next(&mut events).await else { panic!("expected binary") };
        assert_eq!(id, MessageId::Num(7));
        seven.extend(bytes);
        done.send(()).unwrap();
    }
    assert_eq!(seven, file);
    let ChannelEvent::Binary(id, bytes, done) = next(&mut events).await else { panic!("expected binary") };
    assert_eq!((id, bytes), (MessageId::Str("upload".into()), file[..100].to_vec()));
    done.send(()).unwrap();

    // The reply's metadata, then its body on the binary lane, then the final status.
    channel.send(&json!({ "request": 2, "start": { "status": 200 } })).await.unwrap();
    for _ in 0..12 {
        channel.send_binary(MessageId::Num(2), file.clone()).await.unwrap();
    }
    channel.send(&json!({ "request": 2, "end": true, "size": 12 * file.len() })).await.unwrap();
    let mut received = Vec::new();
    loop {
        let value = tokio::time::timeout(Duration::from_secs(10), device.recv()).await.unwrap().unwrap();
        match value["op"].as_str().unwrap() {
            "message" if value["value"]["start"].is_object() => assert!(received.is_empty()),
            "binary" => {
                assert_eq!(value["id"], 2);
                received.extend(STANDARD.decode(value["bytes"].as_str().unwrap()).unwrap());
            }
            "message" => {
                assert_eq!(value["value"]["end"], true);
                break;
            }
            other => panic!("unexpected {other}"),
        }
    }
    assert_eq!(received, file.repeat(12));
    assert!(channel.active());

    out.send(json!({ "op": "close" })).unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(10), device.recv()).await.unwrap().unwrap();
    assert_eq!(closed["op"], "closed");
}
