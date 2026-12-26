// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as contracts from "../build/seszat/node_modules/@seszat/contracts/dist/index.js";
import { SeszatHttpError } from "../build/seszat/node_modules/@seszat/sdk/dist/index.js";
import { Schema } from "../build/seszat/node_modules/effect/dist/index.js";
import { connections } from "../build/seszat/client/hosts.mjs";
import { savedCopies } from "../build/seszat/client/saved.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

const at = "2026-01-01T00:00:00.000Z", threadId = "thread";
const modelSelection = { instanceId: "codex", model: "astra" };
const common = { id: threadId, title: "Flight plan", createdBy: "user", creationSource: "web", projectId: null, workspaceRoot: "/work",
  providerInstanceId: "codex", modelSelection, runtimeMode: "full-access", interactionMode: "default", branch: null, worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }, forkedFrom: null, activeProviderThreadId: null,
  createdAt: at, updatedAt: at, archivedAt: null, deletedAt: null };
const shell = Schema.decodeUnknownSync(contracts.OrchestrationV2ShellSnapshotJson)({ schemaVersion: 1,
  snapshotSequence: 5, projects: [], archivedThreads: [], threads: [{ ...common, latestRunId: "run", activeRunId: null, status: "completed",
    latestVisibleMessage: null, latestUserMessageAt: at, hasActionableProposedPlan: false, itemCount: 2, visibleItemCount: 2, pendingRuntimeRequest: null, settledOverride: null, settledAt: null }] });
const run = { id: "run", threadId, ordinal: 1, providerInstanceId: "codex", modelSelection, providerThreadId: null, userMessageId: "ask", rootNodeId: null,
  activeAttemptId: null, status: "completed", requestedAt: at, startedAt: at, completedAt: at, checkpointId: null, contextHandoffId: null };
const message = (id, role, text) => ({ id, threadId, runId: "run", nodeId: null, role, text, attachments: [], streaming: false,
  createdBy: role === "user" ? "user" : "agent", creationSource: "web", createdAt: at, updatedAt: at });
const lists = Object.fromEntries(["attempts", "nodes", "subagents", "providerSessions", "providerThreads", "providerTurns", "runtimeRequests",
  "plans", "checkpointScopes", "checkpoints", "contextHandoffs", "contextTransfers"].map(key => [key, []]));
const item = (id, type, text) => ({ id: "item-" + id, type, threadId, messageId: id, runId: "run", nodeId: null, providerThreadId: null, providerTurnId: null,
  nativeItemRef: null, parentItemId: null, ordinal: 1, status: "completed", title: null, text, attachments: [], inputIntent: "turn_start",
  createdBy: "user", creationSource: "web", streaming: false, startedAt: at, completedAt: at, updatedAt: at });
const turnItems = [item("ask", "user_message", "Where to?"), item("answer", "assistant_message", "To Lisbon.")];
const projection = Schema.decodeUnknownSync(contracts.OrchestrationV2ThreadProjectionJson)({ ...lists, updatedAt: at,
  thread: { ...common, settledOverride: null, settledAt: null }, runs: [run], turnItems,
  messages: [message("ask", "user", "Where to?"), message("answer", "assistant", "To Lisbon.")],
  visibleTurnItems: turnItems.map((row, position) => ({ position, visibility: "local", sourceThreadId: threadId, sourceItemId: row.id, item: row })) });

// The remote computer. Like the engine, it accepts a command ID once and answers a repeat the same way.
function computer() {
  return { accepted: new Map(), inputs: [], lost: 0, unread: 0, refuse: undefined, rows: shell, projection,
    client() {
      const forever = signal => new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", resolve));
      const remote = this;
      return {
        getConfig: async () => remote.config, getSessionState: async () => null, async *subscribeConfig() {}, rpc: async () => ({}),
        async *subscribe(tag, input, { signal }) {
          remote.inputs.push(input);
          if (tag === contracts.ORCHESTRATION_V2_WS_METHODS.subscribeShell) {
            if (!input.afterSequence || remote.rows !== shell) yield { kind: "snapshot", snapshot: remote.rows };
          } else if (!input.afterSequence || remote.projection !== projection) yield { kind: "snapshot", snapshotSequence: 7, projection: remote.projection };
          yield { kind: "synchronized" };
          await forever(signal);
        },
        threads: {
          listArchived: async () => ({ threads: [] }),
          async getSnapshot() {
            if (remote.unread-- > 0) throw new SeszatHttpError({ requestUrl: "https://laptop.invalid", reason: "fetch", detail: "Failed" });
            return { projection: remote.projection };
          },
          get: async () => remote.projection,
          async send(_, sent) {
            if (remote.refuse) throw Object.assign(new Error(remote.refuse), { status: 409 });
            if (!remote.accepted.has(sent.commandId)) remote.accepted.set(sent.commandId, sent);
            if (remote.lost-- > 0) throw new Error("All fibers interrupted without error");
          },
        },
      };
    },
    config: { environment: { capabilities: {} },
      settings: { defaultRuntimeMode: "full-access", providerInstances: { codex: { driver: "codex", enabled: true } }, projectSettingsOverrides: {} },
      providers: [{ instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready", auth: { status: "authenticated" },
        models: [{ slug: "astra", name: "Astra" }] }] } };
}

const spec = { browserOperator: "operator", environmentId: "laptop", name: "Laptop", url: "https://laptop.invalid", auth: { type: "bearer", token: "t" }, routeId: "route",
  person: { subject: "me", expiresAt: "2999-01-01T00:00:00.000Z" } };

// One run of the browser. Starting another over the same disk is a restart.
async function browser(t, disk, remote, unlocked = true) {
  const events = [], views = new Map(), acks = [];
  let link;
  async function native(action, params) {
    if (action === "ack") acks.push(params);
    if (action !== "saved") return true;
    const { folder, name, value } = params;
    if (!folder) return [...new Set([...disk.keys()].map(key => key.split("/")[0]))].map(folder =>
      ({ folder, names: [...disk.keys()].filter(key => key.startsWith(folder + "/")).map(key => key.split("/")[1]) }));
    if (value === undefined) return disk.get(folder + "/" + name) ?? null;
    if (value === null) for (const key of [...disk.keys()]) { if (key === folder + "/" + name || (!name && key.startsWith(folder + "/"))) disk.delete(key); }
    else disk.set(folder + "/" + name, value);
  }
  function emit(type, data) {
    events.push({ type, ...data });
    if (type === "view") views.set(data.id, data.update.state ?? data.update.type);
  }
  const saved = savedCopies(native);
  const pool = connections({ native, emit, saved, changed: (...args) => app.changed(...args),
    openHost(spec, change) {
      const host = { ...spec, client: remote.client(), ready: false, denied: false, generation: null, environmentOwnerSubject: "me", close() {} };
      link = { host, change };
      return host;
    } });
  const app = workspace({ hosts: pool.hosts, native, emit, saved });
  t.after(() => { app.dispose(); for (const id of [...pool.hosts.keys()]) pool.hosts.get(id).controller?.abort(); });
  const { computers, home, outbox } = await saved.restore(unlocked);
  app.restoreMessages(outbox);
  for (const row of computers) pool.restore(row);
  if (home) app.restoreHome(home);
  return { app, pool, events, views, acks,
    connect(as = spec) {
      if (!link || as !== spec || pool.hosts.get("laptop") !== link.host) pool.register({ ...as, interrupted: () => !!remote.interrupted });
      Object.assign(link.host, { ready: true, generation: (link.host.generation ?? 0) + 1, config: remote.config });
      link.change(link.host);
    },
    disconnect(denied = false) {
      Object.assign(link.host, { ready: false, denied, config: null });
      link.change(link.host);
    } };
}
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail("Timed out waiting for " + check);
}
const texts = state => state?.messages?.map(row => row.text);
const open = { environmentId: "laptop", threadId };

// A disk that already holds the thread, as after an ordinary day online.
async function used(t, remote = computer()) {
  const disk = new Map(), first = await browser(t, disk, remote);
  first.connect();
  await until(() => first.events.some(e => e.type === "snapshot"));
  // The browser warms a thread up before its page loads.
  first.app.warm(open);
  await delay(50);
  await first.app.open({ id: "view", ...open });
  first.app.update({ id: "view" });
  await until(() => first.views.get("view")?.messages.length === 2);
  first.disconnect();
  await until(() => disk.size === 2);
  return { disk, remote, first };
}

test("a restart without a network shows the saved list and thread, and the thread resumes from its sequence", { timeout: 8000 }, async t => {
  const { disk, remote } = await used(t);
  const next = await browser(t, disk, remote);
  const saved = next.events.find(e => e.type === "saved");
  assert.deepEqual(saved.threads.map(row => row.title), ["Flight plan"]);
  await next.app.open({ id: "view", ...open });
  await until(() => next.views.get("view")?.messages.length === 2);
  const state = next.views.get("view");
  assert.deepEqual(texts(state), ["Where to?", "To Lisbon."]);
  assert.deepEqual([state.offline, state.canWait, state.loading], [true, true, false]);

  remote.inputs.length = 0;
  next.connect();
  await until(() => next.views.get("view")?.offline === false && !next.views.get("view").reconnecting);
  assert.deepEqual(texts(next.views.get("view")), ["Where to?", "To Lisbon."]);
  assert.deepEqual(remote.inputs.map(input => input.afterSequence), [5, 7]);
});

test("lost access removes everything saved from that computer", { timeout: 8000 }, async t => {
  const other = { side: "device", service: "tet", host: "operator" };
  for (const end of [run => { run.connect(); run.disconnect(true); },
    run => { run.app.forgetMessages("laptop"); run.pool.detach("laptop"); },
    run => { run.app.endAccess([other]); run.pool.forgetRestored(new Set()); },
    run => run.connect({ ...spec, person: { ...spec.person, subject: "someone" } })]) {
    const { disk, remote } = await used(t);
    const next = await browser(t, disk, remote);
    await next.app.open({ id: "view", ...open });
    await until(() => next.views.get("view")?.messages.length === 2);
    await next.app.call("view", "send", { text: "Never mind" });
    end(next);
    await until(() => ![...disk.keys()].some(key => key.startsWith("outbox/") || key.includes("/thread-")));
    assert.equal(next.views.get("view"), "clear");
    assert.equal(remote.accepted.size, 0);
  }
  // Locking Fleet, or a day without word from the computer, hides it at the next start.
  const { disk } = await used(t);
  assert.equal((await savedCopies(async (_, { folder, name }) => folder ? disk.get(folder + "/" + name) :
    [{ folder: [...disk.keys()][0].split("/")[0], names: [...disk.keys()].map(key => key.split("/")[1]) }]).restore(false)).computers.length, 0);
  for (const [key, text] of disk) disk.set(key, JSON.stringify({ ...JSON.parse(text), at: Date.now() - 25 * 3600_000 }));
  assert.equal((await browser(t, disk, computer())).events.length, 0);
  // The computer's word covers its threads too, however long ago they were last open.
  const { disk: idle, remote } = await used(t);
  for (const [key, text] of idle) if (key.includes("/thread-")) idle.set(key, JSON.stringify({ ...JSON.parse(text), at: Date.now() - 72 * 3600_000 }));
  const next = await browser(t, idle, remote);
  await next.app.open({ id: "view", ...open });
  await until(() => next.views.get("view")?.messages.length === 2);
});

test("a message written offline leaves once, without its tab, across a restart and a lost reply", { timeout: 8000 }, async t => {
  const { disk, remote, first } = await used(t);
  await first.app.call("view", "send", { text: "Pack a coat" });
  assert.deepEqual(first.acks.at(-1), { id: "view", clearDraft: true });
  assert.deepEqual(first.views.get("view").waiting.map(row => row.text), ["Pack a coat"]);
  assert.equal(remote.accepted.size, 0);

  // First the thread can't be read, then the reply is lost with the connection.
  Object.assign(remote, { unread: 1, lost: 1 });
  const second = await browser(t, disk, remote);
  second.connect();
  await until(() => remote.unread === 0);
  second.disconnect();
  second.connect();
  await until(() => remote.accepted.size === 1);
  second.disconnect();
  assert.ok(!second.events.some(e => e.type === "view"));
  const [sent] = remote.accepted.values();
  assert.equal(sent.text, "Pack a coat");
  await until(() => JSON.parse([...disk].find(([key]) => key.startsWith("outbox/"))[1]).tried);

  const third = await browser(t, disk, remote);
  third.connect();
  await until(() => ![...disk.keys()].some(key => key.startsWith("outbox/")));
  assert.deepEqual([...remote.accepted.values()], [sent]);
});

test("a message waits out a locked Fleet, also across a restart, and leaves once after the unlock", { timeout: 8000 }, async t => {
  const waits = disk => [...disk.keys()].filter(key => key.startsWith("outbox/")).length;
  const { disk, remote, first } = await used(t);
  await first.app.call("view", "send", { text: "Pack a coat" });
  // Locking empties the list of computers, as a sign-out does, but brings no directory.
  first.pool.detach("laptop");
  assert.equal(first.views.get("view"), "clear");
  await until(() => disk.size === 1);
  assert.equal(waits(disk), 1);

  const locked = await browser(t, disk, remote, false);
  assert.deepEqual([locked.events.length, waits(disk), remote.accepted.size], [0, 1, 0]);
  // The browser left this computer's Connect server and can return to it.
  locked.app.endAccess([], ["operator"]);
  locked.app.endAccess([{ side: "device", service: "host", host: "operator" }]);
  locked.connect();
  await until(() => !waits(disk));
  assert.deepEqual([...remote.accepted.values()].map(row => row.text), ["Pack a coat"]);
});

test("a message waits while its channel does, and the same one sent twice arrives once", { timeout: 8000 }, async t => {
  const remote = computer(), run = await browser(t, new Map(), remote);
  run.connect();
  await until(() => run.events.some(e => e.type === "snapshot"));
  await run.app.open({ id: "view", ...open });
  await until(() => run.views.get("view")?.messages.length === 2);
  const host = run.pool.hosts.get("laptop"), { threads } = host.client, { send } = threads;
  // Nothing has noticed the lost connection when the message leaves. It waits in the channel.
  const resumed = Promise.withResolvers(), left = Promise.withResolvers(), sent = [];
  threads.send = async (id, message) => { sent.push(message.commandId); left.resolve(); await resumed.promise; return send(id, message); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = run.app.call("view", "send", { text: "Still there?" });
  await left.promise;
  remote.interrupted = true;
  run.app.changed(host, []);
  t.mock.timers.tick(5000);
  t.mock.timers.reset();
  await first;
  const waiting = () => run.views.get("view").waiting?.map(row => row.text);
  assert.deepEqual([waiting(), run.views.get("view").offline, run.views.get("view").reconnecting], [["Still there?"], false, true]);
  await run.app.call("view", "send", { text: "Second" });
  assert.deepEqual([waiting(), sent.length], [["Still there?", "Second"], 1]);

  remote.interrupted = false;
  run.app.changed(host, []);
  await until(() => sent.length === 2);
  resumed.resolve();
  await until(() => !waiting());
  assert.equal(sent[0], sent[1]);
  assert.deepEqual([...remote.accepted.values()].map(row => row.text), ["Still there?", "Second"]);
});

test("a locked profile keeps a waiting message", async () => {
  const removed = [];
  const { outbox } = await savedCopies(async (_, { folder, name, value }) => {
    if (!folder) return [{ folder: "outbox", names: ["message"] }];
    if (value === null) removed.push(name);
    else throw new Error("Locked");
  }).restore(true);
  assert.deepEqual([outbox, removed], [[], []]);
});

test("a connection lost while sending keeps the message instead of an error", { timeout: 8000 }, async t => {
  const remote = computer(), run = await browser(t, new Map(), remote);
  run.connect();
  await until(() => run.events.some(e => e.type === "snapshot"));
  await run.app.open({ id: "view", ...open });
  await until(() => run.views.get("view")?.messages.length === 2);
  remote.lost = 1;
  run.pool.hosts.get("laptop").client.threads.readMessageContext = async () => { throw new Error("Socket closed"); };
  await run.app.call("view", "send", { text: "Boarding now" });
  assert.equal(run.views.get("view").unconfirmed, undefined);
  run.disconnect();
  run.connect();
  await until(() => !run.views.get("view").waiting);
  assert.deepEqual([...remote.accepted.values()].map(row => row.text), ["Boarding now"]);
});

test("a connection that stops answering frees the message box, and the late first attempt adds nothing", { timeout: 8000 }, async t => {
  const remote = computer(), run = await browser(t, new Map(), remote);
  run.connect();
  await until(() => run.events.some(e => e.type === "snapshot"));
  await run.app.open({ id: "view", ...open });
  await until(() => run.views.get("view")?.messages.length === 2);
  const { threads } = run.pool.hosts.get("laptop").client, { get } = threads, hang = Promise.withResolvers();
  threads.get = () => hang.promise;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = run.app.call("view", "send", { text: "Still there?" });
  await new Promise(setImmediate);
  threads.get = get;
  t.mock.timers.tick(5000);
  t.mock.timers.reset();
  await sent;
  hang.resolve(projection);
  await until(() => !run.views.get("view").waiting);
  await delay(20);
  assert.deepEqual([...remote.accepted.values()].map(row => row.text), ["Still there?"]);
});

test("a refused message and a rewound conversation hand the message back with its reason", { timeout: 8000 }, async t => {
  for (const [change, reason] of [
    [remote => { remote.refuse = "This model has reached its limit."; }, "This model has reached its limit."],
    [remote => { remote.projection = { ...projection, runs: projection.runs.map(run => ({ ...run, status: "rolled_back" })) }; }, "This conversation changed."],
  ]) {
    const { remote, first, disk } = await used(t);
    const files = change.toString().includes("rolled_back") ? [{ name: "seat.txt", mime: "text/plain", base64: "MTJB" }] : [];
    await first.app.call("view", "send", { text: "First", quote: "Lisbon", files });
    await first.app.call("view", "send", { text: "Second" });
    change(remote);
    first.connect();
    await until(() => first.views.get("view").waiting?.[0].stopped);
    const [stopped, held] = first.views.get("view").waiting;
    assert.deepEqual([stopped.error, held.text, held.stopped], [reason, "Second", undefined]);
    assert.equal(remote.accepted.size, 0);

    const unsent = run => run.events.filter(e => e.type === "unsent" && e.threadId === threadId).length;
    first.disconnect();
    first.connect();
    await until(() => first.views.get("view").offline === false);
    assert.equal(unsent(first), 1);
    const restarted = await browser(t, new Map(disk), remote);
    restarted.connect();
    await until(() => unsent(restarted) === 1);
    assert.equal(remote.accepted.size, 0);
    const back = await first.app.call("view", "takeWaiting", { id: stopped.id });
    assert.deepEqual([back.text, back.quote, back.files], ["First", "Lisbon", files]);
    Object.assign(remote, { refuse: undefined, projection: { ...projection } });
    first.disconnect();
    first.connect();
    await until(() => first.views.get("view").latestRun?.id === "run" && !first.views.get("view").reconnecting);
    await first.app.call("view", "dropWaiting", { id: stopped.id });
    await until(() => !first.views.get("view").waiting);
    assert.deepEqual([...remote.accepted.values()].map(row => row.text), ["Second"]);
    assert.ok(![...disk.keys()].some(key => key.startsWith("outbox/")));
  }
});

test("Tet's conversation opens from its copy and sends a waiting message once", { timeout: 8000 }, async t => {
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const accepted = new Map(), disk = new Map();
  let online = true, lost = 0;
  const reply = value => ({ status: 200, data: { value } });
  const home = () => ({ owner: "me", homeEnvironmentId: "home", remote: true, routeId: "tet-route", operator: "tet-operator", async request({ method, params }, signal) {
    if (!online) throw new Error("fetch failed");
    if (method === "changes" || params.after) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    if (method === "catalog") return reply({ owner: "me", homeEnvironmentId: "home", available: true, tetOnly: true, assignments: [], contact: ref,
      spaces: [{ id: "personal" }] });
    if (method === "contact") return reply({ ref, version: "1", messages: [{ id: "hi", ref, role: "assistant", text: "Good morning" }], requests: [], workLog: [] });
    if (method === "history") return reply({ messages: [], live: ref });
    if (method === "sendTet") {
      accepted.set(params.commandId, params.text);
      if (lost-- > 0) throw new Error("fetch failed");
      return reply({ ref });
    }
    return reply({ matters: [], files: [] });
  } });
  const first = await browser(t, disk, computer());
  first.app.setHome(home());
  await first.app.refresh();
  await first.app.open({ id: "tet", mode: "tet", environmentId: "home" });
  await until(() => first.views.get("tet")?.messages.length);
  first.app.suspendHome();
  await until(() => disk.size === 2);
  first.app.dispose();

  online = false;
  const next = await browser(t, disk, computer());
  const state = await next.app.open({ id: "tet", mode: "tet", environmentId: "home" });
  assert.deepEqual([texts(state), state.offline, state.canWait, state.loading], [["Good morning"], true, true, false]);
  await next.app.call("tet", "send", { text: "Landed" });
  next.app.close("tet");

  online = true;
  lost = 1;
  next.app.setHome(home());
  await next.app.refresh();
  await until(() => accepted.size === 1);
  assert.ok(!next.events.some(e => e.type === "catalogPending"));
  await next.app.refresh();
  next.app.suspendHome();
  next.app.setHome(home());
  await next.app.refresh();
  await until(() => ![...disk.keys()].some(key => key.startsWith("outbox/")));
  assert.deepEqual([...accepted.values()], ["Landed"]);

  // Fleet is locked, and then the grant is withdrawn.
  next.app.suspendHome();
  await next.app.open({ id: "tet", mode: "tet", environmentId: "home" });
  await next.app.call("tet", "send", { text: "Later" });
  next.app.setHome(null);
  await until(() => disk.size === 1);
  assert.match([...disk.keys()][0], /^outbox\//);
  next.app.endAccess([{ side: "device", service: "tet", host: "tet-operator" }]);
  assert.equal(disk.size, 1);
  next.app.endAccess([{ side: "device", service: "host", host: "tet-operator" }]);
  await until(() => !disk.size);
});

test("rewindMessage sends expectedLatestRunId and reports changed when the server rejects a stale run", { timeout: 8000 }, async t => {
  const scopeId = "scope", checkpointId = "cp-0", providerThreadId = "pt", providerSessionId = "ps";
  const capabilities = {
    threads: { canRollbackThread: true },
    checkpointing: { providerRollbackReturnsSnapshot: true, providerCanRollbackConversation: true },
    context: { canConsumeHandoffSummaries: false },
  };
  const rewindable = {
    ...projection,
    thread: { ...projection.thread, activeProviderThreadId: providerThreadId },
    runs: [{ ...run, providerThreadId }],
    providerThreads: [{ id: providerThreadId, threadId, providerSessionId }],
    providerSessions: [{ id: providerSessionId, capabilities }],
    checkpointScopes: [{ id: scopeId, threadId, kind: "root_run" }],
    checkpoints: [{ id: checkpointId, scopeId, threadId, ordinalWithinScope: 0, appRunOrdinal: null, status: "ready", conversationOnly: false }],
  };
  const dispatched = [];
  const remote = computer();
  remote.projection = rewindable;
  const baseClient = remote.client.bind(remote);
  remote.client = () => {
    const client = baseClient();
    client.threads.dispatch = async command => {
      dispatched.push(command);
      throw new Error("The thread received another run before rollback.");
    };
    return client;
  };
  const app = await browser(t, new Map(), remote);
  app.connect();
  await until(() => app.events.some(e => e.type === "snapshot"));
  await app.app.open({ id: "view", ...open });
  await until(() => app.views.get("view")?.latestRun?.id === "run");
  const result = await app.app.call("view", "rewindMessage", {
    messageId: "ask", runId: "run", latestRunId: "run", checkpointId, restoreFiles: false,
  });
  assert.deepEqual(result, { changed: true });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, "checkpoint.rollback");
  assert.equal(dispatched[0].expectedLatestRunId, "run");
});
