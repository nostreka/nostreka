# SPDX-License-Identifier: MPL-2.0
"""Start the local T3 host or connect a browser to it."""

from contextlib import closing, contextmanager
import fcntl
import hmac
import http.client
import json
import os
from pathlib import Path
import secrets
import select
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time

HOST = "127.0.0.1"
SCOPES = ["orchestration:read", "orchestration:operate"]
stopping = False


def stop(*_):
    global stopping
    stopping = True


@contextmanager
def process_exit(pid):
    if sys.platform == "darwin":
        with closing(select.kqueue()) as queue:
            event = select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD,
                                  fflags=select.KQ_NOTE_EXIT)
            queue.control([event], 0)
            yield queue.fileno()
    else:
        fd = os.pidfd_open(pid)
        try:
            yield fd
        finally:
            os.close(fd)


def request(connection, path, *, body=None, headers=None):
    connection.request("POST" if body else "GET", path, body, headers or {})
    response = connection.getresponse()
    if response.status != 200:
        raise ConnectionError(f"Local service returned {response.status}")
    return response.read(65536), response.headers


def verify(connection, secret):
    if not isinstance(secret, str) or len(secret) != 64:
        raise RuntimeError("Invalid local service state")
    # Never reconnect implicitly, especially between the proof and a privileged request.
    connection.auto_open = False
    challenge = secrets.token_hex(32)
    proof, headers = request(connection, "/.well-known/t3/desktop-readiness?challenge=" + challenge)
    expected = hmac.new(secret.encode(), f"t3-desktop-readiness:{challenge}".encode(), "sha256")
    if not hmac.compare_digest(proof, expected.hexdigest().encode()):
        raise RuntimeError("Port belongs to a different service")
    # An application update can leave the previous host running a turn.
    return headers.get("Nostreka-Browser") == "1"


class LocalHost:
    def __init__(self, home, binary, project):
        self.home = home
        self.binary = binary
        self.project = project
        self.state = home / "service.json"
        self.runtime = home / "userdata/server-runtime.json"
        self.clients = home / "clients"
        self.process = None

    def connect(self):
        connection = http.client.HTTPConnection(HOST, self.port, timeout=3)
        connection.connect()
        return connection

    def start(self):
        self.secret = secrets.token_hex(32)
        self.process = subprocess.Popen(
            [self.binary, "--mode", "web", "--host", HOST, "--port", str(self.port),
             "--base-dir", self.home, "--no-browser", "--bootstrap-fd", "0",
             "--auto-bootstrap-project-from-cwd", self.project],
            cwd=self.project, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, start_new_session=True, text=True,
        )
        self.pid = self.process.pid
        with self.process.stdin as pipe:
            with tempfile.NamedTemporaryFile(mode="w", dir=self.home, delete=False) as temp:
                json.dump({"port": self.port, "pid": self.pid, "secret": self.secret}, temp)
            os.replace(temp.name, self.state)
            pipe.write(json.dumps({
                "mode": "desktop", "noBrowser": True, "host": HOST, "port": self.port,
                "desktopBootstrapToken": "", "desktopReadinessSecret": self.secret,
                "tailscaleServeEnabled": False, "tailscaleServePort": 443,
            }) + "\n")

        deadline = time.monotonic() + 30
        while not stopping and time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError("Local service failed to start")
            try:
                with closing(self.connect()) as connection:
                    self.browser = verify(connection, self.secret)
                    if self.runtime.exists() and json.loads(self.runtime.read_text())["pid"] == self.pid:
                        return self.identify(connection)
            except (OSError, http.client.HTTPException):
                pass
            time.sleep(0.2)
        raise TimeoutError("Local service did not become ready")

    def identify(self, connection):
        runtime = json.loads(self.runtime.read_text())
        origin = f"http://{HOST}:{self.port}"
        if runtime["origin"] != origin or runtime["pid"] != self.pid:
            raise RuntimeError("Unexpected local server process")
        body, _ = request(connection, "/.well-known/t3/environment")
        environment = json.loads(body)
        identity = (self.home / "userdata/environment-id").read_text().strip()
        if (environment["orchestrationProtocolVersion"] != 2 or not identity or
                environment["environmentId"] != identity):
            raise RuntimeError("Unexpected local environment")
        return {"origin": origin, "environmentId": identity}

    def ensure(self):
        try:
            config = json.loads(self.state.read_text())
        except (FileNotFoundError, ValueError):
            config = {}
        self.port = config.get("port") if isinstance(config, dict) else None
        if type(self.port) is int and 0 < self.port <= 65535:
            try:
                connection = self.connect()
            except ConnectionRefusedError:
                pass
            else:
                with closing(connection):
                    self.secret = config["secret"]
                    self.browser = verify(connection, self.secret)
                    self.pid = config["pid"]
                    return self.identify(connection)
        else:
            # Never replace the readiness secret of an existing server when
            # its launcher record has been lost or damaged.
            if self.runtime.exists():
                try:
                    os.kill(json.loads(self.runtime.read_text())["pid"], 0)
                except ProcessLookupError:
                    pass
                else:
                    raise RuntimeError("Cannot identify the running local service")
            with socket.socket() as sock:
                sock.bind((HOST, 0))
                self.port = sock.getsockname()[1]
        try:
            return self.start()
        except BaseException:
            if self.process is not None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait()
            raise

    def issue(self, *args):
        return json.loads(subprocess.check_output(
            [self.binary, "auth", "session", "issue", "--base-dir", self.home, "--json",
             "--label", "Nostreka", *args],
            stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
        ))

    def revoke(self, session_id, *, pairing=False):
        # The T3 revoke CLI trusts the recorded port. Use the same verified TCP
        # connection for the request instead. The browser never sees this authority.
        with closing(self.connect()) as connection:
            verify(connection, self.secret)
            admin = self.issue("--scope", "access:write", "--ttl", "10s")
            path, field = ("pairing-links", "id") if pairing else ("clients", "sessionId")
            request(connection, f"/api/auth/{path}/revoke",
                    body=json.dumps({field: session_id}),
                    headers={"Content-Type": "application/json",
                             "Authorization": "Bearer " + admin["token"]})

    def pairing(self, host, command):
        """One short-lived pairing key per approval. Only a public label is retained."""
        if command.get("environmentId") != host["environmentId"]:
            raise RuntimeError("The local host changed")

        def auth(*args):
            return json.loads(subprocess.check_output(
                [self.binary, "auth", *args, "--base-dir", self.home, "--json"],
                stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
            ))

        tag = command.get("revoke")
        if tag is None:
            tag = secrets.token_hex(16)
            link = auth("pairing", "create", "--ttl", "5m", "--label", "Nostreka " + tag,
                        "--scope", SCOPES[0], "--scope", SCOPES[1])
            if set(link["scopes"]) != set(SCOPES):
                raise RuntimeError("Unexpected pairing scopes")
            return {"credential": link["credential"], "tag": tag}

        if not isinstance(tag, str) or len(tag) != 32 or not all(c in "0123456789abcdef" for c in tag):
            raise RuntimeError("Unknown device")
        label = "Nostreka " + tag
        for link in auth("pairing", "list"):
            if link.get("label") == label:
                self.revoke(link["id"], pairing=True)
        for client in auth("session", "list"):
            if client["client"].get("label") == label:
                self.revoke(client["sessionId"])
        return {"revoked": True}

    def reap_clients(self):
        # A dead monitor (or a dead server during revoke) leaves only a session ID.
        # Live monitors keep their own file locked, including during normal revoke.
        self.clients.mkdir(exist_ok=True)
        for path in self.clients.iterdir():
            try:
                with path.open() as client:
                    # After a server restart all previous clients are disconnected.
                    if self.process is None:
                        fcntl.flock(client, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.revoke(path.name)
                    path.unlink(missing_ok=True)
            except (FileNotFoundError, BlockingIOError):
                continue

    def attach(self, host, lock, pidfd):
        def exited():
            return bool(select.select([pidfd], [], [], 0)[0])

        session = self.issue("--scope", SCOPES[0], "--scope", SCOPES[1])
        path = self.clients / session["sessionId"]
        with path.open("x") as client:
            fcntl.flock(client, fcntl.LOCK_EX)
            lock.close()
            try:
                # EOF tells the browser to drop the grant before waiting for cleanup.
                with os.fdopen(1, "wb") as pipe:
                    if set(session["scopes"]) != set(SCOPES) or stopping or exited():
                        raise RuntimeError("Local session unavailable")
                    # The local process can host agent tabs. A paired browser with
                    # the same conversation scopes cannot subscribe on its behalf.
                    frame = {**host, "access": session["token"]}
                    if self.browser:
                        frame["browserProof"] = hmac.new(
                            self.secret.encode(), ("nostreka-browser:" + session["sessionId"]).encode(),
                            "sha256").hexdigest()
                    payload = json.dumps(frame).encode()
                    pipe.write(len(payload).to_bytes(4, sys.byteorder) + payload)
                    pipe.flush()
                    while not stopping and not select.select([sys.stdin, pidfd], [], [], 0.5)[0]:
                        pass
            finally:
                if not exited():
                    self.revoke(path.name)
                    path.unlink(missing_ok=True)


def main():
    headless = sys.argv[1:2] == ["--headless"]
    pairing = sys.argv[1:2] == ["--pairing"]
    if not headless and not all(stat.S_ISFIFO(os.fstat(fd).st_mode) for fd in (0, 1)):
        raise RuntimeError("This helper requires private browser pipes")
    os.umask(0o077)
    args = sys.argv[2:] if headless or pairing else sys.argv[1:]
    home, binary, project = (Path(arg).resolve() for arg in args)
    if not project.is_dir():
        raise RuntimeError("Expected a project directory")
    for key in list(os.environ):
        if key.startswith("T3CODE_") or key == "VITE_DEV_SERVER_URL":
            del os.environ[key]
    # Finder and desktop launchers often omit the Codex installer and Homebrew paths.
    # Keep an explicit PATH first and allow a first-time install while the host is up.
    search = os.environ.get("PATH", os.defpath).split(os.pathsep)
    for path in (str(Path.home() / ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"):
        if path not in search:
            search.append(path)
    os.environ["PATH"] = os.pathsep.join(search)
    os.environ["T3CODE_TELEMETRY_ENABLED"] = "false"
    os.environ["T3CODE_HOME"] = str(home)
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, stop)
    (home / "userdata").mkdir(mode=0o700, parents=True, exist_ok=True)
    service = LocalHost(home, binary, project)
    with (home / "launch.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        settings = home / "userdata/settings.json"
        if not settings.exists():
            settings.write_text(json.dumps({
                "defaultRuntimeMode": "approval-required",
                "sidebarAutoSettleAfterDays": None,
                "sidebarAutoSettleOnMerge": False,
            }))
        host = service.ensure()
        if pairing:
            command = json.loads(sys.stdin.buffer.read(2048))
            json.dump(service.pairing(host, command), sys.stdout)
            return
        service.reap_clients()
        if not headless:
            with process_exit(service.pid) as pidfd:
                return service.attach(host, lock, pidfd)

    if service.process is None:
        print("Nostreka host already running at", host["origin"])
    else:
        print("Nostreka host ready at", host["origin"], flush=True)
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(sig, lambda *_: service.process.terminate())
        if stopping:
            service.process.terminate()
        sys.exit(service.process.wait())


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Nostreka local service unavailable")
