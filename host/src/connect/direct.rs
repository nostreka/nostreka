// SPDX-License-Identifier: MPL-2.0
//! The optional WebRTC path of one encrypted channel, as `directPath` in
//! `shared/transport.mjs`. One negotiated, binary data channel (`"nostreka"`,
//! id 0), STUN only, complete ICE gathering before signaling.
//!
//! Built directly on `dimpl` (pure-Rust sans-IO DTLS 1.2/1.3) and `rtci-sctp`
//! (pure-Rust sans-IO SCTP) with a focused UDP ICE/STUN/SDP driver so the host
//! stays small, runs on a single-threaded Tokio runtime, needs no OpenSSL or
//! native toolchains, and keeps every dependency's license notice intact.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use dimpl::{Dtls, DtlsCertificate, Output};
use hmac::{Hmac, Mac};
use p256::ecdsa::signature::Signer;
use p256::pkcs8::EncodePrivateKey;
use rtci_sctp::{
    Association, AssociationHandle, ClientConfig, DatagramEvent, Endpoint, EndpointConfig, Event,
    Payload, PayloadProtocolIdentifier, ServerConfig, StreamEvent, TransportConfig,
};
use rtci_shared::TransportProtocol;
use serde_json::{Value, json};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use tokio::net::UdpSocket;
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::task::JoinHandle;

use super::encode;

const NEGOTIATION_TIMEOUT: Duration = Duration::from_secs(15);
const GATHER_TIMEOUT: Duration = Duration::from_secs(4);
const ICE_PACING: Duration = Duration::from_millis(25);
const CONSENT_INTERVAL: Duration = Duration::from_secs(5);
const CONSENT_TIMEOUT: Duration = Duration::from_secs(15);
const LOCAL_SCTP_PORT: u16 = 5000;
const MAX_MESSAGE_SIZE: usize = 65_536;
const MAX_LOCAL_SOCKETS: usize = 8;
const MAX_EARLY_DTLS: usize = 16;

const STUN_MAGIC: u32 = 0x2112_a442;
const STUN_BINDING_REQUEST: u16 = 0x0001;
const STUN_BINDING_SUCCESS: u16 = 0x0101;
const STUN_BINDING_ERROR: u16 = 0x0111;
const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const ATTR_USERNAME: u16 = 0x0006;
const ATTR_MESSAGE_INTEGRITY: u16 = 0x0008;
const ATTR_ERROR_CODE: u16 = 0x0009;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;
const ATTR_PRIORITY: u16 = 0x0024;
const ATTR_USE_CANDIDATE: u16 = 0x0025;
const ATTR_FINGERPRINT: u16 = 0x8028;
const ATTR_ICE_CONTROLLED: u16 = 0x8029;
const ATTR_ICE_CONTROLLING: u16 = 0x802a;
const STUN_FINGERPRINT_XOR: u32 = 0x5354_554e;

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
    /// An open path was lost.
    Down,
}

enum PeerCmd {
    RemoteAnswer(String),
    Send(Vec<u8>),
    Close,
}

struct ActivePeer {
    epoch: u64,
    attempt_id: String,
    open: bool,
    tx: UnboundedSender<PeerCmd>,
    negotiation_timer: Option<JoinHandle<()>>,
}

struct State {
    closed: bool,
    disabled: bool,
    failures: u32,
    next_epoch: u64,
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
        Self(Arc::new(Inner {
            offerer,
            stun,
            events,
            state: Mutex::new(State {
                closed: false,
                disabled: false,
                failures: 0,
                next_epoch: 0,
                active: None,
                retry: None,
            }),
        }))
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
        let old = {
            let mut state = self.0.state.lock().unwrap();
            state.closed = true;
            if let Some(retry) = state.retry.take() {
                retry.abort();
            }
            state.active.take()
        };
        stop_active(old);
    }

    /// `onlyRelay(value)`.
    pub fn only_relay(&self, value: bool) {
        {
            let mut state = self.0.state.lock().unwrap();
            state.disabled = value;
        }
        if value {
            self.0.drop_peer(None);
        } else {
            self.0.negotiate(None);
        }
    }

    /// `description(message)`: a decrypted signal from the peer.
    pub fn description(&self, message: Value) {
        let Some(desc_type) = message.pointer("/description/type").and_then(Value::as_str) else {
            return;
        };
        let Some(sdp) = message.pointer("/description/sdp").and_then(Value::as_str) else {
            return;
        };
        let Some(id) = message.get("id").and_then(Value::as_str) else {
            return;
        };
        if !self.0.offerer && desc_type == "offer" {
            self.0.negotiate(Some((id.to_owned(), sdp.to_owned())));
        } else if self.0.offerer && desc_type == "answer" {
            let target = {
                let state = self.0.state.lock().unwrap();
                state
                    .active
                    .as_ref()
                    .filter(|p| p.attempt_id == id)
                    .map(|p| (p.epoch, p.tx.clone()))
            };
            if let Some((epoch, tx)) = target
                && tx.send(PeerCmd::RemoteAnswer(sdp.to_owned())).is_err()
            {
                self.0.drop_peer(Some(epoch));
            }
        }
    }

    /// `send(frame)`: false unless the data channel is open.
    /// Never blocks or calls back into the channel synchronously.
    pub fn send(&self, frame: &[u8]) -> bool {
        let target = {
            let state = self.0.state.lock().unwrap();
            if state.closed {
                return false;
            }
            let Some(active) = state.active.as_ref().filter(|p| p.open) else {
                return false;
            };
            (active.epoch, active.tx.clone())
        };
        if frame.len() > MAX_MESSAGE_SIZE || target.1.send(PeerCmd::Send(frame.to_vec())).is_err() {
            self.0.drop_peer(Some(target.0));
            return false;
        }
        true
    }
}

impl Drop for DirectPath {
    fn drop(&mut self) {
        self.close();
    }
}

fn stop_active(old: Option<ActivePeer>) {
    if let Some(old) = old {
        if let Some(timer) = old.negotiation_timer {
            timer.abort();
        }
        let _ = old.tx.send(PeerCmd::Close);
    }
}

impl Inner {
    fn drop_peer(self: &Arc<Self>, expected_epoch: Option<u64>) {
        let (old, closed, retry_delay) = {
            let mut state = self.state.lock().unwrap();
            if let Some(epoch) = expected_epoch
                && state.active.as_ref().map(|p| p.epoch) != Some(epoch)
            {
                return;
            }
            if let Some(retry) = state.retry.take() {
                retry.abort();
            }
            let old = state.active.take();
            if state.closed {
                (old, true, None)
            } else {
                let retry_delay = if self.offerer && !state.disabled {
                    let delay = next_retry_delay(state.failures);
                    state.failures = state.failures.saturating_add(1);
                    Some(delay)
                } else {
                    None
                };
                (old, false, retry_delay)
            }
        };
        let had_peer = old.is_some();
        stop_active(old);
        if closed {
            return;
        }
        if had_peer {
            let _ = self.events.send(DirectEvent::Down);
        }
        if let Some(delay) = retry_delay {
            let inner = Arc::clone(self);
            let handle = tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                {
                    let mut state = inner.state.lock().unwrap();
                    state.retry = None;
                }
                inner.negotiate(None);
            });
            let mut state = self.state.lock().unwrap();
            if !state.closed && !state.disabled && state.active.is_none() {
                if let Some(prev) = state.retry.replace(handle) {
                    prev.abort();
                }
            } else {
                handle.abort();
            }
        }
    }

    fn negotiate(self: &Arc<Self>, offer: Option<(String, String)>) {
        let (epoch, attempt_id, cmd_rx, prev_old) = {
            let mut state = self.state.lock().unwrap();
            if state.disabled
                || state.closed
                || if self.offerer {
                    offer.is_some() || state.active.is_some()
                } else {
                    offer.is_none()
                }
            {
                return;
            }
            if let Some(retry) = state.retry.take() {
                retry.abort();
            }
            // Answerer replacing an existing peer mirrors `if (peer) drop();`.
            let prev_old = state.active.take();
            state.next_epoch += 1;
            let epoch = state.next_epoch;
            let attempt_id = match &offer {
                Some((id, _)) => id.clone(),
                None => random_id(),
            };
            let (tx, cmd_rx) = mpsc::unbounded_channel();
            let timer_inner = Arc::clone(self);
            let negotiation_timer = tokio::spawn(async move {
                tokio::time::sleep(NEGOTIATION_TIMEOUT).await;
                timer_inner.drop_peer(Some(epoch));
            });
            state.active = Some(ActivePeer {
                epoch,
                attempt_id: attempt_id.clone(),
                open: false,
                tx,
                negotiation_timer: Some(negotiation_timer),
            });
            (epoch, attempt_id, cmd_rx, prev_old)
        };
        if prev_old.is_some() {
            stop_active(prev_old);
            let _ = self.events.send(DirectEvent::Down);
        }
        let inner = Arc::clone(self);
        let remote_offer_sdp = offer.map(|(_, sdp)| sdp);
        tokio::spawn(async move {
            let clean_close = run_peer(
                Arc::clone(&inner),
                epoch,
                attempt_id,
                remote_offer_sdp,
                cmd_rx,
            )
            .await;
            if !clean_close {
                inner.drop_peer(Some(epoch));
            }
        });
    }

    fn is_current(&self, epoch: u64) -> bool {
        let state = self.state.lock().unwrap();
        !state.closed && state.active.as_ref().is_some_and(|p| p.epoch == epoch)
    }

    fn mark_open(&self, epoch: u64) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return false;
        }
        let Some(active) = state.active.as_mut().filter(|p| p.epoch == epoch) else {
            return false;
        };
        if active.open {
            return false;
        }
        active.open = true;
        if let Some(timer) = active.negotiation_timer.take() {
            timer.abort();
        }
        state.failures = 0;
        true
    }
}

fn next_retry_delay(failures: u32) -> Duration {
    let base_ms = (4_000u64 << failures.min(4)).min(60_000);
    let factor = 0.75 + rand_unit() * 0.5;
    Duration::from_millis((base_ms as f64 * factor).round() as u64)
}

fn rand_unit() -> f64 {
    let mut bytes = [0u8; 8];
    let _ = getrandom::fill(&mut bytes);
    (u64::from_le_bytes(bytes) >> 11) as f64 / (1u64 << 53) as f64
}

fn random_id() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("os rng");
    encode(&bytes)
}

fn random_alnum(len: usize) -> String {
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut raw = vec![0u8; len];
    getrandom::fill(&mut raw).expect("os rng");
    raw.into_iter().map(|b| CHARS[(b as usize) % CHARS.len()] as char).collect()
}

fn random_u64() -> u64 {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).expect("os rng");
    u64::from_ne_bytes(bytes)
}

fn random_txid() -> [u8; 12] {
    let mut txid = [0u8; 12];
    getrandom::fill(&mut txid).expect("os rng");
    txid
}

// ============================================================================
// Peer session driver (gathering -> ICE -> DTLS -> SCTP)
// ============================================================================

struct SocketGuards(Vec<JoinHandle<()>>);

impl Drop for SocketGuards {
    fn drop(&mut self) {
        for handle in self.0.drain(..) {
            handle.abort();
        }
    }
}

#[derive(Clone, Debug)]
struct LocalCandidate {
    sock_idx: usize,
    addr: SocketAddr,
    kind: CandidateKind,
    raddr: Option<SocketAddr>,
    priority: u32,
    foundation: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CandidateKind {
    Host,
    Srflx,
}

#[derive(Clone, Debug)]
struct RemoteCandidate {
    addr: SocketAddr,
    priority: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SetupRole {
    Actpass,
    Active,
    Passive,
}

#[derive(Clone, Debug)]
struct RemoteSdp {
    ufrag: String,
    pwd: String,
    fingerprint: [u8; 32],
    setup: SetupRole,
    mid: String,
    sctp_port: u16,
    candidates: Vec<RemoteCandidate>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PairState {
    Waiting,
    InProgress,
    Succeeded,
    Failed,
}

struct CandidatePair {
    sock_idx: usize,
    remote_addr: SocketAddr,
    pair_prio: u64,
    state: PairState,
    nominated: bool,
    checks_sent: u32,
    next_send: Instant,
    last_txid: Option<[u8; 12]>,
    nominating_txid: Option<[u8; 12]>,
    nominating_sent: u32,
}

struct SctpState {
    endpoint: Endpoint,
    handle: Option<AssociationHandle>,
    assoc: Option<Association>,
    peer_addr: SocketAddr,
    open: bool,
}

/// Runs one peer connection attempt. Returns `true` only when stopped by
/// `PeerCmd::Close` (or when superseded); returns `false` on any failure so
/// the caller drops the attempt.
async fn run_peer(
    inner: Arc<Inner>,
    epoch: u64,
    attempt_id: String,
    remote_offer_sdp: Option<String>,
    mut cmd_rx: mpsc::UnboundedReceiver<PeerCmd>,
) -> bool {
    let offerer = inner.offerer;
    let Ok((cert, local_fp)) = generate_self_signed_cert() else {
        return false;
    };
    let local_ufrag = random_alnum(8);
    let local_pwd = random_alnum(24);
    let tie_breaker = random_u64();
    let mut controlling = offerer;

    let (mut remote, local_setup, mid) = if let Some(sdp) = remote_offer_sdp {
        let Some(parsed) = parse_remote_sdp(&sdp) else {
            return false;
        };
        let setup = match parsed.setup {
            SetupRole::Actpass | SetupRole::Passive => SetupRole::Active,
            SetupRole::Active => SetupRole::Passive,
        };
        let mid = parsed.mid.clone();
        (Some(parsed), setup, mid)
    } else {
        (None, SetupRole::Actpass, "0".to_owned())
    };

    // Bind one UDP socket per local interface address (with loopback fallback).
    let (mut sockets, mut candidates) = bind_local_sockets().await;
    if sockets.is_empty() {
        return false;
    }

    let (udp_tx, mut udp_rx) = mpsc::unbounded_channel::<(usize, SocketAddr, Vec<u8>)>();
    let mut guards = SocketGuards(Vec::new());
    for (idx, sock) in sockets.iter().enumerate() {
        guards.0.push(spawn_udp_reader(idx, Arc::clone(sock), udp_tx.clone()));
    }

    // Optional STUN gathering (up to 4 s), cancellable via `PeerCmd::Close`.
    if let Some(stun_url) = inner.stun.as_deref()
        && let Some(host_port) = parse_stun_url(stun_url)
    {
        match gather_stun_srflx(
            &host_port,
            &mut sockets,
            &mut candidates,
            &mut guards,
            &udp_tx,
            &mut udp_rx,
            &mut cmd_rx,
        )
        .await
        {
            GatherOutcome::Done => {}
            GatherOutcome::Closed => return true,
        }
    }

    if !inner.is_current(epoch) {
        return true;
    }

    let local_sdp = build_local_sdp(
        &local_ufrag,
        &local_pwd,
        &local_fp,
        local_setup,
        &mid,
        &candidates,
    );
    let desc_type = if offerer { "offer" } else { "answer" };
    if inner
        .events
        .send(DirectEvent::Signal(json!({
            "id": attempt_id,
            "description": { "type": desc_type, "sdp": local_sdp }
        })))
        .is_err()
    {
        return false;
    }

    let mut pairs: Vec<CandidatePair> = Vec::new();
    let mut early_prflx: Vec<(usize, SocketAddr)> = Vec::new();
    let mut early_dtls: Vec<(usize, SocketAddr, Vec<u8>)> = Vec::new();

    if let Some(ref rem) = remote {
        populate_pairs(&mut pairs, &candidates, rem, controlling);
    }

    let mut selected: Option<(usize, SocketAddr)> = None;
    let mut dtls_active: Option<bool> = match local_setup {
        SetupRole::Active => Some(true),
        SetupRole::Passive => Some(false),
        SetupRole::Actpass => None,
    };
    let mut dtls: Option<Dtls> = None;
    let mut dtls_buf = vec![0u8; 4096];
    let mut dtls_timeout: Option<Instant> = None;
    let mut peer_cert_verified = false;
    let mut dtls_connected = false;
    let mut sctp: Option<SctpState> = None;

    let mut last_pace = Instant::now() - ICE_PACING;
    let mut next_consent: Option<Instant> = None;
    let mut consent_txid: Option<[u8; 12]> = None;
    let mut last_activity = Instant::now();

    let dtls_config = Arc::new(
        dimpl::Config::builder()
            .with_crypto_provider(dimpl::crypto::rust_crypto::default_provider())
            .max_queue_rx(64)
            .max_queue_tx(64)
            .use_server_cookie(false)
            .build()
            .expect("dimpl rust-crypto config"),
    );

    loop {
        let now = Instant::now();

        // 1. Pace ICE connectivity checks until a pair is selected.
        if selected.is_none()
            && let Some(ref rem) = remote
            && now.saturating_duration_since(last_pace) >= ICE_PACING
        {
            if let Some(pair) = next_due_pair(&mut pairs, now) {
                let use_candidate = controlling && pair.state == PairState::Succeeded;
                let txid = random_txid();
                let req = build_ice_binding_request(
                    &txid,
                    &rem.ufrag,
                    &local_ufrag,
                    &rem.pwd,
                    controlling,
                    tie_breaker,
                    prflx_priority(pair.sock_idx),
                    use_candidate,
                );
                let _ = sockets[pair.sock_idx].send_to(&req, pair.remote_addr).await;
                last_pace = now;
                if use_candidate {
                    pair.nominating_txid = Some(txid);
                    pair.nominating_sent += 1;
                    let backoff = Duration::from_millis(200u64 << pair.nominating_sent.min(3));
                    pair.next_send = now + backoff;
                    if pair.nominating_sent >= 7 {
                        pair.state = PairState::Failed;
                    }
                } else {
                    pair.state = PairState::InProgress;
                    pair.last_txid = Some(txid);
                    pair.checks_sent += 1;
                    let backoff = Duration::from_millis(200u64 << pair.checks_sent.min(3));
                    pair.next_send = now + backoff;
                    if pair.checks_sent >= 7 {
                        pair.state = PairState::Failed;
                    }
                }
            }
        }

        // 2. ICE consent freshness on the selected pair.
        if let Some((sock_idx, peer_addr)) = selected
            && let Some(ref rem) = remote
        {
            if now.saturating_duration_since(last_activity) >= CONSENT_TIMEOUT {
                return false;
            }
            if next_consent.is_some_and(|t| now >= t) {
                let txid = random_txid();
                let req = build_ice_binding_request(
                    &txid,
                    &rem.ufrag,
                    &local_ufrag,
                    &rem.pwd,
                    controlling,
                    tie_breaker,
                    prflx_priority(sock_idx),
                    false,
                );
                let _ = sockets[sock_idx].send_to(&req, peer_addr).await;
                consent_txid = Some(txid);
                next_consent = Some(now + CONSENT_INTERVAL);
            }
        }

        // 3. Advance DTLS and SCTP timers if due.
        if let Some((sock_idx, peer_addr)) = selected {
            if let Some(ref mut d) = dtls
                && dtls_timeout.is_some_and(|t| now >= t)
            {
                if d.handle_timeout(now).is_err() {
                    return false;
                }
                if !drain_dtls_and_sctp(
                    &inner,
                    epoch,
                    d,
                    &mut dtls_buf,
                    &mut dtls_timeout,
                    &mut peer_cert_verified,
                    &mut dtls_connected,
                    &mut sctp,
                    remote.as_ref().unwrap(),
                    &sockets[sock_idx],
                    peer_addr,
                    now,
                )
                .await
                {
                    return false;
                }
            }
            if let Some(ref mut st) = sctp
                && let Some(ref mut assoc) = st.assoc
                && assoc.poll_timeout().is_some_and(|t| now >= t)
            {
                assoc.handle_timeout(now);
                if !drive_sctp(
                    &inner,
                    epoch,
                    st,
                    dtls.as_mut().unwrap(),
                    &mut dtls_buf,
                    &mut dtls_timeout,
                    &mut peer_cert_verified,
                    &mut dtls_connected,
                    remote.as_ref().unwrap(),
                    &sockets[sock_idx],
                    peer_addr,
                    now,
                )
                .await
                {
                    return false;
                }
            }
        }

        // 4. Compute next wakeup deadline.
        let mut wake = now + Duration::from_secs(30);
        if selected.is_none() && remote.is_some() {
            let pace_at = last_pace + ICE_PACING;
            wake = wake.min(pace_at);
        }
        if let Some(c) = next_consent {
            wake = wake.min(c);
        }
        if selected.is_some() {
            wake = wake.min(last_activity + CONSENT_TIMEOUT);
        }
        if let Some(t) = dtls_timeout {
            wake = wake.min(t);
        }
        if let Some(t) = sctp.as_ref().and_then(|s| s.assoc.as_ref()).and_then(|a| a.poll_timeout()) {
            wake = wake.min(t);
        }

        tokio::select! {
            cmd = cmd_rx.recv() => {
                match cmd {
                    None | Some(PeerCmd::Close) => {
                        if let (Some((sock_idx, peer_addr)), Some(ref mut d)) = (selected, dtls.as_mut()) {
                            let _ = d.close();
                            let _ = flush_dtls_packets(d, &mut dtls_buf, &sockets[sock_idx], peer_addr).await;
                        }
                        return true;
                    }
                    Some(PeerCmd::RemoteAnswer(sdp)) => {
                        if !offerer || remote.is_some() {
                            continue;
                        }
                        let Some(parsed) = parse_remote_sdp(&sdp) else {
                            return false;
                        };
                        let active = match parsed.setup {
                            SetupRole::Active => false,
                            SetupRole::Passive => true,
                            SetupRole::Actpass => return false,
                        };
                        dtls_active = Some(active);
                        populate_pairs(&mut pairs, &candidates, &parsed, controlling);
                        for (sock_idx, addr) in early_prflx.drain(..) {
                            ensure_pair(&mut pairs, sock_idx, addr, controlling);
                        }
                        remote = Some(parsed);
                        last_pace = Instant::now() - ICE_PACING;
                    }
                    Some(PeerCmd::Send(frame)) => {
                        let (Some((sock_idx, peer_addr)), Some(ref mut st), Some(ref mut d)) =
                            (selected, sctp.as_mut(), dtls.as_mut()) else {
                            return false;
                        };
                        if !st.open || frame.len() > MAX_MESSAGE_SIZE {
                            return false;
                        }
                        let Some(ref mut assoc) = st.assoc else {
                            return false;
                        };
                        let now = Instant::now();
                        let Ok(mut stream) = assoc.stream(0) else {
                            return false;
                        };
                        let write_res = if frame.is_empty() {
                            stream.write_chunk_with_ppi(
                                now,
                                &Bytes::from_static(&[0]),
                                PayloadProtocolIdentifier::BinaryEmpty,
                            )
                        } else {
                            stream.write_chunk_with_ppi(
                                now,
                                &Bytes::from(frame),
                                PayloadProtocolIdentifier::Binary,
                            )
                        };
                        if write_res.is_err() {
                            return false;
                        }
                        if !drive_sctp(
                            &inner,
                            epoch,
                            st,
                            d,
                            &mut dtls_buf,
                            &mut dtls_timeout,
                            &mut peer_cert_verified,
                            &mut dtls_connected,
                            remote.as_ref().unwrap(),
                            &sockets[sock_idx],
                            peer_addr,
                            now,
                        )
                        .await
                        {
                            return false;
                        }
                    }
                }
            }
            pkt = udp_rx.recv() => {
                let Some((sock_idx, src_addr, data)) = pkt else {
                    return false;
                };
                if data.is_empty() {
                    continue;
                }
                let now = Instant::now();
                let first = data[0];
                if first <= 3 {
                    // STUN packet
                    let Some(msg) = parse_stun(&data) else { continue };
                    match msg.msg_type {
                        STUN_BINDING_REQUEST => {
                            let expected_user = match &remote {
                                Some(rem) => msg.username.as_deref() == Some(format!("{local_ufrag}:{}", rem.ufrag).as_str()),
                                None => msg.username.as_deref().is_some_and(|u| u.starts_with(&format!("{local_ufrag}:"))),
                            };
                            if !expected_user || !verify_stun_integrity(&data, &local_pwd) {
                                continue;
                            }
                            // RFC 8445 role conflict check.
                            if let Some(peer_tb) = msg.ice_controlling
                                && controlling
                            {
                                if tie_breaker >= peer_tb {
                                    let err = build_stun_error(&msg.txid, 487, "Role Conflict", &local_pwd);
                                    let _ = sockets[sock_idx].send_to(&err, src_addr).await;
                                    continue;
                                } else {
                                    controlling = false;
                                }
                            } else if let Some(peer_tb) = msg.ice_controlled
                                && !controlling
                            {
                                if tie_breaker < peer_tb {
                                    let err = build_stun_error(&msg.txid, 487, "Role Conflict", &local_pwd);
                                    let _ = sockets[sock_idx].send_to(&err, src_addr).await;
                                    continue;
                                } else {
                                    controlling = true;
                                }
                            }
                            let resp = build_stun_binding_success(&msg.txid, src_addr, &local_pwd);
                            let _ = sockets[sock_idx].send_to(&resp, src_addr).await;
                            if selected == Some((sock_idx, src_addr)) {
                                last_activity = now;
                            }
                            if let Some(ref rem) = remote {
                                let pair = ensure_pair(&mut pairs, sock_idx, src_addr, controlling);
                                if !controlling && msg.use_candidate {
                                    pair.nominated = true;
                                    if selected.is_none() {
                                        selected = Some((sock_idx, src_addr));
                                        last_activity = now;
                                        next_consent = Some(now + CONSENT_INTERVAL);
                                    }
                                }
                                // Triggered check back to this peer if not yet succeeded.
                                if pair.state == PairState::Waiting || (pair.state == PairState::InProgress && selected.is_none()) {
                                    let txid = random_txid();
                                    let use_cand = controlling && pair.state == PairState::Succeeded;
                                    let req = build_ice_binding_request(
                                        &txid,
                                        &rem.ufrag,
                                        &local_ufrag,
                                        &rem.pwd,
                                        controlling,
                                        tie_breaker,
                                        prflx_priority(sock_idx),
                                        use_cand,
                                    );
                                    let _ = sockets[sock_idx].send_to(&req, src_addr).await;
                                    pair.state = PairState::InProgress;
                                    pair.last_txid = Some(txid);
                                    pair.checks_sent += 1;
                                    pair.next_send = now + Duration::from_millis(200);
                                }
                            } else if !early_prflx.contains(&(sock_idx, src_addr)) {
                                early_prflx.push((sock_idx, src_addr));
                            }
                        }
                        STUN_BINDING_SUCCESS => {
                            let Some(ref rem) = remote else { continue };
                            if !verify_stun_integrity(&data, &rem.pwd) {
                                continue;
                            }
                            if consent_txid == Some(msg.txid) && selected == Some((sock_idx, src_addr)) {
                                consent_txid = None;
                                last_activity = now;
                                continue;
                            }
                            if let Some(pair) = pairs.iter_mut().find(|p| {
                                p.sock_idx == sock_idx
                                    && (p.last_txid == Some(msg.txid) || p.nominating_txid == Some(msg.txid))
                            }) {
                                let was_nominating = pair.nominating_txid == Some(msg.txid);
                                pair.state = PairState::Succeeded;
                                if controlling {
                                    if was_nominating {
                                        pair.nominated = true;
                                        if selected.is_none() {
                                            selected = Some((sock_idx, pair.remote_addr));
                                            last_activity = now;
                                            next_consent = Some(now + CONSENT_INTERVAL);
                                        }
                                    } else if selected.is_none() && pair.nominating_txid.is_none() {
                                        let txid = random_txid();
                                        let req = build_ice_binding_request(
                                            &txid,
                                            &rem.ufrag,
                                            &local_ufrag,
                                            &rem.pwd,
                                            controlling,
                                            tie_breaker,
                                            prflx_priority(sock_idx),
                                            true,
                                        );
                                        let _ = sockets[sock_idx].send_to(&req, pair.remote_addr).await;
                                        pair.nominating_txid = Some(txid);
                                        pair.nominating_sent = 1;
                                        pair.next_send = now + Duration::from_millis(200);
                                    }
                                } else if pair.nominated && selected.is_none() {
                                    selected = Some((sock_idx, pair.remote_addr));
                                    last_activity = now;
                                    next_consent = Some(now + CONSENT_INTERVAL);
                                }
                            }
                        }
                        STUN_BINDING_ERROR => {
                            if msg.error_code == Some(487) {
                                controlling = !controlling;
                                for p in &mut pairs {
                                    if p.state == PairState::InProgress {
                                        p.next_send = now;
                                    }
                                }
                            }
                        }
                        _ => {}
                    }

                    // If ICE just selected a pair, start DTLS now and replay early DTLS packets.
                    if let (Some((sel_sock, sel_addr)), None, Some(active), Some(ref rem)) =
                        (selected, dtls.as_ref(), dtls_active, remote.as_ref())
                    {
                        // DTLS 1.2 client keeps ClientHello identical across HelloVerifyRequest
                        // cookie retries (required by stateless-cookie DTLS 1.2 servers like werift);
                        // auto-sense server accepts both DTLS 1.2 and DTLS 1.3 clients.
                        let mut d = if active {
                            Dtls::new_12(Arc::clone(&dtls_config), cert.clone(), now)
                        } else {
                            Dtls::new_auto(Arc::clone(&dtls_config), cert.clone(), now)
                        };
                        d.set_active(active);
                        if d.handle_timeout(now).is_err() {
                            return false;
                        }
                        for (s_idx, s_addr, pkt) in early_dtls.drain(..) {
                            if s_idx == sel_sock && s_addr == sel_addr && d.handle_packet(&pkt).is_err() {
                                return false;
                            }
                        }
                        if !drain_dtls_and_sctp(
                            &inner,
                            epoch,
                            &mut d,
                            &mut dtls_buf,
                            &mut dtls_timeout,
                            &mut peer_cert_verified,
                            &mut dtls_connected,
                            &mut sctp,
                            rem,
                            &sockets[sel_sock],
                            sel_addr,
                            now,
                        )
                        .await
                        {
                            return false;
                        }
                        dtls = Some(d);
                    }
                } else if (20..=63).contains(&first) {
                    // DTLS packet
                    if let (Some((sel_sock, sel_addr)), Some(ref mut d), Some(ref rem)) =
                        (selected, dtls.as_mut(), remote.as_ref())
                    {
                        if sock_idx != sel_sock || src_addr != sel_addr {
                            continue;
                        }
                        last_activity = now;
                        if d.handle_timeout(now).is_err() || d.handle_packet(&data).is_err() {
                            return false;
                        }
                        if !drain_dtls_and_sctp(
                            &inner,
                            epoch,
                            d,
                            &mut dtls_buf,
                            &mut dtls_timeout,
                            &mut peer_cert_verified,
                            &mut dtls_connected,
                            &mut sctp,
                            rem,
                            &sockets[sel_sock],
                            sel_addr,
                            now,
                        )
                        .await
                        {
                            return false;
                        }
                    } else if early_dtls.len() < MAX_EARLY_DTLS {
                        early_dtls.push((sock_idx, src_addr, data));
                    }
                }
            }
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(wake)) => {}
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn drain_dtls_and_sctp(
    inner: &Arc<Inner>,
    epoch: u64,
    dtls: &mut Dtls,
    dtls_buf: &mut Vec<u8>,
    dtls_timeout: &mut Option<Instant>,
    peer_cert_verified: &mut bool,
    dtls_connected: &mut bool,
    sctp: &mut Option<SctpState>,
    remote: &RemoteSdp,
    socket: &UdpSocket,
    peer_addr: SocketAddr,
    now: Instant,
) -> bool {
    let mut app_packets: Vec<Bytes> = Vec::new();
    let mut just_connected = false;
    loop {
        match dtls.poll_output(dtls_buf) {
            Output::Packet(pkt) => {
                let _ = socket.send_to(pkt, peer_addr).await;
            }
            Output::BufferTooSmall { needed } => {
                dtls_buf.resize(needed, 0);
            }
            Output::PeerCert(der) => {
                let fp: [u8; 32] = Sha256::digest(der).into();
                if fp != remote.fingerprint {
                    return false;
                }
                *peer_cert_verified = true;
            }
            Output::Connected => {
                if !*peer_cert_verified {
                    return false;
                }
                if !*dtls_connected {
                    *dtls_connected = true;
                    just_connected = true;
                }
            }
            Output::ApplicationData(data) => {
                if !*dtls_connected || !*peer_cert_verified {
                    return false;
                }
                app_packets.push(Bytes::copy_from_slice(data));
            }
            Output::CloseNotify => return false,
            Output::Timeout(t) => {
                *dtls_timeout = Some(t);
                break;
            }
            _ => {}
        }
    }

    if just_connected && sctp.is_none() {
        let local_sctp_addr = SocketAddr::from(([127, 0, 0, 1], LOCAL_SCTP_PORT));
        let remote_sctp_addr = SocketAddr::from(([127, 0, 0, 1], remote.sctp_port));
        let transport = TransportConfig::default()
            .with_sctp_port(LOCAL_SCTP_PORT)
            .with_remote_sctp_port(remote.sctp_port)
            .with_max_message_size(MAX_MESSAGE_SIZE as u32)
            .with_max_receive_message_size(MAX_MESSAGE_SIZE as u32)
            .with_max_receive_buffer_size(2 * 1024 * 1024)
            .with_max_num_outbound_streams(1024)
            .with_max_num_inbound_streams(1024)
            .with_sack_delay(Duration::from_millis(20))
            .with_slow_start_growth_limit(4);
        let endpoint_cfg = Arc::new(EndpointConfig::default());
        let server_cfg = Arc::new(ServerConfig::new(transport.clone()));
        let mut endpoint = Endpoint::new(
            local_sctp_addr,
            TransportProtocol::UDP,
            endpoint_cfg,
            Some(server_cfg),
        );
        // Initiate SCTP immediately; rtci-sctp handles RFC 9260 §5.2.1
        // simultaneous open if the peer also sends INIT.
        let Ok((handle, assoc)) =
            endpoint.connect(now, ClientConfig::new(transport), remote_sctp_addr)
        else {
            return false;
        };
        *sctp = Some(SctpState {
            endpoint,
            handle: Some(handle),
            assoc: Some(assoc),
            peer_addr: remote_sctp_addr,
            open: false,
        });
    }

    if let Some(st) = sctp.as_mut() {
        for pkt in app_packets {
            if let Some((ch, ev)) = st.endpoint.handle(now, st.peer_addr, None, pkt) {
                match ev {
                    DatagramEvent::NewAssociation(assoc) => {
                        st.handle = Some(ch);
                        st.assoc = Some(assoc);
                    }
                    DatagramEvent::AssociationEvent(ev) => {
                        if let Some(assoc) = st.assoc.as_mut() {
                            assoc.handle_event(ev);
                        }
                    }
                    _ => {}
                }
            }
        }
        if !drive_sctp(
            inner,
            epoch,
            st,
            dtls,
            dtls_buf,
            dtls_timeout,
            peer_cert_verified,
            dtls_connected,
            remote,
            socket,
            peer_addr,
            now,
        )
        .await
        {
            return false;
        }
    }

    true
}

#[allow(clippy::too_many_arguments)]
async fn drive_sctp(
    inner: &Arc<Inner>,
    epoch: u64,
    st: &mut SctpState,
    dtls: &mut Dtls,
    dtls_buf: &mut Vec<u8>,
    dtls_timeout: &mut Option<Instant>,
    peer_cert_verified: &mut bool,
    dtls_connected: &mut bool,
    remote: &RemoteSdp,
    socket: &UdpSocket,
    peer_addr: SocketAddr,
    now: Instant,
) -> bool {
    let mut outbound: Vec<Bytes> = Vec::new();
    while let Some(t) = st.endpoint.poll_transmit() {
        if let Payload::RawEncode(pkts) = t.message {
            outbound.extend(pkts);
        }
    }
    if let Some(assoc) = st.assoc.as_mut() {
        while let Some(event) = assoc.poll() {
            match event {
                Event::Connected => {
                    let _ = assoc.open_stream(0, PayloadProtocolIdentifier::Binary);
                    while assoc.accept_stream().is_some() {}
                    if !st.open {
                        st.open = true;
                        if inner.mark_open(epoch) && inner.events.send(DirectEvent::Up).is_err() {
                            return false;
                        }
                    }
                }
                Event::HandshakeFailed { .. }
                | Event::AssociationLost { .. }
                | Event::AssociationClosed { .. } => {
                    return false;
                }
                Event::Stream(StreamEvent::Finished { id: 0 })
                | Event::Stream(StreamEvent::Stopped { id: 0, .. }) => {
                    return false;
                }
                _ => {}
            }
        }

        while assoc.accept_stream().is_some() {}
        if st.open
            && let Ok(mut stream) = assoc.stream(0)
        {
            loop {
                match stream.read_sctp() {
                    Ok(Some(chunks)) => match chunks.ppi {
                        PayloadProtocolIdentifier::BinaryEmpty => {
                            if inner.events.send(DirectEvent::Receive(Vec::new())).is_err() {
                                return false;
                            }
                        }
                        PayloadProtocolIdentifier::Binary => {
                            let Ok(payload) = chunks.into_payload(MAX_MESSAGE_SIZE) else {
                                return false;
                            };
                            if inner.events.send(DirectEvent::Receive(payload.to_vec())).is_err() {
                                return false;
                            }
                        }
                        _ => {}
                    },
                    Ok(None) => break,
                    Err(_) => return false,
                }
            }
        }

        while let Some(ev) = assoc.poll_endpoint_event() {
            if let Some(ch) = st.handle {
                st.endpoint.handle_event(ch, ev);
            }
        }
        while let Some(t) = assoc.poll_transmit(now) {
            if let Payload::RawEncode(pkts) = t.message {
                outbound.extend(pkts);
            }
        }
    }
    while let Some(t) = st.endpoint.poll_transmit() {
        if let Payload::RawEncode(pkts) = t.message {
            outbound.extend(pkts);
        }
    }

    // Flush each SCTP packet through DTLS immediately so dimpl's TX queue stays shallow.
    for pkt in outbound {
        if dtls.handle_timeout(now).is_err() || dtls.send_application_data(&pkt).is_err() {
            return false;
        }
        loop {
            match dtls.poll_output(dtls_buf) {
                Output::Packet(wire) => {
                    let _ = socket.send_to(wire, peer_addr).await;
                }
                Output::BufferTooSmall { needed } => {
                    dtls_buf.resize(needed, 0);
                }
                Output::PeerCert(der) => {
                    let fp: [u8; 32] = Sha256::digest(der).into();
                    if fp != remote.fingerprint {
                        return false;
                    }
                    *peer_cert_verified = true;
                }
                Output::Connected => {
                    if !*peer_cert_verified {
                        return false;
                    }
                    *dtls_connected = true;
                }
                Output::CloseNotify => return false,
                Output::Timeout(t) => {
                    *dtls_timeout = Some(t);
                    break;
                }
                _ => {}
            }
        }
    }
    true
}

async fn flush_dtls_packets(
    dtls: &mut Dtls,
    dtls_buf: &mut Vec<u8>,
    socket: &UdpSocket,
    peer_addr: SocketAddr,
) {
    loop {
        match dtls.poll_output(dtls_buf) {
            Output::Packet(wire) => {
                let _ = socket.send_to(wire, peer_addr).await;
            }
            Output::BufferTooSmall { needed } => {
                dtls_buf.resize(needed, 0);
            }
            Output::Timeout(_) | Output::CloseNotify => break,
            _ => {}
        }
    }
}

// ============================================================================
// ICE gathering & candidate pair helpers
// ============================================================================

fn spawn_udp_reader(
    sock_idx: usize,
    socket: Arc<UdpSocket>,
    tx: UnboundedSender<(usize, SocketAddr, Vec<u8>)>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut buf = vec![0u8; 65_536];
        while let Ok((n, addr)) = socket.recv_from(&mut buf).await {
            if tx.send((sock_idx, addr, buf[..n].to_vec())).is_err() {
                break;
            }
        }
    })
}

async fn bind_local_sockets() -> (Vec<Arc<UdpSocket>>, Vec<LocalCandidate>) {
    let ips = gather_local_ips();
    let mut sockets = Vec::new();
    let mut candidates = Vec::new();
    for (i, ip) in ips.into_iter().take(MAX_LOCAL_SOCKETS).enumerate() {
        let Ok(sock) = UdpSocket::bind(SocketAddr::new(ip, 0)).await else {
            continue;
        };
        let Ok(local) = sock.local_addr() else {
            continue;
        };
        let sock_idx = sockets.len();
        sockets.push(Arc::new(sock));
        candidates.push(LocalCandidate {
            sock_idx,
            addr: local,
            kind: CandidateKind::Host,
            raddr: None,
            priority: host_priority(i),
            foundation: format!("h{sock_idx}"),
        });
    }
    (sockets, candidates)
}

fn host_priority(index: usize) -> u32 {
    let local_pref = 65_535u32.saturating_sub(index as u32);
    (126u32 << 24) | (local_pref << 8) | 255
}

fn prflx_priority(index: usize) -> u32 {
    let local_pref = 65_535u32.saturating_sub(index as u32);
    (110u32 << 24) | (local_pref << 8) | 255
}

fn srflx_priority(index: usize) -> u32 {
    let local_pref = 65_535u32.saturating_sub(index as u32);
    (100u32 << 24) | (local_pref << 8) | 255
}

fn pair_priority(controlling_prio: u32, controlled_prio: u32) -> u64 {
    let g = controlling_prio as u64;
    let d = controlled_prio as u64;
    (g.min(d) << 32) + 2 * g.max(d) + u64::from(g > d)
}

fn populate_pairs(
    pairs: &mut Vec<CandidatePair>,
    local: &[LocalCandidate],
    remote: &RemoteSdp,
    controlling: bool,
) {
    let now = Instant::now();
    // Deduplicate local sockets (a socket may have both host and srflx candidates).
    let mut best_local: Vec<(usize, IpAddr, u32)> = Vec::new();
    for c in local {
        if !best_local.iter().any(|(idx, _, _)| *idx == c.sock_idx) {
            best_local.push((c.sock_idx, c.addr.ip(), c.priority));
        }
    }
    for &(sock_idx, local_ip, local_prio) in &best_local {
        for rc in &remote.candidates {
            if local_ip.is_ipv4() != rc.addr.is_ipv4() {
                continue;
            }
            if pairs.iter().any(|p| p.sock_idx == sock_idx && p.remote_addr == rc.addr) {
                continue;
            }
            let prio = if controlling {
                pair_priority(local_prio, rc.priority)
            } else {
                pair_priority(rc.priority, local_prio)
            };
            pairs.push(CandidatePair {
                sock_idx,
                remote_addr: rc.addr,
                pair_prio: prio,
                state: PairState::Waiting,
                nominated: false,
                checks_sent: 0,
                next_send: now,
                last_txid: None,
                nominating_txid: None,
                nominating_sent: 0,
            });
        }
    }
    pairs.sort_by(|a, b| b.pair_prio.cmp(&a.pair_prio));
}

fn ensure_pair(
    pairs: &mut Vec<CandidatePair>,
    sock_idx: usize,
    remote_addr: SocketAddr,
    controlling: bool,
) -> &mut CandidatePair {
    if let Some(pos) = pairs.iter().position(|p| p.sock_idx == sock_idx && p.remote_addr == remote_addr) {
        return &mut pairs[pos];
    }
    let lp = host_priority(sock_idx);
    let rp = prflx_priority(0);
    let prio = if controlling { pair_priority(lp, rp) } else { pair_priority(rp, lp) };
    pairs.push(CandidatePair {
        sock_idx,
        remote_addr,
        pair_prio: prio,
        state: PairState::Waiting,
        nominated: false,
        checks_sent: 0,
        next_send: Instant::now(),
        last_txid: None,
        nominating_txid: None,
        nominating_sent: 0,
    });
    let last = pairs.len() - 1;
    &mut pairs[last]
}

fn next_due_pair(pairs: &mut [CandidatePair], now: Instant) -> Option<&mut CandidatePair> {
    // Prefer nominating an already succeeded pair, then Waiting, then InProgress due for retry.
    if let Some(i) = pairs
        .iter()
        .position(|p| p.state == PairState::Succeeded && p.nominating_txid.is_some() && p.next_send <= now)
    {
        return Some(&mut pairs[i]);
    }
    if let Some(i) = pairs.iter().position(|p| p.state == PairState::Waiting) {
        return Some(&mut pairs[i]);
    }
    pairs
        .iter_mut()
        .find(|p| p.state == PairState::InProgress && p.next_send <= now)
}

enum GatherOutcome {
    Done,
    Closed,
}

fn parse_stun_url(url: &str) -> Option<String> {
    let rest = url
        .strip_prefix("stun://")
        .or_else(|| url.strip_prefix("stun:"))?;
    let host_port = rest.split('?').next()?.trim();
    if host_port.is_empty() {
        return None;
    }
    if host_port.starts_with('[') {
        if host_port.contains("]:") {
            Some(host_port.to_owned())
        } else {
            Some(format!("{host_port}:3478"))
        }
    } else if host_port.contains(':') {
        Some(host_port.to_owned())
    } else {
        Some(format!("{host_port}:3478"))
    }
}

#[allow(clippy::too_many_arguments)]
async fn gather_stun_srflx(
    host_port: &str,
    sockets: &mut Vec<Arc<UdpSocket>>,
    candidates: &mut Vec<LocalCandidate>,
    guards: &mut SocketGuards,
    udp_tx: &UnboundedSender<(usize, SocketAddr, Vec<u8>)>,
    udp_rx: &mut mpsc::UnboundedReceiver<(usize, SocketAddr, Vec<u8>)>,
    cmd_rx: &mut mpsc::UnboundedReceiver<PeerCmd>,
) -> GatherOutcome {
    let deadline = tokio::time::Instant::now() + GATHER_TIMEOUT;
    let resolved = tokio::select! {
        res = tokio::net::lookup_host(host_port) => match res {
            Ok(addrs) => addrs.collect::<Vec<_>>(),
            Err(_) => return GatherOutcome::Done,
        },
        cmd = cmd_rx.recv() => {
            if matches!(cmd, None | Some(PeerCmd::Close)) {
                return GatherOutcome::Closed;
            }
            return GatherOutcome::Done;
        }
        _ = tokio::time::sleep_until(deadline) => return GatherOutcome::Done,
    };
    let Some(&stun_addr) = resolved.iter().find(|a| a.is_ipv4()).or_else(|| resolved.first()) else {
        return GatherOutcome::Done;
    };

    // Determine which local IP routes to `stun_addr` so the srflx candidate shares
    // the exact socket used for ICE traffic on that interface.
    let probe_bind = if stun_addr.is_ipv4() {
        SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))
    } else {
        SocketAddr::from((Ipv6Addr::UNSPECIFIED, 0))
    };
    let route_ip = match UdpSocket::bind(probe_bind).await {
        Ok(probe) if probe.connect(stun_addr).await.is_ok() => probe.local_addr().ok().map(|a| a.ip()),
        _ => None,
    };
    let sock_idx = if let Some(ip) = route_ip
        && let Some(idx) = sockets.iter().position(|s| s.local_addr().ok().map(|a| a.ip()) == Some(ip))
    {
        idx
    } else if let Some(ip) = route_ip
        && let Ok(sock) = UdpSocket::bind(SocketAddr::new(ip, 0)).await
        && let Ok(local) = sock.local_addr()
    {
        let idx = sockets.len();
        let sock = Arc::new(sock);
        guards.0.push(spawn_udp_reader(idx, Arc::clone(&sock), udp_tx.clone()));
        sockets.push(sock);
        candidates.push(LocalCandidate {
            sock_idx: idx,
            addr: local,
            kind: CandidateKind::Host,
            raddr: None,
            priority: host_priority(idx),
            foundation: format!("h{idx}"),
        });
        idx
    } else if let Some(idx) = sockets
        .iter()
        .position(|s| s.local_addr().ok().is_some_and(|a| a.is_ipv4() == stun_addr.is_ipv4()))
    {
        idx
    } else {
        return GatherOutcome::Done;
    };

    let txid = random_txid();
    let req = build_plain_stun_binding_request(&txid);
    let mut attempts = 0u32;
    let mut next_send = tokio::time::Instant::now();

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return GatherOutcome::Done;
        }
        if attempts < 5 && now >= next_send {
            let _ = sockets[sock_idx].send_to(&req, stun_addr).await;
            let delay = Duration::from_millis(200u64 << attempts.min(3));
            attempts += 1;
            next_send = (now + delay).min(deadline);
        }
        let wake = if attempts < 5 { next_send } else { deadline };
        tokio::select! {
            pkt = udp_rx.recv() => {
                let Some((idx, src, data)) = pkt else { return GatherOutcome::Done };
                if idx != sock_idx || src != stun_addr {
                    continue;
                }
                if let Some(msg) = parse_stun(&data)
                    && msg.msg_type == STUN_BINDING_SUCCESS
                    && msg.txid == txid
                    && let Some(mapped) = msg.mapped_addr
                {
                    if let Ok(local) = sockets[sock_idx].local_addr()
                        && mapped != local
                        && !candidates.iter().any(|c| c.addr == mapped)
                    {
                        candidates.push(LocalCandidate {
                            sock_idx,
                            addr: mapped,
                            kind: CandidateKind::Srflx,
                            raddr: Some(local),
                            priority: srflx_priority(sock_idx),
                            foundation: format!("s{sock_idx}"),
                        });
                    }
                    return GatherOutcome::Done;
                }
            }
            cmd = cmd_rx.recv() => {
                if matches!(cmd, None | Some(PeerCmd::Close)) {
                    return GatherOutcome::Closed;
                }
            }
            _ = tokio::time::sleep_until(wake) => {}
        }
    }
}

/// Enumerates non-loopback local IPv4/IPv6 addresses via `getifaddrs`, falling
/// back to `127.0.0.1` only when no other address exists (RFC 8445 §5.1.1.1).
fn gather_local_ips() -> Vec<IpAddr> {
    let mut ipv4 = Vec::new();
    let mut ipv6 = Vec::new();
    let mut ifaddrs: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: `getifaddrs` initializes `ifaddrs` on success; freed via `freeifaddrs` below.
    if unsafe { libc::getifaddrs(&mut ifaddrs) } == 0 {
        let mut cur = ifaddrs;
        while !cur.is_null() {
            // SAFETY: `cur` is a valid node in the linked list returned by `getifaddrs`.
            let ifa = unsafe { &*cur };
            let up = (ifa.ifa_flags & (libc::IFF_UP as u32)) != 0;
            if up && !ifa.ifa_addr.is_null() {
                // SAFETY: `ifa_addr` is non-null and `sa_family` determines its concrete layout.
                let family = unsafe { (*ifa.ifa_addr).sa_family as i32 };
                if family == libc::AF_INET {
                    // SAFETY: `sa_family == AF_INET` guarantees `sockaddr_in`.
                    let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
                    let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                    if !ip.is_loopback()
                        && !ip.is_unspecified()
                        && !ip.is_link_local()
                        && !ip.is_multicast()
                        && !ipv4.contains(&IpAddr::V4(ip))
                    {
                        ipv4.push(IpAddr::V4(ip));
                    }
                } else if family == libc::AF_INET6 {
                    // SAFETY: `sa_family == AF_INET6` guarantees `sockaddr_in6`.
                    let sin6 = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in6) };
                    let ip = Ipv6Addr::from(sin6.sin6_addr.s6_addr);
                    let link_local = (ip.segments()[0] & 0xffc0) == 0xfe80;
                    if !ip.is_loopback()
                        && !ip.is_unspecified()
                        && !ip.is_multicast()
                        && !link_local
                        && !ipv6.contains(&IpAddr::V6(ip))
                    {
                        ipv6.push(IpAddr::V6(ip));
                    }
                }
            }
            cur = ifa.ifa_next;
        }
        // SAFETY: `ifaddrs` was allocated by `getifaddrs`.
        unsafe { libc::freeifaddrs(ifaddrs) };
    }
    ipv4.extend(ipv6);
    if ipv4.is_empty() {
        ipv4.push(IpAddr::V4(Ipv4Addr::LOCALHOST));
    }
    ipv4
}

// ============================================================================
// SDP formatting and parsing (data-channel-only m=application section)
// ============================================================================

fn build_local_sdp(
    ufrag: &str,
    pwd: &str,
    fingerprint: &str,
    setup: SetupRole,
    mid: &str,
    candidates: &[LocalCandidate],
) -> String {
    let sess_id = random_u64() & 0x7fff_ffff_ffff_ffff;
    let setup_str = match setup {
        SetupRole::Actpass => "actpass",
        SetupRole::Active => "active",
        SetupRole::Passive => "passive",
    };
    let mut sdp = String::with_capacity(512);
    sdp.push_str("v=0\r\n");
    sdp.push_str(&format!("o=- {sess_id} 2 IN IP4 127.0.0.1\r\n"));
    sdp.push_str("s=-\r\n");
    sdp.push_str("t=0 0\r\n");
    sdp.push_str(&format!("a=group:BUNDLE {mid}\r\n"));
    sdp.push_str("a=msid-semantic: WMS\r\n");
    sdp.push_str("m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n");
    sdp.push_str("c=IN IP4 0.0.0.0\r\n");
    sdp.push_str(&format!("a=ice-ufrag:{ufrag}\r\n"));
    sdp.push_str(&format!("a=ice-pwd:{pwd}\r\n"));
    sdp.push_str(&format!("a=fingerprint:sha-256 {fingerprint}\r\n"));
    sdp.push_str(&format!("a=setup:{setup_str}\r\n"));
    sdp.push_str(&format!("a=mid:{mid}\r\n"));
    sdp.push_str(&format!("a=sctp-port:{LOCAL_SCTP_PORT}\r\n"));
    sdp.push_str(&format!("a=max-message-size:{MAX_MESSAGE_SIZE}\r\n"));
    for c in candidates {
        match c.kind {
            CandidateKind::Host => {
                sdp.push_str(&format!(
                    "a=candidate:{} 1 udp {} {} {} typ host\r\n",
                    c.foundation,
                    c.priority,
                    c.addr.ip(),
                    c.addr.port()
                ));
            }
            CandidateKind::Srflx => {
                let raddr = c.raddr.unwrap_or(c.addr);
                sdp.push_str(&format!(
                    "a=candidate:{} 1 udp {} {} {} typ srflx raddr {} rport {}\r\n",
                    c.foundation,
                    c.priority,
                    c.addr.ip(),
                    c.addr.port(),
                    raddr.ip(),
                    raddr.port()
                ));
            }
        }
    }
    sdp.push_str("a=end-of-candidates\r\n");
    sdp
}

fn parse_remote_sdp(sdp: &str) -> Option<RemoteSdp> {
    let mut session_ufrag: Option<String> = None;
    let mut session_pwd: Option<String> = None;
    let mut session_fp: Option<[u8; 32]> = None;

    let mut in_app = false;
    let mut seen_media = false;
    let mut ufrag: Option<String> = None;
    let mut pwd: Option<String> = None;
    let mut fingerprint: Option<[u8; 32]> = None;
    let mut setup: Option<SetupRole> = None;
    let mut mid: Option<String> = None;
    let mut sctp_port: u16 = LOCAL_SCTP_PORT;
    let mut candidates = Vec::new();

    for raw_line in sdp.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(media) = line.strip_prefix("m=") {
            seen_media = true;
            in_app = media.starts_with("application ");
            continue;
        }
        let Some(attr) = line.strip_prefix("a=") else {
            continue;
        };
        if !seen_media {
            if let Some(v) = attr.strip_prefix("ice-ufrag:") {
                session_ufrag = Some(v.trim().to_owned());
            } else if let Some(v) = attr.strip_prefix("ice-pwd:") {
                session_pwd = Some(v.trim().to_owned());
            } else if let Some(v) = attr.strip_prefix("fingerprint:") {
                if let Some(fp) = parse_fingerprint(v) {
                    session_fp = Some(fp);
                }
            }
            continue;
        }
        if !in_app {
            continue;
        }
        if let Some(v) = attr.strip_prefix("ice-ufrag:") {
            ufrag = Some(v.trim().to_owned());
        } else if let Some(v) = attr.strip_prefix("ice-pwd:") {
            pwd = Some(v.trim().to_owned());
        } else if let Some(v) = attr.strip_prefix("fingerprint:") {
            if let Some(fp) = parse_fingerprint(v) {
                fingerprint = Some(fp);
            }
        } else if let Some(v) = attr.strip_prefix("setup:") {
            setup = match v.trim() {
                "actpass" => Some(SetupRole::Actpass),
                "active" => Some(SetupRole::Active),
                "passive" => Some(SetupRole::Passive),
                _ => None,
            };
        } else if let Some(v) = attr.strip_prefix("mid:") {
            mid = Some(v.trim().to_owned());
        } else if let Some(v) = attr.strip_prefix("sctp-port:") {
            if let Ok(port) = v.trim().parse::<u16>()
                && port > 0
            {
                sctp_port = port;
            }
        } else if let Some(v) = attr.strip_prefix("sctpmap:") {
            if let Some(first) = v.split_whitespace().next()
                && let Ok(port) = first.parse::<u16>()
                && port > 0
            {
                sctp_port = port;
            }
        } else if let Some(v) = attr.strip_prefix("candidate:")
            && let Some(cand) = parse_candidate(v)
        {
            candidates.push(cand);
        }
    }

    Some(RemoteSdp {
        ufrag: ufrag.or(session_ufrag).filter(|s| !s.is_empty())?,
        pwd: pwd.or(session_pwd).filter(|s| !s.is_empty())?,
        fingerprint: fingerprint.or(session_fp)?,
        setup: setup?,
        mid: mid.unwrap_or_else(|| "0".to_owned()),
        sctp_port,
        candidates,
    })
}

fn parse_fingerprint(value: &str) -> Option<[u8; 32]> {
    let mut parts = value.split_whitespace();
    let algo = parts.next()?;
    let hex = parts.next()?;
    if !algo.eq_ignore_ascii_case("sha-256") {
        return None;
    }
    let mut out = [0u8; 32];
    let mut iter = hex.split(':');
    for slot in &mut out {
        let pair = iter.next()?;
        if pair.len() != 2 {
            return None;
        }
        *slot = u8::from_str_radix(pair, 16).ok()?;
    }
    if iter.next().is_some() {
        return None;
    }
    Some(out)
}

fn parse_candidate(value: &str) -> Option<RemoteCandidate> {
    let parts: Vec<&str> = value.split_whitespace().collect();
    if parts.len() < 8 {
        return None;
    }
    let component: u32 = parts[1].parse().ok()?;
    if component != 1 || !parts[2].eq_ignore_ascii_case("udp") {
        return None;
    }
    let priority: u32 = parts[3].parse().ok()?;
    // mDNS `.local` hostnames are skipped here; peer-reflexive triggered checks handle them.
    let ip: IpAddr = parts[4].parse().ok()?;
    let port: u16 = parts[5].parse().ok()?;
    if port == 0 {
        return None;
    }
    Some(RemoteCandidate { addr: SocketAddr::new(ip, port), priority })
}

// ============================================================================
// STUN wire codec (RFC 5389 / RFC 8445)
// ============================================================================

struct StunMessage {
    msg_type: u16,
    txid: [u8; 12],
    username: Option<String>,
    mapped_addr: Option<SocketAddr>,
    use_candidate: bool,
    ice_controlling: Option<u64>,
    ice_controlled: Option<u64>,
    error_code: Option<u16>,
}

fn parse_stun(data: &[u8]) -> Option<StunMessage> {
    if data.len() < 20 {
        return None;
    }
    let msg_type = u16::from_be_bytes([data[0], data[1]]);
    let msg_len = u16::from_be_bytes([data[2], data[3]]) as usize;
    let magic = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
    if magic != STUN_MAGIC || !msg_len.is_multiple_of(4) || 20 + msg_len > data.len() {
        return None;
    }
    let mut txid = [0u8; 12];
    txid.copy_from_slice(&data[8..20]);

    let mut username = None;
    let mut mapped_addr = None;
    let mut use_candidate = false;
    let mut ice_controlling = None;
    let mut ice_controlled = None;
    let mut error_code = None;

    let mut pos = 20;
    let end = 20 + msg_len;
    while pos + 4 <= end {
        let attr_type = u16::from_be_bytes([data[pos], data[pos + 1]]);
        let attr_len = u16::from_be_bytes([data[pos + 2], data[pos + 3]]) as usize;
        pos += 4;
        if pos + attr_len > end {
            return None;
        }
        let val = &data[pos..pos + attr_len];
        match attr_type {
            ATTR_USERNAME => {
                username = std::str::from_utf8(val).ok().map(str::to_owned);
            }
            ATTR_XOR_MAPPED_ADDRESS => {
                mapped_addr = decode_xor_mapped_addr(val, &txid);
            }
            ATTR_MAPPED_ADDRESS if mapped_addr.is_none() => {
                mapped_addr = decode_mapped_addr(val);
            }
            ATTR_USE_CANDIDATE => {
                use_candidate = true;
            }
            ATTR_ICE_CONTROLLING if val.len() == 8 => {
                ice_controlling = Some(u64::from_be_bytes(val.try_into().unwrap()));
            }
            ATTR_ICE_CONTROLLED if val.len() == 8 => {
                ice_controlled = Some(u64::from_be_bytes(val.try_into().unwrap()));
            }
            ATTR_ERROR_CODE if val.len() >= 4 => {
                let class = (val[2] & 0x07) as u16;
                let number = val[3] as u16;
                error_code = Some(class * 100 + number);
            }
            ATTR_FINGERPRINT if val.len() == 4 => {
                let expected = crc32_ieee(&data[..pos - 4]) ^ STUN_FINGERPRINT_XOR;
                let actual = u32::from_be_bytes(val.try_into().unwrap());
                if expected != actual {
                    return None;
                }
            }
            _ => {}
        }
        pos += (attr_len + 3) & !3;
    }

    Some(StunMessage {
        msg_type,
        txid,
        username,
        mapped_addr,
        use_candidate,
        ice_controlling,
        ice_controlled,
        error_code,
    })
}

fn verify_stun_integrity(data: &[u8], pwd: &str) -> bool {
    if data.len() < 20 {
        return false;
    }
    let msg_len = u16::from_be_bytes([data[2], data[3]]) as usize;
    let end = 20 + msg_len;
    if end > data.len() {
        return false;
    }
    let mut pos = 20;
    while pos + 4 <= end {
        let attr_type = u16::from_be_bytes([data[pos], data[pos + 1]]);
        let attr_len = u16::from_be_bytes([data[pos + 2], data[pos + 3]]) as usize;
        let attr_start = pos;
        pos += 4;
        if pos + attr_len > end {
            return false;
        }
        if attr_type == ATTR_MESSAGE_INTEGRITY {
            if attr_len != 20 {
                return false;
            }
            // RFC 5389 §15.4: length field includes up to the end of MESSAGE-INTEGRITY.
            let adjusted_len = ((attr_start + 24) - 20) as u16;
            let mut mac = Hmac::<Sha1>::new_from_slice(pwd.as_bytes()).expect("hmac key");
            mac.update(&data[0..2]);
            mac.update(&adjusted_len.to_be_bytes());
            mac.update(&data[4..attr_start]);
            return mac.verify_slice(&data[pos..pos + 20]).is_ok();
        }
        pos += (attr_len + 3) & !3;
    }
    false
}

fn decode_xor_mapped_addr(val: &[u8], txid: &[u8; 12]) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let port = u16::from_be_bytes([val[2], val[3]]) ^ ((STUN_MAGIC >> 16) as u16);
    match val[1] {
        0x01 if val.len() >= 8 => {
            let raw = u32::from_be_bytes([val[4], val[5], val[6], val[7]]) ^ STUN_MAGIC;
            Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(raw)), port))
        }
        0x02 if val.len() >= 20 => {
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC.to_be_bytes());
            mask[4..16].copy_from_slice(txid);
            let mut octets = [0u8; 16];
            for i in 0..16 {
                octets[i] = val[4 + i] ^ mask[i];
            }
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port))
        }
        _ => None,
    }
}

fn decode_mapped_addr(val: &[u8]) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let port = u16::from_be_bytes([val[2], val[3]]);
    match val[1] {
        0x01 if val.len() >= 8 => {
            Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(val[4], val[5], val[6], val[7])), port))
        }
        0x02 if val.len() >= 20 => {
            let octets: [u8; 16] = val[4..20].try_into().ok()?;
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port))
        }
        _ => None,
    }
}

fn push_stun_attr(buf: &mut Vec<u8>, attr_type: u16, value: &[u8]) {
    buf.extend_from_slice(&attr_type.to_be_bytes());
    buf.extend_from_slice(&(value.len() as u16).to_be_bytes());
    buf.extend_from_slice(value);
    let pad = (4 - (value.len() % 4)) % 4;
    buf.resize(buf.len() + pad, 0);
}

fn finalize_stun_with_auth(buf: &mut Vec<u8>, pwd: &str) {
    // Adjust length to include MESSAGE-INTEGRITY (24 bytes) before computing HMAC.
    let len_with_mi = (buf.len() - 20 + 24) as u16;
    buf[2..4].copy_from_slice(&len_with_mi.to_be_bytes());
    let mut mac = Hmac::<Sha1>::new_from_slice(pwd.as_bytes()).expect("hmac key");
    mac.update(buf);
    let tag = mac.finalize().into_bytes();
    push_stun_attr(buf, ATTR_MESSAGE_INTEGRITY, &tag);

    // Adjust length to include FINGERPRINT (8 bytes) before computing CRC-32.
    let len_with_fp = (buf.len() - 20 + 8) as u16;
    buf[2..4].copy_from_slice(&len_with_fp.to_be_bytes());
    let fp = crc32_ieee(buf) ^ STUN_FINGERPRINT_XOR;
    push_stun_attr(buf, ATTR_FINGERPRINT, &fp.to_be_bytes());
}

fn init_stun(msg_type: u16, txid: &[u8; 12]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(128);
    buf.extend_from_slice(&msg_type.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC.to_be_bytes());
    buf.extend_from_slice(txid);
    buf
}

fn build_plain_stun_binding_request(txid: &[u8; 12]) -> Vec<u8> {
    init_stun(STUN_BINDING_REQUEST, txid)
}

#[allow(clippy::too_many_arguments)]
fn build_ice_binding_request(
    txid: &[u8; 12],
    remote_ufrag: &str,
    local_ufrag: &str,
    remote_pwd: &str,
    controlling: bool,
    tie_breaker: u64,
    priority: u32,
    use_candidate: bool,
) -> Vec<u8> {
    let mut buf = init_stun(STUN_BINDING_REQUEST, txid);
    let username = format!("{remote_ufrag}:{local_ufrag}");
    push_stun_attr(&mut buf, ATTR_USERNAME, username.as_bytes());
    push_stun_attr(&mut buf, ATTR_PRIORITY, &priority.to_be_bytes());
    let role_attr = if controlling { ATTR_ICE_CONTROLLING } else { ATTR_ICE_CONTROLLED };
    push_stun_attr(&mut buf, role_attr, &tie_breaker.to_be_bytes());
    if use_candidate {
        push_stun_attr(&mut buf, ATTR_USE_CANDIDATE, &[]);
    }
    finalize_stun_with_auth(&mut buf, remote_pwd);
    buf
}

fn build_stun_binding_success(txid: &[u8; 12], peer: SocketAddr, local_pwd: &str) -> Vec<u8> {
    let mut buf = init_stun(STUN_BINDING_SUCCESS, txid);
    let xport = peer.port() ^ ((STUN_MAGIC >> 16) as u16);
    match peer.ip() {
        IpAddr::V4(ip) => {
            let mut val = [0u8; 8];
            val[1] = 0x01;
            val[2..4].copy_from_slice(&xport.to_be_bytes());
            let xip = u32::from(ip) ^ STUN_MAGIC;
            val[4..8].copy_from_slice(&xip.to_be_bytes());
            push_stun_attr(&mut buf, ATTR_XOR_MAPPED_ADDRESS, &val);
        }
        IpAddr::V6(ip) => {
            let mut val = [0u8; 20];
            val[1] = 0x02;
            val[2..4].copy_from_slice(&xport.to_be_bytes());
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC.to_be_bytes());
            mask[4..16].copy_from_slice(txid);
            let octets = ip.octets();
            for i in 0..16 {
                val[4 + i] = octets[i] ^ mask[i];
            }
            push_stun_attr(&mut buf, ATTR_XOR_MAPPED_ADDRESS, &val);
        }
    }
    finalize_stun_with_auth(&mut buf, local_pwd);
    buf
}

fn build_stun_error(txid: &[u8; 12], code: u16, reason: &str, local_pwd: &str) -> Vec<u8> {
    let mut buf = init_stun(STUN_BINDING_ERROR, txid);
    let mut val = Vec::with_capacity(4 + reason.len());
    val.extend_from_slice(&[0, 0, (code / 100) as u8, (code % 100) as u8]);
    val.extend_from_slice(reason.as_bytes());
    push_stun_attr(&mut buf, ATTR_ERROR_CODE, &val);
    finalize_stun_with_auth(&mut buf, local_pwd);
    buf
}

fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in bytes {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

// ============================================================================
// Self-signed ECDSA P-256 X.509 v3 certificate (DER, zero extra crates)
// ============================================================================

fn generate_self_signed_cert() -> Result<(DtlsCertificate, String), ()> {
    let secret = loop {
        let mut raw = [0u8; 32];
        getrandom::fill(&mut raw).map_err(|_| ())?;
        if let Ok(key) = p256::SecretKey::from_slice(&raw) {
            break key;
        }
    };
    let signing_key = p256::ecdsa::SigningKey::from(&secret);
    let key_der = secret.to_pkcs8_der().map_err(|_| ())?.as_bytes().to_vec();
    let pub_bytes = signing_key.verifying_key().to_encoded_point(false);

    // Unique positive 16-byte serial number (required by Firefox/NSS).
    let mut serial = [0u8; 16];
    getrandom::fill(&mut serial).map_err(|_| ())?;
    serial[0] = (serial[0] & 0x7f) | 0x01;

    // AlgorithmIdentifier: ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
    let sig_alg = der_tlv(0x30, &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]);
    // Name: CN=Nostreka (OID 2.5.4.3)
    let cn_attr = der_tlv(0x30, &[&[0x06, 0x03, 0x55, 0x04, 0x03][..], &der_tlv(0x0c, b"Nostreka")].concat());
    let name = der_tlv(0x30, &der_tlv(0x31, &cn_attr));

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(1_700_000_000);
    let validity = der_tlv(
        0x30,
        &[der_x509_time(now_secs - 86_400), der_x509_time(now_secs + 30 * 86_400)].concat(),
    );

    // SubjectPublicKeyInfo: id-ecPublicKey (1.2.840.10045.2.1) + prime256v1 (1.2.840.10045.3.1.7)
    let ec_alg = der_tlv(
        0x30,
        &[
            0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
            0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
        ],
    );
    let spki = der_tlv(0x30, &[ec_alg, der_bit_string(pub_bytes.as_bytes())].concat());

    // TBSCertificate: v3 ([0] EXPLICIT INTEGER 2), serial, sig_alg, issuer, validity, subject, spki
    let mut tbs_body = Vec::with_capacity(256);
    tbs_body.extend_from_slice(&[0xa0, 0x03, 0x02, 0x01, 0x02]);
    tbs_body.extend_from_slice(&der_tlv(0x02, &serial));
    tbs_body.extend_from_slice(&sig_alg);
    tbs_body.extend_from_slice(&name);
    tbs_body.extend_from_slice(&validity);
    tbs_body.extend_from_slice(&name);
    tbs_body.extend_from_slice(&spki);
    let tbs = der_tlv(0x30, &tbs_body);

    let sig: p256::ecdsa::DerSignature = signing_key.sign(&tbs);
    let mut cert_body = Vec::with_capacity(tbs.len() + 96);
    cert_body.extend_from_slice(&tbs);
    cert_body.extend_from_slice(&sig_alg);
    cert_body.extend_from_slice(&der_bit_string(sig.as_bytes()));
    let cert_der = der_tlv(0x30, &cert_body);

    let fp = format_fingerprint(&Sha256::digest(&cert_der));
    Ok((DtlsCertificate { certificate: cert_der, private_key: key_der }, fp))
}

fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + body.len());
    out.push(tag);
    let len = body.len();
    if len < 0x80 {
        out.push(len as u8);
    } else if len <= 0xff {
        out.push(0x81);
        out.push(len as u8);
    } else {
        out.push(0x82);
        out.push((len >> 8) as u8);
        out.push(len as u8);
    }
    out.extend_from_slice(body);
    out
}

fn der_bit_string(bytes: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(1 + bytes.len());
    body.push(0); // unused bits
    body.extend_from_slice(bytes);
    der_tlv(0x03, &body)
}

fn der_x509_time(unix_secs: i64) -> Vec<u8> {
    let days = unix_secs.div_euclid(86_400);
    let secs = unix_secs.rem_euclid(86_400);
    let hour = secs / 3600;
    let min = (secs % 3600) / 60;
    let sec = secs % 60;
    // Howard Hinnant civil-from-days algorithm.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    if (1950..=2049).contains(&year) {
        let s = format!("{:02}{:02}{:02}{:02}{:02}{:02}Z", year % 100, month, day, hour, min, sec);
        der_tlv(0x17, s.as_bytes())
    } else {
        let s = format!("{:04}{:02}{:02}{:02}{:02}{:02}Z", year, month, day, hour, min, sec);
        der_tlv(0x18, s.as_bytes())
    }
}

fn format_fingerprint(digest: &[u8]) -> String {
    digest.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches regressions in answerer no-op start, STUN srflx gathering,
    /// Rust↔Rust loopback WebRTC signaling, binary framing (60 KiB), and drop/Down.
    #[tokio::test]
    async fn loopback_offerer_and_answerer_exchange_binary_frames() {
        // Tiny local STUN responder returning a fixed reflexive address so STUN
        // gathering is exercised without touching the internet.
        let stun_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let stun_addr = stun_sock.local_addr().unwrap();
        let stun_task = tokio::spawn(async move {
            let mut buf = [0u8; 512];
            if let Ok((n, src)) = stun_sock.recv_from(&mut buf).await
                && let Some(req) = parse_stun(&buf[..n])
                && req.msg_type == STUN_BINDING_REQUEST
            {
                let fake_mapped: SocketAddr = "203.0.113.42:54321".parse().unwrap();
                let resp = build_stun_binding_success(&req.txid, fake_mapped, "unused");
                let _ = stun_sock.send_to(&resp, src).await;
            }
        });

        let (off_tx, mut off_rx) = mpsc::unbounded_channel();
        let (ans_tx, mut ans_rx) = mpsc::unbounded_channel();
        let offerer = DirectPath::new(true, Some(format!("stun:{stun_addr}")), off_tx);
        let answerer = DirectPath::new(false, None, ans_tx);

        // Answerer start() must be a no-op (emits no signal).
        answerer.start();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(ans_rx.try_recv().is_err());

        offerer.start();
        let offer = tokio::time::timeout(Duration::from_secs(5), off_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let DirectEvent::Signal(offer_msg) = offer else {
            panic!("expected offer signal");
        };
        assert_eq!(offer_msg["description"]["type"], "offer");
        assert!(
            offer_msg["description"]["sdp"]
                .as_str()
                .unwrap()
                .contains("203.0.113.42 54321 typ srflx"),
            "offer SDP should include STUN srflx candidate"
        );
        stun_task.abort();
        let offer_id = offer_msg["id"].as_str().unwrap().to_owned();

        // Stale answer ID must be ignored by the offerer.
        offerer.description(json!({
            "id": "wrong-id",
            "description": { "type": "answer", "sdp": "invalid" }
        }));

        answerer.description(offer_msg);
        let answer = tokio::time::timeout(Duration::from_secs(5), ans_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let DirectEvent::Signal(answer_msg) = answer else {
            panic!("expected answer signal");
        };
        assert_eq!(answer_msg["description"]["type"], "answer");
        assert_eq!(answer_msg["id"], offer_id);
        offerer.description(answer_msg);

        let mut off_up = false;
        let mut ans_up = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while !(off_up && ans_up) {
            tokio::select! {
                ev = off_rx.recv(), if !off_up => if matches!(ev, Some(DirectEvent::Up)) { off_up = true; },
                ev = ans_rx.recv(), if !ans_up => if matches!(ev, Some(DirectEvent::Up)) { ans_up = true; },
                _ = tokio::time::sleep_until(deadline) => panic!("timed out waiting for Up"),
            }
        }

        // Send a 60 KiB binary frame both ways.
        let payload: Vec<u8> = (0..60 * 1024).map(|i| (i % 251) as u8).collect();
        assert!(offerer.send(&payload));
        let DirectEvent::Receive(got) = tokio::time::timeout(Duration::from_secs(5), ans_rx.recv())
            .await
            .unwrap()
            .unwrap()
        else {
            panic!("expected Receive on answerer");
        };
        assert_eq!(got, payload);

        assert!(answerer.send(&payload));
        let DirectEvent::Receive(got2) = tokio::time::timeout(Duration::from_secs(5), off_rx.recv())
            .await
            .unwrap()
            .unwrap()
        else {
            panic!("expected Receive on offerer");
        };
        assert_eq!(got2, payload);

        // Drop emits Down once on the dropped peer, and close is final.
        answerer.drop_path();
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), ans_rx.recv()).await.unwrap().unwrap(),
            DirectEvent::Down
        ));
        offerer.close();
        answerer.close();
        assert!(!offerer.send(b"after-close"));
    }

    /// Catches regressions in retry backoff bounds and `only_relay` / `close` gating.
    #[tokio::test]
    async fn only_relay_and_backoff_bounds() {
        for failures in 0..8 {
            let expected_base = (4_000u64 << failures.min(4)).min(60_000);
            let d = next_retry_delay(failures).as_millis() as u64;
            assert!(d >= expected_base * 3 / 4 && d <= expected_base * 5 / 4);
        }
        let (tx, mut rx) = mpsc::unbounded_channel();
        let path = DirectPath::new(true, None, tx);
        // Dropping without an active peer must not emit Down.
        path.only_relay(true);
        assert!(rx.try_recv().is_err());
        path.start();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(rx.try_recv().is_err());
        // Re-enabling triggers negotiation.
        path.only_relay(false);
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.unwrap().unwrap(),
            DirectEvent::Signal(_)
        ));
        path.close();
        path.only_relay(false);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(rx.try_recv().is_err());
    }
}
