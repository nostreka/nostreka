# Conversation hosts

The [combined package](BUILDING.md#combined-package) starts a separate Seszat process when the browser opens. Closing the browser disconnects that client. The host can keep working with no windows open. The next launch reconnects to the same host. Normal browsing works without a host or an AI account.

## Start a conversation

On macOS, the local host needs Python from the Command Line Tools or Xcode. If those tools are missing, you can still browse and use a connected host. To start local conversations, run `xcode-select --install` in Terminal or select an existing Xcode installation, then choose **Check again** in the draft.

Press Ctrl+T or ⌘T and then Enter to review an empty draft. A new draft shows the project, Codex and Supervised mode. For an excerpt, select text on a web page and choose **Ask about selection**. Edit the quote before sending. The optional source link excludes credentials, query strings and fragments and starts unchecked.

Pasting multiple lines into the new tab field opens a draft, even while the local host is starting. If the host is unavailable, the browser keeps the draft encrypted in this profile. Leave the tab open to recover it after a browser restart. When the host connects, the composer opens in the original Space’s project. If the project is gone or the local data directory changed during startup, you can copy the text from the offline tab.

Install the [Codex CLI](https://developers.openai.com/codex/cli/) on the host. Run `codex login` there if needed, then select **Check again** in the draft. Seszat uses the existing CLI sign-in. The host checks the launcher's PATH, `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. No message is sent until you choose Send.

## Return to a conversation

While a job is working or waiting for you, its tab stays visible. Closing an idle conversation moves it to **Settled** on the host. Press Ctrl+Shift+T or ⌘⇧T to undo the close. Your unsent reply stays on this computer.

Choose **Threads** in the new tab field to browse conversations or type part of a title. Active conversations come first, followed by Settled and Archived. After 30 days without changes, a settled conversation appears under **Archived**. The browser groups these results locally and leaves the host’s retention and sharing settings alone. Reopening a result resumes the same conversation.

## Choose a project

Select the folder name above the message field. Choose an existing project on the conversation host or use **Choose folder…** on the local computer. Check the full path and select **Use project**. You can do this in a draft or an idle conversation. The next message uses that folder. The thread, its history and the text you were typing stay together.

Each Space remembers your last choice for that host in the current browser profile. Pick **Conversations** to go back to the packaged browser’s default folder. A paired computer sees a thread’s current project through its host. The sidebar carries no project paths or folder permissions.

## Find a saved result

An interactive HTML result opens in a sandboxed page. Choose **Files** in the new tab field or in the browser library. **This Space** shows results from conversations here and files you opened here. **All files** searches across Spaces and connected hosts. You can search by file name, host or conversation title.

Select a file to open the latest revision. Use **…** to open a specific version or the original conversation. Each message keeps its own link to the version shown at the time. Opening the file in another Space adds a reference to the same document there. You can pin the tab in either Space.

To ask about an earlier version, right-click the open result and choose **Discuss version**. If you select text first, **Discuss selection** also adds an editable quote. The original conversation opens with a removable reference to that exact version. Review your draft before sending.

The agent can use `html_read` to read a version from this conversation. Saving a revision requires the latest version ID. If someone has already saved a newer revision, the host refuses the stale update.

## React to a message

Choose the smile icon below an agent reply. Pick an emoji to see it under that message, choose another to change it or select the same one to remove it. The agent can react to an earlier message of yours too. Both sides see the same six meanings.

A reaction stays with the original message. It starts no work and grants no permissions. The next ordinary turn includes up to eight recent reactions with their message IDs and the first 600 characters of each reply. A request for approval still requires a separate answer.

## Browse with an agent

Ask a local agent to open a page. Its tabs appear under the conversation and share an isolated cookie jar. A filled dot marks the page in use. Right-click the conversation and choose **Follow agent** to keep that page beside the conversation in Split View. You can switch to another tab without losing the split. Choose **Stop following** to separate the two tabs, or **Hide agent tabs** to fold the pages away.

Drag an agent tab out of the group or choose **Take over** to keep the session for yourself. This ends the agent’s access to every tab using that isolated session. Settling the conversation closes the remaining agent tabs.

To share a page where you are already signed in, drop its tab on the middle of the conversation tab. You can also right-click the page’s tab, choose **Share with agent**, then choose the conversation. The agent can ask to open a new page in your profile. Check the site and conversation before accepting.

- **Let agent watch** gives the agent the visible text and interactive elements on that page. It can read sensitive information displayed there.
- **Give control** also allows clicks, typing, selecting options and scrolling. A click can perform an action under your account. Interact with the page yourself to take control back.
- **Stop sharing** ends access. Access to a personal tab also ends on a change of origin, when the turn ends or when the browser loses its connection.

The browser tools work on the top-level page. Screenshots are limited to isolated tabs. The host needs a connected local Nostreka window to use these tools. Pairing another computer does not give it control of your tabs. Browser permissions are separate from the tools and filesystem access you allow on the host.

## Connect to another host

Open **Tools → Connected computers → Conversation hosts**. Select the default host for new drafts. When a remote host has several projects, select a project too. Each conversation stays on its original host. A disconnected host reconnects automatically. The browser never reroutes a draft to another host when a connection fails.

For remote access, use a dedicated HTTPS origin on a trusted network. Forward HTTP and WebSocket traffic to the loopback address printed by `./run.sh --headless /path/to/project`. Preserve the original Host header and WebSocket upgrade. Keep authorization headers, request bodies and query parameters out of proxy logs. Only connect to a trusted server because it supplies the conversation UI.

- With [Connect](connect/README.md), the computer approving sidebar sync can include its own host in the same approval.
- To pair a standalone host, choose **Add a host**. Enter the HTTPS origin and a one-time pairing key from that host. The host operator can create the key with `t3 auth pairing create --base-dir /path/to/host --ttl 5m --scope orchestration:read --scope orchestration:operate`. Keep the output private. Use the same Seszat build on both computers.

The client checks the environment ID and protocol before exchanging the key and before reconnecting. It stores the remote session in `nostreka-hosts.json` using the browser profile’s secret decoder ring. A remote session lasts until expiry or revocation. To reconnect after expiry, add the same origin with a new pairing key. **Forget** clears the saved connection on this computer. Revoke a manually paired session on its host as well if the device may have been compromised.

## Storage and updates

The default data directory is `$XDG_DATA_HOME/nostreka`, or `~/.local/share/nostreka` when unset. The packaged app creates a `Conversations` project there. Set `NOSTREKA_PROJECT` to an existing absolute directory to use another project. Check the directory in the composer before granting access.

Host state, conversation history and saved HTML files live in the private `seszat` directory under the data directory. Set `NOSTREKA_HOME` to use a separate host directory. Keep it out of version control. Browser profiles attached to the same host can see its projects and threads.

A synced result tab carries the host ID and the ID of one HTML revision. The other computer needs its own session with that host to read the file. The result runs in a sandbox without access to the conversation API. Copying its address to an ordinary tab does not share the session. A tab with an edited form stays open locally if another computer closes it.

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
