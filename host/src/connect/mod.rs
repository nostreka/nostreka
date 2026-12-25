// SPDX-License-Identifier: MPL-2.0
//! Connect wire v2 for an operator: the directory client, the control and relay
//! sockets, encrypted channels and their WebRTC path. Mirrors `shared/` and
//! `connect/` in JavaScript, which browsers, the web client and Tet still use.

pub mod api;
pub mod binding;
pub mod channel;
pub mod control;
pub mod direct;
pub mod directory;
pub mod existing;
pub mod listener;
pub mod routes;
pub mod worker;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Unpadded base64url, as `encode` in `shared/transport.mjs`.
pub fn encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Strict unpadded base64url. Padding and other alphabets are rejected.
pub fn decode(value: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(value).ok()
}

/// A 43-character base64url ID, as `/^[\w-]{43}$/` in JavaScript.
pub fn valid_id(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A cooperative stop signal, as an `AbortSignal`: set once, awaited by many.
#[derive(Default)]
pub struct Stop {
    flag: std::sync::atomic::AtomicBool,
    notify: tokio::sync::Notify,
}

impl Stop {
    pub fn new() -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self::default())
    }

    pub fn stop(&self) {
        self.flag.store(true, std::sync::atomic::Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn stopped(&self) -> bool {
        self.flag.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub async fn wait(&self) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.stopped() {
                return;
            }
            notified.await;
        }
    }
}

/// JavaScript truthiness of an optional JSON value.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// Wall-clock milliseconds, as `Date.now()`.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// One decrypted grant from the directory, the object `Connect.routes()` returns.
/// The JavaScript service code receives it unchanged.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub id: String,
    pub host: String,
    pub device: String,
    pub service: String,
    /// `"host"` when this operator serves the grant, `"device"` when it calls it.
    pub side: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web: Option<bool>,
    /// Manager-attested installed desktop browser grant (never from the directory).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop: Option<bool>,
    /// Owner public key authenticated against the operator pin for session management.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_manager: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guidance: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tet_route_id: Option<String>,
    /// `"control"` or `"offline"`.
    pub mode: String,
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stun: Option<String>,
    pub secret: String,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires: Option<i64>,
    #[serde(default)]
    pub fleet_unlocked: bool,
}
