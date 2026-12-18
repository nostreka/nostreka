// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { picker } from "../build/seszat/client/models.mjs";
import { send } from "../build/seszat/shared/seszat.mjs";

function setup() {
  const provider = { instanceId: "antigravity", driver: "antigravity", enabled: true, installed: true,
    status: "ready", auth: { status: "authenticated" }, models: [{ slug: "example" }],
    supportedRuntimeModes: ["auto-accept-edits", "full-access", "approval-required"] };
  const settings = { defaultRuntimeMode: "auto", providerInstances: { antigravity: provider } };
  const config = { settings, providers: [provider] };
  const host = { config, environmentId: "host", ready: true,
    client: { getConfig: async () => config, threads: { create: input => input } } };
  const ref = { environmentId: "host", threadId: "thread" };
  const { view, selection } = picker(host, { live: {} }, true);
  return { host, ref, provider, view, selection };
}

// Missing auto must neither hide the model nor let the server fall back to supervised mode.
test("the picker and new threads use the best supported mode up to the host default", async () => {
  const { host, ref, provider, view, selection } = setup();
  assert.equal(view.currentModel.available, true);
  const created = await send(host, ref, { text: "hello" }, { create: true, modelSelection: selection });
  assert.equal(created.runtimeMode, "auto-accept-edits");
  provider.supportedRuntimeModes = ["full-access"];
  assert.equal(picker(host, { live: {} }, true).view.modelOptions[0].available, false);
  await assert.rejects(send(host, ref, { text: "hello" }, { create: true, modelSelection: selection }), { status: 409 });
});

// Switching provider must update the conversation mode before the new turn starts.
test("a model switch respects the thread mode even on a more permissive host", async () => {
  const { host, ref, selection } = setup();
  host.config.settings.defaultRuntimeMode = "full-access";
  const thread = { projectId: null, runtimeMode: "auto", modelSelection: { instanceId: "codex" } };
  const calls = [];
  host.client.threads = {
    get: async () => ({ thread, runs: [] }),
    setRuntimeMode: async (id, mode) => calls.push([id, mode]),
    send: async (id, input) => calls.push([id, input.modelSelection]),
  };
  await send(host, ref, { text: "hello" }, { modelSelection: selection });
  assert.deepEqual(calls, [[ref.threadId, "auto-accept-edits"], [ref.threadId, selection]]);
});
