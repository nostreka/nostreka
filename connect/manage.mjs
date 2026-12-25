// SPDX-License-Identifier: MPL-2.0
// Run under a private owner account. A passphrase protects a backup at rest,
// not a running terminal from other processes with the same OS identity.
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Connect, fleetWarning } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

class SetupError extends Error {}
function check(ok, message) {
  if (!ok) throw new SetupError(message);
}

let hidden = false;
const terminal = createInterface({ input: process.stdin, terminal: true, historySize: 0,
  output: new Writable({ write(chunk, _, done) { if (!hidden) process.stdout.write(chunk); done(); } }) });
const confirm = async prompt => (await terminal.question(prompt + " [yes/no] ")).trim() === "yes";

async function password(prompt) {
  process.stdout.write(prompt);
  hidden = true;
  try { return await terminal.question(""); }
  finally { hidden = false; process.stdout.write("\n"); }
}

async function key(passphrase, salt) {
  const bytes = scryptSync(passphrase, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function manager(origin) {
  const dir = join(realpathSync(homedir()), ".nostreka-connect");
  const home = resolve(process.env.NOSTREKA_HOME);
  check(dir !== home && !dir.startsWith(home + sep), "Keep the manager outside NOSTREKA_HOME.");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077), "Use a private manager directory.");
  const path = join(dir, createHash("sha256").update(origin).digest("hex") + ".manager");
  const saved = lstatSync(path, { throwIfNoEntry: false });
  let client;
  if (saved) {
    check(saved.isFile() && saved.nlink === 1 && saved.uid === process.getuid() && !(saved.mode & 0o077),
      "Check the manager file permissions.");
    const box = readFileSync(path);
    const secret = await key(await password("Manager passphrase: "), box.subarray(0, 16));
    const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: box.subarray(16, 28) }, secret, box.subarray(28))
      .catch(() => { throw new SetupError("Wrong passphrase or damaged manager file."); });
    const credentials = JSON.parse(new TextDecoder().decode(data));
    check(credentials.origin === origin, "The manager belongs to a different server.");
    client = await Connect.restore(credentials, { originalOwner: true });
    if (!credentials.instance) {
      await client.status();
      if (client.credentials().instance) {
        const iv = randomBytes(12);
        const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, secret,
          new TextEncoder().encode(JSON.stringify(client.credentials())));
        const temp = path + "." + randomBytes(12).toString("hex");
        writeFileSync(temp, Buffer.concat([box.subarray(0, 16), iv, Buffer.from(encrypted)]),
          { mode: 0o600, flag: "wx", flush: true });
        try {
          check(readFileSync(path).equals(box), "Manager changed. Reopen the manager.");
          renameSync(temp, path);
        } catch (error) { unlinkSync(temp); throw error; }
      }
    }
  } else {
    client = await Connect.begin(origin, "Private terminal");
    console.log("Open this link yourself and compare the words and digits.");
    console.log(origin + "/sign-in?manage#" + client.id);
    console.log(client.signIn.phrase);
  }
  let status = await client.status();
  while (status.status === "sign-in") {
    await delay(1500);
    status = await client.status();
  }
  if (status.status === "pending") {
    if (!saved) await client.cancel();
    throw new SetupError("This account already has a manager. Use that trusted device.");
  }
  if (status.status === "first") {
    if (saved) console.log("Manager verification:", client.signIn.phrase);
    if (!await confirm("Do the words and digits match? Make this terminal the first manager without sync?")) {
      if (!saved) await client.cancel();
      return;
    }
    if (!saved) {
      console.log(fleetWarning);
      console.log("Keep a private backup of this encrypted file and your passphrase. Sign-in alone cannot recover it.");
      console.log(path);
      const passphrase = await password("New manager passphrase (at least 15 characters): ");
      check(passphrase.length >= 15 && passphrase === await password("Repeat passphrase: "),
        "Passphrases must match and be at least 15 characters.");
      const salt = randomBytes(16), iv = randomBytes(12);
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(passphrase, salt),
        new TextEncoder().encode(JSON.stringify(client.credentials())));
      check((await client.status()).status === "first", "Use the existing manager for this account.");
      // Persist before start. A lost response must never strand the first manager.
      writeFileSync(path, Buffer.concat([salt, iv, Buffer.from(encrypted)]), { mode: 0o600, flag: "wx", flush: true });
    }
    status = await client.start(null);
  }
  check(status.manager && !status.sidebar, "This device cannot manage Connect without sync.");
  return client;
}

async function person(origin) {
  // Unlock the existing Fleet manager in memory. Never enroll this terminal.
  const client = await Connect.begin(origin, "Personal contact");
  try {
    console.log("Sign in and verify the words and digits. Leave this device pending.");
    console.log(origin + "/sign-in?manage#" + client.id, client.signIn.phrase);
    while ((await client.status()).status === "sign-in") await delay(1500);
    const { hosts } = await client.unlockFleet(await password("Fleet passphrase: "));
    const names = new Map(hosts.map(h => [h.id, h.name]));
    const contacts = await client.personContacts();
    for (const [i, c] of contacts.entries()) {
      console.log(`${i + 1}. ${c.name ?? "Unnamed contact"} · ${c.mutual ? "connected" : "waiting for the other owner"} · ` +
        `your home ${names.get(c.home) ?? c.home}\n   ${c.peer}`);
    }
    const action = contacts.length ? (await terminal.question("Type allow or revoke: ")).trim() : "allow";
    check(["allow", "revoke"].includes(action), "Cancelled.");
    if (action === "revoke") {
      const contact = contacts[Number((await terminal.question("Contact number: ")).trim()) - 1];
      check(contact, "No contact selected.");
      check(await confirm(`Withdraw the contact with ${contact.name ?? contact.peer}?`), "Cancelled.");
      await client.withdrawPerson(contact.id);
      console.log("Access withdrawn. Connecting again needs new approval from both owners.");
      return;
    }
    const homes = hosts.filter(h => h.services.includes("tet"));
    for (const h of homes) console.log(h.name, h.id);
    const home = (await terminal.question("Your verified Tet home ID: ")).trim();
    check(homes.some(h => h.id === home), "Verify this home in Fleet first.");
    const peer = (await terminal.question("Full Tet home ID verified directly with the other owner: ")).trim();
    check(/^[\w-]{43}$/.test(peer) && home !== peer, "Check the other home ID.");
    const name = (await terminal.question("Private name for this person: ")).trim();
    check(name && name.length <= 60, "Use a name of 1–60 characters.");
    console.log("Your Tet may answer this person's Tet automatically, using your context visible from Personal, including visible projects.\n" +
      "They get no direct access to your history. Actions on your side still need your approval. Either of you can withdraw at any time.");
    check(await confirm(`Allow ${name} between ${home} and ${peer}?`), "Cancelled.");
    await client.personConsent({ home, peer, name });
    console.log("Consent saved. Both owners must allow the connection.");
  } finally {
    client.lock();
    await client.cancel().catch(() => {});
  }
}

async function manage() {
  check(process.stdin.isTTY && process.stdout.isTTY, "Use a private interactive terminal.");
  const { values } = parseArgs({ options: { origin: { type: "string" }, person: { type: "boolean" } } });
  const { origin } = values;
  check(origin && new URL(origin).origin === origin, "Use connect manage --origin https://connect.example.org");
  console.log("Use an owner account separate from work hosts and agents.");
  if (values.person) return person(origin);
  const client = await manager(origin);
  if (!client) return;
  console.log("Owner ID:", client.id);
  console.log("Read each full host ID directly from the trusted host. Enter a blank line when finished.");
  const hosts = [];
  for (;;) {
    const id = (await terminal.question("Host ID: ")).trim();
    if (!id) break;
    const { devices } = await client.status();
    const host = devices.find(d => d.id === id && d.operator && !d.blocked &&
      (d.pending || d.approvedBy === client.id));
    check(host && !hosts.some(h => h.id === id), "Check the host ID and sign-in.");
    const name = (await terminal.question("Private host name: ")).trim();
    check(name && name.length <= 60, "Use a name of 1–60 characters.");
    check(await confirm("Trust this host for " + host.services.join(", ") + "?"), "Cancelled.");
    if (host.pending) await client.trustOperator(id);
    hosts.push({ id, name, services: host.services });
    console.log("Verify the owner ID on that host:", client.id);
  }
  check(hosts.length && await confirm("Seal this list of verified hosts for your other devices?"), "Cancelled.");
  console.log(fleetWarning);
  const phrase = await password("Fleet passphrase (at least 15 characters): ");
  check(phrase.trim().length >= 15 && phrase === await password("Repeat passphrase: "),
    "Passphrases must match and be at least 15 characters.");
  await client.createFleetVault(phrase, hosts);
  console.log("Verified the encrypted vault. Sign in from the client to grant access.");
}

process.umask(0o077);
manage().catch(error => {
  console.error(error instanceof SetupError ? error.message :
    error.status === 401 ? "Request expired or access ended. Use a trusted manager." :
    error.status === 409 ? "Access changed. Check the current manager and grants." :
    "Cannot manage Connect. Check the server and your private terminal.");
  process.exitCode = 1;
}).finally(() => terminal.close());
