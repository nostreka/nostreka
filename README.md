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

Nostreka puts web pages, conversations and interactive results in the same vertical tab bar. It builds on [Zen Browser](https://github.com/zen-browser/desktop) and runs its own conversation client. [Nostreka AI](HOST.md) runs agents, Tet or both on a local or remote computer.

## Using Nostreka

- Use **Tools → Import from Zen** to preview a profile and choose its sidebar, bookmarks or history. The sidebar includes Spaces, folders, split groups, Essentials, pins and ordinary web tabs. Sign in to sites separately.
- Use **Tools → Connected computers** to [install a local host](HOST.md#install-nostreka-ai), [pair a personal host directly](HOST.md#pair-a-personal-host-directly) or sync browsers with an optional [Connect server](connect/README.md).
- On a machine without a browser, extract the trusted AI archive and run `./nostreka-ai setup` inside it. Choose what to run and optionally pair from another device. [Existing host requirements](HOST.md#keep-an-existing-installation) apply before switching.
- Press <kbd>Ctrl</kbd> + <kbd>T</kbd> or <kbd>⌘</kbd> + <kbd>T</kbd> to open a URL, search the web or find a conversation. Press Enter in the empty field for a blank draft. With text in the field, select **New conversation** to review it before sending.
- Paste several lines into the new tab field to open a [draft](HOST.md#start-a-conversation). If the selected host disconnects, the draft stays on this computer.
- Select a passage on a page and choose **Ask about selection**. Edit the quote, optionally include a link and review the host and model before sending.
- Switch between **Chat** and **Pro** in the same thread without changing the model. **Pro** includes the [full model picker and work log](HOST.md#start-a-conversation). Drop files into a conversation or paste an image to attach it.
- With [Web access](HOST.md#open-conversations-on-the-web) enabled for your account, sign in to the Connect portal to open **Tet** and **Threads** in any browser.
- Select the folder below the title to [choose a project](HOST.md#choose-a-project). You can do this partway through a conversation.
- Open **Preview** to try an interactive result or point to a change in an image while writing your reply.
- Ask the agent to use the browser. Its pages appear under the conversation in an isolated session. To [share a tab](HOST.md#browse-with-an-agent) you already have open, right-click the tab and choose **Share with agent**.
- Switch back to the page while the agent works. Its tab stays open and marks questions that need an answer. Closing an idle conversation moves it to Settled. Find it again under **Threads**.
- Open an interactive HTML result beside the source in Split View. Find it again under **Library → Files** or search by title. The file opens at its latest version. A message always opens the version it showed.

## Development status

**Pre-alpha · Linux x86-64 and Apple silicon · Source only**

The browser uses [Zen 1.26b](https://github.com/zen-browser/desktop/releases/tag/1.26b) and Firefox 162.0 with its own profile. **Automatic security updates are off by default.** Use a separate test profile and rebuild for security fixes. There is no public update service.

Browsing requires no AI account. The [browser package](BUILDING.md#browser-package) includes the conversation client. Pair it with an existing computer, or [install Nostreka AI](HOST.md#install-nostreka-ai) to run agents on this one. The independent [Nostreka AI service](BUILDING.md#nostreka-ai-service) runs [Seszat](https://github.com/nostreka/seszat), Tet and a web client. It can stay up when you quit or replace the browser. Configure the agent provider on the host. [Connect](https://github.com/nostreka/connect) handles sign-in with Clerk, encrypted connections between computers and optional sync.

## Credits and license

Created by [Kacper Bąk](https://github.com/i-kacba). Built on the work of [Zen](https://github.com/zen-browser/desktop) and [Firefox](https://www.mozilla.org/firefox/) contributors. Nostreka is independent of both projects.

Seszat is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code), distributed under its [MIT license](seszat/T3-LICENSE). Nostreka and Seszat are independent of T3 Tools, Inc., which neither endorses nor maintains them.

Nostreka’s original code and icons are licensed under [MPL 2.0](LICENSE). Third-party components retain their original licenses. See the [trademark policy](TRADEMARK.md) for use of the name and logo.
