# SPDX-License-Identifier: MPL-2.0
"""Verify that a previous Nostreka release installs a signed update and keeps user state."""

import configparser, contextlib, functools, hashlib, http.server, json, os, secrets
import shutil, signal, socket, ssl, subprocess, sys, tempfile, threading, time
from pathlib import Path
import xml.etree.ElementTree as ET

PREFS = {
    "browser.startup.page": 3, "browser.shell.checkDefaultBrowser": False,
    "browser.startup.homepage_override.mstone": "ignore", "browser.aboutwelcome.enabled": False,
    "marionette.port": 0, "browser.sessionstore.interval": 1000, "app.update.staging.enabled": False,
    "app.update.langpack.enabled": False, "app.update.auto": False,
    "app.update.disabledForTesting": False, "remote.prefs.recommended": False,
}
PREF_MARKER, PREF_DRAFT = "nostreka.updateTest.marker", "nostreka.updateTest.draft"
DRAFT_TEXT, SAVED_TABS = "Nostreka draft — gęślą 🛰️", ["about:robots", "about:license"]

SEED_JS = """
const [pk, dk, marker, text, tabs] = arguments, w = Services.wm.getMostRecentWindow("navigator:browser");
const { protectLocal, readLocal } = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
const sealed = protectLocal({ text });
if (readLocal(sealed)?.text !== text) throw new Error("SDR round-trip failed");
Services.prefs.setStringPref(pk, marker);
Services.prefs.setStringPref(dk, sealed);
Services.prefs.savePrefFile(null);
for (const url of tabs) w.gBrowser.addTrustedTab(url, { inBackground: false });
"""

CHECK_JS = """
const [pk, dk, marker, text, want] = arguments, w = Services.wm.getMostRecentWindow("navigator:browser");
if (!w?.gBrowser) return false;
const { readLocal } = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
const tabs = Array.from(w.gZenWorkspaces ? w.gZenWorkspaces.allStoredTabs : w.gBrowser.tabs);
const urls = tabs.map(t => {
  const s = t.linkedBrowser?.currentURI?.spec || "";
  if (s && s !== "about:blank") return s;
  try { return JSON.parse(w.SessionStore.getTabState(t)).entries?.at(-1)?.url || s; } catch { return s; }
});
const sealed = Services.prefs.getStringPref(dk, "");
return Services.prefs.getStringPref(pk, "") === marker
  && want.every(u => urls.includes(u)) && !!sealed && readLocal(sealed)?.text === text;
"""

DOWNLOAD_JS = """
const [baseUrl, wantVer, wantBuild] = arguments;
const checker = Cc["@mozilla.org/updates/update-checker;1"].getService(Ci.nsIUpdateChecker);
const aus = Cc["@mozilla.org/updates/update-service;1"].getService(Ci.nsIApplicationUpdateService);
const type = Ci.nsIUpdateChecker.FOREGROUND_CHECK;
if (!(await checker.getUpdateURL(type)).startsWith(baseUrl)) throw new Error("AppUpdateURL policy not applied");
const offer = await checker.checkForUpdates(type).result;
if (!offer.succeeded || !offer.updates.length) throw new Error("Update check offered no updates");
const update = await aus.selectUpdate(offer.updates);
if (update?.appVersion !== wantVer || update?.buildID !== wantBuild)
  throw new Error(`Unexpected update: ${update?.appVersion} ${update?.buildID}`);
if (await aus.downloadUpdate(update) !== aus.DOWNLOAD_SUCCESS) throw new Error("Update download failed");
while (aus.currentState !== aus.STATE_PENDING) {
  if (aus.currentState === aus.STATE_IDLE) throw new Error("Updater returned to IDLE before PENDING");
  await aus.stateTransition;
}
return "pending";
"""


def run(*cmd, timeout=90):
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout)
    if res.returncode != 0:
        msg = (res.stderr or res.stdout).strip().splitlines()[-1:] or [f"exit {res.returncode}"]
        raise RuntimeError(f"{cmd[0]} failed: {msg[0]}")


def find_tool(name, *fallbacks):
    for p in (*fallbacks, shutil.which(name)):
        if p and Path(p).is_file():
            return str(p)
    raise RuntimeError(f"Missing required command: {name}")


def digest_file(path, algo="sha512"):
    h = hashlib.new(algo)
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def wait_for(fn, label, timeout=30.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if val := fn():
            return val
        time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for {label}")


def read_app_ini(resources):
    ini = configparser.ConfigParser(interpolation=None)
    ini.read(resources / "application.ini")
    return ini["App"]["Version"], ini["App"]["BuildID"]


def unpack_installer(installer, root):
    if sys.platform == "darwin":
        mnt, app = root / "mnt", root / "Nostreka.app"
        mnt.mkdir()
        run("hdiutil", "attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", str(mnt), str(installer))
        try:
            run("ditto", str(mnt / "Nostreka.app"), str(app))
        finally:
            subprocess.run(["hdiutil", "detach", str(mnt)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return app, app / "Contents/MacOS/nostreka", app / "Contents/Resources"
    stage, dest = root / "stage", root / "nostreka"
    stage.mkdir()
    run("tar", "-xzf", str(installer), "-C", str(stage))
    found = [p.parent for p in stage.rglob("application.ini")]
    if len(found) != 1:
        raise RuntimeError(f"Expected 1 application.ini in {installer.name}, found {len(found)}")
    found[0].rename(dest)
    return dest, dest / "nostreka", dest


def pid_gone(pid):
    try:
        os.kill(pid, 0)
        return False
    except ProcessLookupError:
        return True


class Browser:
    def __init__(self, exe, profile, env):
        self.exe, self.profile, self.env = exe, profile, env
        self.proc = self.conn = self.stream = self.gecko_pid = None
        self.seq = 0

    def __enter__(self):
        port_file = self.profile / "MarionetteActivePort"
        port_file.unlink(missing_ok=True)
        self.proc = subprocess.Popen(
            [str(self.exe), "-headless", "-no-remote", "--marionette", "-profile", str(self.profile)],
            env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        def connect():
            with contextlib.suppress(ValueError, OSError):
                return socket.create_connection(("127.0.0.1", int(port_file.read_text().strip())), timeout=2)
        self.conn = wait_for(connect, "Marionette connection", timeout=90)
        self.conn.settimeout(120)
        self.stream = self.conn.makefile("rb")
        if self._read().get("marionetteProtocol") != 3:
            raise RuntimeError("Unexpected Marionette protocol")
        caps = self.cmd("WebDriver:NewSession", {"capabilities": {"alwaysMatch": {}}})
        self.gecko_pid = caps.get("capabilities", caps).get("moz:processID")
        self.cmd("Marionette:SetContext", {"value": "chrome"})
        return self

    def _read(self):
        size = bytearray()
        while (ch := self.stream.read(1)) != b":":
            if not ch:
                raise EOFError("Marionette connection closed")
            size.extend(ch)
        return json.loads(self.stream.read(int(size)))

    def cmd(self, method, params):
        self.seq += 1
        data = json.dumps([0, self.seq, method, params]).encode()
        self.conn.sendall(f"{len(data)}:".encode() + data)
        reply = self._read()
        if reply[1] != self.seq or reply[2]:
            err = reply[2] and (reply[2].get("message") or reply[2].get("error")) or "sequence mismatch"
            raise RuntimeError(f"{method} failed: {err}")
        return reply[3]

    def js(self, body, *args, async_=False):
        if async_:
            body = (f"const done = arguments[arguments.length - 1];(async () => {{ {body} }})()"
                    ".then(v => done({ ok: v }), e => done({ err: String(e?.message || e) }));")
        res = self.cmd("WebDriver:ExecuteAsyncScript" if async_ else "WebDriver:ExecuteScript", {
            "script": body, "args": list(args), "newSandbox": True,
            "sandbox": "system", "line": 1, "filename": "test-update.js",
        })["value"]
        if async_ and isinstance(res, dict) and "err" in res:
            raise RuntimeError(res["err"])
        return res["ok"] if async_ else res

    def __exit__(self, *_):
        if self.conn:
            with contextlib.suppress(Exception):
                self.cmd("Marionette:Quit", {"flags": ["eAttemptQuit"]})
            with contextlib.suppress(Exception):
                self.conn.close()
        if self.proc:
            for sig, wait_s in ((None, 15), (signal.SIGTERM, 5), (signal.SIGKILL, 5)):
                if sig:
                    self.proc.send_signal(sig)
                with contextlib.suppress(subprocess.TimeoutExpired):
                    self.proc.wait(timeout=wait_s)
                    break
        if self.gecko_pid and (not self.proc or self.gecko_pid != self.proc.pid):
            try:
                wait_for(lambda: pid_gone(self.gecko_pid), "restarted browser shutdown", timeout=20)
            except RuntimeError:
                for sig in (signal.SIGTERM, signal.SIGKILL):
                    with contextlib.suppress(OSError):
                        os.kill(self.gecko_pid, sig)
                    time.sleep(1)


class FeedHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/update.xml") and "force=1" not in self.path:
            self.send_response(200)
            self.send_header("Content-Type", "text/xml")
            self.send_header("Content-Length", "19")
            self.end_headers()
            self.wfile.write(b"<updates></updates>")
            return
        super().do_GET()

    def log_message(self, *_):
        pass


def start_https_feed(root, profile, update_dir, mar):
    openssl = find_tool("openssl", "/opt/homebrew/opt/openssl@3/bin/openssl", "/usr/local/opt/openssl@3/bin/openssl")
    certutil = find_tool("certutil", "/opt/homebrew/bin/certutil", "/usr/local/bin/certutil")
    ca, ca_key, cert, key, csr, ext = (root / n for n in ("ca.pem", "ca.key", "cert.pem", "srv.key", "srv.csr", "ext"))
    run(openssl, "req", "-new", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1",
        "-subj", "/CN=Nostreka Update Test CA", "-addext", "basicConstraints=critical,CA:TRUE",
        "-keyout", str(ca_key), "-out", str(ca))
    run(openssl, "req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=127.0.0.1",
        "-keyout", str(key), "-out", str(csr))
    ext.write_text("subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n")
    run(openssl, "x509", "-req", "-in", str(csr), "-CA", str(ca), "-CAkey", str(ca_key),
        "-days", "1", "-out", str(cert), "-extfile", str(ext))
    run(certutil, "-d", f"sql:{profile}", "-A", "-n", "Nostreka Update Test CA", "-t", "C,,", "-i", str(ca))
    feed = root / "feed"
    feed.mkdir()
    shutil.copyfile(mar, feed / mar.name)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(FeedHandler, directory=str(feed)))
    url = f"https://127.0.0.1:{server.server_port}/"
    tree = ET.parse(update_dir / "update.xml")
    tree.getroot().find("./update/patch").set("URL", url + mar.name)
    tree.write(feed / "update.xml", encoding="utf-8", xml_declaration=True)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(str(cert), str(key))
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    key.unlink()
    ca_key.unlink()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, url


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: python3 updates/test-update.py PREVIOUS_INSTALLER UPDATE_DIR")
    os.umask(0o077)
    installer, update_dir = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    manifest, mars = update_dir / "update.xml", list(update_dir.glob("*.mar"))
    if not installer.is_file() or not manifest.is_file() or len(mars) != 1:
        raise RuntimeError("Need PREVIOUS_INSTALLER and UPDATE_DIR containing update.xml and one .mar")
    mar = mars[0]
    xml = ET.parse(manifest).getroot()
    upd, patch = xml.find("update"), xml.find("./update/patch")
    if upd is None or patch is None:
        raise RuntimeError("Invalid update.xml: missing update or patch")
    new_ver, new_build = upd.get("appVersion"), upd.get("buildID")
    if mar.stat().st_size != int(patch.get("size", -1)) or digest_file(mar, patch.get("hashFunction", "sha512")) != patch.get("hashValue"):
        raise RuntimeError("MAR size or hash does not match update.xml")

    t0, marker = time.monotonic(), secrets.token_hex(8)
    state_args = (PREF_MARKER, PREF_DRAFT, marker, DRAFT_TEXT, SAVED_TABS)
    root = Path(tempfile.mkdtemp(prefix="nostreka-update-test-"))
    try:
        app, exe, resources = unpack_installer(installer, root)
        old_ver, old_build = read_app_ini(resources)
        if (old_ver, old_build) == (new_ver, new_build):
            raise RuntimeError(f"Installer is already at {new_ver} ({new_build})")
        home, profile, runtime, tmp = (root / n for n in ("home", "profile", "runtime", "tmp"))
        for d in (home, profile, runtime, tmp):
            d.mkdir()
        (profile / "user.js").write_text("".join(f'user_pref("{k}", {json.dumps(v)});\n' for k, v in PREFS.items()))
        env = {
            "HOME": str(home), "TMPDIR": str(tmp) + "/", "LANG": "en_US.UTF-8",
            "XDG_CONFIG_HOME": str(home / ".config"), "XDG_DATA_HOME": str(home / ".local/share"),
            "XDG_CACHE_HOME": str(home / ".cache"), "XDG_RUNTIME_DIR": str(runtime),
            "PATH": os.environ.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
            "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1", "MOZ_HEADLESS": "1",
            "MOZ_NO_REMOTE": "1", "MOZ_CRASHREPORTER_DISABLE": "1",
            **({"CFFIXED_USER_HOME": str(home)} if sys.platform == "darwin" else {}),
        }
        with Browser(exe, profile, env) as b:
            if tuple(b.js("return [Services.appinfo.version, Services.appinfo.appBuildID];")) != (old_ver, old_build):
                raise RuntimeError("Launched browser version does not match application.ini")
            b.js(SEED_JS, *state_args)
            wait_for(lambda: b.js(CHECK_JS, *state_args), "seeded state", timeout=20)
            time.sleep(1.5)
        server, url = start_https_feed(root, profile, update_dir, mar)
        policies_dir = resources / "distribution"
        created_dir = not policies_dir.exists()
        policies_dir.mkdir(exist_ok=True)
        policies_file = policies_dir / "policies.json"
        policies_file.write_text(json.dumps({"policies": {"AppUpdateURL": url + "update.xml", "AppAutoUpdate": True}}))
        try:
            with Browser(exe, profile, env) as b:
                b.cmd("WebDriver:SetTimeouts", {"script": 120000})
                if b.js(DOWNLOAD_JS, url, new_ver, new_build, async_=True) != "pending":
                    raise RuntimeError("Update did not reach STATE_PENDING")
        finally:
            server.shutdown()
            server.server_close()
            policies_file.unlink(missing_ok=True)
            if created_dir:
                with contextlib.suppress(OSError):
                    policies_dir.rmdir()
        with Browser(exe, profile, env) as b:
            if read_app_ini(resources) != (new_ver, new_build):
                raise RuntimeError(f"Update did not apply: application.ini has {read_app_ini(resources)}")
            got = tuple(b.js("return [Services.appinfo.version, Services.appinfo.appBuildID];"))
            if got != (new_ver, new_build):
                raise RuntimeError(f"Services.appinfo has {got}, expected {(new_ver, new_build)}")
            wait_for(lambda: b.js(CHECK_JS, *state_args), "restored pref, tabs, and sealed draft", timeout=25)
        if sys.platform == "darwin":
            run("codesign", "--verify", "--deep", "--strict", str(app), timeout=90)
    finally:
        if sys.platform == "darwin":
            subprocess.run(["chmod", "-RN", str(root)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        shutil.rmtree(root)
    print(f"OK {old_ver} ({old_build}) -> {new_ver} ({new_build}) in {time.monotonic() - t0:.1f}s (pref, tabs, draft preserved)")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        sys.exit(1)
