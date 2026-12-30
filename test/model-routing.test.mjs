// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { picker, rememberedTier } from "../build/seszat/client/models.mjs";
import { chooseModel, refreshModelRoutingPreview, routingPreviewKey } from "../build/seszat/shared/seszat.mjs";
import { mergeRoutingPools, modelRouting, routingCatalog } from "../build/seszat/client/model-routing.mjs";
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";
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

// Catches a thread losing its model because one provider check timed out while Seszat still offered the known models.
test("A thread keeps its model while Seszat retains the provider's models after a failed check", () => {
  const thread = { modelSelection: { instanceId: "local-codex", model: "astra-6.3" } };
  const currentModel = provider => picker({ pools: [], config: {
    settings: { defaultRuntimeMode: "auto", providerInstances: { "local-codex": { driver: "codex", enabled: true } } },
    providers: [provider],
  } }, { spaceId: "dev", live: thread }, false).view.currentModel;
  const timedOut = { ...codexProvider, status: "warning" };
  const retained = { ...timedOut, modelsRetained: true };
  assert.equal(currentModel(retained).available, true);
  assert.equal(currentModel(timedOut).available, false);
  assert.deepEqual(routingCatalog({ providers: [retained] }).map(m => m.slug), ["astra-6.3"]);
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
    config: { allowBackgroundInference: false },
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

function channelPair() {
  const host = { onmessage: null, onclose: null, close() { device.onclose?.(); } };
  const device = { onmessage: null, onclose: null, close() { host.onclose?.(); } };
  host.send = msg => queueMicrotask(() => device.onmessage?.(msg));
  device.send = msg => queueMicrotask(() => host.onmessage?.(msg));
  return { host, device };
}

// Catches a tet-only home hiding work hosts' active routing and usage pools behind an empty home policy store.
test("Tet model_routing inspect reports each work host's effective routing, source and aggregated usage pools", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  const signal = AbortSignal.timeout(5000);
  let fleetDoc = null, connect;
  const homeConfig = { environment: { capabilities: { threadModelRouting: true } }, providers: [] };
  const home = {
    environmentId: "athena", name: "Athena", ready: true, tetOnly: true, config: homeConfig,
    client: {
      getConfig: async () => homeConfig,
      async rpc(method, args) {
        if (method === "server.getModelRouting") return { document: fleetDoc };
        if (method === "server.previewModelRouting") return { source: "default", policyRevision: null, tiers: [] };
        if (method === "server.getModelRoutingState") return { pools: [] };
        if (method === "server.updateModelRouting") {
          fleetDoc = { revision: "fleet-1", policy: structuredClone(args.policy) };
          return { document: fleetDoc };
        }
        throw new Error("Unexpected RPC: " + method);
      },
    },
  };
  const work = workHosts(null, home, () => {}, null, null, null, null, open => { connect = open; });
  const agent = createAssistant(db, { home, hosts: new Map([["athena", home]]), config: {}, work, lib: {} });
  t.after(async () => { work.close(); await agent.close(); db.close(); });

  const localPolicy = {
    schemaVersion: 2,
    boostedFamilies: ["anthropic"],
    classes: {
      routine: { enabled: false, targets: [] },
      standard: { enabled: true, targets: [{ harness: "claudeAgent", model: "opus-5.5", options: [{ id: "effort", value: "high" }] }] },
      complex: { enabled: true, targets: [{ harness: "claudeAgent", model: "opus-5.5", options: [{ id: "effort", value: "max" }] }] },
      all_in: { enabled: false, targets: [] },
    },
  };
  let hostADoc = null;
  let hostBDoc = { revision: "local-b", policy: localPolicy };
  const makeWorkerClient = (providers, getDoc, setDoc, previewTiers, pools) => ({
    getConfig: async () => ({ environment: { capabilities: { threadModelRouting: true } }, providers }),
    async rpc(method, args) {
      if (method === "server.getModelRouting") return { document: getDoc() };
      if (method === "server.previewModelRouting") return { source: getDoc() ? "policy" : "default", policyRevision: getDoc()?.revision ?? null, tiers: previewTiers() };
      if (method === "server.getModelRoutingState") return { pools };
      if (method === "server.updateModelRouting") {
        const next = { revision: "synced-" + (getDoc()?.revision ?? "0"), policy: structuredClone(args.policy) };
        setDoc(next);
        return { document: next };
      }
      throw new Error("Unexpected RPC: " + method);
    },
  });

  const pairA = channelPair();
  const hostAClient = makeWorkerClient(
    [codexProvider, claudeProvider],
    () => hostADoc,
    doc => { hostADoc = doc; },
    () => [{
      complexity: "complex", enabled: true, status: "ready", reason: null,
      winner: { candidateId: "c1", instanceId: "local-codex", harness: "codex", model: "astra-6.3", modelFamily: "openai", options: [{ id: "reasoningEffort", value: "high" }], available: true, reserve: false, headroom: 0.72, availableAt: null, reasonCode: "ok" },
      alternatives: [
        { candidateId: "c1", instanceId: "local-codex", harness: "codex", model: "astra-6.3", modelFamily: "openai", options: [{ id: "reasoningEffort", value: "high" }], available: true, reserve: false, headroom: 0.72, availableAt: null, reasonCode: "ok" },
        { candidateId: "c2", instanceId: "local-claude", harness: "claudeAgent", model: "opus-5.5", modelFamily: "anthropic", options: [{ id: "effort", value: "max" }], available: true, reserve: false, headroom: 0.85, availableAt: null, reasonCode: "ok" },
      ],
    }],
    [{ poolId: "codex_pool", models: ["astra-6.3"], published: true, headroom: 0.72, reserve: false, availableAt: null }],
  );
  serveWork(pairA.host, ":memory:", "tools-a", { client: hostAClient, name: "Hephaistos", environmentId: "hephaistos", personal: true });
  await connect({ id: "route-a", side: "device", service: "tools" }, pairA.device, () => true);

  const pairB = channelPair();
  const hostBClient = makeWorkerClient(
    [codexProvider, claudeProvider],
    () => hostBDoc,
    doc => { hostBDoc = doc; },
    () => [{
      complexity: "complex", enabled: true, status: "ready", reason: null,
      winner: { candidateId: "c2", instanceId: "local-claude", harness: "claudeAgent", model: "opus-5.5", modelFamily: "anthropic", options: [{ id: "effort", value: "max" }], available: true, reserve: true, headroom: 0, availableAt: "2026-12-20T12:00:00Z", reasonCode: "reserve" },
      alternatives: [],
    }],
    [
      { poolId: "codex_pool", models: ["astra-6.3", "luna-6"], published: true, headroom: 0.35, reserve: true, availableAt: "2026-12-20T12:00:00Z" },
      { poolId: "claude_pool", models: ["opus-5.5"], published: true, headroom: 0, reserve: true, availableAt: "2026-12-20T11:30:00+02:00" },
      { poolId: "hidden_pool", models: ["ignored"], published: false, headroom: 0.9, reserve: false, availableAt: null },
    ],
  );
  serveWork(pairB.host, ":memory:", "tools-b", { client: hostBClient, name: "Draugr", environmentId: "draugr", personal: true });
  await connect({ id: "route-b", side: "device", service: "tools" }, pairB.device, () => true);

  const inspected = await agent.inspectModelRouting(signal);
  assert.equal(inspected.currentPolicy, null);
  const heph = inspected.hosts.find(h => h.environmentId === "hephaistos");
  const draugr = inspected.hosts.find(h => h.environmentId === "draugr");
  assert.equal(heph.routingSource, "default");
  assert.equal(heph.override, false);
  assert.equal(heph.effectiveTiers[0].winner.model, "astra-6.3");
  assert.equal(heph.effectiveTiers[0].alternatives.length, 2);
  assert.equal("pools" in heph, false);

  assert.equal(draugr.routingSource, "local");
  assert.equal(draugr.override, true);
  assert.deepEqual(draugr.policy, localPolicy);
  assert.equal(draugr.effectiveTiers[0].winner.model, "opus-5.5");

  assert.deepEqual(inspected.pools, [
    { poolId: "claude_pool", models: ["opus-5.5"], headroom: 0, reserve: true, availableAt: "2026-12-20T11:30:00+02:00", hosts: ["Draugr"] },
    { poolId: "codex_pool", models: ["astra-6.3", "luna-6"], headroom: 0.35, reserve: true, availableAt: "2026-12-20T12:00:00Z", hosts: ["Draugr", "Hephaistos"] },
  ]);

  // Saving a Fleet policy syncs the non-overridden host so its routingSource becomes "fleet".
  await agent.updateModelRouting({ expectedRevision: null, policy: localPolicy }, signal);
  const afterSync = await agent.inspectModelRouting(signal);
  assert.equal(afterSync.hosts.find(h => h.environmentId === "hephaistos").routingSource, "fleet");
  assert.equal(afterSync.hosts.find(h => h.environmentId === "draugr").routingSource, "local");

  // An agent sees which computer ignores the policy and why, and only values its models accept.
  const read = await agent.modelPolicy(signal);
  assert.equal(read.revision, "fleet-1");
  assert.deepEqual(read.hosts, [
    { name: "Hephaistos", online: true, followsPolicy: true },
    { name: "Draugr", online: true, followsPolicy: false, ownPolicy: localPolicy },
  ]);
  const opus = read.models.find(m => m.model === "opus-5.5");
  assert.deepEqual([opus.harness, opus.family, opus.hosts], ["claudeAgent", "anthropic", ["Hephaistos", "Draugr"]]);
  assert.ok(opus.options.effort.includes("max"));
});

// Catches detectNewModels staying blind to work-host catalogs and never seeding a baseline before the first policy save.
test("Tet seeds work-host model baselines automatically and surfaces new work-host models in turn context", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  db.exec("CREATE TABLE tet_posts(spaceId TEXT, kind TEXT, threadId TEXT, messageId TEXT, delivered INTEGER)");
  const signal = AbortSignal.timeout(5000);
  let connect, invoke;
  const homeConfig = { environment: { capabilities: { threadModelRouting: true } }, providers: [] };
  const ref = { source: "tet", environmentId: "athena", threadId: "tet" };
  const home = {
    environmentId: "athena", name: "Athena", ready: true, tetOnly: true, config: homeConfig,
    client: {
      getConfig: async () => homeConfig,
      async rpc(method) {
        if (method === "server.getModelRouting") return { document: null };
        if (method === "server.previewModelRouting") return { source: "default", policyRevision: null, tiers: [] };
        if (method === "server.getModelRoutingState") return { pools: [] };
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
          target: { messageId, runId: messageId, role: "user", text: "Hello" },
        }),
      },
    },
  };
  const work = workHosts(null, home, () => {}, null, null, null, null, open => { connect = open; });
  const lib = { spaces: () => [{ id: "personal", name: "Personal" }], spaceOf: () => "personal" };
  const agent = createAssistant(db, {
    home, hosts: new Map([["athena", home]]), lib, config: { allowBackgroundInference: false }, changed() {}, work,
    conversation: { contact: () => ref },
  });
  agent.attach({ feeds: [], list: async () => [] });
  t.after(async () => { work.close(); await agent.close(); db.close(); });

  const workerProviders = [structuredClone(codexProvider)];
  let workerRuntimeCalls = 0;
  const pair = channelPair();
  const workerClient = {
    getConfig: async () => ({ environment: { capabilities: { threadModelRouting: true } }, providers: workerProviders }),
    async rpc(method) {
      if (method === "server.getModelRouting") return { document: null };
      if (method === "server.previewModelRouting") { workerRuntimeCalls++; return { source: "default", policyRevision: null, tiers: [] }; }
      if (method === "server.getModelRoutingState") { workerRuntimeCalls++; return { pools: [] }; }
      throw new Error("Unexpected RPC: " + method);
    },
  };
  serveWork(pair.host, ":memory:", "tools-w", { client: workerClient, name: "Hephaistos", environmentId: "hephaistos", personal: true });
  await connect({ id: "route-w", side: "device", service: "tools" }, pair.device, () => true);

  // Settings catalog fetch must not wait on runtime preview/pool RPCs on work hosts.
  workerRuntimeCalls = 0;
  await agent.inspectModelRouting(signal, true);
  assert.equal(workerRuntimeCalls, 0);

  // First inspect seeds the baseline without spamming existing models as new, even with no policy saved yet.
  const first = await agent.inspectModelRouting(signal);
  assert.deepEqual(first.newModels, []);
  assert.equal(workerRuntimeCalls, 2);

  // A second harness authenticating later seeds its own per-harness baseline instead of flooding newModels,
  // while a new non-legacy model on an already-seen harness surfaces in turn context and inspect.
  workerProviders.push(structuredClone(claudeProvider));
  workerProviders[0].models.push({
    slug: "gpt-6.4-astra", name: "GPT 6.4 Astra", isDefault: false,
    capabilities: { modelFamily: "openai", optionDescriptors: [] },
  });
  await work.routingHosts(signal);

  db.prepare("INSERT INTO tet_posts VALUES ('personal','tet','tet','m1',1)").run();
  await agent.prepare("personal", { ...ref, messageId: "m1" }, false, "Hello", [], signal, true);
  const turn = await invoke({ threadId: "tet", runId: "m1", userMessageId: "m1", name: "seszat_turn_context", arguments: {}, signal });
  assert.match(turn.context, /gpt-6\.4-astra/);
  assert.doesNotMatch(turn.context, /opus-5\.5/);

  // Inspecting returns the new model once and marks it known so declined reviews do not repeat every session.
  const second = await agent.inspectModelRouting(signal);
  assert.deepEqual(second.newModels.map(m => [m.host, m.slug]), [["Hephaistos", "gpt-6.4-astra"]]);
  const third = await agent.inspectModelRouting(signal);
  assert.deepEqual(third.newModels, []);

  // Mixed timezone offsets in pool availableAt must compare instants chronologically, not lexicographically.
  const merged = mergeRoutingPools([
    { host: "A", pools: [{ poolId: "p", models: ["m1"], headroom: 0.5, reserve: false, availableAt: "2026-12-20T10:30:00+02:00" }] },
    { host: "B", pools: [{ poolId: "p", models: ["m2"], headroom: 0.2, reserve: false, availableAt: "2026-12-20T09:00:00Z" }] },
  ]);
  assert.equal(merged[0].availableAt, "2026-12-20T09:00:00Z");
  assert.equal(merged[0].headroom, 0.2);
});

// A lost acknowledgement must not duplicate a retry or clear a draft typed after the original prompt.
test("retry reuses the same command and message after a lost acknowledgement", async t => {
  const { workspace } = await import("../build/seszat/client/workspace.mjs");
  const modelSelection = { instanceId: "local-codex", model: "astra-6.3" };
  const thread = { id: "thread", modelSelection };
  const ref = { source: "seszat", environmentId: "host", threadId: thread.id };
  const config = { providers: [codexProvider], environment: { capabilities: {} },
    settings: { defaultRuntimeMode: "auto", providerInstances: { "local-codex": { driver: "codex", enabled: true } }, projectSettingsOverrides: {} } };
  const sent = [], writes = [];
  const client = { getConfig: async () => config, threads: {
    get: async () => ({ thread, runs: [] }),
    send(_, message) {
      sent.push(message);
      if (sent.length === 1) throw new Error("Lost acknowledgement");
    },
  } };
  const host = { environmentId: "host", ready: true, config, projects: [], client, threads: new Map([[thread.id, thread]]) };
  let update;
  const app = workspace({ hosts: new Map([["host", host]]), emit() {}, native(method) { writes.push(method); },
    followThread(_, threadId, focus, handle) {
      update = handle;
      return { threadId, stop() {}, projection: () => ({ thread, runs: [] }) };
    } });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: "host", threadId: thread.id });
  update({ modelSelection, messages: [{ ref, id: "original", retryRunId: "run", text: "Again" }] });
  const retry = () => app.call("view", "retryMessage", { messageId: "original", runId: "run" });
  await assert.rejects(retry(), /Lost acknowledgement/);
  await retry();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, "Again");
  assert.notEqual(sent[0].messageId, "original");
  assert.equal(sent[0].messageId, sent[1].messageId);
  assert.equal(sent[0].commandId, sent[1].commandId);
  assert.ok(!writes.includes("checkpoint") && !writes.includes("ack"));
});

// The desktop used to say "check your connection" for a message that had arrived, so an edited copy went out as a second one.
test("a send without an answer stays unconfirmed until the host has the message", async t => {
  const { workspace } = await import("../build/seszat/client/workspace.mjs");
  const modelSelection = { instanceId: "local-codex", model: "astra-6.3" };
  const thread = { id: "thread", modelSelection };
  const config = { providers: [codexProvider], environment: { capabilities: {} },
    settings: { defaultRuntimeMode: "auto", providerInstances: { "local-codex": { driver: "codex", enabled: true } }, projectSettingsOverrides: {} } };
  const checkpoints = [], acks = [];
  let reads, arrived;
  const client = { getConfig: async () => config, threads: {
    async get() {
      if (reads === "lost") throw new Error("Connection lost");
      return { thread, runs: [] };
    },
    async send(_, message) { arrived = message; reads = "lost"; throw new Error("Connection lost"); },
    async readMessageContext({ messageId }) {
      if (reads === "lost") throw new Error("Connection lost");
      return { thread, target: { role: "user", messageId: arrived.messageId === messageId && messageId } };
    },
  } };
  const host = { environmentId: "host", ready: true, config, projects: [], client, threads: new Map([[thread.id, thread]]) };
  let update, state;
  const app = workspace({ hosts: new Map([["host", host]]),
    emit(type, data) { if (type === "view" && data.update.state) state = data.update.state; },
    async native(action, data) { (action === "checkpoint" ? checkpoints : acks).push(structuredClone(data)); },
    followThread(_, threadId, focus, handle) {
      update = handle;
      return { threadId, stop() {}, projection: () => ({ thread, runs: [] }) };
    } });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: "host", threadId: thread.id });
  update({ modelSelection, messages: [] });

  await assert.rejects(app.call("view", "send", { text: "First" }), /^Error: No confirmation received\. Check the thread/);
  assert.equal(state.unconfirmed, true);
  update({ reconnecting: true });
  // The edited message never left, so only the first one still needs checking.
  await assert.rejects(app.call("view", "send", { text: "First, edited" }), /^Error: The message wasn’t sent/);
  assert.equal(state.unconfirmed, true);
  assert.deepEqual([checkpoints.at(-1).pending.messageId, checkpoints.at(-1).pending.edited], [arrived.messageId, true]);

  reads = "back";
  app.changed(host);
  for (let i = 0; i < 20 && state.unconfirmed; i++) await new Promise(setImmediate);
  assert.equal(state.unconfirmed, undefined);
  assert.equal(acks[0].recovered, arrived.commandId);
});

// Asking for Codex must never quietly start a helper on another family, and the start must carry exactly the checked model.
test("a work host starts a helper on the requested family and level or refuses", async t => {
  const { host: server, device: peer } = channelPair();
  const signal = AbortSignal.timeout(5000), created = [];
  const row = (modelFamily, instanceId, model, available = true) => ({ modelFamily, instanceId, model, available,
    options: modelFamily === "openai" ? [{ id: "reasoningEffort", value: "high" }] : [] });
  const claude = { instanceId: "local-claude", driver: "claudeAgent", displayName: "Claude", enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: [{ slug: "opus", name: "Opus", isDefault: true, capabilities: { modelFamily: "anthropic" } }] };
  const config = { environment: { capabilities: { threadModelRouting: true } }, providers: [codexProvider, claude],
    settings: { providerInstances: { "local-codex": { enabled: true }, "local-claude": { enabled: true } }, projectSettingsOverrides: {}, defaultRuntimeMode: "full-access" } };
  let alternatives = [row("anthropic", "local-claude", "opus"), row("openai", "local-codex", "astra-6.3")];
  const client = {
    getConfig: async () => config,
    async rpc(method, { tiers }) {
      assert.equal(method, "server.previewModelRouting");
      return { tiers: tiers.map(complexity => ({ complexity, winner: alternatives[0], alternatives, reason: null })) };
    },
    threads: { create: async input => { created.push(input); } },
  };
  const host = { client, config, ready: true, environmentId: "work", url: "https://synthetic.invalid" };
  server.onclose = () => {};
  serveWork(server, ":memory:", "grant", host);
  t.after(() => server.onclose());
  const call = workClient(peer);
  assert.equal((await call("hello")).modelChoices, true);

  const space = "personal";
  const choices = await call("modelChoices", { space, complexity: "complex" });
  const { name, ...model } = chooseModel(choices, "complex", "openai");
  assert.equal(name, "Astra 6.3");
  await call("start", { space, commandId: crypto.randomUUID(), text: "Zrób", model });
  await call("start", { space, commandId: crypto.randomUUID(), text: "Zrób" });
  const { name: _, ...level } = chooseModel(choices, "complex");
  await call("start", { space, commandId: crypto.randomUUID(), text: "Zrób", model: level });
  // The family the person named is a fixed model. A level alone stays on Auto, which may change it at a usage limit.
  assert.deepEqual(created.map(input => input.modelSelection), [
    { instanceId: "local-codex", model: "astra-6.3", options: [{ id: "reasoningEffort", value: "high" }] }, undefined,
    { complexity: "complex", pin: { instanceId: "local-claude", model: "opus" } }]);

  assert.throws(() => chooseModel(choices, "complex", "google"), { status: 409, message: /No google model.*families: anthropic, openai/ });
  alternatives = [alternatives[0], row("openai", "local-codex", "astra-6.3", false)];
  const limited = await call("modelChoices", { space, complexity: "complex" });
  assert.throws(() => chooseModel(limited, "complex", "openai"), { status: 409 });
  await assert.rejects(call("modelChoices", { space, complexity: "huge" }), { status: 400 });
  assert.equal(created.length, 3);
});
