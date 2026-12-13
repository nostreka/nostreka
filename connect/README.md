# Share a sidebar with another computer

Connect is an optional, self-hosted service. One data directory holds one person's sidebar. Use separate test profiles for this pre-alpha. Pairing merges the tabs already on each computer. Changing or closing one of those tabs affects the other computer too.

## Run a private server

From this checkout, use Node.js 24 or newer with its built-in SQLite module.

```sh
node connect/server.mjs ~/.local/share/nostreka-connect
```

The service listens on `127.0.0.1:8765`. Pass a port as the second argument to change it. Keep the data directory private. The server creates a random `setup-key` file for the first computer and removes it once used.

For multiple computers, put the service behind a private HTTPS origin you control. Forward `POST /v1/*`, including the Authorization header. Allow 4 MiB requests and a response time of at least 30 seconds for long polling. Keep authorization headers and request bodies out of logs. For local testing, the browser also accepts `http://127.0.0.1:8765`. Each computer needs the same origin. On a second computer a loopback address requires a tunnel to the same server.

## Pair

1. Open **Tools → Connected computers**. Name this computer, enter the server origin, select **This is the first computer** and enter the setup key.
2. On the other computer open the same dialog, enter a different name and the same origin, then select **Get pairing code**.
3. Enter that code on the first computer. To let the new computer work with the local conversation host too, select **Share this computer’s conversation host** and enter its [private HTTPS origin](../HOST.md#connect-to-another-host). This permits the new computer to read conversations and run agents on this host.
4. Choose **Approve** within five minutes. Only approve a computer you trust with every shared tab.

Each computer can open its own Space and select a different tab. If the server is unreachable, keep working. On reconnect the browser compares the local sidebar with its last saved copy and merges changes per field. For the same field, the last accepted change wins. A close takes precedence over an older edit. A page with an unsaved form recognized by Firefox stays open locally after a remote close.

## What travels

Connect synchronizes Spaces, regular folders, Essentials, pinned and ordinary web tabs, their order, split groups and three sidebar preferences (side, new tab button position and single toolbar). Shared URLs include query strings and fragments. A pinned tab shares its saved destination. New pages load on demand in the receiving computer's own session.

A conversation tab contains only its environment ID, thread ID and position in the strip. Each computer needs its own permission to open the thread. An unpaired host shows a placeholder. An unreachable host reconnects in place. The host must confirm settlement before another computer closes the tab.

A Space remembers references to saved HTML results. Each reference contains a host ID and the ID of the first revision. An open result tab points to the specific revision it displays. File names, contents and the version list come from the original host using the receiving computer’s own session.

Cookies, passwords, private windows, local files, browsing history, scroll positions, form contents, unsent drafts, container tabs and conversation sessions stay on their original computer. Connect skips loopback pages and URLs with embedded credentials.

## Trust and recovery

The browser encrypts the sidebar and device names with AES-256-GCM. It uses a fresh nonce and authenticates the revision. The pairing code derives a one-time ticket and a separate wrapping key. The server sees device identifiers, request times, revision numbers and encrypted payload sizes. A TLS proxy also sees the bearer credentials for requests it handles.

When you share a host, your browser verifies that the address serves the local environment. A separate encrypted invitation carries the host address and a single-use pairing key valid for five minutes. The receiving browser redeems the key directly over HTTPS. The shared snapshot contains a public device label for revocation. No host session token travels through Connect.

Each profile protects its key and access credential using Firefox's secret decoder ring. Keep at least one working profile. There is no password recovery or server-side copy of the decryption key. Losing all paired profiles means starting a new sidebar with a fresh data directory.

Use **Remove** on the computer that shared its host to revoke both the host session and sidebar access. A removal elsewhere reaches the granting browser when that browser next syncs. **Disconnect this computer** clears its local Connect credentials. Manage independently paired host sessions on their respective hosts. Both leave the browser's own tabs and history in place. The service protects the last paired profile against accidental removal. Revocation cannot erase data already received or rotate a leaked key. If a device or key is compromised, begin again with a fresh server directory and trusted profiles.

The server stores the latest encrypted snapshot in `connect.sqlite`. It has no account system, public directory or backup service.
