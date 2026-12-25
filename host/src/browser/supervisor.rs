// SPDX-License-Identifier: MPL-2.0
//! The broker can die without losing a single live document. Only the worker,
//! a service stop or a committed update ends the process tree.
use super::*;
use std::process::Child;
use std::time::{Duration, Instant};

pub(super) fn ready(home: &Path, broker: Option<u32>) -> bool {
    let Some(mark) = fs::read(home.join("browser-ready.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    else {
        return false;
    };
    let Some(pid) = mark["pid"].as_u64().and_then(|p| i32::try_from(p).ok()) else {
        return false;
    };
    if !sys::kill_exists(pid) || broker.is_some_and(|p| p != pid as u32) {
        return false;
    }
    if home.join("userdata/secrets/connect.json").exists()
        && !mark["connectedAt"]
            .as_f64()
            .is_some_and(|ms| (0.0..120.0).contains(&(sys::now_epoch_secs() - ms / 1000.0)))
    {
        return false;
    }
    worker::status(home).is_ok()
}

fn spawn_broker(root: &Path, home: &Path) -> AppResult<Child> {
    let mark = home.join("browser-ready.json");
    if mark.exists() {
        fs::remove_file(mark)?;
    }
    Ok(Command::new(root.join("node"))
        .arg(root.join("browser/main.mjs"))
        .arg(home)
        .env("NOSTREKA_HOME", home)
        .env("NOSTREKA_BROWSER_CLI", root.join("nostreka-ai"))
        .stdin(std::process::Stdio::null())
        .spawn()?)
}

struct Children<'a> {
    home: &'a Path,
    worker: Option<Child>,
    broker: Option<Child>,
}

impl Drop for Children<'_> {
    fn drop(&mut self) {
        // The worker gives Firefox a minute to save its data. Stay below the
        // 90 seconds that systemd allows for the whole stop, including
        // keep_unused, broker teardown and the fallback terminate_child below.
        let deadline = Instant::now() + Duration::from_secs(75);
        let running = self
            .worker
            .as_mut()
            .is_some_and(|worker| matches!(worker.try_wait(), Ok(None)));
        // Drain before terminating the broker so active runs and uploads are
        // still visible to the worker when it checks whether tabs are unused.
        let responsive = running && worker::keep_unused(self.home);
        sys::terminate_child(&mut self.broker);
        let _ = fs::remove_file(self.home.join("browser-ready.json"));
        if responsive
            && let Some(worker) = &mut self.worker
            && matches!(worker.try_wait(), Ok(None))
            && worker::shutdown(self.home).is_ok()
        {
            while Instant::now() < deadline {
                match worker.try_wait() {
                    Ok(Some(exit)) => {
                        if exit.success() {
                            let _ = fs::remove_file(self.home.join("worker-running"));
                        }
                        return;
                    }
                    Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                    Err(_) => break,
                }
            }
        }
        sys::terminate_child(&mut self.worker);
    }
}

pub(super) fn run(root: &Path, home: &Path, config: Option<ManagedConfig>) -> AppResult<()> {
    require(
        sys::current_platform() == Some("linux-x64") && sys::getuid() != 0,
        "Browser requires an unprivileged user on Linux x86-64.",
    )?;
    supervise(root, home, config)
}

fn supervise(root: &Path, home: &Path, config: Option<ManagedConfig>) -> AppResult<()> {
    let base = config.as_ref().and_then(|_| root.parent());
    let _supervisor = lock(base.unwrap_or(home), "supervisor.lock")?;
    let attempt = if let (Some(base), Some(config)) = (base, config.as_ref()) {
        update::start(base, root, config)?
    } else {
        false
    };
    let wakeup = sys::SignalWakeup::install()?;
    let state = home.join("state");
    sys::mkdir_p_private(&state)?;
    sys::private(&state, sys::FileKind::Dir)?;
    // A worker from a previous shutdown must release its profile before we
    // copy it or contact the socket. The supervisor lock excludes new starts.
    let profile = lock(&state, ".lock")?;
    let selection = runtime::start(root, home, base)?;
    let mut command = runtime::worker(root, &selection.path, &state)?;
    sys::write_bytes_atomic(home, &home.join("worker-running"), b"")?;
    drop(profile);
    // Drop children before the hold on every failure, including a failed
    // profile commit. Otherwise a final open could be accepted and lost.
    let mut hold = None;
    let mut children = Children {
        home,
        worker: Some(command.spawn()?),
        broker: None,
    };
    let mut trial = selection.trial || attempt;
    let started = Instant::now();
    let mut first = true;
    let mut retry = started;
    let mut window = attempt.then(Instant::now);
    let mut checking = false;
    while !sys::is_stopping() {
        if children.worker.as_mut().unwrap().try_wait()?.is_some() {
            return Err(AppError::msg("Browser worker stopped. Live tabs expired."));
        }
        if first {
            if worker::status(home).is_err() {
                require(
                    started.elapsed() < Duration::from_secs(60),
                    "Browser worker did not become ready.",
                )?;
                sys::poll_fds(&[wakeup.raw_fd()], Some(200))?;
                continue;
            }
            if trial || home.join("maintenance.json").exists() {
                // Tabs kept over an update load only after this hold.
                hold = Some(worker::Reservation::acquire(home, worker::Tabs::Unused)?);
            }
            first = false;
        }
        if let Some(broker) = &mut children.broker
            && broker.try_wait()?.is_some()
        {
            children.broker = None;
            retry = Instant::now() + Duration::from_secs(1);
            eprintln!("Restarting the Browser broker with its existing worker.");
        }
        if children.broker.is_none() && Instant::now() >= retry {
            match spawn_broker(root, home) {
                Ok(child) => {
                    children.broker = Some(child);
                    if window.is_some() {
                        window = Some(Instant::now());
                    }
                }
                Err(_) => retry = Instant::now() + Duration::from_secs(3),
            }
        }
        if trial {
            if let Some(broker) = &children.broker
                && ready(home, Some(broker.id()))
            {
                if selection.trial {
                    runtime::confirm(&selection, home, base)?;
                }
                trial = false;
            } else {
                require(
                    started.elapsed() < Duration::from_secs(120),
                    "Browser runtime trial did not become ready.",
                )?;
            }
        }
        if !trial
            && let Some(hold) = hold.take()
            && home.join("maintenance.json").exists()
        {
            hold.commit();
        }
        if !trial && let (Some(base), Some(config)) = (base, config.as_ref()) {
            if !checking {
                update::spawn_check(base.to_owned(), root.to_owned(), config.clone());
                checking = true;
            }
            if let Some(since) = window
                && since.elapsed() >= update::CONFIRM_AFTER
            {
                let healthy = || {
                    children
                        .broker
                        .as_ref()
                        .is_some_and(|b| ready(home, Some(b.id())))
                };
                if update::confirm(base, root, config, &healthy)? {
                    window = None;
                }
            }
        }
        sys::poll_fds(&[wakeup.raw_fd()], Some(500))?;
    }
    drop(children);
    if attempt && let Some(base) = base {
        update::clean_stop(base, root)?;
    }
    Ok(())
}

/// Catches a broker crash killing the worker, a raced open entering cutover,
/// tabs in use not holding an update, unused ones holding it forever, and
/// cancellation or a full service stop leaving admission or the worker stuck.
#[test]
fn broker_recovery_and_drain() {
    use std::os::unix::fs::PermissionsExt;
    use std::thread::sleep;
    // Install signal handlers only in a dedicated subprocess.
    if let Some(dir) = std::env::var_os("BROWSER_TEST_SUPERVISOR") {
        let root = Path::new(&dir);
        sys::umask_private();
        supervise(root, &root.join("host"), None).unwrap();
        return;
    }
    let tmp = sys::create_temp_dir(&std::env::temp_dir(), "b-").unwrap();
    let root = tmp.path();
    let home = root.join("host");
    for dir in ["host", "browser", "runtime/worker/bin", "runtime/firefox"] {
        fs::create_dir_all(root.join(dir)).unwrap();
    }
    for file in [
        "node",
        "runtime/worker/bin/python3",
        "runtime/firefox/firefox",
    ] {
        let path = root.join(file);
        fs::write(&path, "#!/bin/sh\nexec node \"$@\"\n").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(root.join("release.json"), r#"{"key":"fixture","build":3}"#).unwrap();
    fs::write(
        root.join("browser/main.mjs"),
        r#"
import fs from 'node:fs';
const home=process.argv[2];
if(!fs.existsSync(home+'/first')) {
  fs.writeFileSync(home+'/first',String(process.pid));
  process.exit(1);
}
fs.writeFileSync(home+'/browser-ready.json',JSON.stringify({pid:process.pid,connectedAt:null}));
setInterval(()=>{},1000);
"#,
    )
    .unwrap();
    fs::write(
        root.join("browser/runtime.mjs"),
        r#"
import fs from 'node:fs';
import net from 'node:net';
const [op,,,state]=process.argv.slice(2);
if(op==='verify') console.log(JSON.stringify({build:1,firefox:{version:'162.0'}}));
if(op==='worker') {
  fs.appendFileSync(state+'/workers','started\n');
  let draining=false;
  const server=net.createServer(socket=>socket.once('data',data=>{
    const {action,tabSet,unused}=JSON.parse(data), quiet=fs.existsSync(state+'/unused');
    let liveTabs=fs.existsSync(state+'/live') ? 1 : 0;
    if(action==='drain' && fs.existsSync(state+'/race')) liveTabs=1;
    if(action==='drain') draining=tabSet===undefined ? !liveTabs || unused===true && quiet : tabSet==='current';
    if(action==='release') draining=false;
    const body=Buffer.from(JSON.stringify({liveTabs,pendingOpens:0,tabSet:'current',draining,unused:quiet}));
    const header=Buffer.alloc(8);
    header.writeUInt32BE(body.length+4);
    header.writeUInt32BE(body.length,4);
    socket.end(Buffer.concat([header,body]),()=>{if(action==='shutdown') server.close()});
  })).listen(state+'/gecko.sock');
}
"#,
    )
    .unwrap();
    let mut child = Some(
        Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "browser::supervisor::broker_recovery_and_drain",
                "--nocapture",
            ])
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("HOME", root)
            .env("BROWSER_TEST_SUPERVISOR", root)
            .env("NOSTREKA_BROWSER_RUNTIME", root.join("runtime"))
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(12);
    while !ready(&home, None) && Instant::now() < deadline {
        sleep(Duration::from_millis(100));
    }
    let result = (|| -> AppResult<()> {
        require(
            ready(&home, None) && home.join("first").exists(),
            "broker did not restart",
        )?;
        fs::write(home.join("state/race"), "")?;
        require(
            worker::Reservation::acquire(&home, worker::Tabs::None).is_err(),
            "raced open admitted",
        )?;
        fs::remove_file(home.join("state/race"))?;
        let hold = worker::Reservation::acquire(&home, worker::Tabs::None)?;
        require(hold.valid(), "missing hold")?;
        drop(hold);
        require(
            worker::status(&home)?["draining"] == false,
            "leaked reservation",
        )?;
        fs::write(home.join("state/live"), "")?;
        require(
            worker::Reservation::acquire(&home, worker::Tabs::Set("stale")).is_err(),
            "stale tab set admitted",
        )?;
        require(
            worker::Reservation::acquire(&home, worker::Tabs::Unused).is_err(),
            "tab in use ignored",
        )?;
        fs::write(home.join("state/unused"), "")?;
        require(
            worker::Reservation::acquire(&home, worker::Tabs::None).is_err(),
            "tabs lost without a choice",
        )?;
        let hold = worker::Reservation::acquire(&home, worker::Tabs::Unused)?;
        require(hold.valid(), "unused tabs held the update")?;
        fs::remove_file(home.join("state/unused"))?;
        require(!hold.valid(), "missed a returning user")?;
        drop(hold);
        worker::maintenance(&home, &["drain", "current"])?;
        require(
            worker::status(&home)?["draining"] == true,
            "explicit drain failed",
        )?;
        worker::maintenance(&home, &["release"])?;
        Ok(())
    })();
    sys::terminate_child(&mut child);
    result.unwrap();
    assert_eq!(
        fs::read_to_string(home.join("state/workers")).unwrap(),
        "started\n"
    );
    assert!(!home.join("worker-running").exists());
    assert!(!home.join("browser-ready.json").exists());
}

/// Catches an ordered stop losing unused tabs, keeping tabs in use or after an
/// explicit drain, or hanging when the worker stops answering.
#[test]
fn keeps_unused_tabs_on_stop() {
    use std::os::unix::fs::PermissionsExt;
    use std::thread::sleep;
    if let Some(dir) = std::env::var_os("BROWSER_TEST_STOP") {
        let root = Path::new(&dir);
        sys::umask_private();
        supervise(root, &root.join("host"), None).unwrap();
        return;
    }
    let tmp = sys::create_temp_dir(&std::env::temp_dir(), "b-stop-").unwrap();
    let root = tmp.path();
    let home = root.join("host");
    let state = home.join("state");
    for dir in [
        "host/state",
        "browser",
        "runtime/worker/bin",
        "runtime/firefox",
    ] {
        fs::create_dir_all(root.join(dir)).unwrap();
    }
    fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
    for file in [
        "node",
        "runtime/worker/bin/python3",
        "runtime/firefox/firefox",
    ] {
        let path = root.join(file);
        fs::write(&path, "#!/bin/sh\nexec node \"$@\"\n").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(root.join("release.json"), r#"{"key":"fixture","build":3}"#).unwrap();
    fs::write(
        root.join("browser/main.mjs"),
        r#"
import fs from 'node:fs';
const home=process.argv[2];
fs.writeFileSync(home+'/browser-ready.json',JSON.stringify({pid:process.pid,connectedAt:null}));
setInterval(()=>{},1000);
"#,
    )
    .unwrap();
    fs::write(
        root.join("browser/runtime.mjs"),
        r#"
import fs from 'node:fs';
import net from 'node:net';
const [op,,,state]=process.argv.slice(2);
if(op==='verify') console.log(JSON.stringify({build:1,firefox:{version:'162.0'}}));
if(op==='worker') {
  const home=state.replace(/\/state$/,'');
  let draining=false, keeping=false;
  const server=net.createServer(socket=>socket.once('data',data=>{
    if(fs.existsSync(state+'/hang')) return;
    const {action,tabSet,unused}=JSON.parse(data), quiet=fs.existsSync(state+'/unused');
    const liveTabs=fs.existsSync(state+'/live') ? 1 : 0;
    const broker=fs.existsSync(home+'/browser-ready.json') ? 'broker-alive' : 'broker-gone';
    fs.appendFileSync(state+'/actions',`${action}:${unused===true?'unused':tabSet??''}:${broker}\n`);
    if(action==='drain') {
      if(unused===true) {
        if(quiet && !fs.existsSync(state+'/refuse')) draining=keeping=true;
      } else {
        draining=tabSet===undefined ? !liveTabs : tabSet==='current';
      }
    }
    if(action==='release') draining=keeping=false;
    const body=Buffer.from(JSON.stringify({liveTabs,pendingOpens:0,tabSet:'current',draining,unused:quiet}));
    const header=Buffer.alloc(8);
    header.writeUInt32BE(body.length+4);
    header.writeUInt32BE(body.length,4);
    socket.end(Buffer.concat([header,body]),()=>{
      if(action==='shutdown') {
        if(keeping) fs.writeFileSync(state+'/kept','kept');
        server.close();
      }
    });
  })).listen(state+'/gecko.sock');
  process.on('SIGTERM',()=>process.exit(0));
}
"#,
    )
    .unwrap();
    struct Guard(Option<Child>);
    impl Drop for Guard {
        fn drop(&mut self) {
            sys::terminate_child(&mut self.0);
        }
    }
    let spawn = || {
        let guard = Guard(Some(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "browser::supervisor::keeps_unused_tabs_on_stop",
                    "--nocapture",
                ])
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .env("HOME", root)
                .env("BROWSER_TEST_STOP", root)
                .env("NOSTREKA_BROWSER_RUNTIME", root.join("runtime"))
                .spawn()
                .unwrap(),
        ));
        let deadline = Instant::now() + Duration::from_secs(12);
        while !ready(&home, None) && Instant::now() < deadline {
            sleep(Duration::from_millis(50));
        }
        assert!(ready(&home, None), "supervisor did not become ready");
        guard
    };
    let reset = || {
        for name in [
            "actions",
            "kept",
            "live",
            "unused",
            "refuse",
            "hang",
            "gecko.sock",
        ] {
            let _ = fs::remove_file(state.join(name));
        }
        let _ = fs::remove_file(home.join("maintenance.json"));
    };

    // 1. Unused tab is drained before broker stops and kept on shutdown.
    reset();
    fs::write(state.join("live"), "").unwrap();
    fs::write(state.join("unused"), "").unwrap();
    let child = spawn();
    let _ = fs::remove_file(state.join("actions"));
    drop(child);
    let actions = fs::read_to_string(state.join("actions")).unwrap();
    assert!(
        actions.contains("drain:unused:broker-alive\n"),
        "expected drain(unused) while broker alive, got:\n{actions}"
    );
    assert!(actions.contains("shutdown::broker-gone\n"), "{actions}");
    assert!(state.join("kept").exists());
    assert!(!home.join("worker-running").exists());

    // 2. Tab in use is not drained or kept.
    reset();
    fs::write(state.join("live"), "").unwrap();
    let child = spawn();
    let _ = fs::remove_file(state.join("actions"));
    drop(child);
    let actions = fs::read_to_string(state.join("actions")).unwrap();
    assert!(!actions.contains("drain:"), "{actions}");
    assert!(actions.contains("shutdown::broker-gone\n"), "{actions}");
    assert!(!state.join("kept").exists());

    // 3. An explicit drain (keeping=false) is not overwritten with unused=true.
    reset();
    fs::write(state.join("live"), "").unwrap();
    fs::write(state.join("unused"), "").unwrap();
    let child = spawn();
    worker::maintenance(&home, &["drain", "current"]).unwrap();
    let _ = fs::remove_file(state.join("actions"));
    drop(child);
    let actions = fs::read_to_string(state.join("actions")).unwrap();
    assert!(!actions.contains("drain:unused"), "{actions}");
    assert!(!state.join("kept").exists());

    // 4. Worker refusing drain (e.g. unsaved form text) still shuts down cleanly without keeping.
    reset();
    fs::write(state.join("live"), "").unwrap();
    fs::write(state.join("unused"), "").unwrap();
    fs::write(state.join("refuse"), "").unwrap();
    let child = spawn();
    let _ = fs::remove_file(state.join("actions"));
    drop(child);
    let actions = fs::read_to_string(state.join("actions")).unwrap();
    assert!(actions.contains("drain:unused:broker-alive\n"), "{actions}");
    assert!(actions.contains("shutdown::broker-gone\n"), "{actions}");
    assert!(!state.join("kept").exists());
    assert!(!home.join("worker-running").exists());

    // 5. Unresponsive worker skips shutdown after status timeout and does not stall stop.
    reset();
    fs::write(state.join("live"), "").unwrap();
    fs::write(state.join("unused"), "").unwrap();
    let child = spawn();
    fs::write(state.join("hang"), "").unwrap();
    let started = Instant::now();
    drop(child);
    assert!(
        started.elapsed() < Duration::from_secs(6),
        "stop took {:?} on hung worker",
        started.elapsed()
    );
    assert!(!state.join("kept").exists());
}
