// SPDX-License-Identifier: MPL-2.0
// Which page requests wait, as a person sees it in a parent and in its subagents. The host's summary of a subagent names
// one request at most and can be behind, so only a reading of the subagent may end a request.
import assert from "node:assert/strict";
import test from "node:test";
import { summary } from "../build/seszat/client/hosts.mjs";
import { pendingRequests, transcript } from "../build/seszat/client/transcript.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

const environmentId = "host", time = minutes => new Date(Date.UTC(2026, 11, 24, 1, minutes)).toISOString();

// The view's modules expect a page around them, and share one bridge.
let answer;
Object.assign(globalThis, { document: Object.assign(new EventTarget(), { documentElement: { dataset: {} }, hidden: false }), window: new EventTarget() });
window.addEventListener("WebChannelMessageToChrome", async ({ detail }) => {
  const { requestId, method, params } = JSON.parse(detail).message;
  const message = await answer(method, params).then(value => ({ requestId, value }), error => ({ requestId, error: error.message }));
  window.dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message } }));
});

// One host, one window or web page with its store, and a summary that hears of news only when the test says so.
async function family(t, client) {
  let shown, state, app;
  answer = (method, params) => app.call(shown, method, params);
  // Every window has a store of its own.
  const pages = await import("../client/view/pages.js?" + t.name);
  const remote = id => ({ browser: "b", worker: "w", peer: "work", thread: "parent", tab: id });
  const projections = new Map(), reads = [], parent = { id: "parent", tabs: [] };
  const project = id => {
    if (!projections.has(id)) projections.set(id, { thread: { id, title: id }, runtimeRequests: [], turnItems: [] });
    return projections.get(id);
  };
  function ask(threadId, id, minutes, kind = "page") {
    const row = { id, status: "pending", createdAt: time(minutes), kind: kind === "command" ? kind : "user_input", ...(kind === "page" && { userOnly: true }),
      responseCapability: { type: kind === "command" ? "live" : "message" } };
    project(threadId).runtimeRequests.push(row);
    project(threadId).turnItems.push(kind === "command" ? { type: "approval_request", threadId, requestId: id, requestKind: kind, prompt: id } :
      { type: "user_input_request", threadId, requestId: id, responseMode: "message", questions: [{ id: "q", question: id }],
        ...(kind === "page" && { page: { tabId: id, remoteBrowser: remote(id), origin: "https://shop.example", step: "code", private: false } }) });
    if (kind === "page") parent.tabs.push({ kind: "preview", tabId: id, remoteBrowser: remote(id) });
    return Object.assign(row, { close: () => { row.status = "resolved"; } });
  }
  const mapped = id => JSON.parse(JSON.stringify(project(id)));
  let read = async id => mapped(id);
  const host = { environmentId, ready: true, generation: 1, controller: new AbortController(), browserOperator: "work", projects: [], threads: new Map([["parent", parent]]),
    client: { threads: { async getSnapshot(id) { reads.push(id); return { projection: await read(id) }; } } },
    config: { providers: [], settings: {}, environment: { capabilities: {} } } };
  app = workspace({ hosts: new Map([[environmentId, host]]), ...(client === "desktop" && { native: async () => {} }),
    followThread: (_, threadId, focus, update) => {
      setImmediate(() => update({ messages: [], modelSelection: { model: "test" }, requests: pendingRequests(mapped(threadId)) }));
      return { threadId, stop() {}, promptSuggestion() {}, projection: () => project(threadId) };
    },
    emit(type, data) {
      if (type !== "view" || !data.update.state) return;
      state = JSON.parse(JSON.stringify(data.update.state));
      pages.hear(state);
    } });
  t.after(() => app.dispose());
  const rest = () => new Promise(resolve => setTimeout(resolve, 30));
  const changed = async id => { app.changed(host, [host.threads.get(id)]); await rest(); };
  return { ask, reads, rest, mapped, pages,
    reading(next) { read = next; },
    cards: () => state.requests.map(card => card.id),
    waits: id => pages.look(pages.keyOf({ remoteBrowser: remote(id) })).shown.request === id,
    follow(id) { pages.arrive({ asked: pages.askedRequest(state.requests.find(card => card.id === id)) }); },
    async open(threadId, beside) {
      if (shown && !beside) app.close(shown);
      shown = crypto.randomUUID();
      await app.open({ id: shown, environmentId, threadId, ...(threadId !== "parent" && { parentThreadId: "parent" }) });
      await rest();
    },
    async sum(id, row, minutes) {
      host.threads.set(id, summary({ id, title: id, updatedAt: time(minutes), status: "running", lineage: { relationshipToParent: "subagent", parentThreadId: "parent" },
        pendingRuntimeRequest: row && { id: row.id, kind: row.kind, createdAt: row.createdAt, ...(row.userOnly && { userOnly: true }) } }, host, row ? "waiting" : "running"));
      await changed(id);
    },
    async draft() {
      await app.open({ id: "draft", environmentId });
      return app.call("draft", "waitingRequests", {});
    },
    async nudge() { await changed("parent"); },
    async reconnect() { host.generation++; app.changed(host); await rest(); } };
}

for (const client of ["desktop", "web"]) {
  const run = (name, body) => test(client + ": " + name, { timeout: 12000 }, async t => body(await family(t, client)));

  run("a subagent's ordinary question ends neither its page request nor its approval", async ({ ask, sum, open, cards, waits, follow, reads }) => {
    const page = ask("buyer", "a", 1), push = ask("buyer", "push", 1, "command");
    await sum("buyer", push, 1);
    await open("parent");
    follow("a");
    const tone = ask("buyer", "tone", 2, "question");
    await sum("buyer", tone, 2);
    assert.deepEqual([cards(), waits("a")], [["a", "push"], true]);
    tone.close();
    await sum("buyer", push, 3);
    assert.deepEqual([cards(), waits("a")], [["a", "push"], true]);
    // What is really over goes away with one more reading, and then nothing is read any more.
    page.close();
    push.close();
    const before = reads.length;
    await sum("buyer", null, 4);
    assert.deepEqual([cards(), waits("a"), reads.length - before], [[], false, 1]);
    await sum("buyer", null, 5);
    assert.equal(reads.length - before, 1);
  });

  run("a summary that is behind ends no request that the subagent's own thread named", async ({ ask, sum, open, cards, waits, follow, reads }) => {
    const page = ask("buyer", "a", 1);
    await sum("buyer", null, 0);
    await open("buyer");
    follow("a");
    assert.equal(reads.length, 0);
    await open("parent");
    assert.deepEqual([cards(), waits("a"), reads], [[], true, ["buyer"]]);
    await sum("buyer", page, 1);
    assert.deepEqual([cards(), waits("a")], [["a"], true]);
    page.close();
    await sum("buyer", null, 2);
    assert.deepEqual([cards(), waits("a")], [[], false]);
  });

  run("a request that ended before the parent ever showed it is over after one reading", async ({ ask, sum, open, waits, follow, reads }) => {
    const page = ask("buyer", "a", 1);
    await sum("buyer", null, 0);
    await open("buyer");
    follow("a");
    page.close();
    await open("parent");
    assert.deepEqual([waits("a"), reads], [false, ["buyer"]]);
  });

  run("its own open conversation ends a request without another reading", async ({ ask, sum, open, waits, follow, reads }) => {
    const page = ask("buyer", "a", 1);
    await sum("buyer", null, 0);
    await open("buyer");
    follow("a");
    page.close();
    await open("buyer");
    assert.deepEqual([waits("a"), reads.length], [false, 0]);
  });

  run("a reading that began earlier ends nothing that was learned meanwhile", async ({ ask, sum, open, reading, mapped, rest, cards, waits, follow }) => {
    const tone = ask("buyer", "tone", 1, "question"), held = Promise.withResolvers();
    await sum("buyer", tone, 1);
    const early = mapped("buyer");
    reading(async () => { await held.promise; return early; });
    await open("parent");
    reading(async id => mapped(id));
    const page = ask("buyer", "a", 2);
    await open("buyer", true);
    follow("a");
    held.resolve();
    await rest();
    assert.equal(waits("a"), true);
    await open("parent");
    await sum("buyer", page, 2);
    assert.deepEqual([cards(), waits("a")], [["a"], true]);
  });

  run("a failed reading ends nothing and is repeated", async ({ ask, sum, open, reading, mapped, nudge, reconnect, cards, waits, follow }) => {
    const page = ask("buyer", "a", 1), fails = async () => { throw new Error("Offline"); };
    await sum("buyer", page, 1);
    await open("parent");
    follow("a");
    page.close();
    reading(fails);
    await sum("buyer", null, 2);
    assert.deepEqual([cards(), waits("a")], [["a"], true]);
    await nudge();
    assert.deepEqual([cards(), waits("a")], [["a"], true]);
    reading(async id => mapped(id));
    await reconnect();
    assert.deepEqual([cards(), waits("a")], [[], false]);
  });

  run("a reading that never comes back does not block the next connection", async ({ ask, sum, open, reading, mapped, reconnect, cards }) => {
    const page = ask("buyer", "a", 1);
    reading(() => new Promise(() => {}));
    await sum("buyer", page, 1);
    await open("parent");
    reading(async id => mapped(id));
    assert.deepEqual(cards(), []);
    await reconnect();
    assert.deepEqual(cards(), ["a"]);
  });

  run("each subagent's reading counts for itself", async ({ ask, sum, open, reading, mapped, rest, cards, waits, follow, reads }) => {
    const first = ask("buyer", "a", 1);
    await sum("buyer", first, 1);
    await open("parent");
    follow("a");
    const second = ask("seller", "b", 2);
    let broken = true;
    reading(async id => { if (id === "seller" && broken) throw new Error("Offline"); return mapped(id); });
    await sum("seller", second, 2);
    first.close();
    await sum("buyer", null, 3);
    assert.deepEqual([cards(), waits("a")], [[], false]);
    // Nothing else changes, and only the failed one is read again.
    broken = false;
    reads.length = 0;
    await new Promise(resolve => setTimeout(resolve, 5100));
    await rest();
    assert.deepEqual([cards(), reads], [["b"], ["seller"]]);
  });

  run("a subagent that refuses is not asked again whenever another one answers", async ({ ask, sum, open, reading, mapped, reads }) => {
    const ids = Array.from({ length: 20 }, (_, i) => "child" + i), refused = id => id.slice(5) % 2;
    for (const id of ids) await sum(id, ask(id, "page" + id, 1), 1);
    let pause = 0;
    reading(async id => {
      if (refused(id)) throw new Error("Forbidden");
      await new Promise(resolve => setTimeout(resolve, pause += 5));
      return mapped(id);
    });
    await open("parent");
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.deepEqual([...reads].sort(), [...ids].sort());
    // Its own news is a reason to try at once.
    await sum("child1", ask("child1", "more", 2, "question"), 2);
    assert.deepEqual(reads.slice(20), ["child1"]);
  });

  run("a draft has no thread to ask about", async ({ draft }) => {
    await assert.rejects(draft(), { status: 409 });
  });

  run("without a waiting request no subagent is read", async ({ sum, open, nudge, reads }) => {
    await sum("buyer", null, 1);
    await open("parent");
    await sum("buyer", null, 2);
    await nudge();
    assert.deepEqual(reads, []);
  });

  // An agent can wait for a secret from a site and for a page at the same time. The address of the secret is no page.
  run("a secret with an address waits next to a page request", async ({ pages }) => {
    const item = { threadId: "main", startedAt: time(0), updatedAt: time(0), status: "waiting" };
    const page = { tabId: "p", remoteBrowser: { browser: "b", worker: "w", peer: "work", thread: "main", tab: "p" }, origin: "https://shop.example", step: "code", private: false };
    const items = [{ ...item, id: "card", type: "secret_request", secretStatus: "pending", label: "API token", reason: "DNS", url: "https://dash.example/tokens" },
      { ...item, id: "ask", type: "user_input_request", requestId: "a", responseMode: "message", page, questions: [{ id: "takeover", header: "Takeover", question: "Enter the code" }] }];
    const { requests } = transcript({ thread: { id: "main", title: "Main", modelSelection: { model: "test" } }, runs: [], subagents: [], checkpoints: [], messages: [], turnItems: items,
      runtimeRequests: [{ id: "a", status: "pending", kind: "user_input", responseCapability: { type: "message" }, createdAt: time(1) }],
      visibleTurnItems: items.map(row => ({ item: row, sourceThreadId: "main", sourceItemId: row.id, visibility: "local" })) }, environmentId);
    const [asked, secret] = requests;
    assert.deepEqual([secret.kind, secret.site, secret.page, asked.page.tabId], ["secret", { url: "https://dash.example/tokens", host: "dash.example" }, undefined, "p"]);
    pages.hear({ mode: "thread", threadId: "main", requests, childMarks: {} });
    pages.arrive({ asked: pages.askedRequest(asked) });
    assert.equal(pages.look(pages.keyOf(page)).request.instruction, "Enter the code");
  });
}
