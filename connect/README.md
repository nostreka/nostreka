# Pair browser profiles with Connect

Connect treats each Nostreka profile as a separate computer. Sign in with Clerk through Connect. Use the same Connect HTTPS address and account for all your profiles. Signing in alone grants no access. Pick names you can recognize and avoid sensitive details. Connect can see names and approval relationships. The browser encrypts the sidebar and service invitations.

## Connect the first profile

1. Open **Tools → Connected computers → Connect**. Enter a name and the Connect server address, then choose **Continue** and **Sign in to Connect**.
2. Check the address and account in the sign-in tab. Confirm only a request you started. Return to **Tools → Connected computers**.
3. If asked **Trust this first computer?**, choose whether to **Share this sidebar**, then select **Trust this computer**. This profile can approve and remove devices either way. You can start sharing later with **Share this sidebar…**.

## Add another profile

Repeat steps 1 and 2 in the new profile. Leave **Waiting for approval** open. In a profile that can approve devices, open **Connected computers** and select the request. Compare **all four words and five digits** on both screens. Names can repeat. Stop if anything differs.

Confirm the match, select one or both options and choose **Approve**.

- **Share sidebar** merges Spaces, folders, Essentials, tabs and layout settings. Closing a shared tab closes it elsewhere too. The new profile can also approve and remove devices. Only a profile sharing the sidebar can pass it on.
- **Share this computer’s conversation host** lets the new profile read conversations and run agents on this computer’s online, personal Seszat host. Enter its reachable HTTPS address. Host access alone leaves the sidebar local and gives no device management rights.

If a server manages enrollment, follow [the operator instructions](OWNER.md#start-with-a-server-instead). Requests expire after ten minutes. For an expired request, choose **Cancel** and start again.

## Use a host or Tet from another machine

A profile that can approve devices can [trust a separate operator](OWNER.md#grant-access-to-an-existing-browser) on each machine. Each operator can send encrypted invitations for personal hosts, your own account on a shared Seszat host, or Tet. If the request lists a web address, verify it with the administrator before approving. You can receive several hosts and one Tet home. Trust only services you intend to use. The browser accepts their invitations automatically.

The profile needs a direct connection to each service. Connect does not relay conversations. For a shared host, the administrator [maps your verified Connect account to your Seszat person](OWNER.md#add-a-shared-seszat-host). You use the same Clerk sign-in through Connect. The shared host session expires after 30 days. Ask the administrator for a fresh invitation when it expires.

Keep the receiving profile online. Invitations expire after ten minutes and personal host pairing keys after five. Check **Conversation hosts** for the host and choose where new conversations start. An offline host reconnects automatically. If pairing fails, check the address and permissions with the issuer before requesting fresh access. **Forget** removes a saved connection locally.

## Open a personal host on the web

An operator can offer a private web address for its host. Open that address, choose **Open Connect**, sign in with Clerk and select the computer. Only the Connect account that enrolled the operator can sign in. The first time, the page shows a request that must be [approved where the web service runs](../HOST.md#open-conversations-on-the-web). Approval lasts 24 hours.

Sidebar sharing, host invitations, Tet access and web approval are independent grants. Revoking one leaves the others in place.

## What stays and what changes

Shared web addresses include query strings and fragments. Review open tabs before merging. Cookies, passwords, private windows, container tabs, local files and unsent drafts stay local. Conversation and saved result tabs share references. Opening them requires access to the original host.

While Connect is offline you can keep working. The browser merges sidebar changes on reconnect. Keep a working manager and a second trusted sidebar reader if you share a sidebar. Clerk sign-in alone cannot recover the encryption key.

## Remove access

Use **Remove** on a trusted manager or **Disconnect this computer** on the departing profile. Keep the last manager and last sidebar reader enrolled. Removing a reader rotates the key for future updates. Local tabs and previously downloaded data remain. Removing a profile also removes operators it approved.

A host or Tet session can still work while the granting machine is offline. Reconnect each granting browser and its host, wait for pending revocations to clear and [reconcile each operator](OWNER.md#revoke-access). For urgent removal, revoke access directly at the service. Check independently paired sessions separately.

If access was removed, let cleanup finish, then choose **Disconnect this computer** before signing in again. If the profile cannot unlock Connect, reopen the browser before trying again. Keep the profile intact while revocations are pending.
