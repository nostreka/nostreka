<p align="center">
  <img src="overlay/nostreka/nostreka.svg" width="72" alt="">
</p>
<h1 align="center">Nostreka</h1>
<p align="center">An open-source desktop browser for working with coding agents.</p>
<p align="center">
  <a href="BUILDING.md">Build from source</a> ·
  <a href="HOST.md">Conversation hosts</a> ·
  <a href="connect/README.md">Sync computers</a> ·
  <a href="LICENSE">MPL 2.0</a>
</p>

Nostreka puts web pages, conversations and interactive results in the same vertical tab bar. It builds on [Zen Browser](https://github.com/zen-browser/desktop) and uses a separate local process for agent work.

## Using Nostreka

- Use **Tools → Import from Zen** to preview a profile and choose its sidebar, bookmarks or history. The sidebar includes Spaces, folders, split groups, Essentials, pins and ordinary web tabs. Sign in to sites separately.
- Use **Tools → Connected computers** to pair another browser with your own [Connect server](connect/README.md) or add a [conversation host](HOST.md).
- Press <kbd>Ctrl</kbd> + <kbd>T</kbd> or <kbd>⌘</kbd> + <kbd>T</kbd> to open a URL, search the web or find a conversation. Press Enter in the empty field for a blank draft. With text in the field, select **New conversation** to review it before sending.
- Paste several lines into the new tab field to open a [draft](HOST.md#start-a-conversation). If the selected host disconnects, the draft waits on this computer for the same project.
- Select a passage on a page and choose **Ask about selection**. Edit the quote, optionally include a link and send it to Codex in Supervised mode.
- Select the folder above the message field to [choose a project](HOST.md#choose-a-project). You can do this partway through a conversation.
- Ask the agent to use the browser. Its pages appear under the conversation in an isolated session. To [share a tab](HOST.md#browse-with-an-agent) you already have open, right-click the tab and choose **Share with agent**.
- Switch back to the page while the agent works. Its tab stays open and marks questions that need an answer. Closing an idle conversation moves it to Settled. Find it again under **Threads**.
- Open an interactive HTML result beside the source in Split View. Find it again under **Library → Files** or search by title. The file opens at its latest version. A message always opens the version it showed.

## Development status

**Pre-alpha · Linux x86-64 and Apple silicon · Source only**

The browser uses [Zen 1.26b](https://github.com/zen-browser/desktop/releases/tag/1.26b) and Firefox 162.0 with its own profile. **Automatic security updates are off by default.** Use a separate test profile and rebuild for security fixes. There is no public update service.

Browsing requires no AI account. Local conversations use [Seszat](HOST.md), built from pinned T3 sources, and an existing Codex CLI sign-in. [Build instructions](BUILDING.md) cover the standalone browser, host and combined development package.

## Credits and license

Created by [Kacper Bąk](https://github.com/i-kacba). Built on the work of [Zen](https://github.com/zen-browser/desktop) and [Firefox](https://www.mozilla.org/firefox/) contributors. Nostreka is independent of both projects.

Seszat is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code), distributed under its [MIT license](seszat/T3-LICENSE). Nostreka and Seszat are independent of T3 Tools, Inc., which neither endorses nor maintains them.

Nostreka’s original code and icons are licensed under [MPL 2.0](LICENSE). Third-party components retain their original licenses. See the [trademark policy](TRADEMARK.md) for use of the name and logo.
