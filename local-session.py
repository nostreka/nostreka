# SPDX-License-Identifier: MPL-2.0
"""Start a personal Seszat host and attach local clients to it and Tet."""

from contextlib import ExitStack, closing, contextmanager
from datetime import datetime
import fcntl
import hashlib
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
import struct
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
    proof, _ = request(connection, "/.well-known/seszat/desktop-readiness?challenge=" + challenge)
    expected = hmac.new(secret.encode(), f"t3-desktop-readiness:{challenge}".encode(), "sha256")
    if not hmac.compare_digest(proof, expected.hexdigest().encode()):
        raise RuntimeError("Port belongs to a different service")


def expires(session):
    return datetime.fromisoformat(session["expiresAt"].replace("Z", "+00:00")).timestamp()


def no_follow(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW, 0o600)


def private(path, kind):
    info = path.lstat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077 or not kind(info.st_mode):
        raise RuntimeError("Unsafe local service path")


def client_pipe(fd, attach_only):
    mode = os.fstat(fd).st_mode
    if stat.S_ISFIFO(mode):
        return True
    # Node's spawn uses unnamed Unix socketpairs for piped stdio.
    if attach_only and stat.S_ISSOCK(mode):
        with socket.socket(fileno=os.dup(fd)) as sock:
            return (sock.family == socket.AF_UNIX and sock.type == socket.SOCK_STREAM and
                    not sock.getsockname() and not sock.getpeername())
    return False


def write_state(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temp:
        json.dump(data, temp)
    os.replace(temp.name, path)


def terminate(process):
    if process is not None and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


class LocalHost:
    def __init__(self, home, binary, project):
        self.home = home
        self.binary = binary
        self.project = project
        self.state = home / "service.json"
        self.runtime = home / "userdata/server-runtime.json"
        self.clients = home / "clients"
        # Seszat excludes its secrets directory from client file reads.
        self.tet_folder = home / "userdata/secrets/tet"
        self.process = None
        self.managed = None

    def connect(self):
        connection = http.client.HTTPConnection(HOST, self.port, timeout=3)
        connection.connect()
        return connection

    def save(self):
        write_state(self.state, {"port": self.port, "pid": self.pid, "secret": self.secret,
                                 "supervisor": os.getpid() if self.managed else None,
                                 "hostOnly": self.host_only, "tetOnly": self.tet_only})

    def shutdown(self):
        terminate(self.process)
        # A later launch may have started a replacement Tet supervisor.
        # Both it and its child hold this lock until they finish shutting down.
        try:
            lock = open(self.tet_folder / "lock", "r", opener=no_follow)
        except FileNotFoundError:
            return
        with lock:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return
                except BlockingIOError:
                    if json.loads(self.state.read_text())["pid"] != self.pid:
                        return
                    time.sleep(0.05)
            raise TimeoutError("Local Tet did not stop")

    def start(self, browser_tabs):
        self.secret = secrets.token_hex(32)
        self.process = subprocess.Popen(
            [self.binary, "serve", "--mode", "web", "--host", HOST, "--port", str(self.port),
             "--base-dir", self.home, "--bootstrap-fd", "0", self.project],
            env={**os.environ, "SESZAT_PERSONAL_THREADS_DB": str(self.tet_folder / "tet.sqlite"),
                 "SESZAT_PRIVATE_CONTEXT_KIND": "tet"},
            cwd=self.project, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, start_new_session=True, text=True,
        )
        self.pid = self.process.pid
        with self.process.stdin as pipe:
            pipe.write(json.dumps({
                "mode": "desktop", "shellEnvironmentPrepared": True, "host": HOST, "port": self.port,
                "desktopBootstrapToken": "", "desktopReadinessSecret": self.secret, "browserTabs": browser_tabs,
                "tailscaleServeEnabled": False, "tailscaleServePort": 443,
            }) + "\n")

        deadline = time.monotonic() + 30
        while not stopping and time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError("Local service failed to start")
            try:
                with closing(self.connect()) as connection:
                    verify(connection, self.secret)
                    if self.runtime.exists() and json.loads(self.runtime.read_text())["pid"] == self.pid:
                        host = self.identify(connection)
                        self.save()
                        return host
            except (OSError, http.client.HTTPException):
                pass
            time.sleep(0.2)
        raise TimeoutError("Local service did not become ready")

    def identify(self, connection):
        runtime = json.loads(self.runtime.read_text())
        origin = f"http://{HOST}:{self.port}"
        if runtime["origin"] != origin or runtime["pid"] != self.pid:
            raise RuntimeError("Unexpected local server process")
        body, _ = request(connection, "/.well-known/seszat/environment")
        environment = json.loads(body)
        identity = (self.home / "userdata/environment-id").read_text().strip()
        if (environment["orchestrationProtocolVersion"] != 2 or not identity or
                environment["environmentId"] != identity):
            raise RuntimeError("Unexpected local environment")
        return {"origin": origin, "environmentId": identity}

    def ensure(self, mode, host_only, tet_only):
        try:
            config = json.loads(self.state.read_text())
        except FileNotFoundError:
            config = {}
        if not isinstance(config, dict):
            raise RuntimeError("Invalid local service state")
        # A previous execution host may already have outstanding grants. Never
        # repurpose it, or attach a browser to a private engine as a worker.
        if not config and (self.home / "userdata/environment-id").exists():
            saved = self.tet_folder / "config.json"
            if saved.exists():
                config["tetOnly"] = json.loads(saved.read_text()).get("tetOnly", False)
            elif not (self.managed and self.managed.get("initializing")):
                config["tetOnly"] = False
        if config and config.get("tetOnly", False) is not tet_only:
            raise RuntimeError("Use the original host role or a separate data directory for --tet-only")
        self.tet_only = tet_only
        self.port = config.get("port")
        if self.managed:
            if self.port is not None and self.port != self.managed["port"]:
                raise RuntimeError("Configured port differs from the original host")
            self.port = self.managed["port"]
        self.host_only = config.get("hostOnly", False)
        valid_port = type(self.port) is int and 0 < self.port <= 65535
        if valid_port:
            try:
                connection = self.connect()
            except ConnectionRefusedError:
                pass
            else:
                with closing(connection):
                    if self.managed:
                        raise RuntimeError("The original endpoint is still in use")
                    self.secret = config["secret"]
                    verify(connection, self.secret)
                    self.pid = config["pid"]
                    return self.identify(connection)
        if mode == "--attach" or (config.get("supervisor") and not self.managed):
            raise RuntimeError("No running local service")
        if not valid_port:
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
        # A browser with a remote Tet skips local Tet for that session only.
        if mode == "--headless" and host_only:
            self.host_only = True
        try:
            return self.start(browser_tabs=mode != "--headless")
        except BaseException:
            terminate(self.process)
            raise

    def issue(self, *args, label="Nostreka"):
        return json.loads(subprocess.check_output(
            [self.binary, "auth", "session", "issue", "--base-dir", self.home, "--json",
             "--label", label, *args],
            stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
        ))

    @contextmanager
    def revoker(self):
        # The Seszat revoke CLI trusts the recorded port. Use the same verified TCP
        # connection for the request instead. The browser never sees this authority.
        with closing(self.connect()) as connection:
            verify(connection, self.secret)
            admin = self.issue("--scope", "access:write", "--ttl", "10s")
            headers = {"Content-Type": "application/json", "Authorization": "Bearer " + admin["token"]}

            def revoke(session_id, *, pairing=False):
                path, field = ("pairing-links", "id") if pairing else ("clients", "sessionId")
                request(connection, f"/api/auth/{path}/revoke",
                        body=json.dumps({field: session_id}), headers=headers)

            yield revoke

    def revoke(self, session_id, *, pairing=False):
        with self.revoker() as revoke:
            revoke(session_id, pairing=pairing)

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

    @contextmanager
    def client_lock(self):
        # A concurrent scan must not see a session file until its monitor has locked it.
        with open(self.home / "clients.lock", "a", opener=no_follow) as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield lock

    def reap_clients(self):
        # A dead monitor (or a dead server during revoke) leaves only a session ID.
        # Live monitors keep their own file locked, including during normal revoke.
        self.clients.mkdir(exist_ok=True)
        with ExitStack() as sweep:
            revoke = None
            for path in self.clients.iterdir():
                try:
                    with path.open() as client:
                        # After a server restart all previous clients are disconnected.
                        if self.process is None:
                            fcntl.flock(client, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        if revoke is None:
                            revoke = sweep.enter_context(self.revoker())
                        revoke(path.name)
                        path.unlink(missing_ok=True)
                except (FileNotFoundError, BlockingIOError):
                    continue

    def check_tet_grant(self, config):
        # Only send a bearer on the connection that answered the readiness challenge.
        with closing(self.connect()) as connection:
            verify(connection, self.secret)
            token = config["hosts"][0]["auth"]["token"]
            body, _ = request(connection, "/api/auth/session",
                              headers={"Authorization": "Bearer " + token})
        grant = json.loads(body)
        if (not grant.get("authenticated") or grant["sessionId"] != config["sessionId"] or
                set(grant["scopes"]) != set(SCOPES) or expires(grant) != expires(config)):
            raise RuntimeError("Invalid local Tet authorization")

    def attach(self, host, lock, pidfd, tet, tet_fd, *, native):
        watched = [pidfd] if tet_fd is None else [pidfd, tet_fd]

        subject = ("--subject", "local-home-owner") if native and tet is not None else ()
        session = self.issue("--scope", SCOPES[0], "--scope", SCOPES[1], *subject)
        path = self.clients / session["sessionId"]
        with self.client_lock() as registry, path.open("x") as client:
            fcntl.flock(client, fcntl.LOCK_EX)
            registry.close()
            lock.close()
            try:
                # EOF tells the browser to drop the grant before waiting for cleanup.
                with os.fdopen(1, "wb") as pipe:
                    if (set(session["scopes"]) != set(SCOPES) or stopping or
                            select.select(watched, [], [], 0)[0]):
                        raise RuntimeError("Local session unavailable")
                    # Only the native browser can host agent tabs.
                    frame = {**host, "access": session["token"], "expiresAt": session["expiresAt"], "tet": tet}
                    if native:
                        frame["browserProof"] = hmac.new(
                            self.secret.encode(), ("browser:" + session["sessionId"]).encode(),
                            "sha256").hexdigest()
                    payload = json.dumps(frame).encode()
                    pipe.write(len(payload).to_bytes(4, sys.byteorder) + payload)
                    pipe.flush()
                    # EOF makes the browser request a fresh frame after either service
                    # exits or before its own bearer expires.
                    watched.extend([sys.stdin, self.wakeup])
                    renew_at = expires(session) - 30
                    while not stopping and time.time() < renew_at:
                        timeout = max(0, min(renew_at - time.time(), 3600))
                        if select.select(watched, [], [], timeout)[0]:
                            break
            finally:
                if not select.select([pidfd], [], [], 0)[0]:
                    self.revoke(path.name)
                    path.unlink(missing_ok=True)


class LocalTet:
    def __init__(self, service, host, *, attach_only=False):
        self.service = service
        self.host = host
        self.attach_only = attach_only
        self.folder = service.tet_folder
        private(self.folder.parent, stat.S_ISDIR)
        if not attach_only:
            self.folder.mkdir(mode=0o700, exist_ok=True)
        private(self.folder, stat.S_ISDIR)
        self.config = self.folder / "config.json"
        self.owner = "local:" + host["environmentId"]

    def read(self):
        private(self.config, stat.S_ISREG)
        config = json.loads(self.config.read_text())
        environment = self.host["environmentId"]
        if (config["owner"] != self.owner or config["homeEnvironmentId"] != environment or
                len(config["hosts"]) != 1 or config["hosts"][0]["environmentId"] != environment or
                len(config["devices"]) != 1):
            raise RuntimeError("Unexpected local Tet home")
        return config

    def start_if_idle(self):
        # The launch lock serializes browsers. This second lock outlives every
        # browser and is inherited by the independent home and its supervisor.
        with open(self.folder / "lock", "a", opener=no_follow) as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return None
            return subprocess.Popen(
                [sys.executable, "-I", __file__, "--tet", str(lock.fileno()),
                 self.service.home, self.service.binary, self.service.project],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                pass_fds=(lock.fileno(),), start_new_session=True,
            )

    def connect(self):
        supervisor = None
        deadline = time.monotonic() + 20
        while not stopping and time.monotonic() < deadline:
            if not self.attach_only:
                supervisor = supervisor or self.start_if_idle()
                if supervisor and supervisor.poll() is not None:
                    break
            try:
                config = self.read()
                if (config["pid"] and config["hostPid"] == self.service.pid and
                        config["hosts"][0]["url"] == self.host["origin"] and time.time() < expires(config)):
                    self.probe(config)
                    self.service.check_tet_grant(config)
                    return ({"socket": config["socket"], "token": config["devices"][0],
                             "owner": self.owner, "homeEnvironmentId": self.host["environmentId"]},
                            config["pid"])
            except (FileNotFoundError, ConnectionError, http.client.HTTPException):
                pass
            if self.attach_only:
                break
            time.sleep(0.15)
        raise RuntimeError("Local Tet unavailable")

    def probe(self, config):
        path = Path(config["socket"])
        private(path.parent, stat.S_ISDIR)
        private(path, stat.S_ISSOCK)
        with closing(http.client.HTTPConnection("localhost")) as conn:
            conn.auto_open = False
            conn.sock = socket.socket(socket.AF_UNIX)
            conn.sock.settimeout(3)
            conn.sock.connect(str(path))
            if sys.platform == "darwin":
                pid = conn.sock.getsockopt(0, 2)  # SOL_LOCAL, LOCAL_PEERPID
            else:
                peer = conn.sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
                pid, _, _ = struct.unpack("3i", peer)
            if pid != config["pid"]:
                raise RuntimeError("Unexpected local Tet process")
            request(conn, "/call", body=json.dumps({"method": "changes"}),
                    headers={"Content-Type": "application/json",
                             "Authorization": "Bearer " + config["devices"][0]})

    def socket_path(self):
        # Never remove an existing socket. A fresh name also handles SIGKILL.
        name = secrets.token_hex(8) + ".sock"
        folder = self.folder
        if len(os.fsencode(folder / name)) >= 104:
            # Keep the short private parent after shutdown. Browsers briefly
            # retry the old socket while switching to the new monitor frame.
            tag = "tet-" + hashlib.sha256(os.fsencode(folder)).hexdigest()[:16]
            folder = Path(tempfile.gettempdir()) / tag
            if len(os.fsencode(folder / name)) >= 104:
                folder = Path("/tmp") / tag
            folder.mkdir(mode=0o700, exist_ok=True)
            private(folder, stat.S_ISDIR)
        path = folder / name
        if os.path.lexists(path):
            raise RuntimeError("Local Tet socket already exists")
        return str(path)

    def serve(self, lock, host_fd):
        if not os.path.samestat(os.fstat(lock), (self.folder / "lock").lstat()):
            raise RuntimeError("Invalid local Tet lock")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            config = self.read()
        except FileNotFoundError:
            config = {"owner": self.owner, "homeEnvironmentId": self.host["environmentId"],
                      "devices": [secrets.token_urlsafe(32)]}
        root = self.service.binary.parent
        while not stopping and not select.select([host_fd], [], [], 0)[0]:
            # Reuse an unexpired grant across host restarts. A revoked grant is
            # not an expired grant and must not silently authorize a replacement.
            if "hosts" not in config or time.time() >= expires(config):
                session = self.service.issue("--scope", SCOPES[0], "--scope", SCOPES[1], label="Local Tet")
                config.update(sessionId=session["sessionId"], expiresAt=session["expiresAt"], hosts=[{
                    "environmentId": self.host["environmentId"], "name": "This computer",
                    "auth": {"type": "bearer", "token": session["token"]},
                }])
            config["hosts"][0].update(url=self.host["origin"], personal=True)
            self.service.check_tet_grant(config)
            # A private engine pairs only the contact, like a standalone home.
            if not self.service.tet_only:
                config["connectFile"] = str(self.folder.parent / "connect.json")
            config.update(connect=True, tetOnly=self.service.tet_only,
                          socket=self.socket_path(), hostPid=self.service.pid, pid=None)
            write_state(self.config, config)
            child = subprocess.Popen([root / "node", root / "tet/main.mjs", self.config],
                                     cwd=self.folder, pass_fds=(lock,))
            try:
                config["pid"] = child.pid
                write_state(self.config, config)
                deadline = expires(config)
                with process_exit(child.pid) as child_fd:
                    while not stopping and time.time() < deadline:
                        timeout = max(0, min(deadline - time.time(), 3600))
                        if select.select([host_fd, child_fd, self.service.wakeup], [], [], timeout)[0]:
                            return
            finally:
                terminate(child)


def serve(service, host, lock, pidfd, host_only):
    listener = None
    tet = None
    try:
        service.reap_clients()
        if host_only:
            if not service.host_only:
                raise RuntimeError("A personal host is already running")
        else:
            tet = LocalTet(service, host)
            tet.connect()
            if service.host_only:
                # Only an explicit personal launch can promote an execution host.
                service.host_only = False
                service.save()
        if stopping or select.select([pidfd], [], [], 0)[0]:
            raise RuntimeError("Local service unavailable")
        lock.close()
        if service.process is None:
            print("Nostreka host already running at", host["origin"], flush=True)
            return
        print("Nostreka host ready at", host["origin"], flush=True)
        if service.managed:
            config = service.managed
            operator = Path(config["operator"])
            external = config["external"]
            binding = operator / "userdata/secrets" / ("seszat.json" if external else "connect.json")
            root = service.binary.parent
            retry = 0
        while not stopping:
            if service.managed and time.monotonic() >= retry:
                started = tet and tet.start_if_idle()
                # Pairing can finish after startup. The listener also takes its
                # own lock so a pre-existing operator cannot be duplicated.
                if (external or service.host_only) and (listener is None or listener.poll() is not None) and binding.is_file():
                    listener = subprocess.Popen(
                        [root / "node", root / "connect/listener.mjs", operator,
                         *(["--seszat"] if external else [])], stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    started = True
                retry = time.monotonic() + (5 if started else 15)
            timeout = max(0, retry - time.monotonic()) if service.managed else None
            if pidfd in select.select([pidfd, service.wakeup], [], [], timeout)[0]:
                sys.exit(service.process.wait())
    finally:
        terminate(listener)
        if service.process is not None:
            service.shutdown()


def main(managed=None, config_path=None):
    reader, writer = os.pipe()
    with os.fdopen(reader, "rb") as wakeup, os.fdopen(writer, "wb") as notify:
        os.set_blocking(reader, False)
        os.set_blocking(writer, False)
        previous = signal.set_wakeup_fd(notify.fileno())
        try:
            for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                signal.signal(sig, stop)
            return run(wakeup, managed, config_path)
        finally:
            signal.set_wakeup_fd(previous)


def run(wakeup, managed, config_path):
    args = sys.argv[1:]
    mode = args.pop(0) if args and args[0] in ("--headless", "--attach", "--pairing", "--tet") else None
    headless = mode == "--headless"
    attach_only = mode == "--attach"
    host_only = mode in (None, "--headless", "--attach") and args[:1] == ["--host-only"]
    if host_only:
        args.pop(0)
    tet_only = headless and not host_only and args[:1] == ["--tet-only"]
    if tet_only:
        args.pop(0)
    if mode == "--tet":
        tet_lock = int(args.pop(0))
    elif not headless and not all(client_pipe(fd, attach_only) for fd in (0, 1)):
        raise RuntimeError("This helper requires private client pipes")
    os.umask(0o077)
    home, binary, project = (Path(arg).resolve() for arg in args)
    # Clients of a managed installation may attach, never bootstrap another
    # engine or mint a local owner session for a shared Desktop installation.
    hosting = binary.parent.parent / "hosting.json"
    if managed is None and mode != "--tet" and hosting.exists():
        assigned = json.loads(hosting.read_text())
        if home != Path(assigned["home"]) or assigned["external"] or headless:
            raise RuntimeError("Use the configured service and its authorized client connection")
        attach_only = True
    if not project.is_dir():
        raise RuntimeError("Expected a project directory")
    for key in list(os.environ):
        if key.startswith(("T3CODE_", "SESZAT_")) or key == "VITE_DEV_SERVER_URL":
            del os.environ[key]
    # Finder and desktop launchers often omit the Codex installer and Homebrew paths.
    # Keep an explicit PATH first and allow a first-time install while the host is up.
    search = os.environ.get("PATH", os.defpath).split(os.pathsep)
    for path in (str(Path.home() / ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"):
        if path not in search:
            search.append(path)
    os.environ["PATH"] = os.pathsep.join(search)
    os.environ["SESZAT_HOME"] = str(home)
    if managed and "SESZAT_PUBLIC_ORIGIN" in managed["env"]:
        os.environ["SESZAT_PUBLIC_ORIGIN"] = managed["env"]["SESZAT_PUBLIC_ORIGIN"]
    if not attach_only:
        home.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = home.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise RuntimeError("Unsafe local service directory")
    if not attach_only:
        (home / "userdata").mkdir(mode=0o700, exist_ok=True)
    private(home / "userdata", stat.S_ISDIR)
    service = LocalHost(home, binary, project)
    service.managed = managed
    service.wakeup = wakeup
    if mode == "--tet":
        state = json.loads(service.state.read_text())
        service.pid, service.port, service.secret = state["pid"], state["port"], state["secret"]
        service.tet_only = state.get("tetOnly", False)
        with process_exit(service.pid) as pidfd:
            with closing(service.connect()) as connection:
                verify(connection, service.secret)
                host = service.identify(connection)
            return LocalTet(service, host).serve(tet_lock, pidfd)
    with open(home / "launch.lock", "r+" if attach_only else "a", opener=no_follow) as lock:
        # Connect can attach the host and Tet in parallel while startup stays exclusive.
        fcntl.flock(lock, fcntl.LOCK_SH if mode == "--attach" else fcntl.LOCK_EX)
        if managed:
            # Setup reserves a UUID in hosting.json before the first engine
            # launch. Publish it exclusively, using the engine's on-disk format.
            marker = home / "userdata/environment-id"
            if managed.get("initializing") and not marker.exists() and not any(marker.parent.iterdir()):
                with tempfile.NamedTemporaryFile(mode="w", dir=home) as temp:
                    temp.write(managed["environmentId"] + "\n")
                    temp.flush()
                    os.link(temp.name, marker)
            if marker.read_text().strip() != managed["environmentId"]:
                raise RuntimeError("Unexpected host identity")
        settings = home / "userdata/settings.json"
        if not attach_only and not settings.exists() and not (managed and managed["external"]):
            settings.write_text(json.dumps({
                "defaultRuntimeMode": "approval-required",
                "sidebarAutoSettleAfterDays": None,
                "sidebarAutoSettleOnMerge": False,
            }))
        host = service.ensure("--attach" if attach_only else mode, host_only, tet_only)
        if managed:
            try:
                if host["environmentId"] != managed["environmentId"]:
                    raise RuntimeError("Unexpected host identity")
                if managed.pop("initializing", False):
                    write_state(config_path, managed)
            except BaseException:
                service.shutdown()
                raise
        if (not managed and not attach_only and not tet_only and mode in (None, "--headless")
                and (home / "userdata/secrets/connect.json").is_file()):
            root = binary.parent
            subprocess.Popen([root / "node", root / "connect/listener.mjs", home],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True)
        if mode == "--pairing":
            command = json.loads(sys.stdin.buffer.read(2048))
            json.dump(service.pairing(host, command), sys.stdout)
            return
        with process_exit(service.pid) as pidfd:
            if headless:
                return serve(service, host, lock, pidfd, host_only)
            with service.client_lock():
                service.reap_clients()
            if service.host_only and mode == "--attach" and not host_only:
                raise RuntimeError("The running host has no Tet home")
            if host_only or service.host_only:
                return service.attach(host, lock, pidfd, None, None, native=mode != "--attach")
            device, pid = LocalTet(service, host, attach_only=attach_only).connect()
            with process_exit(pid) as tet_fd:
                return service.attach(host, lock, pidfd, device, tet_fd, native=mode != "--attach")


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Nostreka local service unavailable")
