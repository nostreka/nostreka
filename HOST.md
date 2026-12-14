# Conversation hosts

Nostreka runs its own conversation client. It loads the interface locally and uses the Seszat SDK to talk directly to each host. Seszat runs agents and keeps projects, threads and files on the host computer. Tet is a personal assistant service that can work across several Seszat hosts. The Nostreka AI service runs both and can also serve a private web app.

Closing the browser disconnects the client. Jobs can continue on the host. Ordinary browsing needs neither a host nor an AI account.

## Install Nostreka AI

Skip this step if you [connect to another computer](#connect-to-another-host). A browser with no local host can still open conversations, use Tet and send work to a paired computer.

To run agents locally, use the `nostreka-ai-<platform>.tar.gz` archive for your computer. The same package works with or without the browser.

- **From Nostreka**, open **Tools → Connected computers… → Hosts → This computer → Install Nostreka AI**. Choose the archive that came with your browser release. The installer checks it against the digest bundled with the browser. For a build without a matching archive, use the command below.
- **From a terminal**, extract an archive from a trusted source, enter `nostreka-ai/` and run `./nostreka-ai install`. It prints the path to the installed command. You can also [run the service directly](#run-the-service-without-the-browser).

Both installers put the service under `$XDG_DATA_HOME/nostreka/ai` (by default `~/.local/share/nostreka/ai`). It stays separate from your history and browser profile. Installation alone does not grant access to your computer.

On macOS, the local host needs Python from the Command Line Tools or Xcode. If those tools are missing, you can still browse and use a connected host. Run `xcode-select --install` in Terminal or select an existing Xcode installation before installing the service.

## Start a conversation

Open **Tools → Connected computers… → Hosts** and choose **Use this computer as a host**. Nostreka starts or reconnects to the local service at each launch. A previous local host keeps its projects and history. You can also run this first computer without signing in to Connect.

Press Ctrl+T or ⌘T and then Enter to review an empty draft. Check the project and the model beside the message field. A new draft uses your project or personal default. If neither is available, choose a model before sending. An existing conversation keeps its model until you change it. If that model reaches a limit, the draft stays open for you to retry or choose another.

In **Chat**, choose **Fast**, **Normal** or **Pro**. To change the model and options for each mode, open the model picker in **Details** and select **Chat modes**. You can also pick any available model in Details. Your choice carries over to Chat and Preview.

**Details** shows the work log for host conversations. Expand a step to see any recorded output or patch. A message from another agent starts folded. Select the summary to read it or the thread name to visit the source.

Open **Tet** from the toolbar to talk to your personal assistant. Tet chooses a model automatically. The face on the toolbar shows when Tet is working, needs an answer or has an unread reply.

After a reply, the host may suggest your next message in the empty composer. Press Tab or select the hint to edit it, or press Esc to dismiss it. You still choose when to send. Codex requires CLI 0.165 or later and makes an extra cached request on your plan when the host enables prompt suggestions.

Drop files anywhere in the conversation, paste an image or use **Attach files** to pick several at once. Large text pastes become text files. Use Ctrl+Shift+V or ⌘⇧V to paste as plain text. Press Shift+Enter for a new line and Enter to send. When the button says **Steer**, Enter sends your instructions to the agent working on the current turn.

For an excerpt, select text on a web page and choose **Ask about selection**. Edit the quote before sending. The optional source link excludes credentials, query strings and fragments and starts unchecked.

Pasting multiple lines into the new tab field opens a draft, even while the local host is starting. If the host is unavailable, the browser keeps the draft encrypted in this profile. Leave the tab open to recover it after a browser restart. When the host connects, check the project before sending. If the selected project is gone, copy the text from the offline tab.

Set up the provider on the computer that runs the agent. For example, install the [Codex CLI](https://developers.openai.com/codex/cli/) there and run `codex login` if needed. Review the draft before choosing **Send**.

## Return to a conversation

Select **Conversations** below Essentials to find a thread by title, draft or message. The list follows the time of the last message. Select **+** beside the list to open a new draft.

While a job is working or waiting for you, its tab stays visible. Closing an idle conversation moves it to **Settled** on the host. Press Ctrl+Shift+T or ⌘⇧T to undo the close. Your unsent reply stays on this computer.

Choose **Threads** in the new tab field to browse conversations or type part of a title. Active conversations come first, followed by Settled and Archived. After 30 days without changes, a settled conversation appears under **Archived**. The browser groups these results locally and leaves the host’s retention and sharing settings alone. Reopening a result resumes the same conversation.

## Choose a project

Select the folder name or **No project** below the conversation title. Choose an existing project on the conversation host or use **Choose folder…** on the local computer. Check the full path and select **Use project**. You can do this in a draft or an idle conversation. The next message uses that folder. The thread, its history and the text you were typing stay together.

Each Space remembers your last choice for that host in the current browser profile. A draft can show **No project** until you choose one. A paired computer sees a thread’s current project through its host. The sidebar carries no project paths or folder permissions.

## Find a saved result

HTML results appear in the conversation. Open an image or HTML result, or select **Preview** in the header. The result fills the workspace above your draft. Select the file name to switch versions. Choose **Point out a change**, mark a spot and send your comment with a reference to that version. **Thread** returns to the messages. Interactive HTML runs in a sandbox.

Choose **Files** in the new tab field or in the browser library. **This Space** shows results from conversations here and files you opened here. **All files** searches across Spaces and connected hosts. You can search by file name, host or conversation title.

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

The browser tools work on the top-level page. Screenshots are limited to isolated tabs. The host needs a connected local Nostreka window to use these tools. Pairing another computer or opening the web app does not give it control of your tabs. Browser permissions are separate from the tools and filesystem access you allow on the host.

## Connect to another host

Open **Tools → Connected computers → Conversation hosts**. Select the default host for new drafts. When a remote host has several projects, select a project too. Each conversation stays on its original host. A disconnected host reconnects automatically. The browser never reroutes a draft to another host when a connection fails.

### Pair a personal host directly

On the other computer, [start the service](#run-the-service-without-the-browser) with `--host-only`. Use a dedicated HTTPS origin on a trusted network. Forward HTTP and WebSocket traffic to the loopback origin that `serve` prints. Preserve the Host header and WebSocket upgrade. Keep authorization headers, request bodies and query parameters out of proxy logs.

In a second terminal in the same directory and with the same `NOSTREKA_HOME`, create a one-time key for the running host:

```sh
./seszat auth pairing create --base-dir "$NOSTREKA_HOME" --ttl 5m \
  --scope orchestration:read --scope orchestration:operate
```

Choose **Add a host manually** and enter the HTTPS origin without a path and the pairing key. Keep the key private. It expires in five minutes. Pairing lets this browser read conversations and run agents on that host.

The browser checks the environment and protocol and saves the session encrypted in the profile. After expiry, pair again with a fresh key. **Forget** removes the connection locally. Revoke the session on the host if the computer is lost or compromised.

### Connect and shared hosts

[Connect](connect/README.md#use-a-host-or-tet-from-another-machine) is optional. Under **Tools → Connected computers… → Hosts**, choose **Link this host** or use [the operator commands](connect/OWNER.md#grant-access-to-an-existing-browser) on a headless computer. Grant access to each host and Tet separately. The devices try WebRTC and use an end-to-end encrypted relay when needed. No inbound port, VPN or host certificate is required.

To use an existing Seszat installation, [pair the running host](connect/OWNER.md#add-a-shared-seszat-host). Select the original roster subject on a shared installation. Keep the owner’s pairing key private. [Check an assigned profile](connect/README.md#switch-an-assigned-profile) against its original hosts and Tet before switching.

### Assign a managed browser

An operator with access to a trusted computer can configure one browser profile directly. Set the profile’s `nostreka.hostConfig` string preference to an absolute path, or set `NOSTREKA_CONFIG` for one launch. The environment variable takes precedence. Store the file outside the browser installation and version control, in a private directory (`0700`), as a regular file owned by the person running Nostreka (`0600`).

Use the [assigned host fields](connect/OWNER.md#serve-assigned-hosts) `hosts` and optional `tet`. Issue the browser its own sessions and Tet device grant. Never copy the operator's, web app's or Tet's Seszat sessions. A shared host requires the exact `person` and expiry. The browser verifies the person on every connection and keeps drafts separate when the operator changes the assignment.

While managed, the browser uses only these assignments and skips local hosting. Sidebar sync remains independent. To switch, link the original hosts and Tet, then choose **Hosts → Check Connect access**. After a successful check, select **Use Connect after restart** and restart the browser. To go back, select **Use previous assignments after restart** and restart again.

Keep the file and its sessions valid for as long as you need that option. Renew assigned sessions in the private file and restart the browser. When retiring the assignments, revoke their sessions and Tet device grant at the source before removing the file or clearing the preference.

## Run the service without the browser

Extract `nostreka-ai-<platform>.tar.gz` and enter `nostreka-ai/`. It includes Node, Seszat and Tet. On Linux it needs `/usr/bin/python3` with `os.pidfd_open` and system `libatomic.so.1`.

Choose a private data directory with `NOSTREKA_HOME` and use the same value for every command below. It defaults to the browser’s host directory.

```sh
export NOSTREKA_HOME=/path/to/host
./nostreka-ai serve /path/to/project              # Seszat and Tet
./nostreka-ai serve --host-only /path/to/project  # Seszat only
./nostreka-ai serve --config /path/to/config.json # Tet with an existing private configuration
```

`serve` prints the host’s loopback origin. If it started the host, it runs until you press Ctrl+C. If the host is already running, it reports the origin and exits. The project must be an existing directory. A new host defaults to `approval-required` with automatic settlement after inactivity or a merge disabled. Existing settings stay unchanged.

Without `--host-only`, `serve` keeps Tet in `userdata/secrets/tet/` under the host directory and enables Connect invitations for it. With `--config`, Tet runs from your own configuration. Keep that file and its directory accessible only to their owner. Tet needs access to a running Seszat home host. Use a separate session for Tet on each assigned host. See [host sessions](connect/OWNER.md#serve-assigned-hosts) for the fields and scopes. A minimal configuration for an individual host with Connect invitations looks like this.

```json
{
  "owner": "example-owner",
  "homeEnvironmentId": "REPLACE_WITH_HOST_ENVIRONMENT_ID",
  "connect": true,
  "port": 4823,
  "devices": [],
  "hosts": [{
    "name": "Studio",
    "environmentId": "REPLACE_WITH_HOST_ENVIRONMENT_ID",
    "url": "https://studio.example.org",
    "personal": true,
    "auth": { "type": "bearer", "token": "REPLACE_WITH_TET_HOST_SESSION" }
  }]
}
```

Choose the owner and home once. For a shared host, replace `personal` with the verified `person` mapping. Set `allowBackgroundInference` to `true` only if you want the helper writer to run a temporary model on that host.

To enable release reminders, set `feeds` to an array of objects with `id`, `name` and a GitHub releases API `url` such as `https://api.github.com/repos/owner/project/releases`. Choose the bell under a message to watch for the next stable release. Tet checks recent releases every hour by default and follows additional pages after a gap. GitHub can list an old draft or prerelease outside that window when it becomes stable. Check **Watches** for any delays or to pause or cancel the reminder.

By default the port accepts only local connections. For a container behind a private HTTPS proxy, explicitly set `"bind": "0.0.0.0"` alongside `port`. Restrict access to the proxy and forward only `POST /call`. The client uses its own device grant. The host can check `GET /healthz` internally without reading any conversations. A direct native connection works independently of web enrollment.

## Open conversations on the web

If the [Connect web app](connect/README.md#open-a-personal-host-on-the-web) is enabled, open the Connect origin, sign in and approve this browser on a trusted manager. Grant access only to the hosts and Tet home you want to use. The browser finds approved services over encrypted channels.

For a separate local web app, run `./nostreka-ai web` alongside `serve` with the same `NOSTREKA_HOME`. Add `--host-only` if `serve` used it. By default it listens on `http://127.0.0.1:4822`. Use `--port PORT` to change the port.

Draft text stays in the web tab for the session. Files upload when you send. If you reload the page, remove unavailable attachments and choose those files again before sending.

The separate web app requires approval on the host for each browser. A browser that requests access shows its ID and a command. Approval allows conversations and agent work for 24 hours. A request expires after ten minutes.

```sh
./nostreka-ai web list
./nostreka-ai web approve ID
./nostreka-ai web revoke ID
```

To give this separate web app a private HTTPS address, [enroll a directory-based operator](connect/OWNER.md#open-the-web-app-from-connect) and run `./nostreka-ai web --connect DIR`. Open the web address, choose **Open Connect**, sign in with Clerk and pick this computer. This mode still requires approval on the host.

To serve a private HTTPS origin without Connect, set `NOSTREKA_WEB_ORIGIN` to that origin and forward it to the web port. If the proxy runs on another computer, also set `NOSTREKA_WEB_BIND=0.0.0.0` and restrict the port to that proxy. The web app never receives host credentials or control of browser tabs.

## Storage and updates

The default data directory is `$XDG_DATA_HOME/nostreka`, or `~/.local/share/nostreka` when unset. When you turn on the local host, the packaged app creates a `Conversations` folder there for local startup. Set `NOSTREKA_PROJECT` to an existing absolute directory to start elsewhere. A startup folder does not automatically become a project. Check the folder below the conversation title before granting access.

Host state, conversation history, Tet and saved HTML files live in the private `host` directory under the data directory. Set `NOSTREKA_HOME` to use a separate host directory. Keep it out of version control. Browser profiles and web browsers attached to the same host can see its projects and threads.

A synced result tab carries the host ID and the ID of one HTML revision. The other computer needs its own session with that host to read the file. The result runs in a sandbox without access to the conversation API. Copying its address to an ordinary tab does not share the session. A tab with an edited form stays open locally if another computer closes it.

Replacing the browser only updates its client. To update the host, run `./nostreka-ai install` from the new extracted release. Let active jobs finish before restarting the service. A running host continues using its original version. Keep its data directory in place.

## Run from source

Follow [Building Nostreka](BUILDING.md) to stage `build/nostreka-client/` for the browser and `build/seszat/` for an optional local host.

```sh
./run.sh                        # Browser with the staged client
./run.sh /path/to/project       # Also enable the staged local service
./run.sh --headless [--host-only] /path/to/project  # Service only, like serve
```

Use `NOSTREKA_BROWSER` for a custom browser and `NOSTREKA_CLIENT` for a directory containing `node` and `client/main.mjs`. To use another staged host, set `NOSTREKA_SESZAT` to its `seszat` executable and `NOSTREKA_SESSION` to its `local-session.py`.

## Local session boundary

The Python helper verifies the local process, readiness proof, origin and environment before issuing a session with `orchestration:read` and `orchestration:operate`. It passes the session and a separate proof for browser tools over a private pipe. The web service attaches without that proof. Pairing a remote browser grants no access to those tools.

The helper revokes the browser session on disconnect. If cleanup is interrupted, it retries on the next verified start or attachment. Without another attachment, the session can remain valid until expiry.
