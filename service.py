# SPDX-License-Identifier: MPL-2.0
"""Set up a single user service. Never stop or replace a running owner."""

import argparse
from contextlib import closing
import fcntl
import http.client
import json
import os
from pathlib import Path
import plistlib
import runpy
import socket
import sqlite3
import stat
import subprocess
import sys
import time
from urllib.parse import urlsplit
from uuid import uuid4

ROOT = Path(__file__).resolve().parent
installer = runpy.run_path(str(ROOT / "install.py"))
session = runpy.run_path(str(ROOT / "local-session.py"))
MAC = sys.platform == "darwin"
LABEL = "org.nostreka.ai"
UNIT = "nostreka-ai.service"
ROLES = {"agent": ["--host-only"], "tet": ["--tet-only"], "both": []}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def read(path):
    return json.loads(path.read_text()) if path.exists() else {}


def choose(options, prompt):
    for index, value in enumerate(options, 1):
        print(f"{index}. {value}")
    answer = input(prompt + ": ").strip() if sys.stdin.isatty() else ""
    if answer.isdecimal() and 1 <= int(answer) <= len(options):
        return options[int(answer) - 1]
    require(answer in options, prompt)
    return answer


def identity(home, initializing=None):
    data = home / "userdata"
    if home.exists():
        info = home.stat()
        require(info.st_uid == os.getuid() and not info.st_mode & 0o022, "Unsafe host directory.")
    if data.exists():
        session["private"](data, stat.S_ISDIR)
    if not data.exists() or not any(data.iterdir()):
        require(not (home / "service.json").exists(), "Missing host data.")
        return None
    check_lock(home / "userdata/server-owner.sqlite",
               "Another server owns this installation or its lock is unavailable. "
               "Let work finish and close the previous host before setup.")
    marker = data / "environment-id"
    state = data / "state.sqlite"
    value = marker.read_text().strip() if marker.is_file() else None
    require(value and (state.is_file() or value == initializing),
            "Incomplete installation. Check the original data directory.")
    if not state.exists():
        return value
    # Apple SQLite cannot open a checkpointed WAL database read-only when
    # its sidecars are gone. Immutable readers ignore pending transactions,
    # so only use one for an idle database without a journal.
    def journaled():
        return any(p.name in ("state.sqlite-wal", "state.sqlite-journal") for p in data.iterdir())

    cold = not journaled()
    with closing(database(state, immutable=cold)) as db:
        format_id = db.execute("PRAGMA application_id").fetchone()[0]
        require(not cold or not journaled(), "Host data changed during setup. Retry when idle.")
        if value == initializing and format_id == 0 and not db.execute("SELECT 1 FROM sqlite_schema").fetchone():
            return value
        require(format_id == 0x535A5431,
                "This installation requires a separate data conversion.")
    return value


def database(path, *, immutable=False):
    uri = path.as_uri() + "?mode=ro" + ("&immutable=1" if immutable else "")
    return sqlite3.connect(uri, uri=True, timeout=0)


def check_lock(lock, message):
    if lock.exists():
        try:
            with closing(database(lock)) as db:
                db.execute("SELECT 1 FROM sqlite_schema LIMIT 1")
        except sqlite3.Error:
            raise SystemExit(message)


def available_port(home, port, *, fresh=False):
    runtime = read(home / "userdata/server-runtime.json")
    # A recorded PID may belong to another process after a crash. Check the
    # engine's ownership lock and actual endpoint, never signal that PID.
    if runtime:
        port = runtime["port"] if port is None else port
        # A wildcard bind also advertises a loopback origin. Only an omitted
        # host defaults to loopback in the engine.
        require(runtime.get("host", "127.0.0.1") == "127.0.0.1" and runtime["port"] == port and
                runtime.get("origin") == f"http://127.0.0.1:{port}", "Preserve the original loopback endpoint.")
    if port is None and not fresh and sys.stdin.isatty():
        port = int(input("Original loopback port: "))
    require((fresh and port is None) or (type(port) is int and 0 < port <= 65535),
            "Supply the original loopback port with --port.")
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", port or 0))
        except OSError:
            raise SystemExit("The original endpoint is unavailable. No service was changed.")
        return sock.getsockname()[1]


def check_home(config):
    home = Path(config["home"])
    available_port(home, config["port"])
    expected = config["environmentId"]
    initial = expected if config.get("initializing") else None
    actual = identity(home, initial)
    require(expected and (actual == expected or (initial and actual is None)),
            "Original host identity unavailable.")


def unit_folder():
    if MAC:
        return Path.home() / "Library/LaunchAgents"
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "systemd/user"


def check_previous():
    if MAC:
        names = ["dev.seszat.service.plist", "org.nostreka.connect.plist"]
    else:
        autostart = unit_folder().parent.parent / "autostart"
        require(not any(p.stem.lower() == "seszat" for p in autostart.glob("*.desktop")),
                "Check the existing Desktop login entry before switching.")
        names = ["seszat.service", "nostreka-connect.service"]
    for name in names:
        if MAC:
            agent = f"gui/{os.getuid()}/{Path(name).stem}"
            if not (unit_folder() / name).exists() and subprocess.call(
                    ["launchctl", "print", agent], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL):
                continue
        else:
            result = subprocess.run(["systemctl", "--user", "show", name,
                                     "--property=LoadState,UnitFileState,ActiveState"],
                                    stdout=subprocess.PIPE, text=True)
            state = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
            require(state, "A running systemd user manager is required.")
            if state.get("ActiveState") == "inactive" and (
                    state.get("LoadState") == "not-found" or state.get("UnitFileState") == "disabled"):
                continue
        raise SystemExit(f"Previous startup entry {name} exists. Retire its autostart before setup. "
                         "No service was changed.")


def select_home(args, base):
    operator = Path(os.environ.get("NOSTREKA_HOME") or base / "host").resolve()
    saved = read(operator / "userdata/secrets/seszat.json")
    choices = [operator, base.parent / "seszat", Path.home() / ".local/share/seszat", Path.home() / ".t3"]
    if os.environ.get("SESZAT_HOME"):
        choices.append(Path(os.environ["SESZAT_HOME"]))
    if saved:
        choices.append(Path(saved["home"]))
    homes = list(dict.fromkeys(p.resolve() for p in choices if
                               any((p / "userdata" / name).exists() for name in ("state.sqlite", "environment-id"))))
    if args.home:
        home = args.home.resolve()
        require(not homes or home in homes or identity(home), "Select an existing installation with --home.")
    elif len(homes) > 1:
        home = Path(choose([str(p) for p in homes], "Choose the original installation (--home DIR)"))
    else:
        home = homes[0] if homes else operator
    environment = identity(home)
    if saved:
        require(environment and saved["environmentId"] == environment and Path(saved["home"]).resolve() == home,
                "Existing Connect access belongs to another installation.")
    previous = read(home / "service.json")
    data = home / "userdata"
    external = bool(saved or (environment and not previous))
    binding = operator / "userdata/secrets/seszat.json.lock" if external else data / "secrets/connect.json.lock"
    check_lock(binding, "The previous Connect listener is still running. No service was changed.")
    check_lock(data / "secrets/tet/tet.sqlite.lock", "The previous Tet home is still running.")
    prior = "agent" if external else None
    if previous:
        prior = "tet" if previous.get("tetOnly") else "agent" if previous.get("hostOnly") else "both"
    role = args.role or prior or choose(list(ROLES), "Run agents, Tet or both (--role agent|tet|both)")
    require(not prior or role == prior, f"Keep the existing {prior} role to preserve access.")
    require(not external or role == "agent", "Keep the original agent role for an existing operator.")
    pairing = read(data / "secrets/connect.json")
    if pairing:
        require(not external and pairing["environmentId"] == environment and
                role == ("agent" if pairing["hostOnly"] else "both"), "Existing Connect roles differ.")
    if (data / "oidc.json").exists():
        require(role == "agent" and external, "A shared installation requires individual grants.")
    expected = int(os.environ["SESZAT_PORT"]) if external and os.environ.get("SESZAT_PORT") else None
    port = available_port(home, previous.get("port") or args.port or expected, fresh=environment is None)
    require((not external or os.environ.get("SESZAT_HOST", "127.0.0.1") == "127.0.0.1") and
            args.port in (None, port) and expected in (None, port),
            "Preserve the original loopback endpoint.")
    project = Path(os.environ.get("NOSTREKA_PROJECT") or base / "Conversations").resolve()
    if not os.environ.get("NOSTREKA_PROJECT"):
        project.mkdir(exist_ok=True)
    require(project.is_dir(), "Choose an existing startup directory.")
    env = {k: os.environ[k] for k in ("PATH", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_DATA_HOME",
                                     "XDG_CONFIG_HOME", "XDG_STATE_HOME") if os.environ.get(k)}
    require(all(Path(p).is_absolute() for k, p in env.items() if k != "PATH"),
            "Use absolute provider and data paths.")
    if external and os.environ.get("SESZAT_PUBLIC_ORIGIN"):
        env["SESZAT_PUBLIC_ORIGIN"] = https_origin(os.environ["SESZAT_PUBLIC_ORIGIN"])
    return dict(home=str(home), project=str(project), role=role, port=port,
                environmentId=environment or str(uuid4()), initializing=environment is None,
                operator=str(operator if external else home), external=external, env=env)


def https_origin(value):
    url = urlsplit(value)
    require(url.scheme == "https" and url.hostname and "@" not in url.netloc and
            url.path in ("", "/") and not url.query and not url.fragment, "Use a trusted HTTPS origin.")
    return value.rstrip("/")


def unit(base):
    # Use the stable symlink only at startup. The supervisor resolves one release
    # for the entire lifetime of its engine, assistant and listener.
    program = ["/usr/bin/python3", "-I", str(base / "ai/service.py"), "run"]
    if MAC:
        return unit_folder() / (LABEL + ".plist"), plistlib.dumps(dict(
            Label=LABEL, ProgramArguments=program, RunAtLoad=True, KeepAlive=True,
            WorkingDirectory=str(Path.home()), ExitTimeOut=90, ThrottleInterval=10))
    require(not any(c in str(base) for c in "\n\r\0"), "Invalid installation path")
    command = " ".join(json.dumps(arg, ensure_ascii=False).replace("%", "%%").replace("$", "$$")
                       for arg in program)
    return unit_folder() / UNIT, f"""[Unit]
Description=Nostreka AI
[Service]
WorkingDirectory=%h
ExecStart={command}
KillMode=mixed
Restart=always
RestartSec=10
[Install]
WantedBy=default.target
""".encode()


def enable(base):
    path, content = unit(base)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        require(path.read_bytes() == content, "Existing startup entry differs. No service was changed.")
    else:
        with path.open("xb") as file:
            file.write(content)
    if MAC:
        domain = f"gui/{os.getuid()}"
        if subprocess.call(["launchctl", "print", domain + "/" + LABEL],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL):
            subprocess.run(["launchctl", "bootstrap", domain, path], check=True)
    else:
        subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
        subprocess.run(["systemctl", "--user", "enable", "--now", UNIT], check=True)


def ready(base, config):
    home = Path(config["home"])
    try:
        state = read(home / "service.json")
        if not state.get("supervisor") or state["port"] != config["port"]:
            return False
        os.kill(state["supervisor"], 0)
        host = session["LocalHost"](home, base / "ai/seszat", Path(config["project"]))
        host.pid, host.port = state["pid"], state["port"]
        with closing(host.connect()) as conn:
            session["verify"](conn, state["secret"])
            descriptor = host.identify(conn)
        if descriptor["environmentId"] != config["environmentId"]:
            return False
        if config["role"] != "agent":
            tet = session["LocalTet"](host, descriptor, attach_only=True)
            current = tet.read()
            if current.get("hostPid") != state["pid"] or not current.get("pid"):
                return False
            tet.probe(current)
        return True
    except (OSError, RuntimeError, http.client.HTTPException):
        return False


def run(base, path):
    with (base / "supervisor.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        config = read(path)
        home = Path(config["home"])
        check_home(config)
        installer["activate"](base)
        os.environ.update(config["env"], NOSTREKA_HOME=str(home))
        sys.argv = [__file__, "--headless", *ROLES[config["role"]], str(home), str(ROOT / "seszat"),
                    config["project"]]
        session["main"](config, path)


def main():
    os.umask(0o077)
    if sys.argv[1:] == ["run"]:
        base = ROOT.parent
        return run(base, base / "hosting.json")
    parser = argparse.ArgumentParser(prog="nostreka-ai")
    parser.add_argument("command", choices=["setup", "pair"])
    parser.add_argument("--role", choices=ROLES)
    parser.add_argument("--home", type=Path)
    parser.add_argument("--port", type=int)
    parser.add_argument("--origin")
    args = parser.parse_args()
    base = installer["installation"]()
    path = base / "hosting.json"
    with (base / "setup.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        config = read(path)
        if args.command == "pair":
            require(config and args.origin, "Run setup first, then pair --origin HTTPS_URL.")
        if config:
            require(args.role in (None, config["role"]) and args.port in (None, config["port"]) and
                    (not args.home or str(args.home.resolve()) == config["home"]),
                    "Keep the original data directory, roles and port.")
        if args.command == "setup":
            if not config or not ready(base, config):
                check_previous()
                if config:
                    check_home(config)
                else:
                    config = select_home(args, base)
                installer["install"](base)
                if not path.exists():
                    session["write_state"](path, config)
                enable(base)
                deadline = time.monotonic() + 60
                while time.monotonic() < deadline:
                    config = read(path)
                    if ready(base, config):
                        break
                    time.sleep(0.5)
            require(ready(base, config), "Service unavailable. Check the user service and retry setup.")
            print(f"Nostreka AI ready ({config['role']}) at http://127.0.0.1:{config['port']}", flush=True)
            print(base / "ai/nostreka-ai")
            if args.origin is None and sys.stdin.isatty():
                args.origin = input("Connect HTTPS address (Enter for local use only): ").strip()
        if args.origin:
            require(ready(base, config), "Start the configured installation before pairing.")
            flags = (["--seszat"] if config["external"] else
                     ["--tet", str(Path(config["home"]) / "userdata/secrets/tet/config.json")]
                     if config["role"] == "tet" else ROLES[config["role"]])
            env = dict(os.environ, NOSTREKA_HOME=config["operator"], SESZAT_HOME=config["home"])
            subprocess.run([base / "ai/nostreka-ai", "connect", "pair", "--origin", https_origin(args.origin),
                            "--no-listen", *flags], env=env, check=True)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Could not start or pair Nostreka AI. Check the installation and user service, then retry.")
