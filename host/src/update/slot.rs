// SPDX-License-Identifier: MPL-2.0
//! The account's update slot in Connect, used through the service's own pairing.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::Value;

use super::{Outcome, Report};
use crate::connect::api::{ApiError, ConnectClient};
use crate::connect::binding::read_binding;
use crate::session::ManagedConfig;

/// The Connect binding of the service's role, where `nostreka-ai pair` writes it.
fn binding(config: &ManagedConfig) -> PathBuf {
    let secrets = Path::new(&config.operator).join("userdata/secrets");
    if config.external {
        secrets.join("seszat.json")
    } else if config.role == "tet" {
        Path::new(&config.home).join("userdata/secrets/tet/connect.json")
    } else {
        secrets.join("connect.json")
    }
}

/// Whether the listener, Tet or storage recorded a successful Connect directory
/// refresh since `since` and within the last two minutes. A connected process
/// records one every minute. A host that is not paired needs none.
pub fn connected_since(config: &ManagedConfig, since: SystemTime) -> bool {
    let binding = binding(config);
    if !binding.exists() {
        return true;
    }
    let mut mark = binding.into_os_string();
    mark.push(".connected");
    fs::metadata(mark)
        .and_then(|meta| meta.modified())
        .is_ok_and(|modified| {
            modified >= since
                && SystemTime::now()
                    .duration_since(modified)
                    .map_or(true, |age| age < Duration::from_secs(120))
        })
}

pub(super) enum Pairing {
    Unpaired,
    Paired(ConnectClient),
    /// Paired, but the saved credentials cannot be used.
    Broken,
}

pub(super) fn pairing(config: &ManagedConfig) -> Pairing {
    match read_binding(&binding(config)) {
        Ok(None) => Pairing::Unpaired,
        Ok(Some(saved)) => {
            match ConnectClient::restore(saved.get("credentials").unwrap_or(&Value::Null)) {
                Ok(client) => Pairing::Paired(client),
                Err(_) => Pairing::Broken,
            }
        }
        Err(_) => Pairing::Broken,
    }
}

/// The account's update state, `None` when this Connect has no update slot.
pub(super) struct Updates {
    pub busy: bool,
    pub failed: Vec<u64>,
}

pub(super) async fn updates(
    client: &ConnectClient,
    build: Option<u64>,
) -> Result<Option<Updates>, ApiError> {
    Ok(client.report_build(build).await?.map(|updates| Updates {
        busy: updates.get("busy").and_then(Value::as_bool).unwrap_or(true),
        failed: updates
            .get("failedBuilds")
            .and_then(Value::as_array)
            .map(|list| list.iter().filter_map(Value::as_u64).collect())
            .unwrap_or_default(),
    }))
}

/// Deliver one report. True once Connect acknowledged it, or when it can never
/// be delivered; false to keep it for a later retry.
pub(super) async fn deliver(client: &ConnectClient, report: &Report) -> bool {
    let op = match report.op {
        Outcome::Release => "release",
        Outcome::Fail => "fail",
    };
    match client.update_slot(op, report.build).await {
        Ok(()) => true,
        // Nothing left to release: a retry after a lost reply, or the slot was freed.
        Err(e) if e.status == Some(409) && report.op == Outcome::Release => true,
        // This host does not hold the slot for the build, as after `rollback` of a
        // confirmed release. Record the failure through the free slot.
        Err(e) if e.status == Some(409) => match updates(client, None).await {
            Ok(Some(state)) if state.failed.contains(&report.build) => true,
            Ok(Some(state)) if !state.busy => {
                client.update_slot("take", report.build).await.is_ok()
                    && client.update_slot("fail", report.build).await.is_ok()
            }
            _ => false,
        },
        // A blocked or removed device can no longer report, and Connect freed its slot.
        Err(e) if e.revoked => true,
        Err(_) => false,
    }
}
