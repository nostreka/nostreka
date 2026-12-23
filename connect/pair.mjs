// SPDX-License-Identifier: MPL-2.0
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { mkdirSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { ensureEnvironmentId } from "../storage/store.mjs";
import { forgetBrowser, moveBrowser } from "./gecko.mjs";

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

const validId = id => typeof id === "string" && /^[\w-]{43}$/.test(id);

// The owner key and installation must already be known locally. Nothing
// returned by status can enroll an existing host or replace either pin.
export function requireBinding(saved) {
  const { managerId, accountId, person, credentials } = saved;
  if (saved.browserOnly && (saved.storageOnly || saved.hostOnly || saved.owner || saved.home || saved.person) ||
      !validId(managerId) || !credentials?.instance || !credentials.salt ||
      !credentials.origin || credentials.pinnedOrigin !== credentials.origin ||
      (accountId !== undefined && !validId(accountId)) || (person && (!accountId || person.accountId !== accountId))) {
    throw Object.assign(new Error("Verify the owner and pair this host again."), { status: 403 });
  }
}

function offeredServices(owner, hostOnly, storageOnly = false, browserOnly = false) {
  if (browserOnly) return ["browser"];
  return storageOnly ? ["storage"] : owner ? ["tet"] : hostOnly ? ["host", "tools"] : ["host", "tet"];
}

export function checkOperator(saved, client, status) {
  const self = status.devices.find(d => d.id === client.id);
  const manager = status.devices.find(d => d.id === saved.managerId);
  const services = offeredServices(saved.owner, saved.hostOnly, saved.storageOnly, saved.browserOnly);
  if (status.fleet !== 1 || status.wire !== 2 || status.instance !== saved.credentials.instance ||
      status.salt !== saved.credentials.salt || !validId(status.accountId) ||
      (saved.accountId !== undefined && saved.accountId !== status.accountId) ||
      !self?.operator || self.pending || self.blocked || self.approvedBy !== saved.managerId ||
      !manager?.manager || manager.pending || manager.blocked ||
      self.services?.length !== services.length || !services.every(s => self.services.includes(s))) {
    throw Object.assign(new Error("Operator authorization changed."), { status: 403 });
  }
}

function listen(home, external) {
  const child = spawn(fileURLToPath(new URL("../nostreka-ai", import.meta.url)), ["listen", home,
    ...(external ? ["--seszat"] : [])],
    { detached: true, stdio: "ignore" });
  child.unref();
}

async function begin(home, name, origin, hostOnly, target = {}, managed = false) {
  const storageOnly = !!target.storageOnly;
  const browserOnly = !!target.browserOnly;
  if (!target.owner && !storageOnly && !browserOnly) {
    const { requireWorkHost } = await import("../shared/host-grant.mjs");
    await requireWorkHost(target.home ?? home);
  }
  const file = target.file ?? bindingPath(home);
  const previous = binding(file);
  if (!target.environmentId) {
    if (storageOnly || browserOnly) {
      target.environmentId = ensureEnvironmentId(home);
    } else {
      const runtime = JSON.parse(readFileSync(join(home, "userdata/server-runtime.json"), "utf8"));
      process.kill(runtime.pid, 0);
      target.environmentId = readFileSync(join(home, "userdata/environment-id"), "utf8").trim();
    }
  }
  const services = offeredServices(target.owner, hostOnly, storageOnly, browserOnly);
  let priorId;
  if (previous) {
    requireBinding(previous);
    const prior = await Connect.restore(previous.credentials);
    priorId = prior.id;
    const url = new URL(origin.trim());
    if (previous.home !== target.home || previous.owner !== target.owner || previous.hostOnly !== hostOnly ||
        !!previous.storageOnly !== storageOnly || !!previous.browserOnly !== browserOnly ||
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
      if (status.status !== "connected") throw new Error("Access changed.");
      checkOperator(previous, prior, status);
      if (target.localPair) throw new Error("Already linked.");
      return null;
    }
  }
  const client = await Connect.begin(origin, name, undefined, { operator: true, services });
  function save(managerId, status) {
    if (previous && previous.managerId !== managerId) throw new Error("Different owner.");
    const accountId = status?.accountId ?? previous?.accountId;
    const { environmentId, owner, home: external, person } = target;
    const data = { environmentId, managerId, accountId, hostOnly, ...(storageOnly ? { storageOnly: true } : {}),
      ...(browserOnly && { browserOnly }), owner, home: external, person: person && { ...person, accountId }, credentials: client.credentials() };
    requireBinding(data);
    if (status) checkOperator(data, client, status);
    if (previous?.accountId && previous.accountId !== accountId) throw new Error("Different Connect account.");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (previous) removeBinding(file, previous);
    writeFileSync(file, JSON.stringify(data), { flag: "wx", mode: 0o600, flush: true });
    if (priorId && !owner && !storageOnly && !browserOnly) moveBrowser(external ?? home, priorId, client.id);
    if (hostOnly && !managed) listen(home, external);
  }
  return { client, save };
}

export async function pairStorageHost(home, { name, origin, managed = true } = {}) {
  return begin(home, name || hostname(), origin, false, { storageOnly: true }, managed);
}

export async function startLocalPair(home, { name, origin, hostOnly, managerId }) {
  if (!validId(managerId)) throw new Error("Unlock the owner key before pairing.");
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
  const { environmentId, people, environmentOwnerSubject } = await inspectSeszat(home);
  if (!people.length) return { file, home, environmentId };
  const saved = binding(file);
  if (saved) {
    if (!people.some(p => p.subject === saved.person?.subject)) throw new Error("Person no longer admitted.");
    return { file, home, environmentId, environmentOwnerSubject, person: saved.person };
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
    return { file, home, environmentId, environmentOwnerSubject, person: { subject: person.subject, prefix: prefix ?? "oidc:" } };
  } finally { prompt.close(); }
}

async function main(home, command, args) {
  const { values } = parseArgs({ args, options: { origin: { type: "string" },
    "no-listen": { type: "boolean" }, seszat: { type: "boolean" }, tet: { type: "string" },
    browser: { type: "boolean" }, storage: { type: "boolean" }, "storage-only": { type: "boolean" },
    name: { type: "string", default: hostname() }, "host-only": { type: "boolean" } } });
  const storageOnly = !!(values.storage || values["storage-only"]);
  if (command === "pair" && !values.origin?.trim()) {
    console.error("Use --origin with the Connect server address from your trusted browser.");
    process.exitCode = 2;
    return;
  }
  if ([values.seszat, values.tet, values["host-only"], storageOnly, values.browser].filter(Boolean).length > 1) throw new Error("Choose one service.");
  const file = values.tet ? join(dirname(resolve(values.tet)), "connect.json") : bindingPath(home, values.seszat);
  if (command === "unpair") {
    const saved = binding(file);
    if (!saved) return;
    if (!!saved.browserOnly !== !!values.browser) throw new Error("Different installation.");
    const client = await Connect.restore(saved.credentials);
    try {
      if ((await client.status()).status === "connected") await client.remove(client.id);
      else await client.cancel();
    } catch (error) { if (error.status !== 401) throw error; }
    // The operator may have exited already. Record explicit unpairing so
    // the engine can end work even if no listener sees the directory event.
    if (!values.tet && !values.browser && !values.seszat && lstatSync(file + ".fleet.sqlite", { throwIfNoEntry: false })) {
      using history = new DatabaseSync(file + ".fleet.sqlite", { timeout: 1000 });
      history.prepare("INSERT OR IGNORE INTO blocked VALUES (?)").run(client.id);
    }
    removeBinding(file, saved);
    if (!values.tet && !values.browser) forgetBrowser(saved.home ?? home, client.id, !saved.person);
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
  if (storageOnly) {
    target = { file, storageOnly: true };
  }
  if (values.browser) target = { file, browserOnly: true };
  const pair = await begin(home, values.name, values.origin, !!(values.seszat || values["host-only"]), target, values["no-listen"]);
  if (!pair) return console.log("Already paired with this installation.");
  const { client, save } = pair;
  console.log("Pairing", JSON.stringify(values.name), "for", values.browser ? "Browser" : storageOnly ? "Space storage" : values.tet ? "Tet" :
    values.seszat || values["host-only"] ? "agent work" : "agent work and Tet");
  console.log("Sign in at", client.signIn.url);
  console.log("Host ID:", client.id);
  console.log("Compare this request before approving it:", client.signIn.phrase);
  let prompted = false;
  for (;;) {
    const status = await client.status();
    if (!prompted && (status.status === "first" || status.status === "pending")) {
      prompted = true;
      if (status.status === "first") console.log("First set up a trusted manager for this account.");
      console.log("Approve this server in the unlocked client, then return here.");
    }
    if (status.status === "connected") {
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const managerId = await prompt.question("Paste the full owner ID from your independently verified, unlocked client: ");
        try { save(managerId.trim(), status); } catch (error) {
          await client.remove(client.id).catch(() => {});
          throw error;
        }
        console.log(values["no-listen"] ? "Paired." : values.seszat ? "Paired. Use nostreka-ai connect listen --seszat after a reboot." :
          "Paired. The service reconnects when it starts.");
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
