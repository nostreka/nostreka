// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { draftPermissions, picker } from "../build/seszat/client/models.mjs";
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

// Auto replaces its model at a usage limit, so picking the one it already uses has to end Auto.
test("picking the model Auto already uses keeps the thread on it", async () => {
  const { host, ref, selection } = setup();
  const thread = { projectId: null, runtimeMode: "auto-accept-edits", modelSelection: selection, autoModelTier: "standard" };
  const calls = [];
  host.client.threads = {
    get: async () => ({ thread, runs: [] }),
    setModelSelection: async (id, model) => calls.push(["pick", id, model]),
    send: async () => calls.push(["send"]),
  };
  await send(host, ref, { text: "hello" }, { modelSelection: selection, fromApp: true });
  assert.deepEqual(calls.splice(0), [["pick", ref.threadId, selection], ["send"]]);
  await send(host, ref, { text: "hello" }, { fromApp: true });
  await send(host, ref, { text: "hello" }, { modelSelection: { ...selection, model: "other" }, fromApp: true }).catch(() => {});
  assert.ok(calls.every(([name]) => name === "send"));
});

// A draft must start its thread in the mode it showed, or not at all.
test("a new thread starts in the permissions its draft shows", async () => {
  const { host, ref, provider } = setup();
  const start = () => {
    const v = { live: {}, runtimeMode: "full-access" };
    const { selection } = picker(host, v, true);
    const { mode, modes } = draftPermissions(host, v, selection, true);
    return { mode, modes, sent: () => send(host, ref, { text: "hello" }, { create: true, modelSelection: selection, runtimeMode: mode }) };
  };
  const chosen = start();
  assert.equal(chosen.mode, "full-access");
  assert.equal((await chosen.sent()).runtimeMode, "full-access");
  // The same draft on a computer whose administrator allows less.
  host.config.managedPolicy = { organization: "Example", lockedSettings: [], limits: { maxRuntimeMode: "auto" } };
  const limited = start();
  assert.equal(limited.mode, "auto-accept-edits");
  assert.deepEqual(limited.modes, ["approval-required", "auto-accept-edits"]);
  assert.equal((await limited.sent()).runtimeMode, "auto-accept-edits");
  provider.supportedRuntimeModes = ["approval-required"];
  await assert.rejects(limited.sent(), { status: 409 });
});

// A folder can require more approval than its computer, or less.
test("a draft follows its folder's default permissions until the person chooses", async () => {
  const { host, ref, provider } = setup();
  const { settings } = host.config;
  settings.defaultRuntimeMode = "full-access";
  settings.projectSettingsOverrides = { strict: { defaultRuntimeMode: "approval-required" }, plain: {} };
  const v = { live: {}, projectId: "strict" };
  const check = async (mode, available = true) => {
    const { view, selection } = picker(host, v, true);
    assert.equal(view.modelOptions[0].available, available);
    assert.equal(draftPermissions(host, v, selection, true).mode, mode);
    const start = shown => send(host, ref, { text: "hello" },
      { create: true, projectId: v.projectId, modelSelection: { instanceId: "antigravity", model: "example" }, runtimeMode: shown });
    for (const shown of [mode, undefined]) {
      // Without a chosen mode the first run must come out the same.
      if (!shown && v.runtimeMode) continue;
      if (available) assert.equal((await start(shown)).runtimeMode, mode);
      else await assert.rejects(start(shown), { status: 409 });
    }
  };
  await check("approval-required");
  for (const projectId of ["plain", "unknown", null, undefined]) {
    v.projectId = projectId;
    await check("full-access");
  }
  settings.defaultRuntimeMode = "approval-required";
  settings.projectSettingsOverrides.open = { defaultRuntimeMode: "full-access" };
  host.config = { ...host.config };
  v.projectId = "open";
  await check("full-access");
  v.runtimeMode = "auto-accept-edits";
  await check("auto-accept-edits");
  v.projectId = "strict";
  await check("auto-accept-edits");
  v.runtimeMode = undefined;
  provider.supportedRuntimeModes = ["full-access"];
  host.config = { ...host.config };
  await check("approval-required", false);
  v.projectId = "open";
  await check("full-access");
});
