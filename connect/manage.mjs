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
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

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
    client = await Connect.restore(credentials);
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

async function manage() {
  check(process.stdin.isTTY && process.stdout.isTTY, "Use a private interactive terminal.");
  const { values: { origin } } = parseArgs({ options: { origin: { type: "string" } } });
  check(origin && new URL(origin).origin === origin, "Use connect manage --origin https://connect.example.org");
  console.log("Use an owner account separate from work hosts and agents.");
  const client = await manager(origin);
  if (!client) return;
  console.log("Manager verification:", client.signIn.phrase);
  for (;;) {
    const { devices } = await client.status();
    const pending = devices.filter(d => d.pending && (d.web || (d.operator && d.services.length)));
    const operators = devices.filter(d => d.operator && !d.pending && d.approvedBy === client.id);
    if (!operators.length) console.log("Run nostreka-ai connect pair --origin " + origin + " on your server and sign in using its link.");
    if (!pending.some(d => d.web)) console.log("For new web access, open " + origin + "/web-access and request access once for this account.");
    pending.forEach((d, i) => console.log(i + 1, d.web ? "Account web access" : "Server", d.name, "·", d.phrase));
    const answer = await terminal.question("Request number, Enter to refresh, or q to quit: ");
    if (answer.trim() === "q") return;
    const device = pending[Number(answer) - 1];
    if (!device) continue;
    console.log(device.name, "·", device.phrase);
    if (device.operator) {
      if (await confirm("Do these match the server terminal? Trust this server for " + device.services.join(", ") + "?")) {
        await client.approve(device, { trustOperator: true });
        console.log("Confirm these manager words and digits on the server:", client.signIn.phrase);
      }
      continue;
    }
    if (!operators.length || !await confirm("Do the words and digits match the web access request for this account?")) continue;
    const services = [];
    for (const host of operators) {
      for (const service of host.services) {
        if (service !== "host" && service !== "tet") continue;
        const label = service === "tet" ? "Tet" : "Conversations and agents";
        if (await confirm("Allow all browsers signed in to this account to use " + label + " on " + host.name + " (" + host.phrase + ")?")) {
          services.push({ host: host.id, service });
        }
      }
    }
    if (!services.length) continue;
    await client.approve(device, { services });
    console.log("Web access approved. Sign in to open your conversations.");
    return;
  }
}

process.umask(0o077);
manage().catch(error => {
  console.error(error instanceof SetupError ? error.message :
    error.status === 401 ? "Request expired or access ended. Use a trusted manager." :
    error.status === 409 ? "Access changed. Check the current manager and grants." :
    "Cannot manage Connect. Check the server and your private terminal.");
  process.exitCode = 1;
}).finally(() => terminal.close());
