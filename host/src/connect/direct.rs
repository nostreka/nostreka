// SPDX-License-Identifier: MPL-2.0
//! The optional WebRTC path of one encrypted channel, as `directPath` in
//! `shared/transport.mjs`. One negotiated, binary data channel (`"nostreka"`,
//! id 0), STUN only, complete ICE gathering before signaling.
//!
//! Built on webrtc-rs. Its connection drivers are ordinary Tokio tasks, so they
//! run on whichever runtime calls in, including the listener's current-thread one.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::BytesMut;
use serde_json::{Value, json};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;
use webrtc::data_channel::{DataChannelEvent, RTCDataChannelInit};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
    RTCIceGatheringState, RTCIceServer, RTCPeerConnectionState, RTCSessionDescription, SettingEngineBuilder,
};

use super::encode;

const NEGOTIATION_TIMEOUT: Duration = Duration::from_secs(15);
const GATHER_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_MESSAGE_SIZE: usize = 65_536;

/// What the path reports to its channel.
#[derive(Debug)]
pub enum DirectEvent {
    /// A description to send through the encrypted signal lane:
    /// `{ "id": string, "description": { "type": "offer" | "answer", "sdp": string } }`.
    Signal(Value),
    /// One received data channel message.
    Receive(Vec<u8>),
    /// The data channel opened.
    Up,
    /// The current peer was dropped.
    Down,
}

/// Work for the task that owns one peer connection. Dropping the sender ends it.
enum PeerCmd {
    Answer(String),
    Send(BytesMut),
}

struct ActivePeer {
    epoch: u64,
    attempt_id: String,
    open: bool,
    tx: UnboundedSender<PeerCmd>,
    negotiation: JoinHandle<()>,
}

struct State {
    closed: bool,
    disabled: bool,
    failures: u32,
    epoch: u64,
    active: Option<ActivePeer>,
    retry: Option<JoinHandle<()>>,
}

struct Inner {
    offerer: bool,
    stun: Option<String>,
    events: UnboundedSender<DirectEvent>,
    state: Mutex<State>,
}

/// Optional WebRTC data-channel transport for one encrypted channel.
pub struct DirectPath(Arc<Inner>);

impl DirectPath {
    /// `offerer` is true on the device side. `stun` is the route's STUN URL.
    pub fn new(offerer: bool, stun: Option<String>, events: UnboundedSender<DirectEvent>) -> Self {
        let state = State { closed: false, disabled: false, failures: 0, epoch: 0, active: None, retry: None };
        Self(Arc::new(Inner { offerer, stun, events, state: Mutex::new(state) }))
    }

    /// `start()`: the offerer negotiates; the answerer waits for an offer.
    pub fn start(&self) {
        self.0.negotiate(None);
    }

    /// `drop()`: close the current peer; an offerer retries with backoff.
    pub fn drop_path(&self) {
        self.0.drop_peer(None);
    }

    /// `close()`: stop for good.
    pub fn close(&self) {
        self.0.state.lock().unwrap().closed = true;
        self.0.drop_peer(None);
    }

    /// `onlyRelay(value)`.
    pub fn only_relay(&self, value: bool) {
        self.0.state.lock().unwrap().disabled = value;
        if value {
            self.0.drop_peer(None);
        } else {
            self.0.negotiate(None);
        }
    }

    /// `description(message)`: a decrypted signal from the peer.
    pub fn description(&self, message: Value) {
        let (Some(kind), Some(sdp), Some(id)) = (
            message.pointer("/description/type").and_then(Value::as_str),
            message.pointer("/description/sdp").and_then(Value::as_str),
            message.get("id").and_then(Value::as_str),
        ) else {
            return;
        };
        if !self.0.offerer && kind == "offer" {
            self.0.negotiate(Some((id.to_owned(), sdp.to_owned())));
        } else if self.0.offerer && kind == "answer" {
            let state = self.0.state.lock().unwrap();
            if let Some(peer) = state.active.as_ref().filter(|peer| peer.attempt_id == id) {
                let _ = peer.tx.send(PeerCmd::Answer(sdp.to_owned()));
            }
        }
    }

    /// `send(frame)`: false unless the data channel is open.
    /// Never blocks or calls back into the channel synchronously.
    pub fn send(&self, frame: &[u8]) -> bool {
        let (epoch, sent) = {
            let state = self.0.state.lock().unwrap();
            let Some(peer) = state.active.as_ref().filter(|peer| peer.open) else {
                return false;
            };
            let sent = frame.len() <= MAX_MESSAGE_SIZE && peer.tx.send(PeerCmd::Send(BytesMut::from(frame))).is_ok();
            (peer.epoch, sent)
        };
        if !sent {
            self.0.drop_peer(Some(epoch));
        }
        sent
    }
}

impl Drop for DirectPath {
    fn drop(&mut self) {
        self.close();
    }
}

impl Inner {
    /// Drops the current peer, or only the peer of `epoch` when given.
    fn drop_peer(self: &Arc<Self>, epoch: Option<u64>) {
        let mut state = self.state.lock().unwrap();
        if epoch.is_some() && state.active.as_ref().map(|peer| peer.epoch) != epoch {
            return;
        }
        if let Some(retry) = state.retry.take() {
            retry.abort();
        }
        let old = state.active.take();
        if let Some(old) = &old {
            old.negotiation.abort();
        }
        if state.closed {
            return;
        }
        if old.is_some() {
            let _ = self.events.send(DirectEvent::Down);
        }
        if self.offerer && !state.disabled {
            let delay = retry_delay(state.failures);
            state.failures = state.failures.saturating_add(1);
            let inner = Arc::clone(self);
            state.retry = Some(tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                inner.state.lock().unwrap().retry = None;
                inner.negotiate(None);
            }));
        }
    }

    fn negotiate(self: &Arc<Self>, offer: Option<(String, String)>) {
        let mut state = self.state.lock().unwrap();
        let wanted = if self.offerer { offer.is_none() && state.active.is_none() } else { offer.is_some() };
        if state.disabled || state.closed || !wanted {
            return;
        }
        if let Some(retry) = state.retry.take() {
            retry.abort();
        }
        // A new offer replaces the answerer's current peer.
        if let Some(old) = state.active.take() {
            old.negotiation.abort();
            let _ = self.events.send(DirectEvent::Down);
        }
        state.epoch += 1;
        let epoch = state.epoch;
        let (attempt_id, remote_offer) = match offer {
            Some((id, sdp)) => (id, Some(sdp)),
            None => (random_id(), None),
        };
        let (tx, commands) = mpsc::unbounded_channel();
        let inner = Arc::clone(self);
        let negotiation = tokio::spawn(async move {
            tokio::time::sleep(NEGOTIATION_TIMEOUT).await;
            inner.drop_peer(Some(epoch));
        });
        state.active = Some(ActivePeer { epoch, attempt_id: attempt_id.clone(), open: false, tx, negotiation });
        tokio::spawn(Arc::clone(self).run_peer(epoch, attempt_id, remote_offer, commands));
    }

    fn is_current(&self, epoch: u64) -> bool {
        self.state.lock().unwrap().active.as_ref().is_some_and(|peer| peer.epoch == epoch)
    }

    fn mark_open(&self, epoch: u64) -> bool {
        let mut state = self.state.lock().unwrap();
        let Some(peer) = state.active.as_mut().filter(|peer| peer.epoch == epoch && !peer.open) else {
            return false;
        };
        peer.open = true;
        peer.negotiation.abort();
        state.failures = 0;
        true
    }

    /// Owns one peer connection until it fails or the path lets go of it.
    async fn run_peer(self: Arc<Self>, epoch: u64, id: String, offer: Option<String>, mut commands: UnboundedReceiver<PeerCmd>) {
        let (handler, mut events) = mpsc::unbounded_channel();
        let ice_servers = self.stun.iter().map(|url| RTCIceServer { urls: vec![url.clone()], ..Default::default() }).collect();
        // RACK-TLP resends a lost tail within a round trip. Without it a burst that
        // overruns the receiver's socket waits out a 1 s retransmission timeout.
        let settings = SettingEngineBuilder::new().with_sctp_rack_tlp(true).build();
        let peer = PeerConnectionBuilder::new()
            .with_configuration(RTCConfigurationBuilder::default().with_ice_servers(ice_servers).build())
            .with_setting_engine(settings)
            .with_handler(Arc::new(Handler(handler)))
            .with_udp_addrs(vec!["0.0.0.0:0", "[::]:0"])
            .build()
            .await;
        let Ok(peer) = peer else {
            self.drop_peer(Some(epoch));
            return;
        };
        self.drive(&peer, epoch, &id, offer, &mut commands, &mut events).await;
        self.drop_peer(Some(epoch));
        let _ = peer.close().await;
    }

    /// Returns when the peer fails or its commands end.
    async fn drive(
        &self,
        peer: &impl PeerConnection,
        epoch: u64,
        id: &str,
        offer: Option<String>,
        commands: &mut UnboundedReceiver<PeerCmd>,
        events: &mut UnboundedReceiver<PeerEvent>,
    ) -> Option<()> {
        let init = RTCDataChannelInit { negotiated: Some(0), ..Default::default() };
        let data = peer.create_data_channel("nostreka", Some(init)).await.ok()?;
        let local = match offer {
            Some(sdp) => {
                peer.set_remote_description(RTCSessionDescription::offer(sdp).ok()?).await.ok()?;
                peer.create_answer(None).await.ok()?
            }
            None => peer.create_offer(None).await.ok()?,
        };
        peer.set_local_description(local).await.ok()?;
        let gathered = async { while !matches!(events.recv().await, Some(PeerEvent::Gathered) | None) {} };
        tokio::select! {
            _ = tokio::time::timeout(GATHER_TIMEOUT, gathered) => {}
            None = commands.recv() => return None,
        }
        if !self.is_current(epoch) {
            return None;
        }
        let local = peer.local_description().await?;
        let description = json!({ "type": local.sdp_type.to_string(), "sdp": local.sdp });
        let _ = self.events.send(DirectEvent::Signal(json!({ "id": id, "description": description })));
        loop {
            tokio::select! {
                command = commands.recv() => match command? {
                    PeerCmd::Answer(sdp) => peer.set_remote_description(RTCSessionDescription::answer(sdp).ok()?).await.ok()?,
                    PeerCmd::Send(bytes) => data.send(bytes).await.ok()?,
                },
                event = events.recv() => if let PeerEvent::Failed = event? {
                    return None;
                },
                event = data.poll() => match event? {
                    DataChannelEvent::OnOpen => {
                        if self.mark_open(epoch) {
                            let _ = self.events.send(DirectEvent::Up);
                        }
                    }
                    DataChannelEvent::OnMessage(message) => {
                        if self.is_current(epoch) {
                            let _ = self.events.send(DirectEvent::Receive(message.data.into()));
                        }
                    }
                    DataChannelEvent::OnError | DataChannelEvent::OnClose => return None,
                    _ => {}
                },
            }
        }
    }
}

enum PeerEvent {
    Gathered,
    Failed,
}

/// Forwards the connection events the path reacts to into its peer task.
struct Handler(UnboundedSender<PeerEvent>);

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.0.send(PeerEvent::Gathered);
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        if matches!(
            state,
            RTCPeerConnectionState::Closed | RTCPeerConnectionState::Failed | RTCPeerConnectionState::Disconnected
        ) {
            let _ = self.0.send(PeerEvent::Failed);
        }
    }
}

/// `min(60000, 4000 * 2^min(failures, 4))` ms × uniform(0.75, 1.25).
fn retry_delay(failures: u32) -> Duration {
    let base = (4_000u64 << failures.min(4)).min(60_000) as f64;
    let mut bytes = [0u8; 8];
    let _ = getrandom::fill(&mut bytes);
    let unit = (u64::from_le_bytes(bytes) >> 11) as f64 / (1u64 << 53) as f64;
    Duration::from_millis((base * (0.75 + unit / 2.0)).round() as u64)
}

fn random_id() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("os rng");
    encode(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::UdpSocket;

    /// Answers every STUN Binding request with the reflexive address 203.0.113.42:54321.
    async fn stun_responder() -> String {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let url = format!("stun:{}", socket.local_addr().unwrap());
        tokio::spawn(async move {
            let mut buf = [0u8; 1500];
            while let Ok((n, from)) = socket.recv_from(&mut buf).await {
                if n < 20 || buf[..2] != [0x00, 0x01] {
                    continue;
                }
                // Binding success with XOR-MAPPED-ADDRESS (RFC 5389 §15.2).
                let mut response = vec![0x01, 0x01, 0x00, 0x0c];
                response.extend_from_slice(&buf[4..20]);
                response.extend_from_slice(&[0x00, 0x20, 0x00, 0x08, 0x00, 0x01]);
                response.extend_from_slice(&(54321u16 ^ 0x2112).to_be_bytes());
                response.extend_from_slice(&(u32::from_be_bytes([203, 0, 113, 42]) ^ 0x2112_a442).to_be_bytes());
                let _ = socket.send_to(&response, from).await;
            }
        });
        url
    }

    async fn next(rx: &mut UnboundedReceiver<DirectEvent>) -> DirectEvent {
        tokio::time::timeout(Duration::from_secs(10), rx.recv()).await.expect("timely event").expect("open stream")
    }

    /// Catches regressions in the answerer's no-op start, STUN gathering, the
    /// signal shape and attempt ids, 60 KiB binary frames both ways, and drop/Down,
    /// on the current-thread runtime the listener uses.
    #[tokio::test]
    async fn loopback_offerer_and_answerer_exchange_binary_frames() {
        let (off_tx, mut off_rx) = mpsc::unbounded_channel();
        let (ans_tx, mut ans_rx) = mpsc::unbounded_channel();
        let offerer = DirectPath::new(true, Some(stun_responder().await), off_tx);
        let answerer = DirectPath::new(false, None, ans_tx);

        answerer.start();
        offerer.start();
        let DirectEvent::Signal(offer) = next(&mut off_rx).await else { panic!("expected an offer") };
        assert!(ans_rx.try_recv().is_err(), "the answerer must not start on its own");
        assert_eq!(offer["description"]["type"], "offer");
        let sdp = offer["description"]["sdp"].as_str().unwrap();
        assert!(sdp.contains("203.0.113.42 54321 typ srflx"), "offer lacks the STUN candidate: {sdp}");

        // An answer for another attempt is ignored.
        offerer.description(json!({ "id": "stale", "description": { "type": "answer", "sdp": "invalid" } }));
        answerer.description(offer.clone());
        let DirectEvent::Signal(answer) = next(&mut ans_rx).await else { panic!("expected an answer") };
        assert_eq!(answer["description"]["type"], "answer");
        assert_eq!(answer["id"], offer["id"]);
        offerer.description(answer);

        assert!(matches!(next(&mut off_rx).await, DirectEvent::Up));
        assert!(matches!(next(&mut ans_rx).await, DirectEvent::Up));
        let payload: Vec<u8> = (0..60 * 1024).map(|i| (i % 251) as u8).collect();
        assert!(offerer.send(&payload));
        assert!(matches!(next(&mut ans_rx).await, DirectEvent::Receive(got) if got == payload));
        assert!(answerer.send(&payload));
        assert!(matches!(next(&mut off_rx).await, DirectEvent::Receive(got) if got == payload));

        answerer.drop_path();
        assert!(matches!(next(&mut ans_rx).await, DirectEvent::Down));
        assert!(matches!(next(&mut off_rx).await, DirectEvent::Down));
        offerer.close();
        answerer.close();
        assert!(!offerer.send(b"after close"));
    }

    /// Catches regressions in the retry backoff bounds and `only_relay` / `close` gating.
    #[tokio::test]
    async fn only_relay_and_backoff_bounds() {
        for failures in 0..8 {
            let base = (4_000u64 << failures.min(4)).min(60_000);
            let delay = retry_delay(failures).as_millis() as u64;
            assert!(delay >= base * 3 / 4 && delay <= base * 5 / 4);
        }
        let (tx, mut rx) = mpsc::unbounded_channel();
        let path = DirectPath::new(true, None, tx);
        // Disabling without a peer emits nothing, and a disabled path does not start.
        path.only_relay(true);
        path.start();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(rx.try_recv().is_err());
        path.only_relay(false);
        assert!(matches!(next(&mut rx).await, DirectEvent::Signal(_)));
        path.close();
        path.only_relay(false);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(rx.try_recv().is_err());
    }
}
