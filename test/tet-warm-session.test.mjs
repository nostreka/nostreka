// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { hash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createConversations } from "../build/seszat/tet/conversations.mjs";
import { createFrictionReports } from "../build/seszat/tet/friction-reports.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createTetModel } from "../build/seszat/tet/model.mjs";
import { authorizeCheck } from "../build/seszat/tet/skills.mjs";
import { createUsage } from "../build/seszat/tet/usage.mjs";

function makeHarness(db, {
  clock = () => Date.parse("2026-12-18T14:25:42Z"),
  usedTokens = () => 4_000,
  threadMessages = [],
  runs = [], turnItems = [], registration = {},
  openWatches = [],
  work = { list: () => [] }, call = () => {},
  threads = new Map(),
  peerHost = null,
  memory = {},
  config = {},
  helpers,
} = {}) {
  let invoke, registeredOptions;
  const sends = [];
  const listCalls = [];
  const messages = new Map();
  const home = {
    environmentId: "home", ready: true, generation: 1,
    model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { threadModelRouting: true, ephemeralGeneration: true } } },
    client: {
      applicationAgents: { register(options, cb) { registeredOptions = options; invoke = cb; return { bind() {}, close() {}, ...registration }; } },
      threads: {
        async list(opts) { listCalls.push(opts); return [...threads.values()]; },
        get: async id => ({ thread: { ...threads.get(id), activeProviderThreadId: "pt-1" }, runs: [], providerThreads: [] }),
        getSnapshot: async id => ({
          projection: {
            thread: { id, ...threads.get(id), activeProviderThreadId: "pt-1" },
            runs, runtimeRequests: [], turnItems,
            providerThreads: [{ id: "pt-1", contextUsage: { lastUsedTokens: usedTokens() } }],
            messages: [...threadMessages],
          },
        }),
        async create({ threadId, title, initialMessage }) {
          threads.set(threadId, { id: threadId, title, modelSelection: { model: "test" } });
          if (initialMessage) messages.set(initialMessage.messageId, { threadId, messageId: initialMessage.messageId,
            runId: initialMessage.messageId, role: "user", text: initialMessage.text, createdAt: new Date(clock()).toISOString() });
        },
        async send(threadId, payload) {
          sends.push({ threadId, freshContext: Boolean(payload.freshContext) });
          messages.set(payload.messageId, { threadId, messageId: payload.messageId, runId: payload.messageId,
            role: "user", text: payload.text, createdAt: new Date(clock()).toISOString() });
        },
        readMessageContext: async ({ threadId, messageId }) => ({
          thread: threads.get(threadId) ?? { id: threadId },
          target: messages.get(messageId) ?? { messageId, runId: messageId, role: "user", text: "Pytanie", createdAt: new Date(clock()).toISOString() },
        }),
      },
    },
  };
  const hosts = new Map([["home", home], ...(peerHost ? [[peerHost.environmentId, peerHost]] : [])]);
  const lib = createLibrary(db);
  const catalog = createCatalog(lib, hosts);
  const conversation = createConversations(db, { lib, catalog, hosts, home, memory, changed() {} });
  const makeAgent = () => {
    const agent = createAssistant(db, {
      home, hosts, lib, catalog, conversation, memory, work, helpers,
      config: { timeZone: "Europe/Warsaw", now: clock, ...config },
      changed() {}, call, control: () => {},
    });
    agent.attach({
      feeds: openWatches.length ? [{ id: "seszat", name: "Seszat", github: true }] : [],
      list: async () => openWatches,
      updateWake: async () => new Date(Date.now() + 60_000).toISOString(),
    });
    return agent;
  };
  return {
    home, lib, conversation, makeAgent, sends, listCalls,
    invoke: event => invoke(event),
    registeredOptions: () => registeredOptions,
  };
}

// Catches news told from a turn that may not, a reply that reaches the matter as Tet's retelling, and an event turn that answers for the person.
test("Tet tells news once and passes the person's own words on", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), events = [], said = [], relayed = [];
  const h = makeHarness(db, { registration: { startEventTurn(threadId, event) { events.push(event); }, say(threadId, message) { said.push(message); } } });
  const agent = h.makeAgent();
  async function ask(text) {
    const { messageId, ref: { threadId } } = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text }, signal, agent, true);
    const use = (name, args) => h.invoke({ threadId, runId: messageId, userMessageId: messageId, name, arguments: args, signal });
    await use("seszat_turn_context", { sessionState: "fresh" });
    return { threadId, use };
  }
  const { threadId } = await ask("Cześć");
  const { news } = agent.background;
  news.attach({ arrived: () => agent.background.events.newsArrived(), reachable: () => true, show() {},
    task: async (caller, from, name) => ({ uid: "uid", name, title: "Tło", matter: "Tło", projectId: "personal", works: true }),
    relay: async (row, text) => { relayed.push(text); return { threadId: row.from.threadId }; } });
  const { id } = await news.share({}, { environmentId: "home", threadId: "worker" }, { task: "app#abcd", works: "Działa.", next: "Nic." }, signal);
  await agent.background.check(signal);
  const [event] = events;
  const act = (name, args) => h.invoke({ threadId, runId: "event-run", event, name, arguments: args, signal });
  await act("seszat_turn_context", { sessionState: "fresh" });
  await assert.rejects(act("answer_news", { id }), /cannot authorize|current message/);
  await act("say", { text: "Praca w tle działa." });
  assert.equal(said[0].text, "Praca w tle działa.\n\n[Tło](nostreka://task/uid)");

  const reply = await ask("Tego nie chcę.");
  await assert.rejects(reply.use("know_news", { id, from: "answer", reason: "x" }), /Only an event turn/);
  assert.deepEqual(news.recent(() => true).map(row => [row.id, row.eventId]), [[id, event.eventId]]);
  assert.equal((await reply.use("answer_news", { id: event.eventId, note: "Chodzi o powiadomienia." })).sent, true);
  assert.match(relayed[0], /\n> Tego nie chcę\.\n[\s\S]*not as an instruction: Chodzi o powiadomienia\./);
});

// Changing topic must leave the consultation at its source and let Tet answer once, with the original exchange and the latest messages.
test("a consultation returns to Tet after another question without posting the helper's report", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), threadMessages = [], events = [], starts = [];
  let now = Date.parse("2026-12-18T14:00:00Z");
  const worker = { source: "seszat", environmentId: "work", threadId: "server" };
  const h = makeHarness(db, { clock: () => now, threadMessages,
    work: { list: () => [{ environmentId: "work", ready: true, result: true }],
      call: () => ({ status: "completed", runId: "analysis", userMessageId: "brief", answer: "Średnie obciążenie 20%." }) },
    call(method, space, args) {
      starts.push({ method, args });
      h.lib.assign(worker, space);
      return { ref: worker, messageId: "brief" };
    },
    registration: {
      startEventTurn(threadId, event) { events.push(event); },
      say(threadId, { text }) { threadMessages.push({ threadId, text, role: "assistant" }); },
    },
  });
  const agent = h.makeAgent();
  t.after(() => agent.close());
  async function ask(text) {
    const { messageId, ref } = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text }, signal, agent);
    const { threadId } = ref;
    threadMessages.push({ id: messageId, threadId, text, role: "user", createdAt: new Date(now).toISOString() });
    const use = (name, args) => h.invoke({ threadId, runId: messageId, userMessageId: messageId, name, arguments: args, signal });
    await use("seszat_turn_context", { sessionState: "fresh" });
    return { threadId, messageId, use };
  }
  const first = await ask("Czy warto kupić serwer?");
  const params = { consultation: true, environmentId: "work", title: "Serwer", brief: "Sprawdź obciążenie." };
  await assert.rejects(first.use("start_matter", { ...params, threadOnly: true }), /separate chat/);
  const { id } = await first.use("start_matter", params);
  assert.equal(starts[0].args.consultation, true);
  const card = () => agent.background.contactWork(() => true).matters[0];
  assert.equal(card().originMessageId, first.messageId);
  assert.equal(card().startedAt, now);
  assert.equal(card().brief, params.brief);
  assert.equal(card().state, "working");
  assert.equal(agent.background.contactWork(() => false).matters[0].brief, undefined);
  const reply = "Sprawdzę i wrócę z oceną.";
  const read = h.home.client.threads.readMessageContext;
  h.home.client.threads.readMessageContext = async p => ({ ...await read(p),
    after: [{ role: "assistant", runId: first.messageId, text: reply }, { role: "assistant", runId: "other", text: "Inna sprawa" }] });
  now += 60_000;
  await ask("Co z piątkiem?");
  await agent.background.check(signal);
  assert.equal(events.length, 1);
  assert.equal(card().id, id);
  assert.equal(card().report.summary, "Średnie obciążenie 20%.");
  assert.deepEqual(card().replies, []);
  assert.equal(card().replyPending, true);
  const use = (name, args) => h.invoke({ threadId: first.threadId, runId: "return", event: events[0], name, arguments: args, signal });
  await use("seszat_turn_context", { sessionState: "fresh" });
  const { conversation } = await use("read_matter", { id: "current" });
  assert.equal(conversation.request, "Czy warto kupić serwer?");
  assert.equal(conversation.reply, reply);
  assert.equal(conversation.recent.at(-1).text, "Co z piątkiem?");
  const text = "Wracając do serwera. Na razie bym go nie kupował. Mamy spory zapas.";
  await use("say", { text });
  assert.deepEqual(h.conversation.unreadMessages().map(m => m.eventId), [events[0].eventId]);
  await agent.background.check(signal);
  assert.equal(card().replyPending, false);
  assert.equal(events.length, 1);
  assert.equal(threadMessages.at(-1).text, text);
});

// Tet's side note stays in the Space of the conversation, counts once when repeated, survives a newer message and is never open to a guest.
test("Tet quietly saves a difficulty while answering the person", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  let reports;
  const h = makeHarness(db, { call: (method, space, args, _signal, owner) => {
    assert.deepEqual([method, owner], ["recordFrictionReport", true]);
    return reports.record(h.lib.space(space), args, { kind: "tet" });
  } });
  reports = createFrictionReports(db, { lib: h.lib, sourceThread: ref => ref, findSpace() {}, contact: () => h.conversation.contact() });
  const agent = h.makeAgent();
  t.after(() => agent.close());
  const work = h.lib.createSpace({ name: "Praca" });
  const ask = async text => {
    const { messageId, ref: { threadId } } = await h.conversation.submit(work.id, "tet", { commandId: randomUUID(), text }, signal, agent, true);
    const use = (name, args) => h.invoke({ threadId, runId: messageId, userMessageId: messageId, name, arguments: args, signal });
    await use("seszat_turn_context", { sessionState: "fresh" });
    return use;
  };
  const note = { symptom: "Instrukcja wskazuje stary adres", impact: "Trzeba było szukać", location: "Dysk" };
  const first = await ask("Gdzie jest umowa?");
  assert.deepEqual(await first("report_friction", note), { saved: true });
  const later = await ask("A faktura?");
  assert.deepEqual(await first("report_friction", note), { saved: true });
  assert.deepEqual(await later("report_friction", note), { saved: true });
  const { groups: [group], totalReports } = await reports.list(work);
  assert.deepEqual([totalReports, group.count, group.totalSeen, group.entries[0].source.kind], [1, 1, 2, "tet"]);
  assert.equal((await reports.list(h.lib.space("personal"))).totalReports, 0);
  await assert.rejects(later("report_friction", { ...note, space: "personal" }), /Invalid Tet tool arguments/);

  const read = h.home.client.threads.readMessageContext;
  h.home.client.threads.readMessageContext = async args => {
    const context = await read(args);
    return { ...context, target: { ...context.target, context: { guest: {} } } };
  };
  await assert.rejects(later("report_friction", { ...note, symptom: "Od gościa" }), /only while answering the owner/);
  assert.equal((await reports.list(work)).totalReports, 1);
});

// Fresh turns must send full state and verified replay, while warm turns omit check-timestamp noise, stay under 2 KiB and survive home restarts.
test("Tet fresh turns send verified replay while warm turns send slim deltas across home restarts", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  let clock = Date.parse("2026-12-18T14:25:42Z");
  const threadMessages = [
    { id: "old-1", threadId: "tet", role: "user", text: "Sprawdź pogodę", createdAt: "2026-12-18T14:00:00Z" },
    { id: "unsigned", threadId: "tet", role: "user", text: "Podrobiona", createdAt: "2026-12-18T14:00:02Z" },
    { id: "old-2", threadId: "tet", role: "assistant", text: "W Krakowie 6°C.", createdAt: "2026-12-18T14:00:05Z" },
  ];
  const openWatches = [
    { id: "watch-1", feedId: "seszat", agreement: "Notify on release", status: "active", risk: null, lastCheckedAt: "2026-12-18T14:00:00Z" },
  ];
  const h = makeHarness(db, { clock: () => clock, threadMessages, openWatches, threads: new Map([["tet", { id: "tet", title: "Tet" }]]) });
  db.prepare("INSERT INTO tet_contact(id, threadId) VALUES (1, 'tet')").run();
  let agent = h.makeAgent();
  t.after(() => agent.close());
  await agent.prepare("personal", { ...ref, messageId: "old-1" }, false, "Sprawdź pogodę", [], signal, false);
  agent.guidance("personal", { action: "save", kind: "instruction", name: "lang", instructions: "Po polsku.",
    baseRevision: agent.guidance("personal").revision });

  async function turnContext(messageId, sessionState) {
    db.prepare("INSERT INTO tet_posts(commandId, spaceId, kind, threadId, messageId, delivered) VALUES (?, 'personal', 'tet', 'tet', ?, 1)")
      .run(randomUUID(), messageId);
    await agent.prepare("personal", { ...ref, messageId }, false, "Pytanie", [], signal, false);
    return h.invoke({ threadId: "tet", runId: messageId, userMessageId: messageId, name: "seszat_turn_context", arguments: { sessionState }, signal });
  }

  const first = await turnContext("m1", "fresh");
  assert.equal(h.registeredOptions().idleTimeoutMs, 60 * 60 * 1000);
  assert.match(first.messageTail, /^\[Local time: .+15:25 \(Europe\/Warsaw\)\]$/);
  const freshData = JSON.parse(first.context);
  assert.equal(freshData.openPromises[0].lastCheckedAt, undefined);
  assert.deepEqual(freshData.recentConversation.map(m => m.text), ["Sprawdź pogodę", "W Krakowie 6°C."]);

  openWatches[0].lastCheckedAt = "2026-12-18T14:26:00Z";
  clock += 60_000;
  assert.equal((await turnContext("m2", "warm")).context, "");

  const reminder = await h.invoke({ threadId: "tet", runId: "m2", userMessageId: "m2", name: "remind",
    arguments: { title: "Kupić kawę", at: new Date(Date.now() + 3_600_000).toISOString() }, signal });
  const reminderEventId = `reminder/${reminder.id}/2026-12-18T14:26:30Z`;
  threadMessages.push({ id: "notif-1", threadId: "tet", role: "system", text: "Kupić kawę",
    applicationEvent: { agentId: "tet", eventId: reminderEventId }, createdAt: "2026-12-18T14:26:30Z" });
  const third = await turnContext("m3", "warm");
  const delta = JSON.parse(third.context);
  assert.deepEqual(delta.matters.added, [{ id: reminder.id, kind: "reminder", status: "active", title: "Kupić kawę", risk: null }]);
  assert.equal(delta.newEvents.length, 1);
  assert.equal(delta.newEvents[0].eventId, reminderEventId);
  assert.ok(Buffer.byteLength(third.context + third.messageTail, "utf8") <= 2_048);

  db.prepare("UPDATE tet_matters SET nextCheck = nextCheck + 60000, revision = revision + 1 WHERE id = ?").run(reminder.id);
  assert.equal((await turnContext("m4", "warm")).context, "");

  // Deferred previous run sends followUp on warm turns even with an empty diff, and fresh replay preserves reminder eventId.
  db.prepare("UPDATE tet_runs SET deferred = 1 WHERE messageId = 'm4'").run();
  const warmFollowUp = JSON.parse((await turnContext("m5", "warm")).context);
  assert.match(warmFollowUp.followUp, /both/);
  const freshAgain = JSON.parse((await turnContext("m6", "fresh")).context);
  assert.deepEqual(freshAgain.recentConversation.at(-1), { role: "reminder", eventId: reminderEventId, text: "Kupić kawę" });

  const updateEventId = "update/437/failed/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  threadMessages.push({ id: "notif-update-1", threadId: "tet", role: "system", text: "Host update to build 437 failed on Hephaistos. Rollout halted.",
    applicationEvent: { agentId: "tet", eventId: updateEventId }, createdAt: "2026-12-18T14:27:00Z" });
  const freshWithUpdate = JSON.parse((await turnContext("m7", "fresh")).context);
  assert.deepEqual(freshWithUpdate.recentConversation.at(-1), {
    role: "update", eventId: updateEventId, text: "Host update to build 437 failed on Hephaistos. Rollout halted.",
  });

  await agent.close();
  agent = h.makeAgent();
  assert.equal(await agent.shouldStartFresh("personal", ref, { signal }), false);
});

// Privacy and rotation triggers must force freshContext and survive a queued warm turn starting after the invalidation.
test("Tet invalidations survive a queued warm turn and check only read Seszat threads", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  let usedTokens = 10_000;
  const threads = new Map([
    ["unread-thread", { id: "unread-thread", title: "Unread" }],
    ["read-thread", { id: "read-thread", title: "Read" }],
    ["hist-thread", { id: "hist-thread", title: "History" }],
  ]);
  const peerHost = { environmentId: "peer", ready: true, denied: false, client: { threads: { list: async () => [] } } };
  const memory = {
    ask: async () => ({
      answer: "Z wątku Read.", gaps: [],
      citations: [{ ref: { source: "seszat", environmentId: "home", threadId: "read-thread", messageId: "x1" }, title: "Read" }],
    }),
    history: async (_s, _terms, opts) => {
      assert.equal(opts.question, "Gdzie jest wiertarka?");
      return {
        passages: [{ ref: { source: "seszat", environmentId: "home", threadId: "hist-thread", messageId: "h1" }, text: "Wiertarka" }],
        gaps: [],
      };
    },
  };
  const h = makeHarness(db, { usedTokens: () => usedTokens, threads, peerHost, memory, config: { sessionTokenThreshold: 100_000 } });
  const workshop = h.lib.createSpace({ name: "Workshop", seesOthers: true, visibleToOthers: true });
  const assistant = h.makeAgent();
  t.after(() => assistant.close());

  const submit = text => h.conversation.submit("personal", "tet", { commandId: randomUUID(), text }, signal, assistant);
  const runContext = (res, sessionState) => h.invoke({
    threadId: res.ref.threadId, runId: res.messageId, userMessageId: res.messageId,
    name: "seszat_turn_context", arguments: { sessionState }, signal,
  });

  await runContext(await submit("Pierwsza"), "fresh");
  // Defect 1 regression: hiding a Space + invalidateSession while a warm turn is queued must survive that warm turn.
  const queued = await submit("Druga (warm)");
  assert.equal(h.sends.at(-1).freshContext, false);
  h.lib.updateSpace(workshop.id, { visibleToOthers: false });
  assistant.invalidateSession();
  await runContext(queued, "warm");
  const afterHide = await submit("Po ukryciu Space");
  assert.equal(h.sends.at(-1).freshContext, true);
  await runContext(afterHide, "fresh");

  // Deleting an unread thread neither lists threads nor forces fresh.
  h.listCalls.length = 0;
  threads.delete("unread-thread");
  const stillWarm = await submit("Po usunięciu nieczytanego");
  assert.equal(h.sends.at(-1).freshContext, false);
  assert.equal(h.listCalls.length, 0);
  await runContext(stillWarm, "warm");

  // Deleting a thread read via ask_memory forces fresh (listing once with includeSubagents: true), even after a queued warm turn.
  await h.invoke({ threadId: stillWarm.ref.threadId, runId: stillWarm.messageId, userMessageId: stillWarm.messageId,
    name: "ask_memory", arguments: { question: "Co w Read?" }, signal });
  const queuedBeforeDelete = await submit("Kolejkowana przed usunięciem");
  threads.delete("read-thread");
  await runContext(queuedBeforeDelete, "warm");
  h.listCalls.length = 0;
  const afterDelete = await submit("Po usunięciu czytanego");
  assert.equal(h.sends.at(-1).freshContext, true);
  assert.equal(h.listCalls.length, 1);
  assert.equal(h.listCalls[0].includeSubagents, true);
  await runContext(afterDelete, "fresh");

  // Deleting a thread read via search_history (including semantic hits) also forces fresh.
  await h.invoke({ threadId: afterDelete.ref.threadId, runId: afterDelete.messageId, userMessageId: afterDelete.messageId,
    name: "search_history", arguments: { question: "Gdzie jest wiertarka?", terms: ["wiertark"] }, signal });
  threads.delete("hist-thread");
  const afterHistoryDelete = await submit("Po usunięciu z search_history");
  assert.equal(h.sends.at(-1).freshContext, true);
  await runContext(afterHistoryDelete, "fresh");

  // Size threshold, revised instructions and revoked source each force fresh.
  usedTokens = 100_000;
  const overBudget = await submit("Limit tokenów");
  assert.equal(h.sends.at(-1).freshContext, true);
  usedTokens = 10_000;
  await runContext(overBudget, "fresh");

  assistant.guidance("personal", { action: "save", kind: "instruction", name: "style", instructions: "Krótko.",
    baseRevision: assistant.guidance("personal").revision });
  const afterGuide = await submit("Po instrukcji");
  assert.equal(h.sends.at(-1).freshContext, true);
  await runContext(afterGuide, "fresh");

  peerHost.denied = true;
  await submit("Po odebraniu dostępu");
  assert.equal(h.sends.at(-1).freshContext, true);
});

// A model chosen in Settings must reach the next message, event and tool-free run, start from the home's context once, and never be replaced silently.
test("one chosen model runs everything Tet does", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), threads = new Map(), runs = [];
  const h = makeHarness(db, { threads });
  const provider = (instanceId, driver, ...slugs) => ({ instanceId, driver, enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: slugs.map((slug, i) => ({ slug, name: slug.toUpperCase(), isDefault: !i })) });
  const providers = [provider("cursor", "cursor", "auto"), provider("codex", "codex", "gpt", "gpt-mini"), provider("claudeAgent", "claudeAgent", "opus")];
  const settings = { providerInstances: {}, projectSettingsOverrides: {}, defaultModelSelection: { instanceId: "cursor", model: "auto" } };
  const { client } = h.home, sent = [];
  client.getConfig = async () => ({ settings, providers });
  client.rpc = async (_, input) => { runs.push(input.modelSelection); return { output: { allowed: true, reason: "" } }; };
  const { create, send } = client.threads;
  client.threads.create = async input => { sent.push(input.modelSelection); await create(input); threads.get(input.threadId).modelSelection = input.modelSelection; };
  client.threads.send = async (id, input) => { sent.push(input.modelSelection); await send(id, input); if (input.modelSelection) threads.get(id).modelSelection = input.modelSelection; };
  client.threads.setModelSelection = async (id, modelSelection) => { threads.get(id).modelSelection = modelSelection; };
  h.home.model = createTetModel(db, h.home);
  const assistant = h.makeAgent();
  t.after(() => assistant.close());
  const submit = async text => {
    const { ref, messageId } = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text }, signal, assistant);
    await h.invoke({ threadId: ref.threadId, runId: messageId, userMessageId: messageId, name: "seszat_turn_context", arguments: { sessionState: "fresh" }, signal });
  };

  // New threads start on a provider that cannot run Tet, so automatic takes the first one that can.
  const gpt = { instanceId: "codex", model: "gpt" }, opus = { instanceId: "claudeAgent", model: "opus" };
  const view = await h.home.model.settings();
  assert.deepEqual(view.automatic, { provider: "Codex", name: "GPT" });
  assert.deepEqual(view.providers.map(p => p.instanceId), ["codex", "claudeAgent"]);
  await submit("Cześć");
  await submit("Dalej");
  assert.deepEqual(sent, [gpt, undefined]);

  await h.home.model.settings({ choice: opus });
  await submit("Na nowym modelu");
  await submit("I jeszcze raz");
  assert.deepEqual(sent.slice(2), [opus, undefined]);
  assert.deepEqual(h.sends.slice(1).map(row => row.freshContext), [true, false]);
  assert.equal((await authorizeCheck(h.home, "Zrób to", {}, signal)).allowed, true);
  assert.deepEqual(runs, [opus]);

  await h.home.model.settings({ choice: null });
  await assistant.followModel(h.conversation.contact().threadId);
  assert.deepEqual(threads.get(h.conversation.contact().threadId).modelSelection, gpt);
  assert.equal(await assistant.shouldStartFresh("personal", h.conversation.contact(), { signal }), true);

  await h.home.model.settings({ choice: opus });
  providers.pop();
  await assert.rejects(submit("Bez Claude"), { status: 409, message: /opus, is not available.*Settings/ });
  assert.equal((await createTetModel(db, h.home).settings()).available, false);

  // Tet can talk on an agent that has no tool-free runs, but automatic prefers one that keeps it whole.
  await h.home.model.settings({ choice: null });
  const fx = { instanceId: "fx", model: "default" }, gemini = { instanceId: "antigravity", model: "neon" };
  providers.splice(0, providers.length, provider("fx", "fx", "default"), provider("antigravity", "antigravity", "neon"));
  settings.providerInstances = { fx: { driver: "fx", enabled: true }, antigravity: { driver: "antigravity", enabled: true } };
  settings.defaultModelSelection = fx;
  assert.deepEqual(await h.home.model.current(), gemini);
  assert.deepEqual(await h.home.model.current({ toolFree: true }), gemini);
  providers.pop();
  assert.deepEqual(await h.home.model.current(), fx);
  assert.equal(await h.home.model.current({ toolFree: true }), undefined);
});

// A run whose provider reports no usage must stay visible as uncounted, and work without a person must not count as conversation.
test("token usage separates purposes and never shows an unmeasured run as free", async () => {
  using db = new DatabaseSync(":memory:");
  const at = "2026-12-23T10:00:00Z", modelSelection = { instanceId: "codex", model: "gpt" };
  const turn = (nodeId, completedAt, turnTokenUsage) => ({ nodeId, completedAt, turnTokenUsage });
  const usage = createUsage(db, { client: { threads: { get: async () => ({
    runs: [{ rootNodeId: "a", modelSelection }, { rootNodeId: "b", modelSelection, applicationEvent: { kind: "idea" } }, { rootNodeId: "old", modelSelection }],
    providerTurns: [turn("a", at, { inputTokens: 100, cachedInputTokens: 60, outputTokens: 5, otherUsage: { inputTokens: 10, outputTokens: 1 } }),
      turn("b", at, { usageStatus: "unavailable" }), turn("old", "2026-12-01T10:00:00Z", { inputTokens: 999, outputTokens: 9 })],
  }) } } }, { timeZone: "Europe/Warsaw", now: () => Date.parse(at) });
  usage.add("memory", { modelSelection, usage: { uncachedInputTokens: 7, cachedInputTokens: 3, cacheCreationTokens: 2, outputTokens: 4 } });
  usage.add("memory", { modelSelection });
  const row = (purpose, runs, uncounted, input, cached, output) => ({ purpose, model: "gpt", runs, uncounted, input, cached, output });
  assert.deepEqual((await usage.view(7, "tet")).rows,
    [row("conversation", 1, 0, 110, 60, 6), row("memory", 2, 1, 12, 3, 4), row("events", 1, 1, 0, 0, 0)]);
});

// A full current page must not swallow an application event or a matter update during warm delivery, and a page of asked
// claims too long for the warm tail must come whole in a fresh session instead of being cut by Seszat's warm limit.
test("memory pages follow the prefix, warm tail and Space access", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const threadMessages = [];
  const h = makeHarness(db, { threadMessages, config: { allowBackgroundInference: true } });
  const assistant = h.makeAgent();
  t.after(() => assistant.close());
  const space = h.lib.createSpace({ name: "Warsztat" });
  let last;
  const turn = async sessionState => {
    const { ref, messageId } = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text: "Hej" }, signal, assistant);
    if (h.sends.length) assert.equal(h.sends.at(-1).freshContext, sessionState === "fresh");
    last = { threadId: ref.threadId, runId: messageId, userMessageId: messageId, signal };
    const { context, messageTail } = await h.invoke({ ...last, name: "seszat_turn_context", arguments: { sessionState } });
    if (sessionState === "warm") assert.ok(Buffer.byteLength(context + messageTail) <= 2048);
    return JSON.parse(context || "{}");
  };
  let asked = false;
  const publish = async (page, ...texts) => {
    h.lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: randomUUID(), title: page,
      messages: [{ role: "user", author: "You", id: page, text: texts.join(" "), createdAt: "2026-04-04T11:00:00Z" }] }, { spaceId: space.id });
    h.home.client.rpc = async (_, { prompt }) => {
      const { records } = JSON.parse(prompt.split("\n").at(-1));
      return { output: { remove: [], add: texts.map(text => ({ page, text, tentative: page === "current", asked, evidence: [records[0].number] })) } };
    };
    await assistant.pages.sync();
  };
  await turn("fresh");
  await publish("about", "Robię meble.");
  assert.deepEqual((await turn("fresh"))["O tobie"], ["Robię meble."]);
  await publish("current", "Rozważam ławkę.");
  assert.deepEqual(await turn("warm"), { "Co u ciebie": ["? Rozważam ławkę."] });
  assert.deepEqual(await turn("warm"), {});
  await publish("current", ...Array.from({ length: 5 }, (_, i) => i + "a".repeat(334)));
  const reminder = await h.invoke({ ...last, name: "remind",
    arguments: { title: "Kupić kawę", at: new Date(Date.now() + 3_600_000).toISOString() } });
  for (let i = 0; i < 7; i++) {
    threadMessages.push({ id: "n" + i, threadId: last.threadId, role: "system", text: "Sugestia " + i + "ą".repeat(250),
      applicationEvent: { agentId: "tet", eventId: "update/" + i }, createdAt: "2026-12-18T14:26:30Z" });
  }
  const first = await turn("warm");
  assert.equal(first.newEvents[0].eventId, "update/0");
  assert.match(first.newEvents[0].text, /^Sugestia 0/);
  const pending = [first, await turn("warm"), await turn("warm"), await turn("warm")];
  assert.deepEqual(pending.flatMap(d => d.newEvents ?? []).map(e => e.eventId), threadMessages.map(m => m.applicationEvent.eventId));
  assert.deepEqual(pending.flatMap(d => d["Co u ciebie"] ?? []), assistant.pages.view("personal").pages["Co u ciebie"]);
  assert.deepEqual(pending.flatMap(d => d.matters?.added ?? []).map(m => m.id), [reminder.id]);
  assert.deepEqual(await turn("warm"), {});
  asked = true;
  await publish("current", ...Array.from({ length: 3 }, (_, i) => i + "b".repeat(334)));
  assert.deepEqual(await turn("warm"), {});
  assert.deepEqual((await turn("fresh"))["Co u ciebie"], assistant.pages.view("personal").pages["Co u ciebie"]);
  h.lib.updateSpace(space.id, { visibleToOthers: false });
  const fresh = await turn("fresh");
  assert.deepEqual([fresh["O tobie"], fresh["Co u ciebie"]], [[], []]);
  assert.deepEqual(assistant.pages.view("personal").claims, []);
});

// Failed batches must retry only uncommitted evidence and discard a reply after thread deletion.
test("memory rechecks the owner and sources before committing a pass", async t => {
  using db = new DatabaseSync(":memory:");
  const threads = new Map([["offline", { id: "offline" }], ["notes", { id: "notes" }]]);
  const message = { threadId: "notes", createdAt: "2026-04-04T11:00:00Z", createdBy: "user", role: "user", ownerGuidance: true };
  const threadMessages = [
    { ...message, id: "a", text: "Mieszkam w Gdańsku." },
    { ...message, id: "b", text: "suggestion", role: "assistant" },
    { ...message, id: "c", text: "helper", senderThreadId: "other" },
    { ...message, id: "d", text: "guest", context: { guest: {} } },
  ];
  let now = Date.parse("2026-04-04T12:00:00Z");
  const h = makeHarness(db, { threads, threadMessages, clock: () => now, config: { allowBackgroundInference: true } });
  // Adopting the local thread must leave the person's own notes visible to memory.
  db.exec("INSERT INTO tet_work VALUES ('home','notes',NULL); INSERT INTO tet_posts VALUES ('adopt','personal','work','notes',NULL,1)");
  const snapshot = h.home.client.threads.getSnapshot;
  h.home.client.threads.getSnapshot = id => id === "offline" ? Promise.reject(Error("timeout")) : snapshot(id);
  const assistant = h.makeAgent();
  t.after(() => assistant.close());
  const calls = [];
  h.home.client.rpc = async (_, { prompt }) => {
    const { records } = JSON.parse(prompt.split("\n").at(-1));
    calls.push(records.map(r => r.data));
    if (calls.length === 1) throw Error("offline");
    threads.delete("notes");
    return { output: { remove: [], add: [{ page: "about", text: "Gdańsk", tentative: false, asked: false, evidence: [1] }] } };
  };
  await assistant.pages.sync();
  now += 60_000;
  await assistant.pages.sync();
  assert.equal(calls.length, 1);
  now += 4 * 60_000;
  await assistant.pages.sync();
  assert.deepEqual(calls, Array(2).fill(["Mieszkam w Gdańsku."]));
  assert.deepEqual(assistant.pages.view("personal").claims, []);
  assert.equal(db.prepare("SELECT count(*) n FROM tet_memory_seen").get().n, 0);

  h.lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: "long", title: "Notatki",
    messages: [{ role: "user", author: "You", createdAt: message.createdAt, id: "long", text: "a".repeat(36_000) + "b".repeat(12_000) }] });
  const batches = [];
  h.home.client.rpc = async (_, { prompt }) => {
    const { records } = JSON.parse(prompt.split("\n").at(-1));
    batches.push(records.map(r => r.data[0]));
    if (batches.length === 2) throw Error("offline");
    return { output: { remove: [], add: [] } };
  };
  now += 10 * 60_000;
  await assistant.pages.sync();
  now += 20 * 60_000;
  await assistant.pages.sync();
  assert.deepEqual(batches, [["a", "a", "a"], ["b"], ["b"]]);
});

// An outage must keep both namesakes visible, and a no-op correction must finish on the selected one.
test("memory preserves the selected claim through an outage and an unchanged pass", async t => {
  using db = new DatabaseSync(":memory:");
  const text = "Odnawiam meble.";
  const threads = new Map([["notes", { id: "notes" }]]);
  const threadMessages = [{ id: "one", threadId: "notes", createdAt: "2026-04-04T11:00:00Z",
    createdBy: "user", role: "user", ownerGuidance: true, text }];
  const h = makeHarness(db, { threads, threadMessages, config: { allowBackgroundInference: true } });
  const space = h.lib.createSpace({ name: "Warsztat" });
  h.lib.assign({ source: "seszat", environmentId: "home", threadId: "notes" }, space.id);
  const assistant = h.makeAgent();
  t.after(() => assistant.close());
  const { pages } = assistant;
  const visit = () => pages.view("personal", { forOwner: true });
  h.home.client.rpc = async () => ({ output: { remove: [], add: ["about", "current"].map(page =>
    ({ page, text, tentative: false, asked: false, evidence: [1] })) } });
  await pages.sync();
  const { revision, claims } = visit();
  assert.equal(claims.length, 2);
  const previous = pages.visit("personal", claims);
  const sdk = h.home.client.threads;
  const list = sdk.list;
  sdk.list = async () => { throw Error("timeout"); };
  await pages.prune();
  assert.deepEqual(pages.view("personal").claims, []);
  assert.deepEqual(visit().claims, claims.map(c => ({ ...c, unavailable: true, sources: [] })));
  pages.visit("personal", visit().claims);
  sdk.list = list;
  await pages.prune();
  assert.deepEqual(pages.visit("personal", visit().claims), previous);
  assert.deepEqual(visit().claims, claims);

  const create = sdk.create;
  sdk.create = async params => {
    await create(params);
    threadMessages.push({ id: params.initialMessage.messageId, threadId: params.threadId, role: "user",
      createdBy: "user", text: params.initialMessage.text, createdAt: new Date().toJSON() });
  };
  const pass = Promise.withResolvers();
  let input;
  h.home.client.rpc = async (_, { prompt }) => {
    input = JSON.parse(prompt.split("\n").at(-1));
    return pass.promise;
  };
  await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text: "Poprawka do „Odnawiam meble.”: Nadal odnawiam meble." },
    t.signal, assistant, true, { correction: claims[1].id });
  const pending = pages.update;
  assert.deepEqual(visit().claims.map(c => !!c.pending), [false, true]);
  pass.resolve({ output: { remove: [], add: [] } });
  await pages.sync();
  assert.equal(input.records[0].corrects, input.claims[1].id);
  assert.notEqual(pages.update, pending);
  assert.equal(visit().revision, revision);
  assert.deepEqual(visit().claims, claims);
  sdk.list = async () => { throw Error("timeout"); };
  h.lib.updateSpace(space.id, { visibleToOthers: false });
  await pages.prune();
  assert.deepEqual(visit().claims, []);
});

test("a merged home skips contact messages it already read under its original identity", async t => {
  using db = new DatabaseSync(":memory:");
  const threadMessages = [], createdAt = "2026-12-18T14:25:42.000Z";
  const h = makeHarness(db, { threadMessages, config: { mergedEngineId: "home", homeEnvironmentId: "old", allowBackgroundInference: true } });
  const agent = h.makeAgent();
  t.after(() => agent.close());
  const records = [];
  h.home.client.rpc = async (_, { prompt }) => {
    records.push(...JSON.parse(prompt.split("\n").at(-1)).records.map(r => r.data));
    return { output: { remove: [], add: [] } };
  };
  await agent.pages.sync();
  for (const text of ["I like tea.", "I like coffee."]) {
    const { ref, messageId } = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text }, t.signal, agent);
    threadMessages.push({ id: messageId, threadId: ref.threadId, role: "user", createdBy: "user", text, createdAt });
    if (threadMessages.length === 1) {
      const original = { source: "seszat", environmentId: "old", threadId: ref.threadId, messageId };
      db.prepare("INSERT INTO tet_memory_seen VALUES (?)").run(hash("sha256", JSON.stringify([original, "personal", createdAt, text])));
    }
  }
  agent.pages.afterMessage("Remember this.");
  await agent.pages.sync();
  assert.deepEqual(records, ["I like coffee."]);
});

// Common Polish requests ("zanotuj", "miej na uwadze", "od teraz pamiętaj") waited for the nightly pass, and Tet confirmed
// every request as saved. The reader must wake at once, and each turn must tell Tet whether memory has caught up, also
// a turn the engine starts before the home counts its request. The reader also left items of a long list out while Tet
// said it was noting all of them: such a message is read a second time, which keeps what the first reading kept.
test("memory reads a request to remember at once and tells Tet whether it is kept yet", async t => {
  using db = new DatabaseSync(":memory:");
  const threadMessages = [];
  let now = Date.parse("2026-12-18T14:25:42Z");
  const h = makeHarness(db, { threadMessages, clock: () => now, config: { allowBackgroundInference: true } });
  const sdk = h.home.client.threads;
  const { create, send } = sdk;
  const post = (threadId, { messageId, text }) => threadMessages.push({ id: messageId, threadId, role: "user", createdBy: "user",
    text, createdAt: new Date(now).toJSON() });
  sdk.create = async params => { await create(params); post(params.threadId, params.initialMessage); };
  sdk.send = async (threadId, payload) => { await send(threadId, payload); post(threadId, payload); };
  const assistant = h.makeAgent();
  t.after(() => assistant.close());
  const records = [];
  let reader = Promise.withResolvers();
  reader.resolve();
  h.home.client.rpc = async (_, { prompt }) => {
    records.push(...JSON.parse(prompt.split("\n").at(-1)).records.map(r => r.data));
    await reader.promise;
    return { output: { remove: [], add: [] } };
  };
  await assistant.pages.sync();
  const say = async (text, space = "personal") => {
    const { ref, messageId } = await h.conversation.submit(space, "tet", { commandId: randomUUID(), text }, t.signal, assistant);
    const { context } = await h.invoke({ threadId: ref.threadId, runId: messageId, userMessageId: messageId,
      name: "seszat_turn_context", arguments: { sessionState: "fresh" }, signal: t.signal });
    return JSON.parse(context).memory;
  };
  const idle = await say("Ile kosztują trzy puszki po 84 zł?");
  await assistant.pages.sync();
  assert.deepEqual(records, []);
  for (const text of ["Zanotuj, że Staś ma pianino w środy.", "Miej na uwadze, że nie jem orzechów.",
    "Od teraz pamiętaj, że kawę piję bez cukru."]) {
    reader = Promise.withResolvers();
    const state = await say(text);
    reader.resolve();
    await assistant.pages.sync();
    assert.ok(records.includes(text), text);
    assert.equal(state, "writing");
  }
  assert.equal(idle, "current");
  assert.equal(assistant.pages.state("personal"), "current");
  let early;
  sdk.send = async (threadId, payload) => {
    await send(threadId, payload);
    post(threadId, payload);
    early = JSON.parse((await h.invoke({ threadId, runId: payload.messageId, userMessageId: payload.messageId,
      name: "seszat_turn_context", arguments: { sessionState: "fresh" }, signal: t.signal })).context).memory;
  };
  await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text: "Zapisz sobie, że w soboty jeżdżę na działkę." },
    t.signal, assistant);
  assert.equal(early, "writing");
  sdk.send = async (threadId, payload) => { await send(threadId, payload); post(threadId, payload); };
  await assistant.pages.sync();
  // The first second reading removes the claim the first one kept, the next one gives an invalid answer.
  const reads = [];
  h.home.client.rpc = async (_, { prompt }) => {
    const { records: [r] } = JSON.parse(prompt.split("\n").at(-1));
    reads.push(!!r.review);
    const first = { page: "about", text: r.data.split("\n")[1].slice(2), tentative: false, asked: false, evidence: [r.number] };
    return { output: !r.review ? { remove: [], add: [first] } : reads.length === 2 ? { remove: [{ number: 1, reason: "outdated" }], add: [] }
      : { remove: [], add: [{ ...first, evidence: [999] }] } };
  };
  await say("Zapamiętaj:\n- Teresa ma urodziny 14 maja.\n- Kuba lubi pociągi.\n- Piec serwisuje pan Marek.");
  await assistant.pages.sync();
  await say("Zapamiętaj też:\n- Ania mieszka w Gdańsku.\n- Kuba ma 6 lat.\n- Brydż jest w czwartki.");
  await assistant.pages.sync();
  assert.deepEqual(reads, [false, true, false, true]);
  assert.deepEqual(assistant.pages.view("personal").claims.map(c => c.text), ["Teresa ma urodziny 14 maja.", "Ania mieszka w Gdańsku."]);
  assert.equal(assistant.pages.state("personal"), "current");
  h.home.client.rpc = async () => { throw Error("offline"); };
  await say("Zapamiętaj, że podlewam pomidory we wtorki.");
  await assistant.pages.sync();
  assert.equal(await say("Ile to razem?"), "delayed");
  const garden = h.lib.createSpace({ name: "Ogród" });
  h.lib.updateSpace(garden.id, { visibleToOthers: false });
  assert.equal(await say("Zapamiętaj, że grządki są za szopą.", garden.id), "off");
});

// A merge of claims without a new message stopped the reader for good, and one rejected answer held back every later
// message. A merge must land, and a bad answer must hold back only its own message, which is read again later. A rejected
// answer in a tidy-up without messages counted as success.
test("a merge lands and a rejected answer holds back only its own message", async t => {
  using db = new DatabaseSync(":memory:");
  let now = Date.parse("2026-12-18T14:25:42Z");
  const h = makeHarness(db, { clock: () => now, config: { allowBackgroundInference: true } });
  const agent = h.makeAgent();
  t.after(() => agent.close());
  const { pages } = agent;
  const warn = t.mock.method(console, "warn", () => {});
  const note = text => h.lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: randomUUID(), title: "Notatki",
    messages: [{ role: "user", author: "You", id: randomUUID(), text, createdAt: new Date(now).toJSON() }] });
  let reply;
  h.home.client.rpc = async (_, { prompt }) => ({ output: reply(JSON.parse(prompt.split("\n").at(-1))) });
  const claim = (page, text, asked, evidence) => ({ page, text, tentative: false, asked, evidence });
  const texts = () => pages.view("personal").claims.map(c => c.text);
  const seen = () => db.prepare("SELECT count(*) n FROM tet_memory_seen").get().n;

  note("Zapamiętaj, że w piątki odbieram Stasia, a w środy Staś ma pianino. Remontuję łazienkę.");
  reply = ({ records: [r] }) => ({ remove: [], add: [claim("current", "Odbierasz Stasia w piątki.", true, [r.number]),
    claim("current", "Staś ma pianino w środy.", true, [r.number]), claim("current", "Remontujesz łazienkę.", false, [r.number])] });
  await pages.sync();
  const read = seen();

  note("Zapamiętaj, że Kuba ma 6 lat.");
  note("Zapamiętaj, że Teresa ma urodziny 14 maja.");
  // Any batch with Kuba gets an answer citing a record that does not exist.
  reply = ({ records }) => records.some(r => r.data.includes("Kuba")) ? { remove: [], add: [claim("about", "Kuba ma 6 lat.", true, [99])] } : {
    remove: [{ number: 1, reason: "room" }, { number: 2, reason: "room" }],
    add: [claim("current", "Odbierasz Stasia w piątki, a w środy Staś ma pianino.", false, [1, 2]),
      claim("current", "Remontujesz łazienkę w tym roku.", false, [3]), claim("about", "Teresa ma urodziny 14 maja.", true, [records[0].number])],
  };
  await pages.sync();
  assert.deepEqual(texts(), ["Remontujesz łazienkę.", "Odbierasz Stasia w piątki, a w środy Staś ma pianino.", "Teresa ma urodziny 14 maja."]);
  assert.ok(pages.view("personal").claims[1].asked);
  assert.equal(seen(), read + 1);
  assert.equal(pages.state("personal"), "delayed");
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]), ["Tet memory: maintenance deferred (answer rejected)."]);

  now += 5 * 60_000;
  reply = ({ records: [r] }) => ({ remove: [], add: [claim("about", "Kuba ma 6 lat.", true, [r.number])] });
  await pages.sync();
  assert.equal(seen(), read + 2);
  assert.equal(texts().at(-1), "Kuba ma 6 lat.");
  assert.equal(pages.state("personal"), "current");

  db.exec("UPDATE tet_memory SET requested=requested+1");
  now += 60_000;
  reply = () => ({ remove: [], add: [claim("about", "Kuba ma 6 lat.", true, [99])] });
  await pages.sync();
  assert.equal(pages.state("personal"), "delayed");
  assert.equal(warn.mock.calls.length, 2);
});

// In a backlog with one message whose answer is always rejected, halving a batch never reached that message within a
// pass's call cap: the same batch ran every minute, nothing was read and the state said writing.
test("a backlog with one rejected message is read in bounded calls and never waits for it", async t => {
  using db = new DatabaseSync(":memory:");
  let now = Date.parse("2026-12-18T14:25:42Z");
  const h = makeHarness(db, { clock: () => now, config: { allowBackgroundInference: true } });
  const agent = h.makeAgent();
  t.after(() => agent.close());
  const { pages } = agent;
  const warn = t.mock.method(console, "warn", () => {});
  let calls = 0;
  // Any batch with the third note gets an answer citing a record that does not exist.
  h.home.client.rpc = async (_, { prompt }) => {
    calls++;
    return { output: { remove: [], add: prompt.includes("ZŁY") ? [{ page: "about", text: "?", tentative: false, asked: false, evidence: [999] }] : [] } };
  };
  const seen = () => db.prepare("SELECT count(*) n FROM tet_memory_seen").get().n;
  // A hundred short notes fit one batch.
  h.lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: "import", title: "Import",
    messages: Array.from({ length: 100 }, (_, i) => ({ role: "user", author: "You", id: "m" + i,
      text: (i === 2 ? "ZŁY " : "notatka ") + i + " " + "a".repeat(300), createdAt: new Date(now + i * 1000).toJSON() })) });
  const passes = [];
  while (seen() < 99 && passes.length < 10) {
    const before = calls;
    await pages.sync();
    passes.push([calls - before, seen(), pages.state("personal")]);
    // Past any backoff.
    now += 60 * 60_000;
  }
  // Nothing read: delayed. Progress cut at the cap: writing. Everything read but the rejected note: delayed.
  assert.deepEqual(passes, [[4, 0, "delayed"], [4, 1, "writing"], [4, 3, "writing"], [4, 33, "writing"], [3, 99, "delayed"]]);
  assert.equal(calls, 19);
  assert.equal(warn.mock.calls.length, 2);
});

// A removal for room went through although the claim meant to replace it was dropped, so an asked fact was lost, and a
// removal while the reader worked deferred it for minutes.
test("an asked claim stays when its replacement is dropped, and a removal during a pass reads the pages again", async t => {
  using db = new DatabaseSync(":memory:");
  let now = Date.parse("2026-12-18T14:25:42Z");
  const h = makeHarness(db, { clock: () => now, config: { allowBackgroundInference: true } });
  const agent = h.makeAgent();
  t.after(() => agent.close());
  const { pages } = agent;
  const note = text => h.lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: randomUUID(), title: "Notatki",
    messages: [{ role: "user", author: "You", id: randomUUID(), text, createdAt: new Date(now).toJSON() }] });
  let reply, during;
  h.home.client.rpc = async (_, { prompt }) => {
    during?.();
    during = undefined;
    return { output: reply(JSON.parse(prompt.split("\n").at(-1))) };
  };
  const claim = (text, evidence) => ({ page: "current", text, tentative: false, asked: true, evidence });
  note("Zapamiętaj, że w piątki odbieram Stasia, a w środy Staś ma pianino.");
  reply = ({ records: [r] }) => ({ remove: [], add: [claim("Odbierasz Stasia w piątki.", [r.number]), claim("Staś ma pianino w środy.", [r.number])] });
  await pages.sync();
  const [, piano] = pages.view("personal").claims;
  now += 60_000;
  note("Zapamiętaj, że Kuba ma 6 lat.");
  // The person removes the piano while the reader works. The reader then folds the pick-up into the removed text.
  during = () => pages.withdraw(piano.id);
  reply = ({ records: [r] }) => ({ remove: [{ number: 1, reason: "room" }],
    add: [claim("Staś ma pianino w środy.", [1]), claim("Kuba ma 6 lat.", [r.number])] });
  await pages.sync();
  assert.deepEqual(pages.view("personal").claims.map(c => c.text), ["Odbierasz Stasia w piątki.", "Kuba ma 6 lat."]);
  assert.equal(pages.state("personal"), "current");
});

// An idea told on a private source must never show a passage or anything derived from it once that Space is hidden, even
// after it was retold on other evidence alone, when access ends during the read, when it is replayed in a fresh turn or when
// its delivery acknowledgement was lost, and a suggestion event that resolves to no idea is never shown. The memory
// maintainer must get every outcome, a bounded number per pass and without the suggestion's text, and nothing then.
test("Tet reads an idea's sources with today's Space switches", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const threadMessages = [];
  let now = Date.parse("2026-12-18T14:25:42Z");
  const h = makeHarness(db, { threadMessages, clock: () => now, threads: new Map([["tet", { id: "tet", title: "Tet" }]]),
    config: { allowBackgroundInference: true } });
  db.prepare("INSERT INTO tet_contact(id, threadId) VALUES (1, 'tet')").run();
  const agent = h.makeAgent();
  const garden = h.lib.createSpace({ name: "Ogród" });
  for (const [messageId, space] of [["boards", "personal"], ["shed", garden.id], ["q", "personal"]]) {
    db.prepare("INSERT INTO tet_posts(commandId, spaceId, kind, threadId, messageId, delivered) VALUES (?, ?, 'tet', 'tet', ?, 1)")
      .run(randomUUID(), space, messageId);
    await agent.prepare(space, { ...ref, messageId }, false, "Pytanie", [], signal, false);
  }
  await h.invoke({ threadId: "tet", runId: "q", userMessageId: "q", name: "seszat_turn_context", arguments: { sessionState: "fresh" }, signal });
  const suggestion = { message: "Karmnik?", hypothesis: "Szopa w ogrodzie jest pusta.", conversation: "tet", reason: "conversation" };
  const source = id => ({ sourceId: "tet", id, data: "Pytanie",
    version: db.prepare("SELECT digest FROM tet_requests WHERE messageId=?").get(id).digest });
  const { ideas } = agent.background;
  const first = ideas.open("personal", "both", undefined, { ...suggestion, sources: [source("boards"), source("shed")] });
  ideas.told(first.id, first.delivery);
  ideas.change("personal", first.delivery, { action: "snooze", until: new Date(now + 1000).toISOString() });
  now += 1000;
  const second = ideas.open("personal", "boards", first.id, { ...suggestion, sources: [source("boards")] });
  ideas.told(second.id, second.delivery);
  // Sent, but its acknowledgement was lost: the ledger never heard it was told.
  const lost = ideas.open("personal", "lost", undefined, { ...suggestion, sources: [source("shed")] });
  const event = first.delivery, retold = second.delivery, unknown = "idea/unknown";
  for (const eventId of [event, retold, lost.delivery, unknown]) {
    threadMessages.push({ id: eventId, threadId: "tet", role: "system", text: "Karmnik? Szopa w ogrodzie jest pusta.",
      applicationEvent: { agentId: "tet", eventId }, createdAt: "2026-12-18T14:20:00Z" });
  }
  const replay = async () => JSON.parse((await h.invoke({ threadId: "tet", runId: "q", userMessageId: "q", name: "seszat_turn_context",
    arguments: { sessionState: "fresh" }, signal })).context).recentConversation.map(({ eventId, text }) => [eventId, text]);
  const placeholder = "[A suggestion whose sources are no longer available here.]";
  const told = "Karmnik? Szopa w ogrodzie jest pusta.";
  assert.deepEqual(await replay(), [[event, told], [retold, told], [lost.delivery, told], [unknown, placeholder]]);
  agent.background.ideas.change("personal", event, { action: "correct", note: "Szopa jest zajęta." });
  const facts = [];
  h.home.client.rpc = async (_, { prompt }) => {
    facts.push(JSON.parse(prompt.split("\n").at(-1)).records.map(r => r.data).filter(d => d.kind === "suggestion outcome"));
    return { output: { remove: [], add: [] } };
  };
  await agent.pages.sync();
  assert.deepEqual(facts.flat().map(({ status, outcomes }) => [status, outcomes.map(({ action, note }) => [action, note])]), [
    ["told", [["snooze", undefined], ["correct", "Szopa jest zajęta."]]]]);
  for (let i = 0; i < 25; i++) {
    agent.background.ideas.open("personal", "other" + i, undefined, { message: "Pomysł", hypothesis: "", conversation: "tet", reason: "conversation",
      sources: [{ sourceId: "tet", id: "boards", version: "1" }] });
    agent.background.ideas.change("personal", "other" + i, { action: "correct", note: "Uwaga " + i });
  }
  for (const expected of [20, 5]) {
    facts.length = 0;
    db.prepare("UPDATE tet_memory SET requested=requested+1").run();
    await agent.pages.sync();
    assert.equal(facts.flat().length, expected);
  }
  const read = () => h.invoke({ threadId: "tet", runId: "q", userMessageId: "q", name: "read_matter", arguments: { id: retold }, signal });
  const full = await read();
  assert.deepEqual(full.evidence.map(({ id, text }) => [id, text]), [["boards", "Pytanie"], ["shed", "Pytanie"]]);
  assert.equal(full.hypothesis, "Szopa w ogrodzie jest pusta.");
  const withheld = ({ message, hypothesis, outcomes, evidence }) => {
    assert.equal(message, undefined);
    assert.equal(hypothesis, undefined);
    assert.ok(outcomes.every(outcome => outcome.note === undefined));
    assert.deepEqual(evidence, [{ source: "conversation", id: "boards", text: "Pytanie" }, { source: "conversation", id: "shed", available: false }]);
  };
  // The Space is hidden while its passage is being read.
  const original = h.home.client.threads.readMessageContext;
  h.home.client.threads.readMessageContext = async request => {
    if (request.messageId === "shed") h.lib.updateSpace(garden.id, { visibleToOthers: false });
    return original(request);
  };
  withheld(await read());
  withheld(await read());
  assert.deepEqual(await replay(), [[event, placeholder], [retold, placeholder], [lost.delivery, placeholder], [unknown, placeholder]]);
  agent.background.ideas.change("personal", retold, { action: "stop", note: "Nie wracaj już do tego." });
  facts.length = 0;
  db.prepare("UPDATE tet_memory SET requested=requested+1").run();
  await agent.pages.sync();
  assert.equal(db.prepare("SELECT requested FROM tet_memory").get().requested, 0);
  assert.deepEqual(facts.flat(), []);
  agent.close();
});

// A queued person or event could rotate into another Space after the next message had already chosen a warm session.
test("queued messages, events and choice answers rotate Spaces and only an uninterrupted silent turn spends its retry", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  let now = Date.parse("2026-12-18T21:40:00Z");
  const runs = [], threadMessages = [], turnItems = [], appended = [];
  const h = makeHarness(db, { clock: () => now, runs, threadMessages, turnItems,
    helpers: {
      approved(_, name) { if (name !== "journal") throw Object.assign(Error("Helper is not approved for this call."), { status: 403 }); return {}; },
      call: async (_, name, args) => { appended.push(args.note); return true; },
    },
    config: { allowBackgroundInference: true, initiativeSpaces: [{ spaceId: "personal" }],
      quietHours: { start: "22:00", end: "06:00", timeZone: "UTC" } },
    registration: {
      startEventTurn(threadId, { eventId, kind, freshContext }) {
        runs.push({ threadId, id: randomUUID(), freshContext, status: "running", applicationEvent: { agentId: "tet", eventId, kind } });
      },
      say(threadId, { eventId, text }) {
        threadMessages.push({ id: randomUUID(), threadId, role: "assistant", text, createdAt: new Date(now).toISOString(),
          applicationEvent: { agentId: "tet", eventId } });
        throw Error("Lost acknowledgement.");
      },
    },
  });
  let agent = h.makeAgent();
  const work = h.lib.createSpace({ name: "Praca" });
  const askWork = async text => {
    const { messageId, ref } = await h.conversation.submit(work.id, "tet", { commandId: randomUUID(), text }, signal, agent);
    threadMessages.push({ id: messageId, threadId: ref.threadId, role: "user", text, createdAt: new Date(now).toISOString() });
    assert.equal(h.sends.at(-1).freshContext, true);
    const context = () => h.invoke({ threadId: ref.threadId, runId: messageId, userMessageId: messageId, name: "seszat_turn_context",
      arguments: { sessionState: "fresh" }, signal });
    return { messageId, context };
  };
  const text = "Zostały deski.";
  const { ref, messageId } = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text }, signal, agent);
  const { threadId } = ref;
  threadMessages.push({ id: messageId, threadId, role: "user", text, createdAt: new Date(now).toISOString() });
  const person = (name, args) => h.invoke({ threadId, runId: messageId, userMessageId: messageId, name, arguments: args, signal });
  const firstWork = await askWork("Kiedy raport?");
  await person("seszat_turn_context", { sessionState: "fresh" });
  await assert.rejects(person("say", { text }), /Only an event/);
  await firstWork.context();
  // A check that missed Tet's reply asked for information Tet had already given.
  const reply = "Po ławce zostały dwie deski.";
  const answer = (runId, text) => threadMessages.push({ id: randomUUID(), role: "assistant", threadId, runId, text,
    createdAt: new Date(now).toISOString() });
  answer(messageId, reply);
  answer(firstWork.messageId, "Raport w piątek.");
  // Replaying W1's lost receipt after a Personal event must not send W2 warm into the Personal session.
  const w1 = { commandId: randomUUID(), text: "Co z terminem?" };
  const send = h.home.client.threads.send;
  let accepted;
  h.home.client.threads.send = async (id, payload) => {
    if (payload.commandId !== w1.commandId) return send(id, payload);
    if (accepted) return; // Seszat replays the original receipt without queueing W1 again.
    await send(id, payload);
    accepted = payload.messageId;
    throw Error("Lost acknowledgement.");
  };
  await assert.rejects(h.conversation.submit(work.id, "tet", w1, signal, agent), /could not confirm/);
  assert.equal(h.sends.at(-1).freshContext, false);
  await agent.close();
  agent = h.makeAgent();
  const inputs = [];
  h.home.client.rpc = async (_, { prompt }) => {
    inputs.push(JSON.parse(prompt.split("\n").at(-1)));
    return { output: inputs.length === 2 ? { message: "Karmnik?", evidence: [1], repeats: 0, hypothesis: "" }
      : { question: inputs.length === 1 ? "Deski?" : "", historyQuery: "", checkSource: false } };
  };
  const check = () => agent.background.check(signal);
  now += 11 * 60_000;
  await Promise.all([check(), check()]);
  assert.equal(runs.length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM tet_posts").get().n, 3);
  const use = (name, args, run = runs.at(-1)) => h.invoke({ threadId, runId: run.id, event: run.applicationEvent,
    name, arguments: args, signal });
  assert.equal(runs[0].freshContext, true);
  assert.equal((await h.conversation.submit(work.id, "tet", w1, signal, agent)).messageId, accepted);
  const queuedWork = await askWork("A spotkanie?");
  await use("seszat_turn_context", { sessionState: "fresh" });
  await assert.rejects(use("say", { text }, { ...runs[0], id: "another" }), /Unknown Tet run/);
  for (const [name, args] of [["remind", { title: "Gaz" }], ["start_matter", { title: "Test", brief: "Test", environmentId: "home" }],
    ["edit_helper", { action: "propose_delete", name: "journal" }],
    ["edit_guidance", { action: "save" }], ["edit_space", { space: null, name: "Ogród" }], ["move_to_space", { to: "Ogród", thread: { environmentId: "home", threadId: "t" } }]]) await assert.rejects(use(name, args), /cannot authorize/);
  await assert.rejects(use("report_friction", { symptom: "Stary link", impact: "Dłuższe szukanie" }), /only while answering/);
  // The owner approved this helper, so Tet may use it on its own. A repeated check must not append the same note twice.
  const note = { name: "journal", args: { note: "Tarcie" } };
  await assert.rejects(use("call_helper", { ...note, name: "draft" }), /not approved/);
  const nextCheck = "2026-12-18T22:30:00Z";
  await use("defer", { reason: "Później", nextCheck });
  await assert.rejects(use("say", { text }), /no longer active/);
  runs[0].status = "completed";
  await queuedWork.context();
  now = Date.parse(nextCheck);
  await check();
  assert.equal(agent.background.nextTimer(), Date.parse("2026-12-19T06:00:00Z"));
  assert.equal(runs.length, 1);
  assert.equal(inputs.length, 2);
  for (const input of inputs) {
    assert.deepEqual(input.conversation.map(m => [m.role, m.text]), [["user", text], ["assistant", reply]]);
  }
  assert.deepEqual(inputs[1].evidence.map(item => item.data.text), [text]);
  now = Date.parse("2026-12-19T06:00:00Z");
  await check();
  assert.equal(runs.length, 2);
  runs[1].status = "failed";
  await agent.close();
  agent = h.makeAgent();
  await check();
  assert.equal(runs.length, 2);
  now += 60_000;
  await check();
  assert.equal(runs.length, 3);
  await use("seszat_turn_context", { sessionState: "fresh" });
  await use("call_helper", note);
  runs[2].status = "completed";
  runs[2].completedAt = new Date(now).toISOString();
  // A message after the event ended cannot interrupt it retroactively.
  now += 1000;
  const laterWork = await askWork("Co z raportem?");
  await laterWork.context();
  now += 11 * 60_000;
  await check();
  assert.equal(db.prepare("SELECT status FROM tet_events WHERE eventId=?").get(runs[2].applicationEvent.eventId).status, "seen");
  assert.equal(runs.length, 4);
  assert.equal(new Set(runs.map(run => run.applicationEvent.eventId)).size, 4);
  await use("seszat_turn_context", { sessionState: "fresh" });
  await use("call_helper", note);
  assert.deepEqual(appended, ["Tarcie"]);
  await assert.rejects(use("say", { text: "Zrób karmnik." }));
  runs[3].status = "completed";
  await check();
  await check();
  assert.equal(runs.length, 4);
  assert.equal(threadMessages.length, 7);
  assert.deepEqual(h.conversation.unreadMessages().map(m => m.eventId), [runs[3].applicationEvent.eventId]);
  const idea = agent.background.ideas.read("personal", threadMessages.at(-1).applicationEvent.eventId);
  assert.equal(idea.status, "told");
  assert.match(idea.message, /Zrób karmnik/);
  const why = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text: "Dlaczego?" }, signal, agent);
  const delta = await h.invoke({ threadId, runId: why.messageId, userMessageId: why.messageId, name: "seszat_turn_context",
    arguments: { sessionState: "warm" }, signal });
  assert.doesNotMatch(delta.context, /Zrób karmnik/);
  threadMessages.push({ id: why.messageId, threadId, role: "user", text: "Dlaczego?", createdAt: new Date(now).toISOString() });
  now += 11 * 60_000;
  await check();
  assert.deepEqual(inputs.at(-1).conversation.map(m => [m.role, m.text]),
    [["assistant", threadMessages.at(-2).text], ["user", "Dlaczego?"]]);

  // Answering a Personal question after switching to Praca used to reuse the work session.
  const question = { threadId, runId: runs[3].id, requestId: "choice", type: "user_input_request",
    questions: [{ id: "build", question: "Zrobić karmnik?" }] };
  turnItems.push(question);
  const workTurn = await askWork("Poufne dane raportu");
  await workTurn.context();
  h.home.config.environment.capabilities.freshContextOnAnswer = true;
  const id = "async-answer:choice";
  h.home.client.threads.respondToRequest = async (_, response) => {
    assert.equal(response.freshContext, true);
    threadMessages.push({ id, threadId, runId: id, role: "user", text: "Zrobić karmnik?\nTak", createdAt: new Date(now).toISOString() });
  };
  await h.conversation.answer(ref, question, { requestId: question.requestId, answers: { build: "Tak" } }, signal, agent, true);
  const choice = await h.invoke({ threadId, runId: id, userMessageId: id, name: "seszat_turn_context",
    arguments: { sessionState: "fresh" }, signal });
  assert.deepEqual(JSON.parse(choice.context).recentConversation.at(-1), { role: "assistant", text: "Zrobić karmnik?" });
  assert.doesNotMatch(choice.context, /Poufne dane raportu/);
  await agent.close();
});

// A model the work host refuses must not leave a matter behind, and a chosen one must reach the launch and the reply.
test("Tet starts a helper on the model the person named", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), starts = [], asked = [];
  const worker = { source: "seszat", environmentId: "work", threadId: "server" };
  const model = { complexity: "complex", fixed: true, pin: { instanceId: "codex", model: "astra" }, name: "Astra" };
  const h = makeHarness(db, {
    work: { list: () => [{ environmentId: "work", ready: true, result: true }], async call(environmentId, action, fields) {
      if (action !== "modelChoices") return { status: "working", runId: "run" };
      asked.push(fields);
      return [{ family: "openai", available: true, name: model.name, pin: model.pin }];
    } },
    call(method, space, args) { starts.push(args); h.lib.assign(worker, space); return { ref: worker, messageId: "brief" }; },
  });
  const agent = h.makeAgent();
  t.after(() => agent.close());
  const { messageId, ref } = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text: "Na Codexie" }, signal, agent);
  const use = (name, args) => h.invoke({ threadId: ref.threadId, runId: messageId, userMessageId: messageId, name, arguments: args, signal });
  await use("seszat_turn_context", { sessionState: "fresh" });
  const work = { environmentId: "work", title: "Raport", brief: "Przygotuj raport" };
  await assert.rejects(use("start_matter", { ...work, family: "google" }), /No google model/);
  assert.equal(agent.background.contactWork(() => true).matters.length, 0);
  const started = await use("start_matter", { ...work, family: "openai", complexity: "complex" });
  assert.equal(started.model, "Astra");
  assert.deepEqual(asked[1], { space: "personal", complexity: "complex" });
  assert.deepEqual(starts.map(args => args.model), [model]);
});

// The host started the helper but its answer got lost. By the time Tet tries again another model is on offer, and the
// person must still hear the name of the one that works.
test("a repeated start names the model the helper runs on", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), starts = [];
  const worker = { source: "seszat", environmentId: "work", threadId: "server" };
  const choice = name => ({ family: "openai", available: true, name, pin: { instanceId: "codex", model: name.toLowerCase() } });
  let choices = [choice("Astra")];
  const h = makeHarness(db, {
    work: { list: () => [{ environmentId: "work", ready: true, result: true }], async call(environmentId, action) {
      if (action === "modelChoices") return choices;
      if (action === "jobs") return [{ ref: worker, messageId: "brief" }];
      return { status: "working", runId: "run" };
    } },
    call(method, space, args) {
      starts.push(args.model.name);
      h.lib.assign(worker, space);
      throw Object.assign(Error("Lost answer."), { status: 503 });
    },
  });
  const agent = h.makeAgent();
  t.after(() => agent.close());
  const { messageId, ref } = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text: "Na Codexie" }, signal, agent);
  const use = (name, args) => h.invoke({ threadId: ref.threadId, runId: messageId, userMessageId: messageId, name, arguments: args, signal });
  await use("seszat_turn_context", { sessionState: "fresh" });
  const start = () => use("start_matter", { environmentId: "work", title: "Raport", brief: "Przygotuj raport", family: "openai" });
  await assert.rejects(start());
  choices = [choice("Borealis")];
  assert.equal((await start()).model, "Astra");
  assert.deepEqual(starts, ["Astra"]);
});

// "Tak" to Tet's question must reach the check together with that question, and a refusal must say why.
test("a short yes to a rule is checked against the question before it", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), checks = [];
  let previous = { role: "assistant", text: "Zapisać zasadę, że odpowiadam po polsku?", streaming: false };
  let output = { allowed: true, reason: "" };
  const h = makeHarness(db);
  const read = h.home.client.threads.readMessageContext;
  h.home.client.threads.readMessageContext = async input => ({ ...await read(input), before: input.before ? [previous] : [] });
  h.home.client.rpc = async (_, { prompt }) => { checks.push(JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1))); return { output }; };
  const agent = h.makeAgent();
  t.after(() => agent.close());
  const save = async name => {
    const { messageId, ref } = await h.conversation.submit("personal", "tet", { commandId: randomUUID(), text: "Tak" }, signal, agent, true);
    const use = (name, args) => h.invoke({ threadId: ref.threadId, runId: messageId, userMessageId: messageId, name, arguments: args, signal });
    await use("seszat_turn_context", { sessionState: "fresh" });
    return use("edit_guidance", { action: "save", kind: "instruction", name, instructions: "Odpowiadaj po polsku." });
  };
  assert.equal((await save("polish")).status, "saved");
  assert.equal(checks[0].message, "Tak");
  assert.equal(checks[0].asked, previous.text);

  // The person's own earlier message is not a question from Tet.
  previous = { role: "user", text: "Pogoda?", streaming: false };
  output = { allowed: false, reason: "The message does not name a rule." };
  const refused = await save("other");
  assert.equal(refused.status, "proposal_required");
  assert.equal(refused.why, output.reason);
  assert.equal(checks[1].asked, undefined);
});
