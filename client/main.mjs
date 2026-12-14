// SPDX-License-Identifier: MPL-2.0
import { createInterface } from "node:readline";
import { readFileSync, lstatSync, fstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pages } from "./pages.mjs";
import { connections } from "./hosts.mjs";
import { workspace } from "./workspace.mjs";
import { connectedServices } from "./routes.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

if (![0, 1].every(fd => fstatSync(fd).isFIFO() || fstatSync(fd).isSocket())) {
  throw new Error("Nostreka requires a private browser pipe.");
}
process.umask(0o077);
const waiting = new Map();
const listener = await pages();
let managed = false;
let localHome;
let localService;
let remoteHome = false;
let closing = false;

// Only chrome can call these commands. The web page has no HTTP API, access
// token or capability to choose a host, executable, local path or SDK method.
function write(frame) {
  if (closing) return;
  const payload = Buffer.from(JSON.stringify(frame));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(payload.length);
  process.stdout.write(Buffer.concat([size, payload]));
}

function emit(event, data = {}) {
  write({ event, ...data });
}

function native(action, data = {}) {
  const request = randomUUID();
  return new Promise((resolve, reject) => {
    waiting.set(request, { resolve, reject });
    write({ request, action, ...data });
  });
}

const pool = connections({ native, emit,
  changed: (...args) => app.changed(...args),
});
const app = workspace({ native, emit, hosts: pool.hosts });
const updateRoutes = connectedServices(pool, app, () => managed || remoteHome || !!localHome);

function privateFile(filename) {
  const stat = lstatSync(filename, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error();
  return JSON.parse(readFileSync(filename, "utf8"));
}

function configure(filename) {
  const config = privateFile(filename);
  const { hosts, tet } = config ?? {};
  if (!Array.isArray(hosts) || !hosts.length || new Set(hosts.map(h => h.environmentId)).size !== hosts.length ||
      (tet && !hosts.some(h => h.environmentId === tet.homeEnvironmentId))) throw new Error();
  managed = true;
  try {
    for (const { environmentId, name, url, auth, person } of hosts) {
      pool.register({ environmentId, name, url, auth, person, personal: !person });
    }
    if (tet) app.setHome(tet);
  } catch (error) {
    for (const id of pool.hosts.keys()) pool.detach(id);
    throw error;
  }
}

async function command(method, args) {
  switch (method) {
    case "configure": return configure(args.path);
    case "routes":
      if (managed) throw new Error();
      return updateRoutes(args.routes);
    case "startLocalPair":
    case "cancelLocalPair": {
      if (managed || !localService) throw new Error();
      const { home, root } = localService;
      const pair = await import(pathToFileURL(join(root, "connect/pair.mjs")));
      return method === "startLocalPair" ? pair.startLocalPair(home, args) : pair.cancelLocalPair(home, args.id);
    }
    case "connectHome":
      if (managed) throw new Error();
      remoteHome = !!args.tet;
      localHome = undefined;
      app.setHome(args.tet ?? null);
      return;
    case "register":
      if (managed) throw new Error();
      if (args.home && args.root && args.host.browserProof) {
        localService = { home: args.home, root: args.root, environmentId: args.host.environmentId };
      }
      pool.register(args.host);
      if (args.tet && !remoteHome) {
        localHome = args.host.environmentId;
        app.setHome(args.tet);
      }
      return;
    case "suspend":
      if (args.environmentId === localHome) app.suspendHome();
      return pool.suspend(args.environmentId);
    case "detach":
      if (args.environmentId === localService?.environmentId) localService = undefined;
      if (args.environmentId === localHome) {
        localHome = undefined;
        app.setHome(null);
      }
      return pool.detach(args.environmentId);
    case "dispatch": return pool.dispatch(args);
    case "searchConversations": return app.searchConversations(args);
    case "open": return app.open(args);
    case "close": return app.close(args.id);
    case "call": return app.call(args.id, args.method, args.params);
    case "update": return app.update(args);
    case "file": return app.file(args);
    default: throw new Error();
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", line => {
  const frame = JSON.parse(line);
  if (frame.reply) {
    const pending = waiting.get(frame.reply);
    waiting.delete(frame.reply);
    if (frame.error) pending?.reject(new Error("Native action unavailable."));
    else pending?.resolve(frame.value);
    return;
  }
  const { id, method, args } = frame;
  command(method, args).then(value => write({ id, value }), error => {
    const safe = [400, 401, 403, 404, 409, 413, 502, 503].includes(error.status);
    const message = error.name === "AbortError" ? "Stopped." :
      safe ? error.message : "The request could not be completed. Check your connection and try again.";
    write({ id, error: message, status: safe ? error.status : 502 });
  });
});
input.on("close", async () => {
  closing = true;
  listener.close();
  updateRoutes([]);
  app.dispose();
  for (const entry of waiting.values()) entry.reject(new Error("Browser closed."));
  waiting.clear();
  await Promise.allSettled([...pool.hosts.values()].map(host => host.close()));
  process.exit(0);
});
emit("listening", { origin: listener.origin });
