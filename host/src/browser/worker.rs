// SPDX-License-Identifier: MPL-2.0
//! A maintenance connection never fences the broker. The worker checks the
//! displayed set and open queue atomically when it changes admission.
use super::*;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

/// The tabs a restart may end.
#[derive(Clone, Copy)]
pub(crate) enum Tabs<'a> {
    /// Only a worker without tabs.
    None,
    /// Tabs nobody uses. The next worker opens them again. A worker that cannot
    /// keep tabs treats this as `None`.
    Unused,
    /// All of them. The next worker opens them again and names what a page lost.
    /// A worker that cannot do that treats this as `Unused`.
    Any,
    /// Exactly the set the owner saw. These pages are lost.
    Set(&'a str),
}

fn request(home: &Path, action: &str, tabs: Tabs) -> AppResult<Value> {
    let path = home.join("state/gecko.sock");
    sys::private(&path, sys::FileKind::Socket)?;
    let mut socket = UnixStream::connect(path)?;
    // The worker asks Firefox about unused tabs for up to 5 seconds.
    // A page that hangs keeps a forced drain waiting for two script timeouts more.
    let patience = match tabs {
        Tabs::Any => 30,
        Tabs::Unused => 8,
        _ => 3,
    };
    socket.set_read_timeout(Some(Duration::from_secs(patience)))?;
    socket.set_write_timeout(Some(Duration::from_secs(3)))?;
    let mut data = json!({"op":"maintenance","action":action});
    match tabs {
        Tabs::None => {}
        Tabs::Unused => data["unused"] = json!(true),
        Tabs::Any => {
            data["unused"] = json!(true);
            data["force"] = json!(true);
        }
        Tabs::Set(set) => data["tabSet"] = json!(set),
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
    request(home, "status", Tabs::None)
}

pub(super) fn shutdown(home: &Path) -> AppResult<()> {
    request(home, "shutdown", Tabs::None).map(|_| ())
}

/// Ask the worker to keep its tabs before a service stop. Returns `false`
/// when the worker did not answer `status`, so the stop skips `shutdown` too.
pub(super) fn keep_tabs(home: &Path) -> bool {
    // An update that is just being armed lets go once it notices the stop.
    let deadline = Instant::now() + Duration::from_secs(10);
    let _lock = loop {
        match lock(home, "maintenance.lock") {
            Ok(lock) => break lock,
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            Err(_) => return true,
        }
    };
    let Ok(current) = status(home) else {
        return false;
    };
    if current["draining"] == false {
        let _ = request(home, "drain", Tabs::Any);
    }
    true
}

/// When the next night begins for the owner. An older worker does not know.
pub(crate) fn nightfall(home: &Path) -> Option<u64> {
    status(home).ok()?["night"].as_u64()
}

fn matches(value: &Value, tabs: Tabs) -> bool {
    value["pendingOpens"] == 0
        && match tabs {
            Tabs::None => value["liveTabs"] == 0,
            Tabs::Unused => value["liveTabs"] == 0 || value["unused"] == true,
            Tabs::Any => true,
            Tabs::Set(set) => value["tabSet"] == set,
        }
}

/// A transient hold belongs to one update until commit. Losing a reply,
/// cancelling, or finding the slot occupied all reopen admission on drop.
pub(crate) struct Reservation<'a> {
    home: PathBuf,
    _lock: File,
    release: bool,
    tabs: Tabs<'a>,
}

impl<'a> Reservation<'a> {
    pub(crate) fn acquire(home: &Path, tabs: Tabs<'a>) -> AppResult<Self> {
        let lock = lock(home, "maintenance.lock")?;
        let current = status(home)?;
        require(
            current["draining"] == false && matches(&current, tabs),
            "live-tabs",
        )?;
        let hold = Self {
            home: home.to_owned(),
            _lock: lock,
            release: true,
            tabs,
        };
        let result = request(home, "drain", tabs)?;
        require(
            result["draining"] == true && matches(&result, tabs),
            "live-tabs",
        )?;
        Ok(hold)
    }

    pub(crate) fn valid(&self) -> bool {
        status(&self.home).is_ok_and(|s| s["draining"] == true && matches(&s, self.tabs))
    }

    pub(crate) fn commit(mut self) {
        self.release = false;
    }
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if self.release
            && self.home.join("state/gecko.sock").exists()
            && request(&self.home, "release", Tabs::None).is_err()
        {
            eprintln!("Could not release Browser admission. Check maintenance status.");
        }
    }
}

pub(super) fn maintenance(home: &Path, args: &[&str]) -> AppResult<Value> {
    match args {
        ["status"] => status(home),
        ["drain"] | ["drain", _] => {
            let tabs = args.get(1).map_or(Tabs::None, |set| Tabs::Set(set));
            let hold = Reservation::acquire(home, tabs)?;
            sys::write_state_atomic(&home.join("maintenance.json"), &json!({"draining":true}))?;
            hold.commit();
            status(home)
        }
        ["release"] => {
            let _lock = lock(home, "maintenance.lock")?;
            let file = home.join("maintenance.json");
            require(file.exists(), "No local maintenance hold to release.")?;
            let reply = request(home, "release", Tabs::None)?;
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
        || !matches(&current, Tabs::Set(set))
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
