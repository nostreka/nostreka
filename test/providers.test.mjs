// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { providerManager, remoteProviders } from "../build/seszat/shared/providers.mjs";
import { MANAGE_SCOPES, requireManagement } from "../build/seszat/shared/seszat.mjs";

// A valid conversation bearer or a shared host's non-owner must never satisfy the management boundary.
test("management checks both effective scope lists and the environment owner", async t => {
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
    session[field] = MANAGE_SCOPES;
  }
});

// Both transports must preserve host-only config, restrict mutations and cancel the live auth flow at teardown.
test("local and remote provider panels use the same narrow operations", async () => {
  for (const local of [false, true]) {
    const instanceId = "custom";
    const instance = { driver: "codex", config: { preserved: true } };
    const row = { ...instance, instanceId, enabled: true, auth: { endpoint: "https://example.org/private" },
      usageLimits: { windows: [{ label: "Week", usedPercent: 9 }], credentialFingerprint: "private" } };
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
      async *subscribe() { yield await next.promise; },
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
