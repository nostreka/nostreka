// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { workHosts } from "../build/seszat/tet/work-hosts.mjs";
import { serve, serveHost } from "../build/seszat/connect/listener.mjs";
import { providerManager, remoteProviders } from "../build/seszat/shared/providers.mjs";
import { MANAGE_SCOPES, requireManagement } from "../build/seszat/shared/seszat.mjs";

// A valid conversation bearer or a shared host's non-owner must never satisfy the management boundary.
test("management checks both effective scope lists and the environment owner", async t => {
  assert.deepEqual(MANAGE_SCOPES, ["orchestration:read", "providers:manage"]);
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
    const manager = providerManager(client, state => local ? received.resolve(state) : channel.onmessage({ state }), local);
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
