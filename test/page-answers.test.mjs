// SPDX-License-Identifier: MPL-2.0
// An agent asks for a person on a page. Seszat answers once Browser has the page back, so the client only has to show
// the question where the person is, in words that give nothing away.
import assert from "node:assert/strict";
import test from "node:test";
import { summary } from "../build/seszat/client/hosts.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { jobKey, jobRequest, pageLost, pageNeed, pageSite, pageStep } from "../client/view/integration.js";

const environmentId = "host", tab = "page";
const page = { tabId: tab, remoteBrowser: { browser: "browser", worker: "boot", peer: "work", thread: "thread", tab },
  origin: "https://www.shop.example", step: "code", field: "kept", private: true };
const answers = { takeover: "The page is yours again" }, at = "2026-12-24T00:00:00.000Z";
// The view's own modules expect a page around them.
function browserPage(t) {
  const document = Object.assign(new EventTarget(), { documentElement: { dataset: {} }, hidden: false });
  Object.assign(globalThis, { document, window: new EventTarget() });
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
  });
}

function seszat(threadId, asked = page, id = "takeover") {
  const thread = { id: threadId, modelSelection: { model: "test", instanceId: "codex" } };
  const request = { id: "request", status: "pending", kind: "user_input", userOnly: true, responseCapability: { type: "message" }, createdAt: at };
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

async function open(t, engine, threadId, native) {
  const providers = [{ instanceId: "codex", driver: "codex", enabled: true, installed: true, models: [] }];
  const client = { threads: engine.threads, async *subscribe(method, input, { signal }) {
    const thread = { id: threadId, modelSelection: { model: "test", instanceId: "codex" } };
    yield { kind: "snapshot", snapshotSequence: 1, projection: threadId === engine.projection.thread.id ? engine.projection :
      { ...engine.projection, thread, turnItems: [], runtimeRequests: [] } };
    yield { kind: "synchronized" };
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
  } };
  const threads = new Map([["thread", { id: "thread", tabs: [{ kind: "preview", tabId: tab, remoteBrowser: page.remoteBrowser }] }], ["child", { id: "child", title: "Buyer", parentId: "thread", nested: true, waits: "request:1" }],
    ["stranger", { id: "stranger" }]]);
  const host = { environmentId, client, ready: true, controller: new AbortController(), browserOperator: "work", projects: [], threads, config: { providers, settings: {}, environment: { capabilities: {} } } };
  let state, wake = () => {};
  const app = workspace({ hosts: new Map([[environmentId, host]]), ...(native && { native: async () => {} }), emit(type, data) {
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
  assert.deepEqual([request.childId, request.job, request.page, request.createdAt], ["child", "Buyer", page, at]);
  // A request that these threads don't name any more is over. Of any other thread this view can't tell.
  assert.deepEqual((await until(state => state.threadsRead?.length > 1)).threadsRead, ["thread", "child"]);
  // For example why it cannot be done.
  await app.call("view", "respond", { threadId: "thread", requestId: "request", answers: { takeover: "I have no phone here." } });
  assert.deepEqual(engine.heard, [{ takeover: "I have no phone here." }]);
  // Its parent answers any other question.
  const quiet = await open(t, seszat("child", null, "secret"), "thread");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await quiet.until(() => true)).requests.length, 0);
});

// The host's summary names only one waiting request. What stands behind it still waits, and the page must not go back
// without its name.
for (const client of ["desktop", "web"]) test(client + ": a subagent's ordinary question ends neither its page request nor its approval", { timeout: 8000 }, async t => {
  browserPage(t);
  const { hear, keyOf, look, arrive, askedRequest } = await import("../client/view/pages.js");
  const own = { ...page, remoteBrowser: { ...page.remoteBrowser, tab: client }, tabId: client };
  const engine = seszat("child", own), { projection } = engine, id = "page:" + client, later = "2026-12-24T00:01:00.000Z";
  engine.item.requestId = projection.runtimeRequests[0].id = id;
  projection.runtimeRequests.push({ id: "push", status: "pending", kind: "command", responseCapability: { type: "live" }, createdAt: at });
  projection.turnItems.push({ type: "approval_request", threadId: "child", requestId: "push", requestKind: "command", prompt: "Push?" });
  const { app, until, threads, host } = await open(t, engine, "thread", client === "desktop");
  const question = { id: "tone", status: "pending", kind: "user_input", responseCapability: { type: "message" }, createdAt: later };
  // As Seszat's shell sums it up: the newest question, although others wait behind it.
  const say = (pending, updatedAt) => {
    threads.set("child", summary({ id: "child", title: "Buyer", updatedAt, status: "running", lineage: { relationshipToParent: "subagent", parentThreadId: "thread" },
      pendingRuntimeRequest: pending && { id: pending.id, kind: pending.kind, createdAt: pending.createdAt, ...(pending.userOnly && { userOnly: true }) } }, host, "waiting"));
    app.changed(host, [threads.get("child")]);
  };
  const reads = until(state => { hear(state); return state.requests.length === 2 && state.requests[0].id === id; });
  say(projection.runtimeRequests[0], at);
  const [asked] = (await reads).requests, key = keyOf(asked.page);
  arrive({ asked: askedRequest(asked) });
  assert.equal(look(key).shown.request, id);

  projection.runtimeRequests.push(question);
  projection.turnItems.push({ type: "user_input_request", threadId: "child", requestId: "tone", responseMode: "message", questions: [{ id: "tone", header: "Question", question: "Which tone?" }] });
  let shown, all = [];
  const watch = until(state => { hear(state); shown = look(key).shown.request; all.push([state.requests.map(r => r.id).join(), shown]); return false; });
  void watch;
  say(question, later);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual([...new Set(all.map(String))], [[id + ",push", id].join()]);

  // Answered by the parent. The page request goes on waiting until the subagent itself says otherwise.
  question.status = "resolved";
  say(projection.runtimeRequests[0], "2026-12-24T00:02:00.000Z");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(shown, id);
  // The person comes back to the parent, which has not read its subagent yet. The page belongs to the parent, the request doesn't.
  hear({ mode: "thread", threadId: "thread", requests: [], threadsRead: ["thread"] });
  assert.equal(look(key).shown.request, id);
  projection.runtimeRequests[0].status = projection.runtimeRequests[1].status = "resolved";
  say(null, "2026-12-24T00:03:00.000Z");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(shown, null);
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

// The card, the window and Browser hear of a request at different times. Nothing may lead the person into it again.
test("a request ends with its hand-back, whichever view still shows it", async t => {
  browserPage(t);
  const { firstFocus, followPage, hear, helpFor, keyOf, look, takeFocus } = await import("../client/view/pages.js");
  const tab = { kind: "preview", tabId: "page", remoteBrowser: page.remoteBrowser }, key = keyOf(tab), opened = [];
  const card = { id: "own", requestId: "page:1", requestedAt: at, page, questions: [{ id: "takeover", header: "Takeover", question: "Enter the code" }] };
  const { askedCard } = await import("../client/view/pages.js");
  const tet = { mode: "tet", matters: [{}, { request: card }] };
  hear(tet);
  // Showing a card leads nobody anywhere.
  assert.deepEqual([look(key).request, firstFocus(tab)], [null, false]);
  followPage(askedCard(card), { tabs: [tab], open: (...args) => opened.push(args) });
  assert.deepEqual([opened[0][0], opened[0][1].help.asked.id, look(key).request.instruction], [tab, "page:1", "Enter the code"]);
  assert.equal(helpFor(tab).asked.id, "page:1");
  assert.deepEqual([firstFocus(tab), takeFocus(key), firstFocus(tab), takeFocus(key)], [true, true, false, false]);
  const record = returned => ({ ...tet, pageRecords: [{ remote: page.remoteBrowser, holder: { canOperate: true, controller: "agent", generation: 3, private: false, returned } }] });
  hear(record("page:0"));
  assert.equal(look(key).request.id, "page:1");
  hear(record("page:1"));
  hear(tet);
  assert.deepEqual([look(key).request, helpFor(tab)], [null, undefined]);
});

// A desktop runs for weeks and a home can have hundreds of helpers. One page's news must not redraw the others.
test("a page's view stays the same until something about its own tab changes", async t => {
  browserPage(t);
  const { hear, keyOf, look } = await import("../client/view/pages.js");
  const remotes = Array.from({ length: 300 }, (_, i) => ({ ...page.remoteBrowser, thread: "many" + i, tab: "many" + i }));
  const state = generation => ({ mode: "tet", matters: remotes.map((remoteBrowser, i) => ({ request: { id: "card" + i, requestId: "page:many" + i, requestedAt: at,
    page: { ...page, tabId: "many" + i, remoteBrowser }, questions: [{ question: "Enter the code" }] } })),
  pageRecords: remotes.map((remote, i) => ({ remote, holder: { canOperate: true, controller: "agent", generation: i ? 1 : generation, private: false, returned: null } })) });
  const looks = () => remotes.map(remoteBrowser => look(keyOf({ remoteBrowser })));
  hear(state(1));
  const before = looks();
  hear(structuredClone(state(1)));
  assert.ok(looks().every((view, i) => view === before[i]));
  hear(structuredClone(state(2)));
  assert.deepEqual(looks().flatMap((view, i) => view === before[i] ? [] : [i]), [0]);
  assert.equal(looks()[0].holder.generation, 2);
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
  const id = "page:1";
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
