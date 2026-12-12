# Local conversations

The [combined package](BUILDING.md#combined-package) starts a separate Seszat process when the browser opens. Closing the browser disconnects that client. The host can keep working with no windows open. The next launch reconnects to the same host. Normal browsing works without a host or an AI account.

## Start a conversation

Press Ctrl+T or ⌘T and then Enter to review an empty draft. A new draft shows the project, Codex and Supervised mode. For an excerpt, select text on a web page and choose **Ask about selection**. Edit the quote before sending. The optional source link excludes credentials, query strings and fragments and starts unchecked.

Install the [Codex CLI](https://developers.openai.com/codex/cli/) on the host. Run `codex login` there if needed, then select **Check again** in the draft. Seszat uses the existing CLI sign-in. The host checks the launcher's PATH, `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. No message is sent until you choose Send.

While a job is working or waiting for you, its tab stays visible. Close an idle conversation to settle it. Use **Threads** in the new tab field to open it again. A result opens in a separate sandboxed page. Search by title for the latest saved version. The message that created a version always links to that version.

## Storage and updates

The default data directory is `$XDG_DATA_HOME/nostreka`, or `~/.local/share/nostreka` when unset. The packaged app creates a `Conversations` project there. Set `NOSTREKA_PROJECT` to an existing absolute directory to use another project. Check the directory in the composer before granting access.

Host state, conversation history and saved HTML files live in the private `seszat` directory under the data directory. Set `NOSTREKA_HOME` to use a separate host directory. Keep it out of version control. Browser profiles attached to the same host can see its projects and threads.

The running host serves a private snapshot of its conversation UI so an application update cannot replace modules it still needs. The host releases that snapshot on normal shutdown. The next host start loads the new version. Let active jobs finish before restarting a host to apply a host update.

## Run from source

Run `./build-seszat.sh` to prepare `build/seszat/t3`. Use `NOSTREKA_T3` for another trusted T3 executable or `NOSTREKA_BROWSER` for a custom browser build. A wrapper must `exec` the server so its PID matches the runtime record.

```sh
./run.sh                        # Standalone browser build
./run.sh --headless /path/to/project
./run.sh /path/to/project       # Browser and conversation host
```

Starting headless first keeps the host in the foreground until Ctrl+C. A second launcher attaches to that host. A fresh host listens on `127.0.0.1` with Supervised mode (`approval-required`) and automatic settlement after inactivity or a merge disabled. Existing host settings stay unchanged. If another service occupies the saved port, the launcher refuses the connection and leaves that service alone.

## Session boundary

The helper uses `/usr/bin/python3` with `pidfd_open` on Linux or `kqueue` on macOS. It checks the readiness proof, process, origin and environment before issuing a session with `orchestration:read` and `orchestration:operate`. The browser reads one JSON frame (`origin`, `environmentId`, `access`) preceded by its four-byte native-endian length. It keeps the grant in memory and attaches it only to authorized requests. A pasted address, private window or embedded frame cannot acquire that grant. Loss of the host closes the pipe. Closing the browser closes the other end.

Revocation uses a separate ten-second `access:write` credential on the verified connection. If the monitor is killed or the host exits before revocation, the launcher revokes the abandoned session on the next verified start or attachment. Without another connection it can remain valid until T3’s default expiry of 30 days.
