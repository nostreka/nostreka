// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { listThreads, loadThreads, sourceThread } from "../build/seszat/tet/lineage.mjs";
import { liveRef } from "../build/seszat/shared/seszat.mjs";
import { createMemory } from "../build/seszat/tet/memory.mjs";
import { createEmbeddings } from "../build/seszat/tet/embeddings.mjs";
import { serveWork } from "../build/seszat/connect/work.mjs";
import { agentThreads } from "../build/seszat/tet/threads.mjs";
import { workHosts } from "../build/seszat/tet/work-hosts.mjs";

// Catches a subagent that asks right after its start and gets Personal instead of the Space of its parent.
test("a new subagent belongs to its parent's Space from its first question", async () => {
  using db = new DatabaseSync(":memory:");
  const rows = [{ id: "talk" }];
  let lists = 0;
  const readers = new Map([["pc", { environmentId: "pc", ready: true, config: {}, client: { threads: { async list() { lists++; return [...rows]; } } } }]]);
  const lib = createLibrary(db, sourceThread.bind(null, readers));
  const work = lib.createSpace({ name: "Work" });
  await listThreads(readers.get("pc"));
  lib.assign(liveRef("pc", "talk"), work.id);
  const source = readFileSync(new URL("../tet/service.mjs", import.meta.url), "utf8");
  const take = name => source.match(new RegExp(`^  (?:async )?function ${name}\\([\\s\\S]*?^  }`, "m"))[0];
  const { agentSpace, meetThread } = runInNewContext(take("agentSpace") + take("meetThread") + "\n({ agentSpace, meetThread })", { lib, liveRef, loadThreads, readers });
  const ask = async threadId => {
    await meetThread({ environmentId: "pc", threadId });
    return agentSpace("pc", threadId).id;
  };
  rows.push({ id: "helper", lineage: { relationshipToParent: "subagent", parentThreadId: "talk" } }, { id: "other" });
  assert.equal(agentSpace("pc", "helper").id, "personal");
  assert.equal(await ask("helper"), work.id);
  assert.equal(await ask("other"), "personal");
  assert.equal(await ask("talk"), work.id);
  assert.equal(lists, 2);
});

// Operator visibility, explicit sharing and a stale Personal binding must not put another person's job into a prompt.
test("Tet lists, quotes and searches only the current person's threads", async () => {
  const environmentId = "shared", updatedAt = new Date().toISOString();
  const rows = [
    { id: "owner", title: "job A", updatedAt, sharedWith: ["member"] },
    { id: "member", title: "job B", updatedAt, ownerSubject: "member" },
  ];
  const ref = threadId => ({ source: "seszat", environmentId, threadId, messageId: "reply" });
  for (const [own, other] of [rows, rows.toReversed()]) {
    using db = new DatabaseSync(":memory:");
    const prompts = [], searched = [], reads = [];
    const home = { environmentId, ready: true, name: "Host", environmentOwnerSubject: "owner",
      person: { subject: own.id, expiresAt: new Date(Date.now() + 60000).toISOString() },
      model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { scopedThreadSearch: true, ephemeralGeneration: true } } },
      client: {
        rpc(_, { prompt, outputSchema }) {
          prompts.push(prompt);
          return { output: outputSchema.properties.queries ? { queries: [] } : { answer: "Found", citations: [1] } };
        },
        threads: {
          list: () => rows,
          search({ threadIds }) {
            searched.push(threadIds);
            return { matches: rows.map(row => ({ ...ref(row.id), createdAt: updatedAt })) };
          },
          readMessageContext({ threadId, messageId }) {
            reads.push(threadId);
            const thread = rows.find(row => row.id === threadId);
            return { thread, before: [], after: [], target: { messageId, text: thread.title, role: "user", createdAt: updatedAt } };
          },
        },
      } };
    const hosts = new Map([[environmentId, home]]);
    const lib = createLibrary(db, r => sourceThread(hosts, r));
    const catalog = createCatalog(lib, hosts);
    const memory = createMemory({ lib, hosts, home });
    lib.assign(ref(other.id), "personal");
    assert.deepEqual(await listThreads(home), [own]);
    assert.equal(lib.spaceOf(ref(own.id)), "personal");
    assert.equal(lib.spaceOf(ref(other.id)), null);
    assert.equal(lib.spaceOf(ref("unknown"), { bindPersonal: true }), null);
    await assert.rejects(catalog.message("personal", ref(other.id)), /unavailable/);
    assert.equal((await catalog.message("personal", ref(own.id))).text, own.title);
    const visibleThreads = rows.map(row => ref(row.id));
    const { hits } = await memory.search("personal", "job", { visibleThreads });
    assert.deepEqual(hits.map(hit => hit.ref), [ref(own.id)]);
    assert.deepEqual((await memory.search("personal", "job", { thread: ref(other.id) })).hits, []);
    const { citations } = await memory.ask("personal", "job", { visibleThreads });
    assert.deepEqual(citations.map(hit => hit.ref), [ref(own.id)]);
    assert.deepEqual(searched, [[own.id], [own.id]]);
    assert.ok(reads.every(id => id === own.id));
    assert.ok(prompts[1].includes(own.title) && !prompts[1].includes(other.title));

    const { id } = lib.createSpace({ name: "Case", visibleToOthers: false });
    assert.equal((await memory.search(id, "job", { visibleThreads })).hits.length, 1);
    lib.updateSpace("personal", { visibleToOthers: false });
    await assert.rejects(catalog.message(id, ref(own.id)), /unavailable/);
    assert.deepEqual((await memory.ask(id, "job", { visibleThreads })).citations, []);
  }
});

// A quote can remain searchable without exposing the original through a third Space.
test("Space switches control searches, links and who gains access after a move", async () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const catalog = createCatalog(lib, new Map());
  const { id: dispute } = lib.createSpace({ name: "Case" });
  const { id: work } = lib.createSpace({ name: "Work" });
  const lease = lib.note("personal", { name: "Lease", text: "Deposit" });
  const { ref } = lib.importConversation({
    source: "chatgpt", environmentId: "home", threadId: "case", title: "Dispute",
    messages: [{ id: "letter", role: "user", author: "You", text: "Court date", createdAt: new Date().toISOString() }],
  }, { spaceId: dispute });
  lib.note("personal", { name: "Quote", text: "See the letter", refs: [ref] });
  lib.updateSpace(dispute, { visibleToOthers: false });
  assert.equal(lib.search(dispute, "lease")[0].item.id, lease.id);
  assert.deepEqual(lib.search("personal", "court"), []);
  assert.equal(lib.search(work, "letter")[0].item.name, "Quote");
  assert.equal(lib.open(work, ref), null);
  assert.deepEqual((await catalog.move(dispute, { ref, to: "personal" }, false)).readers.sort(), ["Personal", "Work"]);
  lib.updateSpace(work, { seesOthers: false });
  lib.updateSpace(dispute, { seesOthers: false });
  assert.deepEqual(lib.search(dispute, "lease"), []);
  assert.equal(lib.search(dispute, "court")[0].message.id, "letter");
  assert.deepEqual((await catalog.move(dispute, { ref, to: "personal" }, false)).readers, ["Personal"]);
});

// A lone Personal must stay visible, but a missing reader must never gain access on upgrade.
test("legacy links determine initial visibility only once", () => {
  const schema = `
    CREATE TABLE lib_spaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER DEFAULT 0);
    INSERT INTO lib_spaces VALUES ('personal','Personal',0);
    CREATE TABLE lib_links(reader TEXT, source TEXT, PRIMARY KEY(reader,source));
    CREATE VIEW lib_access AS SELECT id reader,id source FROM lib_spaces UNION ALL SELECT reader,source FROM lib_links;
  `;
  using single = new DatabaseSync(":memory:");
  single.exec(schema);
  const home = createLibrary(single);
  assert.equal(home.spaces()[0].visibleToOthers, true);
  const lease = home.note("personal", { name: "Lease", text: "Deposit" });
  const project = home.createSpace({ name: "Project" });
  assert.equal(home.item(project.id, lease.id).name, "Lease");

  using db = new DatabaseSync(":memory:");
  db.exec(schema + `
    INSERT INTO lib_spaces VALUES ('case','Case',0), ('travel','Travel',0);
    INSERT INTO lib_links VALUES ('case','personal'), ('personal','travel'), ('case','travel');
  `);
  const lib = createLibrary(db);
  assert.deepEqual(lib.spaces().map(s => [s.seesOthers, s.visibleToOthers]), [[true, false], [true, false], [true, true]]);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='lib_links'").get(), undefined);
  const edited = lib.updateSpace("case", { seesOthers: false, visibleToOthers: true });
  assert.deepEqual(createLibrary(db).spaces()[1], edited);
});

// A literal battery query misses an incidental drill mention and a longer Polish form misses the nominative.
test("direct history finds Polish stems, context and later corrections up to Space revocation", async () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const { id } = lib.createSpace({ name: "Workshop" });
  const memory = createMemory({ lib, hosts: new Map() });
  const search = async (...terms) => (await memory.history("personal", terms, {})).passages;
  const messages = ["Ławka", "Do ławki użyję mojej wiertarki D-17", "Sprzedałem D-17"].map((text, i) =>
    ({ id: String(i), text, author: "You", role: "user", createdAt: new Date(i).toISOString() }));
  lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: "bench", title: "DIY", messages },
    { spaceId: id });
  const [hit, before, after] = await search("akumulator", "elektronarzędzia", "wiertark");
  assert.equal(hit.ref.messageId, "1");
  assert.deepEqual(hit.before, [before.id]);
  assert.deepEqual(hit.after, [after.id]);
  assert.equal(after.text, "Sprzedałem D-17");
  lib.updateSpace(id, { visibleToOthers: false });
  assert.deepEqual(await search("wiertark", "D-17"), []);
  lib.note("personal", { name: "A", text: "ŚWIATŁOWÓD" });
  lib.note("personal", { name: "B", text: "Brak światłowodu" });
  for (const word of ["światłowód", "światłowodu", "swiatlowod"]) {
    assert.deepEqual((await search(word)).map(row => row.title).sort(), ["A", "B"]);
  }
});

// A typed phrase used to match only verbatim, Search history never asked the meaning index,
// and meaning results must not push word or title matches out of the list.
test("a person's search matches every word despite a final case vowel and, on request, by meaning", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const messages = ["Technik naprawił światłowód po awarii", "Światłowód działa", "Internet nie działał cały dzień"]
    .map((text, i) => ({ id: String(i), text, author: "You", role: "user", createdAt: new Date(i).toISOString() }));
  lib.importConversation({ source: "chatgpt", environmentId: "home", threadId: "net", title: "Dom", messages });
  t.mock.method(globalThis, "fetch", async (_, { body }) => ({ ok: true, json: async () => ({
    data: JSON.parse(body).input.map((text, index) => {
      const embedding = Array(1024).fill(0);
      embedding[/Internet|awaria/.test(text) ? 0 : 1] = 1;
      return { index, embedding };
    }),
  }) }));
  const embeddings = createEmbeddings(db, { lib, hosts: new Map(), home: {}, config: {} });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "test" });
  await embeddings.sync();
  const host = { environmentId: "work", ready: true, name: "Work",
    config: { environment: { capabilities: { scopedThreadSearch: true } } },
    client: { threads: {
      list: () => [{ id: "fiber", title: "Awaria światłowodu", updatedAt: new Date().toISOString() }],
      search: () => ({ matches: [] }),
    } } };
  const memory = createMemory({ lib, hosts: new Map([["work", host]]), embeddings });
  const visibleThreads = [{ source: "seszat", environmentId: "work", threadId: "fiber" }];
  const found = async options => {
    const { hits, gaps } = await memory.search("personal", "awaria światłowodu", { visibleThreads, ...options });
    assert.deepEqual(gaps, []);
    return hits.map(hit => hit.ref.messageId ?? hit.ref.threadId);
  };
  assert.deepEqual(await found(), ["0", "fiber"]);
  assert.deepEqual(await found({ meaning: true }), ["0", "fiber", "2", "1"]);
});

// A shared Tet thread must not leak a hidden matter as a hit, a reply or a neighbour.
test("search_history applies the request Space and turn allowlist without generation", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId, delivered)");
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const thread = { id: "tet", title: "Tet" };
  const createdAt = new Date().toISOString();
  const user = id => ({ messageId: id, runId: id, turnItemId: id, role: "user", text: "Wiertarka " + id, createdAt });
  const reply = id => ({ ...user(id), messageId: id + "-reply", role: "assistant" });
  let invoke;
  const searched = [];
  const home = { environmentId: "home", ready: true, name: "Home",
    config: { environment: { capabilities: { scopedThreadSearch: true } } },
    client: {
      applicationAgents: { register({ tools }, callback) {
        assert.ok(tools.some(tool => tool.name === "search_history"));
        invoke = callback;
        return { bind() {}, close() {} };
      } },
      threads: {
        list: () => [thread, { id: "unlisted", title: "Other" }],
        getSnapshot: () => ({ projection: { thread, messages: [], runs: [], runtimeRequests: [] } }),
        search({ threadIds }) {
          searched.push(threadIds);
          return { matches: ["work", "private"].map(messageId => ({ threadId: "tet", messageId, createdAt })) };
        },
        readMessageContext({ messageId }) {
          return { thread, target: user(messageId), before: [user("private"), reply("private")], after: [reply(messageId)] };
        },
      },
    } };
  const hosts = new Map([["home", home]]);
  const lib = createLibrary(db, r => sourceThread(hosts, r));
  const { id } = lib.createSpace({ name: "Work", seesOthers: false });
  lib.assign(ref, "personal");
  const post = db.prepare("INSERT INTO tet_posts VALUES (?, 'tet', 'tet', ?, 1)");
  post.run(id, "work");
  post.run("personal", "private");
  const agent = createAssistant(db, { home, hosts, lib, memory: createMemory({ db, contact: () => ref, lib, hosts, home }),
    config: {}, changed() {}, work: { list: () => [] }, conversation: { contact: () => ref } });
  agent.attach({ feeds: [], list: async () => [], updateWake: async () => new Date(Date.now() + 60_000).toISOString() });
  t.after(async () => { await agent.close(); db.close(); });
  const signal = AbortSignal.timeout(5000);
  await agent.prepare(id, { ...ref, messageId: "work" }, false, user("work").text, [], signal);
  await invoke({ threadId: "tet", runId: "work", userMessageId: "work", name: "seszat_turn_context", arguments: {}, signal });
  const { passages } = await invoke({ threadId: "tet", runId: "work", userMessageId: "work",
    name: "search_history", arguments: { question: "Gdzie jest wiertarka?", terms: ["wiertark"] }, signal });
  assert.deepEqual(searched, [["tet"]]);
  assert.deepEqual(passages.map(row => row.ref.messageId), ["work", "work-reply"]);
});

// Hidden posts must not crowd a visible meaning hit out of the shortlist or leak through its context.
test("semantic history filters the shared Tet thread before ranking and after the SDK read", async t => {
  using db = new DatabaseSync(":memory:");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId)");
  const contact = { source: "seszat", environmentId: "home", threadId: "tet" };
  const thread = { id: "tet", title: "Tet" };
  const ids = [...Array.from({ length: 32 }, (_, i) => String(i)), "bench"];
  const insert = db.prepare("INSERT INTO tet_posts VALUES (?, 'tet', 'tet', ?)");
  const read = [];
  let revoked = false, unavailable = true;
  const createdAt = new Date().toISOString();
  const message = id => ({ role: "user", messageId: id, turnItemId: id, runId: id, createdAt, text: id });
  const home = { ready: true, environmentId: "home", config: { environment: { capabilities: { scopedThreadSearch: true } } },
    client: { threads: {
      list: () => [thread], search: () => ({ matches: [] }),
      async getSnapshot() {
        if (unavailable) throw new Error("offline");
        return { projection: { thread, messages: [], runs: [],
          visibleTurnItems: ids.map(id => ({ sourceThreadId: "tet", item: { ...message(id), type: "user_message" } })) } };
      },
      readMessageContext({ messageId }) {
        read.push(messageId);
        if (read.length === 2) revoked = true;
        return { thread, target: message(messageId), before: [message("0")], after: [] };
      },
    } } };
  const hosts = new Map([["home", home]]);
  const lib = createLibrary(db, ref => sourceThread(hosts, ref));
  for (const id of ids) insert.run(id === "bench" ? "personal" : "private", id);
  t.mock.method(globalThis, "fetch", async (_, { body }) => ({ ok: true, json: async () => ({
    data: JSON.parse(body).input.map((text, index) => {
      const embedding = Array(1024).fill(0);
      embedding[text === "bench" ? 1 : 0] = 1;
      return { index, embedding };
    }),
  }) }));
  const embeddings = createEmbeddings(db, { lib, hosts, home, contact: () => contact, config: {} });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "test" });
  const memory = createMemory({ lib, hosts, home, embeddings });
  const search = () => memory.history("personal", ["akumulator"], { question: "Jakie akumulatory?", contact,
    visibleThreads: [contact], canReadPost: id => id === "bench" && !revoked });
  await embeddings.sync();
  assert.match((await search()).gaps[0], /Word matches only/);
  unavailable = false;
  t.mock.timers.tick(3_600_000);
  await embeddings.sync();
  assert.deepEqual((await search()).passages.map(row => row.text), ["bench"]);
  assert.deepEqual(read, ["bench"]);
  assert.deepEqual((await search()).passages, []);
  lib.remove(contact);
  assert.equal(db.prepare("SELECT count(*) n FROM tet_vectors").get().n, 0);
});

// A deleted source or a provider change must never leave the old vector searchable.
test("library vectors follow deletion and provider selection without returning the key", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const note = lib.note("personal", { name: "DIY", text: "Deski" });
  const ref = { source: "chatgpt", environmentId: "home", threadId: "birds" };
  lib.importConversation({ ...ref, title: "Birds", messages: ["user", "assistant", "system"].map(role =>
    ({ id: role, role, author: role, text: role, createdAt: new Date().toISOString() })) });
  const start = () => createEmbeddings(db, { lib, hosts: new Map(), home: {}, config: {} });
  let embeddings = start();
  t.after(() => embeddings.close());
  assert.equal(embeddings.settings().provider, "local");
  let valid = false;
  t.mock.method(globalThis, "fetch", async (url, { body, redirect }) => {
    assert.equal(url, "https://api.openai.com/v1/embeddings");
    assert.equal(redirect, "error");
    const embedding = valid ? Array(1024).fill(0) : [1];
    return { ok: true, json: async () => ({ data: JSON.parse(body).input.map((_, index) => ({ index, embedding })) }) };
  });
  const count = () => db.prepare("SELECT count(*) n FROM tet_vectors").get().n;
  const select = () => embeddings.settings({ provider: "openai", apiKey: "test-key" });
  await assert.rejects(select(), /Invalid OpenAI embedding/);
  assert.equal(embeddings.settings().provider, "local");
  valid = true;
  assert.equal(JSON.stringify(await select()).includes("test-key"), false);
  await embeddings.sync();
  assert.equal(count(), 3);
  await embeddings.close();
  embeddings = start();
  assert.equal(embeddings.settings().ready, true);
  assert.equal((await embeddings.search("personal", "birds")).length, 3);
  lib.remove({ ...ref, messageId: "user" });
  assert.equal(count(), 2);
  lib.undo("personal", note.id, note.revisionId);
  assert.equal(count(), 1);
  assert.equal((await embeddings.search("personal", "birds")).length, 1);
  assert.equal((await embeddings.settings({ provider: "local" })).ready, false);
  assert.equal(count(), 0);
});

// Catches one long conversation filling the closest matches, and private, deleted or non-thread sources joining them.
test("similar threads name each readable conversation once by its closest message", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  lib.note("personal", { name: "Release", text: "release" });
  const importThread = (threadId, texts) => lib.importConversation({ source: "chatgpt", environmentId: "archive", threadId, title: threadId,
    messages: texts.map((text, i) => ({ id: threadId + i, role: "user", author: "me", text, createdAt: new Date().toISOString() })) });
  importThread("long", Array(40).fill("release"));
  importThread("short", ["unrelated", "nearly release"]);
  importThread("gone", ["release"]);
  const angle = { release: 0, "nearly release": 0.3, unrelated: 1.5 };
  t.mock.method(globalThis, "fetch", async (_, { body }) => ({ ok: true, json: async () => ({ data: JSON.parse(body).input.map((text, index) => {
    const a = angle[text] ?? 0;
    return { index, embedding: [Math.cos(a), Math.sin(a), ...Array(1022).fill(0)] };
  }) }) }));
  const embeddings = createEmbeddings(db, { lib, hosts: new Map(), home: {}, config: {} });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "test" });
  await embeddings.sync();
  lib.remove({ source: "chatgpt", environmentId: "archive", threadId: "gone" });
  const memory = createMemory({ lib, hosts: new Map(), home: {}, embeddings });
  const refs = await memory.similar("personal", "release");
  assert.deepEqual(refs.map(ref => ref.threadId), ["long", "short"]);
  assert.equal(refs[1].messageId, "short1");
});

// One thread whose snapshot or embedding keeps failing must not keep the index unready forever.
test("a failing thread does not block search readiness and is retried after its backoff", async t => {
  using db = new DatabaseSync(":memory:");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const updatedAt = new Date().toISOString();
  const threads = ["ok", "snapshot", "embed"].map(id => ({ id, title: id, updatedAt, itemCount: 1 }));
  let broken = true;
  const home = { ready: true, environmentId: "home", client: { threads: {
    list: () => threads,
    async getSnapshot(id) {
      if (broken && id === "snapshot") throw new Error("timeout");
      return { projection: { thread: threads.find(row => row.id === id), messages: [], runs: [],
        visibleTurnItems: [{ sourceThreadId: id, item: { type: "user_message", messageId: id, text: id } }] } };
    },
  } } };
  const hosts = new Map([["home", home]]);
  const lib = createLibrary(db, ref => sourceThread(hosts, ref));
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    const { input } = JSON.parse(body);
    if (broken && input.includes("embed")) return { ok: false, status: 500 };
    return { ok: true, json: async () => ({ data: input.map((_, index) => ({ index, embedding: Array(1024).fill(1) })) }) };
  });
  t.mock.method(console, "warn", () => {});
  const embeddings = createEmbeddings(db, { lib, hosts, home, contact: () => null, config: {} });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "test" });
  const found = async () => (await embeddings.search("personal", "q", () => true)).map(hit => hit.ref.threadId).sort();
  await embeddings.sync();
  assert.deepEqual([embeddings.settings().ready, embeddings.settings().failed], [true, true]);
  assert.deepEqual(await found(), ["ok"]);
  broken = false;
  await embeddings.sync();
  assert.deepEqual([embeddings.settings().failed, await found()], [true, ["embed", "ok"]]);
  t.mock.timers.tick(3_600_000);
  await embeddings.sync();
  assert.equal(embeddings.settings().failed, false);
  assert.deepEqual(await found(), ["embed", "ok", "snapshot"]);
});

// A full snapshot of a very large thread can exhaust Tet's memory. Older messages, and the post that
// started a reply's run, must come from history pages.
test("a Tet thread is indexed from its bounded snapshot and older history pages", async t => {
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId)");
  db.prepare("INSERT INTO tet_posts VALUES ('personal', 'tet', 'tet', 'post')").run();
  const contact = { source: "seszat", environmentId: "home", threadId: "tet" };
  const thread = { id: "tet", title: "Tet", updatedAt: new Date().toISOString(), itemCount: 3 };
  const item = (type, messageId, inputIntent) => ({ sourceThreadId: "tet",
    item: { type, messageId, runId: "run", inputIntent, text: messageId, streaming: false } });
  const home = { ready: true, environmentId: "home", client: { threads: {
    list: () => [thread],
    async getSnapshot(id, options) {
      assert.deepEqual(options, { bounded: true });
      return { projection: { thread, messages: [], runs: [], visibleTurnItems: [item("assistant_message", "reply")] },
        historyCursor: "older", hasMoreHistory: true };
    },
    async getHistoryPage(id, query) {
      assert.deepEqual(query, { cursor: "older", view: "conversation" });
      return { items: [item("user_message", "post", "turn_start"), item("user_message", "steer", "steer")],
        nextCursor: null, hasMoreHistory: false };
    },
  } } };
  const hosts = new Map([["home", home]]);
  const lib = createLibrary(db, ref => sourceThread(hosts, ref));
  t.mock.method(globalThis, "fetch", async (_, { body }) => ({ ok: true, json: async () => ({
    data: JSON.parse(body).input.map((_, index) => ({ index, embedding: Array(1024).fill(1) })) }) }));
  const embeddings = createEmbeddings(db, { lib, hosts, home, contact: () => contact, config: {} });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "test" });
  await embeddings.sync();
  assert.deepEqual(db.prepare("SELECT messageId, post FROM tet_vectors ORDER BY messageId").all().map(row => ({ ...row })),
    [{ messageId: "post", post: "post" }, { messageId: "reply", post: "post" }]);
});

// A --tet-only home lists only its own engine. Work hosts join through `readers` as the home's Connect grant pairs them.
const tetOnlyHome = () => ({ environmentId: "home", name: "Athena", ready: true, tetOnly: true,
  config: { environment: { capabilities: { scopedThreadSearch: true } } },
  client: { threads: { list: async () => [], search: async () => ({ matches: [] }) } } });

function mockEmbeddings(t) {
  t.mock.method(globalThis, "fetch", async (_, { body }) => ({ ok: true, json: async () => ({
    data: JSON.parse(body).input.map((text, index) => {
      const embedding = Array(1024).fill(0);
      embedding[/wiertar/i.test(text) ? 0 : 1] = 1;
      return { index, embedding };
    }),
  }) }));
}

// A shared work host where "member" owns three threads (one assigned to a hidden Space later, one delegated from the
// home's "plan") and the owner one. Each first message is only on an older history page, and each window holds a tool
// output and a system message.
function pairedWorkHost(t, readers, db, { sent = [], snapshots = [] } = {}) {
  const createdAt = new Date().toISOString();
  let lists = 0;
  const threads = [["mine", "member", "Do ławki użyję wiertarki D-17", "Kupiłem akumulatory"],
    ["hidden", "member", "Wiertarka jako dowód", "Pozew"], ["theirs", undefined, "Moja wiertarka", "Obiad"],
    ["child", "member", "Plan krok 1", "Plan krok 2"]]
    .map(([id, ownerSubject, ...texts]) => ({ id, title: id, ownerSubject, updatedAt: createdAt, itemCount: 3,
      ...(id === "child" && { delegatedFrom: { environmentId: "home", threadId: "plan" } }),
      messages: texts.map((text, i) => ({ messageId: id + (i + 1), text, role: "user", turnItemId: id + i, createdAt })) }));
  const messages = threads.flatMap(row => row.messages.map(message => ({ row, message })));
  const item = (threadId, { messageId, text, createdBy = "user", senderThreadId, scheduledTaskId }) => ({ sourceThreadId: threadId,
    item: { type: "user_message", messageId, runId: messageId, inputIntent: "turn_start", text, streaming: false,
      createdBy, ...(senderThreadId && { senderThreadId }), ...(scheduledTaskId && { scheduledTaskId }) } });
  const thread = id => threads.find(row => row.id === id);
  const client = {
    getConfig: async () => ({ environment: {} }),
    getState: async () => ({ phase: "connected", environmentId: "work", generation: 1 }),
    getDescriptor: async () => ({ environmentId: "work" }),
    getSessionState: async () => ({ authenticated: true, scopes: ["orchestration:read"] }),
    threads: {
      get: async id => ({ thread: thread(id) }),
      list: async () => { lists++; return threads; },
      // An engine without scoped search returns matches from every thread.
      search: async ({ query }) => ({ matches: messages.filter(({ message }) => message.text.toLowerCase().includes(query))
        .map(({ row, message }) => ({ threadId: row.id, messageId: message.messageId, createdAt })) }),
      async readMessageContext({ threadId, messageId }) {
        const { row, message } = messages.find(({ row, message }) => row.id === threadId && message.messageId === messageId);
        return { thread: row, target: message, before: [], after: [] };
      },
      async getSnapshot(threadId, options) {
        assert.deepEqual(options, { bounded: true });
        snapshots.push(threadId);
        const tool = { sourceThreadId: threadId, item: { type: "command_execution", output: "tool output", streaming: false } };
        const system = { id: threadId + "-system", threadId, role: "system", text: "system prompt", streaming: false };
        const own = thread(threadId).messages[1];
        const wake = { id: threadId + "-wake", threadId, role: "user", createdBy: "system", text: "PR ready" };
        return { projection: { thread: thread(threadId), runs: [],
          messages: [system, wake, { ...own, threadId, id: own.messageId, createdBy: "user" }],
          visibleTurnItems: [item(threadId, own), item(threadId, { ...wake, messageId: wake.id }), tool] },
        historyCursor: "older", hasMoreHistory: true };
      },
      async getHistoryPage(threadId, { cursor }) {
        assert.equal(cursor, "older");
        const own = thread(threadId).messages[0];
        const system = { messageId: threadId + "-older-system", createdBy: "system", text: "system prompt" };
        // Real Seszat conversation history pages omit `messages` for user_message items and carry creation fields on the item.
        return { items: [item(threadId, own), item(threadId, system)], nextCursor: null, hasMoreHistory: false };
      },
    },
  };
  const server = { onclose() {}, async send(data) { sent.push(JSON.stringify(data)); device.onmessage(data); } };
  const device = { async send(data) { server.onmessage(data); } };
  serveWork(server, ":memory:", "grant", { client, ready: true, environmentId: "work", name: "Hephaistos",
    person: { subject: "member", expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString() }, environmentOwnerSubject: "owner" });
  let connect, disconnect;
  const work = workHosts(null, readers.get("home"), () => {}, null, null, null, null, (open, down) => {
    connect = open;
    disconnect = down;
  }, { readers, db });
  t.after(() => { work.close(); server.onclose(); });
  const route = { id: "hephaistos", side: "device", service: "tools" };
  return {
    work,
    connect: () => connect(route, device, () => true),
    // Losing the Connect control connection removes every route without revoking any of them.
    drop: () => disconnect(route, true),
    reconcile: work.reconcile,
    lists: () => lists,
    // A work host without this update answers hello without the history capability.
    connectOld: () => connect({ ...route, id: "old" }, { send({ id, action }) {
      if (action === "hello") this.onmessage({ id, value: { environmentId: "old", name: "Draugr", result: 3 } });
      else if (action === "result") this.onmessage({ id, value: { runId: "existing", status: "working" } });
      else this.onmessage({ id, status: 400 });
    } }, () => true),
  };
}

// A daily task must not land on a computer that sleeps while one that stays on is ready, whatever order they connected in.
// A host of an older version does not say what it is.
test("a recurring task prefers a computer that stays on", async t => {
  const connected = {}, home = { environmentId: "home", ready: true, tetOnly: true };
  let disconnect;
  const work = workHosts(null, home, () => {}, null, null, null, null, (open, down) => { connected.open = open; disconnect = down; }, {});
  t.after(() => work.close());
  const connect = (environmentId, machine) => connected.open({ id: environmentId, host: environmentId, side: "device", service: "tools" }, { close() {}, send({ id, action }) {
    this.onmessage(action === "hello" ? { id, value: { environmentId, name: environmentId, result: 3, machine } } : { id, status: 400 });
  } }, () => true);
  assert.throws(() => work.taskHost(), { status: 503 });
  const picked = [];
  for (const [id, machine] of [["laptop", "laptop"], ["desk", "desktop"], ["old"], ["rack", "cloud"]]) {
    await connect(id, machine);
    picked.push(work.taskHost());
  }
  assert.deepEqual(picked, ["laptop", "desk", "old", "rack"]);
  assert.equal(work.taskHost("desk"), "desk");
  disconnect({ id: "rack", service: "tools" }, false);
  assert.equal(work.taskHost(), "old");
  assert.throws(() => work.taskHost("rack"), { status: 503 });
});

// A shared host must check ownership before issuing a job receipt, even for an ID supplied directly.
test("agent history and adoption share ownership and Space limits", async t => {
  using db = new DatabaseSync(":memory:");
  const readers = new Map([["home", tetOnlyHome()]]);
  const lib = createLibrary(db, ref => sourceThread(readers, ref));
  const { id } = lib.createSpace({ name: "Case", visibleToOthers: false });
  lib.assign({ source: "seszat", environmentId: "work", threadId: "hidden" }, id);
  const peer = pairedWorkHost(t, readers, db);
  await peer.connect();
  const known = new Map();
  const threads = agentThreads({ readers, work: peer.work, lib, conversation: { isContact: () => false },
    matters: { threadMatters: () => known } });
  const signal = AbortSignal.timeout(5000);
  const { threads: visible } = await threads.list("personal", {}, signal);
  assert.deepEqual(visible.map(row => row.threadId), ["mine"]);
  // A helper disappears from the list while an adopted thread keeps its matter ID.
  known.set("mine", { id: "matter", spaceId: "personal", added: false });
  assert.equal((await threads.list("personal", {}, signal)).threads.length, 0);
  known.get("mine").added = true;
  assert.equal((await threads.list("personal", {}, signal)).threads[0].matterId, "matter");
  // A matter agreed in a hidden Space stays there when its thread moves to one that others see.
  known.get("mine").spaceId = id;
  assert.deepEqual([(await threads.list("personal", {}, signal)).threads.length, (await threads.list(id, {}, signal)).threads.find(row => row.matterId)?.threadId],
    [0, "mine"]);
  known.get("mine").spaceId = "personal";
  const mine = { environmentId: "work", threadId: "mine" };
  // A system wake in a user_message must never appear as the person's words.
  const page = await threads.read("personal", mine, signal);
  assert.deepEqual(page.messages.map(row => row.text), ["Kupiłem akumulatory"]);
  const older = await threads.read("personal", { ...mine, ...page.older }, signal);
  assert.deepEqual(older.messages.map(row => row.text), ["Do ławki użyję wiertarki D-17"]);
  await assert.rejects(threads.read("personal", { ...mine, threadId: "hidden" }, signal), { status: 403 });
  const fields = { space: "personal", commandId: crypto.randomUUID(), threadId: "theirs" };
  const call = (action, params) => peer.work.call("work", action, params, signal);
  await assert.rejects(call("adopt", fields), { status: 403 });
  assert.deepEqual(await call("jobs", fields), []);
  fields.threadId = "mine";
  assert.equal((await call("adopt", fields)).messageId, null);
  assert.deepEqual(await call("result", { ...fields, messageId: null }), { runId: null, status: "idle" });
  // Upgrading the home first must leave existing matters working without granting adoption.
  await peer.connectOld();
  assert.equal((await peer.work.call("old", "result", fields, signal)).runId, "existing");
  await assert.rejects(peer.work.call("old", "adopt", fields, signal), /Update the work host/);
  await assert.rejects(threads.find("personal", { ...mine, environmentId: "old" }, signal), /Update the work host/);
});

// A list of threads must recheck the matter's Space visibility after awaiting waiting-thread snapshots.
test("listing threads drops a matter whose Space became hidden while the list was being read", async () => {
  using db = new DatabaseSync(":memory:");
  const updatedAt = new Date().toISOString();
  const thread = { id: "waiting-thread", title: "Waiting", status: "waiting", updatedAt };
  let onSnapshot = null;
  const host = {
    environmentId: "work", ready: true, config: {},
    client: { threads: {
      list: async () => [thread],
      async getSnapshot(id) {
        if (onSnapshot) onSnapshot();
        return { projection: { thread, messages: [], runs: [], visibleTurnItems: [], requests: [] } };
      },
    } },
  };
  const readers = new Map([["work", host]]);
  const lib = createLibrary(db, ref => sourceThread(readers, ref));
  const { id: matterSpace } = lib.createSpace({ name: "Client", visibleToOthers: true });
  const known = new Map([["waiting-thread", { id: "matter-1", spaceId: matterSpace, added: true }]]);
  const threads = agentThreads({
    readers, lib,
    work: { list: () => [{ environmentId: "work", name: "Worker", ready: true, adopt: true }] },
    conversation: { isContact: () => false },
    matters: { threadMatters: () => known },
  });
  const signal = AbortSignal.timeout(5000);
  // While the matter's Space is visible, the thread is offered with its matterId.
  const visible = await threads.list("personal", {}, signal);
  assert.deepEqual(visible.threads.map(row => [row.threadId, row.matterId]), [["waiting-thread", "matter-1"]]);
  // If the matter's Space becomes hidden while the waiting snapshot is in flight, it is not offered.
  onSnapshot = () => lib.updateSpace(matterSpace, { visibleToOthers: false });
  const hidden = await threads.list("personal", {}, signal);
  assert.deepEqual(hidden.threads, []);
});

// A --tet-only home read history only from its configured SDK hosts, so Tet's memory missed every work-host thread.
test("Tet searches and pages the person's own work-host threads through Connect, never another person's or a hidden Space's", async t => {
  using db = new DatabaseSync(":memory:");
  const contact = { source: "seszat", environmentId: "home", threadId: "tet" };
  const home = tetOnlyHome();
  const readers = new Map([["home", home]]);
  const lib = createLibrary(db, ref => sourceThread(readers, ref));
  const { id } = lib.createSpace({ name: "Case", visibleToOthers: false });
  lib.assign({ source: "seszat", environmentId: "work", threadId: "hidden" }, id);
  const sent = [], snapshots = [];
  await pairedWorkHost(t, readers, db, { sent, snapshots }).connect();
  mockEmbeddings(t);
  const embeddings = createEmbeddings(db, { lib, hosts: readers, home, contact: () => contact, config: {} });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "test" });
  await embeddings.sync();
  assert.deepEqual(db.prepare("SELECT thread->>'environmentId' e, thread->>'threadId' t, messageId m FROM tet_vectors ORDER BY 2, 3")
    .all().map(row => [row.e, row.t, row.m]), [["work", "hidden", "hidden1"], ["work", "hidden", "hidden2"],
    ["work", "mine", "mine1"], ["work", "mine", "mine2"]]);
  assert.deepEqual(snapshots.sort(), ["hidden", "mine"]);
  assert.ok(sent.length && !sent.some(data => /tool output|system prompt|theirs/.test(data)));
  const memory = createMemory({ lib, hosts: readers, home, embeddings });
  const search = workHosts => memory.history("personal", ["wiertarka"], { question: "Gdzie jest wiertarka?",
    visibleThreads: [contact], workHosts, contact, canReadPost: () => true });
  const { passages, gaps } = await search(true);
  assert.deepEqual(passages[0].ref, { source: "seszat", environmentId: "work", threadId: "mine", messageId: "mine1" });
  assert.equal(passages[0].text, "Do ławki użyję wiertarki D-17");
  assert.ok(passages.every(row => row.ref.threadId === "mine"));
  assert.deepEqual(gaps, []);
  // A device's own search still covers only the threads it can open.
  assert.deepEqual((await search(false)).passages, []);
});

// A dropped Connect connection or an asleep parent host deleted a healthy work host's vectors, an ended or long-unseen
// grant kept them, and a delegated thread whose parent was gone listed its work host on every pass.
test("work-host vectors survive drops, restarts and asleep parent hosts, and go with an ended or expired grant", async t => {
  using db = new DatabaseSync(":memory:");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  mockEmbeddings(t);
  const home = tetOnlyHome();
  // The home holds the parent of the work host's "child", and a thread delegated from a work-host thread since deleted.
  const updatedAt = new Date().toISOString();
  home.client.threads.list = async () => [{ id: "plan", title: "plan", updatedAt },
    { id: "delegated", title: "delegated", updatedAt, delegatedFrom: { environmentId: "work", threadId: "removed" } }];
  const count = () => db.prepare("SELECT count(*) n FROM tet_vectors WHERE thread->>'environmentId'='work'").get().n;
  function start() {
    const readers = new Map([["home", home]]);
    const work = pairedWorkHost(t, readers, db);
    const lib = createLibrary(db, ref => sourceThread(readers, ref));
    const embeddings = createEmbeddings(db, { lib, hosts: readers, home, contact: () => null, config: {} });
    t.after(() => embeddings.close());
    const memory = createMemory({ lib, hosts: readers, home, embeddings });
    const gaps = async () => (await memory.history("personal", ["wiertarka"], { visibleThreads: [], workHosts: true })).gaps.sort();
    return { work, embeddings, gaps };
  }
  const first = start();
  await first.work.connect();
  await first.embeddings.settings({ provider: "openai", apiKey: "test" });
  await first.embeddings.sync();
  assert.equal(count(), 6);
  const lists = first.work.lists();
  for (let i = 0; i < 5; i++) await first.embeddings.sync();
  assert.equal(first.work.lists(), lists);
  home.ready = false;
  t.mock.timers.tick(600_000);
  await first.embeddings.sync();
  assert.equal(first.work.lists(), lists + 1);
  assert.equal(count(), 6);
  home.ready = true;
  first.work.drop();
  await first.embeddings.sync();
  assert.equal(count(), 6);
  assert.deepEqual(await first.gaps(), ["Hephaistos could not be fully searched."]);
  await first.embeddings.close();
  // The home restarts while Hephaistos sleeps, and Draugr has not been updated.
  const restarted = start();
  await restarted.embeddings.sync();
  assert.equal(count(), 6);
  await restarted.work.connectOld();
  assert.deepEqual(await restarted.gaps(), ["Draugr could not be fully searched.", "Hephaistos could not be fully searched."]);
  // Hephaistos's grant ended while the home was down, so the next confirmed snapshot omits it.
  restarted.work.reconcile([{ id: "old" }]);
  await restarted.embeddings.sync();
  assert.equal(count(), 0);
  assert.deepEqual(await restarted.gaps(), ["Draugr could not be fully searched."]);
  // Paired again, then unseen for 31 days while the home keeps running.
  await restarted.work.connect();
  await restarted.embeddings.sync();
  assert.equal(count(), 6);
  restarted.work.drop();
  t.mock.timers.tick(31 * 86_400_000);
  await restarted.embeddings.sync();
  assert.equal(count(), 0);
});

// Library backfill pages through large message and revision sets without loading every document at once.
test("library backfill pages messages and revisions across chunk boundaries while preserving integrity checks", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const space = lib.createSpace({ name: "Archive" });
  const threadKey = JSON.stringify({ source: "library", environmentId: "home", threadId: "bulk" });
  db.prepare("INSERT INTO lib_threads(key, spaceId, info) VALUES (?, ?, ?)").run(threadKey, space.id, "{}");
  db.exec("BEGIN");
  const insMsg = db.prepare("INSERT INTO lib_messages(seq, thread, id, position, body) VALUES (?, ?, ?, ?, ?)");
  for (let i = 1; i <= 140; i++) {
    insMsg.run(i, threadKey, `m${i}`, i, JSON.stringify({ role: "user", text: `message ${i}` }));
  }
  const insRev = db.prepare("INSERT INTO lib_revisions(seq, id, revisionId, spaceId, data, bytes) VALUES (?, ?, ?, ?, ?, ?)");
  const longBlob = Buffer.from("a".repeat(20_000));
  for (let i = 1; i <= 270; i++) {
    insRev.run(i, `doc-${i}`, `rev-${i}`, space.id,
      JSON.stringify({ name: `doc-${i}.txt`, searchable: "text" }),
      i <= 5 ? longBlob : Buffer.from(`body ${i}`));
  }
  db.exec("COMMIT");

  let calls = 0, maxInput = 0, edited = false;
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    calls++;
    const { input } = JSON.parse(body);
    for (const text of input) if (text.length > maxInput) maxInput = text.length;
    // Simulate a message edit while its batch is in flight; allowed() must reject the stale vector.
    if (!edited && input.includes("message 1")) {
      edited = true;
      insRev.run(271, "late", "rev-late", space.id, JSON.stringify({ name: "late.txt" }), null);
      db.prepare("UPDATE lib_messages SET body=? WHERE seq=1")
        .run(JSON.stringify({ role: "user", text: "message 1 edited" }));
    }
    const embedding = [1, ...Array(1023).fill(0)];
    return { ok: true, json: async () => ({ data: input.map((_, index) => ({ index, embedding })) }) };
  });

  const embeddings = createEmbeddings(db, { lib, hosts: new Map(), home: {}, config: {} });
  t.after(() => embeddings.close());
  await embeddings.settings({ provider: "openai", apiKey: "test" });
  await embeddings.sync();

  const count = () => db.prepare("SELECT count(*) n FROM tet_vectors").get().n;
  // 139 messages (m1 rejected due to concurrent edit) + 270 revisions = 409
  assert.equal(count(), 409);
  assert.equal(db.prepare("SELECT 1 FROM tet_vectors WHERE message=1").get(), undefined);
  assert.ok(maxInput <= 8000, `expected clipped input <= 8000, got ${maxInput}`);

  // A running pass must finish even when new revisions keep arriving.
  assert.equal(db.prepare("SELECT 1 FROM tet_vectors WHERE revision=271").get(), undefined);
  const callsAfterFirst = calls;
  await embeddings.sync();
  assert.equal(count(), 411);
  assert.equal(calls, callsAfterFirst + 1);

  // Subsequent pass is a no-op.
  await embeddings.sync();
  assert.equal(calls, callsAfterFirst + 1);
});
