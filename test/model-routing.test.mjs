// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { picker, rememberedTier } from "../build/seszat/client/models.mjs";
import { refreshModelRoutingPreview, routingPreviewKey } from "../build/seszat/shared/seszat.mjs";
import { modelRouting, routingCatalog } from "../build/seszat/client/model-routing.mjs";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { workHosts } from "../build/seszat/tet/work-hosts.mjs";

const codexProvider = {
  instanceId: "local-codex",
  driver: "codex",
  displayName: "Codex",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  supportsRepositoryFree: true,
  models: [
    {
      slug: "astra-6.3",
      name: "Astra 6.3",
      isDefault: true,
      capabilities: {
        modelFamily: "openai",
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            role: "reasoning",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra high" },
            ],
          },
        ],
      },
    },
  ],
};

const claudeProvider = {
  instanceId: "local-claude",
  driver: "claudeAgent",
  displayName: "Claude",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  supportsRepositoryFree: true,
  models: [
    {
      slug: "opus-5.5",
      name: "Opus 5.5",
      isDefault: true,
      capabilities: {
        modelFamily: "anthropic",
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            role: "reasoning",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
              { id: "max", label: "Max" },
            ],
          },
        ],
      },
    },
  ],
};

// Catches Auto preview failing to resolve per-Space tier winners, dropping family alternatives, or leaking routedComplexity onto manual overrides.
test("Auto picker resolves per-Space tier winners, exposes family alternatives and keeps overrides single-thread", () => {
  const preview = {
    source: "default",
    policyRevision: null,
    tiers: [
      {
        complexity: "standard",
        enabled: true,
        status: "ready",
        reason: "Selected opus-5.5 (headroom 1.00).",
        winner: {
          candidateId: "claudeAgent/opus-5.5;effort=medium",
          instanceId: "local-claude",
          harness: "claudeAgent",
          model: "opus-5.5",
          modelFamily: "anthropic",
          options: [{ id: "effort", value: "medium" }],
          available: true,
          reserve: false,
          headroom: 1,
          availableAt: null,
          reasonCode: "selected",
        },
        alternatives: [
          {
            candidateId: "claudeAgent/opus-5.5;effort=medium",
            instanceId: "local-claude",
            harness: "claudeAgent",
            model: "opus-5.5",
            modelFamily: "anthropic",
            options: [{ id: "effort", value: "medium" }],
            available: true,
            reserve: false,
            headroom: 1,
            availableAt: null,
            reasonCode: "selected",
          },
          {
            candidateId: "codex/astra-6.3;reasoningEffort=medium",
            instanceId: "local-codex",
            harness: "codex",
            model: "astra-6.3",
            modelFamily: "openai",
            options: [{ id: "reasoningEffort", value: "medium" }],
            available: true,
            reserve: false,
            headroom: 0.9,
            availableAt: null,
            reasonCode: "eligible",
          },
        ],
      },
      {
        complexity: "complex",
        enabled: true,
        status: "ready",
        reason: "Selected astra-6.3 (headroom 0.90).",
        winner: {
          candidateId: "codex/astra-6.3;reasoningEffort=high",
          instanceId: "local-codex",
          harness: "codex",
          model: "astra-6.3",
          modelFamily: "openai",
          options: [{ id: "reasoningEffort", value: "high" }],
          available: true,
          reserve: false,
          headroom: 0.9,
          availableAt: null,
          reasonCode: "selected",
        },
        alternatives: [
          {
            candidateId: "codex/astra-6.3;reasoningEffort=high",
            instanceId: "local-codex",
            harness: "codex",
            model: "astra-6.3",
            modelFamily: "openai",
            options: [{ id: "reasoningEffort", value: "high" }],
            available: true,
            reserve: false,
            headroom: 0.9,
            availableAt: null,
            reasonCode: "selected",
          },
          {
            candidateId: "claudeAgent/opus-5.5;effort=high",
            instanceId: "local-claude",
            harness: "claudeAgent",
            model: "opus-5.5",
            modelFamily: "anthropic",
            options: [{ id: "effort", value: "high" }],
            available: true,
            reserve: false,
            headroom: 1,
            availableAt: null,
            reasonCode: "eligible",
          },
        ],
      },
      {
        complexity: "all_in",
        enabled: false,
        status: "unsatisfiable",
        reason: "Disabled",
        winner: null,
        alternatives: [],
      },
    ],
  };

  const host = {
    config: {
      settings: {
        defaultRuntimeMode: "auto",
        providerInstances: {
          "local-codex": { driver: "codex", enabled: true },
          "local-claude": { driver: "claudeAgent", enabled: true },
        },
      },
      providers: [codexProvider, claudeProvider],
    },
    pools: [],
    routingPreviews: new Map([[routingPreviewKey(null, null, false), preview]]),
  };

  assert.equal(rememberedTier({ dev: "complex", "*": "standard" }, "dev"), "complex");
  assert.equal(rememberedTier({ dev: "complex", "*": "complex" }, "personal"), "complex");
  assert.equal(rememberedTier({}, "personal"), "standard");

  const viewState = { spaceId: "dev", projectId: null, autoTiers: { dev: "complex" }, live: {} };
  const initial = picker(host, viewState, true, null);
  assert.equal(initial.routedComplexity, "complex");
  assert.equal(initial.view.autoRouting.active, true);
  assert.equal(initial.view.autoRouting.tier, "complex");
  assert.equal(initial.view.currentModel.auto, true);
  assert.equal(initial.view.currentModel.model, "Astra 6.3");
  assert.equal(initial.view.currentModel.effort, "high");
  assert.equal(initial.selection.model, "astra-6.3");
  assert.equal(initial.view.chatModes, undefined);

  // Switching to the alternative family in the same tier produces a manual override without routedComplexity.
  const complexTier = initial.view.autoRouting.tiers.find(t => t.id === "complex");
  const claudeAlt = complexTier.alternatives.find(c => c.modelFamily === "anthropic");
  assert.ok(claudeAlt);
  const overridden = picker(host, viewState, true, { id: claudeAlt.id, options: claudeAlt.options });
  assert.equal(overridden.routedComplexity, undefined);
  assert.equal(overridden.view.autoRouting.active, false);
  assert.equal(overridden.view.currentModel.model, "Opus 5.5");
  assert.equal(overridden.view.currentModel.effort, "high");
  assert.equal(overridden.selection.model, "opus-5.5");
});

// Catches Tet accepting unknown model slugs/options or failing to detect newly released models after a review.
test("Tet model_routing inspects live catalogs, rejects invalid slugs, saves validated policy and detects new models", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId, delivered); CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const signal = AbortSignal.timeout(5000);
  let invoke;
  let savedPolicy = null, synced = 0;
  const providers = [structuredClone(codexProvider), structuredClone(claudeProvider)];
  const home = {
    environmentId: "home",
    name: "Home",
    ready: true,
    config: {
      environment: { capabilities: { threadModelRouting: true } },
      providers,
    },
    client: {
      getConfig: async () => home.config,
      rpc(method, payload) {
        if (method === "server.getModelRouting") return Promise.resolve({ document: savedPolicy });
        if (method === "server.getModelRoutingState") return Promise.resolve({ pools: [] });
        if (method === "server.updateModelRouting") {
          if (payload.expectedRevision !== (savedPolicy?.revision ?? null)) throw new Error("Conflict");
          savedPolicy = { revision: "rev-1", policy: payload.policy };
          return Promise.resolve({ document: savedPolicy });
        }
        throw new Error("Unexpected RPC: " + method);
      },
      applicationAgents: {
        register(_options, callback) {
          invoke = callback;
          return { bind() {}, close() {} };
        },
      },
      threads: {
        getSnapshot: () => ({ projection: { thread: { id: "tet" }, messages: [], runs: [], runtimeRequests: [] } }),
        readMessageContext: ({ threadId, messageId }) => ({
          thread: { id: threadId },
          target: { messageId, runId: messageId, role: "user", text: "Update model tiers" },
        }),
      },
    },
  };
  const lib = { spaces: () => [{ id: "personal", name: "Personal" }], spaceOf: () => "personal" };
  const agent = createAssistant(db, {
    home,
    hosts: new Map([["home", home]]),
    lib,
    config: {},
    changed() {},
    work: { list: () => [], routingHosts: async () => [], syncRouting: async () => { synced++; } },
    conversation: { contact: () => ref },
  });
  agent.attach({ feeds: [], list: async () => [] });
  t.after(async () => { await agent.close(); db.close(); });

  db.prepare("INSERT INTO tet_posts VALUES ('personal','tet','tet','m1',1)").run();
  await agent.prepare("personal", { ...ref, messageId: "m1" }, false, "Update model tiers", [], signal, true);
  await invoke({ threadId: "tet", runId: "m1", userMessageId: "m1", name: "seszat_turn_context", arguments: {}, signal });

  const inspected = await invoke({
    threadId: "tet",
    runId: "m1",
    userMessageId: "m1",
    name: "model_routing",
    arguments: { action: "inspect" },
    signal,
  });
  assert.equal(inspected.hosts.length, 1);
  assert.deepEqual(inspected.hosts[0].models.map(m => m.slug), ["astra-6.3", "opus-5.5"]);
  assert.deepEqual(inspected.newModels, []);

  const badPolicy = {
    schemaVersion: 2,
    classes: {
      routine: { enabled: false, targets: [] },
      standard: { enabled: true, targets: [{ harness: "codex", model: "hallucinated-model", options: [] }] },
      complex: { enabled: false, targets: [] },
      all_in: { enabled: false, targets: [] },
    },
  };
  await assert.rejects(
    () => invoke({
      threadId: "tet",
      runId: "m1",
      userMessageId: "m1",
      name: "model_routing",
      arguments: { action: "update", expectedRevision: null, policy: badPolicy },
      signal,
    }),
    /not in the live catalog/,
  );

  const validPolicy = {
    schemaVersion: 2,
    classes: {
      routine: { enabled: true, targets: [{ harness: "codex", model: "astra-6.3", options: [{ id: "reasoningEffort", value: "low" }] }] },
      standard: { enabled: true, targets: [{ harness: "codex", model: "astra-6.3", options: [{ id: "reasoningEffort", value: "medium" }] }] },
      complex: { enabled: true, targets: [{ harness: "claudeAgent", model: "opus-5.5", options: [{ id: "effort", value: "high" }] }] },
      all_in: { enabled: true, targets: [{ harness: "claudeAgent", model: "opus-5.5", options: [{ id: "effort", value: "max" }] }] },
    },
  };
  for (const invalid of [{ harness: "invented" }, { options: [{ id: "reasoningEffort", value: "invalid" }] }]) {
    const policy = structuredClone(validPolicy);
    Object.assign(policy.classes.standard.targets[0], invalid);
    await assert.rejects(() => agent.updateModelRouting({ policy, expectedRevision: null }, signal), { status: 400 });
    assert.equal(savedPolicy, null);
    assert.equal(synced, 0);
  }
  const updated = await invoke({
    threadId: "tet",
    runId: "m1",
    userMessageId: "m1",
    name: "model_routing",
    arguments: { action: "update", expectedRevision: null, policy: validPolicy, summary: "Curated tiers" },
    signal,
  });
  assert.equal(updated.updated, true);
  assert.equal(updated.revision, "rev-1");
  assert.equal(synced, 1);
  await assert.rejects(() => agent.updateModelRouting({ policy: validPolicy, expectedRevision: null }, signal), { status: 409 });
  assert.equal(synced, 1);

  // A newly appearing non-legacy model should be flagged on subsequent inspect.
  providers[0].models.push({
    slug: "astra-6.4",
    name: "Astra 6.4",
    isDefault: false,
    capabilities: { modelFamily: "openai", optionDescriptors: [] },
  });
  const afterNew = await invoke({
    threadId: "tet",
    runId: "m1",
    userMessageId: "m1",
    name: "model_routing",
    arguments: { action: "inspect" },
    signal,
  });
  assert.equal(afterNew.newModels.length, 1);
  assert.equal(afterNew.newModels[0].slug, "astra-6.4");
});

// A sleeping worker must not block unrelated edits or let a stale Fleet reset overwrite a local policy.
test("Tet keeps offline targets and boosts, validates edits and checks resets against the latest Fleet revision", async t => {
  const db = new DatabaseSync(":memory:");
  let document = null, connect, disconnect;
  db.exec("CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  const config = { environment: { capabilities: { threadModelRouting: true } }, providers: [codexProvider] };
  const home = { environmentId: "home", name: "Home", ready: true, config, client: {
    getConfig: async () => config,
    async rpc(method, args) {
      if (method === "server.getModelRouting") return { document };
      assert.equal(method, "server.updateModelRouting");
      assert.equal(args.expectedRevision, document?.revision ?? null);
      document = { revision: document ? "second" : "first", policy: structuredClone(args.policy) };
      return { document };
    },
  } };
  const work = workHosts(null, home, () => {}, null, null, null, null, (open, down) => {
    connect = open;
    disconnect = down;
  });
  const agent = createAssistant(db, { home, hosts: new Map([["home", home]]), config: {}, work, lib: {} });
  t.after(async () => { work.close(); await agent.close(); db.close(); });
  const signal = AbortSignal.timeout(5000);
  const route = { id: "worker", side: "device", service: "tools" };
  await connect({ ...route, id: "legacy" }, { send({ id, action }) {
    this.onmessage(action === "hello" ? { id, value: { environmentId: "legacy", name: "Old host", modelRouting: true } }
      : { id, status: 426 });
  } }, () => true);
  assert.equal((await work.routingHosts(signal))[0].unsupported, true);
  const models = routingCatalog({ providers: [claudeProvider] });
  models[0].controls.push({ id: "fastMode", type: "boolean" });
  const pushes = [];
  await connect(route, { send({ id, action, document }) {
    if (action === "syncRouting") pushes.push(document.revision);
    const value = action === "hello" ? { environmentId: "work", name: "Worker", modelRouting: true } : { models };
    this.onmessage({ id, value });
  } }, () => true);
  const reset = { environmentId: "work", hostRevision: "local", expectedRevision: "stale" };
  await assert.rejects(work.resetRouting(reset, signal), /No Fleet policy/);
  const policy = { schemaVersion: 2, boostedFamilies: ["anthropic"], classes: {
    routine: { enabled: false, targets: [] },
    standard: { enabled: true, targets: [{ harness: "codex", model: "astra-6.3", options: [] }] },
    complex: { enabled: true, targets: [{ harness: "claudeAgent", model: "opus-5.5",
      options: [{ id: "effort", value: "max" }, { id: "fastMode", value: true }] }] },
    all_in: { enabled: false, targets: [] },
  } };
  await agent.updateModelRouting({ expectedRevision: null, policy }, signal);
  await assert.rejects(work.resetRouting(reset, signal), { status: 409 });
  assert.deepEqual(pushes, ["first"]);
  disconnect(route, false);
  policy.classes.standard.enabled = false;
  policy.classes.complex.targets[0].options.reverse();
  const saved = await agent.updateModelRouting({ expectedRevision: "first", policy }, signal);
  assert.deepEqual(saved.policy, policy);
  // Changing a boolean to a string must not reuse the offline target, even with the same candidate ID.
  for (const edit of [{ model: "made-up" }, { options: [{ id: "effort", value: "low" }] },
    { options: [{ id: "effort", value: "max" }, { id: "fastMode", value: "true" }] }]) {
    const changed = structuredClone(policy);
    Object.assign(changed.classes.complex.targets[0], edit);
    await assert.rejects(agent.updateModelRouting({ expectedRevision: "second", policy: changed }, signal), { status: 400 });
  }
  policy.boostedFamilies.push("google");
  await assert.rejects(agent.updateModelRouting({ expectedRevision: "second", policy }, signal), { status: 400 });
});

// Catches Settings accidentally using the composer's three quick picks and dropping Routine or its headroom.
test("Settings previews all four routing tiers in the chosen project", async () => {
  const client = { async rpc(method, input) {
    assert.equal(method, "server.previewModelRouting");
    assert.equal(input.projectId, "project");
    return { tiers: input.tiers.map(complexity => ({ complexity, winner: { model: "astra-6.3", instanceId: "local-codex" },
      alternatives: [{ modelFamily: "openai", headroom: 0.73 }] })) };
  } };
  const other = structuredClone(codexProvider);
  other.instanceId = "other";
  other.models[0].capabilities.optionDescriptors[0].currentValue = "low";
  const tiers = await modelRouting(client, "project", undefined, { providers: [other, codexProvider] });
  assert.deepEqual(tiers.map(t => t.complexity), ["routine", "standard", "complex", "all_in"]);
  assert.equal(tiers[0].winner.model, "astra-6.3");
  assert.deepEqual(tiers[0].reasoning, { id: "reasoningEffort", value: "medium" });
  assert.equal(tiers[0].alternatives[0].headroom, 0.73);
});

// A temporary preview failure must not clear the last Auto choice in other open drafts.
test("failed Auto refresh retains the cached winner", async () => {
  const key = routingPreviewKey("project");
  const cached = { tiers: [{ complexity: "standard", winner: { model: "astra-6.3" } }] };
  const host = { config: { environment: { capabilities: { threadModelRouting: true } } },
    client: { async rpc() { throw new Error("Offline"); } }, routingPreviews: new Map([[key, cached]]) };
  await refreshModelRoutingPreview(host, { projectId: "project" });
  assert.equal(host.routingPreviews.get(key), cached);
  assert.equal(host.routingPreviewRequests.size, 0);
});
