# Conversation hosts

Nostreka AI runs agents, Tet or both on a computer. This source tree uses the [Seszat 1.2.67](https://github.com/nostreka/seszat/releases/tag/v1.2.67) engine and SDK. Both roles share one engine when they run together. Projects, threads and files stay on the original computer. A separate Tet home can use other computers for work.

Closing the browser disconnects the client. Jobs can continue on the host. Ordinary browsing needs neither a host nor an AI account.

## Install Nostreka AI

Skip this step if you [connect to another computer](#connect-to-another-host). A browser with no local host can still open conversations, use Tet and send work to a paired computer.

- **On a desktop with Nostreka**, open **Fleet → This computer & Sync** and choose **Install and enable Nostreka AI**. The browser downloads the latest signed release, verifies its Ed25519 signature and checksum, installs it under `~/.local/share/nostreka/ai`, enables the local host and checks for updates in the background.
- **On a headless or additional computer** (Linux x86-64 or macOS Apple silicon), run one command to install Nostreka AI and link `~/.local/bin/nostreka-ai` and `~/.local/bin/ntsk`:

```sh
curl -fsSL https://nostreka.com/install-ai.sh | sh
```

To install and configure a background service in one step, pass `setup` (and optionally `--origin`):

```sh
curl -fsSL https://nostreka.com/install-ai.sh | sh -s -- setup --origin https://connect.example.org
```

If you prefer manual download and verification, download `nostreka-ai-linux-x64.tar.gz` or `nostreka-ai-darwin-arm64.tar.gz` from the latest [Nostreka AI release](https://github.com/nostreka/nostreka/releases), verify its checksum against `SHA256SUMS`, extract it, enter `nostreka-ai/` and run `./nostreka-ai setup` (or `./nostreka-ai install` for files only). If you have an older 0.1a5 or 0.1a6 host, [upgrade it once from the terminal](#keep-an-existing-installation) before enabling local conversations. For Fleet installations on AI 0.1a5, follow the [coordinated upgrade](connect/OWNER.md#upgrade-from-01a5). If you run Tet, [check the Codex CLI version and profile](#tet-as-a-personal-assistant) before installing or upgrading.

Choose **agent** to run work and ordinary conversations, **tet** for a dedicated assistant with its own private engine, or **both** for a personal computer that does both. Keep one Tet home per person. Setup creates the directories and registers one user service. It runs under your Linux systemd user manager or as a macOS LaunchAgent at login. To keep a Linux host running after you log out, run `loginctl enable-linger` once. The Mac requires a logged-in user. An awake machine and a configured provider are needed to run work.

Enter the HTTPS origin of your trusted Connect server or press Enter to use the service locally. You can also run `nostreka-ai setup --role agent --origin https://connect.example.org` or pair later with `nostreka-ai pair --origin https://connect.example.org`. Substitute your own server address. Open the private link on a trusted device. Check the account, computer, roles and comparison words before approving in Fleet. Confirm the approving device in the terminal. Retry pairing if the request expires. The service picks up the grant automatically. Repeating the same setup or pairing keeps the existing identity and valid approval. Ordinary web sign-in and permission to use a machine's tools are separate.

Tet syncs the Fleet `ModelRoutingPolicy` to paired work hosts over the encrypted `tools` channel. **Settings → Models (Auto)** lists the computers that use their own models instead. **Use on all computers** copies them into the shared policy for you to save, and **Switch to shared** makes that computer follow it.

The setup and pairing commands use `connect pair --no-listen` internally. The supervisor starts the listener, including on subsequent logins. A dedicated Tet home handles Connect in its own process. Leave manual listener startup to installations that manage their own processes.

Conversation hosts live under `$XDG_DATA_HOME/nostreka/ai` (by default `~/.local/share/nostreka/ai`), separate from your history and browser profile. Installation alone does not grant access to your computer. After pairing on a compatible Linux computer, setup asks whether to add [Remote Tabs](#install-browser) there too. The default is no.

Linux requires `libatomic.so.1`: install `libatomic1` on Debian and Ubuntu or `libatomic` on Fedora. The optional Vulkan transcription backend also needs `libvulkan.so.1`. macOS needs no additional system runtime.

On Linux, read the service log with `journalctl --user -u nostreka-ai`. On macOS the service writes it to `~/.local/share/nostreka/supervisor.log`, including why an update waits or failed, and moves it to `supervisor.log.1` above 1 MiB. Tet writes its own warnings to `userdata/secrets/tet/tet.log` in the host's home on both systems, with the same limit.

On macOS the host runs as the app **Nostreka AI**. Permissions you give it in **System Settings → Privacy & Security** also cover the agents it starts, and they stay in place after updates. Releases up to `ai-v0.1.0-alpha.66` added a separate `nostreka-ai` entry with every update. You can remove those entries there.

### Set the agent environment

To supply non-secret settings to the engine and its agent sessions, terminals, worktree preparation and MCP servers, as well as to the Connect listener and the Rules & Skills Git source fetches, create `$XDG_DATA_HOME/nostreka/agent.env` next to `hosting.json` (default `~/.local/share/nostreka/agent.env`). The stock systemd unit and macOS LaunchAgent registered by `setup` need no changes. `serve` and browser-started hosts use the same file.

```text
GIT_SSH_COMMAND=/x/agent-git-ssh
NOSTREKA_AGENT_SESSION=1
```

Use one `KEY=VALUE` per line. Everything after the first `=` is literal, including spaces, quotes and `$` references. Blank lines and lines beginning with `#` are ignored. The host logs malformed lines and skips them. File values override inherited variables when the host starts the engine, the Connect listener or the standalone library. On hosts running Tet, its supervisor also reads `GIT_*` and `SSH_AUTH_SOCK` from this file for Rules & Skills Git sources. Other file settings do not override Tet’s own configuration. The host keeps control of its launch settings (including `PATH`, `NOSTREKA_HOME`, `SESZAT_*` and `T3CODE_*`) and Tasks connection. `NTSK_AUTHOR` is the exception among Tasks settings. The host drops the inherited author and accepts an explicit author from `agent.env`. Edits take effect the next time each of these processes starts.

The file may be a symlink. Its target must belong to the user running `nostreka-ai` and must not be writable by group or others (for example, use mode `0600`). The host ignores unsafe files and reports errors to standard error and the system log. Keep credentials in the files their tools read.

### Keep an existing installation

**Moving from AI 0.1a5 or 0.1a6 to the Rust launcher** requires one manual upgrade. The old updater requires Python files that are no longer in the archive. Verify the release before extraction, including the archive checksum and the signed manifest as described in [RELEASING.md](RELEASING.md). Use the same account and data directories. Let running work finish before switching.

- For a service registered by `setup`, stop it with `systemctl --user stop nostreka-ai.service` on Linux or `launchctl bootout gui/$(id -u)/org.nostreka.ai` in Bash or Zsh on macOS. Run `./nostreka-ai setup` from the extracted directory. It replaces the standard service entry and keeps the existing configuration. For a customized service, update its start command to point to `ai/nostreka-ai service-run` under your installation directory.
- For a browser-managed or manually started host, close the local host, run `./nostreka-ai install` from the extracted directory and start the host again. For external deployments, update the package through the existing controller.

Check the host identity, conversations and Fleet access after startup. Existing hosts on AI 0.1a6 keep their grants.

Use the original operating system account and provider environment. Setup looks for your existing host, Desktop data in `~/.t3` and `~/.local/share/seszat`, and the installation named by a saved operator or `SESZAT_HOME`. Keep `NOSTREKA_HOME` pointing to the existing operator directory when it differs from the engine directory. Select the original installation if asked. Use `--home DIR` for another data location. For a stopped Desktop host whose runtime record is gone, supply the original loopback port with `--port PORT`. Wildcard and custom network bindings require separate operator review.

Let active and queued work finish. Exit the previous server and retire its automatic startup and any old Connect listener before switching. Setup refuses a busy host and conflicting service entries. It never stops them. Keep managed deployments under their existing controller. The existing public database, attachments, settings, provider sessions and grant files stay in place. Setup keeps the role of an existing local service. A Desktop installation keeps its agent role. Use Connect to select the original person on a shared installation.

Run setup with the original `PATH`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and XDG directories. It saves these paths for subsequent starts. To change them later, stop the service and run setup again with the new values. At every start the host also adds the `PATH` of your login shell, so tools installed with nvm, fnm, mise or Homebrew are found. For an existing Desktop server it also accepts the original `SESZAT_PORT` and `SESZAT_PUBLIC_ORIGIN`. Credentials and private environment files are not copied. If startup requires injected secrets, special network routes or a custom launcher, keep the old service until those requirements are covered. Setup does not convert an older database format.

### Combine a dedicated Tet home with an agent

Use this once to move two **personal** installations belonging to the same person to one `both` service. Keep the same Connect server, account and manager. The two existing pairings stay separate. The agent keeps its environment ID, sessions and device grants. Tet keeps its contact ID, devices and Work data. Its threads move to the agent engine. The supervisor issues fresh internal credentials for Tet on that engine. Private engine credentials do not become agent credentials. A device paired only with Tet can keep talking to Tet. Opening work threads on the agent still requires a host grant.

An agent upgraded from an older release keeps its legacy tables. Include its original `userdata/secrets/server-signing-key.bin` with its database. The separate operator directory can have a different key from an unused installation, which the move skips. If the agent uses OIDC, include its `userdata/oidc.json` and use the external operator paired to its sole admitted owner. Closed threads of a former user stay attributed to that user. The move stops for an open thread of another person, multiple admitted users or a mismatched pairing.

By default the combined service keeps OIDC. To retire that login, use a Seszat release that supports `local-owner.json` and add `--local-owner` to the migration command below. Verify access through Connect first. The output keeps the owner, session prefix, display name and local profile, omitting both issuer configuration files. An explicit Linux user mapping requires separate review. Remove any `SESZAT_OIDC_*` settings from the new service environment. On a private rehearsal copy, check an existing session can still open its old thread, a fresh Connect session works and OIDC login is disabled. Pairing remains available when old sessions expire.

Before making copies, update Connect and the dedicated Tet home. Wait for Tet to confirm its pairing and grants. In Fleet, verify that the devices you use for settings can already manage the agent. If any device can manage the private engine, the move stops unless you add `--agent-management-only` to the command below. Use that option only with the owner’s approval. The offline move leaves the originals untouched. On first connection the merged home permanently retires management through the Tet pairing. Existing Tet conversations and Work stay available. Older clients may show the former computer as offline. Only the agent’s own management grants control the shared engine.

1. Let turns, queued work and thread transfers finish. Stop both source services and their listeners together. Keep the originals stopped and intact. Take consistent private copies, including the operator directory if separate, attachments, `userdata/secrets`, both Connect histories and the external operator's `seszat.json.lock` session ledger. Use offline copies at Seszat migration 36. If a journal remains, recover and checkpoint the **copies** with SQLite. Never delete a journal to make a check pass.
2. From this source tree with Node 24, run the following command as the destination user. Use absolute paths without symlinks. Omit `--operator` if the agent holds its own operator files. The output must be new. `--home` gives the final absolute path if it differs from the output.

```sh
node host/migrate/both.mjs --agent /private/agent --operator /private/operator \
  --tet /private/tet --output /private/combined --home /path/to/host
```

3. Check the report before starting anything. `skipped` includes private engine grants and shared records kept once. `jobs.left` counts jobs without a matching live grant in both offline Connect histories. Review those before proceeding. Jobs in a project belong to its parent Space. A thread moved outside its original Space stops the import. Resolve its assignment before taking fresh copies. The agent's settings win, with dedicated application-only providers added. Review provider paths and move external provider state separately. The agent keeps its workflow definitions. Resolve any dedicated workflows or shared preference queue on Tet before merging. Reattach folders on the destination using Seszat. The move preserves their original computer IDs. It does not move repositories, browser profiles or files held by another storage service.
4. Resolve conflicts at the source, then take fresh copies. Check especially rules limited to the old Tet engine, Spaces stored on the agent, duplicate project directories and differing files with the same name. An interrupted copy can leave `userdata.partial`. Leave it stopped and retry with a new output directory. Never start a rehearsal copy on a live network alongside the original pairings.
5. At cutover, put the completed directory at its final path. Use a fresh service installation with this version of the supervisor. Restore the provider environment and private [Work listener](#run-the-service-without-the-browser) settings. Run `NOSTREKA_HOME=/path/to/host nostreka-ai setup --role both --home /path/to/host --port PORT` with the original agent loopback port. Leave the Connect prompt blank. Check both identities, an old conversation and attachment from each side, an agent turn, Tasks and document access from a worker, and that a revoked device stays revoked. Keep the sources offline until the new backup has been restored and checked.

### Use a local Claude Code installation

The host includes the Claude driver for ordinary conversations and jobs. The driver requires the Claude Agent SDK, whose license keeps it out of our release. Run the following command on the computer that runs the host.

```sh
~/.local/share/nostreka/ai/nostreka-ai claude-sdk
```

The command puts the version this release expects under `claude/` in the engine data directory, `~/.local/share/nostreka/host` by default. Set `NOSTREKA_HOME` if your host uses another one. Only use a private directory you control. Then restart the host when no agent is working: use the command it prints for a service registered by `setup`, or choose **Disable** and then **Use this computer for threads and agents** in **Fleet → This computer & Sync**. Until then **Providers** in the same settings tab lists Claude Code as **Needs setup**. After the restart, use **Providers** to install the Claude Code CLI and sign in.

Keep the same OS user and CLI to resume existing conversations. If you keep Claude Code's data outside `~/.claude`, set `CLAUDE_CONFIG_DIR` in [`agent.env`](#set-the-agent-environment): a host started from the desktop does not read the exports in your shell profile. The host's routing policy determines which jobs can use Claude. [Tet can talk on Claude Code too](#tet-as-a-personal-assistant).

To turn off the integration, move the `claude` directory created above outside the engine data directory while the host is stopped. Leave the CLI's own data and provider sessions in place.

### Turn on other agent harnesses

In the installed browser, open **Settings → Providers** and choose the computer that runs your agents. Codex and Claude Code are on by default. Turn on the other providers you want to use. Choose **Install** if offered, or install the vendor’s CLI on that computer and make sure the host can find it on its `PATH`. Choose **Check again**, then **Sign in**.

The list shows each installed CLI version the host reports. Choose **Update** to install an available release. You can leave the page during an update and return to check its progress. **Update CLIs automatically** applies to the selected computer and is off by default. The host waits until agents are idle before starting an automatic update.

Use **Add account** to give a separate Codex or Claude Code sign-in a name. Under **Manage** you can rename or remove that account. Before removing it, check the list of threads that currently use it. Their history stays on the computer. Accounts reserved for applications such as Tet cannot be removed here.

Choose **Add another agent** to search the [ACP registry](https://agentclientprotocol.com/). Only add agents you trust to run commands on the selected computer. Sign in if the agent requires it.

## Start a conversation

Open **Fleet** at the bottom of the sidebar or from the **☰** menu beside it. In **This computer & Sync**, choose **Use this computer for threads and agents**. Nostreka starts or reconnects to the local service at each launch. If it cannot start, the same section says why and offers **Try again**. A previous local host keeps its projects and history. You can also run this first computer without signing in to Connect.

Choose **New thread** at the top of the sidebar, or press Ctrl+T or ⌘T and then Enter, to open an empty draft. On the [web](#open-conversations-on-the-web), select **Threads** and then **+**. If several computers are available, select the computer under the title before the first send. Your text and attachments move with the draft. Check the project and model before sending. A new draft uses your project or personal default. If neither is available, choose a model.

Another program can open a draft with `nostreka "nostreka://new?prompt=Why%20did%20it%20crash&computer=this"`. The prompt is URL-encoded and has up to 8,000 characters. With `computer=this` the thread starts on the same computer instead of your default one. Nothing is sent until you send it. The phone app opens the same link without `computer`.

**Chat** and **Pro** are two views of the same thread. Switching views keeps your draft, model and reasoning effort. In **Chat**, use the picker to select **Fast**, **Normal** or **Pro**. To configure these presets, switch to the **Pro** view, open the model picker and select **Chat modes**.

In **Pro**, select the current activity or an earlier group such as **Ran 3 commands** to inspect its steps. After the answer arrives, expand **Worked** to see the groups and interim messages. Open a command to load its output. Failed steps stay visible. Select **Tasks** to expand the plan. Use the folder beside the title for **Locations** and **Git changes**. The side panel opens on demand.

Type `/` at the start of the message to see available model commands. Use Page Up and Page Down to read the conversation from the editor. In a long conversation, hover over the marks on the left to preview turns and select one to jump to it. **Fork from this response** opens a new thread at a completed answer when the host supports it.

Select a folded message from another agent to read it, or select the thread name to visit the source.

A usage reading of 100% is informational. You can still send with the selected model. If the provider refuses the request, review the error and your draft before trying again. Nostreka does not switch models or resend a refused message automatically. If the connection drops before you receive confirmation of a new thread, check the list before sending again.

### Work without a connection

The browser keeps the thread list of each remote computer, the last 20 threads you opened on it and Tet's recent messages, encrypted in your profile. They open at once, even after a restart without a network, and update in place when the computer answers. After a restart they open for a day after that computer last confirmed your access. Losing access, locking Fleet, signing out or removing the computer deletes them. Threads on this computer need no copy.

You can keep writing in an existing thread or to Tet. The message shows **Waiting for connection** above the message box and leaves by itself once, even if you close the tab or restart the browser. Choose **Edit** to take it back. While Fleet is locked, the message stays encrypted in your profile, neither shown nor sent, and continues after you unlock Fleet. Signing out, removing the computer or losing access to it deletes the message. If the computer refuses it, or the thread was rewound or moved in the meantime, it returns to your draft with the reason, in a tab that opens if you closed it. Starting a new thread, approvals, **Stop** and other actions need a connection. On the web, keep the draft and send it when the connection returns.

Agents can look up the decisions and documents of your Spaces on their own. To stop this in one conversation, open **⋯** → **Stop checking decisions here** in Tet or a thread. On the phone the choice for Tet is under **Reminders**. It applies at once, also to subagents, on all your devices and after a move to another computer. Other conversations keep their own choice. The agent still reads a document you name.

When a decision or a document settles an answer, the answer can link to it. The link opens the entry in the version that was read and says when a newer one exists. It works as long as the Space of the conversation can see the document.

Open **⋯** → **Rules & Skills** in Tet or a Personal coding thread. **What applies here?** shows the rules and skill descriptions for your next message. **Show all** includes inactive entries. For the full list, open **Settings** → **Rules & Skills** in the browser or **Account** → **Rules & Skills** on the web.

Choose **+** to add an entry or select an entry to edit, disable, enable or remove it. Work already in progress won’t change. In the installed browser and on the web, you can edit every Space on a remote Tet home while access is unlocked, including in a temporary tab. If Tet home runs an older version, allow editing for each Space when prompted (on the web this requires your Fleet passphrase and lasts up to 30 minutes in that tab; choose **End editing in this tab…** to keep talking to Tet without the editor).

If the connection drops while editing, keep the tab open. The browser marks pending edits as local drafts and retries when the connection returns. If the same entry changed elsewhere, compare the two versions before replacing it or discarding the draft. To sync with a paired computer, choose **Start syncing** in Fleet or **Sync with computers** in Tet’s editor. Keeping a dated offline copy is optional. Choose **Stop syncing** to end sync.

In the installed browser, unlock Fleet and choose **Share with an agent…** in Tet’s editor. Pick the entries, computer and provider instance. That agent receives the current versions when Tet sends it a new task from this Space. **Stop sharing…** removes access for future tasks. The provider may retain content it already received.

Select **Tet** above **Threads** or press `Ctrl+.` or `⌘.`. Tet starts in a popover. Press Escape, click outside it or switch tabs to dismiss it. The avatar shows when Tet is working, needs an answer, has an unread reply or is offline. When the sidebar is too narrow for a label, a new question also brings up a prompt.

In the popup, choose **Open in tab** for the full view. The **…** menu has **Open in Split View**, which puts Tet beside the current page, as well as **Preview**, **Thread tabs** and **Rules & Skills**. The Tet button is the full view’s home in the sidebar. It lights up when Tet is selected. Tet’s face shows whether it is idle, thinking, working, waiting for you or offline, and the label beside it names the kind of work, such as **Calendar** or **Files**. Use it or the shortcut to return to Tet’s tab set and focus the composer, even in a split. Zen still shows the split as a group and includes Tet in normal tab switching. Search results and attention prompts use the same view.

Closing Tet keeps the full view as your choice. The button reopens it. Choose **Shrink to popup** in Tet’s header to return to the popover and leave any companion page open. Your profile remembers your choice across restarts. Each window can have one full view and keeps it until you close or shrink it. Both views share your draft and any pending send.

After a reply, the host may suggest your next message in the empty composer. Press Tab or select the hint to edit it, or press Esc to dismiss it. You still choose when to send. Codex requires CLI 0.165 or later and makes an extra cached request on your plan when the host enables prompt suggestions.

Select part of a message and choose **Reply with quote** to add that passage to your draft. Select the quote to jump back to the original message.

Drop files anywhere in the conversation, paste an image or use **Attach files** to pick several at once. Select an image in the draft to preview or remove it. Large text pastes become text files. Use Ctrl+Shift+V or ⌘⇧V to paste as plain text. Press Shift+Enter for a new line and Enter for the main send action.

While the agent is working, **Steer** sends instructions to the current turn. Choose **Queue message** to send them after that turn instead. Both actions accept attachments. If only **Queue message** is available, Enter queues the message.

Before a queued message starts, choose **Withdraw** to remove it or **Withdraw and edit** to bring its text, quotes and files back to an empty draft. If a turn fails, choose **Restore to draft**. Your current draft stays intact. You decide when to send the edited message.

Select text on a web page and choose **Ask about selection**. Choose **New thread**, Tet or an existing thread. You can search, use the arrow keys and press Enter, or press Escape to cancel. The selection joins the draft alongside existing text and files. Nothing is sent until you send the message. Check **Include** in the draft to share the page link without credentials, query strings or fragments.

Leave **Open beside the page** checked to open the draft in Zen Split View. A successful split with Tet selects the full view. If the page is pinned, already in a split or in a different tab set from Tet, the draft opens in your current Tet view, just as it does when you uncheck the option. Zen keeps unrelated splits intact. Opening a helper page from Tet also selects the full view.

Pasting multiple lines into the new tab field opens a draft, even while the local host is starting. If the host is unavailable, the browser keeps the draft encrypted in this profile. Leave the tab open to recover it after a browser restart. When the host connects, check the project before sending. If the selected project is gone, copy the text from the offline tab.

Set up the provider on the computer that runs the agent. For example, install the [Codex CLI](https://developers.openai.com/codex/cli/) there and run `codex login` if needed. Review the draft before choosing **Send**.

## Return to a conversation

Open conversations and drafts appear under **Threads**. Pinned tabs, folders and pages are below them under **Tabs**. Pages opened by an agent stay with their conversation. A page you share from **Tabs** moves under its conversation and returns to its previous position when detached. Your folders and split views stay together. Threads waiting for you move to the top. Select one to open the full conversation with the pending question or approval. Your message draft stays separate from the answer. After you answer, the thread returns to its previous position.

The icon beside a thread shows its state. A spinning ring means an agent is working. A clock means the thread only waits for something in the background, such as a build or a watched pull request. Hover over it to see what it waits for and since when. A question mark means it needs you, and a dot marks an unread result.

Hover over **Threads** or **Tabs** and choose **Clear** to close several at once. In **Tabs** it closes every page except the active one and any playing sound or in a call. In **Threads** it closes read conversations with no work left. Pinned items, folders and drafts stay. **Undo** brings everything back. In a narrow sidebar, right-click **Threads** instead.

The number on **Spaces** in the sidebar says how much waits for you across all Spaces: threads with a question or an approval, tasks that need your decision or acceptance, sign-ins and requests of integrations. Select it to open [all Spaces on one page](#tasks-and-space-documents) and answer there. Everything has its title and Space, also when you turned off **Visible to other Spaces** there: that switch limits agents, not you. A decision in an archived Space or project counts too and says that it is archived. To see only the threads that wait, open **Threads**, then its filter and **Waiting for you**. A request from an integration shows exactly what it would do, and you can approve or decline it there or open the thread that asked.

The second line of a thread in the list is what its agent said or asked last, with the computer it runs on beside it.

Press Alt+Shift+↓ or ⌥⇧↓ to open the next item in **Waiting for you**. Press it again for the one after. If a page such as Slack uses the same keys, it gets them first and a second press opens the thread. Change this and Nostreka’s other shortcuts under **☰ → Keyboard shortcuts**, in the **Nostreka** group.

A thread of one of Tet’s helpers that you open stays in **Threads** with Tet’s face beside its name. The face goes away when you add the thread to your threads.

Select **Threads** or press Ctrl+K or ⌘K in a conversation. Search by title or draft, or type at least two characters to find messages. A message matches when it contains every word. A longer word also matches forms that differ in a final vowel, such as światłowód and światłowodu. The search covers all your Spaces, whichever conversation is open, and its results stay in the list: no agent or model sees them. Select a matching passage to open it in context. When Tet is connected, up to five more threads that are close in meaning follow under **Similar in meaning**, for when you remember the topic but not the words. The same shortcut works in the web app.

When you reopen a thread, Nostreka shows any question or approval request waiting for you. Otherwise it jumps to the first unread reply. Reaching the bottom of the visible conversation marks it as read on the host.

While a job is working or waiting, its tab stays visible. If an agent finished but left a command running, such as a development server, closing would stop that command. Right-click the thread and choose **Settle thread and stop its command** to do that. Closing an idle conversation moves it to **Settled** on the host. Press Ctrl+Shift+T or ⌘⇧T to undo the close. Your unsent reply stays on this computer.

To return to a thread from a new tab, type part of its title, a word somebody used in it or what it was about. Pages come first. Up to three threads found by title follow, then threads whose messages contain every word or are close in meaning, at most five in all. Each thread is listed once, also when it is settled. This needs at least three characters, and an address is never looked up. After 30 days without changes, a settled conversation is marked **Archived**. The browser decides this locally and leaves the host’s retention and sharing settings alone. Opening a result resumes the same conversation. To browse every thread, select **Threads** in the sidebar.

## Choose a project

Select the folder name or **No project** below the conversation title. Choose an existing project on the conversation host or use **Choose folder…** on the local computer. Check the full path and select **Use project**. You can do this in a draft or an idle conversation. The next message uses that folder. The thread, its history and the text you were typing stay together.

Your choice applies to that conversation. New drafts use the default project configured for their host, or **No project** if none is set. A paired computer sees a thread’s current project through its host. The sidebar carries no project paths or folder permissions.

## Open a file or review code

A file link opens the copy attached to that reply. Without one, it opens the current file on the host. If neither can be opened, **Ask for file** adds a request to your draft. You can edit the request before sending. Your text and attachments stay in place.

A file that came with a message has a card with its type, version and state. The card opens the version that was sent, says when a newer one exists and leads back to the message. **Not saved** and **Saving…** mean that Files hasn't confirmed the file. A confirmed version opens from the library, so its computer can be off. When the library no longer has it, the reader says so and offers no copy. A record without a delivery state makes no promise either way. A link with a computer icon opens a live file on that computer instead. When a reply has a copy of it too, choose **On the computer** to read the file on the host. **From reply** returns to the copy. To open a file by path, select the folder beside the title in **Chat** or open **Locations** in **Pro**. Relative paths start in the thread's working directory. Append a line number as in `src/main.js:42`. The reader shows the first 1 MiB of text, formats Markdown and shows HTML source without running it.

The reader also shows images, PDF files, the text of Word documents and the contents of ZIP archives up to 50 MiB. Select a file in an archive to open it. For other formats, choose **Save a copy**. Images embedded in an assistant reply appear directly in the thread, up to 16 MiB each. Without a saved copy, they depend on the file still being on the host. External images require a click. A host that hasn't been updated yet opens images up to 1 MiB and shows only browser screenshots in the thread.

File contents travel over the same encrypted connection as the conversation: directly between the computers when WebRTC connects them, otherwise through the relay.

Select **Changes this turn** under a reply to review its edits. In **Changes**, open **Git changes** to see work by scripts and other people too. **Working tree** shows changes since the last commit. Choose **Commits** to compare recorded revisions. For a large comparison, open a file to load its diff. Select a line to quote it in your draft.

The host checks who controls the conversation and the permissions of its Codex, Claude Code or Antigravity agent. Full access can include files outside the project, even in a thread without a project. With restricted access, the reader stays inside the working folders. Files that Claude Code's `Read(...)` deny or ask rules cover stay closed, and Git changes leave them out. A policy the reader cannot enforce, such as a Read rule without a path, can make previews unavailable. Sharing a conversation alone gives no access to the computer. Changing permissions or locking the connection closes live previews.

## Find a saved result

HTML results appear in the conversation. Open an image or HTML result, or select **Preview** in the header. The result fills the workspace above your draft. Select the file name to switch versions. Choose **Point out a change**, mark a spot and send your comment with a reference to that version. **Thread** returns to the messages. Interactive HTML runs in a sandbox.

Choose **Files** in the browser library. **This sidebar** shows results from conversations here and files you opened here. **All files** searches across connected hosts and saved tab sets. You can search by file name, host or conversation title.

Select a file to open the latest revision. Use **…** to open a specific version or the original conversation. Each message keeps its own link to the version shown at the time. Opening the file in another saved tab set adds a reference to the same document there. You can pin the tab in either set.

To ask about an earlier version, right-click the open result and choose **Discuss version**. If you select text first, **Discuss selection** also adds a quote. The original conversation opens with a removable reference to that exact version. Review your draft before sending.

The agent can use `html_read` to read a version from this conversation. Saving a revision requires the latest version ID. If someone has already saved a newer revision, the host refuses the stale update.

## React to a message

Choose the smile icon below an agent reply. Pick an emoji to see it under that message, choose another to change it or select the same one to remove it. The agent can react to an earlier message of yours too. Both sides see the same six meanings.

A reaction stays with the original message. It starts no work and grants no permissions. The next ordinary turn includes up to eight recent reactions with their message IDs and the first 600 characters of each reply. A request for approval still requires a separate answer.

## Thread tabs

Select a conversation to read the main thread. Hover over it in the sidebar and select the arrow, or choose **Thread tabs** in the conversation. On the web the same list opens beside the messages. New items leave the current page in place. Select a subagent to open its conversation. You can follow its work, open its files, send messages and answer requests there. Delegated subagents keep their assigned model. For a read-only subagent managed by its provider, message the parent thread instead. Finished subagents fold away under a count. Closing a child view leaves the agent running.

Open a file link to preview it. The next file replaces that preview unless you pin it. On desktop you can also double-click the temporary tab to keep it. File references stay with the client. The host checks access whenever you reopen a file.

Choose **Open a device** in **Thread tabs** to select a simulator or emulator on a configured local or SSH host. Enable input to interact with it. Closing the view stops the display on this client. **End session** removes the session from the thread and leaves the device running.

## Browse with an agent

<a name="install-browser-on-a-dedicated-host"></a>

### Install Browser

Browser runs your remote tabs. One is enough for all your computers. It can share a computer with your agents or Tet, or have one of its own. It requires a signed Nostreka AI release with Browser support, Linux x86-64 with glibc 2.35 or later, a systemd user manager and at least 3 GiB free. It doesn’t run on macOS. A Mac can use a Browser on another computer.

You can add it in two ways. Nothing is installed until you agree.

- **While setting up Nostreka AI.** Once `setup` has paired the computer with Connect, it asks whether to set up Remote Tabs there too. If you agree, Browser gets its own identity, so you approve it in Fleet as a second entry. If this step fails, Nostreka AI keeps working and setup prints the command to try again. Setup doesn’t ask where Browser is already installed, without a terminal or without a Connect address.
- **Later, in Fleet.** Open a computer that runs agents and choose **Remote tabs → Set up…**, or choose **Add computer → Remote browser**. Copy the command with your Connect address and run it on that computer, as the account that will own the service. Fleet offers **Set up…** until you add your first Browser.

To enter the address later, use the following command.

```sh
curl -fsSL https://nostreka.com/install-ai.sh | sh -s -- setup --role browser
```

This installs Browser under `$XDG_DATA_HOME/nostreka-browser` (by default `~/.local/share/nostreka-browser`) and links `~/.local/bin/nostreka-ai-browser`. It leaves an existing conversation host and its command links alone. If you already have a compatible Nostreka AI executable, you can run the same setup directly.

```sh
nostreka-ai setup --role browser
```

Setup checks the system libraries, fonts, bubblewrap and bsdtar. On supported Debian and Ubuntu hosts it can install missing packages with your approval. The optional Browser download contains a worker with Python and the image codecs. The installer fetches the matching unmodified Firefox from Mozilla, verifies both downloads against the signed Browser release and tests an offline page inside the sandbox. It installs `nostreka-browser.service` separately from your conversation host. Use `--always-on` to keep the service running after logout.

Pages can draw with WebGL, as many maps and 3D editors do, if the computer runs Linux 7.0 or later and has Mesa with `libegl1` and `libgles2`. Browser draws in software and locks the process that does it away from your files and connections. Without these packages or on an older Linux everything else works. `nostreka-ai-browser maintenance status` shows `webgl`, and agents are told if it is missing.

On Ubuntu 24.04, AppArmor can prevent bubblewrap from creating the sandbox. If the check fails on a stock system, setup offers to activate Ubuntu’s `bwrap-userns-restrict` profile. This is a separate, system-wide choice. It can affect other bubblewrap applications. The `apparmor-profiles` package also ships experimental profiles for other programs in complain mode. Browser keeps the kernel restriction and Firefox sandbox enabled, and leaves system packages and profiles in place on removal.

For unattended setup on a dedicated Ubuntu 24.04 host with this restriction, an administrator can enable the same profile first. Check for local policy and stop if a bubblewrap profile is already configured or explicitly disabled.

```sh
sudo apt-get install --no-install-recommends apparmor-profiles
sudo /usr/sbin/apparmor_parser -a /usr/share/apparmor/extra-profiles/bwrap-userns-restrict
sudo ln -sT /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict
```

If the first download stops, repeat the install command. Setup keeps the same Browser identity. Once Browser is installed, repeating setup uses its installed version. Run `nostreka-ai-browser update` to upgrade it.

Enter your Connect origin during setup or supply `--origin` and an optional `--name`. Approve **Browser** in Fleet on an unlocked desktop, check which personal hosts and clients will have access, then confirm the owner ID in the terminal. If you skip pairing, run `nostreka-ai-browser pair --origin https://connect.example.org` later with your own origin. Browser accepts no remote requests until paired. The host needs outbound access to Connect, without an incoming public port.

Use one Browser installation and profile per person. Enabled personal Seszat hosts share that person's default Browser. Switching the default sends future opens to it and keeps earlier tabs on their original Browser. The desktop, the web app and the phone connect directly to that Browser through Connect. A web session or phone gets access once you have entered the Fleet passphrase in it.

Agents open pages only in Browser or in a desktop Nostreka that allows agent tabs. Without either, nothing opens and the agent tells you what to turn on. Agents can still show HTML in the conversation and use a headless browser of their own for background work. If tabs are still open in Seszat's own Chromium when a host first connects to Browser, Seszat switches once they are closed, so an open page keeps its work. If Browser goes offline, requests for websites fail until it returns. Development servers can still open on an authorized desktop. Turning off Browser access for the host in Fleet or running `connect unpair` on it takes effect without a restart. After removing the whole host from Fleet, run `connect unpair` on it as well.

On a shared Seszat server, only the environment owner's pairing can use Browser. A host marked shared in Fleet starts with access off. Enable access in that host's settings if you want the owner's agents to use Browser. Other people on that server keep their own conversations and cannot use this Browser.

Run `nostreka-ai-browser status` for service and update state. A healthy service can briefly pause new tabs during an update. Wait for `ready: true` and `draining: false` before opening a page.

`nostreka-ai-browser update` checks for verified updates. An update first waits until nobody has used any page for 10 minutes. An active agent run, a private sign-in, edited fields, a pending answer, a submitted form, a load or a file transfer also hold it back, but only until 3:00 at night in your time zone. Then it goes ahead. Having control of a tab, or watching one, does not hold it back. `status` shows what it waits for in `holds` and when it goes ahead at the latest in `latest`, in seconds since 1970.

After an update or any ordered stop of the service every page opens again from its address, in the same thread, with the same storage and in the same hands. History and scroll position are lost. If typed text, a private sign-in or something else on the page is gone too, the page and its agent say so.

After four hours without a command or a viewer, an agent’s tab closes unless you control it or it has edited fields. An idle personal tab stays on the list. If it can safely reload, Browser frees the live page and loads its address the next time you use it. Private pages and edited forms stay open. In Fleet, check the affected tabs before requesting an immediate restart. This discards live pages and unsaved input. A managed image started with `serve --browser-only` uses its deployment system for updates.

To let Browser update itself in a container, mount a private volume at `/data/nostreka-browser`, set `XDG_DATA_HOME=/data` and start `./nostreka-ai setup --role browser --foreground` with a restart policy that always restarts it. The first start installs the release and its signed runtime on the volume. The image then only supplies system libraries, `bwrap` and `bsdtar`. Pair it once from a shell in the container with `./nostreka-ai connect pair --browser --origin URL`.

For a user installation use `nostreka-ai-browser repair` to repair setup or `nostreka-ai-browser remove` to unpair and disable the service while retaining the profile. Adding `--delete-profile` to removal also deletes the stored profile and the 1Password key.

### Work on a remote page

Open **Remote tabs** on your computer, in the web app or on your phone. With a Browser that supports personal tabs, enter a public HTTPS address to open a page yourself. For example, start filling out a booking form on your computer, then select that tab on your phone and choose **Take over**. You can continue in the same live form, even with your computer asleep. Leaving the view keeps the tab open. Closing the remote tab closes it on every device. Opening the address locally loads a fresh page using your local browser’s own sign-ins.

A personal tab starts under your control. It has separate site storage even if your agents share saved sign-ins. Windows it opens share that storage. **Invite agent** lets one conversation see this page, including what you typed and any account signed in there. The agent can also use a sign-in completed in a popup, even though the popup itself stays personal. Inviting an agent neither sends a message nor hands over control. Choose **Hand back** to let the agent act, or detach the agent to stop sharing the live page. Detaching cannot erase what the agent has already seen.

The Browser service keeps pages alive when you switch tabs or disconnect. Pages opened by the agent appear under the conversation without changing your current view. Select one to watch it. A page opened by a subagent carries its name. Each agent can access only its own thread's remote tabs.

Settling a conversation closes its agents’ remote tabs once work stops. In **Remote tabs**, **Close unused agent tabs** closes the matching tabs in the current list after ten minutes without use, including viewing. The number on the button reflects your search. Personal tabs, tabs you control, private tabs and pages with unsaved edits stay open. Browser also closes forgotten agent tabs after four hours of inactivity. Updating Browser preserves that timer.

An agent can click, double-click and drag on a canvas, including in a frame from another site. It uses the visible page’s CSS pixels. A screenshot can have twice as many pixels in each direction. Native HTML drag and drop, such as dragging a link, is unsupported.

An open tab reconnects automatically when Browser comes back. After an update it loads its address again. If Firefox itself crashes or you restart it from Fleet, the page expires. If the address is still available, you can open it in a fresh tab. A reopened personal page has no invited agent. Check whether any pending action succeeded before repeating it. Browser never resubmits a form on reconnect.

Choose **Take over** to use the page and **Hand back** to return control. Wait for confirmation before typing. The agent stays paused across turns and reconnects until you hand control back. A second owner device can watch or explicitly take over. Closing the remote tab ends the session for everyone.

The web app shows and controls remote tabs too, once you have entered the Fleet passphrase in it. Its pictures and input travel straight to Browser, not through Tet or the work host. To turn it off for one web session or phone, open **Fleet → Sessions** on a computer and switch off **View and control remote tabs**. Its view ends at once and it keeps its threads. A private page stays private, and you can take it over from another of your devices. For a session signed in before this update, turn the switch on once, or enter the passphrase in it again.

Browser supports public HTTPS pages. Each work host and thread starts with separate site storage. Storage never carries over from the desktop profile.

Choose **Private sign-in** and wait for confirmation. Check the site address in the remote tab before typing or pasting from your password manager. Browser supports password fields and one-time codes, including a single paste into a site that splits the code across boxes. Only text from your paste travels to Firefox.

Private control hides the page from agents and other viewers. It survives reconnects and an explicit takeover on a second owner device. Use a Browser host you trust, as Firefox and the site receive your input there. Other tabs that already share site storage may gain the same sign-in. Finish signing in and check what is visible before choosing **Share again**. This lets the agent see the page and act on the signed-in account.

To keep a login across threads, take over an agent’s page in the desktop browser, the web app or the mobile app and choose **Stay signed in here** before you sign in. The page opens again in one session shared by all your threads, still under your control and as private as before. A login made there survives a Browser restart for as long as the site accepts it. Every helper can use it in new tabs, including on sites you add later. It gives no permission to submit, publish or pay. Tabs that were already open keep their own storage. In the desktop browser, the local sign-in page described below waits for that choice. Choose **Sign in from this computer** there to sign in only for this thread.

**Kept sign-ins** lists the sites with stored data in that session. In the desktop browser it is in **Settings → Integrations & tools → For Tet**. In the web app and the mobile app it is in **Integrations**. The web app and the mobile app need access to remote tabs, as described above. Every device shows the same list and changes it for all of them. Sign out of one or of all of them. Open pages of those sites reload signed out, and unsaved input on them is lost. Logins that belong to a single thread are neither listed nor removed. Turn off **Tet’s helpers use these sign-ins in new tabs** to give each thread separate storage again without signing out. Listing sites and signing out need an up-to-date Browser service. With an older one you can only turn sharing off.

**1Password**, next to that list, lets Browser sign in again by itself when a site has signed your agents out. Create a separate vault with only the logins your agents may use. Create a [service account](https://developer.1password.com/docs/service-accounts/get-started/) that can only read that vault, and paste its key there. When an agent meets a sign-in form in the shared session, Browser takes the one login whose website fits, fills in the form and sends it, with the one-time code if the login has one. It tries a site at most once in half an hour. A login that didn’t get in rests that long on every site it fits, gets at most three such tries in 24 hours, and rests for a day once a site clearly refused it. If that fails, the agent asks you to take over. **Read again** picks up changed logins and allows another try at once. No model, work host or transcript gets the password. Every helper can use the account once it is signed in.

The Browser host keeps the key unencrypted in `userdata/secrets/onepassword.json` in its home, but no user names or passwords. The system account that runs Browser and the host's administrators can read the key, and with it everything in that vault. 1Password limits requests for your whole account, so Browser sends at most 500 in 24 hours and pauses earlier if 1Password asks it to. **Disconnect** deletes the key from the host. To make every copy of it useless, revoke the service account in 1Password. Sites stay signed in until you sign out of them.

In the Nostreka browser a sign-in page opens over the remote tab once you have private control. It has the real address of the site and only its sign-in fields, so password manager extensions and saved passwords work as usual. The page itself is local and loads nothing from the site. What you submit goes to remote Firefox, which fills the form and sends it. Close the page to type in the remote tab instead. **Sign in from this computer** opens it again.

When a site asks for a passkey or a security key, the same page opens while you control the tab, private or not. Check the address before you confirm. The key stays on your device and only the signed answer goes to the site. A USB key needs no setup. Passkeys work through an extension that provides them, such as a password manager. Nostreka cannot use the passkeys stored in macOS yet. The web app and the phone cannot answer such a request.

Links to a new tab, middle clicks and Command- or Control-clicks open another remote tab of the same thread. A sign-in window keeps its connection to the page that opened it, and closing it leads back there. A window that a page opens without a click stays closed until you choose **Open**. The secondary mouse button opens a menu for the link, image, selection or page. From there you can open a link on this computer or save an image to it. Links and copies use this computer's browser and clipboard.

For a site that needs private network access, use a local tab. Its sign-in stays local.

In the desktop browser, choose **Keep as separate tab** during private control to move the page out of the conversation. **Return to thread** puts the same page back. Moving it leaves control and sign-in state unchanged.

### Use tabs on this computer

Drag a web tab onto a conversation in the sidebar, even while the agent is idle. You can also right-click the web tab, choose **Share with thread…** and search for the conversation across hosts and Spaces. The same live tab appears under the conversation. Your history, signed-in session and unfinished forms stay in place.

- The agent can read the page and take screenshots of it immediately or on the next turn. It can see information you display, including on sites you visit later in that tab.
- Choose **Give control** to let the agent use the page as you would, with the mouse and the keyboard, in your session. This choice stays in effect across turns and site changes. Choose **Take over**, click on the page or type to return to viewing. That also stops an action halfway. Scrolling alone leaves control unchanged.
- The agent works without taking your keyboard, even while you look at the same tab. When the page asks a question, the agent answers it. After you take over, you see the question yourself. Links that open a new tab open it in the background.
- Choose **Private** to pause access. Wait for the private indicator before entering anything you want to keep to yourself. **Resume** restores the previous access level.
- Choose **Detach** to put the tab back in its original place. Other tabs stay attached. **Agent tabs → End access** on the conversation ends sharing for the whole group.

An agent can also ask to open a site in your profile. Choose **Work without sign-in**, **Allow watching** or **Give control** in the conversation.

The browser reconnects the same tabs to the conversation after an interruption. While disconnected, the agent cannot use them. If the tab says **Fleet passphrase needed**, choose **Enter passphrase** and enter it once in Fleet. Some updates need the passphrase before your computers give a device new access. The desktop browser, the web app and the phone then ask for it themselves. Fleet stays open meanwhile. A different account does not inherit access. Closing the conversation tab, archiving or settling the conversation also ends access.

### Let the agent open its own tabs locally

In Fleet, under **This computer**, turn on **Open agent tabs in this Nostreka** to let agents from your paired hosts open isolated tabs here without asking each turn. To exclude a host, open its details in Fleet. Turning off access disconnects the affected agents immediately and leaves their tabs open. Separate permissions for your personal tabs stay in effect.

Public HTTPS sites open in remote Firefox by default when it is connected. Development servers and requests for local tabs prefer the authorized desktop assigned to the conversation. Without that desktop, an HTTP development server opens in Remote Tabs when both the agent host and the selected Browser support development servers. Otherwise the agent asks you to update Browser or allow agent tabs on your desktop. If a browser loses a connection, check the tab before asking the agent to open another one.

With more than one desktop, open the conversation or send a message on the computer where you want new tabs. To choose it explicitly, right-click the conversation and choose **Agent tabs → Open new tabs here**. Existing pages stay in their original browser.

For a single conversation, choose **Agent tabs → Allow agent tabs…** during an active turn and confirm the conversation. This also works with hosts that predate the Fleet switch. Agent tabs share a session separate from your own. Going private pauses access to all tabs in that session. **Open in my profile** opens the current URL in your profile without copying the agent’s session.

Choose **Follow agent** to keep the current page beside the conversation in Split View. **Stop following** separates the tabs. Right-click the conversation and choose **Hide agent tabs** to fold the pages away.

An agent uses tabs on this computer the same way as [remote pages](#work-on-a-remote-page), including pages inside other pages. Only isolated agent tabs under agent control allow reading page errors and running JavaScript. Files that the agent uploads come from its own computer and are removed here when you close the tab. A file it downloads stays in your downloads folder, and the agent gets a copy.

For a development site, start its HTTP server on the computer running the agent and ask it to open that port. The tab uses a private address for that site. It supports streaming and WebSockets and stays connected between turns. Leaving the site, disconnecting from the host, going private or ending access closes the connection. **Open in my profile** is unavailable for that address. An app with a hardcoded API or hot-reload address may need to use the page’s origin instead.

### Open a local server in any browser

A public link opens a development server in any browser, such as Safari on a phone, without Nostreka and without signing in. In the conversation's panel choose **Create a public link** and enter the port, or ask the agent for a link.

**Anyone with the link can open the page** for 24 hours. The panel lists the conversation's links with the time left. Stop one there at any time. Pages that are open lose their connection at once. Settling, archiving or deleting the conversation also ends its links. When the server on that port stops, the link shows a notice and works again once the server is back.

A link reaches only that port. It opens nothing else on the computer, in Nostreka or in the conversation. The computer dials out to Connect, so no port opens on it. Unlike conversations, Connect can read what passes through a link. The page needs relative addresses for its API and hot reload.

The option appears on computers paired with a Connect server that [offers links](https://github.com/nostreka/connect#links-to-a-local-web-server) to your account. On a shared computer only its owner can create them.

On the web or phone, take over the remote development tab under its conversation. It uses the thread’s isolated storage even if you keep sign-ins for other remote pages. The tunnel reaches one port and expires on disconnection. To reconnect, ask the agent to open the port again.

Pairing another computer or opening the web app does not give it control of your tabs. Browser permissions are separate from the tools and filesystem access you allow on the host.

## Connect to another host

Open **Fleet → This computer & Sync → Conversation hosts**. Select the default host for new drafts. When a remote host has several projects, select a project too. Each conversation stays on its original host. A disconnected host reconnects automatically. The browser never reroutes a draft to another host when a connection fails.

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

[Connect](connect/README.md#use-a-host-or-tet-from-another-machine) is optional. Under **Fleet → This computer & Sync**, choose **Link this host** or use [the operator commands](connect/OWNER.md#grant-access-to-an-existing-browser) on a headless computer. Unlock Fleet to connect to Tet and all paired conversation and storage hosts. The devices try WebRTC and use an end-to-end encrypted relay when needed. No inbound port, VPN or host certificate is required.

If the Connect server offers STUN, it tells each device its public address, so computers behind a router can connect directly. The other computer sees that address. To stop using it on every device in the account, turn off **Find direct connections with STUN** below the computers in **Fleet**. Active connections reconnect when you change it. Such computers then usually use the relay.

To use an existing Seszat installation, [pair the running host](connect/OWNER.md#add-a-shared-seszat-host). Select the original roster subject on a shared installation. Keep the owner’s pairing key private. [Check an assigned profile](connect/README.md#switch-an-assigned-profile) against its original hosts and Tet before switching.

### Move a computer to a new Fleet

If you lost the Fleet passphrase and started a new Fleet on the same account, each computer stays in the old one until you move it. Open Nostreka on the computer and enter the code from the device where you started the new Fleet. On a server, run this over SSH while that code is on the screen:

```sh
nostreka-ai connect move
```

For a computer that runs only Browser, use `nostreka-ai-browser connect move`. Conversations, keys and other people’s access on the computer stay. Your old devices lose access to it. Never enter a code that someone else gave you. If the command is interrupted, run it again. It finishes without another code once the move went through.

### Manage a computer

On the desktop, open **Settings → Providers**. The personal local host works without Fleet. For a remote computer, unlock Fleet. On the Connect web app, sign in, enter the Fleet passphrase and open **Account → Computer settings**. Choose a computer under **Providers**, **Limits & usage**, **MCP & Tools** or **Threads & storage**. On a shared installation only the environment owner's pairing can manage the host.

The web app remembers access to those computers for the lifetime of the browser or tab session you chose. Choose **Refresh Fleet access** to include newly paired computers, or **Unlock Fleet** if the saved session predates computer settings. Entering the passphrase allows provider sign-in and sign-out for 30 minutes in this tab. Reloading the tab ends that window. Other settings keep working. On a shared computer, choose **Don’t remember** and close the tab when done.

Revoke management in desktop Fleet or Providers to close the channel immediately. The next Fleet unlock with the passphrase restores access. To end access permanently, remove the device from Fleet.

A management grant lets the owner see usage history, configure providers and sign in, install or update CLIs, change thread defaults, run storage cleanup, switch add-ons on and off and configure MCP servers that can run commands on the host. The host opens its own engine session with exactly `orchestration:read`, `providers:manage`, `settings:write` and `diagnostics:read`. The client never receives that remote session. Conversation, tools and temporary grants do not confer management. Locking Fleet closes remote management channels and cancels their open provider sign-ins.

The encrypted `manage` channel accepts `{ id, method, input }` and replies with `{ id, value }` or `{ id, error: true }`. Ask for `capabilities` with empty input to get `methods` and `settingsKeys`. Older hosts reject that request. They still handle Providers. Update Nostreka AI on the selected computer for newer operations. For local browsers, `session --attach --manage` retains the two original provider scopes. New browsers request `--manage-settings` through the installed host.

The host also supports a separate owner grant for phone and web sessions. Both endpoints opt in with `sessionManage: 1` in status and the v2 control hello. The route carries the same marker. The owner uses `Connect.wrap` with purpose `fleet/1/session-manage/{id}/{host}/{device}/manage/{side}` and seals `{ secret, token, web }` with an explicit boolean. The host verifies the sender against its pinned owner. Desktop grants keep their original envelope and sign-in behavior.

On a session channel, `capabilities` returns a random `challenge`. For provider sign-in or logout, repeat the request with a top-level `proof` made by the owner using `Connect.wrap` for the host with purpose `fleet/1/critical/{id}/{host}/{device}/manage/{challenge}`. Seal `{ until }` with the original passphrase deadline in Unix milliseconds. The host accepts one proof per channel and returns `criticalUntil`, capped at 30 minutes from receipt. Outside that window, `provider.auth.*` and `server.acceptAcpRegistryUrlAuth` return an error with `code: "passphrase"`. Expiry cancels unfinished sign-in. Other operations continue, including MCP sign-in. Open a fresh channel for a new window.

- `getHostSettings` and `setHostSettings` read or change only `autoUpdateProviders`, `defaultRuntimeMode`, `autoResumeLimitedThreads`, `idleCompaction`, `promptSuggestionsEnabled`, `storageCleanup`, `usageLimitSources`, `mcpServers` and `mcpGatewayEnabled`. `getHostSettings` also returns read-only `worktreeRules`. Send the changed fields directly as input. Retention fields are `worktreeAfterDays`, `browserArtifactsAfterDays` and `logsAfterDays`.
- Sources and MCP servers are keyed by ID and name respectively. Send a complete entry to replace it or `null` to remove it. Source keys are write-only. Read `managementKeySet`, omit `managementKey` to keep the key at the same address, or send an empty string to clear it. Sensitive MCP variables and OAuth client secrets return an empty value and `valueRedacted`. Send the redacted field back unchanged to keep it.
- `getUsageLimits` reads provider and source snapshots. `server.getUsageSummary` reads history. `setProviderUsageAccess` records permission and `provider.consumeResetCredit` accepts only Codex accounts.
- `listProviders` reports versions, setup, update progress and MCP startup failures. For an enabled provider in `error` or `warning`, `problem` is `checking`, `keychain`, `credentials`, `tokenSharing`, `path`, `plan`, `server`, `blocked`, `timeout`, `failed`, `unverified` or `unknown`. The engine's own message stays on the host because it can contain private paths and account data. `setProviderEnabled` and `provider.auth.*` keep their existing protocol, including `{ state }` sign-in events. Use `provider.install.start`, `provider.install.status`, `provider.install.cancel` and `server.updateProvider` for CLI maintenance.
- `createProviderInstance` takes a display name and driver (`codex`, `claudeAgent` or `acpRegistry`, with `agentId` for registry agents) and returns `{ instanceId }`. Use `renameProviderInstance`, `listProviderThreads` and `removeProviderInstance` for existing accounts. Default and application-only instances cannot be removed. Registry methods are `server.searchAcpRegistry`, `server.prepareAcpRegistryAgent` and `server.acceptAcpRegistryUrlAuth`.
- `tools.agentMcpServers` discovers agent configuration. `provider.mcpSignIn.start` and `provider.mcpSignIn.complete` use the thread and provider session from a startup failure. `provider.mcpStartupMessage` returns the agent's whole message about one failure with `hasMessage`. The engine keeps it in memory only. `mcpGateway.servers`, `mcpGateway.signIn.start`, `mcpGateway.signIn.complete` and `mcpGateway.signOut` manage shared OAuth sign-ins held by the selected computer for its HTTP servers.
- `server.getStorageCleanupReport` and `server.getDatabaseStorage` return the latest snapshots. Database repair requires separate maintenance access.
- `server.previewStorageCleanup` lists what a cleanup would remove and changes nothing. It can take a few minutes and needs Seszat 1.2.50, so `capabilities` lists it only where it works. A new preview replaces a running one of the same kind. Use `cancelStoragePreview` with `includeManagedStorage` set to the same boolean to cancel it. `server.runStorageCleanup` cleans up. Both accept `storageCleanup` with the retention fields. A run saves them.
- When `getHostSettings` returns `managedStorage`, preview unsaved agent limits with `includeManagedStorage: true` and save them with `setHostSettings`, both under `storageCleanup`. Use only the fields returned by this computer. Under `managedRetention`, `finishedHours` sets how long worktrees stay once every thread that uses them is closed (settled, archived or deleted). Open threads keep theirs however long they are idle. Only an exceeded budget or a full disk can still take the worktree of an idle open thread, and only when nothing in it would be lost. `inactiveHours` no longer affects threads' worktrees. Optional `discardLocalChanges` (default false) also discards uncommitted, untracked and ignored files and commits on no branch at expiry. Branches stay. Optional `scratchHours` (1–8760 whole hours, default null) deletes entire scratch folders of closed threads. Send null to disable it, omit to keep the current value. Messages, attachments and files of open threads stay. When available, `managedStorage.removals` lists proposed deletions. Sizes with `bytesComplete: false` are lower bounds.
- `dictation.state` returns the chosen engine, the language, which online services have a key, and the local model with its download progress. `dictation.choose` sets `engine` (`local`, `openai`, `xai`, `openrouter`, `elevenlabs` or `null`) and `language`. `dictation.download`, `dictation.cancel` and `dictation.remove` act on the local model, and a download continues when the channel closes. `dictation.setKey` takes a `provider` and a write-only `key`, or `null` to remove it. `prefer` in any of the others is the person's language, used to pick a model while `language` is `auto`. `capabilities` lists these methods only when Seszat supports them.
- `addons.list` takes an empty input and returns the add-ons of this computer as `[{ name, access, enabled, state }]`, the same as `nostreka-ai addon list --json`. `access` is `null` when the add-on's `addon.json` cannot be read. `state` is `running`, `off`, `starting`, `waiting` without a connection to the Tet home, `failed` while a stopped add-on waits for its next start, or `invalid` when its folder or `addon.json` is missing or wrong. `addons.set` takes `{ name, enabled }`, does what `nostreka-ai addon enable` or `disable` does and returns the new list. A switched-off add-on loses its access within about two seconds. Adding one stays in the terminal on that computer.
- `settingsSync.state` takes an empty input and says whether this computer [shares its Seszat preferences](#share-seszat-preferences-between-your-computers). `state` is `off`, `joining`, `waiting` without a connection to the Tet home, `sharing` with the number of `pending` changes, `differs`, `refused` when the computers now use another home, `service` for a separate service, or `unavailable` with the `reason` `home`, `owner` or `tetOnly`. With `differs`, `differences` lists `{ key, shared, local }`. For `keybindings.rules` both are the number of shortcuts that only that side has. `settingsSync.set` takes `{ on }`, and `use` (`shared` or `local`) with `on: true` to settle differences. It returns the new state.

A conversation connection of the computer's owner can also ask whether dictation is ready and send a recording of up to five minutes. The host transcribes it with the engine chosen here and ignores what a client would prefer. Other people with access to the computer cannot use it, because the owner would pay for their recordings and an online service would receive them.

### Dictate messages

Press the microphone in a message box, speak and press it again. The text appears at the caret and is never sent on its own. Press Esc to discard the recording. If transcription fails, the recording stays until you try again or discard it.

The first press on a computer asks how dictation should work there. Change it later under **Dictation** in computer settings:

- **Local model** downloads once (528 MB for English, Polish and 12 other languages, more for others) and needs no account. Recordings stay on your computers.
- **Online service** sends recordings to OpenAI, xAI, OpenRouter or ElevenLabs with your own key. The key stays on the computer that runs the thread.

The web app uses whatever is set up on the thread's computer. Only that computer's owner can dictate with it. An app such as Wispr Flow types into the message box by itself and needs no setup.

### Choose thread defaults and clean up storage

Open **Threads & storage** in computer settings and choose a computer. Set the permissions for new threads, whether a thread resumes when a limit renews, and whether agents compact idle threads and suggest the next message. Existing threads keep their permissions.

Enter after how many days worktrees, browser artifacts and logs are removed. Leave a field empty to keep everything. Saving starts a cleanup right away, and it then runs every hour. **Clean up now** first lists what would go and waits for you to confirm.

A worktree with uncommitted changes, or commits that are on no branch, is never removed. Commits stay on their branch in the repository. Files ignored by Git are removed with the worktree. Worktree rules added by hand to the host's settings file still apply, and the page says when there are any.

### Share Seszat preferences between your computers

Your computers can keep the same providers with their names, colors and custom models, Seszat keyboard shortcuts, and preferences for new worktrees and titles written by a model. Changes and resets travel both ways through your Tet home, also with every browser closed. A computer that was offline sends its edits when it returns. If two computers changed the same setting meanwhile, the later edit stays. All shortcuts count as one setting. Sign-ins, paths, environment variables, permissions and the models chosen for **Auto** are never part of it.

It is off until you turn it on, on each computer. Open the computer's settings on the desktop, the web or your phone, choose **Threads & storage** and turn on **Share with my other computers**, or run there:

```sh
nostreka-ai settings-sync on
```

It joins within a minute. The computer must be paired with your Tet home and share its Rules, Skills and Tasks, or run that home itself. If a setting differs from your other computers, nothing changes until you choose. The settings page and `nostreka-ai settings-sync status` list both values. Then run `nostreka-ai settings-sync on --use shared` to take the values from your other computers, or `--use local` to send the ones here.

If this Seszat used `seszat settings-sync connect` with a service of its own, run `nostreka-ai settings-sync off`, then `on`, and restart Nostreka AI once. The two are never active together, and the current settings stay. `off` names edits the old service has not received. They stay in effect on this computer, are compared like any other setting when it joins, and their old record is kept. Move the computers one after another. Until a computer has moved, edits made there do not reach the others.

Turning it off or running `nostreka-ai settings-sync off` stops sharing within a minute and keeps the current settings. Without a connection, and after `off`, you can change everything as before.

### Give agents MCP servers

In the desktop app, open **Settings → Integrations & tools → For agents**. On the web, open **MCP & Tools** in **Computer settings**. Choose a computer. Every coding agent on it gets the servers you add, starting with its next session. A command runs there with your account's access. Tet's own connections are under [Integrations](#personal-integrations).

Paste the JSON from a server's documentation to fill in the form. Nothing is saved or started until you select **Add server**. Values from the JSON are marked secret and can't be read back once saved. Arguments and addresses are stored as plain text. `${NAME}` takes a value from the computer's environment, and agents don't get the server if it isn't set there.

Servers from an agent's own configuration are listed separately. Copying one asks for its secret values again and leaves the file as it is.

A failed start or a missing or expired sign-in shows up after an agent has tried to use the server. For a failed start you also see the cause, such as a missing command or an HTTP status. The agent's own message can contain a secret, so it stays hidden until you select **Show full message**. Claude Code doesn't tell an expired sign-in from a missing one.

Turn on **Shared sign-in** to sign in to an `https://` server here once without an open thread. The selected computer holds the sign-in and passes every agent's requests to the server. Turning it off keeps saved sign-ins until you choose **Sign out**; removing a server or changing its address signs it out. Servers that start with a command, use plain HTTP to another machine, or live only in an agent's own configuration still use the agent's own sign-in while its session is active. Copy an `https://` server from an agent's configuration to give it shared sign-in.

### Assign a managed browser

An operator with access to a trusted computer can configure one browser profile directly. Set the profile’s `nostreka.hostConfig` string preference to an absolute path, or set `NOSTREKA_CONFIG` for one launch. The environment variable takes precedence. Store the file outside the browser installation and version control, in a private directory (`0700`), as a regular file owned by the person running Nostreka (`0600`).

Use the [assigned host fields](connect/OWNER.md#serve-assigned-hosts) `hosts` and optional `tet`. Issue the browser its own sessions and Tet device grant. Never copy the operator's, web app's or Tet's Seszat sessions. A shared host requires the exact `person` and expiry. The browser verifies the person on every connection and keeps drafts separate when the operator changes the assignment.

While managed, the browser uses only these assignments and skips local hosting. Sidebar sync remains independent. To switch, link the original hosts and Tet, then choose **This computer & Sync → Check Connect access**. After a successful check, select **Use Connect after restart** and restart the browser. To go back, select **Use previous assignments after restart** and restart again.

Keep the file and its sessions valid for as long as you need that option. Renew assigned sessions in the private file and restart the browser. When retiring the assignments, revoke their sessions and Tet device grant at the source before removing the file or clearing the preference.

## Run the service without the browser

Extract `nostreka-ai-<platform>.tar.gz` and enter `nostreka-ai/`. It includes Node, Seszat and Tet. On Linux it needs system `libatomic.so.1`.

Choose a private data directory with `NOSTREKA_HOME` and use the same value for every command below. It defaults to the browser’s host directory.

```sh
export NOSTREKA_HOME=/path/to/host
./nostreka-ai serve /path/to/project              # Seszat and Tet
./nostreka-ai serve --tet-only /path/to/project   # Tet with its own private Seszat engine
./nostreka-ai serve --host-only /path/to/project  # Seszat only
./nostreka-ai serve --storage-only [NOSTREKA_HOME] # Space storage host only (no Seszat or AI providers)
./nostreka-ai serve --config /path/to/config.json # Tet with an existing private configuration
```

`serve` prints the host’s loopback origin. If it started the host, it runs until you press Ctrl+C. If the host is already running, it reports the origin and exits. The project must be an existing directory. A new host defaults to `auto` with automatic settlement after inactivity or a merge disabled. If a provider doesn’t support the requested mode, the client uses the highest mode it supports without exceeding the request. Existing settings stay unchanged.

Use one home per person. The default `serve` also accepts ordinary threads and work on this computer. For a dedicated home, start with a fresh `NOSTREKA_HOME` and keep using `--tet-only` on restart. The launcher refuses to convert an existing execution host with outstanding grants or expose a dedicated home as a worker. Keep the engine on loopback. Pair the home with `nostreka-ai connect pair --tet "$NOSTREKA_HOME/userdata/secrets/tet/config.json" --origin ORIGIN`. A Tet grant opens your Tet conversation, Spaces, thread assignments, saved items and their revisions, and history. Project Spaces show read-only tasks from the home's embedded Nostreka Tasks ledger. Opening a host conversation or starting work requires a separate host grant. When a worker disconnects, its jobs stay there.

A home normally listens on a private socket. For a native client or a trusted worker behind a private HTTPS proxy, set `NOSTREKA_TET_LISTEN=127.0.0.1:4823` when starting `serve` or `serve --tet-only`. For a service registered by `setup`, set it in the environment of the service, not in `agent.env`. This adds the same Tet service on HTTP alongside the socket. Give each home on a computer its own port, because Tet does not start when the port is taken. A home that also runs agents accepts only a `127.0.0.1` address here. With `--tet-only` you can also use `0.0.0.0:4823`, but only inside a network restricted to the proxy. Forward `POST /call` for native clients, and `/tasks/` or `/mcp` only if you give workers access to the [task ledger and Space documents](#tasks-and-space-documents). Each device needs its own Tet grant for this home. Keep `GET /healthz` internal and leave the Seszat SDK port private.

Keep the host state and `HOME` on persistent storage. Seszat defers automatic work, including reminder signals, when either filesystem has less than 10 GiB or less than 5% free. Give the service a writable temporary directory and a private, writable `CODEX_HOME` when using Codex.

Without `--host-only`, `serve` keeps Tet in `userdata/secrets/tet/` under the host directory and can serve it over a verified Connect channel. With `--config`, Tet runs from your own configuration. Keep that file and its directory accessible only to their owner. Tet needs access to a running Seszat home host. Use a separate session for Tet on each assigned host. See [host sessions](connect/OWNER.md#serve-assigned-hosts) for the fields and scopes. A minimal configuration for an individual host looks like this.

```json
{
  "owner": "example-owner",
  "homeEnvironmentId": "REPLACE_WITH_HOST_ENVIRONMENT_ID",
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

Choose the owner and home once. For a shared host, replace `personal` with the verified `person` mapping. Tet uses only threads owned by that person, even when their session can see shared threads or administer the host. Each home keeps its installation key in the private database. Keep that database when replacing a session for the same person on the same host.

### Operator-managed container on Linux x64

Put the verified release archive `nostreka-ai-linux-x64.tar.gz` in `build/archives/`. Replace `EXPECTED_SHA256` with its digest from the verified release manifest.

```sh
docker build --platform linux/amd64 -f Dockerfile.ai --build-arg AI_SHA256=EXPECTED_SHA256 -t nostreka-ai:local build/archives
docker run --rm --init --read-only --tmpfs /tmp --mount type=volume,source=nostreka-ai-data,target=/data \
  nostreka-ai:local serve --tet-only /work
```

The entry point is the same `nostreka-ai` CLI. Choose the appropriate `serve` command above. Keep one writer per volume. Persist `/data` (home, host state and provider settings) and mount work directories separately for agents. The process runs as UID/GID 1000. Allow writes to the state and temporary directories. The operator manages startup and image replacement after work finishes. Skip `setup` and `update` inside the container.

Supply provider tools separately, for example a read-only mount with `/opt/provider/bin/codex`. For a custom proxy, configure `/data/.codex/config.toml` and `/data/host/userdata/settings.json` as below. Use an address reachable from the container. Loopback refers to the container itself. Inject credentials at runtime only. The local launcher clears `SESZAT_*`, `T3CODE_*` and `VITE_DEV_SERVER_URL`. Use a separate variable for Codex’s `env_key`. Environment variables can be visible to child processes and the container operator.

### Tet as a personal assistant

The home and the host holding the Tet conversation need support for application agents. The packaged SDK and engine include it. Tet binds an existing conversation in place when you next write to it. Every Space opens the same Tet conversation and shares one draft in the client. If registration fails, the draft stays unsent. Ordinary work threads keep their own tools and instructions.

The bundled host hides the private context attached to older Tet messages from conversation readers. For a separately managed Seszat host holding Tet conversations, upgrade the engine and set `SESZAT_PRIVATE_CONTEXT_KIND=tet` on the server before sharing access. This keeps the original records intact. Earlier replies and tool results may still contain private text.

Configure providers on the Seszat host for the person using it. Connect sign-in grants no model subscription. Tet talks on Codex, Claude Code or Antigravity. Signing in to one of them is enough for conversation, memory and ideas. It can also talk on Kiro, fx or an agent from the ACP registry, [with limits](#tet-on-other-agents). History, Search history, files, saved guidance and existing helpers remain available without a model. With access to schedules, Tet can still deliver saved reminders and release watches, and helper activity keeps updating, without calling a model.

**On Codex, Tet needs CLI 0.177.4 or newer.** With an older version Tet says which one to update to before it sends your message. Check the executable the host uses with `codex --version`.

Tet uses your ordinary Codex sign-in and configuration. If your Codex home has a global `AGENTS.md`, Tet's turns leave it out and your coding threads keep it.

**On Claude Code**, Tet needs the [local installation](#use-a-local-claude-code-installation) and your ordinary sign-in, also when it lives in Claude's `settings.json`. Its turns have no shell and no file tools and leave out your `CLAUDE.md`, hooks, plugins, skills and other MCP servers. Claude Code saves no transcript of them. After a restart or an idle hour, the home gives Tet the recent conversation again.

**On Antigravity**, Tet needs your ordinary sign-in. It runs as an agent of its own, without Antigravity's shell, file tools, rules, skills or MCP servers, and can search the web but not open a page. Seszat removes the saved session when Tet's process ends. After a restart or an idle hour, the home gives Tet the recent conversation again.

<a id="tet-on-other-agents"></a>
**On Kiro, fx and agents from the ACP registry**, Tet gets its role with the first message and its own tools. These agents have no setting Seszat could use to switch off their shell. Seszat refuses a command or a file they ask about, but an agent set up to work without asking can run commands on Tet's computer and read what your account can read there, including the home's own data. The agent may also keep its own record of the conversation. Memory, ideas and other work outside the conversation then use another signed-in provider, and stay off without one.

Tet uses one model for everything: the conversation, memory, ideas, answers from history, microagents and background checks. Choose it under **Tet’s model**: in the desktop app in **Settings → Tet**, on the web in Tet under **⋯** → **Watches**, on the phone in **Settings**. **Automatic** takes the model your new threads start on. If that one cannot run all of Tet, it takes the default model of the first signed-in Codex, Claude Code or Antigravity provider, and another agent only when none of them is ready. A change applies from your next message, and the home gives the new model the recent conversation. If the model you chose is no longer available, Tet says so and names the setting. It never switches on its own.

Open **Token usage** next to the model to see how many tokens Tet used in the last 7 or 30 days, by what it used them for. The home keeps these numbers and no text with them. Conversation turns are counted from the provider's own reports. Work outside the conversation is counted since the home was updated to this version, and only when it succeeds.

Reserve a separate Codex instance for Tet if Codex keeps your sign-in in the system keyring and your Codex home has a global `AGENTS.md`, or if Tet should use another account. Create a separate, writable `CODEX_HOME` directory for it and sign in there. While the host is stopped, add this entry inside `providerInstances` in the engine's local `userdata/settings.json`. Replace the example path with the absolute path of the separate profile. Add `config.binaryPath` only if the service does not find a suitable `codex` on its `PATH`.

```json
{
  "tet-codex": {
    "driver": "codex",
    "applicationOnly": true,
    "enabled": true,
    "config": {
      "setupMode": "existing",
      "homePath": "/path/to/tet-codex"
    }
  }
}
```

After restart, Tet offers and uses only the reserved instances, from the next message, including in an existing contact. If all reserved instances are disabled or unavailable, the message fails without using your coding profile. Restore a compatible instance and send again. Ordinary conversations and delegated work exclude reserved instances. The upgrade keeps conversations and files. It does not create a profile, copy a login or move a running turn. Configure each host locally.

Tet can search the public web and read public pages during a reply. It cites the sources it uses. Signed-in browsing, shell commands, file operations and image production run in jobs.

Choose an option in the conversation to answer Tet. Pending questions and the current activity appear again when you reconnect or open Tet on another device.

When Tet is waiting for a live answer, attach plain UTF-8 text files up to 32 KiB in total. Tet receives their text. If a file is unsupported, the question stays open. Files remain available on the answer in the conversation.

To run Tet through a proxy on Codex, the proxy must support the Responses API. For web search, it must also forward Codex's search endpoint, `/alpha/search` under `base_url`. Most current models search only through that endpoint, and Codex calls it for a proxy only with `supports_standalone_web_search`. Without it, Tet has no web search and hands lookups to a job. For example, merge these fields into `config.toml` in the Codex home used by Tet (`config.homePath` in the example above).

```toml
model_provider = "cliproxyapi"

[model_providers.cliproxyapi]
name = "My proxy"
base_url = "https://proxy.example.org/v1"
wire_api = "responses"
requires_openai_auth = false
supports_standalone_web_search = true
env_key = "CLIPROXY_API_KEY"
```

For an authenticated proxy, supply the variable named by `env_key` to Codex. For an unauthenticated loopback test, omit `env_key`. Tet uses the host's providers and has no separate credentials or fallback endpoint.

To ask another person through Tet, [connect your two homes](connect/OWNER.md#connect-two-peoples-tets). Your Tet can track an outgoing question by message ID with `person_request` and send an authorized reply with `answer_person`.

In Tet, open **⋯** → **Memory**, or in the desktop app **Settings → Tet → What Tet remembers**, to read **About you** and **What’s going on**. Follow a source to the original message. New entries and removal counts reflect changes since your last visit in this Space, across devices. **Remove** takes an entry out of Tet's memory at once, on every device, and offers **Undo** while the view stays open. The original messages stay in history, and rereading them does not bring the entry back; asking Tet to remember it again does. Corrections go to Tet in chat, and the next memory update reflects them. Updates need memory and background work switched on in **Settings → Tet**, or on the web under **Watches**, and a Space that Personal can read. Tet tells you whether a request to remember is already kept, still being written, or only in the searchable history.

In Tet, open **⋯** → **History search** to choose how Tet searches by meaning. **Search history** in Spaces uses the same index. It lists the passages that contain every word of your query, ordered with help from their meaning, then conversations whose titles match, then the passages closest in meaning. The meaning results have no relevance cutoff. Conversation search matches words while you type. When you pause, it sends the query to the same index and adds a few threads under **Similar in meaning**. A new tab in the desktop browser does the same with what you type there, except for addresses and in private windows. The default runs [multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small) on the home computer. The first use downloads about 135 MB from Hugging Face, pinned to [this ONNX revision](https://huggingface.co/Xenova/multilingual-e5-small/tree/761b726dd34fb83930e26aab4e9ac3899aa1fa78) and checked with SHA-256. OpenAI uses `text-embedding-3-large` with 1,024 dimensions. Choosing it sends historical and new user and assistant messages, library text, notes and search questions to OpenAI under your own API key. OpenAI charges for this. Tet checks your key with a single test embedding before replacing the local index. The home keeps the key in its private SQLite database, never returns it to clients and removes the saved key when you switch to local.

For a home with about 25,000 searchable messages, allow 2 GiB of RAM with the local model or 1 GiB with OpenAI. During a full rebuild, Tet and its local Seszat engine together peaked at about 1.1 GiB and 0.7 GiB respectively. The local model needs extra memory to process long messages. Tet reads large threads in pages, but keeps one vector per indexed message in memory, so allow more for larger histories.

The home indexes in the background. During the first build, a provider change or an outage, `search_history` and Search history can still match words and report when meaning search is unavailable. After a restart, a completed index is usable while Tet checks for changes. The index covers the beginning of each message or item (up to 512 tokens from the first 2,500 characters locally or 8,000 UTF-8 bytes with OpenAI). Word search still covers the full text.

`search_history`, `ask_memory` and the index also cover your threads on paired work hosts, including from a `--tet-only` home. The home reads them over its Connect `tools` grant with five read-only history operations. The work host lists, searches and returns only the granted person's own threads, and sends user and assistant message text without tool output or attachments. The home applies the same Space rules as for its own threads. Word search reads the work host live. The index visits each work host when it connects and then every ten minutes, so meaning search can lag behind by that much. Deleting a work-host thread that Tet read starts a fresh Tet session after the next visit. Tet reports a work host that is offline, asleep since the home started or not yet updated as not fully searched. A dropped Connect connection keeps the index. Revoking the host's grant in Fleet deletes its vectors at the home's next directory check, as does 30 days without a connection.

To manage the choice on the home, set `embeddings.provider` to `local` or `openai` and optionally `embeddings.apiKey` in the private Tet configuration. The environment variables `NOSTREKA_TET_EMBEDDINGS` and `NOSTREKA_TET_OPENAI_KEY` take precedence. Set them for the Tet service only. An explicit provider locks the choice in the UI. A configured key stays in the configuration and takes precedence over a saved key. Restart the home after changing these settings.

Agents in a Space always use its own history, saved items and files. To let them search another Space, read its context and change its files, turn on **Sees other Spaces** here and **Visible to other Spaces** there. Both are on for new Spaces, so a Space you add later is included too. The line under each Space, also shown while you edit it, unfolds to list which Spaces its agents can use and which can use it. On upgrade, a Space stays visible only if every other Space could already read it. If Personal was the only Space, it stays visible to future projects. Turning either switch off stops the next search, read or file change in that direction, including through direct links, also for subagents and conversations already running. Your personal Rules & Skills reach your own threads in every active Space, whatever the switches say. Quotes already saved elsewhere stay there. Your own lists of threads, **Waiting for you** and thread search still show every Space. System notifications about a hidden Space say only that something waits.

A registered `both` or `tet-only` home checks an optional `managed` directory beside `hosting.json` at startup and every minute. For a manually started Tet, set `NOSTREKA_MANAGED_DIR` to an absolute, installation-specific path. A host-only service does not import it. Publish immutable directories owned by root or the service account, without group or other write access. Switch the directory symlink atomically. Each version must contain both `rules/` and `skills/` in the Git library format. Use work environment IDs for host filters. Only two empty directories withdraw the set. Missing or invalid versions leave the last accepted copy in the home database, including across restart.

Check `managed-status.json` beside `hosting.json` (in the Tet directory for manual starts) for the accepted digest, revision and any error. Backups and home transfers exclude this local snapshot and receipt. This version stages the set locally. It stays out of prompts and sync until clients support the managed layer.

Ask Tet or a coding agent on your own thread to save a standing rule, teach a procedure (multi-file skill), or show what applies. Rules and skills live in one unified home store (`tet.sqlite`, or `standalone-library.sqlite` on an unpaired `--host-only` host) shared by Tet and coding workers. Standing rules are delivered through Seszat's developer-authority owner instructions and skills are read on demand with `read_skill`, without resetting provider sessions or dropping attachments on edit. Tet can still consult permitted history and the library, apply a procedure in conversation or pass selected evidence to a temporary model without host tools. Without a model for `server.runEphemeral`, Tet cannot synthesize answers from memory, run microagents, evaluate observations, generate a saved release comparison or apply rule and skill edits directly. Those edits become proposals for you to confirm. Reminders, watches, jobs and approved Space helpers work without it. On shared hosts a person's grant may lack access to this operation or to schedules.

From a paired Nostreka desktop app, web tab, or coding thread, explicit owner requests to add, update or remove a native rule or skill pass through Tet home's isolated `authorize` check, which also sees the message of Tet you were answering, and apply immediately with cross-device Undo (keeping one previous version per Space until the next edit). Unsolicited agent ideas, generalizations or multi-entry refactors return a pending proposal requiring explicit owner confirmation before mutating the store. Built-in procedures and attached external sources stay read-only. Forgetting removes the entry from future instructions while leaving conversation history intact.

Paired work hosts offering `tools` and advertising `guidanceSync` can receive filtered work-only snapshots over an encrypted `guidance` route (`access: "sync"`) with explicit owner consent. When the owner enables the opt-in dated local cache (`synced-library-cache.sqlite`), worker turns continue within the cache's max age while Tet home is offline, reject older replayed revisions, and wipe the cache after a confirmed revocation on reconnect. A `sync` route only allows filtered snapshots and `authorize`-gated `agentEditGuidance` calls; direct model-free `editGuidance` and `undoGuidance` calls require either the local private socket (or `standalone-library.json` on an unpaired `--host-only` host) or an explicitly unlocked `access: "edit"` guidance grant. The authenticated owner can also undo via `contactMemory` and decide on pending proposals via `resolveGuidanceProposal` through the Tet contact.

When Tet hands a request to a helper, a card appears as soon as the work host confirms the thread. The answer and files arrive on that same card. Choose **Follow up** to write to the helper. Your delivered messages and the helper’s later answers stay together, in delivery order. The main message box still addresses Tet. The work host needs a Connect listener that runs matters. The work host’s routing chooses the helper’s model. To choose it yourself, tell Tet a model family, a level or both, such as “start a thread on Codex, complex”. If that is not available on the computer, Tet says so and starts nothing.

When Tet needs help preparing its own answer, expand the activity under your question to see what Tet asked and what the helper found. If you ask something else in the meantime, the header shows what is still running in the background. Tet replies at the end of the conversation. You can also ask for both a helper’s report and Tet’s opinion.

Choose **Full conversation** or the helper’s name to read the whole exchange and write directly to the helper inside Tet. Use the back arrow to return to Tet. Choose **Add to Threads** to give the conversation its own place in your thread list. This keeps the same thread, Space, files and pending questions. The card in Tet becomes a link to the thread. You can still search the history and ask Tet about the work. Threads you already took over, linked to Tet or asked Tet to open for you stay in your thread list.

Open **Helpers** from Tet to see active and finished work, the messages sent from Tet’s conversation, and any questions or approvals. The thread contains the full exchange, including Tet's instructions. Older results without a recorded delivery time stay available outside the conversation. The home keeps the brief and records corrections before forwarding them. If delivery is unconfirmed, check the sent messages before trying again.

The home wakes Tet to check failed runs and corrections until you write directly in the helper’s thread or add it to your chats. Results you asked about and reports requested by other agents in the thread can still wake Tet. Other results reach Tet with your next message. A matter resting after a quiet week checks its thread again whenever a turn there settles.

A helper’s thread closes on the work host an hour after its work ends, and a follow-up opens it again. A thread of the caretaker closes once its task ends or another thread takes the task up. A thread stays open while it waits for an answer. One you wrote in, pinned or added to your threads is yours to close. The work host needs a Connect listener that can close threads.

Ask Tet which of your agents are working or waiting for you on a work host, or ask it to read an existing thread. Tet can link that thread to a matter in its own Space without moving it or sending a message. Helpers lists the agent and host. Ask Tet to pass on a message, notify you when the agent finishes or stop a running turn. A shared computer only exposes threads you own. Update the work host if Tet says it lacks support.

When you clarify an ongoing request or answer a question in the helper’s thread, the result still arrives in Tet’s conversation. New conversations you start in the thread after the work ends stay there. You can also ask Tet to open a separate thread for you. A missing report alone never prompts a follow-up. If the helper provided a plain answer or a file, that is the result.

Attachments on your request travel with the brief. Answer questions in Helpers or by telling Tet. Use the pending approval in Helpers to accept or decline a one-time action. The home checks the pending request again on the worker before forwarding your answer. The title next to an answer opens the helper's thread on a device with access to the work host.

For browser work, enable agent browser access on the work host and [connect it to Browser](#browse-with-an-agent). In Fleet, allow this device to use both Tet and the work host. When the helper needs you on a page, open the matter in Helpers and choose **Take over page**. What the helper asked for stays above the page. If the helper marked the page, you are in control as soon as it opens, and handing it back tells the helper to go on. Otherwise choose **Take over** or **Private sign-in** there. On desktop it opens a native tab under the helper's thread. On the web the page opens beside Tet. [Sign in privately if you need to](#browse-with-an-agent), then choose **Hand back** on the page. If the helper’s computer is offline, it goes on when it is back. With an older Tet home, helper or Browser, also choose **Hand back to helper** in Helpers. Approve free bookings and other forms with outside effects in Helpers.

You make every payment yourself, including the start of a trial that later charges. The helper prepares the checkout and hands you the page with the payee, purpose, total, account and any recurring terms. A budget, “decide for me” or a yes in chat never replaces your click. This relies on the helper following its brief, because the browser cannot tie your approval to what a site charges. Threads you started yourself follow their own agent’s rules. Nostreka has no payment tool of its own. If an integration offers one, the home enforces the class you gave it: `confirm` runs the exact call you approved once, and `act` runs without asking.

These pages use isolated sessions. Closing a page or restarting the host loses its login. Plan to sign in again after a restart. Only the owner of the environment can use server browsing. Use a personal work environment for each person who needs this feature.

Workers with `seszat_attachment_download` and `seszat_attachment_publish` can read an input under a separate system account and publish files, including PDFs, Word documents and images. The home keeps a copy of a result’s files, so they stay available when the work host is offline. A page published with `html_render` opens inline in the result. An ordinary HTML attachment stays a file.

To create and check Word and PDF files, a helper needs document tools on the work host. Install them with the system package manager before helpers need them. Otherwise a helper installs them during the task, which slows it down. Install `python-docx` for the `python3` that helpers run, LibreOffice so `soffice --headless --convert-to pdf` is on `PATH`, and Poppler's `pdftoppm` and `pdftotext`. On Ubuntu, install `python3-docx`, `libreoffice-writer-nogui` and `poppler-utils`. On Linux, also install the Carlito, Caladea and Liberation fonts so Word's default fonts render with matching metrics. On macOS with Homebrew, install `poppler` and the `libreoffice` cask, link `/Applications/LibreOffice.app/Contents/MacOS/soffice` into a directory on `PATH`, and install `python-docx` with pip.

Set `timeZone` to an IANA zone such as `Europe/London`. If omitted, Tet uses the quiet hours zone or the service's local zone. Quiet hours are 22:00–08:00 unless `quietHours` sets another `start`, `end` (24-hour `HH:MM`) and `timeZone`. Change or turn them off in the desktop app in **Settings → Tet**, on the web under **Watches**, or ask Tet. That choice replaces the configuration. Suggestions and phone notifications wait until quiet hours end. Reminders you asked for at such a time, replies and anything within an hour of your last message still arrive. A Seszat signal wakes the home for reminders and outstanding work. While online the home also checks active jobs every few seconds. The home checks overdue work after reconnect. Closing a tab leaves it running. Sleep, lost access and quiet hours can delay delivery.

Ask Tet for a fixed reminder once or on selected weekdays at a local time, for example every Monday at 08:00 in Europe/Warsaw. The home delivers the agreed text on a reminder card without using a model. Agree on any quiet-hours exception before saving. To move the card, tell Tet when to remind you again. A skipped clock time moves forward by the clock change and a repeated time fires only once. After sleep or quiet hours, the home delivers one card for missed occurrences, marked late after a minute. Ask Tet or use Watches to edit, pause, resume or cancel a reminder in its Space. Repeating reminders resume at the next scheduled time.

Ask Tet for a recurring task when something has to be checked or prepared each time, for example “every morning at 8 check X and tell me what changed”. At the agreed time the home starts a helper on a ready work host. It prefers a server to a desktop and a laptop, because a computer that sleeps leaves the helper waiting. Name a computer to always use that one. The helper gets the saved instructions, the results of the last runs, your replies to them and what it finds in your history for the questions Tet saved with the task. The result arrives as the helper’s card. Ask to hear only about news and a run stays silent only when it checked everything you asked about and found nothing new; a failed or partial read still reports briefly. If a site sends a one-time code to your connected mail, the helper reads it there and enters it. For a sign-in, any other code or a captcha it asks for a page takeover and waits. Choose **Stay signed in here** on the page before you sign in, and later runs need no sign-in until the site ends it. While an earlier run is waiting on a request, later due times do not start another helper, and **Do it now** tells you that it is waiting instead of starting another. Once you answer, that run finishes and the next due time runs normally. A task starts during quiet hours without a sound, and your phone rings only if you agreed to it. While no work host is ready the task waits, Tet says so once after half an hour, and a newer run replaces one that has not started. Tasks of an archived Space wait until you restore it, and **Do it now** still runs one. Mail and forms still need your approval, and you make payments yourself. In Watches you can read and edit the instructions, pause the task or choose **Do it now**.

Ask Tet to keep an eye on something a connected integration can read, for example “watch the forecast for Saturday and tell me if rain moves in”. Tet checks the source regularly and writes only when a change matters. The watch runs until you cancel it, or until the end you name. **Watches**, on the phone **Reminders**, shows its source, how often it checks, its end and its status, and lets you pause, resume or cancel it. You can also ask Tet. If the source is disconnected or changed, the watch pauses and stays listed until you cancel it.

Tet also uses [its model](#tet-as-a-personal-assistant) in the background, for memory pages, ideas, the release helper writer and agreed monitors. This is on by default. Switch **Background work**, **Memory** or **Ideas** off in the desktop app in **Settings → Tet**, on the web under **Watches**, on the phone under **Reminders**. The choice applies at once and replaces the configuration, where `allowBackgroundInference` set to `false` makes background work start switched off. Agreed monitors wait while background work is off and continue within an hour after you switch it on. Reminders, recurring tasks and running work are unaffected.

While memory is off, Tet neither updates its pages nor reads them, and you can still open and remove the saved entries. What you write in that time stays out of the pages after you switch memory on again. It remains in searchable history.

For memory, the home sends your own messages and matter statuses from Spaces readable by Personal to Tet's model. The first pass includes imported conversations. A separate reader maintains two short pages in the home database. “O tobie” holds stable context and “Co u ciebie” covers current plans and questions. Tet reads the pages automatically. The reader runs overnight from 03:00 local time, after imports and when it recognizes a correction or a request to remember in Polish or English. Other phrasings wait for the nightly pass. What you said or confirmed stays until you change or retract it or its date passes. On a full page the reader merges entries or drops ones you did not ask for; an entry you asked for stays even past the page's size until the reader merges it. If the reader's answer for one message is unusable, that message is read again later and the others go ahead. Hiding a Space or forgetting a conversation removes its claims before the next session.

#### Space helpers

Ask Tet to draft and test a short JavaScript helper. In **Spaces → Watches → Helpers**, review the code, sample tests, exact document permissions and microagent access. Only you can approve, revoke or delete a helper. Approval runs the samples against in-memory documents and binds the entire definition to its Space and name. Saving a replacement makes it a draft again. Sharing to another visible Space in the same home copies the definition and requested operations as a draft without grants. Choose your own project and document when approving the copy. The separate release comparison (`compare_releases`) keeps its existing checks and switch.

Each call gets a fresh QuickJS sandbox with a 100 ms interrupt deadline, 8 MiB of memory and 64 KiB each for JSON input and output, including any requested write. It has no access to files, network, processes, timers, models or other helpers. Return a JSON value from a synchronous function body. `input` holds the validated arguments and `now` is a UTC timestamp. The only host operation is `host.document.append({text, space, name})`, once per call. You can omit `space` and `name` for a single grant. The home checks the exact Space ID and Markdown filename, reads the existing document and writes against that revision. The script never sees the contents. A concurrent edit returns a conflict (409). Check the new version before retrying.

Owner clients use `helper` on the active Space without starting a Tet turn. Send `action`, `name` and the fields for that action. For example, save this draft with the ID of your project Space.

```json
{
  "action": "save", "name": "append_note",
  "draft": {
    "description": "Append a timestamped note", "microagents": false,
    "inputSchema": { "type": "object", "properties": { "note": { "type": "string" } }, "required": ["note"], "additionalProperties": false },
    "code": "host.document.append({text: now + ' ' + input.note + '\\n'}); return true;",
    "grants": [{ "op": "document.append", "space": "<project Space ID>", "name": "notes.md" }],
    "tests": [{ "input": { "note": "Hello" }, "now": "2026-01-02T03:04:05.000Z", "expected": true,
      "document": { "before": "# Notes\n", "after": "# Notes\n2026-01-02T03:04:05.000Z Hello\n" } }]
  }
}
```

Input schemas support object properties of type string, number, integer or boolean, string length limits, `required` and `additionalProperties`. Provide one to eight tests. Use `read` to inspect, `test` to run samples, `share` with `to` for the destination Space ID, or `propose_delete` to flag the helper for review. `approve`, `revoke` and `delete` require the `version` from `save` or `panel.helpers`. When approving an unbound copy, include a `grant` object. Invoke the approved helper with `{"action":"call","name":"append_note","args":{"note":"Hello"}}`.

Tet uses `edit_helper` for drafts, tests, sharing and deletion proposals, `find_helper` for discovery and `call_helper` for execution. `run_skill` can offer named helpers in `helpers` only when approved with `microagents: true`. The temporary model can request one call. The home checks that it was offered and is still approved at the same version before executing it.

#### Personal integrations

To connect Gmail, Google Calendar or Google Drive, follow the [Google Workspace guide](https://nostreka.com/guides/google) to create your own OAuth client and test access.

Each entry connects one account at a remote MCP server or a built-in running in the home. The owner's clients manage entries over Connect with the `integrations` method in `personal`. Changes take effect across clients without restarting Tet. A request to Tet to connect an account opens a private setup card. The entry stays inactive until you update it or start signing in. Unfinished cards expire after 24 hours.

Send an `op` with each request.

- `list` returns the entries and their revisions, the catalog, built-in fields and browser redirect URIs. The catalog offers Gmail, Google Calendar, Google Drive, GitHub and Todoist. Google and GitHub require your own OAuth client. GitHub also accepts a token.
- `searchRegistry` takes a `query` of at least three characters and an optional `cursor`. Check the server host and publisher before adding a listing. The official MCP Registry contains unreviewed servers.
- `add` takes `source` and the matching `kind` (builtin), `catalogId` (catalog), `url` (url) or `url` and `registryName` (registry). You may supply a name, Spaces and public settings. Weather, mail and calendars expose editable fields. OneDrive (`microsoft`) has none: add it, then sign in. For mail and calendars, fill in the fields for one protocol. Use `secrets.urlEnv` for an ICS link, including any private access code. Home Assistant requires managed configuration.
- `update` takes `id`, the entry's `revision` and the changed `name`, `spaces`, `tools`, `observer`, `settings`, `secrets`, `token` or `client`. Send `base` with the `spaces`, `tools` and `observer` values the edit started from. The home then applies only the differences to the current permissions. If the same permission was changed to something else meanwhile, the current value stays, the rest is saved and the reply lists it in `conflicts`. Without `base`, the home accepts these fields only while the permissions still match `revision`. A changed connection, tracked by `connection`, always refuses the update. A `tools` value of `default` drops your own class for that tool, so its declared one applies again. On 409, reload the entry before editing again. For concurrent renames, the last write wins. Enter a remote bearer in the private `token` field and built-in credentials in `secrets`, keyed by field name. A null value clears a credential. Replies show only `set` or `missing` for each secret.
- `signIn` takes `id` and `redirectUri`. If the entry needs a client, use `update` with `client: { clientId, clientSecret }` and try again. Otherwise check the authorization host (`issuerHost`), open the returned authorization URL in the browser and pass the callback's `state`, `code`, `iss` or `error` to `completeSignIn`. The home exchanges the code and refreshes the grant. Never put passwords, tokens or codes in chat.
- `test` takes `id`. A stored credential means `connected`, a successful tool listing means `listed`, and only a successful permitted test read means `working`. A custom URL stops at `listed`. A refused credential calls for a new sign-in. Treat `toolDescriptions` from the last successful listing as untrusted text.
- `removeRule` takes `id`, `tool` and `recipient` and removes one [standing rule](#sending-mail-without-a-card), also from a managed entry. Every entry in `list` carries its `rules`.
- `disconnect` and `remove` take `id`. Both immediately cut off access and flag dependent monitors. Disconnect keeps the entry for reconnection. Remove deletes it. If a credential was stored, the reply carries `revocation` with the `provider` and a `state`: `revoked` when the provider confirmed it, `failed` when it didn't, `unsupported` when it offers no revocation, or `kept` for a token, password or link you entered, which keeps working until you revoke it there. Where Nostreka knows the provider's settings page, `url` points to it. The home keeps person entries, credentials, OAuth clients and sign-ins in `tet.sqlite` and excludes them from backups.

An operator can also set `integrations` in the private configuration. Managed entries are read-only in clients and take precedence over a personal entry with the same ID. For example, add this array to the configuration.

```json
[
  {
    "id": "forecast",
    "name": "Forecast",
    "url": "https://weather.example.org/mcp",
    "tokenEnv": "FORECAST_MCP_TOKEN",
    "spaces": ["personal"],
    "tools": { "delete_station": "off" },
    "observer": false
  },
  {
    "id": "house",
    "name": "House",
    "builtin": { "kind": "home-assistant", "url": "https://ha.example.org", "tokenEnv": "HOUSE_TOKEN",
      "observed": ["binary_sensor.front_door"] },
    "spaces": ["personal", "garden"],
    "observer": true
  }
]
```

Give each account a distinct `id`, and give the entry either a `url` or a `builtin`. A remote server uses Streamable HTTP over HTTPS or loopback. The home speaks the stateless 2026-07-28 protocol to a server that offers it through `server/discover`, and the 2025-11-25 protocol to any other. If it requires a bearer token, put the token in the service environment variable named by `tokenEnv`. A built-in names its `kind` and that kind's settings. Settings ending in `Env` name service environment variables that hold its secrets. Built-ins need no deployment of their own. The home runs them in-process, keeps each entry's state, such as change checkpoints and rotated sign-in grants, in `tet.sqlite` across restarts, and removes every secret they resolve from what reaches Tet. Tet uses an integration only in the Spaces it lists. The default is `personal`. A successful tool listing alone cannot verify account access.

Every tool has a class, which the home checks on every call:

- `read` runs whenever Tet needs it, through `read_integration`. Background checks, monitors and observers use only `read` tools.
- `act` runs at your request through `act_integration`, without a separate confirmation, for example to switch on a light.
- `confirm` runs nothing when Tet asks. The home records a pending action, bound to a digest of the exact arguments, that expires after an hour. Approving it runs exactly that call once. A declined or expired action never runs, and different arguments need a new action. Sending mail is the one exception, see [below](#sending-mail-without-a-card).
- `off` hides the tool from Tet.

A tool that advertises `readOnlyHint` is `read`, and any other tool is `confirm`. A built-in can declare a tool `act`. An entry that still has the older `readTools` list keeps its meaning: only the listed tools that advertise `readOnlyHint` are `read`, and every other tool is `off`. In either case, `tools` sets a tool's class by name. A tool of a built-in or a catalog server that doesn't advertise `readOnlyHint` can't be `read`: the home refuses that choice, and an older saved one counts as `confirm`. An entry's `writes` names these tools. For a server you added by URL or from the Registry, or an operator's `url` entry, the choice stays yours.

The home's `catalog` lists pending actions and the receipts of actions resolved in the last day as `integrationActions`, each with its summary, exact arguments, Space, status (`pending`, `running`, `done`, `failed`, `declined`, `expired`, `continued` or `unknown`) and, once resolved, the start of its result or its error. A client approves or declines one with `resolveIntegrationAction` and `{ id, approve }`, or `{ id, approve: true, always }` to add a standing rule for the recipient the action names in `always`. Before running the call, the home checks again that the integration is still enabled in the action's Space, that the tool may still act and that the integration's connection is unchanged. A token for another account in the same variable is a new connection: actions proposed under the old token never run, and the observer starts a new baseline. A second approval returns the recorded outcome without running anything. If the home restarts during the call, the outcome is unknown and the call is never retried. Tet sees the outcome in its next turn.

##### Sending mail without a card

`send_mail` waits on a card unless one of these covers the saved draft:

- **Your clear request.** Your own message to Tet asks to send this draft now and names everyone it goes to, including Cc and Bcc. A plain "yes, send it" is enough when this draft was already waiting on a card in the conversation as you wrote, and it was the only card of any kind there. The card then turns into the receipt. The home checks this, not Tet: it takes the signed words of that message, the draft's addresses and its subject with passwords and sign-in links masked, and asks Tet's model without tools. A draft without a card must have been saved before your message, or newly written by Tet in the same turn when your message asks to write and send it now. Replacing a pre-existing draft still gets a card, and one message sends at most one newly written mail per recipient without a card (including after an unknown outcome or a declined card). The text of a choice Tet offered doesn't count as your words. If anything is unclear or the check fails, you get the card.
- **A standing rule.** **Send and always to this person** on a card saves one rule for that integration, `send_mail` and that address. The card offers it when exactly one recipient has no rule. The rule covers your turns with Tet, the turns in which Tet wakes on its own, and helpers and conversations in your turns. Every recipient needs a rule, otherwise there is a card. A turn that Tet starts on its own sends without a card at most once to the same person from the same integration, also when that turn is repeated. Rules work for managed integrations too, survive a restart and are part of the home's backup.

Tet shows a mail it wrote on the card, not in the conversation. In your turns the draft waits on the card unless Tet passes `send: true`, which it does when you want the mail to go out. The flag alone sends nothing: it still takes your clear request or rules for every recipient. In a turn that Tet starts on its own, rules work without it. `send_mail` set to run directly skips the card only with `send: true`. Replacing or deleting a draft removes its card.

Both ways accept only plain ASCII addresses, compared without regard to case. Any other address always gets a card and no offer of a rule, so a lookalike letter or an invisible character can't pass for someone you allowed.

See and remove rules under **Always send without asking** in Integrations, or ask Tet. No saved form can bring a removed rule back. Removing an integration removes its rules.

`send_mail` set to **Always ask** in Integrations, or to `confirm` by name in a managed entry's `tools`, always gets a card, and `off` stays off. Leave it out of `tools` to let requests and rules apply. In a turn that Tet starts on its own, a draft needs a rule even if `send_mail` is set to run directly, and `draft_mail` and `send_mail` are the only integration changes Tet can make.

Right before sending, the home checks everything again, so a removed rule, a declined card, a newer message or a disconnected account wins. A draft goes out at most once, even if it waits on cards in two Spaces or the home was restored from a backup. If the mail server doesn't confirm, the action shows `unknown` and is never sent again. Mail sent without a card leaves an action with `receipt: { recipients, subject }`, which clients show as a quiet line. Tet gets only the outcome.

##### Questions from an integration

A 2026-07-28 server can answer a call with its own question first, as Google does before some reads and changes. When the call comes from a conversation, the home records a pending action for it with `input: { message, choices, round }`: the server's message as untrusted text, cut at 2,000 characters, and its choices as `{ value, label? }`. Approve it with `{ id, approve: true, choice }`, where `choice` is one of the offered values. The home then repeats the call once with your answer and the server's state. It keeps that state only while the action is pending and never exports it in a backup. Declining sends nothing to the server. If the server asks again, a new action replaces the answered one, which shows `continued`. A call stops after three answers. While an approved call runs, asking for the same call again is refused with 409. A call from outside a conversation, such as a background read, fails when it receives a question. A question with more than one field, a free-text field or a link to open is reported as unsupported.

Images in a result, up to four of 256 KiB each, appear in the Tet conversation as a notice from the home. Tet gets only their names and the notice's ID, which it can use to stage them onto a matter. The images open, and stage onto a matter, only from Spaces that can read the Space of the turn that showed them. Larger images, and images in background reads, are reported as omitted. Links to originals reach Tet as links.

Nostreka ships these built-ins. Write each `kind` with its settings in `builtin`:

| `kind` | Settings | Tools |
| --- | --- | --- |
| `weather` | `latitude`, `longitude`, `place` (a label), optional `imgw: { "teryt": "3024" }` with a four-digit Polish powiat code | `forecast` and `warnings` (`read`). Forecasts come from [Open-Meteo](https://open-meteo.com/) without a key, and its free API is for non-commercial use. Warnings come from [IMGW-PIB](https://danepubliczne.imgw.pl/). A failed check reports unknown coverage, never “no warnings”. With `imgw`, the warnings also offer a change feed |
| `home-assistant` | `url` (an HTTPS origin, or HTTP on a private LAN host), `tokenEnv` for a non-admin user's long-lived token, optional `guarded` entity IDs, optional `observed` entity IDs for the change feed, optional `weather: { "forecast": "weather.…", "temperature": "sensor.…", "humidity": "sensor.…" }` | `find_entities`, `read_entity`, `read_history`, `review_home` and `read_weather` (`read`). `call_service` (`act`). `call_guarded_service` (`confirm`) for locks, the alarm, gate, garage and door covers, scripts, buttons, automations, notifications, cameras, sirens, updates, the `guarded` entities and calls without a target. Domains that run code on the Home Assistant host are refused |
| `microsoft` (OneDrive) | None for an entry you add yourself. A managed entry takes `clientId`, optional `clientSecretEnv` for a confidential client, `tenant` `consumers` and optional `initialGrantEnv` to seed a refresh grant once | `search_files`, `list_files`, `file_details`, `read_file` (PDF, Word and text up to 20 MB), `copy_status` and `download_file` (`read`). `create_folder`, `copy_item`, `move_item` and `upload_file` (`act`). `delete_item` (`confirm`, to the OneDrive recycle bin). For photos, `list_folders` and `find_photos` (`read`) and `select_photo_folder` (`act`): search stays inside the selected folder and returns links to the originals and up to three previews. See [OneDrive](#onedrive) |
| `mail` | `protocol` `jmap` with `sessionUrl` (the HTTPS JMAP session resource), `tokenEnv` and optional `accountId`. Or `protocol` `imap` with an app password: `imapHost`, `imapPort` (993, or 143), `imapTls` (`tls` or `starttls`), `username`, `passwordEnv`, `smtpHost`, `smtpPort` (465, or 587), `smtpTls`, optional `smtpUsername` and `smtpPasswordEnv` (default to the IMAP ones), `address` and `name` for the sender, and optional `draftsMailbox`, `sentMailbox` and `trashMailbox` when the server doesn't mark them | `search_mail`, `read_mail`, `read_mail_thread` and `list_mail_senders` (`read`). `draft_mail`, `delete_draft`, `move_mail` and `flag_mail` (`act`; nothing is deleted permanently, a deleted draft goes to Trash). `send_mail` (`confirm`, bound to the saved draft's version, see [Sending mail without a card](#sending-mail-without-a-card); over IMAP a draft with Bcc is refused). Tet and helpers see the message with passwords and sign-in links masked. One-time codes stay readable, so they can finish a sign-in you asked for. The confirmation card shows the complete saved draft to the person approving it. Offers a change feed for new mail. With projects and a library root, `save_mail_attachment` (`confirm` by default) saves one attachment to a project in the current Space. |
| `calendar` | `protocol` `jmap` with `sessionUrl`, `tokenEnv` and optional `accountId`. Or `protocol` `caldav` with `serverUrl` (HTTPS), `username`, `passwordEnv`, optional `carddavUrl` and `email`. Or `protocol` `ics` with a read-only `url`, a `urlEnv` for a link that contains a token, or up to 20 public `calendars: [{ "url": … }]` | `list_calendars` and `list_calendar_events` (`read`), with recurring events expanded. CalDAV also offers `list_contacts` and `search_contacts` (`read`). `create_calendar_event` without guests (`act`) and `invite_calendar_guests` (`confirm`), except for ICS, which only reads. Offers a change feed for changed events |

##### Keeping an attachment

Ask Tet to save a named attachment to an existing project, for example “Save quote.pdf from the builder’s last message to Shelter”. The card identifies the file and project. The tool uses the message ID, file name and blob ID from `read_mail` and the project ID from `list_spaces`. It rechecks the message before downloading one part. The built-in accepts up to 25 MiB decoded within two minutes. JMAP needs a same-origin download URL. IMAP needs the original mailbox, UID validity and part, with a known size and supported transfer encoding. External mail tools such as the Gmail catalog entry do not provide this transfer.

The copy follows the Space’s file permissions and remains available after disconnecting mail. While the source is accessible, reading the message again on the same connection identifies the saved version. Repeating the import in that Space reuses it. To remove the copy, delete it in Files.

##### OneDrive

Add **OneDrive** under **Integrations → Built-in** and select **Connect**. You sign in to a personal Microsoft account with Nostreka's own public client, so you need no app of your own. The home keeps the grant and renews it whenever OneDrive is used. Microsoft ends it after 90 days without use. To withdraw consent at Microsoft as well, remove Nostreka at [account.live.com/consent/Manage](https://account.live.com/consent/Manage).

Every list is one page of up to 100 items and says when there is more. `version` identifies the state of a file. Saving over or deleting an item needs its current version, and a changed file is refused. Items that other people share with you open through their shortcut. Moving or deleting a shortcut leaves the original alone. The card for deleting a folder shows how many items it holds and their total size. If the folder has changed by the time you approve, nothing is deleted. The top level can't be deleted, moved or renamed. A managed entry whose grant allows only `Files.Read` keeps its read tools, and the others ask for a new sign-in.

File contents don't pass through the home. In the owner's turns, an agent on a work host moves them itself:

```sh
nostreka-ai onedrive get <id> [-o <path>] [--force]
nostreka-ai onedrive put <file> --folder <id|root> [--name <name>]
nostreka-ai onedrive put <file> --replace <id> --version <version>
```

- The command asks the home for a short-lived address through the private bridge (`POST /integrations/transfer`). The home checks the Space and the tool's class: `download_file` for `get`, `upload_file` for `put`. The command never prints the address. Called as ordinary tools, both only return these instructions. A tool set to **Ask first** refuses transfers.
- Contents go only to and from Microsoft's own content hosts over HTTPS.
- Run the same command again to continue an interrupted transfer. An upload continues for as long as Microsoft keeps its session, and only with exactly the same contents: `put` reads the file once to fingerprint it and compares every part before sending it. While the home is offline, a running transfer continues and waits up to five minutes when it needs the home.
- `get` on a folder downloads up to four files at a time, after checking for free space, and stops when the disk is full or read-only. It skips shortcuts to shared items and files that are already there with the same size and time. A local file that differs stays. `--force` downloads and overwrites everything. The folder you name may be a link, but nothing is saved through links inside it. The top level of OneDrive is refused, so choose a folder.
- For `--replace`, the version is checked at the start and again right before the last part of up to 320 KiB, which publishes the file. If someone else saved the file by then, nothing is saved over it and your local file stays as it is. No way to make that last step conditional is known to work on personal accounts, so the home looks in the version history afterwards. If another save fell into that moment, the command says so and exits with 2. Both versions are then in the history.
- The command exits with 0 when everything was saved, 1 on an error or when part of a folder failed, and 2 when something had changed or was already there, in OneDrive or locally.
- With several OneDrive accounts in one Space, choose one with `--integration <id>`.
- Disconnecting stops the next request. A transfer that already has an address can finish.

Nostreka's client is the constant `CLIENT_ID` in `tet/integration-microsoft.mjs`. Its registration in Microsoft Entra allows **personal accounts only** and lists `https://nostreka.com/oauth/callback` and `https://ai.nos.re/app/` under the platform **Mobile and desktop applications**, where a sign-in needs no secret. Under **Single-page application**, sign-ins would end after 24 hours. Its delegated permissions are `Files.ReadWrite`, `offline_access` and `openid`. A managed entry can use the same app as a confidential client with `clientSecretEnv`. The home sends the secret only for that entry's grant.

Enable `observer` only for a trusted source that offers read-only `change_token` and `read_changes`. This authorizes reading its change feed separately from the interactive tool list. The first check saves a baseline. Subsequent checks normally run every two hours. Failed reads leave the previous checkpoint in place. The home checks access again before returning a finding to the same conversation.

#### Tasks and Space documents

Nostreka AI bundles [Nostreka Tasks](https://github.com/nostreka/tasks) (`ntsk`), and `nostreka-ai install` and `nostreka-ai setup` link `~/.local/bin/ntsk` beside `~/.local/bin/nostreka-ai`. Every Tet home supervises its own `ntsk` daemon on loopback with a per-run random bearer, telemetry off, and its SQLite ledger at `<tet-dir>/tasks/tasks.db` (`$NOSTREKA_HOME/userdata/secrets/tet/tasks/tasks.db` for a local home). On shutdown the home stops the daemon cleanly before releasing its lock so stopped backups see a checkpointed database.

On startup, on project mutations through `/tasks/`, and every minute, the home discovers active projects directly from its daemon's HTTP API. Each active project becomes a Space (`kata-<project uid>`) with both visibility switches on initially. When the ledger has no projects, existing Spaces, documents and threads stay as they are. The owner's devices, including those with Tet access through Connect, read tasks and can accept a specific closure proposal. Tet's agents stay read-only and have no task write tools.

Select **Spaces** in the sidebar to open the page of all Spaces, or the name of a Space above its threads or above a conversation to open that one. The names at the top switch between them and keep the part of the page you are on, such as **PRs**. **Manage Spaces** is behind the three dots. In the browser you can also type the name in the address bar of a new tab. There, Spaces, tasks, documents and Settings open in place of the page in front and stay out of the list of tabs. The address shows where you are, and Back returns through them to that page. Hold Cmd (Ctrl on Linux) while you click to open one in a tab of its own.

The page starts with a field for a new thread. **Your turn** is one queue of questions from threads, then tasks that need your decision or acceptance. An agent offers answers and recommends the first. Select one, or press its number, and the next question comes up. A note you type goes along with it, and you can also answer in your own words. The answer leaves after 8 seconds, so **Undo** can still take it back. The next answer, another page or closing this one sends it at once. What cannot be answered here, such as an approval or a page to take over, opens where it waits. **Agents at work** says what each running thread is doing. Below it are the open threads of the Space, and on the page of all Spaces the finished ones you have not read. The check mark closes a thread, with undo. All Spaces then has a line for each one with its caretaker, whose settings open right there, and its tasks. A Space goes on with its caretaker, releases, documents and projects. The page of a project, opened from its Space, keeps only its own tasks and documents. Both read from the home's ledger on open and every minute, up to 100 open and 100 ready tasks and five recent closures from the last 30 days for each project. A home from before this page shows the threads, projects and files, and asks you to update it. With `SESZAT_THREAD_ID` set, `ntsk` records the thread in `seszat.threads` on claim, comment and close. When a thread has one current caretaker assignment or successful claim, the home adds new work to that open plan in the same project. A task created with `--blocked-by` stays separate unless the agent specifies `--parent`, because its prerequisites may depend on the plan closing first. An explicit parent wins. A comment alone, ambiguous work, a paused plan, **Only with me** or a plan handed over to agents leaves new work separate. The claim request needs `X-Seszat-Thread-Id`. Maintenance updates, scheduled runs, repairs from reports and tasks created for pull requests start handed over to agents. Select a linked conversation under a task to open it. A thread with linked tasks shows one **Tasks** row per project Space under it, in the browser when expanded and on the web when selected, counting the open ones. The row lists only the tasks that the thread and its subagents touched, open first. The home refreshes links every minute for up to 100 linked tasks globally (or up to 100 open and 100 closed per project once the global list fills). Task details read the current links directly from the ledger.

A Space with projects can have a **Caretaker**, switched on its page. **Looks after** passes your decision to the thread that asked, or starts one if you closed it, resumes work that stopped, checks what looks done, goes through old tasks and closes the ones that lost their point, and releases merged changes together. Of new tasks it starts only the ones first in line. **Gets on with it** also takes the next tasks from the list and [repairs small problems from reports](#repairs-from-reports). It hands the work to ordinary threads, at most three at a time in a Space unless you choose another number there, up to ten. A lower number lets the threads that already run finish. They stay off your list of threads. The page of the Space shows them under **Agents at work** while they run, and a thread you write in moves to your list. Checks can start on the next round in groups of up to five tasks per thread. While another group runs, smaller groups can wait up to an hour to fill up. A wait with a `wakeAt` time becomes eligible as soon as that time arrives, subject to the same thread limit. A wait for another task ends as soon as that one is done, when it is linked as its blocker. Other waits are revisited after a day of inactivity. When the work on a task keeps stopping, what happens next depends on the daily report. Without it, the task asks you what to do. A task set to **Only with me** always asks. With the report, and on every task you handed over, the caretaker tries again after 1, 2, 4 and 8 days, each time in another way. Then one agent looks for the cause. It repairs it, closes the task when it is done, outdated, a duplicate or truly impossible, or writes down what stands in the way. From then on the task comes back when that changes or at the time the agent named, at most every 8 days, and otherwise after 30 days. The count ends when the task closes or you answer. The report also takes the place of the question when three tries to review a pull request fail, and when a closed thread can no longer repair its own. A review you stopped still asks. A blocker whose pull requests are all released and that only waits for you to accept it no longer holds up what builds on it. If you want to see it first, set **You accept** on it. A long conversation holds only the tasks that its current turn works on. A thread that has ended its turn and only left a command running in the background gives its place and its tasks back after an hour. When a restart of the computer holds a message of the caretaker back, another thread takes the work over after ten minutes. A task set to **Only with me** under **How we work on it** stays out of all this, together with everything under it. Agents work on it in a conversation with you. When finished work leaves you a decision on such a task, the agent that finished it puts the question there, so it comes up under **Your turn**. Your answer goes to your conversation about the task. When there has been none, the caretaker starts a thread that does what you answered and nothing beyond it. A task you hand over with `nostreka.involve` set to `trust` is the opposite, again together with everything under it: agents see it through and decide for themselves. They come back only when something that worked is broken and they cannot repair it, when nothing gets around money, the only copy of data, a message in your name, access for an outsider or the risk that you lose access, or when it takes your own hands.

For a background schedule that reuses a thread, add a line of its own to the prompt, `Recovery project: my-project` (or `Projekt naprawy: my-project` for Polish). Choose a Tasks project in the thread’s Space. When a scheduled run misses its time, fails to start or fails after its automatic resumes, the home hands the caretaker a task to check what finished and do only the rest. If that project or caretaker is unavailable, the thread comes back to the list. Stopping a run yourself creates no task. For work left unfinished in a successful turn, tell the agent in the prompt how to check each item and hand over the rest. Both the home and the work host need support for scheduled failures.

While the caretaker is on, agents may put a question on a task of that Space only for a reason, which they write as `reason` beside `decide` in `nostreka.now`. `product` is a choice you would notice in daily use, with one sentence in `notice` on what you would notice. `reserved` means that nothing gets around what always waits for you, `hands` that only you can do it in the real world, and `broken` that something broke and they cannot repair it. Where your setting for agents tells them to ask, `level` counts too. The home refuses any other question and tells the agent to decide and write down what it chose. It does not judge whether a reason is true, but every reason stays in the history of the task. On a task you handed over, `product` and `level` do not count. A task set to **You decide** or **Only with me**, with everything under it, takes questions without a reason. Only your own answer in Nostreka marks a task as decided. With the caretaker off nothing of this is checked, except on tasks you handed over.

#### Repairs from reports

With **Gets on with it**, a confirmed problem from **Reports** can become a task by itself, handed over to the agents (`nostreka.involve` is `trust`) and created in an agent's name. The agent that checked the report has to say that nothing about it needs you, and which project it belongs to. A Space whose level of autonomy says to wait when something breaks, such as **cautious**, gets no such tasks, and neither do the other modes. There the reports stay as they are, and you can still make a task from one.

- It begins with dead links (`link`), outdated instructions (`instruction`) and faults in the tools of agents (`tool`). Any other small fault (`other`) joins after ten finished repairs in a row that you did not undo. Undoing one starts the count again.
- One cause has one repair at a time. When the problem is confirmed again after its repair, the next task names the earlier tries and asks for another way.
- Such a repair leads to no further tasks. The home refuses them, and the agent notes what else it finds as a report. It leaves ideas, concepts, research and the meaning of decisions alone.
- **Undo the repair** on a finished one gives an agent the task to remove only what the repair changed. Later edits stay, and where one touches the same passage the current text stays too. The problem is not repaired by itself again until a new report confirms it.

How much the caretaker's threads and all other agents decide without you is one setting of the home, `autonomySettings`. Only you can read or change it. It has three levels. With **balanced**, the default, agents change configuration and restart services themselves, repair what breaks and close checked tasks, but ask about access and before they roll a change back. With **cautious** they ask before any of this and leave every finished task for you to accept. With **high** they also change access of your own people, computers and services, and roll back when a repair runs into trouble and no data is lost. You can change single choices, and give a Space with its projects another level. At every level they ask before they spend money, delete the only copy of data, write to somebody in your name, give an outsider access, risk that you lose access, read or move someone else's private content, do what your own rules reserve for you, or make a larger change of look or behavior that nobody settled.

The home writes one rule from this, `agent-autonomy`, and sends it to agents at work together with your Rules & Skills, so it also reaches a paired computer and stays there while the computer is offline. Tet does not get it. Your own rules go before it, and a rule of yours with the same name replaces it. It names a Space with another level only if agents in every Space may see that Space. In any other case an agent learns the level of its own Space from `list_spaces`. A change applies from the next turn, and the caretaker puts the level of the Space in the message that opens its next thread. These are instructions to agents. What they may do on a computer is a separate setting there.

**Review agents’ pull requests** in the same place works whatever the caretaker's mode. It is off at first, because it uses your model limits. An agent that has finished and tested a change hands its pull request over with `hand_over_pull_request`. The agent continues any work you already requested in that thread that can proceed without the result, even within the same task. When no such work remains, it ends its turn. A fresh thread reads the pull request, changes nothing and records a verdict with `record_review` for exactly that commit. New commits need a new one. Real faults go back to the author’s thread. A good change waits under **Your turn**, ready for you to merge. Reviews go before other work, and one of them may start above the number of threads you chose. When a thread is closed and leaves open pull requests that nobody handed over, they become one task. With the caretaker on, an agent hands over what is finished, closes what was replaced and asks you only about those left for you to choose from. With it off, the task asks you.

To follow a GitHub release, open **Act on pull requests for me** in the Space settings. Add the repository, computer, account and target branch. You can turn every switch off to follow a manual merge. Choose **Track the release**, then an earlier successful run on that branch, the publishing step and the file it uploaded to GitHub Releases. This applies to new handovers. Remove the setup there to stop tracking it, even while the computer is offline.

Nostreka checks that the file came from the selected step and that its source contains the merge. A green check alone proves neither. Choose a GitHub environment too if you want to wait for GitHub to report a successful deployment there. That report is separate from publication and does not test the behavior of the running service.

Leave **Start this workflow after each merge** off for a workflow that runs by itself. To let Nostreka request a run, choose the workflow inputs for that branch. Keep secrets in GitHub, out of these fields. If GitHub does not confirm the request and Nostreka cannot find the run, check Actions before starting anything manually. Nostreka will not repeat the request.

A tool of your own can merge instead. When it hands over, it writes `nostreka.pulls` on the task, a map from the link of the pull request to `{ head, thread, at, merges }`, with its own name in `merges`. When it runs in a conversation, it can also announce itself at once with `nostreka-ai pulls hand-over <link> --head <commit> --task <project#ref> --merges <its name>`, before it has written on the task. From then on it alone takes the pull request further, also when its author had handed it over for a review before. A verdict for the same commit stays valid. Then it waits until `nostreka.reviews` has a verdict for the same `head`: `ok`, `faults` with `text`, `skipped` where reviews are off, or `unavailable` after three tries. `started` means that somebody reads it. The tool keeps `nostreka.now` current, tells the author about faults and removes its entry after the merge.

On single-computer local installs (not `--host-only` or `--tet-only`), owner Seszat turns and their same-owner delegated subagents automatically receive `NTSK_SERVER`, `NTSK_AUTH_TOKEN`, `NTSK_AUTHOR` and `NTSK_TELEMETRY_ENABLED=0` pointed at a private loopback allowlisted `/tasks/` proxy on the local home, so agents use `ntsk` with no manual setup. Paired `--host-only` hosts with the owner-approved host-sync grant (*Sync Rules, Skills and Tasks with Tet home*) run the same private loopback proxy locally at `$NOSTREKA_HOME/userdata/secrets/tasks-bridge.json` (mode `0600`) and forward allowlisted `/api/v1/*` requests over the encrypted Connect sync channel to the Tet home, failing closed (`503` while offline or connection refused once the idle bridge exits, and `401` when revoked) with no static token; managed `--host-only` Seszat turns read `tasks-bridge.json` automatically via `NOSTREKA_LOCAL_TASKS_FILE` (external `--seszat` installations write the same descriptor for `ntsk` or an externally configured `NOSTREKA_LOCAL_TASKS_FILE`). Right after a host start, an eligible turn waits up to five seconds for the descriptor. If it comes later, a following turn picks the variables up, once the session has no background work left to interrupt. Guest, shared, linked-sender, Tet application and remote work turns never receive these variables. Canonical in-app task links use `nostreka://task/<uid>` (and legacy `https://work.nostreka.dev/kata?issue=<uid>` links also open directly in the task's Space tab). In a message such a link shows how the task stands now. A task you said to get done, or one on hold, can be paused or resumed right there.

Every Space, including Personal, has a folder. On the page of a Space or a project choose **Files**, or **Files** beside the title of a conversation. They start with what changed last: files in all folders, versions saved from conversations and recent documents of the projects inside. Search covers names, paths and earlier names. Projects and folders are listed separately above, and inside a folder the field filters only that folder. A file opens beside the list, or over it on a narrow page, and closing it returns to the same place. Open it on the full page to edit it.

Drop files or folders here, use **Upload** to pick files or **+** to create a folder or text file or upload a folder. Use **⋯** on a file to download, rename, move or delete it, or select several files to move or download them. **Shift** selects a range and **Ctrl+A** (**Command+A** on a Mac) everything listed. Drag files onto a folder or a step of the path to move them there. A move or a download of several files tells which ones did not work and why, tries only those again, never replaces a file that is already there, and a move can be undone. The desktop browser asks once for the folder to save them in. The buttons beside the order switch between a list, a compact list and thumbnails, and each device remembers its choice. A thumbnail comes from the first 128 KB of a photo. Other pictures are read whole up to 8 MB, and cloud-only files keep their icon. **⋯** beside **+** has the public links, the deleted texts and where the files are kept. A computer with an older version lists only the files outside subfolders, and the page says so. Files in an archived Space work the same way.

Markdown and HTML links resolve relative to the document inside the Space, including `[Plan](sub/plan.pdf)` and `<img src="../diagram.svg">`. HTML opens in a sandbox with a **Source** view. Plain text, images, PDF and Word text previews are available up to 16 MiB. Use **Download** for larger files or cloud-only items. Browsing leaves cloud placeholders untouched. Sync copies marked `-safeBackup-` appear separately with **Compare** and **Delete**. Use **Undo** after deleting a local text file up to 10 MiB. For folders, binaries and other files, recovery depends on your cloud recycle bin or backup.

Search and `ask_memory` use the current revisions and respect both Space switches. Space files live in ordinary readable folders under `<tet-dir>/spaces/<folderName>/` (or host-locally approved roots declared in `0600` `<tet-dir>/storage-roots.json` or `storageRoots` in `tet/config.json`; for Linux fstab-style mounted volumes, set `mountPath` and a same-filesystem `stagingDir` so unmounted roots are rejected before pinning or writing), while `tet.sqlite`, `tasks/tasks.db`, frozen conversation proofs, `space-undo/` and `space-archive/` stay inside `<tet-dir>`. See [Back up and restore a Tet home](#back-up-and-restore-a-tet-home) before making these folders the only copy.

To run a dedicated Space storage host on a NAS or bulk server with no Seszat or AI providers, write host-approved roots to `0600` `$NOSTREKA_HOME/userdata/secrets/storage.json` (`{ "name": "...", "storageRoots": [...] }`), run `nostreka-ai setup --role storage` (or `nostreka-ai serve --storage-only`), and pair it via `nostreka-ai connect pair --origin https://<connect> --storage`. Clients and the Tet home then stream Space file bytes directly 1-hop over E2EE Connect `"storage"` channels while keeping private after-image text undo inside `$NOSTREKA_HOME/userdata/secrets/storage/`.

Tet can read these two grants and managed integration credentials from private files. In the service environment, prefix the variable name with `NOSTREKA_TET_FILE_` and set it to an absolute path. For example, `NOSTREKA_TET_FILE_NOSTREKA_TASKS_TOKEN=/run/user/1000/work/tasks` supplies the Tasks grant. For an integration with `tokenEnv` set to `MAIL_TOKEN`, use `NOSTREKA_TET_FILE_MAIL_TOKEN`. Leave the original variable unset. Use a regular file owned by the service user, mode 0600, with one value and an optional final newline. Restart Tet after rotation. Only Tet loads the value. Other processes running as the same user can still read the file.

To give trusted workers access to the home's ledger over the home listener, set `NOSTREKA_TASKS_TOKEN` on the Tet home to a separate random bearer (32–128 URL-safe letters, digits, underscores or hyphens, distinct from device, host and document tokens). Point the worker's `ntsk` CLI at `NTSK_SERVER=https://<home>/tasks` with `NTSK_AUTH_TOKEN` set to that bearer and `NTSK_AUTHOR` set to the actor name. Use HTTPS beyond loopback. Leave `NOSTREKA_TASKS_TOKEN` unset to disable `/tasks/`. The proxy enforces request and response size and timeout bounds, allows only ordinary ledger routes (projects, issues, leases, comments, links, labels, ready, search, metadata, digest, close/audit and events), and rejects daemon token administration, web session, federation, external connector/bridge, issue-sync, bulk import, purge, author-rewrite and debug routes. Device and document grants cannot use `/tasks/`.

To give coding agents token-free access to Space files across permitted Spaces (excluding `.partial` and `*-safeBackup-*` conflict files by default), use `nostreka-ai files` (`spaces`, `list`, `stat`, `get`, `put --base-revision`, `mkdir`, `mv`, `rm`, `link`, `links`, `unlink`). On single-computer and paired `--host-only` hosts, it uses the host's private loopback bridge (`tasks-local.json` / `tasks-bridge.json`) to resolve Space visibility and bindings from the Tet home and stream files of any size directly 1-hop to/from dedicated `"storage"` hosts (or up to 10 MiB over the sync channel when a paired host accesses a Space stored on the Tet home itself), failing closed (`503` offline, `401` revoked). Per-thread `seesOthers` / `visibleToOthers` scoping via `SESZAT_THREAD_ID` is cooperative visibility scoping for agents running as the same OS user, not a multi-tenant isolation boundary between processes that share the bridge bearer.

### Where plans and tasks come from

A plan can name the idea it comes from, and a task its plan or idea. Open the document to see its source and every document and task that came from it, also closed ones and ones in other projects. A task shows its source, and the version that was used when the document has changed since. The original is never changed. What the current Space may not see is only said to be unavailable.

Agents name the source as `<space>/<path>` or `<space>/<itemId>`: with `source` in `write_document`, or with `ntsk create --meta nostreka.source=… --meta nostreka.sourceRevision=…`. The home checks that the calling thread may see the document and that the revision belongs to it. A wrong source is refused before anything is saved. When a thread has read or saved documents in the last 14 days, other than `decisions.md`, creating a task or a text document without a source is refused too, and the answer names those documents. `none` creates it without a source. Recognizing the thread of a task needs an `ntsk` that sends `X-Seszat-Thread-Id`. Without a revision the link keeps the version the thread read last, or the current one if it read none. When the storage of a document the thread worked from doesn't answer, a source or `none` is still needed. With an `Idempotency-Key`, name the revision as well.

The ledger keeps the source of a task in its metadata. The source of a document is in `tet.sqlite`. Both use the document's `itemId`, so they follow renames and moves made through Nostreka. A home restored from a backup gives the files it stores itself new IDs, which ends the links to them.

### Let the home start release jobs on this computer

A Tet home can ask a computer for a release job by its name. The computer decides which names exist and what they do. The home sends only the name, an ID and inputs, and gets back a state and a result. Commands, signing keys and credentials stay on the computer.

As the user of the host, write `$NOSTREKA_HOME/userdata/secrets/release-jobs.json` with mode 0600:

```json
{ "command": ["/usr/bin/python3", "/home/me/release/jobs.py"], "jobs": ["app", "website"] }
```

- `command run` gets `{"id":"<UUID>","job":"app",…inputs}` as JSON on standard input. It checks the inputs itself.
- `command show <UUID>` prints JSON with the `id`, `job` and `input` (the inputs as an object) of the request, its `state` (`running`, `done`, `later` or `held`) and optionally `reason` and an object `result`. It fails for an ID it doesn't know. An answer for another request counts as a conflict. The home sees only `state`, `reason` and `result`.
- The same ID must never repeat finished work, must go on after an interruption, and must be refused while it is at work. Save the state before you start and exit nonzero when you refuse a request.
- A job runs outside the channel that asked for it, so a lost connection doesn't stop it. A restart of the `nostreka-ai` service can. To let a long job outlive it, have the command start a unit with `systemd-run --user`.

The file is read for each request, so a name you remove is refused at once. A new name reaches the home with the next connection. A file that is writable by others or belongs to another user allows nothing. Only a Tet home of the computer's owner can ask.

Listing a name allows nothing yet. The owner also agrees to each job for one Space and one computer, and the computer asks the home about this consent right before it starts. For a single job the home's `delivery` request takes `job` with `allow`, `revoke`, `run` or `outcome`. The apps have a switch for the timetable below.

### Let your own tool merge and release

Nostreka merges on GitHub by itself. For another forge, or releases that only your own scripts know, the same command can answer for whole groups of repositories. The home keeps the queue, the review, the order of dependent changes, the timetable and the messages to agents. The command only answers one question or carries out one action. Add to `release-jobs.json`:

```json
{ "command": ["/home/me/release/tool"], "jobs": ["train", "promote"],
  "pulls": ["git.example/*", "github.com/me/app"],
  "timetable": [{ "job": "train", "zone": "Europe/Warsaw", "hours": [0, 6, 12, 18] }],
  "project": "app" }
```

- `pulls` names repositories, or everything below a path with `/*`. They appear under **Act on pull requests for me** in the settings of a Space. Your tool then takes the place of GitHub for them. A repository that you also added by its own name follows that entry.
- `timetable` starts a job at these hours. With `"daily": true` it is done for the day after its first success, and until then it is tried at each hour. A home that was off starts the latest hour it missed, once. **Start releases on schedule** allows it and pauses it. One job at a time runs on a computer. A job that ends as `held` becomes a task in `project`, or in another project of the Space that allowed it, once for each first line of its `reason`.

`command pull` gets one JSON object on standard input, prints one and exits nonzero when it cannot tell. `repository`, `number`, `head` and `base` name the pull request.

| `ask` | Answer |
|---|---|
| `target` | `account`, `accountId`, `base` and `branches` |
| `state` | `state` (`open`, `merged`, `closed`), `draft`, `head`, `branch`, `mergeability`, `mergedAt`, `fork`, `approvals`, `checks`, and `hold` while a release needs the branch to stay as it is. With `base`: also `base` with `state`, `headSha`, `headParents`, `baseBranch`, `baseSha`, `mergeCommitSha`, `mergeState`, `mergeQueue`, `baseChecks`, `mergeChecks`, and in `overlap` the files that both sides changed (`since` a commit, when given), with `overlapComplete` |
| `merge`, `update`, `retry` | Any object. Merge only this `head`, bring `base` into the branch, or run the check `checkUrl` again, and fail when the signed-in account is not `accountId`. The home reads the state afterwards and never repeats an action whose answer got lost |
| `release` | For the merged commit `merge`: `state` is `none`, `superseded` or `tracked` with `destinations` (`place`, `kind`, `confirmed`, `sha`, `version`). `job` names the timetable job that carries it, `promote` lists inputs for the job `promote`, and `stuck` says in words for the author why it does not get there. `agent` says that an agent releases this repository |

A check has `name`, `url` and `status` (`pending`, `success`, `failure`, `cancelled`, `skipped`). Report a check that has to come but has not started as `pending`, or the change is merged without it.

Agents use `nostreka-ai pulls` for the rest: `--now` for a release right after the merge, `--skip-review` for a change that a fresh agent has read already, `cancel`, `list` and `release`.

### Links to files for other people

In the files of a Space, choose **Share by public link** on a file or **Receive files by public link** on a folder. Anyone who has the link can open it in an ordinary browser without an account. A download link gives that one file, in its current version. A link for receiving files only adds new ones. The sender sees neither the folder nor its name, and a file whose name is taken gets a new name. **Public links** in the menu beside **+** lists the active ones and withdraws them at once, which also ends transfers in progress. Agents use `nostreka-ai files link`, `links` and `unlink` within the Spaces they can reach.

A link lasts 7 days unless you choose between 1 hour and 30 days. Received files can have up to 2 GiB each and 10 GiB per link, and always leave 1 GiB free on the disk. The computer that keeps the files serves the link, so it has to be on and connected to Nostreka Connect. The files travel encrypted between that computer and the guest's browser. Connect cannot read them. When the two connect directly, each can see the other's network address. Turn off STUN in Fleet to avoid that outside your network. Through the relay, guests can use at most half of your daily allowance.

Links keep working when you archive a Space, and you can still withdraw them there. Deleting the Space ends them. If the computer with its files is off at that moment, they end at their deadline. A home restored from a backup starts without any.

`nostreka-ai mcp` (also started by `nostreka-ai files mcp`) is the stdio `nostreka` MCP server for those agents. On those hosts, Seszat starts it for owner turns and same-owner subagents with no setup. A thread can switch it off in its tool settings. Guest, shared, linked-sender, Tet application and remote work threads never get it. If you configured a server named `nostreka` yourself, Seszat uses yours instead. The server reaches the home through the same bridge, and its tool list never changes:

- `list_documents`, `read_document` and `write_document` handle text and small files up to 4 MiB in permitted Spaces, with the same scoping as `nostreka-ai files`. `write_document` takes `source` and `sourceRevisionId` for the document this one comes from, see [Where plans and tasks come from](#where-plans-and-tasks-come-from).
- `list_spaces({ includeArchived? })` returns the Spaces visible to the calling thread and the projects inside them, with their `description` and `archived` state. `autonomy` says what agents decide themselves in the calling thread's Space when it has a level of its own. A project also has its `space`, `project`, `repositories`, `openTasks` and `lastTaskActivity`.
- `lookup_context({ scope?, query?, ids?, cursor? })` reads decisions and their exceptions for Tet and owner threads. Omit the scope to start in the conversation’s Space. Set `scope.space` for just the Space or `scope.projects` to include named projects and their shared decisions. A query searches all allowed entries and current topics by words and links. Plans with active tasks are labelled separately from decisions. `scope.documents` can name current Markdown files by Space ID or project name and path even without a topic index. Reuse the scope with `index.cursor` for more titles, `ids` for selected entries or `cursor` for more text. Refresh stale references after a move or edit. A partial response means a source could not be checked. Each entry that was read has a `link` to it in that version, for the answer to cite. After the person chooses **Stop checking decisions here**, the answer is `off` for the conversation and its subagents. `scope.documents` without `query` or `ids` still reads a document that the person names.
- `space_status({ space?, everywhere?, offset? })` tells how the work of a Space or a project stands: its matters, what waits for you, what agents do, what waits and for what, what is paused, which tasks set to **Only with me** could go on or wait for a check (`forPersonToLead`), what closed in the last day, its open threads and its caretaker. The home puts it together from the ledger and the list of threads, without a model. Each section shows up to 30 open tasks. Longer queues include counts by stage and a `nextOffset` to pass as `offset` for the next page. It names the computers it could not reach. Without `space` it is the Space of the calling thread. `cases` lists the open tasks with parts, each with the count of finished parts and its `summary`, which agents keep in `nostreka.summary` as `{ works, next, holds, at }`. Parts that changed after `at` are in `changed`. `everywhere` returns only the matters and what waits for you, from all Spaces the caller may see.
- `space_report({ space?, since?, until? })` tells what the work in a Space or project brought in a period of up to 31 days, by default the last seven, and what it took. It counts finished tasks and how each was confirmed, work that came back and why, agent hours and model tokens for execution, review and coordination, the costliest tasks, and results by day beside the caretaker's settings. A thread or pull request on several tasks counts once in the totals. `coverage` names what was not recorded. The home puts it together from the ledger and the turns of the threads, without a model.
- `edit_space({ space, name?, description?, archived?, moveTo? })` changes one Space or project, or creates a Space when `space` is `null`. `moveTo` names the Space that should hold a project. A project follows the two switches of its Space. Renaming a project renames its Tasks project. An archived Space leaves everyday lists, while its files stay available by name, its Tasks projects stay active, its reminders and watches keep running, and threads there go on without restoring it.
- `report_friction({ symptom, impact, location? })` notes a difficulty the agent met beside its work, also without a task and when the caretaker is off. The home takes the thread, its Space and a task it already works on from the call, so the agent cannot name them. The same report repeated by one thread counts once. You can read and delete the notes under **Reports** in the Space. Saving one starts no work, changes no task and notifies nobody, and the agent only learns whether it was saved. Tet has the same tool while it answers you. An older home refuses it, and the agent goes on with its work.
  `nostreka-ai reports next` gives an agent up to five of the oldest reports in its Space that have no assessment yet, from one project or from the Space itself, with similar earlier ones and their results. `nostreka-ai reports assess <id>` saves one result: `confirmed` with a proposed repair, `handled` with the open task that repairs it, `gone`, `expected` or `unproven` with what is missing. With `--repair <kind> --project <name>` a confirmed result also says that agents may [repair it without you](#repairs-from-reports). Neither command changes a report or a task. A report whose task is paused or kept to you is left out. A result is kept until you delete its report. A later report of the same problem can bring a newer one. When a report or task that a result rests on is deleted or hidden, the result disappears too and the report can be assessed again.
- `share_news({ task, works, now?, next })` hands Tet news that you wait for: something works and is checked, is late or has changed its plan. The home checks that the thread leads the matter or works on the task, and adds the link. While the conversation in `nostreka.caseOwner` is open, only that one can send it. Each piece has its own `id`. Tet tells all that wait in one message outside quiet hours and can leave one out only when it records how you already know it. If Tet has not told it within a day, not counting quiet hours, the home sends the agent's text under the name of the matter. When background work is off or Personal cannot see the Space, also later, the news goes back to the agent's conversation, which then appears in your list (`returned`). `{ withdraw: id }` takes back a piece that has not been told. What you answer in Tet's conversation reaches the matter word for word.
- `hand_over_pull_request({ pull, head, base?, task?, title?, after?, back? })` hands a finished pull request over for a review. Give the full commit hash for `head` and, when known, the checked `base`. Optional `after` lists prerequisite pull requests (`{ pull, place?, kind? }`) that must be freshly confirmed before merge (checked for cycles; omitted on retry keeps earlier ones, `[]` clears). Optional `back` (`{ when, places?, why }`) asks Nostreka to return to this thread once the change reaches `merged`, `published`, `installed`, `deployed`, or `live` (or falls back to a priority-0 task if the thread is gone). A retry keeps the original author and the same review. A pull request already handled elsewhere stays there, and the answer names its `owner`. If the calling conversation sees the project, it also names the tasks. Without a task, `title` creates one in the project of the repository, and the project if there is none. The answer says whether somebody reviews it and what the agent does next.
  `nostreka-ai pulls hand-over` does the same in a terminal, and `nostreka-ai pulls status <link>` tells who takes a pull request further.
- `record_review({ pull, head, verdict, text? })` records `ok` or `faults` for that commit. The thread that handed it over is refused.
- `move_to_space({ to, thread?, item?, preview?, plan? })` moves one thread, with its history and attachments, or one saved item, with all its versions. Without `thread` and `item` it moves the calling thread. `item` names its present Space as `{ space, name }`. The calling conversation must see both Spaces. Either can be archived, and stays so. A Tet conversation or another thread that is still working is refused, and several items with one name are refused with their IDs. `preview: true` moves nothing and returns who would gain access (Spaces that the conversation cannot see only as a count), what the thread would lose and a `plan`, which a later call can pass to move only if that is still true.
- `read_model_policy()` returns the Fleet `ModelRoutingPolicy` with its `revision`, whether each computer follows it, and the models and option values available now.
- `edit_model_policy({ expectedRevision, policy })` replaces that policy and syncs it to the computers. It refuses a stale revision, and models or options missing from the live catalog.
- `find_integration_tools({ query?, integration? })` searches the integrations enabled in the calling thread's Space, and those in Personal while that Space sees it, and returns up to 20 tools, each with its `integration`, `name`, `class`, `description` and `inputSchema`.
- `call_integration({ integration, tool, args })` calls one of them. A `read` or `act` tool runs at once. A `confirm` tool runs nothing and returns `{ status: "pending", actionId, summary, expiresAt }`, and so does a call the integration itself asks you about. The action waits in the catalog's `integrationActions`, with the calling thread as `origin: { environmentId, threadId }`, until you approve or decline it. Mail to people you have [standing rules](#sending-mail-without-a-card) for goes out at once and returns its outcome.

The Space, model policy and integration tools work only in turns that carry the bridge in their own environment (`NTSK_SERVER` and `NTSK_AUTH_TOKEN`): owner turns and same-owner subagents. Claude's stdio MCP servers inherit these variables, and Seszat passes them to Codex's. In any other turn these tools return a refusal. The server Seszat starts uses only these variables for every tool, so a turn without them, such as a message from a linked sender, gets refusals. Started by hand, its document tools also fall back to the bridge files. The bridge forwards `POST /integrations/find`, `POST /integrations/call` and `POST /integrations/transfer` to the home (over the sync grant on a paired host). The home resolves the thread's Space from `SESZAT_THREAD_ID` as it does for documents, checks the Space and the tool class on every call, and applies the same redaction and limits as for Tet. Images are omitted with a note, and credentials never leave the home.

To give external workers access to project Space documents over the home listener without a paired loopback bridge, set `NOSTREKA_DOCUMENTS_MCP_TOKEN` on the Tet home to a separate random bearer (32–128 URL-safe letters, digits, underscores or hyphens, distinct from device, host and tasks tokens). That token grants read and write access to every active project Space on the home, including Spaces whose **visible to other Spaces** switch is off. A project in the archive is out of its reach until you restore it. Point the worker at Streamable HTTP `https://<home>/mcp` with `Authorization: Bearer <token>`. Leave `NOSTREKA_DOCUMENTS_MCP_TOKEN` unset to disable `/mcp` on the home listener. Device and tasks grants cannot use `/mcp`.

- `list_documents({ space })` lists names, revision IDs and stable `itemId`s (when provided by storage). Use the exact Tasks project name for `space`.
- `read_document({ space, name?, itemId?, revisionId? })` reads by path or stable `itemId` (which survives renames and moves made through Nostreka; a file renamed directly on disk outside Nostreka can lose its `itemId` or leave it with a new file at the old path) and returns `{ name, itemId?, revisionId, text }` for Markdown and HTML or `{ name, itemId?, revisionId, mime, base64 }` for images and PDFs. Passing `revisionId` verifies that revision belongs to the document and includes `currentRevisionId` and `isCurrent` so callers can tell a source version from the current one.
- `write_document({ space, name, text, baseRevisionId })` saves Markdown or HTML. For images and PDFs use `write_document({ space, name, base64, baseRevisionId })` with standard padded base64 and no data URL prefix. Both return `{ name, itemId?, revisionId }`. Pass `null` to create a document or the revision ID you read to update it. After a conflict, read again and reconcile the edits before retrying.

### File references on reads

Tet's catalog advertises `fileRefVersion: 1`. A Seszat environment advertises the same value under `capabilities`. Check for exactly 1 before relying on support. Each attachment, HTML result, catalog or document record can carry an optional `fileRef`. The [shared fixtures](test/fixtures/file-ref-v1.json) cover every origin and delivery state. The [contract tests](test/file-ref.test.mjs) also exercise legacy events.

```json
{"version":1,"spaceId":"s1","itemId":"doc1","revisionId":"r1","currentRevisionId":"r2","origin":"attachment","delivery":"confirmed"}
```

All IDs are nonempty strings. A record may also identify a project with `projectId`. `spaceId` names the existing access and storage scope. Keep the original locator and check current access before returning even a title. Use `revisionId` to open a message or citation. `currentRevisionId` reports the latest revision known to that reader and can go stale. Rename and identical contents have no bearing on identity.

- For `file` and `saved`, keep the catalog ID and revision. A saved proof keeps its separate message locator internally.
- For a legacy `attachment` or `html`, use `"legacy:" + JSON.stringify([spaceId, origin, legacyId])` as the item ID. The attachment ID identifies the revision. Only an explicit HTML chain supplies a shared file ID. Tet removes its cache prefix `job-` for identity and scopes repeated integration image IDs by event. Retain the old ID for byte reads.
- Absent, malformed and unknown versions fall back to the original record. Older readers can ignore the extra field. The possible delivery states are `unknown`, `pending`, `confirmed` and `failed`. Legacy records always map to `unknown`. Read support alone neither enables publication nor establishes durable storage.

### Keep files from conversations

Off by default. Once enabled, a file handed over on a computer becomes a numbered version that no longer depends on that computer. Before enabling it, check the capacity, a restore and the backup of the new folder. The earlier backup format contains the catalog of these versions without their content. [Recovery points](#recovery-points-that-share-the-library) contain both.

Declare a private folder on each storage host under `libraryRoots`, with staging on the same filesystem. It must lie outside every Space folder and backup root. Earlier versions ignore the list.

```json
{ "libraryRoots": [{ "id": "library", "path": "/data/library", "stagingDir": "/data/.library-staging", "mountPath": "/data" }] }
```

Then name that root in the home's private configuration and restart the home. A home that stores files itself also needs `libraryRoots` there. The home's storage grant needs the Tet home mark described under the backup.

```json
{ "library": { "rootId": "library" } }
```

- The computer first keeps its own copy in `userdata/secrets/deliveries` and answers `pending`. It holds that copy through restarts and outages until the home answers `confirmed`. A failed delivery keeps it until somebody retries or cancels.
- The home opens an upload for one exact file on the Space's storage host. The computer sends the bytes there directly, using its own storage grant. An interrupted transfer continues where it stopped.
- The storage host verifies the content and writes it to disk under its SHA-256. The home then checks access, deletion, the base version and the operation ID again, and allocates the version in the same transaction.
- Repeating an operation returns its own version, or `deleted` or `access` once it is gone for that conversation. A stale base returns `conflict` with the current revision and changes nothing.
- Nothing is removed because of its age. A cancelled delivery loses its unfinished upload. Stored content goes only when a document is deleted for good and nothing else uses the content.

A computer's files bridge offers this to its host. Only the conversation that handed a file over can see, retry or cancel its delivery. Name it in `X-Seszat-Thread-Id`. `GET /files/deliveries` tells whether the home keeps files.

| Request | Effect |
| --- | --- |
| `PUT /files/deliveries/<operation ID>?name=&mime=` | Hands over the body as a new document. Add `space` for another Space, or `itemId` with `baseRevisionId` for a new version. |
| `GET /files/deliveries/<operation ID>` | `pending`, with the `reason` `storage_full` while a disk is full, `failed` with a `reason`, or `confirmed` with `version` and [`fileRef`](#file-references-on-reads). The home answers for a confirmed one, so the request fails while it is away. |
| `POST /files/deliveries/<operation ID>/retry` | Tries a failed delivery again |
| `DELETE /files/deliveries/<operation ID>` | Cancels an unconfirmed delivery and drops the copy |
| `GET /files/content?itemId=&revisionId=` | Streams one exact version and breaks off before the end if its content is damaged |

To send an existing version again, give `reuseItemId` and `reuseRevisionId` together with the bytes. The home checks access and content before it confirms that version. Add `attachmentId` when the file is also an attachment in Seszat. One attachment is one document, whichever way it was handed over first, and deleting the document takes that attachment along.

#### Search files and correct versions

The home method `fileSearch` and the owner's agent tool `search_documents` take the same filters. Omit `query` to browse recent items. Set `space` to a Space or project, or `everywhere: true` to include all visible active Spaces. The default is the calling Space with its active projects. Use `projectId` to narrow the results, `path` to search a folder and its descendants, or `thread: { source, environmentId, threadId }` for one conversation. The separate project document token has no access to conversation search.

- Each page has `items`, `nextOffset`, `incomplete` and `gaps` by Space and source. Repeat the filters with `offset: nextOffset` until null. The default `limit` is 30, at most 100. A short query, unavailable storage, older host or truncated conversation search can leave gaps. An empty partial page cannot establish absence.
- An item names its `collection` (`folder`, `delivery` or `saved`), Space, optional project, name, revision, and `match`. A message match has an excerpt and a message `ref`. The home checks the live attachment and access before returning it. A separately saved statement stays with its evidence. A folder keeps earlier paths from moves made through a supporting host in that Space.
- `revisionIds` (at most 100) restricts the answer to these library versions, without `path` or `thread`. Unknown, deleted and hidden ones are absent. A device with a grant of its own to other computers finds words in their messages itself and passes only the versions it found. The home never searches a thread that a remote device names, except Tet's own. `fileSearchVersion: 1` in the catalog says that this is supported.
- To read the match with `read_document`, pass `collection`, `spaceId` as `space`, `itemId` and `revisionId`. For a folder file without an `itemId` use the full `path` as `name` with its revision. An earlier name or message can point to an older version. Compare `fileRef.currentRevisionId` before editing.

##### Ask about chosen files

In the apps, **Ask about these** in Files and **Choose from Files** in the message field put exact versions into a draft. Nothing leaves before the message is sent.

- A delivered version from the Space of the conversation is attached again under its own identity, so the library gets no second document. Every other file, such as one in a folder, stays where it is and goes along as a reference.
- The message carries a context record `selection` with the label `Selected files`. It lists for each file `name`, `space`, `collection`, `itemId`, `revisionId`, `version` and whether it is `attached`. For a folder file `name` is its full path. `selectedFiles` in `shared/file-ref.mjs` builds the record. Clients pass the same rows as `selected` of `send` and `sendTet`.
- The agent reads references with `read_document` under its own access. All files of one message come from one Space and its projects.

##### Search the text of PDF and Word documents

Set `"documentSearch": true` in the home's private configuration and restart the home to search the text of PDF, PNG, JPEG, WebP and `.docx` files too. It is off by default. The home reads one document at a time in the background, newest deliveries first, and continues after a restart. The text stays in `document-text.sqlite` next to its database. No backup carries that file, and the home builds it again when it is missing. Remove the setting and restart to delete it.

- The home uses a bundled Polish Tesseract model on images and PDF pages without text. The reader runs locally, leaves originals intact and sends nothing to an OCR service. An explicit read runs on the computer reading the file. The index resumes at document boundaries. Each worker has a 512 MiB JS heap limit and 90 seconds for a PDF or image, including a 60-second OCR budget. It attempts the first 12 pages without text, limits input images to 50 megapixels and recognizes at most 4 megapixels per page (longest side 2400 pixels). Pages that could not be read count as gaps.
- A scan match has `ocr` set to `recognized` or `uncertain` (low average confidence or a possible date) and a page number starting at 1. Always verify dates on the original. Never derive a legal deadline from OCR alone. Older clients may omit the warning.
- A query matches as a quotation or when all its words are on one page or in one section. It takes at least three characters. A quotation that runs over a page break is not found. Headers, footers, footnotes and comments of Word documents are left out.
- The `match` of kind `content` has an excerpt, the `page` of a PDF or the `section` of a Word document under its nearest heading, and `from`. Pass that `from` to `read_document` with the item to read there, and continue with `next`. Tet's own `read_file` takes the match as `document`. Reading works without the setting, for files up to 20 MiB, or 10 MiB when a paired computer reads from a Space on the home itself.
- With a query the answer has `content`: `files` counts the versions of supported documents and images in reach and `searched` those whose text was searched. The rest are `pending`, `withoutText` (probably scans), `unreadable` (damaged or protected with a password), `tooLarge` (over 20 MiB), `cloudOnly` or `queryTooShort`. A file read to the end without finding text (`withoutText`) is complete. Other omissions set `incomplete` and add a gap with the source `content`. `ocrPages` counts pages read by OCR. `blankPages` counts pages without readable text. Only pages skipped or left unread through errors or limits create a gap. A direct read reports their count in `unreadPages`.
- Files that are only in the cloud are never downloaded for this. The text of a changed, deleted or hidden document stops matching at once. The home removes it from the file on its next pass.

##### What is new, told by Tet

Tet tells each person about new features that already work for them, in its morning message between 08:00 and noon, after quiet hours. A home that was off then waits for the next morning. It is on by default and needs no caretaker or tasks.

- The package brings `changes.json`, made from `docs/changelog/index.html` by `seszat/changes.mjs`. The home fetches nothing for it and sends nothing out. `data-in` and `data-needs` in the changelog say where a change has to be installed and which part of the home has to be on. A comment in that file lists the values.
- The first start passes over everything that is there already. A change that needs a part which is off, such as `projects`, waits and becomes news once the part is on.
- Apps add `client: { app, through }` to `catalog`: `desktop`, `web` or `phone`, and the last day whose changes they have. A change in an app waits until an app used in the last 14 days has it. Older apps send nothing.
- Desktop apps also report their computer ID, name, installed version/build, whether open tabs stay on restart (`browser.startup.page === 3`), and any downloaded update waiting for restart (`pending`). `tet_desktop_apps` records when the waiting spell began so a newer downloaded version does not reset the clock or send a second reminder.
- A desktop feature waiting in a downloaded update is offered with a request to restart and what happens to open tabs. When an update waits for 3 days without a relevant feature, Tet reminds once in the morning. An important security fix (`data-security="important"` in the changelog) is reported immediately outside quiet hours. After a restart any unsent reminder disappears. Computers unused for 14 days do not trigger reminders.
- Tet gets what was added once and chooses what this person will use. When nothing fits, there is no message. `tet_feature_news` records what was told (`told`), what Tet left out (`left out`) and what was there before (`before`), without any text of the conversation.
- “What's new?” answers from the same list. “Don't write to me about new features” turns feature news off (`whats_new`), and “Don't remind me” turns desktop restart reminders off (`update_reminders`), independently. Asking for them turns them back on.

##### Optional projects for conversations

Set `"projects": true` in the home's private configuration and restart the home to enable optional repository-free projects and persistent project assignment on threads. It is off by default; before it is enabled no `projectId` column is added to `lib_threads` and existing behavior is unchanged.

- When enabled, `catalog` advertises `projectsVersion: 1`, and thread `assignments` and `history` include optional `projectId` entries.
- `createProject({ name, parentId?, description? })` creates a repository-free project in the chosen Space (preserving spaces and Unicode/Polish characters).
- `setThreadProject({ ref, projectId })` assigns, changes, or detaches (`null`) a project on a conversation in its current Space without moving the conversation, copying history, or uploading files to a synced folder. Tet's single conversation is refused.
- `previewProjectMove({ id, parentId })` previews access changes (`readers`), moving threads, and `detachedThreads` before moving a project between Spaces; pass its `preview` digest to `editSpace` to recheck at commit.
- `projectHomeVersion: 1` in `catalog` says that projects also carry `activityAt` (creation, a delivered file or a change in the folder, without conversations), `pinned` and `pinnedFiles`. `editSpace({ id, pinned?, pinnedFiles? })` changes them. `pinned` also works for a Space. `pinnedFiles` holds up to 20 `itemId`s as `fileSearch` returns them.
- The page of a Space groups its projects into pinned, recently used, all and archived ones. The page of a project shows the first paragraph of `status.md` from its folder, the last conversation and file, its open and closed conversations, decisions and documents. Tasks, pull requests and releases show once the project has any.
- Ask Tet to gather what you already have on a subject into a project. A card shows the conversations and files it found, what it was unsure of, what stays in other Spaces and who can see the project. Nothing changes until you confirm. Files and conversations stay where they are and only gain a link to the project. **Undo** on the card takes back what was linked and leaves what changed since.
- `lookup_context` adds `project` for a conversation that belongs to one, with its description, status document and pinned files. Tet creates a project with `edit_space` (`space: null` and `moveTo`) and starts work in it with `project` on `start_matter`.
- On startup and after every move, the home clears any `projectId` whose project no longer belongs to the thread's Space, including after changes made by an older release.

Once the home keeps deliveries, the owner's devices can correct their history. `fileHistory({ id, revisionId? })` returns the current revision, numbered versions and corrections with `canUndo`. Each change takes a fresh `operationId` (8 to 128 letters, digits, underscores or hyphens). Reuse it for retries.

| Method | Effect |
| --- | --- |
| `separateFile({ operationId, id, revisionId })` | Moves this version into a new document. |
| `mergeFiles({ operationId, id, revisionId, intoId, intoRevisionId, currentRevisionId? })` | Combines two documents in the same Space. Pass both current revisions and optionally which one to keep current. |
| `chooseFileVersion({ operationId, id, revisionId, baseRevisionId })` | Selects an existing version if the current version still matches the base. |
| `restoreFileVersion({ operationId, id, revisionId, baseRevisionId })` | Adds a current version with the selected content if different. |
| `useFileCopy({ operationId, itemId, revisionId, baseRevisionId })` | Adds what a [copy in a folder](#copies-in-folders) holds now as the current version of its original. Names the revision of the copy and the current version of the original that the person saw. |
| `undoFileCorrection({ id })` | Takes the correction ID. Refuses a conflicting later change. A restored version stays in history so its links keep working. |

In the apps these are under **Versions…** in the menu of a delivered file, and deleted files are under **Trash** in the menu of Files. Both appear once the home keeps deliveries.

A correction keeps every exact address already issued. Even a client with an earlier item ID can open the same revision through `openSaved` on this home.

#### Copies in folders

`copyFile({ operationId, id, revisionId, folder? })` writes one exact version into the folder of the Space as an ordinary file and answers `{ itemId, revisionId, path, name }`. It never replaces a file. A taken name gets a number. The copy and the original live apart from then on, and the copy has the readers of the folder. A version can only be copied within its own Space and the projects in it.

`fileCopies()` lists the copies of a Space with the `revisionId` they had when they equalled the original. A file with another revision has changed since. The home compares the content first, because reading or touching a file can give it a new revision. `source` names the version it came from, its number and the current version. It is left out when the original is deleted or not visible here. Apps offer these actions when the catalog has `fileCopiesVersion: 1`.

#### Delete conversations and files

Closing or archiving a conversation changes no file. Deleting it keeps its files, including those still on their way, in the Space the conversation had. The question before it says how many stay, and offers to delete the ones used only there. This also holds for clients that know nothing about the library. Before Seszat deletes the attachments of a conversation, it hands them over at `PUT /v1/attachments/<id>`, unless the client sent `deleteFiles: true` with `thread.delete`. While the bridge or its disk cannot take a file, Seszat keeps it and tries again.

The owner's devices delete files with these methods of the home. A device lists the files first, deletes the conversation on its computer and then sends back what the person chose.

| Method | Effect |
| --- | --- |
| `threadFiles({ ref })` | `files` and `pending` that only this conversation uses, and how many others are `kept` |
| `deleteThreadFiles({ ref, files, pending })` | Moves the chosen ones to the trash and answers `{ deleted, kept }`. It checks everything again, so a file with a newer version, in another Space or used elsewhere by now stays. Refused while the conversation exists. |
| `deleteFile({ id, revisionId })` | Moves one document with all its versions to the trash. A stale revision is refused. |
| `deletedFiles()`, `restoreFile({ id, spaceId? })` | Lists the trash and brings a document back, also into another Space |
| `purgeFile({ id })` | Deletes a document in the trash for good |

- A file counts as used elsewhere when another conversation delivered or changed it, or opened a version through the bridge, when a live fork shows it, or when it is filed in another Space or project. An unknown origin counts too.
- A deleted document is gone from lists, search, the index and Tet's copies. So are the attachments it came from, in every message and fork. The home refuses them at once. A computer removes its own copy within five minutes, so restoring brings back the document but not the old attachment in the message.
- A repeated delivery, a waiting change or a later import of the same attachment never brings a deleted document back. Handing the file over anew makes a new document.
- A version saved with **Save this version to Files** has its own copy and stays.
- The next export drops a deleted attachment from its conversation. Earlier snapshots of the backup folder still have it. Content deleted for good stays in the library folder until no recovery point needs it.

#### Automatic history backfill

With `library.rootId` configured, the home imports attachments from archived and imported conversations in its live catalog and from Tet’s job results and notices. Backup sources are excluded. It checks access and deletion again before committing each version. The single Tet thread can span Spaces, so each post needs its own Space assignment.

Each updated Seszat host waits for `GET /files/deliveries?history=1` to return both `enabled: true` and `history: true`. It processes up to 32 conversations per batch, including archived and settled ones. It sends `history=1`, the original `attachmentId` and the message ID when available. Retries reuse the same operation as a live delivery. A returning host resumes automatically. Earlier hosts can keep serving messages until updated.

- Tet can start a document from a worker’s cached copy only when the copy identifies version 1. Later and unnumbered copies count as pending until the worker supplies the version history. If Tet loses access to its copy, it releases the pending transfer so the worker can still deliver an authorized original.
- Read the home’s counts in `spaceStorageStatus.backfill` or `libraryBackfillStatus` as the owner. `counts` covers the home’s sources, `waitingHosts` names storage hosts with pending work and `deliveries` counts all delivery operations, including live ones.
- Check **File history coverage** in each Seszat host log for imported, pending, unavailable and excluded files and the number of unchecked conversations. Counts overlap when Tet has a copy of a worker’s result. An absent host has unknown coverage.
- An imported file has the day of its message. Images of integration notices get the time of Tet's message, once the home's own conversation can be read. A job result that the home kept gets the time its run was published. An older run without that time keeps the day of the import until the computer that did the job sends the day. For a file of its own conversations, a computer sends the day and the title of a page called `HTML.html` with `PATCH /files/deliveries/<id>?createdAt=…&name=…` once the version is confirmed. Files that an earlier version imported are corrected the same way. `describes: true` beside `history` says that the home supports this. Only an earlier day counts and any other name stays, so repeating it changes nothing. IDs, versions and content stay the same.
- The import follows explicit version links and keeps unrelated files separate even when names match. Original messages, saved statements and existing links stay in place. It never follows ordinary links, scans `~/keep` or reads backup folders.

To stop, remove `library` and keep `libraryRoots`. New files are refused and waiting ones stay on their computers. Confirmed versions stay in the catalog, but opening them needs the setting again.

### Ideas from Tet

Tet offers ideas in Personal. To choose other Spaces, list them in the home configuration with their actual Space IDs. The list replaces the default. An empty list leaves no Space for ideas and hides the switch.

```json
{
  "initiativeSpaces": [
    { "spaceId": "personal", "integration": "forecast", "tool": "daily_forecast", "args": { "days": 2 } },
    { "spaceId": "garden", "heartbeat": true }
  ]
}
```

The next message to Tet in each Space starts checks after ten quiet minutes and on changes from its enabled observers. A check sees Tet’s memory pages, searches everything Tet may read from that Space, including imported and work-host conversations, and rechecks the evidence before Tet posts in your conversation. An idea can wait in the ledger for a better day, and Tet looks into it with its own tools then. Official weather warnings for your area reach Tet without waiting for a check. Each suggestion is kept as an idea with its sources, Tet's guess at why it helps and what came of it, so Tet can say why it suggested something. Tell Tet to stop, postpone or close a suggestion, for example “nie wracaj już do tego”, and later checks won't bring it back. No integration is required. To offer one fixed read, enable that integration in the Space with `observer` set to `true` and name one of its `read` tools.

Set `heartbeat` to `true` and keep quiet hours on for a check even without a new event. Every two hours outside quiet hours the home picks one of those Spaces in rotation. Tet skips missed heartbeats after sleep. An overdue observer catches up from its last position, or starts afresh after three days. All Spaces and all three triggers share at most sixteen opportunities in any 24 hours, at least ten minutes apart. Observers due together share one, and changes wait when none is left. Each uses up to two temporary model calls. Ask Tet to pause or resume initiative in the current Space, or use the **Ideas** switch for all listed Spaces. Explicit reminders, monitors and work continue independently.

When the home's Tasks ledger has active projects, one heartbeat can review up to three open tasks untouched for 60 days. The home checks up to five accessible project Spaces in rotation, using the first 100 open tasks returned per project. It reviews one project per batch, at most once in 24 hours. The review uses the heartbeat’s existing allowance. To include visible projects from Personal, enable its heartbeat and **sees other Spaces**, then send Tet a message there.

The reviewer reads task descriptions, recent comments, project links and open task titles. Evidence of completion, a decision that made the task obsolete or a duplicate in the same project can put a proposal in **Waiting for you**. **Close task** sends the displayed explanation to Tasks. **Keep open** dismisses the proposal locally. The home remembers each reviewed task’s update time in `tet.sqlite` and skips it until a later update. A changed task needs a fresh review before it can be closed here.

To enable release reminders, set `feeds` to an array of objects with `id`, `name` and a GitHub releases API `url` such as `https://api.github.com/repos/owner/project/releases`. Choose the bell under a message to watch for the next stable release. The home confirms your Tet conversation before accepting the reminder. It keeps the agreed quiet hours and retries the same message until the contact confirms receipt. The Tet badge counts unread release notifications from all Spaces. Opening Spaces does not acknowledge the message. Tet checks recent releases every hour by default and follows additional pages after a gap. GitHub can list an old draft or prerelease outside that window when it becomes stable. Check **Watches** for any delays or to pause or cancel the reminder.

By default the port accepts only local connections. For a container behind a private HTTPS proxy, explicitly set `"bind": "0.0.0.0"` alongside `port`. Restrict access to the proxy and forward only `POST /call` and `/files/*` (plus `POST /mcp` and `/tasks/*` when those grants are enabled). The client uses its own device grant. The host can check `GET /healthz` internally without reading any conversations. A direct native connection works independently of web enrollment.

## Back up and restore a Tet home

Create a private sibling of the Spaces folder and declare it in the storage host's configuration under `backupRoots`, separate from `storageRoots`. Versions without backup support ignore this list, so the folder never appears as a Space root. Keep staging on the same filesystem outside both folders and outside cloud sync. Include `mountPath` for a dedicated mount.

```json
{ "backupRoots": [{ "id": "backup", "path": "/data/files/Backup", "stagingDir": "/data/.staging", "mountPath": "/data" }] }
```

Add one setting to the home's private configuration and restart the home. Use the paired storage host's environment ID, or the home's own ID for locally approved storage.

```json
{ "backup": { "storageHostId": "<environment-id>", "rootId": "backup" } }
```

A paired storage host accepts backups only over a storage grant that marks its peer as a Tet home. The Nostreka app adds that mark when it grants storage to a Tet home. A grant made by an earlier version has no mark, so remove the home's storage grant in Fleet and grant it again after updating the app and the storage host.

Update paired work hosts too. The home-only Connect `tools` route now allows three read-only backup operations. The work host verifies ownership before returning thread metadata, visible messages or their attachments and published files. This adds no agent tool, general SDK access or write permission. Only the home can upload to the backup root. Space file operations cannot list, bind or read it.

The home checks for changes every 15 minutes. It writes one JSON file per changed active or archived conversation under `threads/` and stores attachments by content hash under `files/`. Subagents inherit their parent’s Space. If the parent is absent from a successful listing, the backup skips the subagent and keeps any previous export. If the source host reports a removed attachment, the conversation retains its name and file type with `missing: true`. Other read failures are retried on the next check, and `tet.log` names the conversation, the step and the kind of error without any content. An offline host keeps its previous export. See **Last successful backup** in storage settings for each host and the home databases. Every file is closed in staging before atomic replacement.

At most once per 24 hours, the home also copies its changed databases to `home/`. `home/tet.sqlite` contains the text of imported history without its files. Those go to the same `files/` folder, each content once, before the databases that refer to them. An interrupted export continues with the files that are still to be sent. Before each copy the home asks the storage host which files it holds and sends missing or incomplete ones again. A storage host from an earlier version can't answer, so the home relies on its own record until you update it. After an updated thread export or home snapshot, the home asks the storage host to remove files in `files/` that neither `home/tet.sqlite`, including the versions of delivered documents, nor any file in `threads/` refers to any more. An older storage host ignores this step until you update it.

Protect the parent folder, including Spaces, with your own snapshots or version history. Sync can propagate deletions. The backup omits installation credentials, device grants and provider sessions. Conversation text and files remain in plain form, including anything private you put in them.

### Recovery points that share the library

With the [files library](#keep-files-from-conversations) enabled, one synchronized folder can restore everything and hold each content once. Off by default. Put the backup root and the library root side by side in the folder that your sync client carries, both on the same storage host:

```json
{
  "backupRoots": [{ "id": "backup", "path": "/data/files/Nostreka/Backup", "stagingDir": "/data/.staging/backup", "mountPath": "/data" }],
  "libraryRoots": [{ "id": "library", "path": "/data/files/Nostreka/Library", "stagingDir": "/data/.staging/library", "mountPath": "/data" }]
}
```

Update the storage host first. Then name the library root in the home's `backup` setting and restart the home. `oneDrive` is optional. It names a connected OneDrive integration and the synchronized folder as it is called there. Add `spaceId` when Personal can't use that integration.

```json
{ "backup": { "storageHostId": "<environment-id>", "rootId": "backup", "libraryRootId": "library", "oneDrive": { "integration": "<id>", "folder": "Nostreka" } } }
```

| Path | Content |
| --- | --- |
| `Library/files/<sha256>` | Every delivered version, attachment, file of imported history and saved version, each content once |
| `Backup/conversations/<thread>-<sha256>.json` | One state of a conversation |
| `Backup/databases/<sha256>` | `tet.sqlite` and `tasks.db` without the content of files |
| `Backup/points/<time>-<hash>.json` | A recovery point: the databases, conversations and content it needs, the IDs, versions and hashes of documents, the access switches of Spaces, and what was deleted. It contains no titles or text. |

- Nothing in these folders is ever overwritten, so sync can deliver files in any order. The home writes a point once a day, after the storage host has read back everything it names. Changed conversations follow every 15 minutes. A restore uses them too.
- The first run takes over all conversations of the earlier format, also of computers that are off. The folders `home/`, `threads/` and `files/` stay untouched and no longer change.
- A successful listing, even an empty one, retires absent conversations. The next point remembers their keys so a late copy cannot bring them back. Their files stay as long as the library keeps them. A document in the trash stays there, and one deleted for good stays deleted. New points record the revision IDs of deleted documents so these deletions also apply to points from before a split or merge. Earlier manifests identify deletions by document ID alone.
- A lost or damaged version doesn't stop the backup. The point names what it lacks, and storage settings show it.
- **From the storage host** and **From OneDrive alone** in storage settings are two dates. The second one is the newest point whose manifest and required files, including those in Space folders, match the local copy by path, size and hash. For a Space file the check follows the current local content. A move or deletion after the point no longer requires the old path. An unavailable Space folder still counts as missing. The home checks at most once an hour until the newest point has arrived, then daily or after a local change.
- The home keeps the last point that is whole in OneDrive, the one after it and the newest. Without `oneDrive` it can't know what arrived and keeps three days. It removes at most 200 files per run, because sync clients stop at large deletions.
- To go back, remove `libraryRootId`. The earlier format continues in its own folders. A restore prefers points, so move `points/` away if the earlier export is newer.

To restore from the synchronized folder alone, with the home and the storage host stopped:

1. Download the whole folder to its place on the new storage host and declare the same root IDs there.
2. Run `nostreka-ai restore-threads /path/to/Nostreka/Backup TET_DIR STORAGE_HOST_ID` where the home will run. It puts the databases in place, so `TET_DIR` must not contain any. `STORAGE_HOST_ID` is the environment ID of the new storage host. Leave it out to keep the earlier ID.
3. The command checks every file against its hash and restores the newest whole point. What later points say was deleted or hidden stays that way. If no point is whole, it restores what is left, lists what is missing and ends with an error. Put the missing files back and run it again. To choose a point, name its file in `points/` instead of the folder. The first run writes `restore-point.json` in the destination. A retry uses the same point and storage host even if a newer point has arrived. Use an empty destination to switch points.
4. Continue with steps 2 and 4 below. Keep the backup root configured on the storage host through the first start. The host reads the selected point when registering each restored Space. This works both on the home and on a separate storage host.

Keep the Space storage roots beside the backup and library in the synchronized folder. A point records each local file's ID, current revision and content hash, with a hash of the path in place of its name. It stores no second copy. A cloud-only placeholder keeps its ID and last known revision. A point stays incomplete while the storage host cannot verify the content, and the last verified point stays available. A file at the same path keeps its ID. Only unchanged content keeps the revision, so an exact link never substitutes a newer edit. A moved file gets a new ID even when its bytes match. The command reports missing paths, including moves, and exits with an error. For a late download, let sync finish and retry with both services stopped. The next start matches outstanding files without changing links already recovered. Earlier points without this index restore Space files with new IDs. Links to delivered versions and conversations keep working.

Later changes survive only in synchronized Space files and conversations saved since the point.

### Restore the earlier format

On a fresh installation with the home stopped:

1. Copy `home/tet.sqlite` to `<tet-dir>/tet.sqlite` and `home/tasks.db` to `<tet-dir>/tasks/tasks.db`. Use private directories and files (0700 and 0600) with no old SQLite journals. Open only the restored copies.
2. Keep the same owner and home environment ID. For a local home, write the ID that the command in step 3 prints to `$NOSTREKA_HOME/userdata/environment-id` before the first start. If Tet was once merged into the engine of a work host, this is the engine's ID, and the command also writes the `config.json` that such a home needs. Keep that file and add your own settings to it. Recreate other private configuration and reconnect Space storage separately.
3. Run `nostreka-ai restore-threads /path/to/Backup [TET_DIR]` before starting the home. The default destination is `$NOSTREKA_HOME/userdata/secrets/tet`. Use the version that made the backup or a newer one. The command puts the files of imported history back into `tet.sqlite` and lists any that are missing or damaged in the backup. These show as unavailable in History. To add them later, put them back in `files/` and run the command again with the home stopped. Backups from earlier versions, with the files inside `tet.sqlite`, restore the same way.
4. Start the home, sign in and pair devices again. Paired computers then take the restored Rules & Skills. Find a conversation in History, open its files or reply from a desktop or the web app with access to a work host. A reply starts a new thread with the last archived messages and their files as context. The archived chat then opens as that thread and works like any other: open its files, fork a reply, change its project or name. **Delete** and **Continue on another machine…** are missing from its tab menu, because the home keeps linking the archived chat to this thread. An imported ChatGPT conversation takes a reply the same way. Native sessions do not resume.

## Open conversations on the web

Use a matching [Connect server](https://github.com/nostreka/connect) and extracted Nostreka AI package with `connect-api=5` in `CONNECT_AI_DIR`. Update host and Tet operators before enabling remembered web access. Keep the origin, issuer and data directory stable. Installations already running Connect 0.2.2 keep their Fleet and service grants. For older accounts follow the [coordinated upgrade](connect/OWNER.md#upgrade-from-01a5).

Operators register on `/v2/control`. An idle operator needs no inbound port. Preserve WebSocket upgrades for control and `/v2/relay`, the complete binary `/v2/` API and unrelated proxy routes. Clients try WebRTC and can use an encrypted relay.

[Open the trusted web client](connect/README.md#open-a-personal-host-on-the-web), sign in and unlock Fleet in the same tab. You get access to Tet, conversations, Space files and Fleet management. Choose **Remember this browser** on a private profile or **Don’t remember** for access that survives reloads only in that tab. No approval on the first computer is required. Ordinary conversation drafts and attachments stay in memory until the tab is closed, locked, reloaded or access ends; in a remembered browser, unsaved Space file edits and sealed reply drafts are encrypted in browser storage to survive reload and are cleared when locked or access ends.

For a separate local web app, run `./nostreka-ai web` alongside `serve` with the same `NOSTREKA_HOME`. Add `--host-only` if `serve` used it. By default it listens on `http://127.0.0.1:4822`. Use `--port PORT` to change the port.

The separate web app requires approval on the host for each browser. A browser that requests access shows its ID and a command. Approval allows conversations and agent work for 24 hours. A request expires after ten minutes.

```sh
./nostreka-ai web list
./nostreka-ai web approve ID
./nostreka-ai web revoke ID
```

To serve a private HTTPS origin without Connect, set `NOSTREKA_WEB_ORIGIN` to that origin and forward it to the web port. If the proxy runs on another computer, also set `NOSTREKA_WEB_BIND=0.0.0.0` and restrict the port to that proxy. The web app can control server previews when authorized. It receives neither host credentials nor control of your personal browser tabs.

## Storage and updates

The default data directory is `$XDG_DATA_HOME/nostreka`, or `~/.local/share/nostreka` when unset. When you turn on the local host, the packaged app creates a `Conversations` folder there for local startup. Set `NOSTREKA_PROJECT` to an existing absolute directory to start elsewhere. A startup folder does not automatically become a project. Check the folder below the conversation title before granting access.

Host state, conversation history, Tet and saved HTML files live in the private `host` directory under the data directory. Set `NOSTREKA_HOME` to use a separate host directory. Keep it out of version control. Browser profiles and web browsers attached to the same host can see its projects and threads.

A synced result tab carries the host ID and the ID of one HTML revision. The other computer needs its own session with that host to read the file. The result runs in a sandbox without access to the conversation API. Copying its address to an ordinary tab does not share the session. A tab with an edited form stays open locally if another computer closes it.

The browser updates its own conversation client. For a host without a service registered by setup, it also checks for signed Nostreka AI updates in the background against the signed latest feed. Elsewhere, run `nostreka-ai update` (or `nostreka-ai update TAG` for a specific GitHub tag). The updater checks the Ed25519 signature on `nostreka-ai.json`, the tag, increasing build number and platform archive digest. A failed verification leaves the current release selected.

A service registered by setup keeps itself current. Every hour it checks the signed feed in the background, so a stop never waits for it. A newer build that failed neither on this computer nor on another host of the Connect account is downloaded and verified beside the current version. After 30 minutes of uptime the service arms it. On a paired host this also needs the account's update slot, which Connect gives to one host at a time. A host waiting for the slot retries every five minutes. A paired host that cannot reach Connect, or whose Connect has no update slot, does not update on its own. A host that is not paired needs no slot. Then the service stops gracefully, and systemd or launchd starts it again. The children stop together, the engine gets up to a minute to save interrupted turns, and the whole stop stays under 90 seconds. `nostreka-ai update` downloads a release the same way and asks the service to install it at once, without the 30-minute wait but still with the slot.

The installed command and the user service keep starting the known-good release. At each start it counts an attempt of the armed release and hands over to it. The service waits for its engine and Tet for as long as they keep running, so a long database migration can finish.

The armed release becomes the installed one after a 10-minute window. The window starts once its engine, and its Connect listener and Tet where it runs them, are running and the readiness check passes. The check repeats during the window, and a failed check starts the window again. A storage host only needs its storage process to stay up. On a paired host the listener, Tet or storage process must also complete a Connect directory refresh during the window. It records each one by touching `<pairing file>.connected`. A release that stays up without reaching Connect therefore never becomes the installed one. The previous release stays as `ai-prev`, and the service releases the update slot. If a required process exits within those 10 minutes, the attempt ends and the service restarts. A clean stop, such as a reboot or a manual restart, does not count. After three unclean attempts the known-good release starts again, records the build as failed and reports the failure to Connect, which frees the slot. A failed build is never armed again automatically.

`update.json` in the installation directory has these fields:

- `armed`: the armed release directory.
- `attempts`: its counted attempts.
- `failed`: the builds that failed here.
- `waiting`: why a downloaded release is not armed yet.
- `slot`: the build this host holds the update slot for.
- `now`: `nostreka-ai update` asked for an immediate update.
- `reports`: confirmations and failures Connect has not acknowledged yet. They are retried every 15 seconds.
- `rollback`: a rollback requested from Fleet, done at the next start.
- `rolledBack`: what that rollback did, or why it failed.

The service log shows each step: a downloaded build, a waiting reason, `Armed build N`, `Confirmed build N`, a failure and every report Connect acknowledged.

Each release records the migration head of its engine as `migrationHead` in `release.json`. A release whose head is higher than the highest migration recorded in the engine database (`userdata/state.sqlite`) migrates it. Such a release is armed only when the free space next to that database covers twice the database and its WAL plus 1 GiB: room for a copy and for the migration to grow. Otherwise it waits without being marked as failed, and the service log and `waiting` say why. Before the first attempt, the known-good release copies the engine database with SQLite's backup while it holds the engine's ownership lock, so no command can migrate it meanwhile. For every armed release it also copies Tet's `tet.sqlite`, the Tasks ledger `tet/tasks/tasks.db` and the library caches `synced-library-cache.sqlite` and `standalone-library.sqlite`. Each copy goes to a temporary file next to its database, is synced and is renamed to `<database>.update-copy`. The copies stay through all attempts. Confirmation deletes them. After three unclean attempts, they replace their databases and the failed release's `-wal` and `-shm` files are removed. The Connect directory (`*.fleet.sqlite`) and the engine's ownership lock are never restored, so revocations stay in force. A release without a higher migration head makes no copy of the engine database.

To repair a host whose new release misbehaves, run `nostreka-ai rollback` on it. It also works over non-interactive SSH, for example `ssh host .local/share/nostreka/ai/nostreka-ai rollback`, and needs neither the engine nor Connect. It reads the registered service's configuration, stops the service and waits until the supervisor, engine and Tet have released their locks. Then it does one of two things:

- An armed release is disarmed and its database copies are restored.
- After a confirmed release, `ai` switches back to `ai-prev`. That release's copies were deleted on confirmation, so if it migrated the engine database, the older build now runs on the newer schema and the command warns about it.

Either way the abandoned build is recorded as failed, never armed again automatically and reported to Connect by the restarted service, and the service starts again. If the installed command itself no longer starts, run `ai-prev/nostreka-ai rollback` from the installation directory. On Linux the user service manager must be running, so enable lingering for a host without a login session. The command finds the manager even when SSH does not set `XDG_RUNTIME_DIR`. On macOS it loads the launch agent if it is not loaded. Without a login session the service starts at the next login.

From an unlocked Fleet, the owner can also tell an online host to update now or to roll back. Each update operation on the [management channel](#manage-a-computer) takes an empty input.

- `hostUpdate.status` returns `{ registered: false }` without a service registered by setup. Otherwise it returns `{ registered: true, running, installed, previous, staged, armed, attempts, slot, now, rollback, waiting, failed, reports, rolledBack }`. `running` is the build serving the channel. `installed`, `previous` and `staged` are the builds of `ai`, `ai-prev` and `ai-next`. The remaining fields come from `update.json`, with `armed` as a build number. Missing values are `null`.
- `hostUpdate.now` does what `nostreka-ai update` does: the service checks the feed at once and installs a newer release without the 30-minute wait, still with the update slot. It returns `{ accepted: true }`, or `{ accepted: false, reason }` without a registered service, during an update attempt or while a rollback is pending. Without a newer release, `waiting` says so and `now` clears.
- `hostUpdate.rollback` does what `nostreka-ai rollback` does. It returns `{ accepted: true }` before anything changes. Within 15 seconds the service stops, and the known-good release rolls back as it starts again. The channel then closes, so read `hostUpdate.status` after reconnecting: `rolledBack` holds the outcome. It returns `{ accepted: false, reason }` without a registered service or when there is nothing to roll back.

There is no pause. The management channel needs a running engine and is not offered by a storage host, so repair a host whose release does not start over SSH with `nostreka-ai rollback`.

For a manually launched or browser-started service the installed command changes immediately and running processes keep their current code until they exit. Installation and startup keep the active release, the pending update and one previous release. Cleanup skips the running executable’s directory and unrecognized directories.

Development builds without a trusted key support explicit installation from a trusted extracted archive with `./nostreka-ai install`. Background browser updates skip unsigned development installations and installations signed with a different key.

## Run from source

Follow [Building Nostreka](BUILDING.md) to stage `build/nostreka-client/` for the browser and `build/seszat/` for an optional local host.

```sh
./run.sh                        # Browser with the staged client
./run.sh /path/to/project       # Also enable the staged local service
./run.sh --headless [--host-only] /path/to/project  # Service only, like serve
```

Use `NOSTREKA_BROWSER` for a custom browser and `NOSTREKA_CLIENT` for a directory containing `node` and `client/main.mjs`. To use another staged host, set `NOSTREKA_SESZAT` to its `seszat` executable and `NOSTREKA_SESSION` to its `nostreka-ai` executable.

## Local session boundary

The `nostreka-ai` helper verifies the local process, readiness proof, origin and environment before issuing a session with `orchestration:read`, `orchestration:operate` and `preview:operate`. The last scope allows control of server previews. It passes the session and a separate proof for native browser tools over a private pipe. The web service attaches without that proof. Pairing a remote browser grants no access to your personal tabs.

The helper revokes the browser session on disconnect. If cleanup is interrupted, it retries on the next verified start or attachment. Without another attachment, the session can remain valid until expiry.
