// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { createServer, kind, settings } from "../build/seszat/tet/integration-home-assistant.mjs";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";

const TOKEN = "ha-test-token";
const NOW = Date.parse("2026-12-20T12:00:00Z");
const BASE = "https://ha.example.test";
const states = {
  "light.kitchen": { entity_id: "light.kitchen", state: "off", last_changed: "2026-12-20T08:00:00+00:00",
    attributes: { friendly_name: "Kuchnia", brightness: null } },
  "lock.front_door": { entity_id: "lock.front_door", state: "locked", last_changed: "2026-12-20T07:00:00+00:00",
    attributes: { friendly_name: "Front door" } },
  "cover.brama": { entity_id: "cover.brama", state: "closed", last_changed: "2026-12-20T06:00:00+00:00",
    attributes: { friendly_name: "Brama", device_class: "gate" } },
  "sensor.outdoor": { entity_id: "sensor.outdoor", state: "3.5", last_changed: "2026-12-20T11:50:00+00:00",
    attributes: { friendly_name: "Outdoor temperature", unit_of_measurement: "°C" } },
};

// A fake Home Assistant: serves fixtures by path and records every request.
function home(t, { status = 200, history = [] } = {}) {
  const requests = [];
  const ctx = {
    secret: field => field === "tokenEnv" ? ctx.token : undefined,
    token: TOKEN,
    state: (() => { const map = new Map(); return { get: key => map.get(key), set: (key, value) => map.set(key, value) }; })(),
    now: () => NOW,
    timeZone: "Europe/Warsaw",
    signal: new AbortController().signal,
    async fetch(input, init = {}) {
      const url = new URL(input);
      requests.push({ url, method: init.method ?? "GET", body: init.body && JSON.parse(init.body), headers: init.headers });
      const json = (value, code = 200) => new Response(JSON.stringify(value), { status: code });
      if (status !== 200) return json({ message: "denied" }, status);
      if (url.pathname === "/api/states") return json(Object.values(states));
      const state = url.pathname.match(/^\/api\/states\/(.+)$/)?.[1];
      if (state) return states[state] ? json(states[state]) : json({ message: "Entity not found." }, 404);
      if (url.pathname.startsWith("/api/history/period/")) return json(history);
      if (url.pathname.startsWith("/api/services/")) {
        return json((init.body ? JSON.parse(init.body).entity_id ?? [] : []).map(id => ({ entity_id: id, state: "on" })));
      }
      return json({ message: "Not found" }, 404);
    },
  };
  const config = settings({ url: `${BASE}/`, tokenEnv: "HA_TEST_TOKEN", observed: ["light.kitchen"] });
  return { ctx, config, requests, async client() {
    const server = createServer(config, ctx);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    t.after(() => client.close());
    return client;
  } };
}

const data = result => JSON.parse(result.content[0].text);

test("lists Home Assistant tools with read annotations and action classes", async t => {
  // Catches a write tool losing its class (so the home defaults it) or a read tool losing readOnlyHint.
  const tools = Object.fromEntries((await (await home(t).client()).listTools()).tools.map(tool => [tool.name, tool]));
  assert.equal(kind, "home-assistant");
  assert.deepEqual(Object.keys(tools).sort(), ["call_guarded_service", "call_service", "change_token", "find_entities",
    "read_changes", "read_entity", "read_history", "review_home"]);
  for (const name of ["find_entities", "read_entity", "read_history", "review_home", "change_token", "read_changes"]) {
    assert.equal(tools[name].annotations.readOnlyHint, true, name);
  }
  assert.equal(tools.call_service.annotations.readOnlyHint, false);
  assert.equal(tools.call_service._meta["nostreka/class"], "act");
  assert.equal(tools.call_guarded_service._meta["nostreka/class"], "confirm");
});

test("settings accept HTTPS or private-LAN HTTP and reject a public HTTP host", () => {
  // Catches the token being sent in clear text to a public host.
  assert.equal(settings({ url: "http://192.168.1.20:8123", tokenEnv: "HA_TOKEN" }).url, "http://192.168.1.20:8123");
  assert.throws(() => settings({ url: "http://ha.example.com", tokenEnv: "HA_TOKEN" }), /HTTPS origin/);
  assert.throws(() => settings({ url: `${BASE}/api`, tokenEnv: "HA_TOKEN" }), /HTTPS origin/);
});

test("finds and reads an entity with the person's token", async t => {
  // Catches broken search matching (diacritics, friendly names) or a read that loses state and attributes.
  const ha = home(t);
  const client = await ha.client();
  const found = data(await client.callTool({ name: "find_entities", arguments: { query: "kuchnia" } }));
  assert.deepEqual(found, { total: 1, entities: [{ entityId: "light.kitchen", name: "Kuchnia", state: "off" }] });
  const entity = await client.callTool({ name: "read_entity", arguments: { entityId: "cover.brama" } });
  assert.deepEqual(entity.structuredContent, { entityId: "cover.brama", state: "closed",
    changedAt: "2026-12-20T06:00:00+00:00", attributes: { friendly_name: "Brama", device_class: "gate" } });
  assert.ok(ha.requests.every(request => request.url.origin === BASE && request.headers.Authorization === `Bearer ${TOKEN}`));
});

test("an ordinary service call carries exactly the requested entity", async t => {
  // Catches a light call that targets the wrong or extra entities, or lets data smuggle its own target.
  const ha = home(t);
  const client = await ha.client();
  const result = await client.callTool({ name: "call_service",
    arguments: { domain: "light", service: "turn_on", entityIds: ["light.kitchen"], data: { brightness_pct: 80 } } });
  assert.equal(result.isError, undefined);
  const posts = ha.requests.filter(request => request.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url.pathname, "/api/services/light/turn_on");
  assert.deepEqual(posts[0].body, { brightness_pct: 80, entity_id: ["light.kitchen"] });
  const smuggled = await client.callTool({ name: "call_service",
    arguments: { domain: "light", service: "turn_on", data: { entity_id: "lock.front_door" } } });
  assert.equal(smuggled.isError, true);
  assert.equal(ha.requests.filter(request => request.method === "POST").length, 1);
});

test("locks and the gate go only through the confirm-class guarded service", async t => {
  // Catches a lock or gate being operated through the act-class tool, which would skip the confirmation card.
  const ha = home(t);
  const client = await ha.client();
  for (const [domain, service, entity] of [["lock", "unlock", "lock.front_door"], ["cover", "open_cover", "cover.brama"]]) {
    const refused = await client.callTool({ name: "call_service", arguments: { domain, service, entityIds: [entity] } });
    assert.equal(refused.isError, true, entity);
    assert.match(refused.content[0].text, /call_guarded_service/);
  }
  assert.equal(ha.requests.filter(request => request.method === "POST").length, 0);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.find(tool => tool.name === "call_guarded_service")._meta["nostreka/class"], "confirm");
  const opened = await client.callTool({ name: "call_guarded_service",
    arguments: { domain: "cover", service: "open_cover", entityIds: ["cover.brama"] } });
  assert.deepEqual(opened.structuredContent, { action: "cover.open_cover", entityIds: ["cover.brama"],
    changed: [{ entityId: "cover.brama", state: "on" }] });
});

test("a revoked or missing token reports needs_sign_in without leaking the token", async t => {
  // Catches a 401 surfacing as a generic failure, so the person is never asked to sign in again.
  const revoked = await home(t, { status: 401 }).client();
  const result = await revoked.callTool({ name: "read_entity", arguments: { entityId: "light.kitchen" } });
  assert.equal(result.isError, true);
  assert.equal(result._meta["nostreka/status"], "needs_sign_in");
  assert.doesNotMatch(JSON.stringify(result), new RegExp(TOKEN));
  const missing = home(t);
  missing.ctx.token = undefined;
  const unset = await (await missing.client()).callTool({ name: "find_entities", arguments: { domain: "light" } });
  assert.equal(unset._meta["nostreka/status"], "needs_sign_in");
  assert.equal(missing.requests.length, 0);
});

test("the change feed reports a changed entity once across overlapping windows", async t => {
  // Catches the feed reporting the start-of-window state as a change, or a new id/version for the same change.
  const history = [[
    { entity_id: "light.kitchen", state: "off", last_changed: "2026-12-20T11:50:00+00:00", attributes: { friendly_name: "Kuchnia" } },
    { state: "on", last_changed: "2026-12-20T11:55:30.123456+00:00" },
  ]];
  const ha = home(t, { history });
  const client = await ha.client();
  assert.match(data(await client.callTool({ name: "change_token", arguments: {} })).token, /^[\w-]{20,}$/);
  const read = async (since, asOf) => (await client.callTool({ name: "read_changes", arguments: { since, asOf } })).structuredContent;
  const first = await read("2026-12-20T11:50:00Z", "2026-12-20T11:56:00Z");
  assert.deepEqual(first.records, [{ id: "light.kitchen@2026-12-20T11:55:30.123Z", version: "2026-12-20T11:55:30.123Z",
    available: true, data: { entityId: "light.kitchen", name: "Kuchnia", from: "off", state: "on",
      changedAt: "2026-12-20T11:55:30.123Z" } }]);
  const history_ = ha.requests.at(-1).url;
  assert.equal(history_.searchParams.get("filter_entity_id"), "light.kitchen");
  // The home's next window overlaps the last one: the same change keeps its id and version, so its seen digest drops it.
  const overlap = await read("2026-12-20T11:55:00Z", "2026-12-20T11:57:00Z");
  assert.deepEqual(overlap.records.map(({ id, version }) => [id, version]), first.records.map(({ id, version }) => [id, version]));
  const later = await read("2026-12-20T11:56:00Z", "2026-12-20T11:58:00Z");
  assert.deepEqual(later.records, []);
});

test("the home serves the registered Home Assistant built-in with its tool classes", async t => {
  // Catches the provider missing from the built-in registry, or its classes not reaching the home's enforcement.
  const db = new DatabaseSync(":memory:");
  const realFetch = globalThis.fetch;
  const { ctx, requests } = home(t);
  globalThis.fetch = ctx.fetch;
  process.env.HA_TEST_TOKEN = TOKEN;
  t.after(() => { globalThis.fetch = realFetch; delete process.env.HA_TEST_TOKEN; db.close(); });
  const integrations = createIntegrations([{ id: "dom", name: "Dom", spaces: ["personal"],
    builtin: { kind: "home-assistant", url: BASE, tokenEnv: "HA_TEST_TOKEN" } }], { db });
  assert.deepEqual(integrations.list("personal").map(row => row.id), ["dom"]);
  const { status, tools } = await integrations.inspect("personal", "dom");
  assert.equal(status, "available");
  assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.name, tool.class])), { find_entities: "read",
    read_entity: "read", read_history: "read", review_home: "read", call_service: "act", call_guarded_service: "confirm" });
  const entity = await integrations.read("personal", "dom", "read_entity", { entityId: "light.kitchen" });
  assert.equal(entity.structuredContent.state, "off");
  assert.equal(requests.at(-1).url.href, `${BASE}/api/states/light.kitchen`);
});
