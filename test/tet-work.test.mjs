// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
// Exercise the native AI package staged by ./build-seszat.sh --package, including its SDK dependencies.
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";

// A correction arriving during review must invalidate the old draft, including after a home restart.
test("only the corrected publication returns, with one status while review is unavailable", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const ref = { source: "seszat", environmentId: "work", threadId: "letter" };
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "request" };
  const runId = "run";
  const events = new Map();
  let now = 0, version = 1, reviews = 0, forwards = 0;
  const hooks = {
    home: { ready: true, config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: { async rpc(method, { prompt }) {
        assert.equal(method, "server.runEphemeral");
        reviews++;
        if (version === 1) {
          await matters.controlJob("home", { ref, runId, text: "Oak 2" }, false, { ...origin, messageId: "fix" });
          version++;
          return { output: { meetsRequirements: true, message: "Old draft" } };
        }
        if (reviews === 2) throw new Error("Offline");
        assert.match(prompt, /The new address is Oak 2/);
        assert.match(prompt, /Use contract D-17/);
        return { output: { meetsRequirements: true, message: "I checked Oak 2." } };
      } } },
    now: () => now, allowBackgroundInference: true, allowed: () => true, jobInSpace: () => true,
    changed() {}, updateWake: () => new Date(now + 60000).toISOString(),
    ownerWords: (_, ref) => ref.messageId === "fix" ? "The new address is Oak 2." : "Draft the letter.",
    recent: () => ({ messages: [{ role: "user", text: "Play some jazz" }], version: "music" }),
    control: () => { forwards++; },
    jobResult: () => ({ status: "completed", runId, answer: "Raw worker report",
      document: { version, messageId: "draft-" + version, attachmentId: "file-" + version, text: "Oak " + version } }),
    async deliver(space, id, message, signal, current) {
      assert.equal(space, "home");
      assert.ok(await current());
      events.set(id, message);
    },
  };
  let matters = createMatters(db, hooks);
  await matters.launch("home", origin, { title: "Letter", brief: "Use contract D-17", commandId: "start" },
    signal, () => ({ ref, messageId: "first" }));
  async function wake() {
    now += 300000;
    await matters.check(signal);
  }
  await wake();
  assert.equal(events.size, 0);
  assert.equal(forwards, 1);
  matters = createMatters(db, hooks);
  await wake();
  assert.equal(events.size, 1);
  assert.ok(matters.list("home")[0].risk);
  await wake();
  await wake();
  assert.equal(events.size, 2);
  const [status, checked] = events.values();
  assert.match(status, /haven't checked/);
  assert.match(checked, /I checked Oak 2/);
  for (const text of events.values()) {
    assert.match(text, /t3-thread:\/\/v2\/work\/letter#draft-2/);
    assert.doesNotMatch(text, /Raw worker report|Old draft/);
  }
  assert.equal(matters.list("home").length, 0);
});

// A worker must get the actual inputs, and a contact must never answer a replaced request or fetch a different run's file.
test("a tools grant carries the brief, exact requests and finished files back to Tet", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const space = "personal", environmentId = "work", commandId = crypto.randomUUID();
  const url = "https://synthetic.invalid", inputs = [], outputs = new Map(), replies = [], events = [];
  let sent, now = 0;
  const server = { onclose() {}, async send(data) { peer.onmessage(data); }, sendBinary: (id, bytes) => peer.onbinary(id, bytes) };
  const peer = { async send(data) { server.onmessage(data); }, sendBinary: (id, bytes) => server.onbinary(id, bytes) };
  const client = {
    httpBaseUrl: url,
    getState: async () => ({ phase: "connected", environmentId, generation: 1 }),
    getDescriptor: async () => ({ environmentId }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }),
    getConfig: async () => ({ environment: { capabilities: { threadModelRouting: true } } }),
    rpc: async (_, { resource }) => resource ? { relativeUrl: "/api/assets/a.b/" + resource.attachmentId + ".bin" } :
      { attachmentId: "pending-" + crypto.randomUUID(), relativeUrl: "/api/attachments/upload/a.b" },
    threads: {
      create: ({ initialMessage }) => { sent = initialMessage; },
      getSnapshot: () => ({ projection }),
      respondToRequest(id, response) { assert.equal(id, threadId); replies.push(response); },
    },
  };
  serveWork(server, ":memory:", "grant", { client, ready: true, environmentId, url,
    person: { subject: "member", expiresAt: new Date(Date.now() + 60000).toISOString() },
    async fetch(path, { body }) {
      if (!body) return new Response(outputs.get(path.split("/").at(-1).slice(0, -4)));
      inputs.push(await new Response(body).text());
      return new Response(null, { status: 204 });
    } });
  t.after(() => server.onclose());
  const call = workClient(peer);
  const { ref, messageId } = await call("prepare", { space, commandId });
  const { threadId } = ref;
  const target = { space, threadId, messageId };
  const files = ["image/png", "application/pdf"].map((mime, i) =>
    ({ name: i ? "bill.pdf" : "photo.png", mime, base64: Buffer.from(mime).toString("base64") }));
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "request" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, ownerWords: () => "Compare and edit", recent: () => ({}),
    jobResult: () => call("result", target),
    respondJob: (_, __, response) => call("answer", { ...target, response }),
    async deliver(_, id, text, signal, current, delivery) { assert.ok(await current()); events.push(delivery); },
  });
  const text = "Compare and edit";
  await matters.launch(space, origin, { title: "Report", commandId, brief: text }, signal,
    () => call("start", { space, commandId, text, requireResult: true, files }));
  assert.equal(matters.contactWork(space, "tet").activeJob, "Report");
  assert.equal(matters.contactWork(space, "other").activeJob, undefined);
  assert.deepEqual(matters.contactWork(space, "tet").jobThreads, [{ environmentId, threadId }]);
  assert.deepEqual(matters.contactWork(space, "other").jobThreads, []);
  assert.match(sent.text, /preview_open with open=true.*Stop before submitting/);
  assert.deepEqual(inputs, files.map(f => f.mime));
  assert.deepEqual(sent.attachments.map(f => f.name), files.map(f => f.name));
  assert.ok(sent.text.includes(messageId) && sent.text.includes(text));
  const run = { threadId, id: "run", ordinal: 1, userMessageId: messageId, status: "completed" };
  const request = { id: "color", kind: "user_input", status: "pending", responseCapability: { type: "message" } };
  const question = { threadId, runId: run.id, requestId: request.id, type: "user_input_request",
    questions: [{ id: "background", question: "Color?" }] };
  const projection = { thread: { id: threadId, ownerSubject: "member", lineage: {}, modelSelection: { model: "test" } },
    runs: [run], runtimeRequests: [request], turnItems: [question], visibleTurnItems: [], messages: [] };
  const check = () => { now += 3000; return matters.check(signal, true); };
  const answer = (card, params) => matters.respond(space, { targetThreadId: "tet", requestId: card.id, ...params }, signal);
  await check();
  const [choice] = matters.contactWork(space, "tet").requests;
  assert.equal(choice.kind, "question");
  assert.deepEqual(matters.contactWork(space, "tet").jobThreads, [{ environmentId, threadId }]);
  const answers = { background: "blue" };
  await answer(choice, { answers });
  request.status = "resolved";
  question.questionAnswer = { requestId: request.id, answers };
  const next = { ...run, id: "next", ordinal: 2, status: "waiting", userMessageId: "async-answer:color" };
  projection.runs.push(next);
  const approval = { threadId, runId: next.id, requestId: "allow", type: "approval_request",
    requestKind: "command", prompt: "Run the converter?" };
  projection.turnItems.push(approval);
  projection.runtimeRequests = [{ id: "allow", kind: "command", status: "pending", responseCapability: { type: "live" } }];
  await check();
  const [card] = matters.contactWork(space, "tet").requests;
  await assert.rejects(answer(card, { decision: "acceptAlways" }), { status: 400 });
  approval.prompt = "Run something else?";
  await assert.rejects(answer(card, { decision: "accept" }), { status: 409 });
  await check();
  await answer(matters.contactWork(space, "tet").requests[0], { decision: "decline" });
  assert.deepEqual(replies.map(r => r.answers ?? r.decision), [answers, "decline"]);
  next.status = "completed";
  projection.runtimeRequests = [];
  const createdAt = new Date().toISOString();
  projection.messages = [{ id: next.userMessageId, threadId, role: "user", text: "Blue", createdAt },
    { id: "summary", threadId, role: "assistant", runId: next.id, text: "Reviewed the sources.", createdAt }];
  for (const [name, mimeType] of [["edit.png", "image/png"], ["letter.pdf", "application/pdf"],
    ["letter.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]]) {
    const id = threadId + "-" + crypto.randomUUID() + (name === "edit.png" ? "" : "-" + name.split(".")[1]);
    const bytes = Buffer.alloc(55000, outputs.size);
    outputs.set(id, bytes);
    const item = { id: name, threadId, runId: next.id, type: "dynamic_tool", status: "completed", updatedAt: createdAt,
      toolName: "mcp__seszat__seszat_attachment_publish", output: { publishedFile: { id, name, mimeType, sizeBytes: bytes.length } } };
    projection.visibleTurnItems.push({ visibility: "local", sourceItemId: name, sourceThreadId: threadId, item });
  }
  await check();
  assert.equal(matters.contactWork(space, "tet").activeJob, undefined);
  const delivery = events.at(-1);
  assert.equal(delivery.files.length, 3);
  assert.equal((await call("result", target)).answer, "Reviewed the sources.");
  for (const { fileId } of delivery.files) {
    const result = await call("file", { ...target, fileId, runId: next.id });
    assert.deepEqual(Buffer.from(result.base64, "base64"), outputs.get(fileId));
  }
  const fileId = delivery.files[0].fileId;
  await assert.rejects(call("file", { ...target, fileId, runId: run.id }), { status: 409 });
  await assert.rejects(call("file", { ...target, fileId, runId: next.id, space: "other" }), { status: 403 });
});
