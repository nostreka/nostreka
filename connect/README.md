# Pair browser profiles with Connect

Use the same HTTPS origin and account on each device. Signing in at `/login` lets you list opaque device IDs, check connection state and request a block. Unlocking Fleet grants this device access to Tet and its allowed tools, conversations on every conversation host and Space files on every storage host. The first computer can be offline.

## Connect the first profile

1. Choose **Sign in to Nostreka** at the bottom of the sidebar or **Tools → Fleet… → Devices**. Check your [Connect server](https://github.com/nostreka/connect), sign in in the separate tab and confirm only a request you started.
2. Return and choose **Trust this computer** only for a new account. If you expected an existing account, stop. A fresh account cannot take over an existing host.
3. [Link your hosts](#use-a-host-or-tet-from-another-machine). Use an independently verified terminal on each host to check its full ID and the original owner's ID. Check the offered services and give each host a private name.
4. Choose **Set up Fleet**. Use a long, unique encryption passphrase of at least 15 characters. Keep it separate from sign-in. **We cannot retrieve, reset or change the passphrase or recover encrypted data after its loss.** Keep private backups. You can add hosts later without changing the passphrase.

**Unlock Fleet automatically on this computer** is selected by default during setup and unlock. Leave it checked to have Nostreka protect a derived key in this profile so anyone using the profile can open Tet, conversations and files. On a shared computer, clear the checkbox before unlocking — Nostreka remembers this choice across visits and restarts, and you can change it later in Fleet without unpairing. **Lock Fleet** clears the saved unlock key and ends access to conversations on this computer; **Browser Sync** pauses separately. Your existing pairings stay in place.

While Fleet is unlocked, you can edit your own Rules & Skills in every Space from the installed browser and the web app, including in a temporary tab. Locking Fleet, disconnecting or removing the device ends this. If Tet home runs an older version, the client asks you to allow editing for each Space.

A [private terminal](OWNER.md#start-without-the-desktop-app) can initialize service access without sidebar sync.

## Change who has access

Every computer with an unlocked Fleet can manage it. Pairing a host, changing roles and granting or removing access ask for the Fleet passphrase if you last typed it on this computer more than 30 minutes ago. Unlocking with the passphrase starts the same 30 minutes. Using Fleet does not extend them, and automatic unlock does not start them. After you type it, the browser finishes the change you chose. Turning on tab, bookmark or history sync on a computer for the first time counts as granting access. Pausing, resuming and turning off any of them does not.

The passphrase opens the vault with two keys. The first opens the names and the list of hosts, and automatic unlock may save it. The second opens the owner's credentials. No computer saves it, so a lost computer with automatic unlock cannot act as the owner. [Block it](#remove-access) to end its access. A computer taken within 30 minutes of typing the passphrase, or one with a program recording the keyboard, can still expose the owner.

**After upgrading,** type the passphrase once on each computer. The first one to do so changes the vault for the whole Fleet, and older browsers cannot open it. Update every computer first. Until an older browser is updated, it keeps syncing tabs but cannot reach remote hosts. The computer that set up Fleet moves to its own key at the same time and keeps its tabs, bookmarks and host access. Web and phone sessions stay signed in.

## Add another profile

Start sign-in on the new computer. Return to that profile and unlock with your encryption passphrase. The profile enrolls its own key and gets all available content. Unlocking with the passphrase adds any missing routes. Existing routes keep their IDs.

Browser data stays on this computer until you turn it on under **This computer & Sync → Browser Sync**. Web tabs cannot receive sync keys.

## Choose what a browser syncs

Unlock Fleet, open **This computer & Sync → Browser Sync** and turn on **Tabs**, **Bookmarks** or **Browsing history**. Each is a separate choice for this computer, and no other computer has to approve it. The first computer creates the shared data. If the browser uses assigned hosts, [verify the assignments](#switch-an-assigned-profile) and restart first.

- **Tabs** shares full URLs, Essentials, folders, pinned and ordinary tabs, and Split View. The first time, this computer's tabs join the shared ones. Existing workspace IDs and tab assignments stay intact. Turning tabs off later does not separate them. Closing a shared tab or deleting a shared folder affects every computer that syncs tabs.
- **Bookmarks** and **Browsing history** work without tabs. Deleting a shared bookmark or clearing shared history also affects the other computers.
- Private windows, unsent drafts, saved sign-ins, pairings and access to hosts are not part of sync.

**Pause sync** stops all of it on this computer. You can turn off any of the three while sync is paused, Fleet is locked or the computer is offline, and turn it back on, without the passphrase. After you resume, changes made during the pause sync for everything still turned on. To keep the history from that time on this computer, turn off **Browsing history** before you resume. Turning it on again later also shares visits from the time it was off.

If this profile contains a tab set protected by the operating system, sync pauses in both directions for tabs, bookmarks and history. Viewing the set after authenticating does not lift that protection. Local data and your choices stay intact. Host and Tet access continue, and you can still block or remove another computer. The lock applies only on this computer. Earlier copies on other devices may still be accessible.

## Add a computer to an existing Fleet

Unlock in the installed application, then choose **Add computer**. On the machine running the service, choose **This computer**. The private local broker exchanges and verifies both IDs once. Complete sign-in for that service and review its roles, whether Tet may run agents there, Space files access and private name before confirming.

For a headless server, run the [pair command](OWNER.md#grant-access-to-an-existing-browser) there. Paste the entire **Host ID** from that trusted terminal into Fleet once. Review the roles and private name, then paste the full **Owner ID** from Fleet back into the terminal. If the list changed elsewhere, Fleet refreshes the affected part so you can check your choices and try again without locking and unlocking. This computer and your other computers connect to the new host right away, keeping existing route IDs. On existing web and phone sessions, open **Fleet** and unlock it to reach the new host. Sync stays optional.

To choose or change **Tet home** among verified online computers after setup, use the **Tet home** section in Fleet. Before moving Tet home, Fleet shows what stays on the previous home (memory, conversations, tasks, reminders, files, backups and host identity — nothing is copied automatically) and which connections and personal contacts are affected. Contacts with other people's Tets are never moved silently and must be withdrawn before moving Tet home. A sleeping or unlisted home keeps its saved role; after manually removing the active home, Fleet offers the remaining eligible computers.

### Link your agent computers

Pairing a Nostreka AI host links it to your other participating hosts in both directions. Fleet asks once about computers already paired. It remembers your answer. On each computer, **Link to my other computers** lets you change that choice independently of Tet's access.

Nostreka AI must start Seszat on both computers. You can keep an existing Seszat data folder. In a shared environment, the paired account must map to the environment owner. Fleet shows beside the switch if you need to update the host or start Seszat through Nostreka AI.

A linked computer can read threads and start agents on the others with automatic approval. Turning off the switch or removing either computer ends that access and stops work started through the link when the receiving host confirms the change. A network interruption leaves running work alone. Links made by hand take precedence and keep their own permissions.

## Use a host or Tet from another machine

On the computer offering a service, use **Fleet → This computer & Sync → Link this host** or [the operator commands](OWNER.md#grant-access-to-an-existing-browser) for a headless machine, existing Seszat installation or separate Tet home. Choose **Offer tools to Tet instead of hosting Tet here** if you already have a home. Granting a Tet home permission to run work on a host does not give a browser access to its threads.

Keep the operators running. They open encrypted channels on demand, try WebRTC and use an encrypted relay when needed. Neither computer needs an inbound port or VPN. If a send is interrupted, check its outcome on the original host before trying again. **Add a host manually** creates an independent pairing.

### Switch an assigned profile

Link the original hosts and Tet home first. On a shared host, select the [same Seszat person](OWNER.md#add-a-shared-seszat-host). Keep the previous assignments in place. Unlock Fleet and choose **Devices → Check Connect access**. The browser checks the full set of environments, the person on each host and the owner and environment of the Tet home. A missing or mismatched connection blocks the switch.

Choose **Use Connect after restart**, then restart Nostreka yourself. The profile keeps its draft identities and verifies the approved connections again. Check your existing conversations and Tet before retiring any independent sessions. **Use previous assignments after restart** requires the original assignments and valid credentials.

## Open a personal host on the web

Open the trusted Connect address and sign in. The website returns to the same tab. Enter the Fleet passphrase there. This browser gets access to all current Fleet content.

- **Remember this browser** saves an encrypted credential for new tabs and later visits. Anyone using this profile can open conversations, change computer settings, edit Space files and edit Rules & Skills. Choose **Account → Lock this browser** to end access across tabs.
- **Don’t remember** keeps the same access only in the current tab across reloads (duplicating the tab, restoring a closed tab or restarting the browser does not keep access). Close or lock the tab to end access.

Without Tet, the web client opens a new thread on the computer you chose last. To change it, pick another computer above an empty new thread. The choice is forgotten when access on this browser or tab ends.

Connect ends sessions after 30 days without use. Active use keeps the session alive; background status polling does not extend the 30-day timer. Resuming a session keeps its existing access. To reach a host added later or manage Fleet, open **Account → Fleet** and unlock it with your passphrase (no sign-out needed).

The website keeps the Fleet passphrase, management keys and conversation data out of the saved credential. Each tab checks access again when it resumes. Ordinary conversation drafts stay in memory and are cleared when you reload or close the tab; in a remembered browser, unsaved Space file edits and sealed reply drafts are encrypted in browser storage so they survive reload and are cleared when locked or access ends. On the web, changing who has access asks for your passphrase again after 30 minutes.

Locking ends local access immediately, even offline, and leaves your account signed in. To sign out of your account as well, choose **Account → Sign out of your account…** (which also locks this browser). If the browser loses its site data or cannot reach Connect during removal, log out the old session in Fleet on another device.

Only use a computer and site you trust. The browser runs the client delivered by this origin. Code that replaces the client could capture the passphrase or content. The service carrying encrypted data and someone controlling sign-in cannot use those alone to decrypt content or authorize a new recipient. A weak passphrase can be guessed offline. A compromised service can interrupt access or withhold a block. Hosts and models see the work they process.

## What stays and what changes

Shared URLs include query strings and fragments. Review open tabs before merging. Cookies, passwords, private windows, container tabs, local files and unsent drafts stay local. Conversation and saved result tabs share references. Opening them requires access to the original host.

The browser keeps local changes offline and merges them when it reconnects. Access to a conversation still requires its host.

Once every enrolled sidebar reader and manager has reported support for incremental sync, the browser can convert the encrypted snapshot automatically. This includes offline devices, which must connect with an updated client at least once. After conversion, the browser uploads only changed encrypted blocks and a new manifest. Older versions can no longer edit that account’s synced data. Upgrade the client if it reports an incompatible sync version. Keep the same Connect origin and data directory throughout the upgrade.

## Use the host on this computer

After you grant conversation access, unlock Fleet once with Connect available on this computer. The installed browser then connects directly to the local Nostreka AI server as the same Seszat person. If the local connection fails, the browser can use Connect and switches back when the server is ready. Other computers still use Connect.

If Connect is down, the browser can reopen local conversations with the saved unlock key or your Fleet passphrase. **Lock Fleet** ends this access too. Starting a new agent still requires a working model provider. Managing Fleet and reaching remote hosts require Connect.

## Change the Connect server

In **Fleet**, open the menu with the server's address and choose **Change Connect server**. This works while the server is down and on the only computer that manages it. The browser stops contacting that server and shows the sign-in for another one. Your tabs, bookmarks, history and drafts stay.

The new server gets a new device identity. Keys and grants never move between servers, so approve computers and choose what to sync again. A computer running Nostreka AI stays linked to its old server until you [pair it again](OWNER.md#grant-access-to-an-existing-browser).

The old access stays encrypted in this profile. **Return to …** or signing in to the same address brings it back without a new approval, also after you cancel the new sign-in. To give up the access, return and choose **Disconnect this computer**.

## Remove access

Use **Remove computer**, **Log out** for sessions, or **Remove device** under **Technical details** in Fleet (and role switches for host roles). You can also remove computers, log out sessions and block lost devices while reviewing roles. If a device is missing, choose **Block lost computer** in Fleet or sign in at `/login` and request a block by its full ID. Blocking does not need the passphrase. The directory can deny access immediately. Treat the block as pending on each host until it has received and enforced it. A disconnected operator checks grants again before resuming remote service. Direct local access checks the last grant and withdrawals recorded on this computer, so a change made elsewhere takes effect once it arrives here.

Remove blocked sidebar readers in Fleet to rotate keys before sharing new data. A block cannot erase downloads, old keys, computer names the device already knew or independent pairings. Check the [one-time upgrade steps](OWNER.md#upgrade-from-01a5) for older direct invitations.

A client refuses Fleet settings older than the newest version it has opened or saved, so Connect cannot bring back access you withdrew. A client that has not seen your latest change cannot tell. Changes made by a client older than this check are not numbered. Update every client that unlocks Fleet.
