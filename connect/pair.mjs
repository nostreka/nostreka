// SPDX-License-Identifier: MPL-2.0
import { spawn } from "node:child_process";
import { mkdirSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Connect, CONNECT_ORIGIN } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";

export const bindingPath = home => join(home, "userdata/secrets/connect.json");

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
  if (!self?.operator || self.approvedBy !== saved.managerId) throw Object.assign(new Error(), { status: 403 });
  const pending = status.routes.filter(r => r.host === client.id && r.pending);
  return { pending, list: await client.routes(status) };
}

function listen(home) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./listener.mjs", import.meta.url)), home],
    { detached: true, stdio: "ignore" });
  child.unref();
}

async function begin(home, name, origin, hostOnly) {
  const file = bindingPath(home);
  if (binding(file)) throw new Error("Already linked. Disconnect this host before pairing it again.");
  const runtime = JSON.parse(readFileSync(join(home, "userdata/server-runtime.json"), "utf8"));
  process.kill(runtime.pid, 0);
  const environmentId = readFileSync(join(home, "userdata/environment-id"), "utf8").trim();
  const services = hostOnly ? ["host", "tools"] : ["host", "tet"];
  const client = await Connect.begin(origin, name, undefined, { operator: true, services });
  function save(managerId) {
    if (!/^[\w-]{43}$/.test(managerId)) throw new Error("Verify the approving device first.");
    const data = { environmentId, managerId, hostOnly, credentials: client.credentials() };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    listen(home);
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

async function main(home, args) {
  const { values } = parseArgs({ args, options: { origin: { type: "string", default: CONNECT_ORIGIN },
    name: { type: "string", default: hostname() }, "host-only": { type: "boolean" } } });
  const { client, save } = await begin(home, values.name, values.origin, !!values["host-only"]);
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
        save(manager.id);
        console.log("Host paired. The service reconnects when the host starts.");
      } finally { prompt.close(); }
      return;
    }
    await delay(2000);
  }
}

if (import.meta.main) {
  process.umask(0o077);
  main(process.env.NOSTREKA_HOME, process.argv.slice(2)).catch(error => {
    console.error(error.status === 401 ? "Request expired. Start pairing again." :
      "Could not pair. Start the local host and check the Connect address and device approval.");
    process.exitCode = 1;
  });
}
