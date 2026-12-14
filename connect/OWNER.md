# Grant access from a server

Use either a [trusted Nostreka profile](README.md#connect-the-first-profile) or a private terminal to approve a server and its web services. Run the server commands from the extracted Nostreka AI package under the account that owns the service.

## Start without the desktop app

1. Open a private terminal on your own computer. It can be a different computer from the server. If you use the same server, sign in under a separate operating system account that only you control. Keep agents and the work host under their own account. Run this command from your own trusted copy of the package, using the HTTPS address of your Connect portal.

   ```sh
   ./nostreka-ai connect manage --origin https://connect.example.org
   ```

2. Open the link yourself. Verify the account, compare all four words and five digits and confirm on both screens. Only a new account can start this way. The terminal becomes its manager without sidebar sync. Set a long, unique passphrase.
3. On the server, start the service and run the [pair command](#grant-access-to-an-existing-browser) for that service. Open its link in a second tab and sign in to the same account. In the manager terminal press Enter to refresh, select the server request, compare its words and digits with the server terminal and approve. Compare the manager phrase on both terminals before confirming on the server.
4. Open `https://connect.example.org/web-access` on your own portal and choose **Request web access**. Refresh the manager terminal, select **Account web access** and compare the words and digits. Approve only the services you want to make available to all browsers signed in to that account. Choose **Open Nostreka AI**. Other browsers can now sign in without the manager.

Keep a private backup of the encrypted file in `~/.nostreka-connect/` and store the passphrase separately. Keep the manager account, its home directory and its copy of the package outside the reach of agents and work hosts. File permissions and encryption at rest cannot isolate a running terminal from other processes under the same user. Losing the only manager and its backup or forgetting the passphrase cannot be resolved by signing in again.

## Grant access to an existing browser

Start [Nostreka AI](../HOST.md#run-the-service-without-the-browser) and keep it running. In another terminal, use the same `NOSTREKA_HOME`. Choose one of these commands, replacing the example origin with the Connect address used by the browser.

```sh
# Host with its own Tet home
./nostreka-ai connect pair --origin https://connect.example.org --name Studio

# Host running with --host-only, available for work from another Tet home
./nostreka-ai connect pair --origin https://connect.example.org --name Worker --host-only

# Separate Tet home running with serve --config
./nostreka-ai connect pair --origin https://connect.example.org --name Home --tet /srv/home/config.json
```

For a terminal manager, continue with steps 3 and 4 above. For a trusted Nostreka profile, follow these steps.

1. Open the printed link on a trusted device. Check the server address and sign in to the intended account.
2. On the manager, open **Tools → Connected computers… → Devices → Incoming request**. Compare the four words and five digits with the terminal. Check the services, select **I see the same words and digits** and choose **Approve**.
3. Compare the approving computer’s words and digits with the second prompt in the terminal. Answer `yes` only if they match.
4. For the [web portal](README.md#open-a-personal-host-on-the-web), approve **Web access** once for the account. For native devices, use **Devices → [device name] → Manage access**. Grant **Conversations and agents** on its hosts and **Tet** on its home. To let that home run work on another host, explicitly grant **Allow Tet to run tasks here**.

A paired service reconnects when it starts. Its private binding stays on the offering computer. Keep the directory containing a standalone Tet configuration private and use a separate directory for each home. Connect uses an outbound encrypted channel, so the receiving computer needs no host address or session file.

## Add a shared Seszat host

Run this as the account that owns the running Seszat installation. `SESZAT_HOME` defaults to `~/.local/share/seszat`. Use a separate `NOSTREKA_HOME` for each operator if you run several installations.

```sh
./nostreka-ai connect pair --seszat --origin https://connect.example.org --name Studio
```

For a shared installation, select the existing person by roster subject. Verify that the Connect account belongs to that person. Never infer the mapping from a name alone. On a personal installation, the operator checks that the host has no shared or archived conversations belonging to another person. Complete the [approval](#grant-access-to-an-existing-browser) above.

Pairing starts the operator unless you pass `--no-listen` for a supervised installation. Repeating the same pairing reuses the saved binding. After reboot, run `./nostreka-ai connect listen --seszat` under the same account and with the same `NOSTREKA_HOME`, for example as a supervised service. It waits for the original installation to return after a server restart. Each active channel has its own scoped Seszat session. After 30 days the operator retires the session and reconnects only while the original grant and local identity remain valid. It never resends interrupted work. The operator keeps its token in memory and records a random label so it can retire that session after a crash. It never needs a copy of the previous browser session.

### Start the Seszat operator at login

This is optional for `pair --seszat`. The operator can start before Seszat and waits for it to come online. A local `serve` or a separate Tet home already starts its own Connect support.

Run `./nostreka-ai install` first. Use the absolute command path it prints in place of the example below. Keep the `ai` symlink in the path so the next start uses the installed release. The examples assume the default data directory. If you paired with a custom `NOSTREKA_HOME`, set that same absolute path in the service environment.

**Linux.** Save `~/.config/systemd/user/nostreka-connect.service` under the account that paired the host.

```ini
[Unit]
Description=Nostreka Connect for Seszat

[Service]
ExecStart="/home/alex/.local/share/nostreka/ai/nostreka-ai" connect listen --seszat
Restart=on-failure
RestartSec=10s

[Install]
WantedBy=default.target
```

Run `systemd-analyze --user verify ~/.config/systemd/user/nostreka-connect.service`, then `systemctl --user daemon-reload` and `systemctl --user enable nostreka-connect.service`. At the next login check `systemctl --user status nostreka-connect.service`.

**macOS.** Save `~/Library/LaunchAgents/org.nostreka.connect.plist` under the account that paired the host.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>org.nostreka.connect</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/alex/.local/share/nostreka/ai/nostreka-ai</string>
    <string>connect</string><string>listen</string><string>--seszat</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
</dict>
</plist>
```

Run `plutil -lint ~/Library/LaunchAgents/org.nostreka.connect.plist`. Log out and back in to load it. Check `launchctl list org.nostreka.connect`.

### Disconnect a paired service

Revoke the intended grant in **Devices**. Keep the operator and host online until cleanup finishes. To unlink a whole operator, use `./nostreka-ai connect unpair` for a local host, `./nostreka-ai connect unpair --seszat` for a separate installation or `./nostreka-ai connect unpair --tet /srv/home/config.json` for a standalone Tet home. Independent pairings and assigned sessions remain in place.

## Direct invitations and private web deployments

The remaining instructions cover installations with their own reachable HTTPS endpoints and a directory-based operator. Use `./nostreka-ai connect DIR COMMAND` for this mode. It is independent of `connect pair` and opens no listener. [Start with a server](#start-with-a-server-instead) only for a new Connect account.

## Configure a local operator

Create a private directory (`DIR`, mode `0700`) containing a regular `owner.json` file (`0600`). Both must belong to the user running the command. Use absolute local paths and trusted HTTPS origins without paths or trailing slashes. Omit unused services and omit `webOrigin` unless you want to open the personal web app from Connect.

```json
{
  "origin": "https://connect.example.org",
  "name": "Studio operator",
  "webOrigin": "https://web.example.org",
  "hosts": [
    { "name": "Studio", "home": "/srv/studio", "origin": "https://studio.example.org" }
  ],
  "tet": {
    "config": "/srv/studio/userdata/secrets/tet/config.json",
    "url": "https://web.example.org"
  }
}
```

- `origin` at the top level is Connect. For each running personal Seszat host, give a unique name, its local home (the directory containing `userdata`) and an HTTPS origin that reaches that same host. Use the [direct person mapping](#map-a-person-for-a-direct-invitation) for homes with other people’s conversations, including archived ones.
- For Tet, give its private configuration and an HTTPS `url` that reaches this Tet home. `./nostreka-ai serve` without `--host-only` creates `userdata/secrets/tet/config.json` with Connect enabled. Set `url` to `webOrigin` to let [the web service](#open-the-web-app-from-connect) carry Tet on the same origin. A browser can receive one Tet home at a time.
- Set `webOrigin` before enrollment. It is the private HTTPS address of the web app, and the approving browser sees it. Arrange HTTPS access to each service separately. Connect does not proxy traffic to any of them.

## Send a direct invitation

1. Run `./nostreka-ai connect DIR enroll`. Open the printed URL in a trusted browser, check the Connect address and sign in with Clerk using the receiving profile’s account. Confirm the request. Run `./nostreka-ai connect DIR list` and expect `pending`.
2. In the **receiving profile**, open **Tools → Connected computers**. It must be able to approve devices. Select the operator request and compare all four words and five digits with `enroll`. Check the exact web address if present. Stop on any mismatch. Confirm the match and choose **Approve**. This operator can offer services only to this profile. It receives no sidebar, host access or device management rights.
3. Run `./nostreka-ai connect DIR list` again. Expect `connected`. Match the approving computer’s words and digits to its row in `devices`. Use the **browser’s** full ID and phrase below. The top-level `id` belongs to the operator.

```sh
./nostreka-ai connect DIR approve ID 'WORD WORD WORD WORD 01234' --host Studio --tet
```

Choose only the grants you want. Repeat `--host NAME` for additional hosts. Each lets the recipient read conversations and run agents. `--tet` grants Tet access independently. Use a separate operator directory for each receiving profile.

Keep the browser online. The operator encrypts the invitation for that profile. A successful command confirms submission only. Verify receipt in the browser within ten minutes. Personal host pairing keys expire after five minutes.

## Map a person for a direct invitation

After enrollment, verify the signed-in person’s identity and take `accountId` from the connected operator’s `list` output. Match it manually to the intended person already on the host’s roster. Add an entry like this to `hosts` before issuing access.

```json
{
  "name": "Team",
  "home": "/srv/team",
  "origin": "https://team.example.org",
  "person": {
    "accountId": "REPLACE_WITH_VERIFIED_CONNECT_ACCOUNT_ID",
    "prefix": "team:",
    "subject": "member-42"
  }
}
```

Use the host’s configured subject `prefix` including the final colon and the exact roster `subject` without that prefix. Never infer the mapping from a display name or email. The operator checks `accountId` against Connect and verifies the session as that person on the running host. Use `--host Team` in the approval command. The browser receives a 30-day session for that person. Clerk through Connect is the only sign-in.

[Revoke every affected grant](#revoke-access) before changing a mapping or removing someone from the roster. Neither change triggers operator reconciliation.

## Open the web app from Connect

After a browser approves this operator with its `webOrigin`, run the web service on the same machine and forward `webOrigin` to its port (4822 unless you pass `--port`).

```sh
./nostreka-ai web --connect DIR
```

It attaches to the running `serve` with the same `NOSTREKA_HOME`. Add `--host-only` if `serve` used it. If set, `NOSTREKA_WEB_ORIGIN` must equal `webOrigin`. Only this operator’s Connect account can sign in, and each web browser still needs [approval on the host](../HOST.md#open-conversations-on-the-web).

When `tet.url` equals `webOrigin`, the same origin also accepts native Tet requests (`POST /call`) from browsers holding this operator’s Tet grant. Web sessions cannot use that route.

### Serve assigned hosts

To serve hosts that an administrator assigned to this account instead of a local `serve`, add `"webConfig": "/absolute/path/web.json"` to `owner.json`. Make that file private (`0600`). Run the web service with a separate `NOSTREKA_HOME` that holds no host and without `--host-only`.

```json
{
  "accountId": "REPLACE_WITH_VERIFIED_CONNECT_ACCOUNT_ID",
  "hosts": [
    {
      "environmentId": "REPLACE_WITH_HOST_ENVIRONMENT_ID",
      "name": "Team",
      "url": "https://team.example.org",
      "auth": { "type": "bearer", "token": "REPLACE_WITH_SESSION_TOKEN" },
      "person": { "subject": "member-42", "expiresAt": "REPLACE_WITH_SESSION_EXPIRY" }
    }
  ]
}
```

`accountId` must equal this operator’s verified account from `list`. Each host needs a session with exactly `orchestration:read` and `orchestration:operate`. On a shared host, issue it for the admitted person and place its `token` and `expiresAt` in the private configuration. Keep session output in an owner-only file. Set `person.subject` to the roster subject without the prefix. For a personal host, omit `--subject` and `person`.

```sh
umask 077
./seszat auth session issue --base-dir /srv/team --subject team:member-42 \
  --scope orchestration:read --scope orchestration:operate --ttl 30d --json > /private/path/session.json
```

An optional `tet` object with `url`, `token`, `owner` and `homeEnvironmentId` adds a Tet home. Its home host must be listed in `hosts`.

### When web access ends

The web service checks this operator in Connect every 30 seconds. If Connect removes the operator, rejects it or reports a different account, all web sessions end and the service refuses requests until restarted. During a temporary outage the running service retries. Previously approved sessions keep working until expiry. Starting the web service and signing in through Connect require a connection. Changing the operator, `webOrigin` or assigned hosts also ends existing web sessions. Run `./nostreka-ai web revoke ID` to end one browser’s access. Revoking a host or Tet grant leaves web approval in place. For assigned hosts, also revoke their sessions on each host.

## Start with a server instead

If `list` shows `first` after sign-in, stop if you expected an existing account. Check the origin and account. Choose once for a new account.

- `./nostreka-ai connect DIR start --sidebar` creates an empty encrypted sidebar. The operator holds its key. Include `--sidebar` when approving a browser to share it and grant device management.
- `./nostreka-ai connect DIR start` keeps the operator as sole manager for service-only approvals. The CLI cannot enable sharing later.

[Sign in from a new profile](README.md#add-another-profile). Match its ID and phrase to exactly one pending browser in `list`. Use that ID and quoted phrase with `approve`. Include all intended grants at once (`--sidebar`, `--host NAME`, `--tet`, or a combination). This manager can approve only pending browsers. The CLI’s `--sidebar` option also grants device management. The browser offers these permissions separately.

## Revoke access

Use the recipient’s full browser ID on each issuing machine. Revoke a grant before replacing it, changing the mapping or removing the person from Seszat. Keep the original paths and configuration until revocation succeeds.

```sh
./nostreka-ai connect DIR revoke ID Team
./nostreka-ai connect DIR revoke ID Studio
./nostreka-ai connect DIR revoke ID --tet
```

To remove a device from Connect, use a browser manager or run `./nostreka-ai connect DIR remove ID` as a manager. Use another manager to remove this operator. Removal cannot erase downloaded data.

Keep `./nostreka-ai connect DIR reconcile --watch` running on each granting machine. It checks Connect membership immediately and 30 seconds after each pass. Offline grants may remain usable. Restore connectivity and local services, then run `./nostreka-ai connect DIR reconcile` to retry pending revocations. If Connect rejects the operator with HTTP 401, reconciliation attempts to revoke all its grants and reports lost authorization. Verify revocation at the services before retiring the operator.

Keep `owner.sqlite` private (`0600`). It holds credentials and grant records. Never repoint configured paths at different homes.

After an interrupted approval, check `list`, reconcile and verify each service before retrying. An operator approved by a browser can resend to that browser after revocation. An initial manager cannot repeat approval for an enrolled profile. For an expired, never-approved enrollment, use a fresh directory. Repeating `enroll` returns the original ten-minute request.
