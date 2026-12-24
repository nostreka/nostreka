// SPDX-License-Identifier: MPL-2.0
// An agent asks for a person on a page. Seszat answers once Browser has the page back, so the client only has to show
// the question where the person is, in words that give nothing away.
import assert from "node:assert/strict";
import test from "node:test";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { handBacks, jobKey, jobRequest, pageLost, pageNeed, pageSite, pageStep } from "../client/view/integration.js";

const environmentId = "host", tab = "page";
const page = { tabId: tab, remoteBrowser: { browser: "browser", worker: "boot", peer: "work", thread: "thread", tab },
  origin: "https://www.shop.example", step: "code", field: "kept", private: true };
const answers = { takeover: "The page is yours again" };

function seszat(threadId, asked = page, id = "takeover") {
  const thread = { id: threadId, modelSelection: { model: "test", instanceId: "codex" } };
  const request = { id: "request", status: "pending", kind: "user_input", userOnly: true, responseCapability: { type: "message" } };
  const item = { type: "user_input_request", threadId, requestId: request.id, responseMode: "message", ...(asked && { page: asked }),
    questions: [{ id, header: "Takeover", question: "Enter the code", options: [{ label: answers.takeover }] }] };
  const projection = { thread, messages: [], runs: [], subagents: [], visibleTurnItems: [], turnItems: [item], runtimeRequests: [request] };
  const heard = [];
  return { projection, item, heard, threads: {
    getSnapshot: async () => ({ projection: structuredClone(projection) }),
    async respondToRequest(id, { requestId, answers }) {
      assert.deepEqual([id, requestId], [threadId, request.id]);
      heard.push(answers);
    },
  } };
}

async function open(t, engine, threadId) {
  const providers = [{ instanceId: "codex", driver: "codex", enabled: true, installed: true, models: [] }];
  const client = { threads: engine.threads, async *subscribe(method, input, { signal }) {
    const thread = { id: threadId, modelSelection: { model: "test", instanceId: "codex" } };
    yield { kind: "snapshot", snapshotSequence: 1, projection: threadId === engine.projection.thread.id ? engine.projection :
      { ...engine.projection, thread, turnItems: [], runtimeRequests: [] } };
    yield { kind: "synchronized" };
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
  } };
  const threads = new Map([["thread", { id: "thread", tabs: [{ kind: "preview", tabId: tab, remoteBrowser: page.remoteBrowser }] }], ["child", { id: "child", title: "Buyer", parentId: "thread", nested: true, asks: "request:1" }],
    ["stranger", { id: "stranger" }]]);
  const host = { environmentId, client, ready: true, controller: new AbortController(), browserOperator: "work", projects: [], threads, config: { providers, settings: {}, environment: { capabilities: {} } } };
  let state, wake = () => {};
  const app = workspace({ hosts: new Map([[environmentId, host]]), emit(type, data) {
    if (type === "view" && data.update.state) { ({ state } = data.update); wake(); }
  } });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId, threadId });
  const until = async (check = state => !state.loading) => { while (!state || !check(state)) await new Promise(resolve => { wake = resolve; }); return state; };
  await until();
  return { app, until, threads, host };
}

// The parent's agent must not answer for the person, so the person has to see the question where they work.
test("a subagent's page request waits in its parent and takes words in its own thread", { timeout: 5000 }, async t => {
  const engine = seszat("child"), { app, until } = await open(t, engine, "thread");
  const { requests: [request] } = await until(state => state.requests.length);
  assert.deepEqual([request.childId, request.job, request.page], ["child", "Buyer", page]);
  // For example why it cannot be done.
  await app.call("view", "respond", { threadId: "thread", requestId: "request", answers: { takeover: "I have no phone here." } });
  assert.deepEqual(engine.heard, [{ takeover: "I have no phone here." }]);
  // Its parent answers any other question.
  const quiet = await open(t, seszat("child", null, "secret"), "thread");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await quiet.until(() => true)).requests.length, 0);
});

// Only the parent's tabs change when the person opens an expired page again.
test("a subagent's page request follows its page to another tab", { timeout: 8000 }, async t => {
  const engine = seszat("child"), { app, until, threads, host } = await open(t, engine, "thread");
  await until(state => state.requests.length);
  const list = tabId => { Object.assign(threads.get("thread"), { tabs: [{ kind: "preview", tabId, remoteBrowser: page.remoteBrowser }] });
    app.changed(host, [threads.get("thread")]); };
  const shows = tabId => until(state => state.requests[0]?.page.tabId === tabId);
  engine.item.page = { ...page, tabId: "second" };
  list("second");
  await shows("second");
  // The list can be a moment ahead of the question.
  list("third");
  await new Promise(resolve => setTimeout(resolve, 100));
  engine.item.page = { ...page, tabId: "third" };
  await shows("third");
});

// The card can still list a request that was just answered. Nothing may lead the person into it, or answer it, again.
test("a request ends with its hand-back, and an attempt that came too late outlives the view", async t => {
  Object.assign(globalThis, { document: { documentElement: { dataset: {} } }, window: new EventTarget() });
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
  });
  const { firstFocus, helpHere, isOver, leave, markReturned, missed, rearm, reopenedHelp, takesControl, waitingRequests } = await import("../client/view/page-request.js");
  const tab = { kind: "preview", tabId: "page", remoteBrowser: page.remoteBrowser };
  const card = (id, more) => ({ id, page: { ...page, ...more }, questions: [{ id: "takeover", header: "Takeover", question: "Enter " + id }] });
  const state = { requests: [card("page:1"), card("page:2", { tabId: "other" }), { id: "plain", questions: [] }],
    matters: [{}, { request: { ...card("hash"), requestId: "page:3" } }] };
  const waits = () => waitingRequests(tab, state).map(row => [row.request, row.instruction]);
  // An older home sends only an ID of its own. Nothing can name the question for Browser, but it still ends.
  const older = { matters: [{ request: card("own") }] }, [unnamed] = waitingRequests(tab, older);
  assert.deepEqual([unnamed.request, unnamed.key], [undefined, "own"]);
  assert.equal(markReturned(helpHere(unnamed).key), true);
  assert.deepEqual(waitingRequests(tab, older), []);
  assert.deepEqual(waits(), [["page:1", "Enter page:1"], ["page:3", "Enter hash"]]);
  assert.deepEqual(waitingRequests({ kind: "device", deviceId: "pixel" }, state), []);
  const help = helpHere(waitingRequests(tab, state)[0]), again = reopenedHelp(help, { tabId: "new" });
  assert.equal(firstFocus(help, tab), true);
  // Coming to a page this way takes nothing by itself.
  const agent = { controller: "agent", private: false };
  assert.equal(takesControl(help, agent, true), false);
  assert.equal(rearm(help, 4), true);
  assert.equal(missed(help), 4);
  assert.equal(takesControl(help, agent, true), true);
  leave(help);
  assert.equal(rearm(help, 5), false);
  assert.deepEqual([markReturned("page:1"), markReturned("page:1"), markReturned(undefined)], [true, false, false]);
  assert.deepEqual([isOver(help), isOver(again), firstFocus(help, tab)], [true, true, false]);
  assert.deepEqual(waits(), [["page:3", "Enter hash"]]);
});

// Seszat sends the agent English words of its own. The conversation must not show them as the person's.
test("handing a page back reads in the person's language, and words of their own stay as written", async () => {
  const { transcript } = await import("../build/seszat/client/transcript.mjs");
  const { withHandBacks } = await import("../client/view/details.js");
  const pl = (english, polish) => polish, wrapped = words => `Page request for tab ${tab}\n${words}\nTake a fresh preview_snapshot before continuing.`;
  const shown = (words, { recorded = true, asked = page, id = asked ? "takeover" : "other" } = {}) => {
    const thread = { id: "thread", modelSelection: { model: "test" } }, at = "2026-01-01T00:00:00Z";
    const question = { type: "user_input_request", ...(asked && { page: asked }), questions: [{ id, question: "Wpisz kod", options: [{ label: answers.takeover }] }],
      questionAnswer: { requestId: asked ? "page:1" : "tone", answers: { [id]: words } } };
    const message = { type: "user_message", messageId: "async-answer:" + (asked ? "page:1" : "tone"), text: asked ? wrapped(words) : words, attachments: [] };
    const { messages } = transcript({ thread, runs: [], runtimeRequests: [], messages: [], turnItems: [],
      visibleTurnItems: (recorded ? [question, message] : [message]).map(item => ({ sourceThreadId: thread.id, item: { ...item, updatedAt: at } })) }, "host");
    const [{ text, answers: said }] = withHandBacks(messages, pl);
    return [text, said?.[0].answer];
  };
  assert.deepEqual(shown(answers.takeover), ["Oddaję stronę.", "Oddaję stronę."]);
  assert.deepEqual(shown(answers.takeover, { recorded: false }), ["Oddaję stronę.", undefined]);
  assert.deepEqual(shown("Nie mam telefonu."), ["Nie mam telefonu.", "Nie mam telefonu."]);
  assert.equal(shown(answers.takeover, { asked: null, id: "takeover" })[1], "Oddaję stronę.");
  // The same words in answer to an ordinary question are the person's own, also before its record arrives.
  assert.deepEqual(shown(answers.takeover, { asked: null, recorded: false }), [answers.takeover, undefined]);
  assert.equal(shown(answers.takeover, { asked: null })[1], answers.takeover);

  const plain = [{ id: "1", role: "user", text: answers.takeover }];
  assert.equal(withHandBacks(plain, pl), plain);
});

// Seszat can be newer than this app, whose contracts then drop the page. The ready answer would tell the agent that a
// page is back although nobody was there, and a notification would show the agent's own words.
test("a question that lost its page offers no ready answer and stays generic", { timeout: 5000 }, async t => {
  const Schema = await import("../build/seszat/node_modules/effect/dist/Schema.js");
  const { OrchestrationV2TurnItem } = await import("../build/seszat/node_modules/@seszat/contracts/dist/index.js");
  const { describeThread } = await import("../build/seszat/client/notices.mjs");
  const { pendingRequests } = await import("../build/seszat/client/transcript.mjs");
  const at = "2026-12-24T00:00:00.000Z", id = "page:1";
  const sent = { id: "item", threadId: "thread", runId: "run", nodeId: "node", providerThreadId: null, providerTurnId: null, nativeItemRef: null,
    parentItemId: null, ordinal: 1, status: "waiting", title: null, startedAt: at, completedAt: null, updatedAt: at, type: "user_input_request",
    requestId: id, responseMode: "message", page, questions: [{ id: "takeover", header: "Takeover", question: "Pay at /checkout?token=1",
      options: [{ label: answers.takeover, description: "Let the agent go on." }], allowCustomAnswer: true }] };
  const decoded = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2TurnItem))(sent);
  const describe = async item => {
    const projection = { thread: { id: "thread" }, turnItems: [item], runtimeRequests: [{ id, kind: "user_input", status: "pending", responseCapability: { type: "message" } }] };
    const said = await describeThread({ threads: { getSnapshot: async () => ({ projection }) } }, { id: "thread" }, { kind: "question", requestId: id });
    return [pendingRequests(projection)[0], said];
  };
  const { page: _, ...without } = decoded;
  const [lost, generic] = await describe(without);
  assert.equal(pageLost(lost), true);
  assert.deepEqual(generic, { text: "Waiting for your answer.", bare: true });
  // Whichever contracts this app has, the question arrives whole or falls back.
  const [asked, said] = await describe(decoded);
  if (decoded.page) assert.deepEqual([pageLost(asked), said.page.tabId], [false, tab]);
  else assert.deepEqual([pageLost(asked), said], [true, generic]);
  // Tet gives a helper's question an ID of its own. A helper that writes its question itself keeps today's way.
  assert.equal(pageLost({ ...lost, id: "hash" }), true);
  assert.equal(pageLost({ id: "hash", questions: [{ id: "takeover", header: "Takeover", options: [{ label: "Done" }] }] }), false);
  // It still reaches the person in the parent of a subagent.
  const { until } = await open(t, seszat("child", null), "thread");
  assert.equal((await until(state => state.requests.length)).requests[0].childId, "child");
});

// The ready answer may appear only where it is true: this client handed the page back and nobody here took it again.
test("only a confirmed hand-back of a request counts, and only while the page stays back", () => {
  let now = 0, heard = 0;
  const log = handBacks(() => now), stop = log.subscribe(() => heard++);
  assert.equal(log.changed("page", { take: true }), false);
  assert.equal(log.changed("page", { take: false }), false);
  assert.equal(log.changed("page", { take: false, request: "one" }), true);
  assert.deepEqual([log.at("one"), log.at("other")], [0, undefined]);
  now = 10;
  assert.equal(log.changed("other", { take: true }), false);
  assert.equal(log.changed("page", { take: true }), true);
  assert.equal(log.at("one"), undefined);
  now = 20;
  assert.equal(log.changed("page", { take: false }), true);
  assert.deepEqual([log.at("one"), heard], [20, 3]);
  stop();
});

// Two helpers can wait with the same title, and the list can change between the drawing and the click.
test("a row for a helper's question carries its own request", async () => {
  const { waitingRows } = await import("../build/seszat/web/page/exchange.js");
  const job = (threadId, requestId) => ({ environmentId: "work", threadId, requestId, title: "Order", spaceId: "personal" });
  const rows = waitingRows({ threads: [], contactWaiting: true, waitingJobs: [job("a", "first"), job("b", "second"), job("c")] });
  const keys = rows.map(row => jobKey({ ...row.job, requestId: row.requestId }));
  assert.equal(new Set(keys).size, 4);
  assert.deepEqual(keys.map(jobRequest), [undefined, "first", "second", undefined]);
  assert.deepEqual(keys.slice(1), [job("a", "first"), job("b", "second"), job("c")].map(jobKey));
});

test("a page request is described only by its step and site", () => {
  const en = (english, polish) => english, pl = (english, polish) => polish;
  assert.equal(pageSite("https://www.shop.example:8443"), "shop.example");
  const long = pageSite("https://login." + "very-long-name.".repeat(5) + "example.org");
  assert.equal(long.length, 40);
  assert.ok(long.startsWith("…") && long.endsWith(".example.org"));
  assert.equal(pageNeed({ step: "code", site: "shop.example" }, en), "Enter a code on shop.example");
  assert.equal(pageNeed({ step: "page", site: "shop.example" }, pl), "Agent potrzebuje Cię na shop.example");
  assert.equal(pageStep("unknown"), "An agent needs you on this page");
});
