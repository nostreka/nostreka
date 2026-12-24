<p align="center">
  <img src="overlay/nostreka/nostreka.svg" width="64" alt="Nostreka">
</p>
<h1 align="center">Nostreka</h1>
<p align="center">AI, domesticated. Your post-chatbot desk.</p>
<p align="center">
  <a href="https://nostreka.com/">Website</a> ·
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="HOST.md">Host guide</a> ·
  <a href="BUILDING.md">Build from source</a> ·
  <a href="LICENSE">MPL 2.0</a>
</p>

<p align="center">
  <a href="https://nostreka.com/">
    <img src="docs/assets/cover.jpg" width="100%" alt="Nostreka — AI, domesticated. Your post-chatbot desk.">
  </a>
</p>

[Nostreka](https://nostreka.com/) brings together your own machines, the AI subscriptions you already pay for, a personal assistant, and your real browser. Built on [Zen Browser](https://github.com/zen-browser/desktop) and Firefox, it runs your agent harnesses locally or across paired machines with shared rules and skills, isolated browser tabs, and zero product telemetry. Ordinary browsing needs no host and no AI account.

## What it does

- **Conversations live in your sidebar.** Keep agent threads beside localhost, pull requests and docs in Split View. Closing an idle tab leaves running work on its host; reopening it brings back unread replies and pending approvals.
- **Share browser tabs safely.** Watch an agent test a page, click **Take over** to step in, use **Private sign-in** to hide credentials from the agent and other viewers, or **Point out a change** directly on an element or image. [Set up Browser](HOST.md#install-browser-on-a-dedicated-host) on a Linux host to keep pages running when your computer sleeps.
- **Continue on another device.** Open [Remote tabs](HOST.md#work-on-a-remote-page) on your phone or in the web app to finish a form you started on your computer. With personal tabs you can browse on your own and invite an agent to a page when you need help.
- **Chat and Pro views on the same thread.** Switch between a quiet chat view and full work logs, Git changes, subagent tabs and device previews without changing the model or losing your draft.
- **Any harness, one setup.** Run the agent harnesses you already use (including [Codex CLI](https://developers.openai.com/codex/cli/), [Claude Code](HOST.md#use-a-local-claude-code-installation), Antigravity, OpenCode, and ACP agents) with shared rules, skills, and routing. Projects, files and conversation history stay on the computer running the host.
- **Work across computers without opening ports.** Pair another machine directly over HTTPS or link hosts through an optional end-to-end encrypted [Connect](https://github.com/nostreka/connect) relay with WebRTC and encrypted sidebar sync.
- **Optional personal assistant.** Enable [Tet](HOST.md#tet-as-a-personal-assistant) for semantic history search, shared rules and skills, scheduled reminders and embedded [Tasks](https://github.com/nostreka/tasks).

## Install

**Alpha · macOS (Apple silicon) and Linux (x86-64)**

### macOS (Apple silicon)

Install via [Homebrew](homebrew/README.md) (signed and notarized `Nostreka.app`):

```sh
brew install --cask nostreka/tap/nostreka
```

Or download the `.dmg` from [Browser · v0.1.0-alpha.44](https://github.com/nostreka/nostreka/releases/tag/v0.1.0-alpha.44).

### Linux (x86-64)

Download the standalone `.tar.gz` from [Browser · v0.1.0-alpha.44](https://github.com/nostreka/nostreka/releases/tag/v0.1.0-alpha.44) into a writable directory (updates apply automatically via [signed updates](updates/README.md)), or install `nostreka-bin` on Arch Linux from the [signed pacman repository](arch/README.md).

### Headless or additional hosts

To run agents on a remote or headless computer without installing the browser, install [Nostreka AI](HOST.md#install-nostreka-ai) in one command:

```sh
curl -fsSL https://nostreka.com/install-ai.sh | sh
```

Add `-s -- setup` to register a background service (`systemd --user` on Linux or `LaunchAgent` on macOS) and pair it with another device.

## Quick start

1. **Launch Nostreka.** It uses [Zen 1.27.1b](https://github.com/zen-browser/desktop/releases/tag/1.27.1b) and Firefox 162.0.1 with its own profile. To bring in bookmarks and history from Chrome, Firefox or Zen, or an existing Zen sidebar, open **☰ → Import browser data…**.
2. **Turn on a local host.** Open **Fleet** at the bottom of the sidebar (or **☰ → Fleet**) → **This computer & Sync** and choose **Install and enable Nostreka AI**. Nostreka downloads and verifies the signed [Nostreka AI](https://github.com/nostreka/nostreka/releases/tag/ai-v0.1.0-alpha.76) runtime automatically.
3. **Sign in to your agent CLI.** On the host computer, make sure [Codex CLI](https://developers.openai.com/codex/cli/) (`codex login`) is on your `PATH`, or set up your [local Claude Code installation](HOST.md#use-a-local-claude-code-installation).
4. **Start a conversation.** Press <kbd>Ctrl</kbd>+<kbd>T</kbd> or <kbd>⌘</kbd>+<kbd>T</kbd> and press Enter for a new draft, or select text on any page and choose **Ask about selection**. Pick a project folder below the title whenever a task needs one—even partway through a thread.

Useful shortcuts:

- <kbd>Ctrl</kbd>+<kbd>K</kbd> / <kbd>⌘</kbd>+<kbd>K</kbd> — search conversation titles and messages.
- <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>↓</kbd> / <kbd>⌥</kbd>+<kbd>⇧</kbd>+<kbd>↓</kbd> — open the next thread that waits for you. Press it again for the one after.
- **Threads** (or `?` beside it) — jump to **Waiting for you** for pending approvals, questions and tasks across Spaces.
- **☰ → Tools** (or <kbd>Ctrl</kbd>+<kbd>L</kbd> / <kbd>⌘</kbd>+<kbd>L</kbd> → `tools`) — open browser developer tools.
- **Preview** — inspect versioned HTML results or images beside the thread and mark changes inline.

## Repositories

| Repository | Role |
| --- | --- |
| [nostreka/nostreka](https://github.com/nostreka/nostreka) | Desktop browser (Zen/Firefox patches & overlay), conversation UI, Tet and the `nostreka-ai` runtime bundle. |
| [nostreka/seszat](https://github.com/nostreka/seszat) | Self-hosted headless engine and TypeScript SDK for coding agents (unofficial fork of T3 Code). |
| [nostreka/connect](https://github.com/nostreka/connect) | Rust device-pairing, WebRTC signaling, encrypted sidebar sync and end-to-end encrypted relay server. |
| [nostreka/mobile](https://github.com/nostreka/mobile) | Mobile client (Expo / React Native) for Nostreka AI and Seszat hosts (unofficial fork of T3 Code). |
| [nostreka/tasks](https://github.com/nostreka/tasks) | Local-first task ledger (`ntsk` CLI, TUI and MCP server) bundled with Nostreka AI (fork of Kata). |

## Documentation, verification and upgrading

- **Full guides:** [Conversation hosts & Tet (`HOST.md`)](HOST.md) · [Sync & Fleet (`connect/README.md`)](connect/README.md) · [Build from source (`BUILDING.md`)](BUILDING.md) · [macOS build (`BUILDING-macOS.md`)](BUILDING-macOS.md) · [Releasing (`RELEASING.md`)](RELEASING.md)
- **Current releases:** [Browser `v0.1.0-alpha.44`](https://github.com/nostreka/nostreka/releases/tag/v0.1.0-alpha.44) installs [Nostreka AI `ai-v0.1.0-alpha.76`](https://github.com/nostreka/nostreka/releases/tag/ai-v0.1.0-alpha.76) (build 1045, including [Seszat 1.2.47](https://github.com/nostreka/seszat/releases/tag/v1.2.47)). Nostreka AI updates separately and can keep running while the browser restarts.
- **Checksums and sources:** Every release publishes `SHA256SUMS`, per-file `.sha256` sidecars (`sha256sum -c FILE.sha256` on Linux, `shasum -a 256 -c FILE.sha256` on macOS) and matching source archives, including the [0.1a44 browser source](https://github.com/nostreka/nostreka/releases/download/v0.1.0-alpha.44/nostreka-ffa9cde88a2b9f22599c35a63e0360ebd524f399-source.tar). See [BUILDING.md#distribution](BUILDING.md#distribution) and [earlier browser sources](BUILDING.md#earlier-browser-sources).
- **Upgrading from earlier alphas:** If you run AI `0.1a5` or `0.1a6`, [upgrade the local host once from the terminal](HOST.md#keep-an-existing-installation) before enabling local conversations. Portal operators should [update operators before enabling the new web client](https://github.com/nostreka/connect/blob/v0.2.3/README.md#upgrade-from-022). If you run Tet, [check the Codex CLI version and profile requirements](HOST.md#tet-as-a-personal-assistant) before upgrading.

## Credits and license

Created by [Kacper Bąk](https://github.com/i-kacba). Built on the work of [Zen](https://github.com/zen-browser/desktop) and [Firefox](https://www.mozilla.org/firefox/) contributors. Nostreka is independent of both projects.

Seszat is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code), distributed under its [MIT license](seszat/T3-LICENSE). Nostreka and Seszat are independent of T3 Tools, Inc., which neither endorses nor maintains them.

Nostreka’s original code and icons are licensed under [MPL 2.0](LICENSE). Third-party components retain their original licenses. See the [trademark policy](TRADEMARK.md) for use of the name and logo.

Open `about:license` for component notices and the exact source archive name for your build. Download `nostreka-<revision>-source.tar` from the matching [browser release](https://github.com/nostreka/nostreka/releases) and follow the [build instructions](BUILDING.md).
