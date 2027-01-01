// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
// Exercise the native AI package staged by ./build-seszat.sh --package, including its SDK dependencies.
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";
import { createConversations } from "../build/seszat/tet/conversations.mjs";
import { jobRef } from "../build/seszat/shared/file-ref.mjs";
import { presentJobResult, workResult } from "../build/seszat/tet/jobs.mjs";
import { EnvironmentResourceNotFoundError } from "../build/seszat/node_modules/@seszat/contracts/dist/index.js";
import { SeszatHttpError } from "../build/seszat/node_modules/@seszat/sdk/dist/index.js";

function captureWake(matters, wakes, event, claim) {
  if (!claim("tet")) return;
  wakes.push(event);
  return matters.events.respond(event, "tet", "say", { text: "Gotowe." }, () => {});
}

// Tet must be woken once per run by each deterministic trigger, even for a run that ended before the home read it or
// while a write's acknowledgement was late, never for a question on the way to a requested result, never for a run its
// answer continued, never while a stop is pending, and never through a post.
test("a matter wakes Tet for a stale revision, an earlier failed run or a requested result, once each, and never posts", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const space = "personal", wakes = [], report = revision => ({ summary: "Pismo gotowe.", verified: [], notVerified: [], files: [], revision });
  let now = 0, result = { runId: "one", status: "working" }, posts = 0, hold, closing;
  const runs = {}, sent = [], stored = [];
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), storeFiles(_, eventId) { stored.push(eventId); },
    respondJob: () => closing,
    deliver() { posts++; },
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    jobResult: (_, __, ___, at) => at?.runId ? runs[at.runId] : result,
    control(_, action, params) {
      if (action === "stop") throw Object.assign(new Error("The run already ended."), { status: 409 });
      return action === "write" ? (sent.push(params.commandId), hold ?? { runId: "run-" + sent.length }) : null;
    },
  });
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "ask" };
  // The matter carries out a suggestion: its result must reach the idea without Tet, which may only write to the matter.
  const suggested = matters.ideas.open(space, "idea", undefined, { message: "Wypowiedz umowę?", hypothesis: "", conversation: "tet", reason: "conversation", sources: [] });
  matters.ideas.told(suggested.id, suggested.delivery);
  const { id } = await matters.launch(space, origin, { commandId: crypto.randomUUID(), title: "Wypowiedzenie", idea: "idea" }, signal,
    () => ({ ref: { source: "seszat", threadId: "work", environmentId: "worker" }, messageId: "brief" }));
  const check = async () => { now += 60_000; await matters.check(signal, true); await matters.check(signal, true); };
  const tet = (text, more) => matters.write(space, { id, text, commandId: crypto.randomUUID(), ...more }, { ...origin, messageId: text }, signal);
  // An ordinary result reaches Tet only in its next turn's context.
  result = { runId: "one", status: "completed", userMessageId: "brief", report: report(1) };
  await check();
  assert.equal(wakes.length, 0);
  assert.deepEqual(matters.list(space)[0].report, { summary: "Pismo gotowe.", revision: 1 });
  const done = matters.ideas.read(space, suggested.delivery);
  assert.equal(done.status, "resolved");
  assert.deepEqual(done.outcomes.map(({ action, status, note }) => [action, status, note]), [["report", "completed", "Pismo gotowe."]]);
  // A report read while a write may still concern it waits for that write: revision 2 started run-1, which reports revision 1.
  let release;
  hold = new Promise(resolve => release = resolve);
  const late = tet("Adres: Lipowa 8");
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(sent[0]);
  result = { runId: "run-1", status: "completed", userMessageId: sent[0], report: report(1) };
  await check();
  assert.equal(wakes.length, 0);
  hold = undefined;
  release({ runId: "run-1" });
  await late;
  await check();
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /acknowledges revision 1, but revision 2/);
  // A run that failed before the home read it, with a newer turn already running, still wakes Tet once.
  await tet("Dodaj podpis");
  runs["run-2"] = { runId: "run-2", status: "failed", userMessageId: sent[1] };
  const cardFollowUp = crypto.randomUUID();
  await matters.write(space, { id, commandId: cardFollowUp, text: "Jeszcze raz" }, undefined, signal);
  // The thread must credit only Tet's brief and writes, even when both people and Tet used the same route.
  const assignment = { spaceId: space, ref: { environmentId: "worker", threadId: "work" } };
  const other = { spaceId: space, ref: { environmentId: "other", threadId: "work" } };
  matters.labelHelpers([assignment], () => false);
  assert.equal(assignment.helper, undefined);
  assert.equal(assignment.hiddenHelper, true);
  matters.labelHelpers([assignment, other], () => true);
  assert.equal(assignment.helper.matterId, id);
  assert.equal(assignment.helper.added, false);
  assert.deepEqual(assignment.helper.tetMessages, ["brief", sent[0], sent[1]]);
  assert.deepEqual(assignment.helper.replyIds, [cardFollowUp]);
  assert.equal(other.helper, undefined);
  result = { runId: "card", status: "working", userMessageId: cardFollowUp, runs: ["run-2", "card"] };
  await check();
  result = { ...result, status: "completed", report: report(4) };
  await check();
  assert.equal(wakes.length, 2);
  assert.match(wakes[1].text, /turn failed/);
  // The person asked to be told: a question on the way does not spend that, the final result does.
  await tet("Dodaj datę", { tell: true });
  result = { runId: "run-4", status: "completed", userMessageId: sent[3], report: { ...report(5), question: "Która data?" } };
  await check();
  assert.equal(wakes.length, 2);
  await tet("20 grudnia", { answer: true });
  result = { runId: "run-5", status: "completed", userMessageId: sent[4], report: report(6) };
  await check();
  assert.equal(wakes.length, 3);
  assert.match(wakes[2].text, /asked to be told/);
  assert.equal(new Set(wakes.map(wake => wake.eventId)).size, 3);
  // A run that asked and published a draft is continued by its answer: only the answer run delivers, and nothing wakes Tet.
  const question = { kind: "question", dismissible: true, questions: [{ id: "q", question: "Data?" }] };
  const pdf = name => [{ fileId: name, name: name + ".pdf", mime: "application/pdf", size: 1 }];
  await matters.write(space, { id, text: "Przygotuj szkic", commandId: crypto.randomUUID() }, undefined, signal);
  result = { runId: "run-6", status: "waiting", userMessageId: sent[5], request: question };
  await check();
  await tet("22 grudnia", { answers: { q: "22 grudnia" } });
  runs["run-6"] = { runId: "run-6", status: "completed", userMessageId: sent[5], files: pdf("draft") };
  result = { runId: "run-7", status: "completed", userMessageId: sent[6], report: report(8), files: pdf("final"), runs: ["run-7"] };
  await check();
  assert.equal(wakes.length, 3);
  assert.deepEqual(stored.map(eventId => eventId.split("/").at(-1)), ["run-7"]);
  // A Stop whose question closes while the home polls: the run looks finished without a report, yet nothing wakes Tet.
  await tet("Jeszcze jedno");
  result = { runId: "run-8", status: "waiting", userMessageId: sent[7], request: question };
  await check();
  let closed;
  closing = new Promise(resolve => closed = resolve);
  const stop = matters.onCard({ id, spaceId: space, stop: true, commandId: crypto.randomUUID() }, () => true, signal);
  result = { runId: "run-8", status: "completed", userMessageId: sent[7] };
  await check();
  assert.equal(wakes.length, 3);
  closed();
  assert.deepEqual(await stop, { accepted: true });
  await check();
  assert.equal(matters.contactWork(() => true).matters[0].state, "cancelled");
  assert.equal(wakes.length, 3);
  assert.equal(posts, 0);
});

// Two simultaneous adoptions must not create two cards, replay an old result or issue two receipts.
test("an existing thread has one linked matter even when adopted twice", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), space = "personal", wakes = [];
  const ref = { source: "seszat", environmentId: "work", threadId: "plan" };
  let receipts = 0, now = 0;
  let result = { runId: "done", userMessageId: "direct", status: "completed", asked: true, answer: "Old result" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), startEvent: (_, event) => wakes.push(event),
    jobResult: () => result,
    control: (_, action) => action === "write" ? { runId: "next" } : {},
  });
  const adopt = () => matters.adopt(space, { messageId: crypto.randomUUID() }, ref, "Worker", false, signal, () => {
    receipts++;
    return { title: "Plan", agent: "Codex", messageId: null };
  });
  const [first, second] = await Promise.all([adopt(), adopt()]);
  assert.equal(first.id, second.id);
  assert.equal(receipts, 1);
  assert.equal("driver" in first, false);
  assert.equal(matters.contactWork(() => true).matters.length, 1);
  assert.equal(matters.read(space, first.id).runs[0].reportRequired, false);
  assert.equal(matters.threadMatters("work").get("plan").id, first.id);
  assert.equal(matters.contactWork(() => true).matters[0].added, true);
  assert.equal(matters.threadMatters("work").get("plan").added, true);
  assert.equal(wakes.length, 0);

  // Stopping a run must leave its thread reachable through the same receipt, even on a later day.
  result = { runId: "working", status: "working" };
  await adopt();
  await matters.stop(space, { id: first.id }, {}, signal);
  result.status = "cancelled";
  for (let i = 0; i < 2; i++) {
    now += 60000;
    await matters.check(signal, true);
  }
  assert.equal(matters.read(space, first.id).state, "cancelled");
  now += 86400000;
  const again = await adopt();
  assert.equal(again.id, first.id);
  assert.equal("driver" in again, false);
  assert.notEqual(again.status, "cancelled");
  assert.equal(receipts, 1);
  assert.equal((await matters.write(space, { id: again.id, text: "Dalej" }, {}, signal)).accepted, true);
});

// A standing matter that a scheduled review writes to must wake Tet with each report the review asks for, even after a
// week of rest, while the person's own turns and the quiet days in between stay silent.
test("a report another agent asks for in the matter's thread wakes Tet once, even after the matter rested", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const space = "personal", wakes = [], report = revision => ({ summary: "Nowe propozycje.", verified: [], notVerified: [], files: [], revision });
  let now = 0, result = { runId: "one", status: "working" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), storeFiles() {}, deliver() {},
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    jobResult: () => result,
  });
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "ask" };
  const ref = { source: "seszat", threadId: "work", environmentId: "worker" };
  await matters.launch(space, origin, { commandId: crypto.randomUUID(), title: "Dziennik" }, signal, () => ({ ref, messageId: "brief" }));
  const check = async () => { now += 60_000; await matters.check(signal, true); await matters.check(signal, true); };
  result = { runId: "one", status: "completed", userMessageId: "brief", asked: true, report: report(3) };
  await check();
  assert.equal(wakes.length, 0);
  // The person's own turn in the thread asks for no report and wakes nobody.
  result = { runId: "person", status: "completed", userMessageId: "typed", asked: false, inputs: [{ id: "typed", at: now }] };
  await check();
  assert.equal(wakes.length, 0);
  // The matter rests past its week; the review's turn settles and the work host says so.
  now += 8 * 86400_000;
  await check();
  await check();
  assert.equal(matters.contactWork(() => true).matters[0].state, "done");
  result = { runId: "review", status: "completed", userMessageId: "review-message", asked: true, report: report(1) };
  matters.jobSettled(space, ref);
  await check();
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /Another agent asked the helper for this report/);
  assert.doesNotMatch(wakes[0].text, /acknowledges revision/);
  await check();
  assert.equal(wakes.length, 1);
});

// A direct answer to an open question must reach Tet once, without a delayed request for a formal report.
test("direct answers complete a delegation, but new work in the thread stays there", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), wakes = [], sent = [];
  let now = 0;
  const brief = { runId: "one", userMessageId: "brief", status: "waiting",
    request: { kind: "question", dismissible: true, questions: [{ id: "q", question: "Termin?" }] } };
  let result = brief;
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}),
    jobResult: (_, __, ___, at) => at.runId === "one" ? { ...brief, status: "completed", request: undefined } : result,
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    control: (_, action, params) => sent.push(params),
  });
  const { id } = await matters.launch("personal", {}, { commandId: crypto.randomUUID(), title: "Test" }, signal,
    () => ({ ref: { environmentId: "worker", threadId: "work" }, messageId: "brief" }));
  const poll = () => { now += 300000; return matters.check(signal, true); };
  const card = () => matters.contactWork(() => true).matters[0];
  await poll();
  assert.equal(card().state, "question");
  result = { runId: "two", userMessageId: "async-answer:q", continues: "one", status: "working", inputs: [{ id: "async-answer:q" }] };
  await poll();
  result = { ...result, status: "completed", report: { summary: "Na piątek.", question: "Na którą godzinę?", revision: 1 } };
  await poll();
  assert.equal(card().added, false);
  assert.equal(card().replies[0].question, "Na którą godzinę?");
  result = { runId: "time", userMessageId: "typed", inputs: [{ id: "typed" }], status: "completed", answer: "Gotowe na piątek." };
  await poll();
  const delivered = card().replies;
  assert.deepEqual(delivered.map(r => r.text), ["Na piątek.", "Gotowe na piątek."]);
  assert.equal(card().missingReport, false);
  assert.equal(matters.list("personal")[0].report.summary, delivered[1].text);
  result = { runId: "three", userMessageId: "direct", status: "completed", answer: "Private follow-up" };
  await poll();
  await poll();
  assert.equal(card().runId, "three");
  assert.deepEqual(card().replies, delivered);
  assert.deepEqual(wakes, []);
  assert.deepEqual(sent, []);
});

// Only a factual question in a consultation report can go back to the helper through Tet, never a live request or an approval.
test("a consultation can clarify a fact with Tet without answering a pending request", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), writes = [], events = [];
  let now = 100;
  const result = { runId: "one", status: "completed", userMessageId: "brief", inputs: [{ id: "brief" }],
    report: { summary: "Brak zakresu", question: "Który miesiąc?", revision: 1 } };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), jobResult: () => result,
    startEvent(s, event, signal, claim) { if (claim("tet")) events.push(event); },
    control(s, action, params) { writes.push(params); return { runId: "two" }; },
  });
  const { id } = await matters.launch("personal", { messageId: "ask" },
    { commandId: crypto.randomUUID(), title: "Test", consultation: true }, signal,
    () => ({ ref: { environmentId: "worker", threadId: "work" }, messageId: "brief" }));
  now += 60_000;
  await matters.check(signal, true);
  const { eventId } = events[0];
  const answer = () => matters.write("personal", { id, event: eventId, answer: true, text: "Grudzień" }, { messageId: eventId }, signal);
  result.request = { kind: "approval", id: "approval" };
  await assert.rejects(answer(), /Only the person/);
  delete result.request;
  assert.equal((await answer()).accepted, true);
  assert.equal(writes.length, 1);
  assert.match(writes[0].text, /Grudzień$/);
  assert.deepEqual(matters.contactWork(() => true).matters[0].replies, []);
});

// Adding a thread must survive restart without changing its open question, delivering a stale draft or scheduling a retry.
test("Add to chats shares the same thread, leaves its request open and suppresses automatic writes", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), spaceId = "work", seen = [], wakes = [];
  const ref = { source: "seszat", environmentId: "worker", threadId: "job" };
  let now = 0, assigned = true;
  let result = { runId: "one", userMessageId: "brief", status: "waiting", request: { kind: "question", id: "q",
    questions: [{ id: "date", question: "Termin?" }] } };
  const reopen = () => createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: s => assigned && s === spaceId, recent: () => ({}), jobResult: () => result,
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    control: (_, action) => seen.push(action), respondJob: (_, __, response) => seen.push(response.answers),
  });
  let matters = reopen();
  const { id } = await matters.launch(spaceId, {}, { commandId: crypto.randomUUID(), title: "Plan" }, signal,
    () => ({ ref, messageId: "brief" }));
  const poll = () => { now += 60000; return matters.check(signal, true); };
  const card = () => matters.contactWork(() => true).matters[0];
  const add = { id, spaceId, commandId: crypto.randomUUID(), addToChats: true };
  const submit = (params, visible = true) => matters.onCard(params, () => visible, signal);
  await poll();
  const waiting = card();
  assert.equal(waiting.added, false);
  await assert.rejects(submit(add, false), { status: 403 });
  await assert.rejects(submit({ ...add, spaceId: "personal" }), { status: 404 });
  await assert.rejects(submit({ ...add, text: "Nie wysyłaj" }), { status: 400 });
  await assert.rejects(submit({ ...add, commandId: "bad" }), { status: 400 });
  const queued = submit(add);
  assigned = false;
  await assert.rejects(queued, { status: 404 });
  assigned = true;
  assert.deepEqual(card(), waiting);
  const accepted = { accepted: true, added: true };
  assert.deepEqual(await Promise.all([submit(add), submit({ ...add, runId: "stale" })]), [accepted, accepted]);
  matters = reopen();
  assert.deepEqual(card(), { ...waiting, added: true });
  assert.deepEqual(seen, []);
  const assignment = { ref, spaceId };
  matters.labelHelpers([assignment], () => true);
  assert.deepEqual(assignment.helper, { matterId: id, adopted: false, added: true, tetMessages: ["brief"] });
  assert.equal(matters.threadMatters(ref.environmentId).get(ref.threadId).added, true);
  const answer = { id, spaceId, commandId: crypto.randomUUID(), runId: "one", requestId: waiting.request.id, text: "Piątek" };
  await assert.rejects(submit({ ...answer, requestId: "stale" }), { status: 409 });
  await Promise.all([submit(answer), submit(answer)]);
  assert.deepEqual(seen, [{ date: "Piątek" }]);
  result = { runId: "one", userMessageId: "brief", status: "failed", inputs: [{ id: "brief" }] };
  await poll();
  assert.deepEqual(wakes, []);
  await assert.rejects(submit({ ...answer, commandId: crypto.randomUUID(), requestId: undefined }), { status: 409 });
  assert.deepEqual(card().replies.map(r => [r.own, r.text]), [[true, "Piątek"]]);
  assert.equal(matters.read(spaceId, id).runs[0].status, "failed");
});

// A lost acknowledgment must not duplicate a follow-up, publish Tet's private instructions or change the first delivery.
test("reconciled follow-ups are published once in order, even when the answer arrives on the same tick", async () => {
  using db = new DatabaseSync(":memory:");
  const spaceId = "personal", signal = AbortSignal.timeout(5000), writes = [], wakes = [];
  let now = 0, result = { runId: "one", userMessageId: "brief", status: "completed", answer: "First" };
  const reopen = () => createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), jobResult: () => result,
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    control(_, __, p) {
      if (p.lookup) return { runId: "two" };
      writes.push(p);
      if (writes.length === 1) throw new Error("Lost confirmation");
      return { runId: "three" };
    },
  });
  let matters = reopen();
  const { id } = await matters.launch(spaceId, {}, { commandId: crypto.randomUUID(), title: "Test" }, signal,
    () => ({ ref: { environmentId: "work", threadId: "job" }, messageId: "brief" }));
  const replies = () => matters.contactWork(() => true).matters[0].replies;
  const poll = () => { now += 60000; return matters.check(signal, true); };
  await poll();
  const [first] = replies();
  const params = { id, spaceId, commandId: crypto.randomUUID(), runId: "one", text: "Next", files: [{ name: "file.pdf" }] };
  const followup = () => matters.onCard(params, () => true, signal);
  assert.equal((await followup()).pending, true);
  assert.deepEqual(replies(), [first]);
  matters = reopen();
  result = { runId: "two", userMessageId: params.commandId, status: "completed", answer: "Second" };
  await poll();
  assert.equal((await followup()).accepted, true);
  assert.equal(writes.length, 1);
  const published = replies();
  assert.deepEqual(published[0], first);
  assert.deepEqual(published.map(r => [!!r.own, r.text]), [[false, "First"], [true, "Next"], [false, "Second"]]);
  assert.deepEqual(published[1].files, ["file.pdf"]);
  assert.ok(published[1].at < published[2].at);
  await matters.write(spaceId, { id, text: "Private instructions" }, { messageId: "tet" }, signal);
  result = { runId: "three", userMessageId: writes[1].commandId, status: "working", inputs: [{ id: "steer" }] };
  await poll();
  matters = reopen();
  result = { ...result, status: "failed", inputs: [{ id: "brief" }] };
  await poll();
  assert.deepEqual(wakes, []);
  assert.deepEqual(replies(), published);
  assert.equal(matters.read(spaceId, id).writes.at(-1).text, "Private instructions");
});

// A stale failure check must not send anything after the person has already dealt with it on the worker.
test("Tet rechecks direct input on the host before an automatic retry", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), wakes = [], sent = [];
  let now = 0;
  const result = { runId: "one", userMessageId: "brief", inputs: [{ id: "brief" }], status: "failed" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), jobResult: () => result,
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    control: (_, action, params) => sent.push(params),
  });
  const { id } = await matters.launch("personal", {}, { commandId: crypto.randomUUID(), title: "Test" }, signal,
    () => ({ ref: { environmentId: "worker", threadId: "work" }, messageId: "brief" }));
  now += 60000;
  await matters.check(signal, true);
  const retry = event => matters.write("personal", { id, event, text: "Try again" }, {}, signal);
  await assert.rejects(retry("matter/old"), { status: 403 });
  now += 300000;
  result.inputs.push({ id: "direct" });
  await assert.rejects(retry(wakes[0].eventId), { status: 403 });
  Object.assign(result, { runId: "two", userMessageId: "direct", status: "completed", answer: "Done." });
  await assert.rejects(retry(wakes[0].eventId), { status: 403 });
  assert.deepEqual(sent, []);
});

// A person who took a helper's thread over worked in it for 19 turns. Tet kept its old promise, could not read a turn
// far back and stopped following the thread, checking it every 15 seconds.
test("taking a thread over ends Tet's promise, and an unreadable earlier turn never holds back newer ones", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), wakes = [], read = [];
  let now = 0, partial, result = { runId: "one", userMessageId: "brief", status: "working" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), control: () => ({ runId: "later" }),
    jobResult: async (_, __, ___, { runId, inputsOnly } = {}) => inputsOnly && !runId && partial ? partial : runId === "lost" && !inputsOnly && now % 7
      ? Promise.reject(new Error("RPC")) : runId ? (read.push([runId, !!inputsOnly]),
      { runId, status: runId === "lost" && !inputsOnly ? "unknown" : "completed" }) : result,
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
  });
  const ref = { source: "seszat", environmentId: "worker", threadId: "work" };
  const { id } = await matters.launch("personal", {}, { commandId: crypto.randomUUID(), title: "Karta", tell: true }, signal,
    () => ({ ref, messageId: "brief" }));
  const poll = (after = 60000) => { now += after; return matters.check(signal, true); };
  const ledger = () => JSON.parse(db.prepare("SELECT data FROM tet_matters WHERE id=?").get(id).data);
  await poll();
  matters.unavailable();
  assert.equal(matters.list("personal")[0].risk, null, "an unconfirmed wake says nothing about work that is not due");
  const inputs = [{ id: "typed", starts: "mine" }];
  result = { runId: "mine", userMessageId: "typed", status: "working", runs: ["lost", "agent", "mine"], inputs };
  await poll();
  assert.deepEqual(ledger().runs.map(run => run.runId), ["one", "lost", "agent", "mine"]);
  assert.equal(ledger().tell, false);
  result = { ...result, runId: "next", userMessageId: "typed-2", runs: ["next"], inputs: [...inputs, { id: "typed-2", starts: "next" }] };
  await poll();
  assert.deepEqual(read.filter(([runId]) => runId === "mine"), [["mine", true]]);
  await poll(11 * 60000);
  assert.deepEqual(ledger().runs.slice(1, 3).map(run => [run.status, run.delivered]), [["completed", true], ["completed", true]]);
  // Asked again in the middle of the person's own turn, Tet reports that turn.
  await matters.adopt("personal", {}, ref, "Worker", true, signal, () => assert.fail("already linked"));
  result = { ...result, status: "completed", answer: "Gotowe." };
  await poll();
  await poll();
  assert.equal(wakes.length, 1);
  // An older work host names only the message that opened the turn. The promise made before the home saw that turn holds.
  result = { runId: "later", userMessageId: "typed-3", status: "working", runs: ["later"], inputs: [{ id: "typed-3" }] };
  await matters.write("personal", { id, text: "Daj znać", tell: true }, { messageId: "ask" }, signal);
  await poll();
  assert.equal(ledger().runs.at(-1).own, true);
  assert.equal(ledger().tell, true);
  // The newest turn itself cannot be read. Its status is enough after a while.
  const readable = { ...result, status: "completed" };
  result = { runId: "later", status: "unknown" };
  await poll();
  partial = readable;
  await poll(11 * 60000);
  await poll();
  assert.equal(wakes.length, 2);
});

// An older work host does not say who opened a turn. When the home saw the person's turn only after it ended, Tet reported it.
test("a person's turn first seen after it ended does not wake Tet", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), wakes = [];
  let now = 0, result = { runId: "one", userMessageId: "brief", status: "working" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}),
    jobResult: async (_, __, ___, { runId } = {}) => runId ? { runId, status: "completed" } : result,
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
  });
  await matters.launch("personal", {}, { commandId: crypto.randomUUID(), title: "Karta", tell: true }, signal,
    () => ({ ref: { source: "seszat", environmentId: "worker", threadId: "work" }, messageId: "brief" }));
  const poll = () => { now += 60000; return matters.check(signal, true); };
  await poll();
  result = { runId: "two", userMessageId: "typed", status: "completed", answer: "Gotowe.", runs: ["one", "two"], inputs: [{ id: "typed" }] };
  await poll();
  await poll();
  assert.deepEqual(wakes, []);
});

// A finished turn more than 1,000 items back comes on a page cut off from the newer ones. It read as unknown for good.
test("a result far back in a long thread is still read", async () => {
  const run = (id, ordinal, status) => ({ id, threadId: "t", ordinal, status, userMessageId: "ask-" + id, startedAt: "2026-01-01T00:00:00Z" });
  const item = (id, runId, type, more) => ({ sourceItemId: id, sourceThreadId: "t", visibility: "local",
    item: { id, threadId: "t", runId, type, messageId: id, status: "completed", ...more } });
  const calls = [];
  const threads = {
    getSnapshot: async () => ({ hasMoreHistory: true, historyCursor: "top", projection: { thread: { id: "t", lineage: {} },
      runs: [run("old", 1, "completed"), run("new", 2, "running")], messages: [], turnItems: [], visibleTurnItems: [item("ask-new", "new", "user_message")] } }),
    getHistoryPage: async (_, { cursor, throughEntryId }) => {
      calls.push([cursor, !!throughEntryId]);
      if (throughEntryId) return { items: [item("ask-old", "old", "user_message")], messages: [], detached: true, hasMoreHistory: false };
      return { items: [item("ask-old", "old", "user_message"), item("answer", "old", "assistant_message", { text: "Gotowe." })], messages: [], hasMoreHistory: false };
    },
  };
  const host = { environmentId: "e", ready: true, generation: 1, client: { threads, getDescriptor: async () => ({ environmentId: "e" }),
    getState: async () => ({ phase: "connected", environmentId: "e", generation: 1 }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"], permissions: ["orchestration:read"] }) } };
  const result = await workResult(host, { threadId: "t", messageId: "ask-old", runId: "old" }, AbortSignal.timeout(5000));
  assert.deepEqual([result.status, result.answer], ["completed", "Gotowe."]);
  assert.deepEqual(calls, [["top", true], ["top", false]]);
});

// A long thread's snapshot starts after the brief. The matter read as unknown for good, and its lost stop never settled.
test("a matter catches up when its brief and stopped run left the thread's snapshot", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const run = (id, ordinal, status) => ({ id, threadId: "work", ordinal, status, userMessageId: id === "one" ? "brief" : "ask-" + id, startedAt: "2026-01-01T00:00:00Z" });
  let now = 0, runs = [run("one", 1, "running")], shown = runs;
  const items = ["two", "three"].flatMap(runId => [["ask-", "user_message"], ["answer-", "assistant_message"]].map(([prefix, type]) =>
    ({ sourceItemId: prefix + runId, sourceThreadId: "work", visibility: "local",
      item: { id: prefix + runId, threadId: "work", runId, type, messageId: prefix + runId, status: "completed", text: "Gotowe." } })));
  const worker = { ready: true, environmentId: "worker", client: {
    getState: async () => ({ phase: "connected", environmentId: "worker", generation: 1 }),
    getDescriptor: async () => ({ environmentId: "worker" }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }),
    rpc: async (_, { fields }) => { assert.deepEqual(fields, ["runs"]); return { runs }; },
    threads: { getSnapshot: async () => ({ projection: { thread: { id: "work", lineage: {} }, runs: shown, messages: [], turnItems: [], visibleTurnItems: items } }) },
  } };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}),
    jobResult: (_, { ref, messageId }, signal, at) => workResult(worker, { threadId: ref.threadId, messageId, ...at }, signal),
    control() { throw Object.assign(new Error("Could not confirm work on this host."), { status: 503 }); },
  });
  const { id } = await matters.launch("personal", {}, { commandId: crypto.randomUUID(), title: "Karta" }, signal,
    () => ({ ref: { source: "seszat", environmentId: "worker", threadId: "work" }, messageId: "brief" }));
  const poll = () => { now += 60000; return matters.check(signal, true); };
  await poll();
  await assert.rejects(matters.stop("personal", { id }, undefined, signal), { status: 503 });
  runs = [run("one", 1, "interrupted"), run("two", 2, "completed"), run("three", 3, "completed")];
  shown = runs.slice(2);
  for (let i = 0; i < 4; i++) await poll();
  const { state, runs: ledger, changes } = JSON.parse(db.prepare("SELECT data FROM tet_matters WHERE id=?").get(id).data);
  assert.equal(state, "done");
  assert.deepEqual(ledger.map(({ runId, status, delivered }) => [runId, status, delivered]),
    [["one", "cancelled", true], ["two", "completed", true], ["three", "completed", true]]);
  assert.equal(changes[0].acknowledged, true);
});

test("a partial transfer waits for the entire original group and publishes one reply after retry", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const files = ["a", "b"].map(fileId => ({ fileId, name: "same.pdf", mime: "application/pdf", size: 2 }));
  const result = { runId: "run", userMessageId: "brief", status: "completed", files,
    report: { summary: "Ready", verified: [], notVerified: [], files: files.map(f => f.name), revision: 1 } };
  let now = 0;
  const attempts = [];
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), jobResult: () => result,
    storeFiles(_, eventId, group) {
      attempts.push([eventId, group.files.map(f => f.fileId)]);
      if (attempts.length === 1) throw new Error("Second file unavailable");
    },
  });
  await matters.launch("personal", {}, { commandId: crypto.randomUUID(), title: "Group" }, signal,
    () => ({ ref: { source: "seszat", environmentId: "worker", threadId: "work" }, messageId: "brief" }));
  const poll = async () => { now += 60_000; await matters.check(signal, true); return matters.contactWork(() => true).matters[0]; };
  const first = await poll();
  assert.deepEqual([first.state, first.report, first.result, first.replies], ["working", undefined, undefined, []]);
  result.files = files.slice(0, 1);
  assert.equal((await poll()).result, undefined);
  result.files = files;
  const done = await poll();
  assert.equal(done.replies.length, 1);
  assert.deepEqual(attempts, Array(2).fill([done.result, ["a", "b"]]));
});

// Another matter's open question must not hold a failure check, and its corrective write must retire the old check.
test("an unrelated question lets the failed helper retry once and supersede its deferred check", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  let now = 0, starts = 0, result = { runId: "first", userMessageId: "brief", status: "failed", inputs: [{ id: "brief" }] };
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "ask" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}),
    jobResult: (_, work) => work.ref.threadId === "other" ? {
      runId: "ask", userMessageId: "question", status: "waiting",
      request: { kind: "question", dismissible: true, questions: [{ id: "q", question: "Adres?" }] },
    } : result,
    control: () => ({ runId: "second" }),
    async startEvent(s, event, signal, claim) {
      assert.ok(claim("tet"));
      starts++;
      await matters.write(s, { id, text: "Try again", event: event.eventId, tell: true }, { ...origin, messageId: event.eventId }, signal);
      await matters.events.respond(event, "tet", "defer", { reason: "Retrying", nextCheck: new Date(now + 60000).toISOString() });
    },
  });
  await matters.launch("personal", { ...origin, messageId: "another" }, { commandId: crypto.randomUUID(), title: "Other" }, signal,
    () => ({ ref: { source: "seszat", threadId: "other", environmentId: "worker" }, messageId: "question" }));
  const { id } = await matters.launch("personal", origin, { commandId: crypto.randomUUID(), title: "Report" }, signal,
    () => ({ ref: { source: "seszat", threadId: "work", environmentId: "worker" }, messageId: "brief" }));
  now += 60_000;
  await matters.check(signal, true);
  assert.equal(matters.list("personal").find(row => row.title === "Other").state, "question");
  assert.equal(starts, 1);
  result = { runId: "second", status: "working", runs: ["first", "second"] };
  now += 60_000;
  await matters.check(signal, true);
  assert.equal(starts, 1);
});

// Tet that read a matter's final report after its correction already has the result: a second wake made it post filler.
test("a final report Tet read after its correction wakes Tet no more and spends its tell", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const space = "personal", wakes = [], sent = [];
  const report = revision => ({ summary: "Raport gotowy.", verified: [], notVerified: [], files: [], revision });
  const pdf = [{ fileId: "f", name: "raport.pdf", mime: "application/pdf", size: 1 }];
  let now = 0, result = { runId: "one", status: "working" }, reading = false;
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), deliver() {},
    // Tet reads the matter while the home stores the result's files, before the home decides on a wake.
    storeFiles() { if (reading) matters.read(space, id, true); },
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    jobResult: () => result,
    control: (_, action, params) => action === "write" ? (sent.push(params.commandId), { runId: "run-" + sent.length }) : null,
  });
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "ask" };
  const { id } = await matters.launch(space, origin, { commandId: crypto.randomUUID(), title: "Przegląd" }, signal,
    () => ({ ref: { source: "seszat", threadId: "work", environmentId: "worker" }, messageId: "brief" }));
  const check = async () => { now += 60_000; await matters.check(signal, true); await matters.check(signal, true); };
  const tet = (text, more) => matters.write(space, { id, text, commandId: crypto.randomUUID(), ...more }, { ...origin, messageId: text }, signal);
  result = { runId: "one", status: "completed", userMessageId: "brief", report: report(1) };
  await check();
  await tet("Dodaj ceny", { tell: true });
  result = { runId: "run-1", status: "completed", userMessageId: sent[0], report: report(2), files: pdf };
  reading = true;
  await check();
  assert.deepEqual(wakes, []);
  // A later correction Tet did not read still wakes Tet once, and only for the correction: the read spent the tell.
  reading = false;
  await tet("Dodaj opinie");
  result = { runId: "run-2", status: "completed", userMessageId: sent[1], report: report(3) };
  await check();
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /after your correction/);
  assert.doesNotMatch(wakes[0].text, /asked to be told/);
});

// Browser tells the helper's Seszat that the page is back. Tet only sees the helper go on, still owing the same report.
test("a helper whose page came back goes on with the same work", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), space = "personal", sent = [], dismissed = [], wakes = [];
  const page = tab => ({ tabId: tab, remoteBrowser: { tab }, origin: "https://www.shop.example", step: "code", field: "kept", private: true });
  const createdAt = "2026-12-24T00:00:00.000Z";
  const request = tab => ({ id: "page:1", kind: "question", dismissible: true, createdAt, page: page(tab),
    questions: [{ id: "takeover", header: "Takeover", question: "Enter the code", options: [{ label: "The page is yours again" }] }] });
  let now = 0, result = { runId: "one", userMessageId: "brief", status: "waiting", request: request("old") };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), deliver() {},
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    jobResult: () => result,
    respondJob: (_, __, { dismiss }) => { dismissed.push(dismiss); },
    control(_, action, { text }) { sent.push(text); return { runId: "two" }; },
  });
  const start = title => matters.launch(space, { source: "seszat", environmentId: "home", threadId: "tet", messageId: title },
    { commandId: crypto.randomUUID(), title }, signal,
    () => ({ ref: { source: "seszat", threadId: title, environmentId: "worker" }, messageId: "brief" }));
  const { id } = await start("Order");
  const check = async () => { now += 60_000; await matters.check(signal, true); };
  const card = (title = "Order") => matters.contactWork(() => true).matters.find(row => row.title === title);
  await check();
  const first = card();
  // Browser and Seszat know the question by its own ID, the card keeps Tet's.
  assert.deepEqual([first.state, first.request.page, first.request.requestId, first.request.requestedAt], ["takeover", page("old"), "page:1", createdAt]);
  assert.notEqual(first.request.id, "page:1");
  assert.deepEqual(matters.waitingJobs().map(job => [job.page, job.requestId]), [[{ step: "code", site: "shop.example" }, first.request.id]]);
  assert.deepEqual(matters.cardStates().map(row => [row.thread.threadId, row.request.page.tabId]), [["Order", "old"]]);
  // Opened again in another tab it is the same card, with the same draft of an answer.
  result = { ...result, request: request("new") };
  await check();
  assert.deepEqual([card().request.id, card().request.page.tabId], [first.request.id, "new"]);

  const inputs = [{ id: "brief", at: 1, starts: "one" }, { id: "async-answer:page:1", at: 2, answers: true, handedBack: true }];
  result = { runId: "two", userMessageId: "async-answer:page:1", status: "working", asked: true, continues: "one", runs: ["one", "two"], inputs };
  now += 3000;
  await matters.check(signal, true);
  assert.deepEqual([card().state, card().request, card().log], ["working", undefined, []]);
  assert.equal(matters.waitingJobs().length, 0);
  const report = { summary: "The lamp is on its way.", verified: ["order number"], notVerified: [], files: [], revision: 1 };
  result = { ...result, status: "completed", report };
  await check();
  await check();
  // The report counts as the first one it owed: no missing report, and no wake because the person had stepped in.
  assert.deepEqual([card().state, card().report?.summary, !!card().missingReport], ["done", report.summary, false]);
  assert.deepEqual([wakes, sent, dismissed], [[], [], []]);
  assert.equal(matters.read(space, id).intervened, undefined);
  assert.equal(JSON.parse(db.prepare("SELECT data FROM tet_matters WHERE id=?").get(id).data).intervened, undefined);

  // In words, for example why it cannot be done, it stays an ordinary answer from the card.
  result = { runId: "one", userMessageId: "brief", status: "waiting", request: request("old") };
  const other = await start("Other");
  await check();
  const { runId, request: { id: requestId } } = card("Other");
  await matters.onCard({ id: other.id, spaceId: space, runId, requestId, commandId: crypto.randomUUID(),
    text: "I have no phone here.", answers: { takeover: "I have no phone here." }, files: [] }, () => true, signal);
  assert.deepEqual([dismissed, sent.length], [[true], 1]);
  assert.match(sent[0], /Enter the code: I have no phone here\.$/);
});

// Only the text tells a returned page from an answer in words, which can ask for anything.
test("a work host tells a returned page from an answer in words", async () => {
  const environmentId = "worker", threadId = "work", wrap = words => "Page request for tab t\n" + words + "\nTake a fresh preview_snapshot before continuing.";
  const marks = async (id, text) => {
    const run = { id: "two", threadId, ordinal: 2, status: "running", userMessageId: id };
    const projection = { thread: { id: threadId }, turnItems: [], visibleTurnItems: [], runtimeRequests: [],
      runs: [{ id: "one", threadId, ordinal: 1, status: "completed", userMessageId: "brief" }, run],
      messages: [{ id: "brief", threadId, runId: "one", role: "user", createdBy: "user", text: "Order it" }, { id, threadId, runId: "two", role: "user", createdBy: "user", text }] };
    const client = { threads: { getSnapshot: async () => ({ projection }) }, getState: async () => ({ phase: "connected", environmentId, generation: 1 }),
      getDescriptor: async () => ({ environmentId }), getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }) };
    const { inputs } = await workResult({ ready: true, environmentId, client }, { threadId, messageId: "brief", inputsOnly: true });
    return inputs.map(input => input.handedBack);
  };
  assert.deepEqual(await marks("async-answer:page:1", wrap("The page is yours again")), [undefined, true]);
  assert.deepEqual(await marks("async-answer:page:1", wrap("I have no phone here.")), [undefined, false]);
  assert.deepEqual(await marks("async-answer:tone", "The page is yours again"), [undefined, undefined]);
  // Another turn can come between the question and its answer. Seszat links even an answer in words to the turn that asked.
  const continued = async (linked, text) => {
    const run = (id, ordinal, status, userMessageId, more) => ({ id, threadId, ordinal, status, userMessageId, ...more });
    const projection = { thread: { id: threadId }, turnItems: [], visibleTurnItems: [], runtimeRequests: [], messages: [],
      runs: [run("one", 1, "completed", "brief"), run("between", 2, "completed", "more"),
        run("two", 3, "running", "async-answer:page:1", linked && { pageContinuationOfRunId: "one" })] };
    const client = { threads: { getSnapshot: async () => ({ projection }), readMessageContext: async () => text && { target: { role: "user", runId: "two", turnItemId: "item", text } } }, getState: async () => ({ phase: "connected", environmentId, generation: 1 }),
      getDescriptor: async () => ({ environmentId }), getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }) };
    const result = await workResult({ ready: true, environmentId, client }, { threadId, messageId: "brief", inputsOnly: true });
    return text ? result : result.continues;
  };
  assert.deepEqual([await continued(true), await continued(false)], ["one", "between"]);
  // A long turn pushed the message out of the snapshot, so it is read on its own.
  for (const [text, handedBack] of [[wrap("The page is yours again"), true], [wrap("I cannot sign in."), false]])
    assert.deepEqual((await continued(true, text)).inputs.map(input => input.handedBack), [handedBack]);
});

// The hand-back opens a turn in the helper's thread without Tet. It must neither look like the person taking the work
// over, which would silence Tet for good, nor lose the report that the turn still owes.
test("a turn after a hand-back is judged like the one that asked for the page", async () => {
  const signal = AbortSignal.timeout(10000), space = "personal", reply = "async-answer:page:1";
  const report = { summary: "Two new messages.", verified: [], notVerified: [], files: [], revision: 1 };
  const request = { id: "page:1", kind: "question", dismissible: true, page: { tabId: "t", remoteBrowser: { tab: "t" }, origin: "https://shop.example", step: "password", private: true },
    questions: [{ id: "takeover", header: "Takeover", question: "Sign in", options: [{ label: "The page is yours again" }] }] };
  async function after(last, { between, handedBack, linked, foreign } = {}) {
    using db = new DatabaseSync(":memory:");
    const wakes = [], runs = {};
    let now = 0, result = { runId: "one", userMessageId: "brief", asked: true, status: "waiting", request, runs: ["one"] };
    const matters = createMatters(db, {
      home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
      allowed: () => true, jobInSpace: () => true, recent: () => ({}), deliver() {}, storeFiles() {},
      startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
      jobResult: (_, __, ___, at) => at?.runId ? runs[at.runId] : result,
      control: () => ({ runId: "between" }),
    });
    const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "ask" };
    const { id } = await matters.launch(space, origin, { commandId: crypto.randomUUID(), title: "Messages" }, signal,
      () => ({ ref: { source: "seszat", threadId: "work", environmentId: "worker" }, messageId: "brief" }));
    const check = async () => { now += 60_000; await matters.check(signal, true); };
    await check();
    runs.one = { runId: "one", userMessageId: "brief", asked: true, status: "completed" };
    if (between) {
      const commandId = crypto.randomUUID();
      await matters.write(space, { id, commandId, text: "Check the notices too." }, { ...origin, messageId: "more" }, signal);
      runs.between = { runId: "between", userMessageId: commandId, asked: true, status: "completed", report: { ...report, summary: "I need the sign-in.", revision: 2 } };
      result = { ...runs.between, request, inputs: [{ id: commandId, at: now, starts: "between" }], runs: ["one", "between"] };
      await check();
      await check();
      wakes.length = 0;
    }
    if (between) {
      // The page can wait for a day. The card still changes as soon as the helper has it back, and an answer can go out meanwhile.
      const read = () => db.prepare("SELECT revision, nextCheck FROM tet_matters WHERE id=?").get(id);
      now += 24 * 60 * 60_000;
      await matters.check(signal, true);
      const { revision, nextCheck } = read();
      assert.equal(nextCheck - now, 3000);
      now += 3000;
      await matters.check(signal, true);
      assert.equal(read().revision, revision);
      const waiting = result;
      result = { runId: "two", userMessageId: reply, asked: last.asked ?? true, status: "working", continues: "one", runs: ["one", "between", "two"], inputs: [] };
      now += 3000;
      await matters.check(signal, true);
      const [card] = matters.contactWork(() => true).matters;
      assert.deepEqual([waiting.request.id, card.state, card.request], ["page:1", "working", undefined]);
    }
    if (foreign) {
      runs.between = { runId: "between", userMessageId: "theirs", asked: true, status: "completed" };
      result = { ...runs.between, status: "waiting", request, runs: ["one", "between"] };
      await check();
    }
    // An older Seszat names no run, so the home takes the one before.
    runs.two = { runId: "two", userMessageId: reply, asked: true, continues: foreign || between && !linked ? "between" : "one", ...last };
    result = { ...runs.two, inputs: [{ id: reply, at: now, answers: true, ...(handedBack !== undefined && { handedBack }) }],
      runs: between || foreign ? ["one", "between", "two"] : ["one", "two"] };
    for (let i = 0; i < 4; i++) await check();
    const { intervened, runs: ledger } = JSON.parse(db.prepare("SELECT data FROM tet_matters WHERE id=?").get(id).data);
    const run = ledger.find(run => run.runId === "two");
    if (between) assert.equal(ledger.find(run => run.runId === "between").publishedAt != null, true);
    return { wakes, intervened: !!intervened, published: run.publishedAt != null, required: run.reportRequired,
      missing: !!matters.contactWork(() => true).matters[0].missingReport };
  }
  // An older work host sends no mark.
  for (const handedBack of [true, undefined]) {
    const failed = await after({ status: "failed" }, { handedBack });
    assert.deepEqual([failed.intervened, failed.wakes.length], [false, 1]);
    assert.match(failed.wakes[0].text, /turn failed/);
    assert.equal((await after({ status: "completed" }, { handedBack })).missing, true);
    for (const linked of [true, false]) {
      const late = await after({ status: "completed", report: { ...report, revision: 2 } }, { between: true, handedBack, linked });
      assert.deepEqual([late.intervened, late.required, late.published], [false, true, true]);
    }
  }
  // Another agent asked for this report in the thread, and its page came back. It is news to Tet, not an answer to the person.
  const theirs = await after({ status: "completed", report }, { foreign: true, handedBack: true });
  assert.deepEqual([theirs.required, theirs.published, theirs.wakes.length], [false, false, 1]);
  assert.match(theirs.wakes[0].text, /Another agent asked/);
  // Seszat no longer asks for a report that was delivered meanwhile.
  assert.equal((await after({ status: "completed", asked: false }, { between: true, handedBack: true })).required, false);
  // Words typed in the helper's thread are the person's own.
  assert.equal((await after({ status: "failed", asked: false }, { handedBack: false })).intervened, true);
});

// A worker must get the actual inputs, and a contact must never answer a replaced request or fetch a different run's file.
test("a tools grant carries the brief, exact requests and finished files back to Tet", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const space = "personal", environmentId = "work", commandId = crypto.randomUUID();
  const url = "https://synthetic.invalid", inputs = [], outputs = new Map(), replies = [], events = [];
  let sent, now = 0, armed;
  const updates = new TransformStream();
  const shell = updates.writable.getWriter();
  const server = { onclose() {}, async send(data) { peer.onmessage(data); }, sendBinary: (id, bytes) => peer.onbinary(id, bytes) };
  const peer = { async send(data) { server.onmessage(data); }, sendBinary: (id, bytes) => server.onbinary(id, bytes) };
  const client = {
    httpBaseUrl: url,
    shell: { subscribe: () => updates.readable },
    getState: async () => ({ phase: "connected", environmentId, generation: 1 }),
    getDescriptor: async () => ({ environmentId }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }),
    getConfig: async () => ({ environment: { platform: { machine: "cloud" }, capabilities: { threadModelRouting: true, fileDeliveryVersion: 1 } } }),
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
      if (!body) {
        const bytes = outputs.get(path.split("/").at(-1).slice(0, -4));
        return new Response(bytes, { status: bytes ? 200 : 503 });
      }
      inputs.push(await new Response(body).text());
      return new Response(null, { status: 204 });
    } });
  t.after(() => server.onclose());
  const call = workClient(peer, (s, id) => matters.jobSettled(s, { ...ref, threadId: id }));
  // An older home checks result === 3 even when this host can also adopt threads.
  const hello = await call("hello");
  assert.equal(hello.result, 3);
  assert.equal(hello.adopt, true);
  assert.equal(hello.machine, "cloud");
  const { ref, messageId } = await call("prepare", { space, commandId });
  const { threadId } = ref;
  const target = { space, threadId, messageId };
  const retry = { space, threadId, operationId: "operation-1" };
  assert.equal(hello.fileDeliveryRetryVersion, undefined);
  await assert.rejects(call("retryFileDelivery", retry));
  const getConfig = client.getConfig, rpc = client.rpc;
  client.getConfig = async () => ({ environment: { capabilities: { fileDeliveryRetryVersion: 1 } } });
  assert.equal((await call("hello")).fileDeliveryRetryVersion, 1);
  const retried = [];
  client.rpc = async (method, params) => { retried.push([method, params]); return { ok: true }; };
  await assert.rejects(call("retryFileDelivery", { ...retry, space: "other" }));
  assert.deepEqual(await call("retryFileDelivery", retry), { ok: true });
  assert.deepEqual(retried, [["attachments.retryDelivery", { threadId, operationId: retry.operationId }]]);
  Object.assign(client, { getConfig, rpc });
  const files = ["image/png", "application/pdf"].map((mime, i) =>
    ({ name: i ? "bill.pdf" : "photo.png", mime, base64: Buffer.from(mime).toString("base64") }));
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "request" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now,
    updateWake() { armed = matters.nextTimer(); return new Date(now + 60000).toISOString(); },
    allowed: () => true, jobInSpace: () => true, recent: () => ({}),
    jobResult: (_, __, ___, at) => call("result", { ...target, ...at }),
    respondJob: (_, __, response) => call("answer", { ...target, response }), startEvent() {},
    storeFiles(_, eventId, delivery) { events.push({ eventId, ...delivery }); },
  });
  const fileRef = { version: 1, spaceId: space, itemId: "bill", revisionId: "v2", currentRevisionId: "v3",
    origin: "file", delivery: "confirmed", projectId: "project" };
  files[0].forwarded = true;
  files[1].fileRef = fileRef;
  const text = "Compare and edit";
  await matters.launch(space, origin, { title: "Report", commandId, brief: text }, signal,
    () => call("start", { space, commandId, text, requireResult: true, files }));
  const contact = () => matters.contactWork(() => true);
  const card = () => contact().matters[0];
  // A launch must replace the minute-long recovery timer even when no hint arrives.
  assert.equal(armed, 3000);
  assert.equal(card().title, "Report");
  assert.deepEqual(contact().jobThreads, [{ environmentId, threadId }]);
  assert.match(sent.text, /form submissions with outside effects.*preview_open with open=true/);
  assert.match(sent.text, /seszat_document_list.*revisionOf.*notVerified.*delivery.state confirmed/);
  assert.ok(sent.text.includes(JSON.stringify(fileRef)));
  assert.equal(sent.attachments[0].forwarded, true);
  assert.deepEqual(sent.attachments[1].reuse, { itemId: "bill", revisionId: "v2" });
  assert.deepEqual(inputs, files.map(f => f.mime));
  assert.deepEqual(sent.attachments.map(f => f.name), files.map(f => f.name));
  assert.ok(sent.text.includes(messageId) && sent.text.includes(text));
  const run = { threadId, id: "run", ordinal: 1, userMessageId: messageId, status: "waiting" };
  const request = { id: "color", kind: "user_input", status: "pending", responseCapability: { type: "live" } };
  const question = { threadId, runId: run.id, requestId: request.id, type: "user_input_request",
    questions: [{ id: "background", question: "Color?" }] };
  const projection = { thread: { id: threadId, ownerSubject: "member", lineage: {}, modelSelection: { model: "test" } },
    runs: [run], runtimeRequests: [request], turnItems: [question], visibleTurnItems: [],
    messages: [{ id: messageId, threadId, role: "user", runId: run.id, text, createdAt: new Date().toISOString() }] };
  const check = () => { now += 3000; return matters.check(signal, true); };
  const answer = (item, params) => matters.onCard({ id: item.id, spaceId: space, runId: item.runId,
    requestId: item.request.id, commandId: crypto.randomUUID(), ...params }, () => true, signal);
  await check();
  const choice = card();
  assert.equal(choice.request.kind, "question");
  const hidden = matters.contactWork(() => false);
  assert.deepEqual(hidden.jobThreads, []);
  assert.deepEqual(Object.keys(hidden.matters[0]).sort(), ["canStop", "cardAt", "id", "spaceId", "state"]);
  assert.deepEqual(contact().jobThreads, [{ environmentId, threadId }]);
  const answers = { background: "blue" };
  await assert.rejects(answer(choice, { text: "blue", answers, files }), { status: 400 });
  assert.deepEqual(await answer(choice, { text: "blue", answers }), { accepted: true, answered: true });
  assert.equal(card().log[0].text, "blue");
  run.status = "completed";
  request.status = "resolved";
  question.questionAnswer = { requestId: request.id, answers };
  const next = { ...run, id: "next", ordinal: 2, status: "waiting", userMessageId: "async-answer:color" };
  projection.runs.push(next);
  const approval = { threadId, runId: next.id, requestId: "allow", type: "approval_request",
    requestKind: "command", prompt: "Run the converter?" };
  projection.turnItems.push(approval);
  projection.runtimeRequests = [{ id: "allow", kind: "command", status: "pending", responseCapability: { type: "live" } }];
  await check();
  const original = card();
  await assert.rejects(answer(original, { decision: "acceptAlways" }), { status: 409 });
  approval.prompt = "Run something else?";
  await assert.rejects(answer(original, { decision: "accept" }), { status: 409 });
  await check();
  await answer(card(), { decision: "decline" });
  assert.deepEqual(replies.map(r => r.answers ?? r.decision), [answers, "decline"]);
  await check();
  now += 100;
  assert.ok(matters.nextTimer() > now);
  next.status = "completed";
  projection.runtimeRequests = [];
  const createdAt = new Date().toISOString();
  projection.messages.push({ id: next.userMessageId, threadId, role: "user", text: "Blue", createdAt },
    { id: "summary", threadId, role: "assistant", runId: next.id, text: "Reviewed the sources.", createdAt });
  // Only an actual rendered page carries an interactive height through the worker and home cache.
  function publishPage(title, fileId) {
    const attachmentId = threadId + "-" + crypto.randomUUID() + "-html";
    outputs.set(attachmentId, Buffer.from("<html><body><script>1</script>Page</body></html>"));
    projection.visibleTurnItems.push({ visibility: "local", sourceItemId: title, sourceThreadId: threadId, item: {
      id: title, threadId, runId: next.id, type: "dynamic_tool", status: "completed", updatedAt: createdAt,
      toolName: "mcp__seszat__html_render", output: { htmlRender: { attachmentId, fileId: fileId ?? attachmentId,
        version: fileId ? 2 : 1, title, height: 320.6 } },
    } });
    return attachmentId;
  }
  const draft = publishPage("Draft");
  publishPage("Chart");
  const pageId = publishPage("Page", draft);
  const oldPdf = threadId + "-" + crypto.randomUUID() + "-pdf";
  let pdfId;
  for (const [name, mimeType] of [["edit.png", "image/png"], ["letter.pdf", "application/pdf"],
    ["upload.html", "text/html"],
    ["letter.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]]) {
    const id = threadId + "-" + crypto.randomUUID() + (name === "edit.png" ? "" : "-" + name.split(".")[1]);
    const bytes = Buffer.alloc(55000, outputs.size);
    outputs.set(id, bytes);
    const item = { id: name, threadId, runId: next.id, type: "dynamic_tool", status: "completed", updatedAt: createdAt,
      toolName: "mcp__seszat__seszat_attachment_publish", output: { publishedFile: { id, name, mimeType, sizeBytes: bytes.length } } };
    if (name === "letter.pdf") {
      pdfId = id;
      const pdf = item.output.publishedFile;
      const prior = { ...item, id: "original", output: { publishedFile: { ...pdf, id: oldPdf, name: "original.pdf",
        fileId: oldPdf, version: 1 } } };
      projection.visibleTurnItems.push({ visibility: "local", sourceItemId: prior.id, sourceThreadId: threadId, item: prior });
      projection.messages.at(-1).attachments = [{ ...pdf }];
      Object.assign(pdf, { fileId: oldPdf, version: 2, revisionOf: oldPdf, fileRef,
        delivery: { state: "confirmed", operationId: crypto.randomUUID() }, sourcePath: "/tmp/letter.pdf" });
      projection.messages.at(-1).text = "[Reviewed](/tmp/letter.pdf) [Pending](/tmp/large.xlsx)";
    }
    projection.visibleTurnItems.push({ visibility: "local", sourceItemId: name, sourceThreadId: threadId, item });
  }
  const largeId = threadId + "-" + crypto.randomUUID() + "-xlsx";
  const pending = { state: "pending", operationId: crypto.randomUUID() };
  const fullSizeBytes = 63 * 1024 * 1024;
  projection.visibleTurnItems.push({ visibility: "local", sourceItemId: "large", sourceThreadId: threadId, item: {
    id: "large", threadId, runId: next.id, type: "dynamic_tool", status: "completed", updatedAt: createdAt,
    toolName: "seszat_attachment_publish", output: { publishedFile: { id: largeId, fileId: largeId, version: 1,
      name: "large.xlsx", mimeType: "application/octet-stream", sizeBytes: 50 * 1024 * 1024, fullSizeBytes, delivery: pending, sourcePath: "/tmp/large.xlsx" } },
  } });
  next.startedAt = createdAt;
  next.outputSchema = sent.outputSchema;
  const aside = "`[Code](/tmp/large.xlsx)` [Other](/other/large.xlsx)";
  const pendingSummary = "Result [Pending](/tmp/large.xlsx) " + aside;
  next.output = { submittedAt: createdAt, value: { summary: "[Result](/tmp/letter.pdf) [Pending](/tmp/large.xlsx) " + aside,
    verified: [], notVerified: [], files: ["letter.pdf"], revision: 1 } };
  const pageBytes = outputs.get(pageId);
  outputs.delete(pageId);
  const incomplete = await call("result", target);
  assert.deepEqual([incomplete.status, incomplete.filesPending], ["unknown", true]);
  outputs.set(pageId, pageBytes);
  // A settled run moves the check forward, but editing the same idle thread must not poll again.
  const update = activeRunId => shell.write({ item: { kind: "thread.updated", thread: { ...projection.thread,
    activeRunId, latestRunId: next.id, status: activeRunId ? "running" : "completed" } } });
  await update(next.id);
  await update(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(armed, now);
  await matters.check(signal, true);
  assert.equal(card().state, "done");
  await check();
  const idleDue = matters.nextTimer();
  assert.ok(idleDue > now);
  await update(null);
  await shell.close();
  assert.equal(matters.nextTimer(), idleDue);
  const delivery = events.at(-1);
  assert.equal(delivery.files.length, 7);
  assert.equal(delivery.files.some(file => file.fileId === draft || file.fileId === oldPdf), false);
  const pdf = delivery.files.find(file => file.fileId === pdfId);
  assert.deepEqual([pdf.documentId, pdf.version, pdf.revisionOf, pdf.fileRef], [oldPdf, 2, oldPdf, fileRef]);
  assert.deepEqual(matters.read(space, card().id).runs.at(-1).files.find(file => file.fileId === pdfId).fileRef, fileRef);
  assert.equal(card().result, delivery.eventId);
  assert.equal(card().replies.at(-1).result, delivery.eventId);
  assert.equal((await call("result", target)).answer, "Reviewed [Pending](/tmp/large.xlsx)");
  assert.equal(card().report.summary, pendingSummary);
  assert.ok(!JSON.stringify(delivery.files).includes("/tmp/"));
  db.exec(`CREATE TABLE lib_removed(key TEXT PRIMARY KEY);
    CREATE TABLE tet_job_files (threadId TEXT, eventId TEXT, id TEXT, name TEXT, mime TEXT, bytes BLOB, PRIMARY KEY(threadId,eventId,id));
    INSERT INTO tet_job_files VALUES ('tet','old','job-old','old.html','text/html',X'61')`);
  const conversations = () => createConversations(db, { home: { environmentId: "home" } });
  const cache = conversations();
  for (const file of delivery.files) {
    const { fileId } = file;
    if (file.fullSizeBytes) {
      cache.storeFile("tet", delivery.eventId, { ...file, id: fileId }, ref);
      continue;
    }
    const result = await call("file", { ...target, fileId, runId: next.id });
    assert.deepEqual(Buffer.from(result.base64, "base64"), outputs.get(fileId));
    cache.storeFile("tet", delivery.eventId, result, ref);
    cache.storeFile("tet", delivery.eventId, result, ref);
  }
  const reopened = conversations();
  const cached = reopened.jobFiles("tet", [delivery.eventId]);
  assert.equal(cached.length, 7);
  const large = cached.find(file => file.id === "job-" + largeId);
  assert.deepEqual([large.delivery, large.fullSizeBytes], [pending, fullSizeBytes]);
  // The worker is gone. Reopen the stored report and resolve only the receipt that just changed.
  const readReport = state => {
    const current = card();
    const receipts = { receipt(worker, spaceId, file) {
      assert.equal(worker.threadId, threadId);
      assert.equal(spaceId, space);
      if (file.delivery?.operationId !== pending.operationId || state === "pending") return file;
      return { ...file, delivery: { ...pending, state }, ...(state === "confirmed" && { fileRef }) };
    } };
    for (const item of [current, current.replies.at(-1)])
      presentJobResult(item, current, reopened.jobFiles("tet", [item.result]), receipts);
    return [current.report.summary, current.replies.at(-1).text];
  };
  assert.deepEqual(readReport("pending"), [pendingSummary, pendingSummary]);
  assert.deepEqual(readReport("failed"), [pendingSummary, pendingSummary]);
  const confirmedSummary = "Result Pending " + aside;
  assert.deepEqual(readReport("confirmed"), [confirmedSummary, confirmedSummary]);
  assert.equal(card().report.summary, pendingSummary);
  assert.throws(() => reopened.jobFile("tet", delivery.eventId, large.id), { status: 413 });
  const copy = cached.find(file => file.id === "job-" + pdfId);
  assert.deepEqual(jobRef(space, delivery.eventId, copy), { fileRef });
  assert.equal(jobRef("other", delivery.eventId, copy).fileRef.delivery, "unknown");
  assert.equal(reopened.jobFile("tet", delivery.eventId, copy.id).version, 2);
  assert.equal(jobRef(space, delivery.eventId, cached.find(file => file.id === "job-" + pageId)).fileRef.itemId,
    "legacy:" + JSON.stringify([space, "html", draft]));
  const html = reopened.jobFiles("tet", [delivery.eventId, "old"]).filter(file => file.mime === "text/html");
  assert.deepEqual(html.map(file => [file.name, file.publishedHeight, file.version]),
    [["old.html", undefined, undefined], ["Page.html", 321, 2], ["Chart.html", 321, 1], ["upload.html", undefined, undefined]]);
  assert.equal(reopened.jobFile("tet", delivery.eventId, "job-" + pageId).publishedHeight, 321);
  const fileId = delivery.files[0].fileId;
  await assert.rejects(call("file", { ...target, fileId, runId: run.id }), { status: 409 });
  await assert.rejects(call("file", { ...target, fileId, runId: next.id, space: "other" }), { status: 403 });
});

// A matter must follow every turn on its thread, even two between checks, bind each report to its run, never send a write or an answer twice, and a stop must not leave a question waiting.
test("a matter takes a correction, a follow-up and a turn written in its thread, each with its report", async t => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const space = "personal", environmentId = "work", commandId = crypto.randomUUID();
  const server = { onclose() {}, async send(data) { peer.onmessage(data); } };
  const peer = { async send(data) { server.onmessage(data); } };
  const projection = { thread: { ownerSubject: "member", lineage: {} }, runs: [], runtimeRequests: [], turnItems: [],
    visibleTurnItems: [], messages: [] };
  const sent = [];
  let now = 0, lose = false;
  const instant = (at = now) => ({ toJSON: () => new Date(at).toISOString() });
  const begin = (messageId, outputSchema) => {
    const run = { threadId: projection.thread.id, id: "run-" + (projection.runs.length + 1), ordinal: projection.runs.length + 1,
      // Like Seszat's DateTime values, these serialize to ISO text but are not Dates.
      userMessageId: messageId, status: "running", requestedAt: instant(), startedAt: instant(),
      ...(outputSchema && { outputSchema }) };
    projection.runs.push(run);
    projection.messages.push({ id: messageId, threadId: run.threadId, role: "user", createdBy: "user", createdAt: instant(), runId: run.id, text: "" });
  };
  const finish = (run, revision) => {
    run.status = "completed";
    if (revision) run.output = { submittedAt: new Date(now).toISOString(),
      value: { summary: "Gotowe.", verified: ["Adres"], notVerified: [], files: [], revision } };
    projection.messages.push({ id: run.id + "-reply", threadId: run.threadId, role: "assistant", runId: run.id, text: "Done." });
  };
  const client = {
    getState: async () => ({ phase: "connected", environmentId, generation: 1 }),
    getDescriptor: async () => ({ environmentId }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }),
    getConfig: async () => ({ environment: { capabilities: { threadModelRouting: true } } }),
    threads: {
      create({ threadId, initialMessage }) {
        projection.thread.id = threadId;
        sent.push(initialMessage);
        begin(initialMessage.messageId, initialMessage.outputSchema);
      },
      get: () => ({ thread: projection.thread, runs: projection.runs }),
      send(threadId, message) {
        sent.push(message);
        if (message.delivery !== "steer") return begin(message.messageId, message.outputSchema);
        projection.messages.push({ id: message.messageId, threadId, role: "user", createdBy: "user", createdAt: instant(), runId: message.targetRunId, text: message.text });
      },
      readMessageContext({ messageId }) {
        const target = projection.messages.find(message => message.id === messageId);
        if (!target) throw { _tag: "SeszatMessageNotFoundError" };
        return { thread: projection.thread, target: { ...target, messageId } };
      },
      getSnapshot: () => ({ projection }),
      interruptRun(threadId, runId) { stops.push(runId); },
      async dismissUserInput(threadId, requestId) { stops.push(requestId); },
      respondToRequest(threadId, response) {
        answered.push(response);
        projection.runtimeRequests = [];
        projection.runs.at(-1).status = "running";
      },
    },
  };
  const answered = [], wakes = [], stops = [];
  serveWork(server, ":memory:", "grant", { client, ready: true, environmentId, url: "https://synthetic.invalid",
    person: { subject: "member", expiresAt: new Date(Date.now() + 60000).toISOString() } });
  t.after(() => server.onclose());
  const call = workClient(peer);
  const { ref, messageId } = await call("prepare", { space, commandId });
  const target = { space, threadId: ref.threadId, messageId };
  const origin = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "request" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), deliver() {}, storeFiles() {},
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    jobResult: (_, __, ___, at) => call("result", { ...target, ...at }),
    respondJob: (_, __, response) => call("answer", { ...target, response }),
    async control(s, action, p) {
      const value = await call(action, { space: s, threadId: p.ref.threadId, text: p.text, commandId: p.commandId, lookup: p.lookup,
        report: p.report });
      if (lose && action === "write" && !p.lookup) {
        lose = false;
        throw new Error("Lost acknowledgement.");
      }
      return value;
    },
  });
  const check = (ms = 3000) => { now += ms; return matters.check(signal, true); };
  const { id } = await matters.launch(space, origin, { title: "Pismo", brief: "Napisz pismo", commandId }, signal,
    () => call("start", { space, commandId, text: "Napisz pismo", requireResult: true }));
  // A message held back by a restart is told apart from one that will start, also from another computer.
  const [begun] = projection.runs, state = async () => { const { status, held } = await call("result", target); return [status, held]; };
  Object.assign(begun, { status: "queued", queueHeld: true });
  assert.deepEqual(await state(), ["working", true]);
  begun.queueHeld = false;
  assert.deepEqual(await state(), ["working", undefined]);
  begun.status = "running";
  assert.ok(sent[0].outputSchema.required.includes("revision"));
  const [first] = projection.runs;
  await check();
  assert.equal(matters.read(space, id).state, "working");

  // Child completions, other agents, PR wakes and schedules all use role user but never take over.
  for (const author of [{ createdBy: "system" }, { createdBy: "agent" }, { createdBy: "user", senderThreadId: "peer" },
    { createdBy: "user", scheduledTaskId: "daily" }]) {
    projection.messages.push({ id: crypto.randomUUID(), threadId: first.threadId, runId: first.id, role: "user", ...author });
  }
  await check();

  // A correction while the run works steers it, carrying the schema for a late arrival; its report acknowledges the revision.
  assert.deepEqual(await matters.write(space, { id, text: "Zmień adres" }, { ...origin, messageId: "fix" }, signal),
    { accepted: true, revision: 2, runId: first.id });
  assert.equal(sent[1].delivery, "steer");
  assert.ok(sent[1].outputSchema.required.includes("revision"));
  finish(first, 2);
  await check();
  assert.equal(matters.read(space, id).state, "done");
  assert.equal(matters.read(space, id).runs[0].report.revision, 2);

  // A new turn must never replace yesterday's reply, republish it, or move it after a direct reply.
  const replies = () => matters.contactWork(() => true).matters[0].replies;
  const [original] = replies();
  assert.equal(original.at, now);
  assert.equal(original.text, matters.read(space, id).runs[0].report.summary);
  assert.equal(matters.contactWork(() => false).matters[0].replies, undefined);

  // A follow-up after it finished starts a new run with the report schema. Its acknowledgement is
  // lost, so the next check looks the write up instead of sending it again.
  const follow = crypto.randomUUID();
  lose = true;
  assert.equal((await matters.write(space, { id, text: "Dodaj PDF", commandId: follow }, { ...origin, messageId: "more" }, signal)).pending, true);
  await check();
  assert.deepEqual(matters.read(space, id).writes.at(-1), { revision: 3, text: "Dodaj PDF", status: "delivered", runId: "run-2" });
  assert.equal((await matters.write(space, { id, text: "Dodaj PDF", commandId: follow }, origin, signal)).accepted, true);
  assert.equal(sent.filter(message => message.messageId === follow).length, 1);
  assert.deepEqual(projection.runs[1].outputSchema, sent[0].outputSchema);
  assert.equal(matters.read(space, id).state, "working");
  finish(projection.runs[1], 3);
  await check();
  assert.equal(matters.read(space, id).runs[1].report.revision, 3);
  assert.equal(replies().length, 2);
  assert.deepEqual(replies()[0], original);
  assert.notEqual(replies()[1].id, original.id);
  const published = replies();
  // Each run that finished after Tet's correction wakes Tet once to check compliance.
  assert.equal(wakes.filter(({ text }) => /after your correction/.test(text)).length, 2);

  // A turn the person writes in the matter thread updates the matter. Two that start and finish
  // between checks both reach its history, without a report Tet required.
  await check();
  // A direct answer after a closed task must block a delayed write even before the next poll.
  begin("async-answer:question");
  await assert.rejects(matters.write(space, { id, text: "Raport?", event: wakes.at(-1).eventId }, origin, signal), { status: 403 });
  await check(60_000);
  assert.equal(matters.read(space, id).state, "working");
  finish(projection.runs[2]);
  begin("person-2");
  finish(projection.runs[3]);
  begin("person-3");
  finish(projection.runs[4]);
  await check();
  assert.deepEqual(matters.read(space, id).runs.map(run => [run.runId, run.status, run.report?.revision, run.reportRequired]),
    [["run-1", "completed", 2, true], ["run-2", "completed", 3, true], ["run-3", "completed", undefined, false],
      ["run-4", "completed", undefined, false], ["run-5", "completed", undefined, false]]);
  assert.equal(matters.contactWork(() => true).matters[0].missingReport, false);
  assert.equal(wakes.length, 2);
  assert.equal(matters.read(space, id).runs[2].continues, "run-2");
  assert.deepEqual(replies(), published);

  // An answer to a live question is recorded with its command, so a retry never sends it again.
  await check();
  await matters.write(space, { id, text: "Jeszcze jedno" }, origin, signal);
  assert.deepEqual(sent.at(-1).outputSchema, sent[0].outputSchema);
  const asking = projection.runs.at(-1);
  asking.status = "waiting";
  projection.runtimeRequests = [{ id: "tone", kind: "user_input", status: "pending", responseCapability: { type: "live" } }];
  projection.turnItems.push({ threadId: asking.threadId, runId: asking.id, requestId: "tone", type: "user_input_request",
    questions: [{ id: "tone", header: "Ton", question: "Formalnie?" }] });
  await check();
  assert.equal(matters.read(space, id).state, "question");
  const reply = crypto.randomUUID(), before = sent.length;
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await matters.write(space, { id, text: "Tak", commandId: reply, answer: true }, origin, signal), { accepted: true, answered: true });
  }
  assert.deepEqual(answered.map(response => response.answers), [{ tone: "Tak" }]);
  assert.equal(sent.length, before);

  // A previous run's open question must not prevent a journal entry from finishing and spending tell.
  projection.runtimeRequests = [{ id: "sort", kind: "user_input", status: "pending", responseCapability: { type: "message" } }];
  projection.turnItems.push({ threadId: asking.threadId, runId: asking.id, requestId: "sort", type: "user_input_request",
    questions: [{ id: "sort", question: "Sortowanie?" }] });
  finish(asking);
  await check();
  await matters.write(space, { id, text: "Wpis do dziennika", tell: true }, origin, signal);
  await check();
  assert.equal(matters.read(space, id).state, "working");
  finish(projection.runs.at(-1));
  await check();
  assert.match(sent.at(-1).text, /Wpis do dziennika$/);
  assert.deepEqual(stops, []);
  await check();
  assert.equal(matters.read(space, id).state, "done");
  assert.equal(matters.read(space, id).runs.at(-1).delivered, true);
  assert.equal(matters.read(space, id).request.questions[0].id, "sort");
  assert.equal(matters.contactWork(() => true).matters[0].request.questions[0].id, "sort");
  assert.equal(wakes.length, 3);
  assert.match(wakes.at(-1).text, /asked to be told/);
  // Without a run to stop, the card can only dismiss that question. It answers nothing, starts nothing and the matter rests.
  await check(10 * 60_000);
  assert.ok(matters.nextTimer() - now > 60_000);
  const old = matters.contactWork(() => true).matters[0];
  assert.deepEqual([old.canStop, old.canDismiss], [false, true]);
  const messages = sent.length;
  await matters.onCard({ id, spaceId: space, runId: old.runId, requestId: old.request.id, dismiss: true,
    commandId: crypto.randomUUID() }, () => true, signal);
  assert.deepEqual(stops.splice(0), ["sort"]);
  projection.runtimeRequests = [];
  await check();
  const rested = matters.contactWork(() => true).matters[0];
  assert.deepEqual([rested.state, rested.request, rested.canDismiss, rested.cardAt], ["done", undefined, false, old.cardAt]);
  assert.equal(sent.length, messages);
  assert.equal(wakes.length, 3);

  // The model can fail after the report is in. The report and its file are still the result, shown once without waking Tet.
  await matters.write(space, { id, text: "Dodaj tabelę" }, undefined, signal);
  const failing = projection.runs.at(-1), shown = replies().length;
  const pdf = { id: failing.threadId + "-" + crypto.randomUUID() + "-pdf", name: "tabela.pdf", mimeType: "application/pdf", sizeBytes: 3 };
  projection.visibleTurnItems.push({ visibility: "local", sourceItemId: "pdf", sourceThreadId: failing.threadId, item: {
    id: "pdf", threadId: failing.threadId, runId: failing.id, type: "dynamic_tool", status: "completed", updatedAt: instant(),
    toolName: "mcp__seszat__seszat_attachment_publish", output: { publishedFile: pdf } } });
  finish(failing, 99);
  failing.status = "failed";
  failing.output.value.question = "Wysłać?";
  await check();
  await check();
  assert.equal(replies().length, shown + 1);
  assert.deepEqual([replies().at(-1).text, replies().at(-1).result], ["Gotowe.", "matter/" + id + "/" + failing.id]);
  assert.equal(wakes.length, 3);
  // Tet finds a question from the report where it finds any other, and knows what the card leaves out.
  const seen = matters.read(space, id);
  assert.deepEqual(seen.request, { kind: "question", source: "report", questions: [{ question: "Wysłać?" }] });
  assert.deepEqual([seen.runs.at(-1).onCard, seen.runs.at(-1).notOnCard], [["summary", "question", "files"], ["verified"]]);

  // A direct clarification keeps the result in Tet even without a structured report.
  await matters.write(space, { id, text: "Dokończ", tell: true }, origin, signal);
  assert.ok(sent.at(-1).text.includes(JSON.stringify({ name: pdf.name, revisionId: pdf.id })));
  assert.match(sent.at(-1).text, /seszat_document_list.*revisionOf.*notVerified.*delivery.state confirmed/);
  assert.deepEqual(sent.at(-1).outputSchema, sent[0].outputSchema);
  const handed = projection.runs.at(-1);
  projection.messages.push({ id: "direct", threadId: handed.threadId, role: "user", createdBy: "user", createdAt: instant(), runId: handed.id, text: "Zmiana" });
  finish(handed);
  await check();
  await check();
  assert.equal(replies().at(-1).text, "Done.");
  assert.equal(replies().at(-1).id, "matter/" + id + "/" + handed.id);
  assert.equal(wakes.length, 4);
  assert.match(wakes.at(-1).text, /asked to be told/);
  assert.doesNotMatch(wakes.at(-1).text, /required report|after your correction/);
  await matters.write(space, { id, text: "Data?" }, origin, signal);

  // Stopping a run whose question waits in message mode closes that question first, then interrupts the run.
  const asked = projection.runs.at(-1);
  projection.runtimeRequests = [{ id: "date", kind: "user_input", status: "pending", responseCapability: { type: "message" } }];
  projection.turnItems.push({ threadId: asked.threadId, runId: asked.id, requestId: "date", type: "user_input_request",
    questions: [{ id: "date", question: "Data?" }] });
  await check();
  assert.deepEqual(await matters.stop(space, { id }, origin, signal), { accepted: true });
  assert.deepEqual(stops, ["date", asked.id]);
});

// An ended question must start a reported write. The home keeps no files, so a lost reply with files must come back to the
// person once, and a missing acknowledgement must never grant approval.
test("a card returns a lost reply with files once and keeps approvals separate from text", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const spaceId = "personal", runId = "first", calls = [], responses = [], wakes = [];
  let now = 0;
  let busy = true;
  const notices = [], published = [];
  let result = { runId, status: "waiting", request: { kind: "question", dismissible: true,
    questions: [{ id: "address", question: "Adres" }, { id: "notice", question: "Termin" }] } };
  const matters = createMatters(db, {
    home: { ready: true }, changed() { published.push(card()); }, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({ busy }), storeFiles() {},
    deliver(_, id) { notices.push(id); },
    startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
    jobResult: () => result,
    respondJob(_, __, response) { responses.push(response); },
    control(_, action, params) {
      if (action === "stop") throw Object.assign(new Error("Refused"), { status: 403 });
      assert.equal(action, "write");
      calls.push(params);
      if (params.lookup) return null;
      throw new Error("No acknowledgement");
    },
  });
  const visible = () => true;
  const card = () => matters.contactWork(visible).matters[0];
  const { id } = await matters.launch(spaceId, {}, { commandId: crypto.randomUUID(), title: "Pismo" }, signal,
    () => ({ ref: { source: "seszat", threadId: "work", environmentId: "worker" }, messageId: "brief" }));
  const check = () => { now += 3000; return matters.check(signal, true); };
  await check();
  // The question appears only on the card, with its controls, even while Tet is busy.
  const waiting = card();
  assert.equal(waiting.state, "question");
  assert.equal(waiting.request.kind, "question");
  assert.ok(published.every(item => item.state !== "question" || item.request));
  await check();
  await check();
  assert.deepEqual(notices, []);
  assert.equal(card().cardAt, waiting.cardAt);
  const reply = { id, spaceId, runId, commandId: crypto.randomUUID(), requestId: card().request.id,
    text: "Lipowa 8\nMiesiąc", answers: { address: "Lipowa 8", notice: "Miesiąc" }, files: [{ name: "umowa.pdf" }] };
  await assert.rejects(matters.onCard({ id, spaceId, stop: true, commandId: crypto.randomUUID() }, visible, signal), { status: 403 });
  assert.equal(card().request.id, reply.requestId);
  assert.equal(card().canStop, true);
  assert.equal((await matters.onCard(reply, visible, signal)).pending, true);
  assert.equal(responses[0].dismiss, true);
  assert.equal(card().state, "working");
  assert.equal(card().request, undefined);
  assert.deepEqual(card().replies, []);
  assert.equal(calls[0].report, true);
  assert.equal(calls[0].text, "Revision 2.\nAdres: Lipowa 8\nTermin: Miesiąc");
  assert.deepEqual(calls[0].files, reply.files);
  result = { runId, status: "completed", userMessageId: "brief" };
  await check();
  assert.equal(calls[1].lookup, true);
  assert.equal(calls[1].commandId, reply.commandId);
  assert.equal(card().missingReport, true);
  assert.deepEqual(wakes, []);
  busy = false;
  await check();
  assert.deepEqual(wakes, []);
  assert.equal(card().log[0].status, "returned");
  assert.deepEqual(card().replies, []);
  assert.equal(card().log[0].text, reply.text);
  assert.deepEqual(card().log[0].files, ["umowa.pdf"]);
  assert.equal((await matters.onCard(reply, visible, signal)).returned, true);
  assert.equal(calls.length, 2);
  result = { runId: "second", status: "waiting", request: { kind: "approval", prompt: "Wysłać pismo?" } };
  now += 60000;
  await check();
  const approval = { id, spaceId, runId: "second", requestId: card().request.id };
  await matters.onCard({ ...approval, text: "Tak", commandId: crypto.randomUUID() }, visible, signal);
  assert.equal(responses.length, 1);
  await matters.onCard({ ...approval, decision: "accept", commandId: crypto.randomUUID() }, visible, signal);
  assert.equal(responses[1].decision, "accept");
});

// Closing the question and sending the answer are two calls. Whichever acknowledgement is lost, the helper must get the
// answer exactly once, and never after somebody went on in the thread, the person answered again or stopped the work.
test("an answer on a card reaches the helper once when the connection drops", async () => {
  const signal = AbortSignal.timeout(5000), spaceId = "personal", visible = () => true;
  async function lose(at, meanwhile) {
    using db = new DatabaseSync(":memory:");
    const request = { id: "ask", kind: "question", dismissible: true, questions: [{ id: "address", question: "Adres" }] };
    const brief = { id: "brief", at: 1 }, sent = [], wakes = [];
    let now = 0, offline = false, open = true, arriving = at.startsWith("sending slowly"), result = { runId: "one", status: "waiting", userMessageId: "brief", inputs: [brief], request };
    const drop = () => { offline = true; throw Object.assign(new Error("Connection lost."), { status: 503 }); };
    const online = () => { if (offline) throw Object.assign(new Error("Offline."), { status: 503 }); };
    const matters = createMatters(db, {
      home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
      allowed: () => true, jobInSpace: () => true, recent: () => ({}), storeFiles() {},
      startEvent: (s, event, signal, claim) => captureWake(matters, wakes, event, claim),
      jobResult: () => { online(); return result; },
      respondJob(_, __, { dismiss }) {
        online();
        assert.equal(dismiss, true);
        if (at === "before closing" && !offline && open) { at = null; drop(); }
        if (!open) throw Object.assign(new Error("This job request changed."), { status: 409 });
        open = false;
        result = { ...result, status: "completed", request: undefined };
        if (at === "closing") { at = null; drop(); }
      },
      control(_, action, { text, commandId, lookup }) {
        online();
        // The turn that asked has ended, so there is only its question to close.
        if (action === "stop") throw Object.assign(new Error("This job is no longer running."), { status: 409 });
        const found = sent.find(row => row.commandId === commandId);
        if (lookup && found && arriving) { arriving = false; return { pending: true }; }
        if (lookup || found) return found ? { runId: "two" } : null;
        if (at === "before sending") { at = null; drop(); }
        sent.push({ commandId, text });
        result = { runId: "two", status: "working", userMessageId: commandId,
          inputs: at === "sending slowly, cut off" ? [brief] : [brief, { id: commandId, at: 2, answers: true }] };
        if (at?.startsWith("sending")) { at = null; drop(); }
        return { runId: "two" };
      },
    });
    const card = () => matters.contactWork(visible).matters[0];
    const check = async () => { now += 60_000; await matters.check(signal, true); };
    const { id } = await matters.launch(spaceId, {}, { commandId: crypto.randomUUID(), title: "Pismo" }, signal,
      () => ({ ref: { source: "seszat", threadId: "work", environmentId: "worker" }, messageId: "brief" }));
    await check();
    const reply = { id, spaceId, runId: "one", commandId: crypto.randomUUID(), requestId: card().request.id,
      text: "Lipowa 8", answers: { address: "Lipowa 8" }, files: [] };
    assert.equal((await matters.onCard(reply, visible, signal)).pending, true);
    await check();
    assert.equal(card().log[0].status, "unconfirmed");
    offline = false;
    await meanwhile?.({ matters, card, id, db, turn: next => { result = { ...result, ...next }; } });
    await check();
    await check();
    assert.deepEqual(wakes, []);
    return { sent: sent.map(row => row.text), status: card().log[0].status, receipt: await matters.onCard(reply, visible, signal),
      stored: db.prepare("SELECT data FROM tet_matters").get().data.includes("Adres") };
  }
  for (const at of ["before closing", "closing", "before sending", "sending", "sending slowly", "sending slowly, cut off"]) {
    const { sent, status, receipt, stored } = await lose(at);
    assert.deepEqual([at, sent, status, receipt.accepted, stored], [at, ["Revision 2.\nAdres: Lipowa 8"], "delivered", true, false]);
  }
  // The person writes to the turn that asked, or another agent starts a new one. Its message is no input of the person.
  for (const next of [{ inputs: [{ id: "brief", at: 1 }, { id: "async-answer:ask", at: 2, answers: true }] }, { runId: "agent", status: "working" }]) {
    const { sent, status } = await lose("closing", ({ turn }) => turn(next));
    assert.deepEqual([sent, status], [[], "returned"]);
  }
  // The version before gives the answer up but leaves its message behind.
  const downgraded = await lose("closing", ({ db }) => db.exec("UPDATE tet_matters SET data=json_set(data,'$.changes[0].returned',json('true'))"));
  assert.deepEqual([downgraded.sent, downgraded.status], [[], "returned"]);
  const again = await lose("before closing", ({ matters, card, id }) => matters.onCard({ id, spaceId, runId: "one", commandId: crypto.randomUUID(),
    requestId: card().request.id, text: "Lipowa 9", answers: { address: "Lipowa 9" }, files: [] }, visible, signal));
  assert.deepEqual([again.sent, again.status], [["Revision 3.\nAdres: Lipowa 9"], "returned"]);
  const stopped = await lose("before closing", ({ matters, id }) =>
    matters.onCard({ id, spaceId, stop: true, commandId: crypto.randomUUID() }, visible, signal));
  assert.deepEqual([stopped.sent, stopped.status], [[], "returned"]);
});

// A shorter history on an upgraded home must not invalidate a reply or publish the same answer twice.
test("a reply survives a resting poll with a shorter input history", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  let now = 0, checking = false;
  const result = { runId: "one", status: "completed", userMessageId: "brief",
    inputs: [{ id: "old", at: 1 }, { id: "brief", at: 2 }, { id: "async-answer:question", at: 3 }],
    report: { summary: "Done", verified: [], notVerified: [], files: [], revision: 1 } };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}),
    async jobResult(_, work, signal, options) {
      if (options.inputsOnly) return { status: "unknown" };
      if (checking) {
        started.resolve();
        await resume.promise;
      }
      return result;
    },
    control: () => ({ runId: "two" }),
  });
  const spaceId = "personal", ref = { source: "seszat", environmentId: "worker", threadId: "work" };
  const { id } = await matters.launch(spaceId, {}, { commandId: crypto.randomUUID(), title: "Test" }, signal,
    () => ({ ref, messageId: "brief" }));
  db.exec("UPDATE tet_matters SET data=json_remove(data,'$.delegated')");
  now += 60000;
  await matters.check(signal, true);
  assert.equal(matters.contactWork(() => true).matters[0].replies.length, 1);
  result.inputs.splice(-2);
  checking = true;
  now += 60000;
  const poll = matters.check(signal, true);
  await started.promise;
  const reply = matters.onCard({ id, spaceId, runId: "one", text: "Next", commandId: crypto.randomUUID() }, () => true, signal);
  resume.resolve();
  await poll;
  assert.equal((await reply).accepted, true);
  assert.deepEqual(matters.contactWork(() => true).matters[0].replies.map(r => [!!r.own, r.text]), [[false, "Done"], [true, "Next"]]);

  // Upgrading a private thread must never insert its old answer into Tet, even on a fresh poll.
  db.exec("UPDATE tet_matters SET data=json_set(json_remove(data,'$.runs[0].publishedAt','$.changes[0].publishedAt'),'$.driver','person')");
  now += 60000;
  await matters.check(signal, true);
  assert.deepEqual(matters.contactWork(() => true).matters[0].replies, []);
  assert.equal(matters.contactWork(() => true).matters[0].added, true);
  assert.equal(matters.read(spaceId, id).runs[0].report.summary, "Done");

  // A long thread with large writes must keep its newest report within the tool result limit.
  const text = "語".repeat(64000);
  const runs = Array.from({ length: 60 }, (_, i) => ({ runId: String(i), answer: text.slice(0, 4000), report: result.report }));
  db.prepare("UPDATE tet_matters SET data=json_set(data,'$.runs',json(?),'$.brief',?,'$.changes[0].text',?)")
    .run(JSON.stringify(runs), text, text);
  const read = matters.read(spaceId, id);
  assert.ok(Buffer.byteLength(JSON.stringify(read)) < 96000);
  assert.equal(read.olderRuns + read.runs.length, runs.length);
  const { onCard, notOnCard, ...newest } = read.runs.at(-1);
  assert.deepEqual(newest, runs.at(-1));
});

// A matter resting past its week was never asked about again, so its kept files outlived a purge of its thread forever.
test("a resting matter's kept files and card go once its work host answers that the purged thread is not found", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  const day = 24 * 3600_000, forgotten = [];
  let now = 0, reachable = true;
  const file = { messageId: "reply", fileId: "f1", name: "pismo.pdf", mime: "application/pdf", size: 3 };
  // Seszat answers a purged thread's snapshot with this error.
  const notFound = new SeszatHttpError({ requestUrl: "https://worker.invalid", reason: "api", detail: "Not found.", status: 404,
    apiError: new EnvironmentResourceNotFoundError({ code: "not_found", reason: "thread_not_found", traceId: "trace" }) });
  const worker = { ready: true, environmentId: "worker", client: {
    getState: async () => ({ phase: "connected", environmentId: "worker", generation: 1 }),
    getDescriptor: async () => ({ environmentId: "worker" }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }),
    threads: { getSnapshot: async () => { throw notFound; } },
  } };
  let result = { runId: "one", status: "completed", userMessageId: "brief", files: [file],
    report: { summary: "Pismo gotowe.", verified: [], notVerified: [], files: [], revision: 1 } };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + 60000).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), storeFiles() {}, forgetFiles: id => forgotten.push(id),
    jobResult(_, work, signal) {
      if (!reachable) throw Object.assign(new Error("Could not confirm work on this host."), { status: 503 });
      return result ?? workResult(worker, { threadId: work.ref.threadId, messageId: work.messageId }, signal);
    },
  });
  const { id } = await matters.launch("personal", { source: "seszat", environmentId: "home", threadId: "tet", messageId: "ask" },
    { commandId: crypto.randomUUID(), title: "Pismo" }, signal,
    () => ({ ref: { source: "seszat", threadId: "work", environmentId: "worker" }, messageId: "brief" }));
  const check = async (ms = 60_000) => { now += ms; await matters.check(signal, true); };
  await check();
  await check(8 * day);
  assert.equal(matters.contactWork(() => true).matters[0].state, "done");
  assert.equal(matters.nextTimer(), now + day);
  // The thread is purged, but an unreachable host proves nothing.
  result = null;
  reachable = false;
  await check(day);
  assert.equal(matters.contactWork(() => true).matters.length, 1);
  assert.deepEqual(forgotten, []);
  reachable = true;
  await check(day);
  assert.deepEqual(matters.contactWork(() => true).matters, []);
  assert.deepEqual(forgotten, [id]);
});

// Moving a thread that already has a matter (adopted or started by Tet and added to Chats) must let Tet take it over
// again from any Space that sees both the thread and the matter's Space, while never naming or opening a hidden matter.
test("adopting a moved thread returns its existing matter only when the asking Space can see both", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000);
  let now = 0, receipts = 0;
  const spaces = new Map([
    ["personal", { seesOthers: true, visibleToOthers: true }],
    ["work", { seesOthers: true, visibleToOthers: true }],
    ["secret", { seesOthers: true, visibleToOthers: false }],
    ["isolated", { seesOthers: false, visibleToOthers: true }],
  ]);
  const canSee = (reader, source) => reader === source || !!(spaces.get(reader)?.seesOthers && spaces.get(source)?.visibleToOthers);
  const threadSpaces = new Map();
  let onJobResult = null, onUpdateWake = null;
  let result = { runId: "run-1", status: "working" };
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now,
    updateWake: async () => {
      if (onUpdateWake) await onUpdateWake();
      return new Date(now + 60000).toISOString();
    },
    allowed: (target, origin) => canSee(origin.requestedIn ?? target, target),
    jobInSpace: (space, ref) => canSee(space, threadSpaces.get(ref.threadId)),
    spaceOpen: canSee,
    recent: () => ({}),
    jobResult: async () => {
      if (onJobResult) await onJobResult();
      return result;
    },
    control: () => ({}),
  });
  const adopt = (threadSpace, askingSpace, ref, tell = false) =>
    matters.adopt(threadSpace, { messageId: crypto.randomUUID(), requestedIn: askingSpace }, ref, "Worker", tell, signal, () => {
      receipts++;
      return { title: "Thread " + ref.threadId, agent: "Codex", messageId: null };
    });

  // 1. Adopted thread moves from personal to work: re-adopting from work or personal returns the same matter.
  const moved = { source: "seszat", environmentId: "worker", threadId: "moved" };
  threadSpaces.set("moved", "personal");
  const first = await adopt("personal", "personal", moved);
  assert.equal(receipts, 1);
  threadSpaces.set("moved", "work");
  const fromWork = await adopt("work", "work", moved, true);
  assert.equal(fromWork.id, first.id);
  assert.equal(receipts, 1);
  assert.equal(matters.tell("personal", first.id), true);
  const fromPersonal = await adopt("work", "personal", moved);
  assert.equal(fromPersonal.id, first.id);
  assert.equal(receipts, 1);
  // A Space that does not see personal cannot open the personal matter even if the thread moves into it.
  threadSpaces.set("moved", "isolated");
  await assert.rejects(adopt("isolated", "isolated", moved), { status: 403, message: /Agent thread unavailable/ });
  assert.equal(receipts, 1);
  // Moving the thread into a hidden Space makes the personal matter unreachable.
  threadSpaces.set("moved", "secret");
  await assert.rejects(adopt("secret", "secret", moved), { status: 403, message: /Agent thread unavailable/ });
  assert.equal(receipts, 1);

  // 2. A thread Tet started and that was added to Chats moves to another Space: taking it over returns that matter.
  const addedRef = { source: "seszat", environmentId: "worker", threadId: "delegated" };
  threadSpaces.set("delegated", "work");
  const launched = await matters.launch("work", { messageId: crypto.randomUUID(), requestedIn: "work" },
    { commandId: crypto.randomUUID(), title: "Delegated" }, signal, () => ({ ref: addedRef, messageId: "brief" }));
  // Before Add to chats, another Space cannot take over a private helper.
  threadSpaces.set("delegated", "personal");
  await assert.rejects(adopt("personal", "personal", addedRef), { status: 403, message: /Agent thread unavailable/ });
  assert.equal(receipts, 1);
  await matters.onCard({ id: launched.id, spaceId: "work", commandId: crypto.randomUUID(), addToChats: true }, () => true, signal);
  const reused = await adopt("personal", "personal", addedRef);
  assert.equal(reused.id, launched.id);
  assert.equal(receipts, 1);

  // 3. A matter agreed in a hidden Space is never named or opened from a Space that cannot see it.
  const secretRef = { source: "seszat", environmentId: "worker", threadId: "secret-thread" };
  threadSpaces.set("secret-thread", "secret");
  const secretMatter = await adopt("secret", "secret", secretRef);
  assert.equal(receipts, 2);
  threadSpaces.set("secret-thread", "personal");
  await assert.rejects(adopt("personal", "personal", secretRef), err =>
    err.status === 403 && !/moved to another Space|secret/i.test(err.message));
  assert.equal(receipts, 2);
  // The hidden Space itself can still see both the thread in personal and its own matter.
  assert.equal((await adopt("personal", "secret", secretRef)).id, secretMatter.id);

  // 4. If the matter's Space becomes hidden while adopt is checking the existing matter or confirming its wake, refuse.
  threadSpaces.set("moved", "personal");
  spaces.set("work", { seesOthers: true, visibleToOthers: true });
  onJobResult = () => { spaces.get("work").visibleToOthers = false; };
  await assert.rejects(adopt("personal", "personal", addedRef, true), { status: 403, message: /Agent thread unavailable/ });
  onJobResult = null;
  spaces.get("work").visibleToOthers = true;
  onUpdateWake = () => { spaces.get("work").visibleToOthers = false; };
  await assert.rejects(adopt("personal", "personal", addedRef, false), { status: 403, message: /Agent thread unavailable/ });
  onUpdateWake = null;
});

// Catches helpers' threads that stay open for ever, one closed over a question or the person's words, and one that closes
// again after the person opened it.
test("a helper's thread closes an hour after its work, unless the person has a part in it", async () => {
  using db = new DatabaseSync(":memory:");
  const signal = AbortSignal.timeout(5000), space = "personal", minute = 60_000;
  let now = 0;
  const results = {}, asked = [], replies = {};
  const matters = createMatters(db, {
    home: { ready: true }, changed() {}, now: () => now, updateWake: () => new Date(now + minute).toISOString(),
    allowed: () => true, jobInSpace: () => true, recent: () => ({}), startEvent() {},
    jobResult: (_, { ref }) => results[ref.threadId],
    control(_, action, { ref, known, settled, commandId }) {
      if (action === "write") return { runId: commandId };
      asked.push([ref.threadId, settled ?? known]);
      return replies[ref.threadId] ?? { settled: true };
    },
  });
  const launch = async (threadId, result) => {
    results[threadId] = { runId: threadId + "-run", status: "completed", userMessageId: "brief", ...result };
    return (await matters.launch(space, { threadId }, { commandId: crypto.randomUUID(), title: threadId }, signal,
      () => ({ ref: { source: "seszat", threadId, environmentId: "worker" }, messageId: "brief" }))).id;
  };
  const report = { summary: "Gotowe.", verified: [], notVerified: [], files: [], revision: 1 };
  const done = await launch("done", { report });
  await launch("asks", { report: { ...report, question: "Kiedy?" } });
  await launch("led", { report, inputs: [{ id: "brief" }, { id: "own" }] });
  await launch("found", { report });
  await launch("away", { report });
  replies.found = { settled: false, person: true };
  replies.away = { settled: false };
  const pass = async time => { now += time; await matters.check(signal, true); await matters.check(signal, true); };
  await pass(minute);
  await pass(30 * minute);
  assert.deepEqual(asked, []);
  await pass(40 * minute);
  assert.deepEqual(asked.splice(0).sort(), [["away", ["brief"]], ["done", ["brief"]], ["found", ["brief"]]]);
  delete replies.away;
  await pass(61 * minute);
  assert.deepEqual(asked.splice(0), [["away", ["brief"]]]);
  await pass(8 * 24 * 60 * minute);
  assert.deepEqual(asked, []);
  // Another turn opens the thread again, and it closes after that one as well.
  const commandId = crypto.randomUUID();
  await matters.write(space, { id: done, commandId, text: "Jeszcze podpis" }, undefined, signal);
  results.done = { runId: commandId, status: "completed", userMessageId: commandId, report: { ...report, revision: 2 } };
  await pass(minute);
  await pass(61 * minute);
  assert.deepEqual(asked.splice(0), [["done", ["brief", commandId]]]);
  // In the person's chats a closed thread would be out of sight.
  await matters.onCard({ id: done, spaceId: space, commandId: crypto.randomUUID(), addToChats: true }, () => true, signal);
  assert.deepEqual(asked, [["done", false]]);
});

// Catches a thread closed over the person's words or pin, over a pull request it waits for, or by a home it never worked for.
test("a work host closes only a thread nobody else has a part in", async t => {
  const environmentId = "work", sent = [];
  const server = { onclose() {}, async send(data) { peer.onmessage(data); } };
  const peer = { async send(data) { server.onmessage(data); } };
  let thread, messages, older, refuses;
  const capabilities = {};
  const client = {
    getState: async () => ({ phase: "connected", environmentId, generation: 1 }),
    getDescriptor: async () => ({ environmentId }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }),
    getConfig: async () => ({ environment: { capabilities } }),
    threads: {
      getSnapshot: async () => ({ snapshotSequence: 7, projection: { thread, messages, visibleTurnItems: [] }, historyCursor: older && "older", hasMoreHistory: !!older }),
      getHistoryPage: async (id, { cursor }) => { assert.equal(cursor, "older"); return older; },
      dispatch: async command => { sent.push([command.type, command.threadId, command.onlyIfIdle, ...(command.discardFiles ? ["discard", command.discardFiles.snapshotSequence] : [])]); if (refuses && command.discardFiles) throw new Error("Changed"); },
      unsettle: async id => { sent.push(["thread.unsettle", id]); },
    },
  };
  serveWork(server, ":memory:", "grant", { client, ready: true, environmentId, personal: true });
  t.after(() => server.onclose());
  const call = workClient(peer);
  assert.equal((await call("hello")).settle, true);
  const space = "personal";
  const { ref: { threadId }, messageId } = await call("prepare", { space, commandId: crypto.randomUUID() });
  const settle = (more, own = {}) => {
    thread = { id: threadId, lineage: {}, ...more };
    messages = [{ id: messageId, threadId, role: "user", createdBy: "user", text: "Brief" },
      { id: "wake", threadId, role: "user", createdBy: "agent", text: "Merged." }, ...own.messages ?? []];
    return call("settle", { space, threadId, known: [messageId], ...own.fields });
  };
  assert.deepEqual(await settle({}, { messages: [{ id: "own", threadId, role: "user", createdBy: "user", text: "Wait" }] }), { settled: false, person: true });
  for (const more of [{ settledOverride: "active" }, { pinnedAt: "now" }, { snoozedUntil: "later" }, { autoSettleDisabledAt: "now" }, { limitRecovery: { autoResume: true } }, { pullRequests: [{ watch: {} }] }])
    assert.deepEqual(await settle(more), { settled: false });
  assert.deepEqual(await settle({ settledAt: "now" }), { settled: true });
  // A long thread leaves its older messages out of the snapshot.
  const early = { type: "user_message", threadId, messageId: "early", createdBy: "user", text: "Wait" };
  older = { items: [{ sourceThreadId: threadId, item: early }], messages: [], nextCursor: null, hasMoreHistory: false };
  assert.deepEqual(await settle({}), { settled: false, person: true });
  older = { items: [], messages: [], nextCursor: "older", hasMoreHistory: true };
  assert.deepEqual(await settle({}), { settled: false });
  older = undefined;
  assert.deepEqual(sent, []);
  assert.deepEqual(await settle({}), { settled: true });
  assert.deepEqual(await settle({ settledAt: "now" }, { fields: { known: undefined, settled: false } }), { settled: false });
  assert.deepEqual(sent.splice(0), [["thread.settle", threadId, true], ["thread.unsettle", threadId]]);
  // A scheduled thread that works out of sight comes onto the list the same way.
  assert.deepEqual(await settle({ background: true }, { fields: { known: undefined, settled: false } }), { settled: false });
  assert.deepEqual(sent.splice(0), [["thread.unsettle", threadId]]);
  // Files are given up only where the computer can, also of a closed thread, and never of one the person has a part in.
  const own = { messages: [{ id: "own", threadId, role: "user", createdBy: "user", text: "Wait" }], fields: { discard: true } };
  const discard = more => settle(more, { fields: { discard: true } });
  assert.deepEqual(await discard({ settledAt: "now" }), { settled: true });
  assert.deepEqual(sent, []);
  assert.deepEqual(await discard({}), { settled: true });
  assert.deepEqual(sent.splice(0), [["thread.settle", threadId, true]]);
  capabilities.threadSettleDiscardFiles = true;
  assert.deepEqual(await settle({}), { settled: true });
  assert.deepEqual(sent.splice(0), [["thread.settle", threadId, true]]);
  assert.deepEqual(await settle({}, own), { settled: false, person: true });
  assert.deepEqual(await settle({ settledAt: "now" }, own), { settled: true, person: true });
  assert.deepEqual(await discard({ settledOverride: "active" }), { settled: false, discarded: false });
  assert.deepEqual(await discard({ settledAt: "now", archivedAt: "now" }), { settled: true, discarded: false });
  older = { items: [], messages: [], nextCursor: "older", hasMoreHistory: true };
  assert.deepEqual(await discard({ settledAt: "now" }), { settled: true, discarded: false });
  older = undefined;
  assert.deepEqual(sent, []);
  for (const more of [{}, { settledAt: "now" }]) assert.deepEqual(await discard(more), { settled: true, discarded: true });
  assert.deepEqual(sent.splice(0), Array(2).fill(["thread.settle", threadId, true, "discard", 7]));
  // The person closed or opened the thread after the caretaker had looked, whether or not files are at stake.
  for (const fields of [{ discard: true }, { discard: false }]) {
    assert.deepEqual(await settle({ settledAt: "now" }, { fields: { ...fields, expected: false } }), { settled: true, discarded: false });
    assert.deepEqual(await settle({}, { fields: { ...fields, expected: true } }), { settled: false, discarded: false });
  }
  assert.deepEqual(sent, []);
  for (const expected of [false, true])
    assert.deepEqual(await settle(expected ? { settledAt: "now" } : {}, { fields: { discard: true, expected } }), { settled: true, discarded: true });
  assert.equal(sent.splice(0).length, 2);
  // Somebody else's pin keeps the files, and only them.
  const guest = { personalStates: { guest: { pinnedAt: "now" } } };
  assert.deepEqual(await discard(guest), { settled: true, discarded: false });
  assert.deepEqual(await discard({ ...guest, settledAt: "now" }), { settled: true, discarded: false });
  assert.deepEqual(sent.splice(0), [["thread.settle", threadId, true]]);
  // The computer saw a change since this read. An open thread is asked about again, a closed one keeps its files.
  refuses = true;
  await assert.rejects(discard({}));
  assert.deepEqual(await discard({ settledAt: "now" }), { settled: true, discarded: false });
  sent.length = 0;
  await assert.rejects(call("settle", { space: "other", threadId, known: [] }), { status: 403 });
  await assert.rejects(call("settle", { space, threadId: "stranger", known: [] }), { status: 403 });
});
