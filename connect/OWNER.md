# Grant access from a server

Use either a [trusted Nostreka profile](README.md#connect-the-first-profile) or a private terminal to approve a server and its web services. Run the server commands from the extracted Nostreka AI package under the account that owns the service.

## Start without the desktop app

1. Open a private terminal on your own computer. It can be a different computer from the server. If you use the same server, sign in under a separate operating system account that only you control. Keep agents and the work host under their own account. Run this command from your own trusted copy of the package, using the HTTPS address of your Connect portal.

   ```sh
   ./nostreka-ai connect manage --origin https://connect.example.org
   ```

2. Verify the origin and full terminal ID in the sign-in tab. A new account can start with this terminal as manager without sidebar sync. Protect the local manager file with a long, unique passphrase.
3. Start each service and run its [pair command](#grant-access-to-an-existing-browser). Check the account and paste the full host ID from the trusted host terminal into the manager. Check the offered services and enter a private name. On the host, paste the full owner ID directly from the manager.
4. Finish the list and choose a separate Fleet encryption passphrase. **We cannot retrieve, reset or change it or recover encrypted data after its loss.** A browser can then [unlock and request access](README.md#open-a-personal-host-on-the-web) without keeping the first computer online.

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
2. Before setting up Fleet, compare the incoming request's words and digits with the terminal and approve the offered services. If Fleet is already set up, unlock it, choose **Add computer** and paste the full **Host ID** from the trusted host terminal. Confirm the services and private name.
3. Paste the full **Owner ID** from the trusted profile into the host terminal. When setting up Fleet for the first time, verify the full **Host ID** before sealing the list.
4. Unlock Fleet in the installed app. Review and confirm the proposed host roles once. Every subsequent unlock applies those choices, including for newly paired computers. **Tet may run agents here** controls access from the Tet home. Switching it off or choosing **Revoke** withdraws that access. Storage hosts serve all paired Tet, conversation and tools hosts. The terminal manager only sets up Fleet.
5. Unlock on each [receiving profile](README.md#add-another-profile) or [web browser](README.md#open-a-personal-host-on-the-web) to connect to the new host.

A paired service reconnects when it starts. Its private binding stays on the offering computer. Keep the directory containing a standalone Tet configuration private and use a separate directory for each home. Connect uses an outbound encrypted channel, so the receiving computer needs no host address or session file.

## Share a dedicated Firefox with work hosts

This optional setup needs a compatible Seszat server, a Nostreka client with the embedded viewer, and one [Remote Tabs service](https://github.com/nostreka/remote-tabs#dedicated-firefox-for-thread-tabs) per owner next to their Tet home. Use the same revision as the [viewer](../client/remote-tabs.sha256). Check the pairing first using **Tet may run agents here**.

1. Find the work host's tools grant in the Tet home's `tet.sqlite` with the read-only query `SELECT name, environmentId, routeId FROM tet_work_hosts`. Match the environment ID to the intended host. Use the `routeId` for the grant settings below.
2. On the Tet service set `NOSTREKA_GECKO_SOCKET` to the absolute path of the Firefox service's private `gecko.sock`. Set `NOSTREKA_GECKO_GRANTS` to the selected grant ID or a comma-separated list for several work hosts.
3. On each work host set `NOSTREKA_GECKO_GRANTS` to its **one** selected grant ID on the Connect listener. Set `NOSTREKA_GECKO_RELAY` to the same absolute path on the listener and Seszat server, for example `/home/alex/.local/state/nostreka-browser/relay.sock`. Leave `SESZAT_GECKO_SOCKET` unset there. It selects a directly attached browser and takes precedence.
4. Start the services with these settings. Connect creates the relay socket when both ends agree. Its parent directory must be private to the service account (mode `0700`). Keep both sockets outside workspaces. Any process with access to one can operate the browser.

Open a public HTTPS page from a thread, then select the tab under that thread. **Take over** and **Hand back** change who can act on the same document. Logins start isolated per work host and thread. Sharing logins affects new tabs across all connected work hosts for this owner. Existing tabs retain their original setting. This version does not support local development ports, file pickers or password and one-time code fields.

Revoking the tools grant disconnects the route. To disable only the browser, remove the grant from the Tet configuration and unset the relay on the work host for the next service start. A disconnect leaves the remote documents in Firefox. Close unwanted tabs before removing access.

## Connect two people’s Tets

Both owners need a verified Tet home in Fleet on the same Connect installation, under separate accounts. Choose someone you trust with answers based on your Personal memory. Each owner runs the following command on their own trusted computer.

```sh
./nostreka-ai connect manage --origin https://connect.example.org --person
```

1. Open the printed link, verify the terminal ID, sign in and unlock Fleet in the terminal. Leave the temporary terminal pending. The command cancels it on exit.
2. Exchange the full public IDs of your **Tet homes** directly with each other. Verify both IDs. Keep your passphrase and device credentials private.
3. Select your own home, paste the other home’s ID, type `allow`, choose a unique private name and confirm. The connection starts after both owners have confirmed.

Ask Tet to send a question to that name. Your home saves it locally before sending. If either home is offline, both must come online again for delivery. Tet retries with the same message ID and brings the answer to the original conversation. The receiving Tet answers from Personal memory without giving the sender history, tools or browser access. Any request to act goes to the receiving owner’s Personal conversation for a decision. Saying what to reply and authorizing an action are separate choices.

To withdraw, run the command again with the same IDs and type `revoke`. Either owner can end access. Reconnecting requires two new approvals. Outstanding questions stay bound to the old connection.

## Add a shared Seszat host

Run this as the account that owns the running Seszat installation. `SESZAT_HOME` defaults to `~/.local/share/seszat`. Use a separate `NOSTREKA_HOME` for each operator if you run several installations.

```sh
./nostreka-ai connect pair --seszat --origin https://connect.example.org --name Studio
```

For a shared installation, select the existing person by roster subject. Verify that the Connect account belongs to that person. Never infer the mapping from a name alone. On a personal installation, the operator checks that the host has no shared or archived conversations belonging to another person. Complete the [approval](#grant-access-to-an-existing-browser) above.

Pairing starts the operator unless you pass `--no-listen` for a supervised installation. Repeating the same pairing reuses the saved binding. After reboot, run `./nostreka-ai connect listen --seszat` under the same account and with the same `NOSTREKA_HOME`, for example as a supervised service. It waits for the original installation to return after a server restart. The operator keeps a scoped Seszat session per active grant. Parking a channel leaves that session available for the next open. Withdrawal of the grant retires the session. After 30 days the operator retires the session and reconnects only while the original grant and local identity remain valid. It never resends interrupted work. The operator keeps its token in memory and records a random label so it can retire that session after a crash. It never needs a copy of the previous browser session.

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

## Upgrade from 0.1a5

Plan one coordinated maintenance window. Keep access to the original owner keys. No production account should be assumed to be the only one.

1. Inventory all accounts, owner profiles, native readers, host bindings and independently issued credentials. Record each full owner and host ID from the trusted endpoints. Check that the retained manager key matches each host's local `managerId` and that the Connect origin, installation ID and salt are pinned. If a pin is missing or different, keep that host isolated and verify the owner locally before pairing it again.
2. Let active work finish. Download and verify the [new host archive](../HOST.md#keep-an-existing-installation). The old updater requires Python files, so install from the extracted archive while the old service is stopped and the machine is isolated. Stop or isolate **every** old operator and local web service, including dormant processes and hosts that may wake later. Prevent automatic restarts of old binaries. Closing the relay alone cannot guarantee that an old direct channel has stopped.
3. Drain traffic, stop the old Connect writer and take a consistent private backup of the database including committed WAL data. Back up profiles and bindings. Older backups may contain readable names and addresses. Keep the same origin, Clerk issuer and account policy. Start the compatible [Connect server](https://github.com/nostreka/connect) with the matching API 5 web package. Keep unrelated reverse-proxy routes intact.
4. Check every account and retained reader against the inventory. The transition retires old service routes, Web devices, pending requests, invitations and recovery credentials. It preserves native credentials and encrypted sync data. Do not start the old server on the upgraded database.
5. Start the updated services with external access and outbound Connect traffic still isolated. Verify the active build, original environment ID, endpoint and Tet home. Run `./nostreka-ai connect DIR reconcile` from the matching new package for every old owner directory. This revokes all issued direct sessions and unused invitations recorded there. The new CLI cannot reconcile against a running 0.1a5 engine with a pending database migration. Keep the installation isolated until reconciliation succeeds. Review independent manual pairings separately.
6. Update the clients. Use the original local owner profile or its encrypted terminal manager file. Verify the full host IDs and services locally and seal the list. To obtain an existing operator's ID, compute the unpadded base64url SHA-256 digest of the UTF-8 string `credentials.publicKey` in its private binding. Never copy or print the binding itself.
7. Reconnect each verified operator to the upgraded directory. Keep its `<binding>.fleet.sqlite` with the private binding, including in backups. This file records withdrawals across restarts. Confirm that old sessions cannot resume, then issue fresh grants. Check the original conversations and synced tabs on each authorized reader before reopening traffic. The separate local web app needs fresh approval.

## Serve assigned hosts

Use the following fields in a private assignment file. Keep separate sessions for every consumer.

```json
{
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

Each host needs a session with `orchestration:read` and `orchestration:operate`. To allow control of server browser previews, add `--scope preview:operate` only for the environment owner. Leave other people's sessions at the two conversation scopes. On a shared host, issue it for the admitted person and place its `token` and `expiresAt` in the private configuration. Keep session output in an owner-only file. Set `person.subject` to the roster subject without the prefix. For a personal host, omit `--subject` and `person`.

```sh
umask 077
./seszat auth session issue --base-dir /srv/team --subject team:member-42 \
  --scope orchestration:read --scope orchestration:operate --ttl 30d --json > /private/path/session.json
```

An optional `tet` object with `url`, `token`, `owner` and `homeEnvironmentId` adds a Tet home. Its home host must be listed in `hosts`.
