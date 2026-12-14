// SPDX-License-Identifier: MPL-2.0
import { spawn } from "node:child_process";
import { mkdirSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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

export async function grants(saved, client, signal) {
  const status = await client.status(signal);
  if (status.status !== "connected") return { pending: [], list: [] };
  const self = status.devices.find(d => d.id === client.id);
  if (!self?.operator || self.approvedBy !== saved.managerId || (saved.accountId && saved.accountId !== status.accountId)) {
    throw Object.assign(new Error(), { status: 403 });
  }
  const pending = status.routes.filter(r => r.host === client.id && r.pending);
  return { pending, list: await client.routes(status) };
}

function listen(home, external) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./listener.mjs", import.meta.url)), home,
    ...(external ? ["--seszat"] : [])],
    { detached: true, stdio: "ignore" });
  child.unref();
}

async function begin(home, name, origin, hostOnly, target = {}) {
  if (!target.owner) {
    const { requireWorkHost } = await import("../shared/host-grant.mjs");
    await requireWorkHost(target.home ?? home);
  }
  const file = target.file ?? bindingPath(home);
  const previous = binding(file);
  if (previous) {
    const prior = await Connect.restore(previous.credentials);
    try {
      await prior.status();
      throw new Error("Already linked. Disconnect this host before pairing it again.");
    } catch (error) {
      if (error.status !== 401) throw error;
      if (binding(file)?.credentials.publicKey === previous.credentials.publicKey) unlinkSync(file);
    }
  }
  if (!target.environmentId) {
    const runtime = JSON.parse(readFileSync(join(home, "userdata/server-runtime.json"), "utf8"));
    process.kill(runtime.pid, 0);
    target.environmentId = readFileSync(join(home, "userdata/environment-id"), "utf8").trim();
  }
  const services = target.owner ? ["tet"] : hostOnly ? ["host", "tools"] : ["host", "tet"];
  const client = await Connect.begin(origin, name, undefined, { operator: true, services });
  function save(managerId, accountId) {
    if (!/^[\w-]{43}$/.test(managerId)) throw new Error("Verify the approving device first.");
    const { environmentId, owner, home: external, person } = target;
    const data = { environmentId, managerId, accountId, hostOnly, owner, home: external,
      person: person && { ...person, accountId }, credentials: client.credentials() };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    if (!owner) listen(home, external);
  }
  return { client, save };
}

export async function startLocalPair(home, { name, origin, hostOnly, managerId }) {
  const { client, save } = await begin(home, name, origin, !!hostOnly);
  save(managerId);
  return client.signIn;
}

export async function cancelLocalPair(home, id) {
  const file = bindingPath(home);
  const saved = binding(file);
  if (!saved) return;
  const client = await Connect.restore(saved.credentials);
  if (client.id !== id) throw new Error("Wrong request.");
  try { await client.cancel(); } catch (error) { if (error.status !== 401) throw error; }
  unlinkSync(file);
}

async function seszatTarget(file) {
  const home = resolve(process.env.SESZAT_HOME || join(homedir(), ".local/share/seszat"));
  const { inspectSeszat } = await import("../shared/host-grant.mjs");
  const { environmentId, people } = await inspectSeszat(home);
  if (!people.length) return { file, home, environmentId };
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
    seszat: { type: "boolean" }, tet: { type: "string" },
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
    if (binding(file)?.credentials.publicKey === saved.credentials.publicKey) unlinkSync(file);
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
  const { client, save } = await begin(home, values.name, values.origin, !!(values.seszat || values["host-only"]), target);
  console.log("Sign in on a trusted device at", client.signIn.url);
  console.log("Compare this request before approving it:", client.signIn.phrase);
  for (;;) {
    const status = await client.status();
    if (status.status === "first") throw new Error("Set up your first trusted browser before adding this host.");
    if (status.status === "connected") {
      const self = status.devices.find(d => d.id === client.id);
      const manager = status.devices.find(d => d.manager && d.id === self?.approvedBy);
      if (!manager) throw new Error("Unverified manager.");
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        console.log("Compare the approving computer in Connected computers:", manager.phrase);
        if (await prompt.question("Do the words and digits match? [yes/no] ") !== "yes") {
          await client.remove(client.id);
          return;
        }
        save(manager.id, status.accountId);
        console.log(values.seszat ? "Paired. Use nostreka-ai connect listen --seszat after a reboot." :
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
