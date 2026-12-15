# Pair browser profiles with Connect

Each Nostreka profile has its own device key. Use the same Connect server and account on every device. Signing in identifies the account. A trusted device decides which services and encrypted data another device can use. Choose recognizable names without sensitive details. Connect sees device names, approvals and service connections.

## Connect the first profile

1. Open **Tools → Connected computers… → Devices**. Enter the HTTPS address of your [Connect server](https://github.com/nostreka/connect) if needed and choose **Sign in to Nostreka**. Keep the existing server address on a paired profile.
2. Check the address and account in the sign-in tab. Confirm only a request you started.
3. Return to **Devices** and choose **Trust this computer**. If you expected an existing account and see a first-device prompt, stop and check the server and account.

The first trusted profile can manage devices. Use **Sync** to choose what it shares. If a server manages enrollment, see [Start with a server instead](OWNER.md#start-with-a-server-instead).

## Add another profile

Sign in on the new profile and leave **Waiting for approval** open. On a manager, open **Devices → Incoming request**. Compare all four words and five digits on both computers. If they match, select **I see the same words and digits**, choose access and select **Approve**. Requests expire after ten minutes.

- **Manage devices** allows approvals and removals. Grant it only to computers you trust to give others access.
- **Share sidebar** shares Spaces, Essentials, folders, pinned and ordinary tabs, and Split View. Closing a shared tab closes it elsewhere too.
- **Bookmarks** and **Browsing history** each require a separate grant and a local choice under **Sync**. Existing sidebar readers do not automatically receive either.
- **Conversations and agents** lets this device read conversations and run agents on a particular host. **Tet** connects it to one Tet home. Neither requires sidebar sync.

## Use a host or Tet from another machine

On the computer offering a service, open **Hosts → This computer**. If necessary, choose **Install Nostreka AI**, then **Use this computer as a host** and **Link this host**. If you already have a Tet home, choose **Offer tools to Tet instead of hosting Tet here**. For a computer without a browser, a running Seszat installation or a separate Tet home, use [the operator commands](OWNER.md#grant-access-to-an-existing-browser).

Check the pairing words and digits. In **Devices → [device name] → Manage access**, grant each receiving device access to the hosts and Tet home it needs. **Allow Tet to run tasks here** lets the selected Tet home start and manage its own work on that computer. It does not grant another browser access to the host.

Keep the operators running. A grant makes the service available. Current operators open encrypted channels on demand, try a direct WebRTC connection and use an encrypted relay when needed. Neither computer needs an inbound port or a VPN. The host stops accepting requests when it loses contact with Connect, including after at most 15 seconds of silent control loss on the new transport.

If a send was interrupted, reconnect to the original host. The client can check the original message ID without sending the command again. If the result is still unknown, check the conversation before sending again. A relay limit leaves direct connections available.

**Add a host manually** creates an independent connection. Removing a Connect grant does not revoke a separate pairing.

### Switch an assigned profile

Link the original hosts and Tet home first. On a shared host, select the [same Seszat person](OWNER.md#add-a-shared-seszat-host). Keep the previous assignments in place. In **Hosts**, choose **Check Connect access**. The browser checks the full set of environments, the person on each host and the owner and environment of the Tet home. A missing or mismatched connection blocks the switch.

Choose **Use Connect after restart**, then restart Nostreka yourself. The profile keeps its draft identities and verifies the approved connections again. Check your existing conversations and Tet before retiring any independent sessions. **Use previous assignments after restart** requires the original assignments and valid credentials.

## Open a personal host on the web

During setup, open `/web-access` on your Connect portal and choose **Request web access**. Compare the four words and five digits with your trusted manager or [private terminal](OWNER.md#start-without-the-desktop-app). Approve only the intended services for **Web access**. Existing web approvals already count. Check them before upgrading because they apply to all browsers signed in to that account.

Open the portal and sign in to the same account on any browser. The manager can be offline. Each tab gets temporary encrypted channels, without sidebar sync, device management or native access. Sign out on shared computers.

Grant **Tet** to open the contact, its messages and attachments. A separate **Conversations and agents** grant on each work host opens that host’s threads. Following a task link from Tet requires web access on the original work host. A tools grant to Tet does not give the browser this access. Remove the last web grant for a service to disconnect all tabs from it.

Some installations use [a private web address](OWNER.md#open-the-web-app-from-connect) instead. They require separate approval on the host for 24 hours.

## What stays and what changes

Shared URLs include query strings and fragments. Review open tabs before merging. Cookies, passwords, private windows, container tabs, local files and unsent drafts stay local. Conversation and saved result tabs share references. Opening them requires access to the original host.

The browser keeps local changes offline and merges them when it reconnects. Access to a conversation still requires its host.

Once every enrolled sidebar reader and manager has reported support for incremental sync, a manager with sidebar access can convert the encrypted snapshot automatically. This includes offline devices, which must connect with an updated client at least once. After conversion, the browser uploads only changed encrypted blocks and a new manifest. Older versions can no longer edit that account’s synced data. Upgrade the client if it reports an incompatible sync version. Keep the same Connect origin and data directory throughout the upgrade.

## Recover a profile

On a manager sharing the sidebar, choose **Sync → Create recovery key**. Store the key privately outside the profile. A new key replaces the previous one. Removing the device that created it also invalidates it.

Sign in to the same account on a new profile and choose **Waiting for approval → Use a recovery key**. The single-use key restores sidebar access and device management. Additional data needs its current encryption keys. Host sessions and service grants must be authorized separately. Remove lost devices and create a fresh recovery key.

## Remove access

In **Devices → [device name] → Manage access**, choose **Revoke** for a service or **Remove device** to remove the device and the operators it approved. Keep a working manager and a sidebar reader. Removing a reader rotates the key for future updates. Already downloaded data remains on the device.

Connect closes revoked channels and refuses reconnection. An offline operator cleans up its sessions when it reconnects. Check independently paired sessions and [direct invitations](OWNER.md#revoke-access) separately. Keep the issuing installation intact until revocation finishes.
