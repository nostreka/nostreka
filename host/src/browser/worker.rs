// SPDX-License-Identifier: MPL-2.0
//! A maintenance connection never fences the broker. The worker checks the
//! displayed set and open queue atomically when it changes admission.
use super::*;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::time::Duration;

fn request(home: &Path, action: &str, set: Option<&str>) -> AppResult<Value> {
    let path = home.join("state/gecko.sock");
    sys::private(&path, sys::FileKind::Socket)?;
    let mut socket = UnixStream::connect(path)?;
    socket.set_read_timeout(Some(Duration::from_secs(3)))?;
    socket.set_write_timeout(Some(Duration::from_secs(3)))?;
    let mut data = json!({"op":"maintenance","action":action});
    if let Some(set) = set {
        data["tabSet"] = json!(set);
    }
    writeln!(socket, "{data}")?;
    let mut header = [0; 8];
    socket.read_exact(&mut header)?;
    let size = u32::from_be_bytes(header[..4].try_into().unwrap());
    let len = u32::from_be_bytes(header[4..].try_into().unwrap());
    require(
        len <= 16384 && size == len + 4,
        "Invalid Browser maintenance packet.",
    )?;
    let mut bytes = vec![0; len as usize];
    socket.read_exact(&mut bytes)?;
    let reply: Value = serde_json::from_slice(&bytes)?;
    require(
        reply.get("refused").is_none()
            && reply["liveTabs"].is_u64()
            && reply["pendingOpens"].is_u64()
            && reply["tabSet"].is_string()
            && reply["draining"].is_boolean(),
        "Invalid Browser maintenance status.",
    )?;
    Ok(reply)
}

pub(super) fn status(home: &Path) -> AppResult<Value> {
    request(home, "status", None)
}

pub(super) fn shutdown(home: &Path) -> AppResult<()> {
    request(home, "shutdown", None).map(|_| ())
}

fn matches(value: &Value, set: Option<&str>) -> bool {
    value["pendingOpens"] == 0
        && match set {
            None => value["liveTabs"] == 0,
            Some(set) => value["tabSet"] == set,
        }
}

/// A transient hold belongs to one update until commit. Losing a reply,
/// cancelling, or finding the slot occupied all reopen admission on drop.
pub(crate) struct Reservation {
    home: PathBuf,
    _lock: File,
    release: bool,
    set: Option<String>,
}

impl Reservation {
    pub(crate) fn acquire(home: &Path, set: Option<&str>) -> AppResult<Self> {
        let lock = lock(home, "maintenance.lock")?;
        let current = status(home)?;
        require(
            current["draining"] == false && matches(&current, set),
            "live-tabs",
        )?;
        let hold = Self {
            home: home.to_owned(),
            _lock: lock,
            release: true,
            set: set.map(str::to_owned),
        };
        let result = request(home, "drain", set)?;
        require(
            result["draining"] == true && matches(&result, set),
            "live-tabs",
        )?;
        Ok(hold)
    }

    pub(crate) fn valid(&self) -> bool {
        status(&self.home).is_ok_and(|s| s["draining"] == true && matches(&s, self.set.as_deref()))
    }

    pub(crate) fn commit(mut self) {
        self.release = false;
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if self.release
            && self.home.join("state/gecko.sock").exists()
            && request(&self.home, "release", None).is_err()
        {
            eprintln!("Could not release Browser admission. Check maintenance status.");
        }
    }
}

pub(super) fn maintenance(home: &Path, args: &[&str]) -> AppResult<Value> {
    match args {
        ["status"] => status(home),
        ["drain"] | ["drain", _] => {
            let set = args.get(1).copied();
            let hold = Reservation::acquire(home, set)?;
            sys::write_state_atomic(&home.join("maintenance.json"), &json!({"draining":true}))?;
            hold.commit();
            status(home)
        }
        ["release"] => {
            let _lock = lock(home, "maintenance.lock")?;
            let file = home.join("maintenance.json");
            require(file.exists(), "No local maintenance hold to release.")?;
            let reply = request(home, "release", None)?;
            require(
                reply["draining"] == false,
                "Could not release Browser admission.",
            )?;
            fs::remove_file(file)?;
            Ok(reply)
        }
        _ => Err(AppError::msg(
            "Use maintenance status, drain [TAB_SET] or release.",
        )),
    }
}

pub(super) fn restart(base: &Path, home: &Path, set: &str) -> AppResult<Value> {
    let _lock = update::lock(base)?;
    let current = status(home)?;
    if current["draining"] != false
        || !matches(&current, Some(set))
        || update::read(base)?.armed.is_some()
    {
        return Ok(json!({"accepted":false,"waiting":"live-tabs"}));
    }
    sys::write_state_atomic(
        &base.join("restart.json"),
        &json!({"tabSet":set,"requested":sys::now_epoch_secs()}),
    )?;
    Ok(json!({"accepted":true,"liveTabs":current["liveTabs"]}))
}

pub(crate) fn take_restart(base: &Path) -> AppResult<Option<String>> {
    let _lock = update::lock(base)?;
    let file = base.join("restart.json");
    if !file.exists() {
        return Ok(None);
    }
    let request: Value = serde_json::from_slice(&fs::read(&file)?)?;
    fs::remove_file(file)?;
    if request["requested"]
        .as_f64()
        .is_some_and(|s| (0.0..60.0).contains(&(sys::now_epoch_secs() - s)))
    {
        return Ok(request["tabSet"].as_str().map(str::to_owned));
    }
    Ok(None)
}
