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

[Nostreka](https://nostreka.com/) puts web pages, conversations and interactive results in the same vertical tab bar. It builds on [Zen Browser](https://github.com/zen-browser/desktop) and runs its own conversation client. [Nostreka AI](HOST.md) runs agents, Tet or both on a local or remote computer.

## Nostreka 0.1a6

**Alpha for Linux x86-64 and macOS on Apple silicon**

- [Browser · v0.1.0-alpha.6](https://github.com/nostreka/nostreka/releases/tag/v0.1.0-alpha.6) includes the conversation client. It uses [Zen 1.26b](https://github.com/zen-browser/desktop/releases/tag/1.26b) and Firefox 162.0 with its own profile. Browsing requires no AI account.
- [Nostreka AI · ai-v0.1.0-alpha.5](https://github.com/nostreka/nostreka/releases/tag/ai-v0.1.0-alpha.5) includes [Seszat 1.2.8](https://github.com/nostreka/seszat/releases/tag/v1.2.8), Tet, the web client and the Connect operator. [Install it](HOST.md#install-nostreka-ai) on the computer that runs your agents and configure your provider there. Skip this download if you already use a remote host.

For coding agents, you can [use your local Claude Code installation](HOST.md#use-a-local-claude-code-installation). If you run Tet, [check the Codex CLI version and profile](HOST.md#tet-as-a-personal-assistant) before upgrading the host.

Download the [0.1a6 browser source](https://github.com/nostreka/nostreka/releases/download/v0.1.0-alpha.6/nostreka-b0acad7e48991a9c096b9e038212b7cfc1c8b5c7-source.tar) or find the [matching sources](BUILDING.md#distribution) and `SHA256SUMS` on each release page. Download your package and its `.sha256` file into the same directory. Check it with `sha256sum -c FILE.sha256` on Linux or `shasum -a 256 -c FILE.sha256` on macOS. Replace `FILE` with the full package name.

For browser versions 0.1a2 through 0.1a5, see [earlier browser sources](BUILDING.md#earlier-browser-sources).

On Arch Linux x86_64, [install `nostreka-bin` from the signed pacman repository](arch/README.md) to receive browser updates with system upgrades.

Install standalone browser downloads in a writable location. If your older build has no updater, quit Nostreka and replace the whole installation once at the same path. Keep your profile. The standalone browser applies [signed updates](updates/README.md) on the next normal restart. Local builds keep the updater disabled by default. [Nostreka AI updates separately](HOST.md#storage-and-updates) and can keep running while the browser restarts.

## Using Nostreka

- Use **Tools → Import from Zen** to preview a profile and choose its sidebar, bookmarks or history. The sidebar includes Spaces, folders, split groups, Essentials, pins and ordinary web tabs. Sign in to sites separately.
- Use **Tools → Connected computers** to [install a local host](HOST.md#install-nostreka-ai), [pair a personal host directly](HOST.md#pair-a-personal-host-directly) or sync browsers with an optional [Connect server](connect/README.md).
- On a machine without a browser, extract the trusted AI archive and run `./nostreka-ai setup` inside it. Choose what to run and optionally pair from another device. [Existing host requirements](HOST.md#keep-an-existing-installation) apply before switching.
- Press <kbd>Ctrl</kbd> + <kbd>T</kbd> or <kbd>⌘</kbd> + <kbd>T</kbd> to open a URL, search the web or find a conversation. Press Enter in the empty field for a blank draft. With text in the field, select **New conversation** to review it before sending.
- Paste several lines into the new tab field to open a [draft](HOST.md#start-a-conversation). If the selected host disconnects, the draft stays on this computer.
- Select text on a page and choose **Ask about selection** to add it to a new or existing thread, or to Tet. You can keep the page beside the conversation and include its link when you send.
- Select text in a message and choose **Reply with quote**. Preview attached images in the draft. While a message is [queued](HOST.md#start-a-conversation), you can withdraw it or bring it back to edit.
- Switch between **Chat** and **Pro** in the same thread without changing the model. **Pro** includes the [full model picker and work log](HOST.md#start-a-conversation). Drop files into a conversation or paste an image to attach it.
- If your server runs the [Connect 0.2.0 portal](HOST.md#open-conversations-on-the-web), grant your account **Web access** to open **Tet** and **Threads** in any browser.
- Select the folder below the title to [choose a project](HOST.md#choose-a-project). You can do this partway through a conversation.
- Open **Preview** to try an interactive result or point to a change in an image while writing your reply.
- Ask the agent to use the browser. Its pages appear under the conversation in an isolated session. To [share a tab](HOST.md#browse-with-an-agent) you already have open, right-click the tab and choose **Share with agent**.
- Open [**Threads**](HOST.md#return-to-a-conversation) to find a question or an unread reply. From a conversation, press <kbd>Ctrl</kbd> + <kbd>K</kbd> or <kbd>⌘</kbd> + <kbd>K</kbd> to search titles and messages. Select a match to jump to the passage.
- Open an interactive HTML result beside the source in Split View. Find it again under **Library → Files** or search by title. The file opens at its latest version. A message always opens the version it showed.

## Credits and license

Created by [Kacper Bąk](https://github.com/i-kacba). Built on the work of [Zen](https://github.com/zen-browser/desktop) and [Firefox](https://www.mozilla.org/firefox/) contributors. Nostreka is independent of both projects.

Seszat is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code), distributed under its [MIT license](seszat/T3-LICENSE). Nostreka and Seszat are independent of T3 Tools, Inc., which neither endorses nor maintains them.

Nostreka’s original code and icons are licensed under [MPL 2.0](LICENSE). Third-party components retain their original licenses. See the [trademark policy](TRADEMARK.md) for use of the name and logo.

Open `about:license` for component notices and the exact source archive name for your build. Download `nostreka-<revision>-source.tar` from the matching [browser release](https://github.com/nostreka/nostreka/releases) and follow the [build instructions](BUILDING.md).
