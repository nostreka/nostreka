// SPDX-License-Identifier: MPL-2.0
// Starts a real Connect server from a source checkout. An owner using the
// JavaScript Connect client grants operator A host and management routes, a tools route to
// operator B and B's guidance share. Prints A's credentials with the routes the
// JavaScript client decrypts for A, then serves until stdin closes.
// Usage: node connect-grants.mjs <connect source directory>
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { start } = await import(pathToFileURL(join(process.argv[2], "test/server.mjs")));
const { Connect } = await import(new URL("../../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs", import.meta.url));
const cleanups = [];
const srv = await start({ after: fn => cleanups.push(fn) });

async function enroll(name, options) {
  const client = await Connect.begin(srv.origin, name, undefined, options);
  const response = await fetch(srv.origin + "/v1/identify", { method: "POST", body: JSON.stringify({ id: client.id }),
    headers: { Origin: srv.origin, Authorization: `Bearer ${srv.token()}`, "Content-Type": "application/json" } });
  if (!response.ok) throw new Error(`identify ${response.status}`);
  return client;
}

const owner = await enroll("owner");
await owner.start();
const a = await enroll("a", { operator: true, services: ["host", "tools"] });
const b = await enroll("b", { operator: true, services: ["host", "tet"] });
await owner.trustOperator(a.id);
await owner.trustOperator(b.id);
const passphrase = "a long fixture passphrase";
await owner.createFleetVault(passphrase, [{ id: a.id, name: "a", services: ["host", "tools"] },
  { id: b.id, name: "b", services: ["host", "tet"] }]);
await owner.unlockFleet(passphrase);
await owner.allowFleet({ recipient: owner.id, services: [{ host: a.id, service: "host" }, { host: a.id, service: "manage" }] });
await owner.saveFleetRoles({ home: b.id, agents: [a.id] });
await owner.reconcileFleetRoles();
await owner.shareGuidance({ host: b.id, recipient: a.id, guidance: { access: "use", homeEnvironmentId: "home",
  spaceId: "space", environmentId: "environment", driver: "codex", instanceId: "instance",
  entryIds: ["0123456789abcdef0123456789abcdef"] } });

const operator = await Connect.restore(a.credentials());
const routes = await operator.routes(await operator.status(), owner.id);
process.stdout.write(JSON.stringify({ managerId: owner.id, credentials: a.credentials(), routes }) + "\n");
for await (const _ of process.stdin);
for (const cleanup of cleanups.reverse()) await cleanup();
process.exit(0);
