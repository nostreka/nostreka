// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import * as contracts from "../build/seszat/node_modules/@seszat/contracts/dist/index.js";
import { Schema } from "../build/seszat/node_modules/effect/dist/index.js";
import { connections } from "../build/seszat/client/hosts.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { threadNavigation } from "../build/seszat/web/host.mjs";

const at = "2026-01-01T00:00:00.000Z";
const modelSelection = { instanceId: "codex", model: "astra" };
const parentId = "parent-thread";
const idleChildId = "idle-subagent";
const liveChildId = "live-subagent";

function threadShell(id, overrides = {}) {
  return {
    id,
    title: id,
    createdBy: "user",
    creationSource: "web",
    projectId: null,
    workspaceRoot: "/work",
    providerInstanceId: "codex",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    deletedAt: null,
    latestRunId: "run",
    activeRunId: null,
    status: "completed",
    latestVisibleMessage: null,
    latestUserMessageAt: at,
    hasActionableProposedPlan: false,
    itemCount: 2,
    visibleItemCount: 2,
    pendingRuntimeRequest: null,
    settledOverride: null,
    settledAt: null,
    ...overrides,
  };
}

function makeProjection(id, lineage) {
  const lists = Object.fromEntries([
    "attempts", "nodes", "subagents", "providerSessions", "providerThreads", "providerTurns",
    "runtimeRequests", "plans", "checkpointScopes", "checkpoints", "contextHandoffs", "contextTransfers",
  ].map(key => [key, []]));
  return Schema.decodeUnknownSync(contracts.OrchestrationV2ThreadProjectionJson)({
    ...lists,
    updatedAt: at,
    thread: {
      id, title: id, createdBy: "user", creationSource: "web", projectId: null, workspaceRoot: "/work",
      providerInstanceId: "codex", modelSelection, runtimeMode: "full-access", interactionMode: "default",
      branch: null, worktreePath: null, lineage, forkedFrom: null, activeProviderThreadId: null,
      createdAt: at, updatedAt: at, archivedAt: null, deletedAt: null, settledOverride: null, settledAt: null,
    },
    runs: [],
    turnItems: [],
    messages: [],
    visibleTurnItems: [],
  });
}

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail("Timed out waiting for condition");
}

test("hosts subscribe with omitIdleSubagents when shellThreadFamilies is advertised and still open idle subagents", async t => {
  const parentShell = threadShell(parentId, { title: "Main task" });
  const idleChildShell = threadShell(idleChildId, {
    title: "Idle helper",
    lineage: { parentThreadId: parentId, relationshipToParent: "subagent", rootThreadId: parentId },
  });
  const liveChildShell = threadShell(liveChildId, {
    title: "Running helper",
    activeRunId: "run-live",
    status: "running",
    lineage: { parentThreadId: parentId, relationshipToParent: "subagent", rootThreadId: parentId },
  });

  const trimmedSnapshot = Schema.decodeUnknownSync(contracts.OrchestrationV2ShellSnapshotJson)({
    schemaVersion: 1,
    snapshotSequence: 10,
    projects: [],
    archivedThreads: [],
    threads: [parentShell, liveChildShell],
  });
  const familyResult = Schema.decodeUnknownSync(contracts.OrchestrationV2ShellSnapshotJson)({
    schemaVersion: 1,
    snapshotSequence: 10,
    projects: [],
    archivedThreads: [],
    threads: [parentShell, idleChildShell, liveChildShell],
  });

  const subscribeInputs = [];
  const familyCalls = [];
  const config = {
    environment: { capabilities: { shellThreadFamilies: true } },
    settings: {
      defaultRuntimeMode: "full-access",
      providerInstances: { codex: { driver: "codex", enabled: true } },
      projectSettingsOverrides: {},
    },
    providers: [{
      instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready",
      auth: { status: "authenticated" }, models: [{ slug: "astra", name: "Astra" }],
    }],
  };

  const client = {
    getConfig: async () => config,
    getSessionState: async () => null,
    async *subscribeConfig() {},
    rpc: async () => ({}),
    async *subscribe(tag, input, { signal }) {
      if (tag === contracts.ORCHESTRATION_V2_WS_METHODS.subscribeShell) {
        subscribeInputs.push(input);
        yield { kind: "snapshot", snapshot: trimmedSnapshot };
        yield { kind: "synchronized" };
      } else if (tag === contracts.ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
        const lineage = input.threadId === idleChildId
          ? { parentThreadId: parentId, relationshipToParent: "subagent", rootThreadId: parentId }
          : { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId };
        yield { kind: "snapshot", snapshotSequence: 10, projection: makeProjection(input.threadId, lineage) };
        yield { kind: "synchronized" };
      }
      await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", resolve));
    },
    threads: {
      listArchived: async () => ({ threads: [] }),
      async getFamily(id) {
        familyCalls.push(id);
        return { snapshotSequence: 10, threads: familyResult.threads };
      },
      getSnapshot: async id => ({
        projection: makeProjection(id, { parentThreadId: parentId, relationshipToParent: "subagent", rootThreadId: parentId }),
      }),
    },
  };

  const events = [];
  let link;
  const pool = connections({
    emit: (type, data) => events.push({ type, ...data }),
    changed: (...args) => app.changed(...args),
    openHost(spec, change) {
      const host = { ...spec, client, ready: false, denied: false, generation: null, environmentOwnerSubject: "me", close() {} };
      link = { host, change };
      return host;
    },
  });
  const app = workspace({ hosts: pool.hosts, emit: (type, data) => events.push({ type, ...data }) });
  t.after(() => {
    app.dispose();
    for (const host of pool.hosts.values()) host.controller?.abort();
  });

  pool.register({
    environmentId: "hephaistos", name: "Hephaistos", url: "https://hephaistos.invalid",
    auth: { type: "bearer", token: "t" }, person: { subject: "me", expiresAt: "2999-01-01T00:00:00.000Z" },
  });
  Object.assign(link.host, { ready: true, generation: 1, config });
  link.change(link.host);

  await until(() => events.some(e => e.type === "snapshot"));
  assert.equal(subscribeInputs.length, 1);
  assert.equal(subscribeInputs[0].omitIdleSubagents, true);
  assert.equal(link.host.threads.has(parentId), true);
  assert.equal(link.host.threads.has(liveChildId), true);
  assert.equal(link.host.threads.has(idleChildId), false);

  // Opening an idle subagent from its parent thread resolves it via getFamily.
  const opened = await app.open({
    id: "subagent-view", environmentId: "hephaistos", threadId: idleChildId, parentThreadId: parentId, spaceId: "personal",
  });
  assert.equal(opened.parentThreadId, parentId);
  assert.deepEqual(familyCalls, [idleChildId]);

  // Navigation includes resolved idle subagents under their parent's agents list (for task links).
  const nav = threadNavigation(pool.hosts, "hephaistos", null, false);
  const parentRow = nav.threads.find(row => row.threadId === parentId);
  assert.ok(parentRow);
  assert.deepEqual(
    parentRow.agents.map(a => a.threadId).sort(),
    [idleChildId, liveChildId].sort(),
  );

  // Resolving a saved reference to an idle subagent returns its parentThreadId.
  const resolved = await app.resolve({ source: "seszat", environmentId: "hephaistos", threadId: idleChildId });
  assert.equal(resolved.parentThreadId, parentId);
});

// A computer with one current thread, one archived and one closed long ago. The whole list waits for the gate.
function olderHost(t, { gate, first } = {}) {
  const shell = (threads, more) => Schema.decodeUnknownSync(contracts.OrchestrationV2ShellSnapshotJson)({
    schemaVersion: 1, snapshotSequence: 10, projects: [], archivedThreads: [], threads, ...more });
  const current = threadShell("current");
  const older = threadShell("older", { settledOverride: "settled", settledAt: at });
  const child = threadShell("older-child", { lineage: { parentThreadId: "older", relationshipToParent: "subagent", rootThreadId: "older" } });
  const inputs = [], events = [];
  const client = {
    getSessionState: async () => null,
    async *subscribeConfig() {},
    rpc: async () => ({}),
    async *subscribe(tag, input, { signal }) {
      if (tag !== contracts.ORCHESTRATION_V2_WS_METHODS.subscribeShell) return;
      inputs.push(input);
      if (input.omitOlderSettled) {
        await first?.();
        yield { kind: "snapshot", snapshot: shell([current], { olderSettled: { before: at, asOfSequence: 10, counts: [] } }) };
      } else {
        await gate?.promise;
        yield { kind: "snapshot", snapshot: shell([current, older]) };
        yield { kind: "synchronized" };
      }
      await new Promise(resolve => signal.addEventListener("abort", resolve));
    },
    threads: {
      listArchived: async () => ({ threads: shell([threadShell("archived", { archivedAt: at })]).threads }),
      getFamily: async () => ({ threads: shell([older, child]).threads }),
    },
  };
  let link;
  const pool = connections({ emit: (type, data) => events.push({ type, ...data }), changed() {},
    openHost(spec, change) {
      const host = { ...spec, client, ready: false, denied: false, generation: null, environmentOwnerSubject: "me", close() {} };
      link = { host, change };
      return host;
    } });
  t.after(() => link.host.controller?.abort());
  pool.register({ environmentId: t.name, name: "Older", url: "https://older.invalid",
    auth: { type: "bearer", token: "t" }, person: { subject: "me", expiresAt: "2999-01-01T00:00:00.000Z" } });
  const config = { environment: { capabilities: { shellThreadFamilies: true, shellOlderSettled: true } }, settings: {}, providers: [] };
  Object.assign(link.host, { ready: true, generation: 1, config });
  link.change(link.host);
  return { host: link.host, inputs, events };
}

test("the first list does not wait for threads closed long ago, and they follow", async t => {
  const gate = Promise.withResolvers();
  const { host, inputs, events } = olderHost(t, { gate });
  await until(() => inputs.length === 2);
  assert.deepEqual(inputs.map(input => input.omitOlderSettled), [true, undefined]);
  assert.deepEqual(events.find(e => e.type === "snapshot").threads.map(row => row.id).sort(), ["archived", "current"]);
  assert.ok(!host.shellCurrent);

  // Saved addresses of an older thread and its subagent open once the thread arrives.
  const opening = Promise.all([host.loadThread("older"), host.loadThread("older-child")]);
  await delay(10);
  gate.resolve();
  assert.deepEqual((await opening).map(row => row?.id), ["older", "older-child"]);
  assert.equal(host.shellCurrent, true);
  assert.deepEqual([...host.threads.keys()].sort(), ["archived", "current", "older"]);
  assert.ok(!events.some(e => e.removed?.length));
});

test("the whole list still loads when the first one fails", async t => {
  const { host } = olderHost(t, { first: () => Promise.reject(new Error("offline")) });
  await until(() => host.shellCurrent);
  assert.deepEqual([...host.threads.keys()].sort(), ["archived", "current", "older"]);
});

test("panel roster includes idle subagents with childId from inspectThread", () => {
  const source = readFileSync(new URL("../client/view/panel.jsx", import.meta.url), "utf8");
  const fn = source.match(/^function roster\([\s\S]*?^}/m)[0];
  const roster = runInNewContext("(" + fn + ")", {
    name: a => a.title,
    finished: a => a.status === "completed",
    isChange: () => false,
    totals: () => ({}),
    changes: "Changes",
  });
  const tabs = roster(
    { threadTabs: [{ kind: "agent", childId: "live-1", title: "Live", live: true }] },
    { agents: [
      { id: "live-1", childId: "live-1", title: "Live", status: "running" },
      { id: "idle-1", childId: "idle-1", title: "Idle helper", status: "completed" },
    ] },
    [],
  );
  assert.deepEqual(tabs.map(t => t.childId), ["live-1", "idle-1"]);
});
