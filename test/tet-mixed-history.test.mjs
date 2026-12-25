// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { createLibrary } from "../build/seszat/tet/library.mjs";

// The home under test is the real one. Only its engine client is ours.
registerHooks({ resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL.endsWith("/shared/seszat.mjs")
  ? { url: "data:text/javascript,export const createSeszatClient = () => globalThis.testEngine", shortCircuit: true } : next(name, context) });
const { createHome } = await import("../build/seszat/tet/service.mjs");

const modelSelection = { instanceId: "codex", model: "test" };
const createdAt = new Date().toISOString(), empty = { runs: [], runtimeRequests: [], turnItems: [], messages: [] };

// An engine whose model repeats everything it is given, so whatever reaches it shows up in prompts and answers.
function engine(signal) {
  const threads = new Map(), messages = new Map(), prompts = [], sent = [];
  let invoke;
  const say = (threadId, messageId, text, context) => {
    const list = messages.get(threadId) ?? messages.set(threadId, []).get(threadId);
    for (const [role, body] of [["user", text], ["assistant", "Noted: " + text]]) list.push({ threadId, messageId: role === "user" ? messageId : messageId + "-reply",
      turnItemId: messageId + role, runId: messageId, role, text: body, createdAt });
    sent.push({ threadId, messageId, text, context });
  };
  const state = { phase: "connected", environmentId: "home", generation: 1, serverConfig: { settings: {}, providers: [],
    environment: { capabilities: { scopedThreadSearch: true, ephemeralGeneration: true, threadModelRouting: true } } } };
  const client = { async connect() {}, async reconnect() {}, async close() {}, async getState() { return state; }, getConfig: async () => state.serverConfig,
    async *subscribeState() { yield state; await new Promise(resolve => signal.addEventListener("abort", resolve)); },
    applicationAgents: { register: async (_, callback) => { invoke = callback; return { async bind() {}, async notify() {}, close() {} }; } },
    ownerLibrary: { register: async () => ({ close() {} }) },
    async rpc(method, { prompt, outputSchema }) {
      if (method !== "server.runEphemeral") throw new Error("Not in this test.");
      prompts.push(prompt);
      if (outputSchema.properties.queries) return { modelSelection, output: { queries: ["deposit"] } };
      const { evidence } = JSON.parse(prompt.slice(prompt.indexOf("\n{") + 1));
      return { modelSelection, output: { answer: evidence.map(row => row.text).join("; "), citations: evidence.map(row => row.id) } };
    },
    threads: {
      list: async () => [...threads.values()],
      get: async id => ({ ...empty, thread: threads.get(id) }),
      getSnapshot: async id => ({ projection: { ...empty, thread: threads.get(id), visibleTurnItems: [], messages: messages.get(id) ?? [] } }),
      async create({ threadId, title, initialMessage }) {
        threads.set(threadId, { id: threadId, title, updatedAt: createdAt, modelSelection });
        if (initialMessage) say(threadId, initialMessage.messageId, initialMessage.text, initialMessage.context);
      },
      async send(threadId, { messageId, text, context }) { say(threadId, messageId, text, context); },
      search: async ({ query, threadIds }) => ({ matches: threadIds.flatMap(id => messages.get(id) ?? [])
        .filter(row => row.text.toLowerCase().includes(query.toLowerCase())).map(row => ({ ...row, source: row.role, snippet: row.text })) }),
      async readMessageContext({ threadId, messageId, before, after }) {
        const list = messages.get(threadId), at = list.findIndex(row => row.messageId === messageId);
        return { thread: threads.get(threadId), target: list[at], before: list.slice(Math.max(0, at - before), at), after: list.slice(at + 1, at + 1 + after) };
      },
      async *subscribe() {}, async *subscribeList() {},
    } };
  return { client, prompts, sent, invoke: event => invoke(event) };
}

// Catches a hidden Space that leaks through Tet's one conversation or its restored copy into what Tet or an agent looks
// up from another Space, and a filter that also drops history which hides nothing.
test("memory never brings a hidden Space's posts from Tet's mixed conversation or its restored copy", { timeout: 20_000 }, async t => {
  const stop = new AbortController(), { signal } = stop;
  const { client, prompts, sent, invoke } = engine(signal);
  globalThis.testEngine = client;
  const home = createHome(":memory:", { owner: "local:home", homeEnvironmentId: "home",
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "fixture" } }] });
  t.after(async () => { stop.abort(); await home.close(); delete globalThis.testEngine; });
  await new Promise(setImmediate);
  const call = (method, spaceId, params) => home.call(method, spaceId, params, signal, true);
  const project = (await call("createSpace", "personal", { name: "Project" })).id;
  const hidden = (await call("createSpace", "personal", { name: "Hidden", seesOthers: false, visibleToOthers: false })).id;
  let visibleThreads = [];
  const post = async (spaceId, text, params) => {
    const result = await call("sendTet", spaceId, { commandId: randomUUID(), text, visibleThreads, ...params });
    visibleThreads = [result.ref];
    return result;
  };
  await post("personal", "Rent deposit is 100");
  await post(hidden, "Secret deposit is 901");
  await post(project, "Tool deposit is 300");

  const lib = createLibrary(home.db);
  const user = (id, text, spaceId) => ({ id, role: "user", author: "You", text, createdAt, ...(spaceId && { post: { spaceId, length: text.length,
    digest: createHash("sha256").update(JSON.stringify(text)).digest("hex") } }) });
  const reply = (id, text) => ({ id, role: "assistant", author: "Tet", text: "Noted: " + text, createdAt });
  const restore = (threadId, ...messages) => lib.importConversation({ source: "backup", environmentId: "old", threadId, title: threadId, messages });
  restore("tet", user("a", "Garage deposit is 400", "personal"), user("b", "Secret deposit was 902", hidden), reply("c", "Secret deposit was 902"));
  restore("job", user("d", "Boat deposit is 500"), reply("e", "Boat deposit is 500"));

  const turn = async spaceId => {
    const { ref, messageId } = await post(spaceId, "What do I pay?");
    const tool = (name, args) => invoke({ threadId: ref.threadId, runId: messageId, userMessageId: messageId, name, arguments: args, signal });
    await tool("seszat_turn_context", {});
    return tool;
  };
  const question = "Which deposit is due?";
  const paths = {
    askMemory: spaceId => call("askMemory", spaceId, { question, visibleThreads }),
    async "a message that asks memory"(spaceId) {
      await post(spaceId, question, { askMemory: true });
      return sent.at(-1);
    },
    ask_memory: async spaceId => (await turn(spaceId))("ask_memory", { question }),
    search_history: async spaceId => (await turn(spaceId))("search_history", { question, terms: ["deposit"] }),
    "ask_memory in this conversation": async spaceId => (await turn(spaceId))("ask_memory", { question, onlyThisConversation: true }),
  };
  async function amounts(path, spaceId) {
    prompts.length = 0;
    const found = JSON.stringify(await paths[path](spaceId)) + prompts.join("\n");
    return [...new Set(found.match(/deposit (?:is|was) \d+/g)?.map(text => text.match(/\d+/)[0]))].sort().join(" ");
  }
  for (const path of Object.keys(paths)) {
    const live = path.endsWith("conversation");
    assert.equal(await amounts(path, "personal"), live ? "100 300" : "100 300 400 500", path);
    // The hidden Space sees no other, but still knows what was said in it.
    assert.equal(await amounts(path, hidden), "901", path);
  }
  // Nothing is hidden any more, so nothing is left out, not even replies that no longer say where they belong.
  await call("editSpace", "personal", { id: hidden, visibleToOthers: true });
  assert.equal(await amounts("askMemory", "personal"), "100 300 400 500 901 902");
  assert.match(JSON.stringify(await paths.search_history("personal")), /Noted: Secret deposit was 902/);
});
