// SPDX-License-Identifier: MPL-2.0
//! SESZAT_BIN=/path/to/seszat cargo test --locked --manifest-path host/Cargo.toml --test seszat -- --ignored

use std::net::TcpListener;
use std::process::Stdio;
use std::time::Duration;

use futures_util::StreamExt;
use nostreka_host::seszat::{SeszatClient, require_person, require_personal};
use nostreka_host::sys::create_temp_dir;
use serde_json::{Value, json};
use tokio::process::Command;
use tokio::time::{sleep, timeout};

/// Catches wire incompatibilities and accepting a session for the wrong environment or person.
#[tokio::test]
#[ignore = "requires a Seszat release launcher in SESZAT_BIN"]
async fn isolated_seszat() {
    for shared in [false, true] {
        let home = create_temp_dir(&std::env::temp_dir(), "nostreka-seszat-").unwrap();
        let home = home.path();
        let cli = || {
            let mut command = Command::new(std::env::var_os("SESZAT_BIN").expect("SESZAT_BIN"));
            command
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("HOME", home)
                .env("SESZAT_HOME", home)
                .current_dir(home)
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            command
        };
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut start = cli();
        if shared {
            start
                .env("SESZAT_OIDC_ISSUER", "https://issuer.invalid")
                .env("SESZAT_OIDC_AUDIENCE", "test")
                .env("SESZAT_OIDC_CLIENT_IDS", r#"["client"]"#)
                .env("SESZAT_OIDC_OWNER_SUBJECTS", r#"["owner"]"#);
        }
        let mut server = start
            .args(["--host", "127.0.0.1", "--port", &port.to_string(), "--base-dir"])
            .arg(home)
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let runtime = home.join("userdata/server-runtime.json");
        timeout(Duration::from_secs(30), async {
            while !runtime.exists() {
                assert!(server.try_wait().unwrap().is_none(), "isolated Seszat exited");
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        let url = format!("http://127.0.0.1:{port}");
        let record: Value = serde_json::from_slice(&std::fs::read(runtime).unwrap()).unwrap();
        assert_eq!(record["origin"], url);
        let id = std::fs::read_to_string(home.join("userdata/environment-id")).unwrap();
        let issued = cli()
            .args(["auth", "session", "issue", "--base-dir"])
            .arg(home)
            .args(["--scope", "orchestration:read", "--scope", "orchestration:operate", "--json"])
            .output()
            .await
            .unwrap();
        assert!(issued.status.success());
        let grant: Value = serde_json::from_slice(&issued.stdout).unwrap();
        let token = grant["token"].as_str().unwrap();
        assert!(SeszatClient::connect(&url, token, "wrong-id").await.is_err());
        let client = SeszatClient::connect(&url, token, id.trim()).await.unwrap();
        let people = client.rpc("people.get", json!({})).await.unwrap();
        let person = json!({"subject": "owner", "expiresAt": grant["expiresAt"]});
        if shared {
            assert_eq!(people["selfSubject"], "owner");
            assert_eq!(require_personal(&client).await.unwrap_err().status, Some(403));
            require_person(&client, &url, token, &person).await.unwrap();
            let wrong = json!({"subject": "other", "expiresAt": grant["expiresAt"]});
            let err = require_person(&client, &url, token, &wrong).await.unwrap_err();
            assert_eq!(err.message, "Unexpected host identity.");
            let expired = json!({"subject": "owner", "expiresAt": "2000-01-01T00:00:00Z"});
            let err = require_person(&client, &url, token, &expired).await.unwrap_err();
            assert_eq!(err.message, "Invalid person session.");
        } else {
            assert_eq!(people["people"], json!([]));
            // Includes the HTTP shell and archived-shell RPC even on an empty home.
            require_personal(&client).await.unwrap();
            let older = client
                .rpc(
                    "orchestration.getOlderSettledThreads",
                    json!({
                        "before": {"settledAt": grant["expiresAt"]}, "limit": 50
                    }),
                )
                .await
                .unwrap();
            assert_eq!(older["threads"], json!([]));
        }
        // A requested completion marker cannot arrive until the snapshot chunk is acknowledged.
        let input = if shared {
            json!({"requestCompletionMarker": true})
        } else {
            json!({})
        };
        let mut changes = client.stream("orchestration.subscribeShell", input).await.unwrap();
        let first = timeout(Duration::from_secs(15), changes.next()).await.unwrap().unwrap().unwrap();
        assert_eq!(first["kind"], "snapshot");
        if shared {
            let next = timeout(Duration::from_secs(5), changes.next()).await.unwrap().unwrap().unwrap();
            assert_eq!(next["kind"], "synchronized");
        }
        assert!(timeout(Duration::from_millis(100), changes.next()).await.is_err());
        timeout(Duration::from_secs(3), client.close()).await.unwrap();
        assert!(changes.next().await.is_none());
        server.kill().await.unwrap();
    }
}
