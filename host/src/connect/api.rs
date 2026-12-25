// SPDX-License-Identifier: MPL-2.0
//! The operator subset of the Connect directory client in
//! `overlay/src/zen/urlbar/NostrekaConnect.sys.mjs`: restore a saved identity,
//! read the directory, decrypt this operator's grants, request a control ticket
//! and retire a pending grant. Every check matches the JavaScript client.

use std::collections::HashSet;
use std::sync::Mutex;
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use p256::pkcs8::DecodePrivateKey;
use p256::{PublicKey, SecretKey};
use reqwest::Url;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::{Route, decode, encode, now_ms, truthy, valid_id};

const MAX_RESPONSE: usize = 17 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(30);

/// A failed request or a rejected response. `status` carries the HTTP status or
/// the status the JavaScript client attaches (400 invalid, 401 blocked,
/// 403 forbidden, 409 changed installation, 413 too large, 426 upgrade).
#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: Option<u16>,
    pub message: String,
    pub revoked: bool,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ApiError {}

impl ApiError {
    /// `requireValid(false, status)`.
    fn invalid(status: u16) -> Self {
        let message = if status == 426 { "Update Nostreka to sync." } else { "Invalid Connect response." };
        Self { status: Some(status), message: message.into(), revoked: false }
    }

    /// Operator/device revocation or authorization failure (safe to retire cached sync grants).
    fn revoked(status: u16) -> Self {
        Self { status: Some(status), message: "Invalid Connect response.".into(), revoked: true }
    }

    /// Where JavaScript throws a TypeError or a WebCrypto error: no status.
    fn malformed() -> Self {
        Self { status: None, message: "Invalid Connect response.".into(), revoked: false }
    }

    /// A network failure, redirect or timeout, which `fetch` reports without a status.
    fn unreachable() -> Self {
        Self { status: None, message: "Connect request failed.".into(), revoked: false }
    }

    /// Whether this is such a network failure rather than a rejected response.
    pub fn is_unreachable(&self) -> bool {
        self.status.is_none() && self.message == "Connect request failed."
    }
}

fn valid_service(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 32
        && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// `requireValid(value, status)`.
fn require(value: bool, status: u16) -> Result<(), ApiError> {
    if value { Ok(()) } else { Err(ApiError::invalid(status)) }
}

/// JavaScript `===` on optional JSON values (`None` is `undefined`). Two
/// parsed objects are never the same object.
pub(super) fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) | (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(a)), Some(Value::Bool(b))) => a == b,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::String(a)), Some(Value::String(b))) => a == b,
        _ => false,
    }
}

/// `validId(value)`.
pub(super) fn id_value(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(valid_id)
}

/// `value === n`.
pub(super) fn is_number(value: Option<&Value>, n: f64) -> bool {
    value.and_then(Value::as_f64) == Some(n)
}

/// `Number.isSafeInteger(value)`, as the integer.
fn safe_integer(value: Option<&Value>) -> Option<i64> {
    let n = value?.as_f64()?;
    (n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0).then_some(n as i64)
}

/// `String.prototype.trim`.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// `serverOrigin(value)`.
fn server_origin(value: &str) -> Result<String, ApiError> {
    let url = Url::parse(js_trim(value)).map_err(|_| ApiError::malformed())?;
    let local = url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    require(
        (local || url.scheme() == "https")
            && url.path() == "/"
            && url.query().is_none_or(str::is_empty)
            && url.fragment().is_none_or(str::is_empty)
            && url.username().is_empty()
            && url.password().is_none_or(str::is_empty),
        400,
    )?;
    Ok(url.origin().ascii_serialization())
}

/// `fingerprint(key)`: base64url SHA-256 of the public key string.
fn fingerprint(key: Option<&Value>) -> Result<String, ApiError> {
    let key = key.and_then(Value::as_str).ok_or(ApiError::invalid(400))?;
    Ok(encode(&Sha256::digest(key.as_bytes())))
}

/// `JSON.parse` of fatal UTF-8, as `TextDecoder` (which drops a BOM).
fn parse(bytes: &[u8]) -> Result<Value, ApiError> {
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let text = std::str::from_utf8(bytes).map_err(|_| ApiError::malformed())?;
    serde_json::from_str(text).map_err(|_| ApiError::malformed())
}

/// `open(key, purpose, box)`. Operators never open `sidebar/` boxes, the only
/// compressed ones.
fn open(key: &Aes256Gcm, purpose: &str, sealed: Option<&Value>) -> Result<Value, ApiError> {
    let data = sealed.and_then(Value::as_str).and_then(decode).ok_or_else(ApiError::malformed)?;
    require(data.len() >= 28, 400)?;
    let plain = key
        .decrypt(Nonce::from_slice(&data[..12]), Payload { msg: &data[12..], aad: purpose.as_bytes() })
        .map_err(|_| ApiError::malformed())?;
    parse(&plain)
}

/// `guidanceScope(value, access)`.
fn guidance_scope(value: Option<&Value>, access: Option<&Value>) -> Result<Value, ApiError> {
    require(same(value.and_then(|v| v.get("access")), access), 403)?;
    let value = value.filter(|v| !v.is_null()).ok_or_else(ApiError::malformed)?;
    let text = |name| value.get(name).and_then(Value::as_str);
    let valid =
        |id: Option<&str>| id.is_some_and(|id| (1..=256).contains(&id.encode_utf16().count()) && js_trim(id) == id);
    let (home, space) = (text("homeEnvironmentId"), text("spaceId"));
    require(valid(home) && valid(space), 403)?;
    let access = access.and_then(Value::as_str);
    if access == Some("edit") {
        return Ok(json!({ "access": "edit", "homeEnvironmentId": home, "spaceId": space }));
    }
    if access == Some("sync") {
        let cache = value.get("cache");
        require(valid(text("environmentId")) && cache.is_none_or(Value::is_boolean), 403)?;
        return Ok(json!({
            "access": "sync",
            "homeEnvironmentId": home,
            "spaceId": space,
            "environmentId": text("environmentId"),
            "cache": cache.and_then(Value::as_bool).unwrap_or(false),
        }));
    }
    if access == Some("import") {
        let source_id = text("sourceId");
        require(
            valid(text("environmentId"))
                && source_id.is_some_and(|s| {
                    (1..=64).contains(&s.len())
                        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                }),
            403,
        )?;
        return Ok(json!({
            "access": "import",
            "homeEnvironmentId": home,
            "spaceId": space,
            "environmentId": text("environmentId"),
            "sourceId": source_id,
        }));
    }
    let entries = value.get("entryIds").and_then(Value::as_array);
    let mut seen = HashSet::new();
    require(
        access == Some("use")
            && valid(text("environmentId"))
            && valid(text("instanceId"))
            && matches!(text("driver"), Some("codex" | "claudeAgent" | "antigravity"))
            && entries.is_some_and(|ids| {
                (1..=80).contains(&ids.len())
                    && ids.iter().all(|id| {
                        id.as_str().is_some_and(|id| {
                            id.len() == 32
                                && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                                && seen.insert(id)
                        })
                    })
            }),
        403,
    )?;
    Ok(json!({
        "access": "use", "homeEnvironmentId": home, "spaceId": space, "environmentId": text("environmentId"),
        "driver": text("driver"), "instanceId": text("instanceId"), "entryIds": entries,
    }))
}

/// `#credentials.revision ?? 0` and `#credentials.epoch ?? 0` as numbers.
fn pinned(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Null) => 0.0,
        Some(value) => value.as_f64().unwrap_or(f64::NAN),
    }
}

pub struct ConnectClient {
    /// SHA-256 of the public key string, base64url.
    pub id: String,
    /// The validated origin, as `serverOrigin()`.
    pub origin: String,
    /// `#credentials`: `status()` pins the installation into it.
    credentials: Mutex<Map<String, Value>>,
    private_key: SecretKey,
    /// `#epoch` and `#secret`: the newest sync key this client accepted.
    unlocked: Mutex<(i64, Option<String>)>,
    http: reqwest::Client,
}

impl ConnectClient {
    /// `Connect.restore(credentials)` for a saved operator binding.
    pub fn restore(credentials: &Value) -> Result<Self, ApiError> {
        let origin = credentials.get("origin").and_then(Value::as_str).ok_or_else(ApiError::malformed)?;
        let origin = server_origin(origin)?;
        if truthy(credentials.get("instance")) {
            require(credentials.get("pinnedOrigin").and_then(Value::as_str) == Some(origin.as_str()), 409)?;
        }
        let id = fingerprint(credentials.get("publicKey"))?;
        require(id_value(credentials.get("access")), 400)?;
        let private_key = credentials
            .get("privateKey")
            .and_then(Value::as_str)
            .and_then(decode)
            .and_then(|der| SecretKey::from_pkcs8_der(&der).ok())
            .ok_or_else(ApiError::malformed)?;
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| ApiError::unreachable())?;
        Ok(Self {
            id,
            origin,
            credentials: Mutex::new(credentials.as_object().cloned().unwrap_or_default()),
            private_key,
            unlocked: Mutex::new((0, None)),
            http,
        })
    }

    /// `#request(action, body)`: a JSON POST with this client's bearer token.
    async fn request(&self, action: &str, body: &Value) -> Result<Value, ApiError> {
        let access =
            self.credentials.lock().unwrap().get("access").and_then(Value::as_str).unwrap_or_default().to_owned();
        let path = if action.starts_with('/') { action.to_owned() } else { format!("/v1/{action}") };
        let exchange = async {
            let mut response = self
                .http
                .post(format!("{}{path}", self.origin))
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .bearer_auth(access)
                .body(body.to_string())
                .send()
                .await
                .map_err(|_| ApiError::unreachable())?;
            let status = response.status().as_u16();
            // `redirect: "error"` fails the fetch itself.
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                return Err(ApiError::unreachable());
            }
            if !response.status().is_success() {
                return Err(if matches!(status, 401 | 403) {
                    ApiError::revoked(status)
                } else {
                    ApiError::invalid(status)
                });
            }
            if status == 204 {
                return Ok(Value::Null);
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| ApiError::unreachable())? {
                require(bytes.len() + chunk.len() <= MAX_RESPONSE, 413)?;
                bytes.extend_from_slice(&chunk);
            }
            parse(&bytes)
        };
        tokio::time::timeout(DEADLINE, exchange).await.map_err(|_| ApiError::unreachable())?
    }

    /// `#wrappingKey(peer, sender, recipient)`: ECDH P-256, then HKDF-SHA-256
    /// salted with the pinned installation salt (or the origin).
    fn wrapping_key(&self, peer: &str, sender: &str, recipient: &str) -> Result<Aes256Gcm, ApiError> {
        let peer =
            decode(peer).and_then(|raw| PublicKey::from_sec1_bytes(&raw).ok()).ok_or_else(ApiError::malformed)?;
        let shared = p256::ecdh::diffie_hellman(self.private_key.to_nonzero_scalar(), peer.as_affine());
        let salt = match self.credentials.lock().unwrap().get("salt") {
            None | Some(Value::Null) => self.origin.clone(),
            Some(Value::String(salt)) => salt.clone(),
            Some(_) => return Err(ApiError::malformed()),
        };
        let mut key = [0u8; 32];
        Hkdf::<Sha256>::new(Some(salt.as_bytes()), shared.raw_secret_bytes())
            .expand(format!("nostreka/connect/1/{sender}/{recipient}").as_bytes(), &mut key)
            .map_err(|_| ApiError::malformed())?;
        Aes256Gcm::new_from_slice(&key).map_err(|_| ApiError::malformed())
    }

    /// `#unwrap({ sender, box }, purpose)`.
    fn unwrap_envelope(&self, envelope: &Value, purpose: &str) -> Result<Value, ApiError> {
        let sender = envelope.get("sender");
        let issuer = fingerprint(sender)?;
        let key = self.wrapping_key(sender.and_then(Value::as_str).unwrap_or_default(), &issuer, &self.id)?;
        open(&key, purpose, envelope.get("box"))
    }

    /// `#unlock({ key, epoch, revision })`.
    fn unlock(&self, result: &Value) -> Result<(), ApiError> {
        let mut unlocked = self.unlocked.lock().unwrap();
        let key = result.get("key").filter(|key| truthy(Some(key)));
        let epoch = safe_integer(result.get("epoch")).filter(|&epoch| epoch > 0 && epoch >= unlocked.0);
        let (Some(key), Some(epoch)) = (key, epoch) else { return Err(ApiError::invalid(400)) };
        let (revision_pin, epoch_pin, sync_owner) = {
            let credentials = self.credentials.lock().unwrap();
            (
                pinned(credentials.get("revision")),
                pinned(credentials.get("epoch")),
                credentials.get("syncOwner").cloned(),
            )
        };
        let revision = safe_integer(result.get("revision"));
        require(revision.is_some_and(|r| r as f64 >= revision_pin) && epoch as f64 >= epoch_pin, 409)?;
        let issuer = fingerprint(key.get("sender"))?;
        // Only the original local writer or the owner pinned during local
        // unlock can supply a sync key.
        require(issuer == self.id || sync_owner.as_ref().and_then(Value::as_str) == Some(issuer.as_str()), 403)?;
        let secret = self.unwrap_envelope(key, &format!("key/{epoch}"))?;
        let secret =
            secret.as_str().filter(|s| decode(s).is_some_and(|b| b.len() == 32)).ok_or(ApiError::invalid(400))?;
        if epoch == unlocked.0 {
            return require(unlocked.1.as_deref() == Some(secret), 400);
        }
        *unlocked = (epoch, Some(secret.to_owned()));
        Ok(())
    }

    /// `status()`: the validated directory for this operator. `Null` when the
    /// server sends no directory. The display-only device `name` and `phrase`
    /// are not rewritten.
    pub async fn status(&self) -> Result<Value, ApiError> {
        let mut result = self.request("status", &json!({ "sync": 2, "sessionManage": 1 })).await?;
        if !truthy(Some(&result)) {
            return Ok(Value::Null);
        }
        require(
            is_number(result.get("fleet"), 1.0)
                && is_number(result.get("wire"), 2.0)
                && truthy(result.get("instance"))
                && !truthy(result.get("webSessions")),
            426,
        )?;
        let instance = result.get("instance").and_then(Value::as_str).filter(|s| !s.is_empty());
        let salt = result.get("salt").and_then(Value::as_str);
        let (Some(instance), Some(salt)) = (instance, salt) else { return Err(ApiError::invalid(400)) };
        require(server_origin(salt)? == salt, 400)?;
        let format = {
            let mut credentials = self.credentials.lock().unwrap();
            if truthy(credentials.get("instance")) {
                require(
                    credentials.get("instance").and_then(Value::as_str) == Some(instance)
                        && credentials.get("salt").and_then(Value::as_str) == Some(salt),
                    409,
                )?;
            }
            credentials.insert("instance".into(), instance.into());
            credentials.insert("salt".into(), salt.into());
            credentials.insert("pinnedOrigin".into(), self.origin.clone().into());
            credentials.get("format").cloned()
        };
        let sync = result.get("sync");
        let sync_format = sync.and_then(|sync| sync.get("format"));
        require(!truthy(sync) || is_number(sync_format, 1.0) || is_number(sync_format, 2.0), 426)?;
        require(!is_number(format.as_ref(), 2.0) || is_number(sync_format, 2.0), 426)?;
        if result.get("status").and_then(Value::as_str) != Some("connected") {
            require(
                matches!(result.get("status").and_then(Value::as_str), Some("sign-in" | "first" | "pending")),
                400,
            )?;
            return Ok(result);
        }
        let devices = result.get("devices").and_then(Value::as_array).ok_or_else(ApiError::malformed)?;
        if devices.iter().any(Value::is_null) {
            return Err(ApiError::malformed());
        }
        let mut ids = HashSet::new();
        for device in devices {
            let id = device.get("id").and_then(Value::as_str);
            require(
                id.is_some_and(|id| ids.insert(id))
                    && id == Some(fingerprint(device.get("publicKey"))?.as_str())
                    && !truthy(device.get("web"))
                    && !truthy(device.get("webOrigin")),
                400,
            )?;
        }
        let here = devices
            .iter()
            .find(|d| d.get("id").and_then(Value::as_str) == Some(self.id.as_str()) && !truthy(d.get("pending")));
        if here.is_some_and(|d| truthy(d.get("blocked"))) {
            return Err(ApiError::revoked(401));
        }
        let public_key = self.credentials.lock().unwrap().get("publicKey").cloned();
        let sidebar = truthy(result.get("key"));
        require(
            here.is_some_and(|d| {
                same(d.get("publicKey"), public_key.as_ref())
                    && d.get("sidebar") == Some(&Value::Bool(sidebar))
                    && same(d.get("manager"), result.get("manager"))
            }),
            400,
        )?;
        if sidebar {
            self.unlock(&result)?;
        }
        result["sidebar"] = sidebar.into();
        Ok(result)
    }

    /// `POST /v1/status` reporting this host's running `build` (`None` keeps the
    /// last report). The account's `updates`, or `None` when this Connect has no
    /// update slot or this device does not get one.
    pub async fn report_build(&self, build: Option<u64>) -> Result<Option<Value>, ApiError> {
        let body = build.map_or_else(|| json!({}), |build| json!({ "build": build }));
        let result = self.request("status", &body).await?;
        Ok(result.get("updates").filter(|updates| updates.is_object()).cloned())
    }

    /// `POST /v1/updates`: `take`, `release` or `fail` the account's update slot for `build`.
    pub async fn update_slot(&self, op: &str, build: u64) -> Result<(), ApiError> {
        let body = if op == "take" {
            json!({ "op": op, "build": build })
        } else {
            json!({ "op": op, "holder": self.id, "build": build })
        };
        self.request("updates", &body).await.map(|_| ())
    }

    /// `routes(status, operatorPin)`: this operator's decrypted grants. Only
    /// the operator branch: this client never unlocks a Fleet vault.
    pub async fn routes(&self, status: &Value, operator_pin: &str) -> Result<Vec<Route>, ApiError> {
        if status.is_null() {
            return Err(ApiError::malformed());
        }
        require(
            is_number(status.get("fleet"), 1.0)
                && is_number(status.get("wire"), 2.0)
                && !truthy(status.get("webSessions")),
            426,
        )?;
        let devices = status.get("devices").and_then(Value::as_array).ok_or_else(ApiError::malformed)?;
        let own = devices.iter().find(|d| d.get("id").and_then(Value::as_str) == Some(self.id.as_str()));
        let own =
            own.filter(|d| !truthy(d.get("pending")) && !truthy(d.get("blocked"))).ok_or(ApiError::revoked(403))?;
        if operator_pin.is_empty() {
            return Ok(Vec::new());
        }
        let pin = operator_pin;
        if !(valid_id(pin) && truthy(own.get("operator")) && own.get("approvedBy").and_then(Value::as_str) == Some(pin)) {
            return Err(ApiError::revoked(403));
        }
        let listed: &[Value] = match status.get("routes") {
            None | Some(Value::Null) => &[],
            Some(Value::Array(routes)) => routes,
            Some(_) => return Err(ApiError::malformed()),
        };
        // Each route with whether its `tetRouteId` is set but can never match.
        let mut found: Vec<(Route, bool)> = Vec::new();
        for route in listed {
            if route.is_null() {
                return Err(ApiError::malformed());
            }
            let text = |name| route.get(name).and_then(Value::as_str);
            let (id, host, device) = (text("id"), text("host"), text("device"));
            if truthy(route.get("pending")) || (host != Some(self.id.as_str()) && device != Some(self.id.as_str())) {
                continue;
            }
            let side = if host == Some(self.id.as_str()) { "host" } else { "device" };
            let (service, mode) = (text("service").unwrap_or_default(), text("mode").unwrap_or_default());
            require(
                [host, device, id].iter().all(|v| v.is_some_and(valid_id))
                    && host != device
                    && text("issuer") == Some(pin)
                    && fingerprint(route.get("sender"))? == pin
                    && ["control", "offline"].contains(&mode)
                    && valid_service(service),
                403,
            )?;
            // Skip owner-issued routes for newer services this binary does not implement yet,
            // so adding a Connect service does not knock older hosts offline or retire sync grants.
            if !["tet", "tools", "host", "guidance", "storage", "manage", "browser", "peer"].contains(&service) {
                continue;
            }
            require(
                side == "host" || service == "tools" || service == "guidance" || service == "storage" || service == "browser" || service == "peer",
                403,
            )?;
            let (id, host, device) = (id.unwrap_or_default(), host.unwrap_or_default(), device.unwrap_or_default());
            let session_manage = is_number(route.get("sessionManage"), 1.0);
            require(route.get("sessionManage").is_none() || (session_manage && service == "manage"), 403)?;
            // Stripping the marker must never turn a session grant into a desktop grant.
            let prefix = if session_manage { "extension/fleet/1/session-manage" } else { "fleet/1/route" };
            let grant = self.unwrap_envelope(route, &format!("{prefix}/{id}/{host}/{device}/{service}/{side}"))?;
            if grant.is_null() {
                return Err(ApiError::malformed());
            }
            let field = |name| grant.get(name);
            let (secret, token, expires, web, desktop) =
                (field("secret"), field("token"), field("expires"), field("web"), field("desktop"));
            require(
                id_value(secret) && id_value(token) && (expires.is_none() || safe_integer(expires).is_some()),
                403,
            )?;
            if session_manage {
                require(web.is_some_and(Value::is_boolean), 403)?;
            } else {
                require(web.is_none() || (web == Some(&Value::Bool(true)) && service != "tools"), 403)?;
            }
            require(
                desktop.is_none()
                    || (desktop == Some(&Value::Bool(true))
                        && service == "host"
                        && web.is_none()
                        && expires.is_none()),
                403,
            )?;
            if service == "peer" {
                require(
                    web.is_none() && expires.is_none() && field("tetRouteId").is_none() && field("guidance").is_none()
                        && !truthy(route.get("web")) && route.get("expires").is_none() && route.get("tetRouteId").is_none()
                        && !truthy(own.get("session")) && !truthy(own.get("temporary")) && !truthy(own.get("web"))
                        && own["services"].as_array().is_some_and(|s| s.iter().any(|v| v == "host")),
                    403,
                )?;
            }
            if service == "manage" {
                require(
                    side == "host" && (session_manage || web.is_none()) && expires.is_none() && field("tetRouteId").is_none()
                        && route.get("web").is_none() && route.get("expires").is_none() && route.get("tetRouteId").is_none()
                        && own.get("services").and_then(Value::as_array).is_some_and(|services|
                            services.iter().any(|s| s == "host" || s == "tet")),
                    403,
                )?;
            }
            let browser = if service == "browser" {
                let b = field("browser").ok_or_else(ApiError::malformed)?;
                let generation = safe_integer(route.get("generation")).unwrap_or(0);
                let capability = &status["browser"];
                require(
                    side == "device" && own["services"].as_array().is_some_and(|s| s.iter().any(|v| v == "host"))
                        && !truthy(own.get("session")) && !truthy(own.get("temporary"))
                        && expires.is_none() && web.is_none() && !truthy(route.get("web"))
                        && route.get("expires").is_none() && field("tetRouteId").is_none() && field("guidance").is_none()
                        && capability["version"] == 1 && generation > 0
                        && safe_integer(capability.get("generation")).is_some_and(|n| generation <= n)
                        && b["generation"] == generation && b["host"] == host && b["device"] == device
                        && b["route"] == id && b["scope"] == "executor" && b.get("native").is_none()
                        && (b["placement"] == "open" || b["placement"] == "existing-only"),
                    403,
                )?;
                Some(b.clone())
            } else {
                None
            };
            let expires = safe_integer(expires);
            if expires.is_some_and(|expires| expires <= now_ms()) {
                continue;
            }
            let mut guidance = None;
            if service == "guidance" {
                let device_use = json!("use");
                let device_sync = json!("sync");
                let device_import = json!("import");
                let access = if side == "device" {
                    match field("guidance").and_then(|g| g.get("access")).and_then(Value::as_str) {
                        Some("sync") => Some(&device_sync),
                        Some("import") => Some(&device_import),
                        _ => Some(&device_use),
                    }
                } else {
                    field("guidance").and_then(|g| g.get("access"))
                };
                guidance = Some(guidance_scope(field("guidance"), access)?);
                if expires.is_some() {
                    require(access.and_then(Value::as_str) == Some("edit") && id_value(field("tetRouteId")), 403)?;
                }
            }
            let tet = field("tetRouteId");
            found.push((
                Route {
                    id: id.into(),
                    host: host.into(),
                    device: device.into(),
                    service: service.into(),
                    side: side.into(),
                    web: web.and_then(Value::as_bool),
                    desktop: desktop.and_then(Value::as_bool),
                    session_manager: text("sender").filter(|_| session_manage).map(String::from),
                    guidance,
                    browser,
                    tet_route_id: tet.and_then(Value::as_str).filter(|t| !t.is_empty()).map(String::from),
                    mode: mode.into(),
                    origin: self.origin.clone(),
                    stun: status.get("stun").and_then(Value::as_str).map(String::from),
                    secret: secret.and_then(Value::as_str).unwrap_or_default().into(),
                    token: token.and_then(Value::as_str).unwrap_or_default().into(),
                    expires,
                    fleet_unlocked: false,
                },
                truthy(tet) && !tet.is_some_and(Value::is_string),
            ));
        }
        // Both endpoints must also see the matching authenticated contact, in either order.
        let keep: Vec<bool> = found
            .iter()
            .map(|(r, dangling)| {
                !dangling
                    && r.tet_route_id.as_ref().is_none_or(|tet| {
                        found.iter().any(|(t, _)| {
                            &t.id == tet
                                && t.service == "tet"
                                && t.host == r.host
                                && t.device == r.device
                                && t.web == r.web
                                && (t.expires == r.expires
                                    || (t.web == Some(true) && t.expires.is_none() && r.expires.is_some()))
                        })
                    })
            })
            .collect();
        Ok(found.into_iter().zip(keep).filter_map(|((route, _), keep)| keep.then_some(route)).collect())
    }

    /// `attach()`: a single-use control ticket `{ wire, ticket, relay, instance }`.
    pub async fn attach(&self) -> Result<Value, ApiError> {
        self.request("/v2/attach", &json!({})).await
    }

    /// `retire(id)`.
    pub async fn retire(&self, id: &str) -> Result<(), ApiError> {
        self.request("retire", &json!({ "id": id })).await.map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use p256::elliptic_curve::sec1::ToEncodedPoint;
    use p256::pkcs8::EncodePrivateKey;

    use super::*;

    // Catches an operator accepting a grant whose sealed box was altered in the directory.
    #[tokio::test]
    async fn routes_open_owner_envelopes_and_reject_tampered_ones() {
        let key = |byte| {
            let secret = SecretKey::from_slice(&[byte; 32]).unwrap();
            let public = encode(secret.public_key().to_encoded_point(false).as_bytes());
            let id = fingerprint(Some(&json!(public))).unwrap();
            (secret, public, id)
        };
        let (owner, owner_public, owner_id) = key(1);
        let (operator, operator_public, operator_id) = key(2);
        let origin = "https://connect.example";
        let client = ConnectClient::restore(&json!({
            "origin": origin, "publicKey": operator_public, "access": "a".repeat(43),
            "privateKey": encode(operator.to_pkcs8_der().unwrap().as_bytes()),
            "instance": "fixture", "salt": "https://salt.example", "pinnedOrigin": origin,
        }))
        .unwrap();
        // Seal the grant as `#wrap` does for the host side.
        let (id, device) = ("r".repeat(43), "d".repeat(43));
        let purpose = format!("fleet/1/route/{id}/{operator_id}/{device}/host/host");
        let shared = p256::ecdh::diffie_hellman(owner.to_nonzero_scalar(), operator.public_key().as_affine());
        let mut wrapping = [0u8; 32];
        Hkdf::<Sha256>::new(Some(b"https://salt.example"), shared.raw_secret_bytes())
            .expand(format!("nostreka/connect/1/{owner_id}/{operator_id}").as_bytes(), &mut wrapping)
            .unwrap();
        let seal = |purpose: &str, grant: &Value, iv: [u8; 12]| {
            let mut sealed = iv.to_vec();
            sealed.extend(
                Aes256Gcm::new_from_slice(&wrapping)
                    .unwrap()
                    .encrypt(Nonce::from_slice(&iv), Payload { msg: grant.to_string().as_bytes(), aad: purpose.as_bytes() })
                    .unwrap(),
            );
            sealed
        };
        let mut grant = json!({ "secret": "s".repeat(43), "token": "t".repeat(43) });
        let mut sealed = seal(&purpose, &grant, [7; 12]);
        let status = |sealed: &[u8]| {
            json!({
                "fleet": 1, "wire": 2,
                "devices": [{ "id": operator_id, "operator": true, "approvedBy": owner_id }],
                "routes": [{ "id": id, "host": operator_id, "device": device, "service": "host",
                    "issuer": owner_id, "sender": owner_public, "mode": "control", "box": encode(sealed) }],
            })
        };
        let routes = client.routes(&status(&sealed), &owner_id).await.unwrap();
        assert_eq!(routes.len(), 1);
        assert_eq!((routes[0].side.as_str(), routes[0].token.as_str()), ("host", "t".repeat(43).as_str()));
        assert_eq!(routes[0].desktop, None);

        // Directory-injected `desktop: true` is ignored; only the sealed envelope attests a desktop browser.
        let mut dir_spoofed = status(&sealed);
        dir_spoofed["routes"][0]["desktop"] = json!(true);
        let dir_routes = client.routes(&dir_spoofed, &owner_id).await.unwrap();
        assert_eq!(dir_routes[0].desktop, None);

        let desktop_grant = json!({ "secret": "s".repeat(43), "token": "t".repeat(43), "desktop": true });
        let desktop_routes = client.routes(&status(&seal(&purpose, &desktop_grant, [9; 12])), &owner_id).await.unwrap();
        assert_eq!(desktop_routes[0].desktop, Some(true));

        // Invalid desktop attestation values or combinations are rejected with 403.
        for bad in [
            json!({ "secret": "s".repeat(43), "token": "t".repeat(43), "desktop": false }),
            json!({ "secret": "s".repeat(43), "token": "t".repeat(43), "desktop": true, "web": true }),
            json!({ "secret": "s".repeat(43), "token": "t".repeat(43), "desktop": true, "expires": now_ms() + 60_000 }),
        ] {
            let err = client.routes(&status(&seal(&purpose, &bad, [10; 12])), &owner_id).await.unwrap_err();
            assert_eq!(err.status, Some(403));
        }

        // A forged directory marker must never turn a phone into a desktop or swap its recipient.
        let purpose = format!("extension/fleet/1/session-manage/{id}/{operator_id}/{device}/manage/host");
        grant["web"] = json!(false);
        let mut session = status(&seal(&purpose, &grant, [8; 12]));
        session["devices"][0]["services"] = json!(["host"]);
        session["routes"][0]["service"] = json!("manage");
        assert!(client.routes(&session, &owner_id).await.is_err());
        session["routes"][0]["sessionManage"] = json!(1);
        let phone = client.routes(&session, &owner_id).await.unwrap();
        assert_eq!(phone[0].web, Some(false));
        assert_eq!(phone[0].session_manager.as_ref(), Some(&owner_public));
        session["routes"][0]["device"] = json!("e".repeat(43));
        assert!(client.routes(&session, &owner_id).await.is_err());

        // Catches an older operator crashing or retiring sync grants when the owner issues a newer service.
        let mut with_future = status(&sealed);
        with_future["routes"].as_array_mut().unwrap().push(json!({
            "id": "m".repeat(43), "host": operator_id, "device": device, "service": "future-service",
            "issuer": owner_id, "sender": owner_public, "mode": "control", "box": encode(&sealed),
        }));
        let kept = client.routes(&with_future, &owner_id).await.unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, id);

        // Spoofed issuer or malformed service still fails closed with a non-revocation 403.
        let mut spoofed = status(&sealed);
        spoofed["routes"].as_array_mut().unwrap().push(json!({
            "id": "x".repeat(43), "host": operator_id, "device": device, "service": "future-service",
            "issuer": device, "sender": owner_public, "mode": "control", "box": encode(&sealed),
        }));
        let spoof_err = client.routes(&spoofed, &owner_id).await.unwrap_err();
        assert_eq!((spoof_err.status, spoof_err.revoked), (Some(403), false));

        let mut malformed_svc = status(&sealed);
        malformed_svc["routes"].as_array_mut().unwrap().push(json!({
            "id": "y".repeat(43), "host": operator_id, "device": device, "service": "Bad_Service",
            "issuer": owner_id, "sender": owner_public, "mode": "control", "box": encode(&sealed),
        }));
        let malformed_err = client.routes(&malformed_svc, &owner_id).await.unwrap_err();
        assert_eq!((malformed_err.status, malformed_err.revoked), (Some(403), false));

        // Blocked own operator device still reports revoked=true so sync grants are retired.
        let blocked_err = client
            .routes(
                &json!({
                    "fleet": 1, "wire": 2,
                    "devices": [{ "id": operator_id, "operator": true, "approvedBy": owner_id, "blocked": true }],
                    "routes": [],
                }),
                &owner_id,
            )
            .await
            .unwrap_err();
        assert_eq!((blocked_err.status, blocked_err.revoked), (Some(403), true));

        sealed[20] ^= 1;
        assert_eq!(client.routes(&status(&sealed), &owner_id).await.unwrap_err().status, None);
    }

    // Catches drift between Rust and JS guidance sync envelope validation (cache opt-in and required IDs).
    #[test]
    fn guidance_scope_accepts_sync_with_optional_cache_and_rejects_malformed() {
        let sync = guidance_scope(
            Some(&json!({
                "access": "sync",
                "homeEnvironmentId": "home-1",
                "spaceId": "personal",
                "environmentId": "worker-1",
                "cache": true,
            })),
            Some(&json!("sync")),
        )
        .unwrap();
        assert_eq!(sync["access"], "sync");
        assert_eq!(sync["cache"], true);
        assert_eq!(sync["environmentId"], "worker-1");

        let default_cache = guidance_scope(
            Some(&json!({
                "access": "sync",
                "homeEnvironmentId": "home-1",
                "spaceId": "personal",
                "environmentId": "worker-1",
            })),
            Some(&json!("sync")),
        )
        .unwrap();
        assert_eq!(default_cache["cache"], false);

        assert!(guidance_scope(
            Some(&json!({ "access": "sync", "homeEnvironmentId": "home-1", "spaceId": "personal" })),
            Some(&json!("sync")),
        ).is_err());
        assert!(guidance_scope(
            Some(&json!({
                "access": "sync", "homeEnvironmentId": "home-1", "spaceId": "personal",
                "environmentId": "worker-1", "cache": "yes",
            })),
            Some(&json!("sync")),
        ).is_err());
    }

    // Catches drift between Rust and JS scoped `import` guidance envelope validation.
    #[test]
    fn guidance_scope_accepts_import_with_valid_source_id_and_rejects_malformed() {
        let import = guidance_scope(
            Some(&json!({
                "access": "import",
                "homeEnvironmentId": "home-1",
                "spaceId": "personal",
                "environmentId": "worker-1",
                "sourceId": "repo_abc-123",
            })),
            Some(&json!("import")),
        )
        .unwrap();
        assert_eq!(import["access"], "import");
        assert_eq!(import["sourceId"], "repo_abc-123");

        assert!(guidance_scope(
            Some(&json!({
                "access": "import", "homeEnvironmentId": "home-1", "spaceId": "personal",
                "environmentId": "worker-1",
            })),
            Some(&json!("import")),
        ).is_err());
        assert!(guidance_scope(
            Some(&json!({
                "access": "import", "homeEnvironmentId": "home-1", "spaceId": "personal",
                "environmentId": "worker-1", "sourceId": "../escape",
            })),
            Some(&json!("import")),
        ).is_err());

        // Antigravity ACP is accepted for `use` grants alongside Codex and Claude Code.
        let use_agy = guidance_scope(
            Some(&json!({
                "access": "use", "homeEnvironmentId": "home-1", "spaceId": "personal",
                "environmentId": "worker-1", "instanceId": "antigravity", "driver": "antigravity",
                "entryIds": ["0123456789abcdef0123456789abcdef"],
            })),
            Some(&json!("use")),
        )
        .unwrap();
        assert_eq!(use_agy["driver"], "antigravity");
    }
}
