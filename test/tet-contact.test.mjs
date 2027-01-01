// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createHome } from "../build/seszat/tet/service.mjs";
import { homeGrant, remote, serveRemote } from "../build/seszat/shared/remote.mjs";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { contactPresence, followPresence } from "../build/seszat/tet/presence.mjs";
import { createContactReader } from "../build/seszat/tet/contact.mjs";
import { createConversations } from "../build/seszat/tet/conversations.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

test("reading a report through a paired device updates the other clients' catalog", async t => {
  let changes = 0;
  const home = createHome(":memory:", {
    owner: "local:test", homeEnvironmentId: "test",
    hosts: [{ environmentId: "test", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "fixture" } }],
  }, () => changes++);
  t.after(() => home.close());
  const signal = AbortSignal.timeout(5000);
  const clients = [false, true, true].map(native => homeGrant({
    request: ({ method, spaceId, params }, signal) => home.call(method, spaceId, params, signal, true),
  }, native));
  const unread = async client => (await client.request({ method: "catalog", spaceId: "personal" }, signal)).unreadEvents;
  home.db.exec("INSERT INTO tet_contact VALUES (1,'tet')");
  const contact = createConversations(home.db, { home, changed: () => changes++ });
  const eventId = "daily-report/2027-01-01";
  contact.deliveredMessage("tet", eventId);
  const [web, desktop, phone] = clients;
  const [report] = await unread(web);
  assert.equal(report.eventId, eventId);
  assert.deepEqual(await unread(desktop), [report]);
  const before = changes;
  await phone.request({ method: "readNotification", spaceId: report.spaceId, params: { id: report.id } }, signal);
  assert.ok(changes > before);
  assert.deepEqual(await unread(web), []);
  assert.deepEqual(await unread(desktop), []);
});

test("a paired device retries the failed file in Tet, after checking the current message again", async () => {
  const threadId = "contact", operationId = "operation-one", space = { id: "personal" };
  const ref = { source: "seszat", threadId, environmentId: "home" };
  const delivery = { operationId, state: "failed", reason: "access" };
  const message = { threadId, id: "msg", role: "user", createdBy: "user", createdAt: "2026-01-01T00:00:00Z",
    text: "Files", attachments: [{ type: "file", name: "one.pdf", mimeType: "application/pdf", sizeBytes: 2, id: "one", delivery }] };
  const item = { type: "user_message", threadId, id: "item", messageId: message.id, updatedAt: message.createdAt, status: "completed" };
  const projection = { thread: { id: threadId, modelSelection: { model: "test" } }, messages: [message], runs: [],
    runtimeRequests: [], turnItems: [item], visibleTurnItems: [{ sourceThreadId: threadId, sourceItemId: item.id, visibility: "local", item }] };
  const calls = [];
  const home = { environmentId: ref.environmentId, ready: true, config: { environment: { capabilities: { fileDeliveryRetryVersion: 1 } } },
    client: { threads: { async *subscribe() { yield { state: { projection } }; }, getSnapshot: async () => ({ projection }) },
      rpc: async (method, input) => { calls.push([method, input]); return { ok: true }; } } };
  const read = createContactReader({ home, conversation: { contact: () => ref }, rest: 0 });
  const a = { binary: true, async send(data) { b.onmessage(data); } };
  const b = { binary: true, async send(data) { a.onmessage(data); } };
  serveRemote(a, { tet: { owner: "owner", homeEnvironmentId: "home", async request({ method, params }, signal) {
    try { return { status: 200, data: { value: await read(method, space, params, signal) } }; }
    catch (error) { return { status: error.status ?? 500, data: {} }; }
  } } });
  const { tet } = await remote(b);
  const call = (method, params) => tet.request({ method, spaceId: space.id, params }, AbortSignal.timeout(3000));
  const file = (await call("contact", {})).data.value.messages[0].files[0];
  assert.equal(file.canRetryDelivery, true);
  assert.equal(file.ref.spaceId, space.id);
  const retry = () => call("retryFileDelivery", { ref: file.ref, operationId });
  assert.equal((await retry()).data.value.ok, true);
  delivery.state = "pending";
  assert.equal((await retry()).status, 404);
  assert.deepEqual(calls, [["attachments.retryDelivery", { threadId, operationId }]]);
});

// A paired device can answer one live question, but cannot resolve an approval or a replaced prompt.
test("contact answers keep the original question and attachment binding across the relay", async () => {
  const threadId = "contact", questionId = "choice", requestId = "pending";
  const ref = { source: "seszat", environmentId: "home", threadId };
  const space = { id: "personal" };
  const lib = { spaceOf: () => space.id, spaces: () => [space] };
  const request = { id: requestId, kind: "user_input", status: "pending", responseCapability: { type: "message" } };
  const projection = {
    thread: { id: threadId, title: "Tet", modelSelection: { model: "test" } }, runs: [], messages: [], visibleTurnItems: [],
    runtimeRequests: [request, { ...request, id: "approval", kind: "command", responseCapability: { type: "live" } }],
    turnItems: [
      { threadId, type: "user_input_request", requestId, questions: [{ id: questionId,
        question: "Który kolor?", options: [{ label: "Niebieski" }, { label: "Zielony" }] }] },
      { threadId, type: "approval_request", requestId: "approval", requestKind: "command" },
    ],
  };
  const replies = [], bytes = [];
  const gate = Promise.withResolvers(), uploading = Promise.withResolvers();
  const url = "https://synthetic.invalid";
  const home = { environmentId: "home", ready: true, url,
    async fetch(_, init) {
      uploading.resolve();
      bytes.push(await new Response(init.body).text());
      await gate.promise;
      return new Response(null, { status: 204 });
    },
    client: { httpBaseUrl: url,
      rpc: async () => ({ attachmentId: "pending-test", relativeUrl: "/api/attachments/upload/a.b" }),
      threads: {
        async *subscribe() { yield { state: { projection } }; },
        getSnapshot: async () => ({ projection }),
        dismissUserInput(id, requestId) { replies.push({ id, requestId }); request.status = "resolved"; },
        respondToRequest(id, response) { replies.push({ id, response }); request.status = "resolved"; },
      } },
  };
  const read = createContactReader({ home, lib, conversation: { contact: () => ref,
    answer: (ref, question, response) => home.client.threads.respondToRequest(ref.threadId, response) } });
  const a = { binary: true, async send(data) { b.onmessage(data); } };
  const b = { binary: true, async send(data) { a.onmessage(data); }, sendBinary: (id, data) => a.onbinary(id, data) };
  serveRemote(a, { tet: { owner: "owner", homeEnvironmentId: "home", async request({ method, params }, signal) {
    try { return { status: 200, data: { value: await read(method, space, params, signal) } }; }
    catch (error) { return { status: error.status ?? 500, data: {} }; }
  } } });
  const { tet } = await remote(b);
  const signal = AbortSignal.timeout(5000);
  const call = (params, method = "respondTet") => tet.request({ method, spaceId: space.id, params }, signal);
  projection.thread.applicationAgent = { agentId: "tet" };
  const run = { id: "reply", threadId, status: "running" };
  projection.runs.push(run);
  projection.turnItems.push({ threadId, runId: run.id, type: "web_search", status: "running" });
  assert.equal((await call({}, "contact")).data.value.activity, "web_search");
  run.status = "completed";
  const { requests, activity } = (await call({}, "contact")).data.value;
  assert.equal(activity, undefined);
  assert.deepEqual(requests.map(r => [r.id, r.dismissible]), [[requestId, true]]);
  const label = requests[0].questions[0].options[0].label;
  const params = { requestId, targetThreadId: threadId, answers: { choice: label } };
  assert.equal((await call({ ...params, targetThreadId: "other" })).status, 409);
  assert.equal((await call({ ...params, requestId: "approval" })).status, 409);
  assert.equal((await call({ ...params, decision: "accept" })).status, 403);
  for (const method of ["getGuidance", "startWork", "continueArchive", "steerWork"]) {
    assert.equal((await call({}, method)).status, 403);
  }
  const file = { name: "answer.txt", mime: "text/plain", base64: Buffer.from("blue").toString("base64") };
  const submit = () => call({ ...params, files: [file], questionIds: [questionId] });
  const first = submit();
  await uploading.promise;
  assert.equal((await call(params)).status, 409);
  request.status = "resolved";
  gate.resolve();
  assert.equal((await first).status, 409);
  assert.equal(replies.length, 0);
  request.status = "pending";
  assert.equal((await submit()).status, 200);
  assert.equal((await call(params)).status, 409);
  assert.deepEqual(bytes, ["blue", "blue"]);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, threadId);
  assert.deepEqual(replies[0].response.answers, { choice: "Niebieski" });
  assert.equal(replies[0].response.attachmentsByQuestionId.choice[0].id, "pending-test");
  request.status = "pending";
  const dismiss = { requestId, targetThreadId: threadId, dismiss: true };
  request.responseCapability.type = "live";
  assert.equal((await call(dismiss)).status, 409);
  request.responseCapability.type = "message";
  assert.equal((await call(dismiss)).status, 200);
  assert.deepEqual(replies[1], { id: threadId, requestId });
});

test("closing a web workspace during a catalog read does not keep Tet alive with retries", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = workspace({ hosts: new Map(), emit() {} });
  let reads = 0;
  app.setHome({ remote: true, async request({ method, params }, signal) {
    if (method === "changes" && !params.after) return { status: 200, data: { revision: "first" } };
    if (method === "catalog") reads++;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  } });
  await new Promise(setImmediate);
  t.mock.timers.tick(200);
  assert.equal(reads, 1);
  app.dispose();
  await new Promise(setImmediate);
  t.mock.timers.tick(30_000);
  assert.equal(reads, 1);
});

// Opening Tet in a tab during an unconfirmed send must neither double-submit nor mint a new retry ID.
test("native Tet views share an in-flight send and retry the same command", async t => {
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const sent = [], started = Promise.withResolvers(), response = Promise.withResolvers();
  const app = workspace({ hosts: new Map(), native() {}, emit() {} });
  t.after(() => app.dispose());
  app.setHome({ remote: true, async request({ method, params }) {
    const ok = value => ({ status: 200, data: { value } });
    if (method === "catalog") return ok({ owner: "owner", homeEnvironmentId: "home", available: true,
      contact: ref, spaces: [{ id: "personal" }], assignments: [] });
    if (method === "panel") return ok({ notifications: [] });
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "contact" && !params.after) return ok({ version: "one", ref, requests: [], messages: [] });
    if (method === "sendTet") {
      sent.push(params.commandId);
      started.resolve();
      return sent.length === 1 ? response.promise : ok({ ref });
    }
    return new Promise(() => {});
  } });
  const open = id => app.open({ id, mode: "tet", environmentId: "home" });
  const send = id => app.call(id, "send", { text: "hello" });
  await open("popover");
  await new Promise(setImmediate);
  const first = send("popover");
  await started.promise;
  await open("tab");
  await new Promise(setImmediate);
  await assert.rejects(send("tab"), /cannot send now/);
  response.resolve({ status: 503, data: {} });
  await assert.rejects(first);
  await send("tab");
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
});

// A dropped work read must not leave the contact waiting forever for an unrelated chat update.
test("an unchanged Tet conversation retries missing job metadata until the view closes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const catalog = { owner: "owner", homeEnvironmentId: "home", available: true, tetQuestions: true,
    contact: ref, spaces: [{ id: "personal" }], assignments: [] };
  let calls = 0, state;
  const worker = { environmentId: "work", ready: true, threads: new Map() };
  const app = workspace({ native: true, hosts: new Map([["work", worker]]), emit(type, data) { if (type === "view") state = data.update.state; } });
  t.after(() => app.dispose());
  app.setHome({ remote: true, async request({ method, params }) {
    const ok = value => ({ status: 200, data: { value } });
    if (method === "catalog") return ok(catalog);
    if (method === "panel") return ok({ notifications: [] });
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "contact" && !params.after) return ok({ version: "one", ref, requests: [],
      messages: [{ ref, eventId: "result", files: [] }] });
    if (method === "contactWork" && params.eventIds.length) {
      if (++calls !== 2) return { status: 503, data: {} };
      return ok({ matters: [{ id: "color", title: "Report" }], jobThreads: [{ environmentId: "work", threadId: "job" }], files: [{ eventId: "result", id: "job-1" }] });
    }
    return new Promise(() => {});
  } });
  const open = async () => {
    await app.open({ id: "v", mode: "tet", environmentId: "home" });
    await new Promise(setImmediate);
  };
  await open();
  assert.equal(calls, 1);
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.deepEqual(state.requests, []);
  assert.equal(state.matters[0].title, "Report");
  assert.equal(state.messages[0].files[0].id, "job-1");
  // A page revealed after the contact loads must follow its own host grant.
  const row = { id: "job", tabs: [{ kind: "preview", tabId: "page" }, { kind: "device" }] };
  worker.threads.set("job", row);
  app.changed(worker, [row]);
  assert.deepEqual(state.threadTabs, [{ kind: "preview", tabId: "page", job: { environmentId: "work", threadId: "job" } }]);
  worker.denied = true;
  app.changed(worker);
  assert.equal(state.threadTabs, undefined);
  await open();
  app.close("v");
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(calls, 3);
});

// Opening Tet from another Space must reuse the one conversation and still deliver a Space B reminder into it.
test("Tet uses one conversation across Spaces while keeping each reminder's Space", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const threads = new Map();
  const messages = new Map();
  const notifications = [];
  let invoke;
  const home = {
    environmentId: "home", ready: true, generation: 1,
    model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true, threadModelRouting: true } } },
    client: {
      rpc: () => assert.fail("A reminder must not call a second model"),
      applicationAgents: {
        register(_options, callback) {
          invoke = callback;
          return {
            bind() {},
            notify(threadId, event) { notifications.push({ threadId, ...event }); },
            close() {},
          };
        },
      },
      threads: {
        list: async () => [...threads.values()],
        get: async threadId => ({ thread: threads.get(threadId), runs: [] }),
        getSnapshot: async threadId => ({ projection: { thread: threads.get(threadId), messages: [], runs: [], runtimeRequests: [] } }),
        async create({ threadId, title, initialMessage }) {
          threads.set(threadId, { id: threadId, title, modelSelection: { model: "test" } });
          if (initialMessage) {
            messages.set(initialMessage.messageId, { threadId, messageId: initialMessage.messageId,
              runId: initialMessage.messageId, role: "user", text: initialMessage.text, createdAt: new Date().toISOString() });
          }
        },
        async send(threadId, { messageId, text, delivery }) {
          assert.equal(delivery, "queue");
          messages.set(messageId, { threadId, messageId, runId: messageId, role: "user", text, createdAt: new Date().toISOString() });
        },
        async readMessageContext({ threadId, messageId, before }) {
          assert.ok(!messageId.startsWith("async-answer:"));
          // The engine refuses to return more than ten earlier messages at a time.
          if (before > 10) throw new Error("Invalid request.");
          const target = messages.get(messageId);
          return { thread: threads.get(threadId), target, before: [] };
        },
        async *subscribe(threadId) {
          yield { state: { projection: { thread: threads.get(threadId), runs: [], messages: [], visibleTurnItems: [],
            runtimeRequests: [], turnItems: [] } } };
        },
      },
    },
  };
  const hosts = new Map([["home", home]]);
  const lib = createLibrary(db);
  const workshop = lib.createSpace({ name: "Workshop", seesOthers: false, visibleToOthers: false });
  const catalog = createCatalog(lib, hosts);
  const conversation = createConversations(db, { lib, catalog, hosts, home, memory: {}, changed() {} });
  const starts = [];
  const table = lib.createProject({ name: "Stół", parentId: workshop.id });
  const memory = { async history(space, terms) {
    const ref = { source: "seszat", environmentId: "home", threadId: "bench", messageId: "words" };
    return { passages: space === workshop.id && terms.includes("lathe") ?
      [{ ref, match: true, role: "user", author: "You", title: "Bench", text: "The lathe takes ISO 68 oil.", createdAt: new Date().toISOString() }] : [] };
  } };
  const assistant = createAssistant(db, { home, hosts, lib, catalog, conversation, memory,
    work: { list: () => [{ environmentId: "laptop", ready: true, result: true }], taskHost: () => "laptop" },
    config: {}, changed() {}, call(method, space, params) {
      starts.push({ method, space, params });
      return { ref: { source: "seszat", environmentId: "laptop", threadId: "job" }, messageId: "work" };
    } });
  assistant.attach({ feeds: [], list: async () => [], updateWake: async () => new Date(Date.now() + 60_000).toISOString() });
  t.after(() => assistant.close());
  const read = createContactReader({ home, lib, conversation, assistant });

  const first = await conversation.submit("personal", "tet", { commandId: randomUUID(), text: "Hello" }, signal, assistant);
  const tool = (id, name, args = {}) => invoke({ threadId: first.ref.threadId, runId: messages.get(id).runId,
    userMessageId: id, name, arguments: args, signal });
  await assert.rejects(tool(first.messageId, "home"), /Unknown Tet run/);
  await tool(first.messageId, "seszat_turn_context");
  const second = await conversation.submit(workshop.id, "tet", { commandId: randomUUID(), text: "Przypomnij mi jutro o 8" }, signal, assistant);
  // A queued correction must stop the earlier action, without blocking the next turn.
  await assert.rejects(tool(first.messageId, "remind", { title: "Too early", at: new Date().toISOString() }), /newer message/);
  assert.match(JSON.parse((await tool(second.messageId, "seszat_turn_context")).context).followUp, /both/);
  assert.equal(second.ref.threadId, first.ref.threadId);
  assert.equal(conversation.history(workshop.id, {}).live.threadId, first.ref.threadId);
  assert.equal((await read("contact", workshop, {}, signal)).ref.threadId, first.ref.threadId);

  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(8, 0, 0, 0);
  const created = await tool(second.messageId, "remind", { title: "Check lathe", at: tomorrow.toISOString() });
  assert.equal(created.at, tomorrow.toISOString());
  assert.equal(assistant.background.list(workshop.id)[0].id, created.id);
  assert.equal(assistant.background.list("personal").length, 0);
  db.prepare("UPDATE tet_matters SET nextCheck = 0 WHERE id = ?").run(created.id);
  await assistant.background.check(signal);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].threadId, first.ref.threadId);
  assert.equal(notifications[0].text, "Check lathe");

  // Only the registered next turn can move the card after it leaves the active list.
  const reply = await conversation.submit(workshop.id, "tet", { commandId: randomUUID(), text: "Przełóż na jutro" }, signal, assistant);
  await assert.rejects(tool(second.messageId, "read_file", { name: "umowa.pdf" }), /No attachment named/);
  const nextDay = new Date(tomorrow);
  nextDay.setDate(nextDay.getDate() + 1);
  const postpone = { eventId: notifications[0].eventId, at: nextDay.toISOString() };
  await assert.rejects(tool(second.messageId, "postpone_reminder", postpone), /newer message/);
  await assert.rejects(tool(reply.messageId, "postpone_reminder", postpone), /Unknown Tet run/);
  await tool(reply.messageId, "seszat_turn_context");
  const moved = await tool(reply.messageId, "postpone_reminder", postpone);
  assert.equal(moved.id, created.id);
  assert.equal(moved.at, postpone.at);
  assert.equal(moved.title, "Check lathe");

  const secondReminder = await tool(reply.messageId, "remind",
    { title: "Oil spindle", at: new Date(Date.now() + 2000).toISOString() });
  const service = await tool(reply.messageId, "remind", { title: "Service", task: "Order the oil.", lookups: ["Which oil does the lathe take?"],
    repeat: { days: [1, 2, 3, 4, 5, 6, 7], time: "08:00", timeZone: "Europe/Warsaw" } });

  // Answering a choice from another Space starts work in the question's original Space.
  const threadId = first.ref.threadId;
  const requestId = "choose";
  home.client.threads.getSnapshot = () => ({ projection: { thread: threads.get(threadId), runs: [],
    messages: [...messages.values()].map(row => ({ ...row, id: row.messageId })),
    runtimeRequests: [{ id: requestId, kind: "user_input", status: "pending", responseCapability: { type: "message" } }],
    turnItems: [{ type: "user_input_request", requestId, threadId, runId: reply.messageId,
      questions: [{ id: "task", question: "Zacząć?", options: [{ label: "Tak" }] }] }] } });
  const answer = "async-answer:" + requestId;
  home.client.threads.respondToRequest = async () => {
    messages.set(answer, { threadId, messageId: answer, runId: "choice", role: "user", text: "Zacząć?\nTak", createdAt: new Date() });
    await tool(answer, "seszat_turn_context");
    await assert.rejects(tool(answer, "start_matter", { environmentId: "laptop", title: "Raport", brief: "Przygotuj raport", project: "Szopa" }), /No such project/);
    await tool(answer, "start_matter", { environmentId: "laptop", title: "Raport", brief: "Przygotuj raport", project: "stół" });
  };
  await read("respondTet", { id: "personal" }, { targetThreadId: threadId, requestId, answers: { task: "Tak" } }, signal, true);
  assert.deepEqual(starts.map(({ method, space, params }) => [method, space, params.projectId]), [["startWork", workshop.id, table.id]]);
  assert.equal(db.prepare("SELECT kind FROM tet_runs WHERE runId='choice'").get().kind, "answer");

  // Filing a Space away must not silence a reminder agreed there.
  lib.updateSpace(workshop.id, { archived: true });
  db.prepare("UPDATE tet_matters SET nextCheck = 0 WHERE id = ?").run(secondReminder.id);
  await assistant.background.check(signal);
  assert.deepEqual(notifications.map(row => row.text), ["Check lathe", "Oil spindle"]);

  // “Do it now” there tells the helper what the person said before, as in any other Space.
  lib.assign({ source: "seszat", environmentId: "home", threadId: "bench" }, workshop.id);
  starts.length = 0;
  await assistant.background.manage(workshop.id, service.id, "run");
  await assistant.background.check(signal);
  assert.equal(starts[0].space, workshop.id);
  assert.match(starts[0].params.text, /Order the oil\.[^]*The lathe takes ISO 68 oil\./);
});

// Upgrading a database with two per-Space contacts must keep Personal, leave the other thread in its Space and deliver pending reminders into the one conversation.
test("migrating two per-Space contacts keeps Personal and delivers pending reminders into it", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const lib = createLibrary(db);
  const workshop = lib.createSpace({ name: "Workshop" });
  const personalRef = { source: "seszat", environmentId: "home", threadId: "tet-personal" };
  const workshopRef = { source: "seszat", environmentId: "home", threadId: "tet-workshop" };
  lib.assign(personalRef, "personal");
  lib.assign(workshopRef, workshop.id);
  db.exec(`
    CREATE TABLE tet_contacts (spaceId TEXT PRIMARY KEY, threadId TEXT UNIQUE);
    CREATE TABLE tet_posts (commandId TEXT PRIMARY KEY, spaceId TEXT, kind TEXT, threadId TEXT, messageId TEXT, delivered INTEGER DEFAULT 0);
    CREATE TABLE tet_matters (id TEXT PRIMARY KEY, spaceId TEXT, kind TEXT, origin TEXT, data TEXT, status TEXT, nextCheck INTEGER, revision INTEGER DEFAULT 0, checkpoint TEXT, risk TEXT);
    CREATE TABLE tet_watches (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, ref TEXT NOT NULL, feedId TEXT NOT NULL, agreement TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, knownIds TEXT NOT NULL, evidence TEXT NOT NULL, lastCheckedAt TEXT NOT NULL, risk TEXT, helperVersion TEXT, release TEXT, readAt TEXT, scheduled INTEGER NOT NULL DEFAULT 1, delivery TEXT);
  `);
  db.prepare("INSERT INTO tet_contacts VALUES (?, ?)").run("personal", personalRef.threadId);
  db.prepare("INSERT INTO tet_contacts VALUES (?, ?)").run(workshop.id, workshopRef.threadId);
  db.prepare("INSERT INTO tet_posts VALUES (?, ?, 'tet', ?, 'msg-1', 1)").run(randomUUID(), workshop.id, workshopRef.threadId);
  const origin = { ...workshopRef, messageId: "msg-1" };
  db.prepare("INSERT INTO tet_matters(id, spaceId, kind, origin, data, status, nextCheck) VALUES ('rem-1', ?, 'reminder', ?, ?, 'active', 0)")
    .run(workshop.id, JSON.stringify(origin), JSON.stringify({ title: "Order belt", at: new Date(0).toISOString() }));
  db.prepare("INSERT INTO tet_watches(id, spaceId, ref, feedId, agreement, status, knownIds, evidence, lastCheckedAt, delivery) VALUES ('watch-1', ?, ?, 'feed', 'Ping me', 'active', '[]', 'ev', '2026-01-01T00:00:00Z', ?)")
    .run(workshop.id, JSON.stringify(origin), JSON.stringify({ destination: workshopRef, feedKey: "k" }));

  const notifications = [];
  const threads = new Map([
    [personalRef.threadId, { id: personalRef.threadId, title: "Tet" }],
    [workshopRef.threadId, { id: workshopRef.threadId, title: "Tet · Workshop" }],
  ]);
  const home = {
    environmentId: "home", ready: true, generation: 1,
    client: {
      applicationAgents: {
        register: () => ({ bind() {}, notify(threadId, event) { notifications.push({ threadId, ...event }); }, close() {} }),
      },
      threads: {
        list: async () => [...threads.values()],
        readMessageContext: async ({ threadId, messageId }) => ({
          thread: threads.get(threadId),
          target: { messageId, role: "user", text: "Order belt", createdAt: new Date().toISOString() },
        }),
      },
    },
  };
  const hosts = new Map([["home", home]]);
  const catalog = createCatalog(lib, hosts);
  const start = () => {
    const conversation = createConversations(db, { lib, catalog, hosts, home, memory: {}, changed() {} });
    const assistant = createAssistant(db, { home, hosts, lib, catalog, conversation, memory: {}, work: { list: () => [] },
      config: {}, changed() {}, call: () => {}, control: () => {} });
    assistant.attach({ feeds: [], list: async () => [], updateWake: async () => new Date(Date.now() + 60_000).toISOString() });
    return { conversation, assistant };
  };
  const first = start();
  await first.assistant.close();
  // Restarting against the upgraded database must be idempotent.
  const { conversation, assistant } = start();
  t.after(() => assistant.close());

  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tet_contacts'").get(), undefined);
  assert.deepEqual(conversation.contact(), personalRef);
  assert.equal(conversation.isContact(personalRef), true);
  assert.equal(conversation.isContact(workshopRef), false);
  assert.equal(lib.spaceOf(workshopRef), workshop.id);
  assert.equal(lib.canRead(workshop.id, workshopRef), true);
  assert.deepEqual(JSON.parse(db.prepare("SELECT delivery FROM tet_watches WHERE id='watch-1'").get().delivery).destination, personalRef);

  await assistant.background.check(signal);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].threadId, personalRef.threadId);
  assert.equal(notifications[0].text, "Order belt");
  assert.match(notifications[0].eventId, /^reminder\/rem-1\//);
  assert.equal(assistant.background.list(workshop.id).length, 0);

  // A second device sees the same list after restart. A late read or delivery retry cannot affect the next report.
  const day = "daily-report/2026-12-31", next = "daily-report/2027-01-01";
  await assistant.deliver("personal", day, "Yesterday", signal);
  await assistant.deliver("personal", "sent-ask:123", "Sent", signal);
  await assistant.deliver("personal", next, "Today", signal);
  const other = createConversations(db, { home, changed() {} });
  assert.deepEqual(other.unreadMessages().map(m => m.eventId), [notifications[0].eventId, day, next]);
  other.readMessage(day);
  other.readMessage(day);
  await assistant.deliver("personal", day, "Yesterday", signal);
  // The earlier reminder may be outside the first page when the person opens Tet.
  assert.deepEqual(conversation.unreadMessages(), [{ id: "message:" + next, spaceId: "personal", eventId: next, message: true }]);
  other.readMessage(next);
  assert.deepEqual(conversation.unreadMessages(), []);

  // Without a Personal contact, migration keeps the oldest contact thread and moves it to Personal.
  using noPersonal = new DatabaseSync(":memory:");
  const otherLib = createLibrary(noPersonal);
  const alpha = otherLib.createSpace({ name: "Alpha" });
  const beta = otherLib.createSpace({ name: "Beta" });
  otherLib.assign({ source: "seszat", environmentId: "home", threadId: "oldest" }, alpha.id);
  otherLib.assign({ source: "seszat", environmentId: "home", threadId: "newer" }, beta.id);
  noPersonal.exec("CREATE TABLE tet_contacts (spaceId TEXT PRIMARY KEY, threadId TEXT UNIQUE)");
  noPersonal.prepare("INSERT INTO tet_contacts VALUES (?, 'oldest')").run(alpha.id);
  noPersonal.prepare("INSERT INTO tet_contacts VALUES (?, 'newer')").run(beta.id);
  const migrated = createConversations(noPersonal, { lib: otherLib, catalog: {}, hosts, home, memory: {}, changed() {} });
  assert.equal(migrated.contact().threadId, "oldest");
  assert.equal(otherLib.spaceOf({ source: "seszat", environmentId: "home", threadId: "oldest" }), "personal");
  assert.equal(otherLib.spaceOf({ source: "seszat", environmentId: "home", threadId: "newer" }), beta.id);
});

// A silent background check must not make Tet look busy, and a tool must not leave its topic behind when it ends.
test("the avatar shows only what Tet's own turn is doing", () => {
  const thread = { id: "tet" };
  const run = { id: "run", threadId: "tet", status: "running" };
  const tool = (toolName, input, status = "running") => ({ type: "dynamic_tool", threadId: "tet", runId: "run", status, toolName, input });
  const show = (runs, ...turnItems) => contactPresence({ thread, runs, turnItems });
  assert.deepEqual(show([{ ...run, applicationEvent: { eventId: "check" } }]), { running: false });
  assert.deepEqual(show([run], tool("ask_memory", {}, "completed")), { running: true, topic: undefined });
  assert.equal(show([run], tool("ask_memory", {})).topic, "🧠");
  assert.equal(show([run], tool("read_integration", { integration: "work", tool: "list_events" })).topic, "📅");
  assert.deepEqual(show([{ ...run, status: "failed" }], tool("ask_memory", {})), { running: false, failed: "run" });
});

// A question asked while the turn streams changed nothing in this value, so no client read the catalog until something else did.
test("a question and its answer are announced at once, also during a stream of changes", async t => {
  const thread = { id: "tet" }, seen = [];
  const requests = [[], ["pending"], ["pending"], ["resolved"], ["resolved"]];
  const home = { ready: true, generation: 1, capabilities: {}, client: { threads: { async *subscribe(_, { signal }) {
    for (const [index, statuses] of requests.entries()) {
      yield { state: { projection: { thread, turnItems: [{ type: "web_search", threadId: "tet", runId: "run", status: index % 2 ? "running" : "completed" }],
        runs: [{ id: "run", threadId: "tet", status: "running" }], runtimeRequests: statuses.map(status => ({ status })) } } };
    }
    await new Promise(resolve => signal.addEventListener("abort", resolve));
  } } } };
  const presence = followPresence({ home, contact: () => ({ threadId: "tet" }), settle: 60_000,
    onChange: () => seen.push(!!presence.value.waiting) });
  t.after(() => presence.close());
  presence.sync();
  for (let i = 0; i < 50 && seen.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(seen, [true, false]);
});

// Every open client started a subscription, with a whole snapshot of the conversation, every 20 seconds.
test("clients waiting for Tet's next change share one subscription, which ends some time after them", async t => {
  const thread = { id: "tet", title: "Tet", modelSelection: { model: "gpt-5" } };
  const state = title => ({ projection: { thread: { ...thread, title }, messages: [], runs: [], turnItems: [], visibleTurnItems: [], runtimeRequests: [] } });
  const opened = [];
  let failure;
  const home = { ready: true, generation: 1, environmentId: "home", client: { threads: { async *subscribe(_, { signal }) {
    const feed = { signal, show: Promise.withResolvers() };
    opened.push(feed);
    signal.addEventListener("abort", () => feed.show.resolve(), { once: true });
    let next = "first";
    while (!signal.aborted) {
      if (failure) throw failure;
      yield { state: state(next) };
      next = await feed.show.promise;
      feed.show = Promise.withResolvers();
    }
  } } } };
  let ref = { environmentId: "home", threadId: "tet" };
  const read = createContactReader({ home, rest: 50, assistant: {}, lib: {}, conversation: { contact: () => ref, hasPost: () => true } });
  const contact = (after, signal = t.signal) => read("contact", { id: "personal" }, { after }, signal);
  const { version, title } = await contact();
  assert.equal(title, "first");
  const waiting = [contact(version), contact(version)];
  const left = new AbortController(), gone = contact(version, left.signal);
  left.abort();
  await assert.rejects(gone);
  opened[0].show.resolve("second");
  const [a, b] = await Promise.all(waiting);
  assert.deepEqual([a.title, b.version, opened.length], ["second", a.version, 1]);
  assert.equal((await contact(version)).version, a.version);
  assert.equal(opened.length, 1);
  await delay(120);
  assert.equal(opened[0].signal.aborted, true);
  // Another connection, and a subscription that failed, start again.
  await contact();
  home.generation = 2;
  assert.equal((await contact()).title, "first");
  assert.deepEqual([opened.length, opened[1].signal.aborted], [3, true]);
  const lost = contact((await contact()).version);
  failure = new Error("lost");
  opened[2].show.resolve("third");
  await assert.rejects(lost, /lost/);
  failure = undefined;
  assert.equal((await contact()).title, "first");
  ref = null;
  assert.equal((await contact()).version, "empty");
});

// Interruption during the first message must never leave Tet permanently unreachable, and retries must deliver once.
test("interrupted first message leaves Tet reachable and handles restart, late commit, notices and edits", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const threads = new Map();
  const messages = new Map();
  const created = [];
  const accepted = new Set();
  const notifications = [];
  let blockRegister = null;
  let failCreateBeforeEngine = false;
  let delayCreateCommit = null;
  const home = {
    environmentId: "home", ready: true, generation: 1,
    model: { async current() {} }, usage: { add() {} },
    config: { environment: { capabilities: { ephemeralGeneration: true, threadModelRouting: true } } },
    client: {
      applicationAgents: {
        async register() {
          if (blockRegister) await blockRegister();
          return { bind() {}, notify(threadId, event) { notifications.push({ threadId, ...event }); }, close() {} };
        },
      },
      threads: {
        list: async () => [...threads.values()],
        get: async threadId => ({ thread: threads.get(threadId), runs: [] }),
        getSnapshot: async threadId => {
          const thread = threads.get(threadId);
          if (!thread) throw new Error("Thread not found.");
          return { projection: { thread, messages: [], runs: [], runtimeRequests: [] } };
        },
        async create(input) {
          if (failCreateBeforeEngine) throw new Error("Socket closed before engine received launch.");
          const commit = () => {
            const { threadId, commandId, title, initialMessage } = input;
            if (!accepted.has(commandId)) {
              accepted.add(commandId);
              created.push(input);
              threads.set(threadId, { id: threadId, title, modelSelection: { model: "test" } });
              if (initialMessage) {
                messages.set(initialMessage.messageId, { threadId, messageId: initialMessage.messageId,
                  runId: initialMessage.messageId, role: "user", text: initialMessage.text, createdAt: new Date().toISOString() });
              }
            }
          };
          if (delayCreateCommit) {
            delayCreateCommit(commit);
            throw new Error("Connection closed while engine was committing launch.");
          }
          commit();
        },
        async send(threadId, input) {
          if (!accepted.has(input.commandId)) {
            accepted.add(input.commandId);
            messages.set(input.messageId, { threadId, messageId: input.messageId,
              runId: input.messageId, role: "user", text: input.text, createdAt: new Date().toISOString() });
          }
        },
        async readMessageContext({ threadId, messageId }) {
          const thread = threads.get(threadId);
          const target = messages.get(messageId);
          if (!thread || !target) throw Object.assign(new Error("Not found"), { _tag: "SeszatMessageNotFoundError" });
          return { thread, target, before: [] };
        },
        async *subscribe(threadId) {
          const thread = threads.get(threadId);
          if (!thread) throw new Error("Thread not found.");
          const list = [...messages.values()].filter(m => m.threadId === threadId).map(m => ({ ...m, id: m.messageId }));
          yield { state: { projection: { thread, runs: [], messages: list, visibleTurnItems: [],
            runtimeRequests: [], turnItems: [] } } };
        },
      },
    },
  };
  const hosts = new Map([["home", home]]);
  const lib = createLibrary(db);
  const catalog = createCatalog(lib, hosts);
  const start = () => {
    const conversation = createConversations(db, { lib, catalog, hosts, home, memory: {}, changed() {} });
    const assistant = createAssistant(db, { home, hosts, lib, catalog, conversation, memory: {}, work: { list: () => [] },
      config: {}, changed() {}, call: () => {}, control: () => {} });
    assistant.attach({ feeds: [], list: async () => [], updateWake: async () => new Date(Date.now() + 60_000).toISOString() });
    const read = createContactReader({ home, lib, conversation, assistant });
    return { conversation, assistant, read };
  };
  const { conversation, assistant, read } = start();
  t.after(() => assistant.close());

  // 1. Sleep/abort while preparing the very first message (tet_contact saved, delivered=0, engine has no thread).
  const firstCommand = randomUUID();
  const prepared = conversation.prepare("personal", { kind: "tet", commandId: firstCommand });
  const aborted = new AbortController();
  blockRegister = () => { aborted.abort(); };
  await assert.rejects(
    conversation.submit("personal", "tet", { commandId: firstCommand, text: "Hej Tet" }, aborted.signal, assistant),
    { name: "AbortError" },
  );
  blockRegister = null;
  assert.equal(conversation.contact()?.threadId, prepared.ref.threadId);
  assert.equal(await conversation.outcome("personal", { kind: "tet", commandId: firstCommand }, signal), null);
  const emptyView = await read("contact", { id: "personal" }, {}, signal);
  assert.equal(emptyView.ref, null);
  assert.equal(emptyView.version, "empty");

  // 2. Failure at threads.create before the engine creates the thread still leaves Tet reachable after restart.
  const restarted = start();
  t.after(() => restarted.assistant.close());
  failCreateBeforeEngine = true;
  await assert.rejects(
    restarted.conversation.submit("personal", "tet", { commandId: firstCommand, text: "Hej Tet" }, signal, restarted.assistant),
    /Tet could not confirm/,
  );
  failCreateBeforeEngine = false;
  assert.equal(await restarted.conversation.outcome("personal", { kind: "tet", commandId: firstCommand }, signal), null);
  const afterRestartEmpty = await restarted.read("contact", { id: "personal" }, {}, signal);
  assert.equal(afterRestartEmpty.ref, null);
  assert.equal(afterRestartEmpty.version, "empty");

  // 3. A late commit by the engine after contact returned empty appears automatically, confirms outcome, and never opens a second thread.
  let finishLateCommit;
  delayCreateCommit = commit => { finishLateCommit = commit; };
  await assert.rejects(
    restarted.conversation.submit("personal", "tet", { commandId: firstCommand, text: "Hej Tet" }, signal, restarted.assistant),
    /Tet could not confirm/,
  );
  delayCreateCommit = null;
  assert.equal((await restarted.read("contact", { id: "personal" }, {}, signal)).ref, null);
  finishLateCommit();
  const confirmed = await restarted.conversation.outcome("personal", { kind: "tet", commandId: firstCommand }, signal);
  assert.deepEqual(confirmed, { ref: prepared.ref, messageId: prepared.messageId });
  const liveView = await restarted.read("contact", { id: "personal" }, {}, signal);
  assert.equal(liveView.ref.threadId, prepared.ref.threadId);
  assert.equal(liveView.messages.length, 1);
  assert.equal(liveView.messages[0].text, "Hej Tet");
  // Retrying the same commandId delivers nothing extra; an edited retry reuses the same contact thread.
  const retried = await restarted.conversation.submit("personal", "tet", { commandId: firstCommand, text: "Hej Tet" }, signal, restarted.assistant);
  assert.equal(retried.ref.threadId, prepared.ref.threadId);
  assert.equal(created.length, 1);
  assert.equal(messages.size, 1);
  const edited = await restarted.conversation.submit("personal", "tet", { commandId: randomUUID(), text: "Hej Tet (poprawione)" }, signal, restarted.assistant);
  assert.equal(edited.ref.threadId, prepared.ref.threadId);
  assert.equal(created.length, 1);
  assert.equal(messages.size, 2);

  // 4. A background notice delivered before the first message is retried reuses the reserved thread so the retry succeeds.
  using db2 = new DatabaseSync(":memory:");
  const threads2 = new Map();
  const messages2 = new Map();
  const home2 = {
    ...home,
    client: {
      ...home.client,
      threads: {
        ...home.client.threads,
        list: async () => [...threads2.values()],
        get: async threadId => ({ thread: threads2.get(threadId), runs: [] }),
        getSnapshot: async threadId => ({ projection: { thread: threads2.get(threadId), messages: [], runs: [], runtimeRequests: [] } }),
        async create({ threadId, title, initialMessage }) {
          threads2.set(threadId, { id: threadId, title, modelSelection: { model: "test" } });
          if (initialMessage) {
            messages2.set(initialMessage.messageId, { threadId, messageId: initialMessage.messageId,
              runId: initialMessage.messageId, role: "user", text: initialMessage.text, createdAt: new Date().toISOString() });
          }
        },
        async send(threadId, { messageId, text }) {
          messages2.set(messageId, { threadId, messageId, runId: messageId, role: "user", text, createdAt: new Date().toISOString() });
        },
        async readMessageContext({ threadId, messageId }) {
          const thread = threads2.get(threadId);
          const target = messages2.get(messageId);
          if (!thread || !target) throw Object.assign(new Error("Not found"), { _tag: "SeszatMessageNotFoundError" });
          return { thread, target, before: [] };
        },
      },
    },
  };
  const lib2 = createLibrary(db2);
  const hosts2 = new Map([["home", home2]]);
  const conversation2 = createConversations(db2, { lib: lib2, catalog: createCatalog(lib2, hosts2), hosts: hosts2, home: home2, memory: {}, changed() {} });
  const assistant2 = createAssistant(db2, { home: home2, hosts: hosts2, lib: lib2, catalog: createCatalog(lib2, hosts2), conversation: conversation2,
    memory: {}, work: { list: () => [] }, config: {}, changed() {}, call: () => {}, control: () => {} });
  assistant2.attach({ feeds: [], list: async () => [], updateWake: async () => new Date(Date.now() + 60_000).toISOString() });
  t.after(() => assistant2.close());
  const cmd2 = randomUUID();
  const prep2 = conversation2.prepare("personal", { kind: "tet", commandId: cmd2 });
  const abort2 = new AbortController();
  blockRegister = () => { abort2.abort(); };
  await assert.rejects(
    conversation2.submit("personal", "tet", { commandId: cmd2, text: "Pierwsza wiadomość" }, abort2.signal, assistant2),
    { name: "AbortError" },
  );
  blockRegister = null;
  await assistant2.deliver("personal", "update/1", "Nostreka AI updated.", signal);
  assert.equal(threads2.size, 1);
  assert.ok(threads2.has(prep2.ref.threadId));
  const delivered = await conversation2.submit("personal", "tet", { commandId: cmd2, text: "Pierwsza wiadomość" }, signal, assistant2);
  assert.equal(delivered.ref.threadId, prep2.ref.threadId);
  assert.equal(delivered.messageId, prep2.messageId);
  assert.equal(messages2.size, 1);
});
