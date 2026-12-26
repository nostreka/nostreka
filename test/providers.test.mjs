// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { workHosts } from "../build/seszat/tet/work-hosts.mjs";
import { hostAddons } from "../build/seszat/connect/addons.mjs";
import { serve, serveHost } from "../build/seszat/connect/listener.mjs";
import { remoteProviders } from "../build/seszat/client/remote-providers.mjs";
import { webAddons } from "../client/view/web-addons.js";
import { webPanel } from "../client/view/web-panel.js";
import { providerManager } from "../build/seszat/shared/providers.mjs";
import { MANAGE_SCOPES, requireManagement } from "../build/seszat/shared/seszat.mjs";

// A restored tab must read and edit settings without prompting, then prove once per channel and never reuse an expired proof.
test("web sign-in renews a spent channel only when another critical change is requested", async t => {
  let now = Date.now(), deadline = 0, opened = 0, prompts = 0, proofs = 0;
  t.mock.method(Date, "now", () => now);
  const computers = {
    get authorized() { return deadline > now; },
    async open(id, signal) {
      const challenge = ++opened;
      const channel = {
        active: true,
        async send({ id, method, proof }) {
          if (proof) { assert.equal(proof, challenge); proofs++; }
          channel.onmessage({ id, value: method === "capabilities"
            ? proof ? { criticalUntil: deadline } : { challenge } : method });
        },
      };
      signal.addEventListener("abort", () => { channel.active = false; channel.onclose?.(); });
      return channel;
    },
    proof(id, challenge) { assert.ok(this.authorized); return challenge; },
  };
  const panel = webPanel(computers, () => { prompts++; deadline = now + 30 * 60_000; }, "grant", () => {}, () => {});
  t.after(() => panel.close());
  for (const method of ["capabilities", "getHostSettings", "setHostSettings", "provider.mcpSignIn.start"]) {
    await panel.request(method);
  }
  assert.deepEqual([opened, prompts, proofs], [1, 0, 0]);
  await panel.request("provider.auth.subscribe", { instanceId: "test" });
  await panel.request("provider.auth.start");
  await panel.request("server.acceptAcpRegistryUrlAuth");
  now = deadline;
  assert.equal(await panel.request("listProviders"), "listProviders");
  assert.deepEqual([opened, prompts, proofs], [1, 1, 1]);
  await panel.request("provider.auth.logout");
  assert.deepEqual([opened, prompts, proofs], [2, 2, 2]);
});

// A valid conversation bearer or a shared host's non-owner must never satisfy the management boundary.
test("management checks both effective scope lists and the environment owner", async t => {
  assert.deepEqual(MANAGE_SCOPES, ["orchestration:read", "providers:manage", "settings:write", "diagnostics:read"]);
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  const session = { authenticated: true, sessionMethod: "bearer-access-token", expiresAt,
    scopes: MANAGE_SCOPES, permissions: MANAGE_SCOPES };
  t.mock.method(globalThis, "fetch", async () => Response.json(session));
  const person = { subject: "visitor", expiresAt };
  const host = { person, auth: {}, client: { rpc: async () => ({
    environmentOwnerSubject: "owner", selfSubject: person.subject, people: [person],
  }) } };
  const check = () => requireManagement(host, new AbortController().signal);
  await assert.rejects(check(), { status: 403 });
  person.subject = "owner";
  await check();
  for (const field of ["permissions", "scopes"]) {
    session[field] = ["orchestration:read", "orchestration:operate", "preview:operate"];
    await assert.rejects(check(), { status: 403 });
    session[field] = [...MANAGE_SCOPES, "settings:write"];
    await assert.rejects(check(), { status: 403 });
    session[field] = MANAGE_SCOPES;
  }
});

// Anyone but the owner on a management grant must not see or switch add-ons, and a host without them keeps serving.
test("only the owner's management channel lists and switches add-ons", async t => {
  const home = mkdtempSync(join(tmpdir(), "addon-fleet-")), folder = join(home, "source");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(folder);
  writeFileSync(join(folder, "addon.json"), JSON.stringify({ name: "screen", run: ["private-command"], access: ["tet:read"] }));
  execFileSync(new URL("../build/seszat/nostreka-ai", import.meta.url).pathname, ["addon", "add", folder],
    { env: { ...process.env, NOSTREKA_HOME: home } });
  const hooks = registerHooks({ resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL?.endsWith("?addons")
    ? { url: "data:text/javascript,export const createSeszatClient = () => globalThis.addonClient", shortCircuit: true }
    : next(name, context) });
  t.after(() => { hooks.deregister(); delete globalThis.addonClient; });
  const { serveProviders } = await import("../build/seszat/shared/providers.mjs?addons");
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  async function open(subject, scopes, operations) {
    const person = { subject, expiresAt };
    t.mock.method(globalThis, "fetch", async () => Response.json({ authenticated: true, sessionMethod: "bearer-access-token",
      expiresAt, scopes, permissions: scopes }));
    globalThis.addonClient = { async connect() {}, async close() {}, async rpc(method) {
      return method === "people.get" ? { environmentOwnerSubject: "owner", selfSubject: subject, people: [person] }
        : { environment: { capabilities: {} }, providers: [] };
    } };
    const channel = { async send(reply) { this.reply = reply; } };
    await serveProviders(channel, { person, auth: {} }, () => true, () => {}, operations);
    return async (method, input) => {
      await channel.onmessage({ id: 1, method, input });
      return channel.reply;
    };
  }
  const operations = { hostAddons: (method, input) => hostAddons(home, method, input) };
  const row = { name: "screen", access: ["tet:read"], enabled: true, state: "starting" };
  await assert.rejects(open("visitor", MANAGE_SCOPES, operations));
  await assert.rejects(open("owner", ["orchestration:read", "orchestration:operate"], operations));

  const ask = await open("owner", MANAGE_SCOPES, operations);
  assert.ok((await ask("capabilities")).value.methods.includes("addons.set"));
  assert.deepEqual((await ask("addons.list", {})).value, [row]);
  for (const input of [{ name: "screen" }, { name: "other", enabled: false }, { name: "--json", enabled: false },
    { name: "screen", enabled: false, run: ["sh"] }, null, [], "screen"]) {
    assert.deepEqual(await ask("addons.set", input), { id: 1, error: true });
  }
  // Names that every object has must reach neither these operations nor a reply.
  for (const method of ["addons.remove", "addons", "toString", "constructor", "__proto__", "valueOf.x"]) {
    assert.deepEqual(await ask(method, {}), { id: 1, error: true }, method);
  }
  assert.deepEqual((await ask("addons.set", { name: "screen", enabled: false })).value, [{ ...row, enabled: false, state: "off" }]);
  assert.deepEqual((await ask("addons.set", { name: "screen", enabled: true })).value, [row]);

  const older = await open("owner", MANAGE_SCOPES, {});
  assert.ok((await older("addons.list", {})).error);
  assert.deepEqual((await older("listProviders", {})).value, []);
});

// Timers that pile up flood the computers with channels, and a lost read must not hide add-ons or end the wait for a start.
test("the web Fleet follows each host once and keeps its last add-ons through a failed read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads = { a: 0, b: 0, old: 0 }, controller = new AbortController();
  const row = { name: "screen", access: [], enabled: true, state: "starting" };
  let refuse = false, offline = false, answer = Promise.resolve(), open = 0;
  const computers = {
    list: () => Object.keys(reads).map(id => ({ id, route: { id, offline } })),
    async open(id, signal) {
      assert.equal(++open, 1, "one channel at a time for these reads");
      const channel = { active: true, async send({ id: request, method, input }) {
        if (method === "addons.list") reads[id]++;
        if (method === "addons.set") await answer;
        const value = method === "capabilities" ? { methods: id === "old" ? [] : ["addons.list"] }
          : method === "addons.set" ? [{ ...row, enabled: input.enabled, state: "off" }] : [row];
        channel.onmessage(method.startsWith("addons.") && (refuse || id === "old") ? { id: request, error: true } : { id: request, value });
      } };
      signal.addEventListener("abort", () => { channel.active = false; open--; channel.onclose?.(); });
      return channel;
    },
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await setImmediate(); };
  const addons = webAddons(computers, controller.signal, () => true, () => {});
  const wait = async () => { for (const step of [1500, 1500]) { t.mock.timers.tick(step); await settle(); } };
  for (const id of ["a", "a", "old"]) await addons.read(id);
  assert.deepEqual(reads, { a: 2, b: 0, old: 1 });
  assert.deepEqual(addons.list("old"), []);
  for (let round = 1; round <= 3; round++) {
    await wait();
    assert.deepEqual(reads, { a: 2 + round, b: 0, old: 1 });
  }
  refuse = true;
  await wait();
  offline = true;
  await wait();
  assert.equal(addons.list("a")[0].name, "screen");
  refuse = offline = false;
  const before = reads.a;
  await wait();
  assert.equal(reads.a, before + 1);

  const reply = Promise.withResolvers();
  answer = reply.promise;
  const change = addons.set("a", "screen", false);
  await settle();
  assert.deepEqual(addons.list("a"), [{ ...row, enabled: false, pending: true }]);
  reply.resolve();
  await change;
  assert.deepEqual(addons.list("a"), [{ ...row, enabled: false, state: "off", pending: false }]);

  await addons.read("b");
  controller.abort();
  const last = { ...reads };
  await wait();
  assert.deepEqual(reads, last);
});

// Both transports must preserve host-only config, restrict mutations and cancel the live auth flow at teardown.
test("local and remote provider panels use the same narrow operations", async () => {
  for (const local of [false, true]) {
    const instanceId = "custom";
    const instance = { driver: "codex", config: { preserved: true } };
    const row = { ...instance, instanceId, enabled: true, auth: { endpoint: "https://example.org/private" },
      usageLimits: { windows: [{ label: "Week", usedPercent: 9 }], credentialFingerprint: "private",
        zeroSpendCap: true, needsUsageAccess: true, unavailable: { reason: "probeFailed", message: "private" } } };
    const waiting = { instanceId, phase: "waiting", flowId: "flow", interaction: { id: "step", type: "browser" } };
    const next = Promise.withResolvers(), received = Promise.withResolvers();
    const calls = [];
    const client = {
      async rpc(method, input) {
        calls.push({ method, input });
        if (method === "server.getConfig" || method === "server.refreshProviders") {
          return { providers: [row], settings: { providerInstances: { custom: instance } } };
        }
        if (method === "provider.auth.start") next.resolve(waiting);
        return waiting;
      },
      async *subscribe(method, input, { signal }) {
        yield await next.promise;
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      },
      async close() {},
    };
    const channel = {
      active: true,
      async send({ id, method, input }) {
        try { this.onmessage({ id, value: await manager.request(method, input) }); }
        catch { this.onmessage({ id, error: true }); }
      },
    };
    const manager = providerManager(client, state => local ? received.resolve(state) : channel.onmessage({ state }), { local });
    const panel = local ? manager : remoteProviders(channel, received.resolve);
    const [listed] = await panel.request("listProviders", { refresh: true });
    assert.equal(listed.origin, "https://example.org");
    assert.equal(listed.usageLimits.windows[0].usedPercent, 9);
    assert.ok(listed.usageLimits.zeroSpendCap && listed.usageLimits.needsUsageAccess);
    assert.deepEqual(listed.usageLimits.unavailable, { reason: "probeFailed" });
    assert.ok(!JSON.stringify(listed).includes("private") && !listed.config);
    await assert.rejects(panel.request("server.updateSettings", { instanceId }));
    await assert.rejects(panel.request("setProviderEnabled", { instanceId, enabled: false, patch: {} }));
    await panel.request("setProviderEnabled", { instanceId, enabled: false });
    assert.deepEqual(calls.at(-1), { method: "server.updateSettings", input: { patch: {},
      providerInstanceMutation: { operation: "upsert", instanceId, instance: { ...instance, enabled: false } } } });
    await panel.request("provider.auth.subscribe", { instanceId });
    await panel.request("provider.auth.start", { instanceId, methodId: "oauth" });
    assert.equal(calls.at(-1).input.callbackMode, local ? "server" : "client");
    assert.deepEqual(await received.promise, waiting);
    await panel.request("provider.auth.respond", { instanceId, flowId: "flow", interactionId: "step",
      response: { type: "browser", action: "accept" } });
    await panel.request("provider.auth.complete", { instanceId, flowId: "flow", callbackUrl: "https://example.org" });
    await manager.close();
    assert.deepEqual(calls.at(-1), { method: "provider.auth.cancel", input: { instanceId, flowId: "flow" } });
    await assert.rejects(panel.request("listProviders"));
  }
});

// The deadline must stop a pending sign-in and further auth calls without locking ordinary settings or desktop grants.
test("session sign-in ends at minute 30 even if the owner sends a later deadline", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const calls = [], input = { instanceId: "test" };
  const client = {
    async rpc(method) {
      if (method === "server.getConfig") return { providers: [] };
      calls.push(method);
      return { ...input, flowId: "pending", phase: "waiting" };
    },
    async close() {},
  };
  const duration = 30 * 60_000;
  const manager = providerManager(client, null, { verify: async () => Date.now() + 2 * duration });
  const denied = { code: "passphrase" };
  await assert.rejects(manager.request("provider.auth.start", input), denied);
  await assert.rejects(manager.request("server.acceptAcpRegistryUrlAuth", {}), denied);
  const { criticalUntil } = await manager.request("capabilities", {}, "proof");
  assert.equal(criticalUntil, Date.now() + duration);
  t.mock.timers.tick(duration - 1);
  await manager.request("provider.auth.start", input);
  await assert.rejects(manager.request("capabilities", {}, "proof"));
  t.mock.timers.tick(1);
  assert.deepEqual(calls, ["provider.auth.start", "provider.auth.cancel"]);
  await assert.rejects(manager.request("provider.auth.logout", input), denied);
  assert.deepEqual(await manager.request("listProviders"), []);
  await manager.close();
  const desktop = providerManager(client, null);
  assert.equal((await desktop.request("provider.auth.start", input)).phase, "waiting");
  await desktop.close();
});

// A slow update must survive another request timing out, and closing the panel must still settle pending work.
test("remote management isolates timeouts from long operations", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [];
  const channel = {
    active: true,
    async send(message) { sent.push(message); },
    close() { this.active = false; this.onclose(); },
  };
  const panel = remoteProviders(channel);
  const update = panel.request("server.updateProvider", { provider: "codex" });
  const timeout = assert.rejects(panel.request("capabilities"));
  t.mock.timers.tick(180_000);
  await timeout;
  assert.ok(channel.active);
  const read = panel.request("listProviders");
  channel.onmessage({ id: sent[2].id, value: "running" });
  assert.equal(await read, "running");
  channel.onmessage({ id: sent[0].id, value: "done" });
  assert.equal(await update, "done");
  const pending = assert.rejects(panel.request("server.runStorageCleanup"));
  panel.close();
  await pending;
});

// A foreign auth event must not transfer ownership or wedge retries after a broken or ended subscription.
test("only the starting panel owns a flow and stream loss cancels it before retry", async () => {
  const instanceId = "codex", own = { instanceId, flowId: "own" }, foreign = { instanceId, flowId: "other" };
  const cancellations = [];
  let end, seen, failed, broken = true;
  const manager = providerManager({
    async rpc(method, input) {
      if (method === "provider.auth.start") return { ...own, phase: "starting" };
      if (method === "provider.auth.cancel") cancellations.push(input);
      return { ...foreign, phase: "cancelled" };
    },
    async *subscribe() {
      yield { ...foreign, phase: "waiting" };
      await end.promise;
      if (broken) throw new Error("stream disconnected");
    },
    async close() {},
  }, state => (state.phase === "failed" ? failed : seen).resolve(state));
  for (broken of [true, false]) {
    end = Promise.withResolvers();
    seen = Promise.withResolvers();
    failed = Promise.withResolvers();
    await manager.request("provider.auth.subscribe", { instanceId });
    await seen.promise;
    await assert.rejects(manager.request("provider.auth.cancel", foreign));
    await manager.request("provider.auth.start", { instanceId });
    await manager.request("provider.auth.respond", own);
    end.resolve();
    assert.deepEqual(await failed.promise, { instanceId, phase: "failed" });
  }
  await manager.close();
  assert.deepEqual(cancellations, [own, own]);
});

// A flow that expired on the host must not block starting another sign-in after cancellation fails.
test("rejected cancellation releases the owned provider flow", async () => {
  const instanceId = "codex";
  const manager = providerManager({
    async rpc(method) {
      if (method === "provider.auth.cancel") throw new Error("Expired");
      return { instanceId, flowId: "owned", phase: "waiting" };
    },
    async close() {},
  }, () => {});
  await manager.request("provider.auth.start", { instanceId });
  await assert.rejects(manager.request("provider.auth.cancel", { instanceId, flowId: "owned" }), /Expired/);
  await manager.request("provider.auth.start", { instanceId });
  await manager.close();
});

// A Tet-only contact may use its own personal engine, never an external installation or another person's data.
test("Tet-only management checks the local binding, grant and personal engine", async t => {
  const home = { tetOnly: true }, tet = { operatorHome: "/personal" };
  const route = { side: "host", service: "manage" };
  const channel = { close: () => "closed" };
  let open;
  const dispatch = runInNewContext("(" + workHosts + ")", {
    AbortController, clearTimeout, serve: (path, saved, existing, grant) => ({ path, existing, grant }),
  });
  const work = dispatch(null, home, () => {}, tet, null, null, null, accept => { open = accept; });
  t.after(() => work.close());
  const { path, existing, grant } = await open(route, channel, () => true);
  assert.equal(path, tet.operatorHome);
  assert.equal(existing, null);
  assert.equal(grant, route);
  home.person = { subject: "visitor" };
  assert.equal(await open(route, channel, () => true), "closed");
  assert.equal(await serve(path, {}, {}, route, channel, () => true), "closed");
  let released = 0;
  await assert.rejects(serveHost({ saved: {}, route: { ...route, web: true }, current: () => true, release: () => released++ }));
  assert.equal(released, 1);
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  t.mock.method(globalThis, "fetch", async () => Response.json({ authenticated: true, expiresAt,
    sessionMethod: "bearer-access-token", scopes: MANAGE_SCOPES, permissions: MANAGE_SCOPES }));
  const threads = [];
  const client = { rpc: async () => ({ people: [], environmentOwnerSubject: null }), threads: { list: async () => threads } };
  const check = () => requireManagement({ client, auth: {} }, new AbortController().signal);
  await check();
  threads.push({ ownerSubject: "visitor" });
  await assert.rejects(check(), { status: 403 });
});

// A legacy attach must keep sign-in without accepting a wider, mixed or downgraded engine session.
test("only an explicitly legacy browser attach can use a provider-only session", async t => {
  const pair = MANAGE_SCOPES.slice(0, 2);
  const session = { authenticated: true, sessionMethod: "bearer-access-token", scopes: pair, permissions: pair,
    expiresAt: new Date(Date.now() + 60000).toISOString() };
  t.mock.method(globalThis, "fetch", async () => Response.json(session));
  const client = { rpc: async () => ({ people: [], environmentOwnerSubject: null, providers: [] }),
    threads: { list: async () => [] } };
  const host = { client, auth: {} }, signal = new AbortController().signal;
  await requireManagement(host, signal, true);
  await assert.rejects(requireManagement(host, signal), { status: 403 });
  session.permissions = MANAGE_SCOPES;
  for (const legacy of [true, false]) await assert.rejects(requireManagement(host, signal, legacy), { status: 403 });
  const panel = providerManager(client, () => {}, { local: true, legacy: true });
  assert.deepEqual(await panel.request("listProviders"), []);
  assert.deepEqual((await panel.request("capabilities")).settingsKeys, []);
  await assert.rejects(panel.request("getHostSettings"));
  await assert.rejects(panel.request("server.getUsageSummary"));
});

// A new engine field or a forged nested patch must not expand the management grant or expose a saved credential.
test("management projects settings and rejects out-of-scope writes before dispatch", async () => {
  const secret = "private-test-value";
  const credential = { sensitive: true, value: secret };
  const http = { type: "http", url: "https://example.org", headers: [{ name: "X-Key", ...credential }],
    oauth: { clientId: "example", clientSecret: { value: secret } } };
  const settings = { secretProviders: { hidden: secret }, storageCleanup: { worktreeOnDelete: true, logsAfterDays: 10 },
    usageLimitSources: { proxy: { kind: "cliproxy", url: "https://example.org", managementKey: { reference: secret } } },
    mcpServers: { remote: { enabled: true, transport: http } } };
  const writes = [];
  const { request } = providerManager({ async rpc(method, input) {
    if (method === "server.getSettings") return settings;
    if (method === "tools.agentMcpServers") return { servers: [{ name: "test", transport: http }] };
    writes.push(input);
    return settings;
  } });
  for (const input of [{ providerInstances: {} }, { storageCleanup: { worktreeOnDelete: true } },
    { autoUpdateProviders: true, secretProviders: {} }, { autoResumeLimitedThreads: "true" },
    { mcpServers: { remote: { transport: { ...http, arbitrary: true } } } },
    { usageLimitSources: settings.usageLimitSources }, { defaultRuntimeMode: "auto-accept-edits" }]) {
    await assert.rejects(request("setHostSettings", input));
  }
  for (const method of ["server.getSettings", "server.updateSettings", "server.reclaimDatabaseSpace", "constructor"]) {
    await assert.rejects(request(method));
  }
  assert.deepEqual(writes, []);
  const view = await request("getHostSettings");
  assert.ok(!JSON.stringify([view, await request("tools.agentMcpServers")]).includes(secret));
  assert.ok(view.usageLimitSources.proxy.managementKeySet);
  assert.ok(view.mcpServers.remote.transport.oauth.clientSecret.valueRedacted);
  assert.ok(!("worktreeOnDelete" in view.storageCleanup));
  const patch = { defaultRuntimeMode: "approval-required", idleCompaction: "off", autoResumeLimitedThreads: true,
    promptSuggestionsEnabled: false, autoUpdateProviders: true, storageCleanup: { logsAfterDays: 3,
      worktreeAfterDays: null, browserArtifactsAfterDays: 14 } };
  assert.equal(await request("setHostSettings", patch), true);
  assert.deepEqual(writes, [{ patch }]);
  // Toggling shared sign-in works; removing or changing an HTTP server's address signs out first.
  assert.equal(await request("setHostSettings", { mcpGatewayEnabled: true }), true);
  assert.deepEqual(writes.at(-1), { patch: { mcpGatewayEnabled: true } });
  const signOuts = [];
  let failSignOut = false;
  const gatewayMgr = providerManager({ async rpc(method, input) {
    if (method === "server.getSettings") return settings;
    if (method === "mcpGateway.signOut") {
      if (failSignOut) throw new Error("sign-out failed");
      signOuts.push(input);
      return;
    }
    writes.push({ method, input });
    return settings;
  } });
  // Toggling enabled or headers on the same address keeps the sign-in.
  await gatewayMgr.request("setHostSettings", { mcpServers: { remote: { enabled: false, transport: { ...http, headers: [] } } } });
  assert.deepEqual(signOuts, []);
  // Changing the URL or removing signs out before updating settings.
  await gatewayMgr.request("setHostSettings", { mcpServers: { remote: { enabled: true, transport: { ...http, url: "https://other.example.org" } } } });
  await gatewayMgr.request("setHostSettings", { mcpServers: { remote: null } });
  assert.deepEqual(signOuts, [
    { server: "remote", removingFrom: null },
    { server: "remote", removingFrom: null },
  ]);
  // If sign-out fails, the settings update must not run.
  const writesBefore = writes.length;
  failSignOut = true;
  await assert.rejects(gatewayMgr.request("setHostSettings", { mcpServers: { remote: null } }));
  assert.equal(writes.length, writesBefore);
});

// Catches leaks from provider snapshots, unsafe account mutations and forwarding management operations under the wrong RPC.
test("management adapts install progress, ACP, accounts, Codex resets and MCP sign-in", async () => {
  const instanceId = "second", provider = { instanceId, driver: "codex", auth: {}, version: "1",
    updateState: { status: "running", output: "private" }, setup: { canInstall: true } };
  const calls = [], install = { phase: "downloading", operationId: "op", downloadedBytes: 40 };
  const client = {
    async rpc(method, input) {
      calls.push({ method, input });
      if (method === "server.getConfig" || method === "server.updateProvider") return {
        settings: { providerInstances: {} }, providers: [provider],
      };
      if (method.startsWith("provider.install.")) return install;
      return true;
    },
    async *subscribe(method) {
      if (method === "provider.install.subscribe") yield install;
      else yield { type: "usageLimitSourcesUpdated", payload: { sources: [{ id: "hub",
        accounts: [{ id: "account", driver: "codex" }] }] } };
    },
    threads: { list: async () => [{ id: "a", title: "Used", providerInstanceId: instanceId },
      { id: "b", title: "Other", modelSelection: { instanceId: "third" } }] },
  };
  const { request } = providerManager(client);
  const { methods } = await request("capabilities");
  for (const [method, input] of [
    ["server.searchAcpRegistry", { query: "agent" }],
    ["server.prepareAcpRegistryAgent", { agentId: "agent" }],
    ["server.acceptAcpRegistryUrlAuth", { instanceId, elicitationId: "step" }],
    ["provider.mcpSignIn.start", { threadId: "thread", providerThreadId: "provider", server: "docs" }],
    ["provider.mcpSignIn.complete", { threadId: "thread", providerThreadId: "provider", server: "docs",
      callbackUrl: "https://example.org" }],
    ["provider.mcpStartupMessage", { instanceId, name: "docs", definedBy: "settings", projectId: null }],
    ["mcpGateway.servers", {}],
    ["mcpGateway.signIn.start", { server: "docs" }],
    ["mcpGateway.signIn.complete", { server: "docs", callbackUrl: "https://example.org" }],
    ["mcpGateway.signOut", { server: "docs" }],
    ["provider.consumeResetCredit", { instanceId }],
    ["provider.consumeResetCredit", { sourceId: "hub", accountId: "account", creditId: "credit" }],
  ]) {
    assert.ok(methods.includes(method));
    await request(method, input);
    assert.deepEqual(calls.at(-1), { method, input });
  }
  for (const action of ["start", "status", "cancel"]) {
    const input = action === "cancel" ? { instanceId, operationId: "op" } : { instanceId };
    assert.equal((await request("provider.install." + action, input)).downloadedBytes, 40);
  }
  const [updated] = await request("server.updateProvider", { provider: "codex", instanceId });
  assert.equal(updated.updateState.status, "running");
  assert.ok(!("output" in updated.updateState));
  const acp = { driver: "acpRegistry", displayName: "Agent", agentId: "agent" };
  await request("createProviderInstance", acp);
  assert.deepEqual(calls.at(-1).input.providerInstanceMutation.instance.config, { agentId: "agent" });
  await assert.rejects(request("createProviderInstance", { ...acp, config: { command: "other" } }));
  await assert.rejects(request("renameProviderInstance", { instanceId, displayName: "Name", applicationOnly: false }));
  assert.deepEqual(await request("listProviderThreads", { instanceId }), [{ threadId: "a", title: "Used" }]);
  provider.driver = "claudeAgent";
  provider.applicationOnly = true;
  await assert.rejects(request("removeProviderInstance", { instanceId }));
  await assert.rejects(request("provider.consumeResetCredit", { instanceId }));
});

// New days start the engine's own cleanup. Running another would report "nothing removed" after files were deleted.
test("a cleanup with new days reports the run that removed things, and old engines offer no preview", async () => {
  const saved = { worktreeAfterDays: null, logsAfterDays: 14 }, calls = [], capabilities = {};
  const report = (offset, bytesFreed) => ({ startedAt: new Date(Date.now() + offset).toISOString(), bytesFreed });
  const { request } = providerManager({
    async rpc(method, input) {
      calls.push(method);
      if (method === "server.getSettings") return { storageCleanup: saved };
      if (method === "server.getConfig") return { environment: { capabilities } };
      if (method === "server.updateSettings") Object.assign(saved, input.patch.storageCleanup);
      return report(0, 0);
    },
    async *subscribe() { yield null; yield report(-60_000, 1); yield report(1000, 2); },
  });
  const storageCleanup = { worktreeAfterDays: 30, logsAfterDays: 14 };
  assert.equal((await request("server.runStorageCleanup", { storageCleanup })).bytesFreed, 2);
  assert.ok(!calls.includes("server.runStorageCleanup"));
  await request("server.runStorageCleanup", { storageCleanup });
  assert.equal(calls.at(-1), "server.runStorageCleanup");
  assert.ok(!(await request("capabilities")).methods.includes("server.previewStorageCleanup"));
  capabilities.storageCleanupPreview = true;
  assert.ok((await request("capabilities")).methods.includes("server.previewStorageCleanup"));
});

test("managed storage stays separate from manual cleanup and requires host support", async () => {
  const calls = [], capabilities = { storageCleanupPreview: true };
  const settings = { usageLimitSources: {}, mcpServers: {}, storageCleanup: {
    managedBudgetGiB: 0, managedRetention: { buildHours: 3, unknown: true }, logsAfterDays: 12 } };
  const { request } = providerManager({ async rpc(method, input) {
    if (method === "server.getConfig") return { environment: { capabilities } };
    if (method === "server.getSettings") return settings;
    calls.push({ method, input });
    return { managedStorage: { complete: false } };
  } });
  const storageCleanup = { managedBudgetGiB: null, setupReserveGiB: 0, managedRetention: { tempHours: 1 } };
  const preview = { storageCleanup, includeManagedStorage: true };
  await request("capabilities");
  assert.ok(!("managedStorage" in await request("getHostSettings")));
  await assert.rejects(request("setHostSettings", { storageCleanup }));
  await assert.rejects(request("server.previewStorageCleanup", preview));
  capabilities.managedStorage = true;
  await request("capabilities");
  const view = await request("getHostSettings");
  assert.equal(view.managedStorage.managedBudgetGiB, 0);
  assert.equal(view.managedStorage.setupReserveGiB, 5);
  assert.equal(view.managedStorage.managedRetention.buildHours, 3);
  assert.equal(view.managedStorage.managedRetention.tempHours, 2);
  assert.ok(!("unknown" in view.managedStorage.managedRetention));
  assert.ok(!("discardLocalChanges" in view.managedStorage.managedRetention));
  assert.ok(!("scratchHours" in view.managedStorage.managedRetention));
  const unsupported = { storageCleanup: { managedRetention: { scratchHours: 48, discardLocalChanges: true } } };
  await assert.rejects(request("setHostSettings", unsupported));
  await assert.rejects(request("server.previewStorageCleanup", { ...unsupported, includeManagedStorage: true }));
  assert.ok(!("managedRetention" in view.storageCleanup));
  await assert.rejects(request("server.runStorageCleanup", { storageCleanup }));
  for (const managedRetention of [{ unknown: true }, { tempHours: 0 }, { buildHours: 1.5 }]) {
    await assert.rejects(request("setHostSettings", { storageCleanup: { managedRetention } }));
  }
  assert.deepEqual(calls, []);
  assert.equal((await request("server.previewStorageCleanup", preview)).managedStorage.complete, false);
  await request("setHostSettings", { storageCleanup });
  assert.deepEqual(calls, [
    { method: "server.previewStorageCleanup", input: preview },
    { method: "server.updateSettings", input: { patch: { storageCleanup } } },
  ]);
});

test("managed previews and saves distinguish a scratch clear from an unchanged limit", async t => {
  const calls = [];
  const { request } = providerManager({ async rpc(method, input) {
    if (method === "server.getConfig") return { environment: { capabilities: {
      storageCleanupPreview: true, managedStorage: true, disposableRetention: true } } };
    if (method === "server.getSettings") return { usageLimitSources: {}, mcpServers: {}, storageCleanup: {} };
    calls.push({ method, input });
    return {};
  } });
  await request("capabilities");
  const { managedStorage: { managedRetention } } = await request("getHostSettings");
  if (!("scratchHours" in managedRetention)) {
    await assert.rejects(request("setHostSettings", { storageCleanup: { managedRetention: { scratchHours: 48 } } }));
    return t.diagnostic("Pinned contracts predate disposable retention. Checked rejection.");
  }
  assert.equal(managedRetention.discardLocalChanges, false);
  assert.equal(managedRetention.scratchHours, null);
  const preview = { includeManagedStorage: true, storageCleanup: { managedRetention: { scratchHours: 48, discardLocalChanges: true } } };
  await request("server.previewStorageCleanup", preview);
  const clear = { storageCleanup: { managedRetention: { scratchHours: null } } };
  const keep = { storageCleanup: { managedRetention: { discardLocalChanges: false } } };
  await request("setHostSettings", clear);
  await request("setHostSettings", keep);
  assert.deepEqual(calls, [
    { method: "server.previewStorageCleanup", input: preview },
    { method: "server.updateSettings", input: { patch: clear } },
    { method: "server.updateSettings", input: { patch: keep } },
  ]);
});

test("an agent preview does not cancel the regular storage section's usage scan", async () => {
  const signals = [];
  const { request } = providerManager({ async rpc(method, input, signal) {
    if (method === "server.getConfig") return { environment: { capabilities: {
      storageCleanupPreview: true, managedStorage: true } } };
    signals.push(signal);
    return {};
  } });
  await request("capabilities");
  await request("server.previewStorageCleanup", {});
  await request("server.previewStorageCleanup", { includeManagedStorage: true });
  assert.deepEqual(signals.map(signal => signal.aborted), [false, false]);
  await request("server.previewStorageCleanup", {});
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false, false]);
  await request("cancelStoragePreview", { includeManagedStorage: true });
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true, false]);
});

// The engine's message can name private paths and accounts, so a manager only learns which known problem it is.
test("a provider problem leaves the host as a reason without the engine's message", async () => {
  const cases = [
    ["error", "Claude Agent CLI is installed but failed to run.", "failed"],
    ["error", "Codex app-server provider probe failed: spawn /home/private/bin EACCES.", "failed"],
    ["error", "Could not start Codex CLI (`/home/private/codex`). Check Settings. Make sure the configured executable exists and can be run.", "path"],
    ["error", "Timed out while checking Codex app-server provider status.", "timeout"],
    ["warning", 'Claude Code could not read its local credentials from the macOS Keychain. Run with CLAUDE_CONFIG_DIR set to "/home/private".', "keychain"],
    ["warning", "Claude Code could not read its local credentials from the local credential store.", "credentials"],
    ["error", "Muse Code CLI version check timed out.", "timeout"],
    ["warning", "Codex provider status has not been checked in this session yet.", "checking"],
    ["warning", "Checking Cursor SDK availability...", "checking"],
    ["error", "Couldn't reach the configured OpenCode server at https://private.example. Check that the server is running.", "server"],
    ["error", "Something new about private@example.org", "unknown"],
    ["warning", undefined, "unknown"],
    ["ready", "private", undefined],
  ];
  const providers = cases.map(([status, message]) => ({ instanceId: "a", driver: "codex", enabled: true, installed: true, auth: {}, status, message }));
  providers.push({ ...providers[0], enabled: false }, { ...providers[0], availability: "unavailable" });
  const manager = providerManager({ rpc: async () => ({ providers }), async close() {} }, () => {});
  const rows = await manager.request("listProviders");
  assert.deepEqual(rows.map(row => row.problem), [...cases.map(c => c[2]), undefined, undefined]);
  assert.ok(!JSON.stringify(rows).includes("private"));
  await manager.close();
});
