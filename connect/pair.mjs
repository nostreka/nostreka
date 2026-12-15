// SPDX-License-Identifier: MPL-2.0
import { DatabaseSync } from "node:sqlite";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { webSecret } from "../shared/transport.mjs";
import { spawn } from "node:child_process";
import { mkdirSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

export const bindingPath = (home, external) => join(home, "userdata/secrets", external ? "seszat.json" : "connect.json");

export function binding(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error("Unsafe Connect credentials.");
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

// Pair, cancel and unpair may finish in different processes. Never discard a
// binding written while we waited for Connect or for a person to confirm.
function removeBinding(file, previous) {
  using lock = new DatabaseSync(file + ".pair.lock", { timeout: 0 });
  lock.exec("BEGIN EXCLUSIVE");
  if (JSON.stringify(binding(file)) !== JSON.stringify(previous)) throw new Error("Binding changed.");
  unlinkSync(file);
}

// Pin upgraded v1 bindings under the same lock as unpair. Another process
// may have installed a different key while we were waiting for the server.
export function pinBinding(file, saved, client) {
  if (!file || saved.credentials.instance || !client.credentials().instance) return;
  using lock = new DatabaseSync(file + ".pair.lock", { timeout: 1000 });
  lock.exec("BEGIN EXCLUSIVE");
  const current = binding(file);
  const credentials = client.credentials();
  if (current?.credentials.publicKey !== credentials.publicKey) throw new Error("Binding changed.");
  if (!current.credentials.instance) {
    const temp = file + "." + randomUUID();
    writeFileSync(temp, JSON.stringify({ ...current, credentials }), { mode: 0o600, flag: "wx", flush: true });
    try { renameSync(temp, file); } catch (error) { unlinkSync(temp); throw error; }
  } else if (current.credentials.instance !== credentials.instance || current.credentials.salt !== credentials.salt) {
    throw new Error("Connect installation changed.");
  }
  saved.credentials = credentials;
}

export async function grants(saved, client, signal) {
  const status = await client.status(signal);
  if (status.status !== "connected") return { pending: [], list: [] };
  const self = status.devices.find(d => d.id === client.id);
  if (!self?.operator || self.approvedBy !== saved.managerId || (saved.accountId && saved.accountId !== status.accountId)) {
    throw Object.assign(new Error(), { status: 403 });
  }
  const pending = status.routes.filter(r => r.host === client.id && r.pending);
  const list = await client.routes(status);
  if (!status.webSessions) return { pending, list, status, self };
  // Only a manager-authenticated web grant can back a tab. An operator,
  // native client or tools grant is never enough, even on the same account.
  const serving = list.filter(r => !r.web);
  if (status.webSessions.length) {
    const key = await crypto.subtle.importKey("pkcs8", Buffer.from(saved.credentials.privateKey, "base64url"),
      { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    for (const { id, source, service, publicKey, device, token, expires, login } of status.webSessions) {
      const grant = list.find(r => r.web && r.side === "host" && r.id === source && r.service === service);
      if (!grant ||
          !["host", "tet"].includes(service) || !Number.isSafeInteger(expires) || expires <= Date.now() ||
          expires > Date.now() + 310_000 || createHash("sha256").update(publicKey).digest("base64url") !== device) continue;
      const route = { id, host: client.id, device, service, token, expires, web: true,
        origin: client.origin, stun: status.stun, side: "host" };
      // A reopened tab has a different ECDH key. Receipts stay bound to the
      // verified login and manager-approved grant, independently of that key.
      if (typeof login === "string" && /^[\w-]{43}$/.test(login)) {
        route.scope = createHmac("sha256", grant.secret).update("nostreka/web/2/" + login).digest("base64url");
      }
      route.secret = await webSecret(key, publicKey, route);
      serving.push(route);
    }
  }
  return { pending, list: serving, status, self };
}

function listen(home, external) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./listener.mjs", import.meta.url)), home,
    ...(external ? ["--seszat"] : [])],
    { detached: true, stdio: "ignore" });
  child.unref();
}

async function begin(home, name, origin, hostOnly, target = {}, managed = false) {
  if (!target.owner) {
    const { requireWorkHost } = await import("../shared/host-grant.mjs");
    await requireWorkHost(target.home ?? home);
  }
  const file = target.file ?? bindingPath(home);
  const previous = binding(file);
  if (!target.environmentId) {
    const runtime = JSON.parse(readFileSync(join(home, "userdata/server-runtime.json"), "utf8"));
    process.kill(runtime.pid, 0);
    target.environmentId = readFileSync(join(home, "userdata/environment-id"), "utf8").trim();
  }
  const services = target.owner ? ["tet"] : hostOnly ? ["host", "tools"] : ["host", "tet"];
  if (previous) {
    const prior = await Connect.restore(previous.credentials);
    const url = new URL(origin.trim());
    if (previous.home !== target.home || previous.owner !== target.owner || previous.hostOnly !== hostOnly ||
        previous.environmentId !== target.environmentId || prior.origin !== url.origin || url.pathname !== "/" ||
        url.username || url.password || url.search || url.hash ||
        (target.localPair && previous.managerId !== target.managerId) ||
        previous.person?.subject !== target.person?.subject || previous.person?.prefix !== target.person?.prefix ||
        (previous.person && previous.person.accountId !== previous.accountId)) throw new Error("Different installation.");
    const status = await prior.status().catch(error => {
      if (error.status !== 401) throw error;
      return null;
    });
    if (status) {
      const self = status.devices?.find(d => d.id === prior.id);
      if (status.status !== "connected" || !self?.operator || self.approvedBy !== previous.managerId ||
          (previous.accountId && status.accountId !== previous.accountId) || !services.every(s => self.services.includes(s)) ||
          self.services.length !== services.length) throw new Error("Access changed.");
      if (target.localPair) throw new Error("Already linked.");
      return null;
    }
  }
  const client = await Connect.begin(origin, name, undefined, { operator: true, services });
  function save(managerId, accountId) {
    if (!/^[\w-]{43}$/.test(managerId)) throw new Error("Verify the approving device first.");
    const { environmentId, owner, home: external, person } = target;
    if (target.localPair && previous) accountId = previous.accountId;
    const data = { environmentId, managerId, accountId, hostOnly, owner, home: external,
      person: person && { ...person, accountId }, credentials: client.credentials() };
    if (previous?.accountId && previous.accountId !== accountId) throw new Error("Different Connect account.");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (previous) removeBinding(file, previous);
    writeFileSync(file, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    if (hostOnly && !managed) listen(home, external);
  }
  return { client, save };
}

export async function startLocalPair(home, { name, origin, hostOnly, managerId }) {
  const { client, save } = await begin(home, name, origin, !!hostOnly, { localPair: true, managerId });
  try { save(managerId); } catch (error) {
    await client.cancel().catch(() => {});
    throw error;
  }
  return client.signIn;
}

export async function cancelLocalPair(home, id) {
  const file = bindingPath(home);
  const saved = binding(file);
  if (!saved) return;
  const client = await Connect.restore(saved.credentials);
  if (client.id !== id) throw new Error("Wrong request.");
  try { await client.cancel(); } catch (error) { if (error.status !== 401) throw error; }
  removeBinding(file, saved);
}

async function seszatTarget(file) {
  const home = resolve(process.env.SESZAT_HOME || join(homedir(), ".local/share/seszat"));
  const { inspectSeszat } = await import("../shared/host-grant.mjs");
  const { environmentId, people } = await inspectSeszat(home);
  if (!people.length) return { file, home, environmentId };
  const saved = binding(file);
  if (saved) {
    if (!people.some(p => p.subject === saved.person?.subject)) throw new Error("Person no longer admitted.");
    return { file, home, environmentId, person: saved.person };
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Choose the existing Seszat person for this computer:");
    people.forEach((p, index) => console.log(index + 1, JSON.stringify(p.name), JSON.stringify(p.subject)));
    const person = people[Number(await prompt.question("Person number: ")) - 1];
    if (!person) throw new Error("No person selected.");
    let prefix = process.env.SESZAT_OIDC_SESSION_SUBJECT_PREFIX;
    if (!prefix) {
      const path = join(home, "userdata/oidc.json");
      if (lstatSync(path, { throwIfNoEntry: false })) prefix = JSON.parse(readFileSync(path, "utf8")).sessionSubjectPrefix;
    }
    return { file, home, environmentId, person: { subject: person.subject, prefix: prefix ?? "oidc:" } };
  } finally { prompt.close(); }
}

async function main(home, command, args) {
  const { values } = parseArgs({ args, options: { origin: { type: "string" },
    "no-listen": { type: "boolean" }, seszat: { type: "boolean" }, tet: { type: "string" },
    name: { type: "string", default: hostname() }, "host-only": { type: "boolean" } } });
  if (command === "pair" && !values.origin?.trim()) {
    console.error("Use --origin with the Connect server address from your trusted browser.");
    process.exitCode = 2;
    return;
  }
  if ([values.seszat, values.tet, values["host-only"]].filter(Boolean).length > 1) throw new Error("Choose one service.");
  const file = values.tet ? join(dirname(resolve(values.tet)), "connect.json") : bindingPath(home, values.seszat);
  if (command === "unpair") {
    const saved = binding(file);
    if (!saved) return;
    const client = await Connect.restore(saved.credentials);
    try {
      if ((await client.status()).status === "connected") await client.remove(client.id);
      else await client.cancel();
    } catch (error) { if (error.status !== 401) throw error; }
    removeBinding(file, saved);
    return;
  }
  let target;
  if (values.seszat) target = await seszatTarget(file);
  if (values.tet) {
    const { readConfig } = await import("../tet/devices.mjs");
    const { owner, homeEnvironmentId, connectFile } = readConfig(resolve(values.tet));
    if (!owner || !homeEnvironmentId || connectFile) throw new Error("Use a standalone Tet home.");
    target = { file, owner, environmentId: homeEnvironmentId };
  }
  const pair = await begin(home, values.name, values.origin, !!(values.seszat || values["host-only"]), target, values["no-listen"]);
  if (!pair) return console.log("Already paired with this installation.");
  const { client, save } = pair;
  console.log("Pairing", JSON.stringify(values.name), "for", values.tet ? "Tet" :
    values.seszat || values["host-only"] ? "agent work" : "agent work and Tet");
  console.log("Sign in on a trusted device at", client.signIn.url);
  console.log("Compare this request before approving it:", client.signIn.phrase);
  let prompted = false;
  for (;;) {
    const status = await client.status();
    if (!prompted && (status.status === "first" || status.status === "pending")) {
      prompted = true;
      if (status.status === "first") console.log("First set up a trusted manager for this account.");
      console.log("Approve this server in Connected computers → Devices or your private manager terminal, then return here.");
    }
    if (status.status === "connected") {
      const self = status.devices.find(d => d.id === client.id);
      const manager = status.devices.find(d => d.manager && d.id === self?.approvedBy);
      if (!manager) throw new Error("Unverified manager.");
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        console.log("Compare the approving computer in Connected computers:", manager.phrase);
        if (await prompt.question("Do the words and digits match? [yes/no] ") !== "yes") {
          await client.remove(client.id);
          throw new Error("Verification cancelled.");
        }
        try { save(manager.id, status.accountId); } catch (error) {
          await client.remove(client.id).catch(() => {});
          throw error;
        }
        console.log(values["no-listen"] ? "Paired." : values.seszat ? "Paired. Use nostreka-ai connect listen --seszat after a reboot." :
          "Paired. The service reconnects when it starts.");
        console.log("To allow signed-in browsers, grant Web access in Devices. For first setup open", client.origin + "/web-access");
      } finally { prompt.close(); }
      return;
    }
    await delay(2000);
  }
}

if (import.meta.main) {
  process.umask(0o077);
  main(process.env.NOSTREKA_HOME, process.argv[2], process.argv.slice(3)).catch(error => {
    console.error(error.status === 401 ? "Request expired. Start pairing again." :
      "Could not pair. Start the local host and check the Connect address and device approval.");
    process.exitCode = 1;
  });
}
