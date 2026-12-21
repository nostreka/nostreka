// SPDX-License-Identifier: MPL-2.0
//! The saved operator binding, as `binding`, `requireBinding` and
//! `checkOperator` in `connect/pair.mjs`.

use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::api::{ApiError, id_value, is_number, same};
use super::truthy;

fn error(status: Option<u16>, message: &str) -> ApiError {
    ApiError { status, message: message.into(), revoked: matches!(status, Some(401 | 403)) }
}

/// `bindingPath(home, external)`.
pub fn binding_path(home: &Path, external: bool) -> PathBuf {
    home.join("userdata/secrets").join(if external { "seszat.json" } else { "connect.json" })
}

/// `binding(file)`: `None` when absent; an error unless it is a private regular
/// file with one link, owned by this user.
pub fn read_binding(path: &Path) -> Result<Option<Value>, ApiError> {
    let unreadable = || error(None, "Cannot read Connect credentials.");
    let stat = match std::fs::symlink_metadata(path) {
        Ok(stat) => stat,
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => return Ok(None),
        Err(_) => return Err(unreadable()),
    };
    if !stat.is_file() || stat.nlink() != 1 || stat.uid() != crate::sys::getuid() || stat.mode() & 0o077 != 0 {
        return Err(error(None, "Unsafe Connect credentials."));
    }
    let bytes = std::fs::read(path).map_err(|_| unreadable())?;
    serde_json::from_str(&String::from_utf8_lossy(&bytes)).map(Some).map_err(|_| unreadable())
}

/// `requireBinding(saved)`: the owner key and installation must already be
/// known locally. Nothing returned by status can enroll a host or replace a pin.
pub fn require_binding(saved: &Value) -> Result<(), ApiError> {
    let credential = |name| saved.get("credentials").and_then(|c| c.get(name));
    let account = saved.get("accountId");
    let person = saved.get("person");
    if truthy(saved.get("browserOnly"))
        && ["storageOnly", "owner", "person", "home", "hostOnly"].iter().any(|key| truthy(saved.get(key)))
        || !id_value(saved.get("managerId"))
        || !truthy(credential("instance"))
        || !truthy(credential("salt"))
        || !truthy(credential("origin"))
        || !same(credential("pinnedOrigin"), credential("origin"))
        || (account.is_some() && !id_value(account))
        || (truthy(person) && (!truthy(account) || !same(person.and_then(|p| p.get("accountId")), account)))
    {
        return Err(error(Some(403), "Verify the owner and pair this host again."));
    }
    Ok(())
}

/// `offeredServices(owner, hostOnly, storageOnly)`.
fn offered_services(saved: &Value) -> &'static [&'static str] {
    if truthy(saved.get("browserOnly")) {
        &["browser"]
    } else if truthy(saved.get("storageOnly")) {
        &["storage"]
    } else if truthy(saved.get("owner")) {
        &["tet"]
    } else if truthy(saved.get("hostOnly")) {
        &["host", "tools"]
    } else {
        &["host", "tet"]
    }
}

/// `checkOperator(saved, client, status)`.
pub fn check_operator(saved: &Value, client_id: &str, status: &Value) -> Result<(), ApiError> {
    let devices =
        status.get("devices").and_then(Value::as_array).ok_or_else(|| error(None, "Invalid Connect response."))?;
    let own = devices.iter().find(|d| d.get("id").and_then(Value::as_str) == Some(client_id));
    let manager = devices.iter().find(|d| same(d.get("id"), saved.get("managerId")));
    let services = offered_services(saved);
    let credential = |name| saved.get("credentials").and_then(|c| c.get(name));
    fn field<'a>(device: Option<&'a Value>, name: &str) -> Option<&'a Value> {
        device.and_then(|d| d.get(name))
    }
    let own_services = field(own, "services").and_then(Value::as_array);
    if !is_number(status.get("fleet"), 1.0)
        || !is_number(status.get("wire"), 2.0)
        || !same(status.get("instance"), credential("instance"))
        || !same(status.get("salt"), credential("salt"))
        || !id_value(status.get("accountId"))
        || (saved.get("accountId").is_some() && !same(saved.get("accountId"), status.get("accountId")))
        || !truthy(field(own, "operator"))
        || truthy(field(own, "pending"))
        || truthy(field(own, "blocked"))
        || !same(field(own, "approvedBy"), saved.get("managerId"))
        || !truthy(field(manager, "manager"))
        || truthy(field(manager, "pending"))
        || truthy(field(manager, "blocked"))
        || !own_services.is_some_and(|list| {
            list.len() == services.len() && services.iter().all(|s| list.iter().any(|v| v.as_str() == Some(s)))
        })
    {
        return Err(error(Some(403), "Operator authorization changed."));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Catches regressions where storage-only operator bindings advertise coding execution services (`host`/`tools`).
    #[test]
    fn storage_only_offers_only_storage_service() {
        assert_eq!(offered_services(&json!({ "storageOnly": true })), &["storage"]);
        assert_eq!(offered_services(&json!({ "hostOnly": true })), &["host", "tools"]);
        assert_eq!(offered_services(&json!({ "owner": "u" })), &["tet"]);
        assert_eq!(offered_services(&json!({})), &["host", "tet"]);
    }
}
