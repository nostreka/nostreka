// SPDX-License-Identifier: MPL-2.0
use std::path::{Path, PathBuf};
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
use tokio::process::{Child, Command};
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

/// An installation directory with the real `worker.mjs` and stand-ins for the
/// service code it loads.
fn stage(files: &[(&str, &str)]) -> PathBuf {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let root = std::env::temp_dir().join(format!("nostreka-worker-{}", &random()[..12]));
    std::fs::create_dir_all(root.join("connect")).unwrap();
    std::fs::create_dir_all(root.join("shared")).unwrap();
    let node = String::from_utf8(std::process::Command::new("sh").args(["-c", "command -v node"]).output().unwrap().stdout).unwrap();
    std::os::unix::fs::symlink(node.trim(), root.join("node")).unwrap();
    std::fs::copy(manifest.join("../connect/worker.mjs"), root.join("connect/worker.mjs")).unwrap();
    std::fs::write(root.join("connect/peer.mjs"), "export function openPeer() { throw new Error('Unexpected peer channel'); }\n").unwrap();
    for (path, content) in files {
        std::fs::write(root.join(path), content).unwrap();
    }
    root
}

/// A Rust channel whose other end is `tests/channel-peer.mjs`, connected over stdio.
struct Peer {
    channel: Channel,
    events: mpsc::UnboundedReceiver<ChannelEvent>,
    out: mpsc::UnboundedSender<Value>,
    peer: mpsc::UnboundedReceiver<Value>,
    _child: Child,
}

impl Peer {
    async fn connect(grant: &Value, host_side: bool) -> Self {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut child = Command::new("node")
            .arg(manifest.join("tests/channel-peer.mjs"))
            .arg(grant.to_string())
            .arg(if host_side { "device" } else { "host" })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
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
        let (events_tx, events) = mpsc::unbounded_channel();
        let channel = Channel::new(
            ChannelRoute {
                id: grant["id"].as_str().unwrap().into(),
                host: grant["host"].as_str().unwrap().into(),
                device: grant["device"].as_str().unwrap().into(),
                service: grant["service"].as_str().unwrap().into(),
                secret: grant["secret"].as_str().unwrap().into(),
                host_side,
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
        channel.connected(1, first["nonce"].as_str().unwrap().into(), false);
        let (peer_tx, peer) = mpsc::unbounded_channel::<Value>();
        let reader = channel.clone();
        tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                let value: Value = serde_json::from_str(&line).unwrap();
                match value["op"].as_str().unwrap() {
                    "signal" => reader.signaled(value["data"].as_str().unwrap().into()),
                    "forward" => reader.receive(STANDARD.decode(value["packet"].as_str().unwrap()).unwrap()),
                    _ => {
                        let _ = peer_tx.send(value);
                    }
                }
            }
        });
        Self { channel, events, out, peer, _child: child }
    }

    async fn opened(&mut self) -> tokio::sync::oneshot::Sender<bool> {
        loop {
            match tokio::time::timeout(Duration::from_secs(10), self.events.recv()).await.unwrap().unwrap() {
                ChannelEvent::Open(reply) => return reply,
                _ => continue,
            }
        }
    }

    fn relay(&self) {
        self.channel.relayed(true);
        self.out.send(json!({ "op": "relayed" })).unwrap();
    }

    async fn next(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(10), self.peer.recv()).await.unwrap().unwrap()
    }
}

fn host_route(grant: &Value, service: &str, side: &str, guidance: Option<Value>) -> Route {
    serde_json::from_value(json!({
        "id": grant["id"], "host": grant["host"], "device": grant["device"], "service": service, "side": side,
        "mode": "control", "origin": "https://connect.invalid", "secret": grant["secret"], "token": random(),
        "guidance": guidance,
    }))
    .unwrap()
}

/// Catches framing, ordering, binary backpressure or session hand-off bugs
/// between the Rust listener and `connect/worker.mjs`.
#[tokio::test]
async fn worker_serves_a_rust_channel_with_the_javascript_service_code() {
    // A stand-in for the conversation services: echo with the session it was given.
    let root = stage(&[
        (
            "connect/listener.mjs",
            r#"export async function serveHost({ channel, route, host }) {
  channel.expires = Date.now() + 60_000;
  channel.onmessage = value => void channel.send({ request: value.request, echo: value, host: host.name, route: route.id });
  channel.onbinary = async (id, bytes) => { await channel.sendBinary(id, bytes); };
}
"#,
        ),
        (
            "shared/guidance.mjs",
            r#"export function guidanceReceiver() {
  return { setGuidance() {} };
}
"#,
        ),
    ]);
    let grant = json!({ "id": random(), "host": random(), "device": random(), "service": "host", "secret": random() });
    let mut device = Peer::connect(&grant, true).await;
    let opened = device.opened().await;
    let worker = Worker::new(&root, &root, &json!({ "environmentId": "test" }), true, None);
    let events = std::mem::replace(&mut device.events, mpsc::unbounded_channel().1);
    let route = host_route(&grant, "host", "host", None);
    let served = worker
        .serve(&route, json!({ "name": "Synthetic" }), None, device.channel.clone(), events, Box::new(|| {}), Box::new(|| {}))
        .await;
    assert!(served);
    opened.send(true).unwrap();
    device.relay();
    assert_eq!(device.next().await["op"], "open");

    for request in 1..=3 {
        device.out.send(json!({ "op": "send", "value": { "request": request, "text": "x".repeat(20_000 * request) } })).unwrap();
    }
    for request in 1..=3 {
        let reply = device.next().await;
        assert_eq!(reply["value"]["request"], request);
        assert_eq!(reply["value"]["host"], "Synthetic");
        assert_eq!(reply["value"]["route"], grant["id"]);
        assert_eq!(reply["value"]["echo"]["text"].as_str().unwrap().len(), 20_000 * request as usize);
    }

    let file: Vec<u8> = (0..40_000).map(|i| (i % 249) as u8).collect();
    device.out.send(json!({ "op": "sendBinary", "id": 9, "bytes": STANDARD.encode(&file) })).unwrap();
    let mut echoed = Vec::new();
    while echoed.len() < file.len() {
        let value = device.next().await;
        assert_eq!((value["op"].as_str(), &value["id"]), (Some("binary"), &json!(9)));
        echoed.extend(STANDARD.decode(value["bytes"].as_str().unwrap()).unwrap());
    }
    assert_eq!(echoed, file);
    assert!(device.channel.active());
    let _ = std::fs::remove_dir_all(root);
}

/// Catches a guidance request from a Tet job failing to reach the home over
/// the listener's own guidance channel, or its answer not returning.
#[tokio::test]
async fn worker_reaches_tet_guidance_through_the_listener() {
    // The service asks the first shared guidance grant, as a guided tools job does.
    let root = stage(&[
        (
            "connect/listener.mjs",
            r#"export async function serveHost({ channel }) {
  channel.onmessage = async value => {
    const [grant] = globalThis.grants.values();
    const reply = await grant.request({ method: "getGuidance", spaceId: grant.guidance.spaceId });
    await channel.send({ request: value.request, peer: grant.peer, reply });
  };
}
"#,
        ),
        (
            "shared/guidance.mjs",
            r#"export function guidanceReceiver() {
  const grants = globalThis.grants = new Map();
  return { setGuidance(route, grant) { if (grant) grants.set(route, grant); else grants.delete(route); } };
}
"#,
        ),
    ]);
    let worker = Worker::new(&root, &root, &json!({ "environmentId": "test" }), false, None);

    // This host calls the Tet home as the device of a guidance grant.
    let shared = json!({ "id": random(), "host": random(), "device": random(), "service": "guidance", "secret": random() });
    let mut home = Peer::connect(&shared, false).await;
    home.opened().await.send(true).unwrap();
    home.relay();
    let scope = json!({ "access": "use", "spaceId": "personal" });
    let events = std::mem::replace(&mut home.events, mpsc::unbounded_channel().1);
    worker.add_guidance(&host_route(&shared, "guidance", "device", Some(scope)), home.channel.clone(), events);

    let grant = json!({ "id": random(), "host": random(), "device": random(), "service": "tools", "secret": random() });
    let mut tet = Peer::connect(&grant, true).await;
    let opened = tet.opened().await;
    let events = std::mem::replace(&mut tet.events, mpsc::unbounded_channel().1);
    let route = host_route(&grant, "tools", "host", None);
    assert!(worker.serve(&route, json!({}), None, tet.channel.clone(), events, Box::new(|| {}), Box::new(|| {})).await);
    opened.send(true).unwrap();
    tet.relay();
    assert_eq!(tet.next().await["op"], "open");

    tet.out.send(json!({ "op": "send", "value": { "request": 1 } })).unwrap();
    let reply = tet.next().await;
    assert_eq!(reply["value"]["peer"], shared["host"]);
    assert_eq!(reply["value"]["reply"]["status"], 200);
    assert_eq!(reply["value"]["reply"]["data"]["value"]["echo"], json!({ "method": "getGuidance", "spaceId": "personal" }));
    let _ = std::fs::remove_dir_all(root);
}

/// Catches a phone notification from the worker not reaching the listener's
/// control socket, its result not returning, or the listener's list of paired
/// devices not reaching the notifier.
#[tokio::test]
async fn worker_sends_phone_notifications_through_the_listener() {
    // A stand-in notifier: one notification per session for the devices the listener confirmed.
    let root = stage(&[
        ("connect/listener.mjs", "export async function serveHost() {}\n"),
        ("shared/guidance.mjs", "export function guidanceReceiver() { return { setGuidance() {} }; }\n"),
        (
            "connect/notifier.mjs",
            r#"export function hostNotifier({ send }) {
  let devices = [];
  return {
    retain(list) { devices = list; },
    async setHost(host) {
      if (!host) return;
      const ok = await send({ eventId: "first", kind: "question", conversation: host.url,
        recipients: devices.map(device => ({ device, box: { v: 1 } })) });
      await send({ eventId: "second", kind: "question", conversation: String(ok), recipients: [] });
    },
    register() {},
    close() {},
  };
}
"#,
        ),
    ]);
    std::fs::create_dir_all(root.join("userdata/secrets")).unwrap();
    std::fs::write(root.join("userdata/secrets/notifications.sqlite"), "").unwrap();
    let worker = Worker::new(&root, &root, &json!({ "environmentId": "test" }), false, None);
    let (sent, mut received) = mpsc::unbounded_channel::<Value>();
    worker.set_notify(Box::new(move |event| {
        let _ = sent.send(event.clone());
        event["eventId"] == "first"
    }));
    worker.notify_devices(vec!["phone".into()]);
    worker.set_local_host(Some(json!({ "url": "http://127.0.0.1:1" })));
    let mut next = async || tokio::time::timeout(Duration::from_secs(10), received.recv()).await.unwrap().unwrap();
    let first = next().await;
    assert_eq!(first["conversation"], "http://127.0.0.1:1");
    assert_eq!(first["recipients"], json!([{ "device": "phone", "box": { "v": 1 } }]));
    assert_eq!(next().await["conversation"], "true");
    worker.set_local_host(None);
    let _ = std::fs::remove_dir_all(root);
}

/// Catches the owner's Rules & Skills staying away from the engine after it drops
/// the connection or cannot be reached, which stops every new thread.
#[tokio::test]
async fn worker_registers_the_owner_library_again_after_losing_the_engine() {
    let root = stage(&[
        ("connect/listener.mjs", "export async function serveHost() {}\n"),
        ("shared/guidance.mjs", "export function guidanceReceiver() { return { setGuidance() {} }; }\n"),
        ("shared/library-store.mjs", "export function createLibraryStore() { return {}; }\n"),
        ("shared/git-sources.mjs", "export function createGitSourceManager() { return { start() {} }; }\n"),
        ("shared/seszat.mjs", "export async function requirePersonal() {}\nexport async function requirePerson() {}\n"),
        (
            "shared/owner-library.mjs",
            r#"export function createOwnerLibraryController() {
  return { shouldRegister: () => true, attach: client => client.register(), async detach() {} };
}
"#,
        ),
    ]);
    // The first connection drops once registered. The second fails, which leaves the SDK's
    // connect() pending without reconnection. The third stays.
    let sdk = root.join("node_modules/@seszat/sdk");
    std::fs::create_dir_all(&sdk).unwrap();
    std::fs::write(sdk.join("package.json"), r#"{ "type": "module", "exports": "./index.mjs" }"#).unwrap();
    std::fs::write(
        sdk.join("index.mjs"),
        r#"import { appendFileSync } from "node:fs";
let count = 0;
export function createSeszatClient({ url }) {
  const id = ++count, log = event => appendFileSync(new URL(url), `${event} ${id}\n`);
  const closed = Promise.withResolvers(), dropped = Promise.withResolvers();
  return {
    connect: () => id === 2 ? new Promise(() => {}) : Promise.resolve(),
    async register() {
      log("registered");
      if (id === 1) dropped.resolve();
    },
    async *subscribeState() {
      yield { phase: "connected" };
      yield await Promise.race([dropped.promise.then(() => ({ phase: "disconnected" })), closed.promise]);
    },
    async close() { log("closed"); closed.resolve({ phase: "closed" }); },
  };
}
"#,
    )
    .unwrap();
    std::fs::create_dir_all(root.join("userdata/secrets")).unwrap();
    std::fs::write(root.join("userdata/secrets/synced-library-cache.sqlite"), "").unwrap();
    let log = root.join("log");
    let worker = Worker::new(&root, &root, &json!({ "environmentId": "test" }), false, None);
    worker.set_local_host(Some(json!({ "url": format!("file://{}", log.display()) })));
    let expected = "registered 1\nclosed 1\nclosed 2\nregistered 3\n";
    let mut seen = String::new();
    for _ in 0..400 {
        seen = std::fs::read_to_string(&log).unwrap_or_default();
        if seen == expected {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(seen, expected);
    worker.set_local_host(None);
    let _ = std::fs::remove_dir_all(root);
}
