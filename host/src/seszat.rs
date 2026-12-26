// SPDX-License-Identifier: MPL-2.0
//! The subset of @seszat/sdk the Connect listener needs. On one authenticated
//! socket the listener makes serial calls, then watches one stream until close.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{
    SinkExt, StreamExt,
    stream::{self, BoxStream},
};
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, mpsc};
use tokio::time::timeout;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

use crate::connect::{Stop, existing::endpoint, now_ms, truthy};
use crate::session::{SCOPES, VIEW_SCOPES, scopes_match};

const DEADLINE: Duration = Duration::from_secs(15);

/// A failed call. Only access denials carry the 403 from shared/seszat.mjs.
#[derive(Debug, Clone)]
pub struct SeszatError {
    pub status: Option<u16>,
    pub message: String,
}

impl std::fmt::Display for SeszatError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SeszatError {}

fn error(message: &str) -> SeszatError {
    SeszatError {
        status: None,
        message: message.into(),
    }
}

fn denied(message: &str) -> SeszatError {
    SeszatError {
        status: Some(403),
        message: message.into(),
    }
}

impl From<reqwest::Error> for SeszatError {
    fn from(err: reqwest::Error) -> Self {
        error(&err.without_url().to_string())
    }
}

fn invalid() -> SeszatError {
    error("Invalid Seszat response.")
}

fn disconnected() -> SeszatError {
    error("Seszat socket disconnected.")
}

#[derive(Deserialize)]
#[serde(tag = "_tag", rename_all_fields = "camelCase")]
enum Reply {
    Pong,
    Chunk { request_id: u64, values: Vec<Value> },
    Exit { request_id: u64, exit: Value },
    Defect,
}

struct Wire {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    id: u64,
    streaming: bool,
}

impl Wire {
    async fn send(&mut self, message: Value) -> Result<(), SeszatError> {
        self.socket
            .send(Message::text(message.to_string()))
            .await
            .map_err(|_| disconnected())
    }

    async fn request(&mut self, method: &str, payload: Value) -> Result<(), SeszatError> {
        if self.streaming {
            return Err(error("Seszat socket already subscribed."));
        }
        self.id += 1;
        self.send(json!({
            "_tag": "Request", "id": self.id, "tag": method, "payload": payload, "headers": []
        }))
        .await
    }

    async fn frame(&mut self) -> Result<Message, SeszatError> {
        loop {
            // Effect RPC pings are JSON, separate from WebSocket control frames.
            match timeout(Duration::from_secs(5), self.socket.next()).await {
                Ok(Some(Ok(message @ (Message::Text(_) | Message::Binary(_))))) => return Ok(message),
                Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
                Ok(_) => return Err(disconnected()),
                Err(_) => self.send(json!({"_tag": "Ping"})).await?,
            }
        }
    }

    async fn reply(&mut self) -> Result<Reply, SeszatError> {
        loop {
            let frame = timeout(DEADLINE, self.frame()).await.map_err(|_| disconnected())??;
            let reply = serde_json::from_slice(&frame.into_data()).map_err(|_| invalid())?;
            match &reply {
                Reply::Pong => continue,
                Reply::Chunk { request_id, .. } | Reply::Exit { request_id, .. } if *request_id != self.id => return Err(invalid()),
                Reply::Defect => return Err(error("Seszat RPC defect.")),
                Reply::Exit { exit, .. } if exit["_tag"] != "Success" => return Err(error("Seszat RPC failed.")),
                _ => return Ok(reply),
            }
        }
    }

    async fn forward(&mut self, tx: &mpsc::Sender<Result<Value, SeszatError>>) -> Result<(), SeszatError> {
        loop {
            match self.reply().await? {
                Reply::Chunk { values, .. } => {
                    for value in values {
                        if tx.send(Ok(value)).await.is_err() {
                            return Ok(());
                        }
                    }
                    self.send(json!({"_tag": "Ack", "requestId": self.id})).await?;
                }
                Reply::Exit { .. } => {
                    self.streaming = false;
                    return Ok(());
                }
                _ => return Err(invalid()),
            }
        }
    }
}

pub struct SeszatClient {
    http: Client,
    origin: String,
    token: String,
    wire: Arc<Mutex<Wire>>,
    closed: Arc<Stop>,
    shell_thread_families: bool,
    shell_older_settled: bool,
}

impl SeszatClient {
    pub async fn connect(url: &str, token: &str, expected_environment_id: &str) -> Result<Self, SeszatError> {
        let origin = endpoint(url, true).map_err(|_| error("Invalid Seszat endpoint."))?;
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(DEADLINE)
            .build()?;
        let descriptor: Value = http
            .get(format!("{origin}/.well-known/seszat/environment"))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        if descriptor["environmentId"] != expected_environment_id || descriptor["orchestrationProtocolVersion"] != 2 {
            return Err(error("Unexpected Seszat environment."));
        }
        let issued: Value = http
            .post(format!("{origin}/api/auth/websocket-ticket/rpc"))
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let mut ws = Url::parse(&format!("{origin}/ws")).map_err(|_| invalid())?;
        ws.set_scheme(if ws.scheme() == "https" { "wss" } else { "ws" })
            .map_err(|_| invalid())?;
        // Leave frameParts off: Seszat sends one complete JSON envelope per message.
        ws.query_pairs_mut()
            .append_pair("orchestrationProtocol", "2")
            .append_pair("clientCapabilities", "settingsSecretReferences")
            .append_pair("connectionMethod", "direct")
            .append_pair("wsTicket", issued["ticket"].as_str().ok_or_else(invalid)?);
        let (socket, _) = timeout(DEADLINE, connect_async(ws.as_str()))
            .await
            .map_err(|_| disconnected())?
            .map_err(|_| disconnected())?;
        let mut client = Self {
            http,
            origin,
            token: token.into(),
            wire: Arc::new(Mutex::new(Wire {
                socket,
                id: 0,
                streaming: false,
            })),
            closed: Stop::new(),
            shell_thread_families: false,
            shell_older_settled: false,
        };
        // Verify this socket too. Only the initial config matters to the listener.
        let config = client.rpc("server.getConfig", json!({})).await?;
        if config["environment"]["environmentId"] != expected_environment_id {
            client.close().await;
            return Err(error("Unexpected Seszat environment."));
        }
        let capabilities = &config["environment"]["capabilities"];
        client.shell_thread_families = capabilities["shellThreadFamilies"].as_bool() == Some(true);
        client.shell_older_settled = capabilities["shellOlderSettled"].as_bool() == Some(true);
        Ok(client)
    }

    pub fn shell_trim_options(&self) -> Value {
        let mut options = serde_json::Map::new();
        if self.shell_thread_families {
            options.insert("omitIdleSubagents".into(), Value::Bool(true));
        }
        if self.shell_older_settled {
            options.insert("omitOlderSettled".into(), Value::Bool(true));
        }
        Value::Object(options)
    }

    pub async fn rpc(&self, method: &str, payload: Value) -> Result<Value, SeszatError> {
        let mut wire = self.wire.try_lock().map_err(|_| error("Seszat socket busy."))?;
        timeout(DEADLINE, async {
            wire.request(method, payload).await?;
            match wire.reply().await? {
                Reply::Exit { mut exit, .. } => Ok(exit["value"].take()),
                _ => Err(invalid()),
            }
        })
        .await
        .map_err(|_| error("Seszat RPC timed out."))?
    }

    pub async fn stream(&self, method: &str, payload: Value) -> Result<BoxStream<'static, Result<Value, SeszatError>>, SeszatError> {
        let mut wire = self.wire.clone().try_lock_owned().map_err(|_| error("Seszat socket busy."))?;
        wire.request(method, payload).await?;
        wire.streaming = true;
        // Keep reading independently of next(): a cancelled read must not hold
        // the socket lock when the listener closes an idle subscription.
        let (tx, mut rx) = mpsc::channel(1);
        let closed = self.closed.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = closed.wait() => {}
                _ = tx.closed() => {}
                result = wire.forward(&tx) => {
                    drop(wire);
                    if let Err(err) = result {
                        let _ = tx.send(Err(err)).await;
                    }
                }
            }
        });
        Ok(stream::poll_fn(move |cx| rx.poll_recv(cx)).boxed())
    }

    pub async fn close(self) {
        self.closed.stop();
        let mut wire = self.wire.lock().await;
        let id = wire.id;
        let _ = timeout(Duration::from_secs(2), async {
            if wire.streaming {
                let _ = wire.send(json!({"_tag": "Interrupt", "requestId": id})).await;
            }
            let _ = wire.socket.close(None).await;
        })
        .await;
    }

    /// The owner projection of threads.list with archived, older settled and
    /// subagent threads included. The live snapshot wins over later duplicates.
    async fn has_owned_threads(&self) -> Result<bool, SeszatError> {
        let snapshot = async {
            self.http
                .get(format!("{}/api/orchestration/shell", self.origin))
                .header("x-seszat-orchestration-protocol", "2")
                .bearer_auth(&self.token)
                .timeout(Duration::from_secs(10))
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await
                .map_err(SeszatError::from)
        };
        let (shell, archive) = tokio::try_join!(snapshot, self.rpc("orchestration.getArchivedShellSnapshot", json!({})))?;
        let mut owned = HashMap::new();
        for row in rows(&shell["threads"])?.iter().chain(rows(&shell["archivedThreads"])?) {
            owned.insert(thread_id(row)?.to_owned(), !row["ownerSubject"].is_null());
        }
        if let Some(older) = shell.get("olderSettled").filter(|older| !older.is_null()) {
            let mut cursor = json!({"settledAt": older["before"].as_str().ok_or_else(invalid)?});
            loop {
                let page = self
                    .rpc("orchestration.getOlderSettledThreads", json!({"before": cursor, "limit": 50}))
                    .await?;
                let threads = rows(&page["threads"])?;
                for row in threads {
                    owned.entry(thread_id(row)?.to_owned()).or_insert(!row["ownerSubject"].is_null());
                }
                let Some(last) = threads.last().filter(|row| threads.len() == 50 && !row["settledAt"].is_null()) else {
                    break;
                };
                cursor = json!({"settledAt": last["settledAt"], "threadId": last["id"]});
            }
        }
        for row in rows(&archive["threads"])? {
            owned.entry(thread_id(row)?.to_owned()).or_insert(!row["ownerSubject"].is_null());
        }
        Ok(owned.values().any(|&has_owner| has_owner))
    }
}

fn rows(value: &Value) -> Result<&[Value], SeszatError> {
    value.as_array().map(Vec::as_slice).ok_or_else(invalid)
}

fn thread_id(row: &Value) -> Result<&str, SeszatError> {
    row["id"].as_str().ok_or_else(invalid)
}

/// requirePersonal(client) in shared/seszat.mjs.
pub async fn require_personal(client: &SeszatClient) -> Result<(), SeszatError> {
    let people = client.rpc("people.get", json!({})).await?;
    if people.get("environmentOwnerSubject") != Some(&Value::Null)
        || !people["selfSubject"].is_null()
        || !rows(&people["people"])?.is_empty()
        || client.has_owned_threads().await?
    {
        return Err(denied("A shared host requires a grant for this person."));
    }
    Ok(())
}

/// requirePerson({ client, person, url, auth }) in shared/seszat.mjs.
pub async fn require_person(client: &SeszatClient, url: &str, token: &str, person: &Value) -> Result<(), SeszatError> {
    let check = client
        .http
        .get(format!("{url}/api/auth/session"))
        .bearer_auth(token)
        .timeout(Duration::from_secs(12))
        .send();
    let (response, people) = tokio::join!(check, client.rpc("people.get", json!({})));
    let response = response?;
    let status = response.status();
    if status.as_u16() >= 500 || status.as_u16() == 429 {
        return Err(error("Session check unavailable."));
    }
    if status.is_redirection() {
        return Err(error("Unexpected session redirect."));
    }
    let session: Value = if status.is_success() { response.json().await? } else { Value::Null };
    let people = people?;
    let preview = people["selfSubject"] == people["environmentOwnerSubject"]
        && scopes_match(session.get("scopes"), &VIEW_SCOPES);
    let expected: &[&str] = if preview { &VIEW_SCOPES } else { &SCOPES };
    if session["authenticated"] != true
        || session["sessionMethod"] != "bearer-access-token"
        || session["expiresAt"] != person["expiresAt"]
        || person["expiresAt"]
            .as_str()
            .and_then(|s| crate::sys::parse_iso8601_epoch(s).ok())
            .is_none_or(|expiry| expiry * 1000.0 <= now_ms() as f64)
        || !scopes_match(session.get("scopes"), expected)
        || !scopes_match(session.get("permissions"), expected)
    {
        return Err(denied("Invalid person session."));
    }
    if !truthy(people.get("environmentOwnerSubject"))
        || !truthy(person.get("subject"))
        || people["selfSubject"] != person["subject"]
        || !rows(&people["people"])?.iter().any(|p| p["subject"] == people["selfSubject"])
    {
        return Err(denied("Unexpected host identity."));
    }
    Ok(())
}
