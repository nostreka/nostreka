# Grant access from a server

Run `./nostreka-ai connect DIR COMMAND` from the extracted Nostreka AI package on the machine that owns the services. This standalone operator uses the bundled runtime and opens no listener. Use a private terminal. Usually an [existing browser](README.md) approves the operator. [Start with a server](#start-with-a-server-instead) only for a new Connect account.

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

- `origin` at the top level is Connect. For each running personal Seszat host, give a unique name, its local home (the directory containing `userdata`) and an HTTPS origin that reaches that same host. Use the [shared host setup](#add-a-shared-seszat-host) for homes with other people’s conversations, including archived ones.
- For Tet, give its private configuration and an HTTPS `url` that reaches this Tet home. `./nostreka-ai serve` without `--host-only` creates `userdata/secrets/tet/config.json` with Connect enabled. Set `url` to `webOrigin` to let [the web service](#open-the-web-app-from-connect) carry Tet on the same origin. A browser can receive one Tet home at a time.
- Set `webOrigin` before enrollment. It is the private HTTPS address of the web app, and the approving browser sees it. Arrange HTTPS access to each service separately. Connect does not proxy traffic to any of them.

## Grant access to an existing browser

1. Run `./nostreka-ai connect DIR enroll`. Open the printed URL in a trusted browser, check the Connect address and sign in with Clerk using the receiving profile’s account. Confirm the request. Run `./nostreka-ai connect DIR list` and expect `pending`.
2. In the **receiving profile**, open **Tools → Connected computers**. It must be able to approve devices. Select the operator request and compare all four words and five digits with `enroll`. Check the exact web address if present. Stop on any mismatch. Confirm the match and choose **Approve**. This operator can offer services only to this profile. It receives no sidebar, host access or device management rights.
3. Expand **Verify this computer on a server** in that profile. Run `./nostreka-ai connect DIR list` again. Expect `connected`. Match the browser’s full ID and phrase to its row in `devices`. Use the **browser’s** values below. The top-level `id` belongs to the operator.

```sh
./nostreka-ai connect DIR approve ID 'WORD WORD WORD WORD 01234' --host Studio --tet
```

Choose only the grants you want. Repeat `--host NAME` for additional hosts. Each lets the recipient read conversations and run agents. `--tet` grants Tet access independently. Use a separate operator directory for each receiving profile.

Keep the browser online. The operator encrypts the invitation for that profile. A successful command confirms submission only. Verify receipt in the browser within ten minutes. Personal host pairing keys expire after five minutes.

## Add a shared Seszat host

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

[Sign in from a new profile](README.md#add-another-profile). Expand **Verify this computer on a server** in the waiting profile. Match its full ID and phrase to exactly one pending browser in `list`. Use that ID and quoted phrase with `approve`. Include all intended grants at once (`--sidebar`, `--host NAME`, `--tet`, or a combination). This manager can approve only pending browsers. A browser with sidebar access can then approve separate operators.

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
