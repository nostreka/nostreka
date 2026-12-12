# Local conversations

Run `./build-seszat.sh` to prepare `build/seszat/t3`. For development, `NOSTREKA_T3` can point to another trusted T3 executable. A wrapper must `exec` the server so its PID matches the runtime record. Use `NOSTREKA_BROWSER` to select a browser executable outside the standard build directory.

```sh
./run.sh                       # Browser only
./run.sh --headless /path/to/project
./run.sh /path/to/project      # Browser with local conversations
```

Choose an existing project directory. A new host starts on `127.0.0.1` with Supervised mode (`approval-required`). Automatic settlement after inactivity or a merge is off by default. Existing settings stay unchanged. No account or Connect service is required. The launcher uses `/usr/bin/python3` with `pidfd_open` on Linux or `kqueue` on macOS.

The host keeps its history and private state under `$XDG_DATA_HOME/nostreka/seszat` (default `~/.local/share/nostreka/seszat`). Set `NOSTREKA_HOME` to a separate private directory for an independent host. Keep this directory out of version control. Browser profiles sharing it can see the same host's projects and threads.

Starting headless first keeps the host in the foreground until Ctrl+C. A second launcher attaches to that host. Closing the browser drops its own session and leaves the server running. When the saved port belongs to another service, the launcher refuses the connection and leaves the listener alone.

## Browser integration

The helper checks T3’s readiness proof, process, origin and environment before issuing a session with `orchestration:read` and `orchestration:operate`. The browser reads one JSON frame (`origin`, `environmentId`, `access`) preceded by its four-byte native-endian length. Keep `access` in memory. Close stdin to disconnect and discard the session immediately on stdout EOF.

Revocation uses a separate ten-second `access:write` credential on the verified connection. If the monitor is killed or the server exits before revocation, the launcher uses the saved session ID to revoke the abandoned grant on the next verified start or attachment. Without another connection the grant can remain valid until T3’s default expiry of 30 days.
