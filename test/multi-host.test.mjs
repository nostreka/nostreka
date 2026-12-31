// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { connections } from "../build/seszat/client/hosts.mjs";
import { excerpt, searchThreads } from "../build/seszat/client/search.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { serveWork, workClient } from "../build/seszat/connect/work.mjs";
import { createContactReader } from "../build/seszat/tet/contact.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createMemory } from "../build/seszat/tet/memory.mjs";
import { messageFileResults, normalize, searchResults, searchTerms } from "../build/seszat/web/page/exchange.js";

// A sleeping machine must not hold back a healthy search or let a replaced session contribute hits.
test("search returns partial results from the current hosts while others wake", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hosts = new Map();
  for (const environmentId of ["sleeping", "ready", "replaced"]) {
    hosts.set(environmentId, { environmentId, generation: 1, catalogSynced: Promise.resolve(true), ready: environmentId !== "sleeping",
      parked: environmentId === "sleeping", threads: new Map([["thread", { id: "thread" }]]),
      config: { environment: { capabilities: { scopedThreadSearch: true } } },
      client: { threads: { search: async () => ({ matches: [{ threadId: "thread", messageId: "msg", snippet: "here" }] }) } } });
  }
  const app = workspace({ hosts, emit() {} });
  const wake = Promise.withResolvers();
  const search = app.searchConversations({ query: "here" }, undefined, (host, run) =>
    host.parked ? wake.promise.then(() => run(host)) : run(host));
  await setImmediate();
  hosts.get("replaced").generation++;
  t.mock.timers.tick(1500);
  const result = await search;
  assert.equal(result.partial, true);
  assert.deepEqual(result.hits.map(hit => hit.ref.environmentId), ["ready"]);
  // Repeating with `wait` includes the computer that needed longer to wake up.
  const patient = app.searchConversations({ query: "here", wait: true }, undefined, (host, run) =>
    host.parked ? wake.promise.then(() => run(host)) : run(host));
  await setImmediate();
  t.mock.timers.tick(5000);
  hosts.get("sleeping").ready = true;
  wake.resolve();
  assert.deepEqual((await patient).hits.map(hit => hit.ref.environmentId).sort(), ["ready", "replaced", "sleeping"]);
  hosts.get("sleeping").ready = false;
  hosts.delete("sleeping");
  const complete = await app.searchConversations({ query: "here" });
  assert.equal(complete.partial, false);
  assert.equal(complete.hits.length, 2);
});

// Catches a long conversation such as Tet filling the top of the results and hiding every other thread.
test("search shows each conversation once before repeating any", async t => {
  const hit = (threadId, messageId) => ({ threadId, messageId, snippet: "wydanie Nostreki" });
  const host = { environmentId: "work", generation: 1, catalogSynced: Promise.resolve(true), ready: true,
    threads: new Map(["release", "other"].map(id => [id, { id, title: id }])),
    config: { environment: { capabilities: { scopedThreadSearch: true } } },
    client: { threads: { search: async () => ({ matches: [hit("release", "r1"), hit("release", "r2"), hit("other", "o1")] }) } } };
  const app = workspace({ hosts: new Map([["work", host]]), emit() {} });
  t.after(() => app.dispose());
  const contact = messageId => ({ ref: { source: "tet", environmentId: "home", threadId: "tet", messageId }, text: "wydanie Nostreki" });
  app.setHome({ remote: true, homeEnvironmentId: "home", async request({ method }) {
    const ok = value => ({ status: 200, data: { value } });
    if (method === "changes") return new Promise(() => {});
    if (method === "catalog") return ok({ owner: "me", homeEnvironmentId: "home", tetOnly: true, available: true,
      spaces: [{ id: "personal", name: "Personal" }], assignments: [] });
    if (method === "search") return ok({ hits: [], partial: false });
    if (method === "contactSearch") return ok({ hits: [contact("t1"), contact("t2")], partial: false });
    throw new Error(method);
  } });
  await app.refresh();
  const { hits } = await app.searchConversations({ query: "wydania nostreka" });
  assert.deepEqual(hits.map(hit => hit.ref.messageId), ["t1", "r1", "o1", "t2", "r2"]);

  // The web portal merges Tet and each computer itself.
  const source = (service, hits) => ({ host: { route: { service, host: "h" },
    nav: { environments: [], threads: [...host.threads.keys()].map(threadId => ({ environmentId: "work", threadId })) } }, value: { hits } });
  const merged = searchResults({ values: [source("tet", hits.filter(hit => hit.contact)), source("host", hits.filter(hit => !hit.contact))] },
    { home: true, split: "h", spaces: [], threads: [...host.threads.keys()].map(threadId => ({ environmentId: "work", threadId, spaceId: "personal" })) }, true);
  assert.deepEqual(merged.hits.map(hit => hit.ref.messageId), ["t1", "r1", "o1", "t2", "r2"]);
  // A half-remembered title matches in another case.
  const title = normalize("Przygotowanie i wydanie nowych wersji Nostreka");
  assert.ok(searchTerms("wydania nostreka").every(term => title.includes(term)));
});

// Catches the owner's search narrowing to what the open conversation may read, reaching a thread nobody can place,
// or handing its results to a model.
test("the owner searches every Space while the Tet home answers, and an agent's Space only sees what its switches allow", async t => {
  const ids = ["personal", "open", "hidden", "apart", "unverified"], asked = [], methods = [];
  const host = { environmentId: "work", generation: 1, catalogSynced: Promise.resolve(true), ready: true,
    threads: new Map(ids.map(id => [id, { id, title: id }])), config: { environment: { capabilities: { scopedThreadSearch: true } } },
    client: { threads: { async search({ threadIds }) { asked.push(threadIds); return { matches: [] }; } } } };
  const app = workspace({ hosts: new Map([["work", host]]), emit() {} });
  t.after(() => app.dispose());
  app.setHome({ remote: true, homeEnvironmentId: "home", async request({ method, spaceId, params }) {
    if (method === "changes") return new Promise(() => {});
    if (method !== "catalog") methods.push([method, spaceId, params.everywhere]);
    return { status: 200, data: { value: method === "catalog" ? { owner: "me", homeEnvironmentId: "home", tetOnly: true, available: true,
      spaces: ids.slice(0, -1).map(id => ({ id, name: id, seesOthers: id !== "apart", visibleToOthers: id !== "hidden" })),
      assignments: ids.slice(1).map(id => ({ ref: { source: "seszat", environmentId: "work", threadId: id }, spaceId: id === "unverified" ? null : id })) } : { hits: [] } } };
  } });
  await app.refresh();
  await app.searchConversations({ query: "wydanie" });
  await app.similarThreads({ query: "wydanie" });
  assert.deepEqual(methods.splice(0), [["search", "personal", true], ["contactSearch", "personal", undefined], ["similarThreads", "personal", true]]);
  // A picker that shows one Space keeps to it and to what it may read.
  await app.searchConversations({ spaceId: "personal", query: "wydanie" });
  await app.searchConversations({ spaceId: "apart", query: "wydanie" });
  assert.ok(methods.every(([, , everywhere]) => everywhere === undefined));
  app.suspendHome();
  await app.searchConversations({ query: "wydanie" });
  assert.deepEqual(asked, [ids.slice(0, -1), ["personal", "open", "apart"], ["apart"], ["personal"]]);
});

// Repeated panels may skip a settled run's snapshot only within its original grant and access generation.
test("job summaries reuse verified runs and refresh them after access or run changes", async t => {
  const environmentId = "host";
  let generation = 1, reads = 0, allowed = true, status = "completed";
  const client = {
    getState: async () => ({ phase: "connected", environmentId, generation }),
    getDescriptor: async () => ({ environmentId }),
    getSessionState: async () => ({ authenticated: allowed, scopes: ["orchestration:read"] }),
    threads: {
      list: async () => [{ id: ref.threadId, title: "Work", latestRunId: "run", status,
        activeRunId: status === "running" ? "run" : null }],
      async getSnapshot(threadId) {
        reads++;
        return { projection: { thread: { id: threadId, lineage: {} }, runs: [{ threadId, id: "run", userMessageId: messageId, status }] } };
      },
    },
  };
  const host = { ready: true, client, environmentId };
  const server = { onclose() {}, async send(message) { device.onmessage(message); } };
  const device = { async send(message) { server.onmessage(message); } };
  serveWork(server, ":memory:", "grant", host);
  t.after(() => server.onclose());
  const request = workClient(device);
  const space = "personal", commandId = crypto.randomUUID();
  const { ref, messageId } = await request("prepare", { space, commandId });
  const jobs = () => request("jobs", { space });
  assert.equal((await jobs())[0].status, "completed");
  assert.equal((await jobs())[0].status, "completed");
  assert.equal(reads, 1);
  assert.deepEqual(await request("jobs", { space: "other" }), []);
  generation++;
  await jobs();
  assert.equal(reads, 2);
  status = "running";
  assert.equal((await jobs())[0].running, true);
  assert.equal(reads, 3);
  allowed = false;
  await assert.rejects(jobs(), { status: 503 });
  assert.deepEqual(await request("jobs", { space, commandId }), [{ ref, messageId }]);
});

// A ready host can expose active rows before its archive arrives, even after waking from idle.
test("search waits for the full catalog and reports a timed-out or interrupted sync", { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const archive = Promise.withResolvers(), active = Promise.withResolvers();
  let searches = 0;
  const client = {
    threads: { listArchived: () => archive.promise,
      search: async () => { searches++; return { matches: [{ threadId: "old", messageId: "msg", snippet: "here" }] }; } },
    async *subscribeConfig() {},
    async *subscribe(tag, input, { signal }) {
      yield { kind: "snapshot", snapshot: { snapshotSequence: 1, projects: [], threads: [{ id: "live" }], archivedThreads: [] } };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve));
    },
  };
  const pool = connections({ native() {}, changed() {}, emit(type) { if (type === "snapshot") active.resolve(); },
    openHost({ environmentId }, ready) {
      const host = { environmentId, client, ready: true, close() {},
        config: { environment: { capabilities: { scopedThreadSearch: true } } } };
      queueMicrotask(() => ready(host));
      return host;
    },
  });
  t.after(() => pool.detach("env"));
  const app = workspace({ hosts: pool.hosts, emit() {} });
  pool.register({ environmentId: "env" });
  await active.promise;
  const timedOut = app.searchConversations({ query: "here" });
  await setImmediate();
  t.mock.timers.tick(9000);
  assert.deepEqual(await timedOut, { partial: true, hits: [] });
  assert.equal(searches, 0);
  const pending = app.searchConversations({ query: "here" });
  await setImmediate();
  archive.resolve({ threads: [{ id: "old" }] });
  const result = await pending;
  assert.equal(result.partial, false);
  assert.equal(result.hits[0].ref.threadId, "old");
  assert.equal(searches, 1);
  pool.suspend("env");
  assert.deepEqual(await app.searchConversations({ query: "here" }), { partial: true, hits: [] });
  assert.equal(searches, 1);
});

// Catches non-coverage search gaps (missing attachments, unavailable semantic search, text-only hosts) marking a complete search as partial, and missing source names when a source is actually skipped.
test("search only reports partial when messages were missed and names unsearched sources", async t => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const now = "2026-12-20T10:00:00.000Z";
  lib.importConversation({
    source: "chatgpt",
    environmentId: "import",
    threadId: "lazienka",
    title: "Ogrzewanie łazienki",
    messages: [
      {
        id: "m1",
        role: "user",
        author: "Tata",
        text: "Jaki grzejnik w łazience wybrać?",
        createdAt: now,
        files: [{ id: "f1", name: "plan.png", mime: "image/png", missing: true }],
      },
      {
        id: "m2",
        role: "assistant",
        author: "ChatGPT",
        text: "**Rekomendacja:**\n\n> Grzejnik w łazience najlepiej dobrać z zapasem mocy.",
        createdAt: now,
      },
    ],
  });
  const textOnlyHost = {
    environmentId: "old",
    name: "OldMac",
    ready: true,
    config: { environment: { capabilities: { scopedThreadSearch: false } } },
    client: {
      threads: {
        list: async () => [{ id: "t1", title: "Notatki", updatedAt: now }],
        searchInThread: async () => ({ navigation: [], totalMatches: 0, complete: true }),
      },
    },
  };
  const homeHost = { environmentId: "home", name: "Athena", ready: true, config: { environment: { capabilities: { scopedThreadSearch: true } } } };
  const memory = createMemory({ lib, hosts: new Map([["home", homeHost], ["old", textOnlyHost]]), home: homeHost });

  const memResult = await memory.search("personal", "grzejnik w łazience", {
    meaning: true,
    visibleThreads: [{ source: "seszat", environmentId: "old", threadId: "t1" }],
  });
  assert.equal(memResult.hits.length, 2);
  assert.equal(memResult.partial, false);
  assert.equal(memResult.missed, undefined);
  assert.ok(memResult.gaps.includes("Some attachments are missing."));
  assert.ok(memResult.gaps.some(g => g.startsWith("Word matches only.")));
  assert.ok(memResult.gaps.some(g => g.includes("searches message text and titles only")));

  // In a --tet-only workspace, missing attachments on an archive hit must not set partial,
  // while >50 Tet contact hits stay partial for older clients and report truncated for current ones.
  let contactReply = { hits: [], partial: false };
  const app = workspace({ hosts: new Map(), emit() {} });
  t.after(() => app.dispose());
  app.setHome({
    remote: true,
    homeEnvironmentId: "home",
    async request({ method, spaceId, params }) {
      const ok = value => ({ status: 200, data: { value } });
      if (method === "changes") return new Promise(() => {});
      if (method === "catalog") return ok({ owner: "dad", homeEnvironmentId: "home", tetOnly: true, available: true, spaces: lib.spaces(), assignments: [] });
      if (method === "search") return ok(await memory.search(spaceId, params.query, { visibleThreads: [] }));
      if (method === "contactSearch") return ok(contactReply);
      throw new Error(method);
    },
  });
  await app.refresh();
  const clean = await app.searchConversations({ query: "grzejnik w łazience" });
  assert.equal(clean.partial, false);
  assert.equal(clean.missed, undefined);
  assert.equal(clean.truncated, undefined);
  assert.equal(clean.hits.length, 2);

  // Over 50 contactSearch hits keep partial: true for old/mobile clients and flag truncated: true.
  const contactReader = createContactReader({
    home: {
      environmentId: "home",
      ready: true,
      generation: 1,
      config: { environment: { capabilities: { scopedThreadSearch: true } } },
      client: {
        threads: {
          search: async () => ({
            matches: Array.from({ length: 51 }, (_, i) => ({ threadId: "tet", messageId: `c${i}`, snippet: "grzejnik w łazience" })),
          }),
        },
      },
    },
    lib,
    conversation: { contact: () => ({ source: "seszat", environmentId: "home", threadId: "tet" }) },
  });
  contactReply = await contactReader("contactSearch", { id: "personal" }, { query: "grzejnik w łazience" }, AbortSignal.timeout(5000));
  assert.equal(contactReply.hits.length, 50);
  assert.equal(contactReply.partial, true);
  assert.equal(contactReply.truncated, true);
  const cut = await app.searchConversations({ query: "grzejnik w łazience" });
  assert.equal(cut.partial, false);
  assert.equal(cut.truncated, true);
  assert.equal(cut.missed, undefined);

  // When a source actually fails, partial is true and the missed source is named.
  contactReply = { hits: [], partial: true };
  const missedTet = await app.searchConversations({ query: "grzejnik w łazience" });
  assert.equal(missedTet.partial, true);
  assert.deepEqual(missedTet.missed, ["Tet"]);

  const offlineHost = { environmentId: "draugr", name: "Draugr", ready: false, config: null };
  const offlineMem = createMemory({ lib, hosts: new Map([["home", homeHost], ["draugr", offlineHost]]), home: homeHost });
  const missedHost = await offlineMem.search("personal", "grzejnik w łazience", {
    visibleThreads: [{ source: "seszat", environmentId: "draugr", threadId: "t2" }],
  });
  assert.equal(missedHost.partial, true);
  assert.deepEqual(missedHost.missed, ["Draugr"]);

  // Portal aggregation names unsearched hosts from results.partial and home offline state.
  const portalMissed = searchResults(
    { values: [], partial: true },
    { home: false, spaces: [], threads: [], environments: [{ environmentId: "draugr", name: "Draugr" }] },
    true,
  );
  assert.equal(portalMissed.partial, true);
  assert.deepEqual(portalMissed.missed, ["Tet", "Draugr"]);
});

// Catches raw Markdown formatting (**bold**, > blockquotes, links, inline code) leaking into search result excerpts, or stripping dropping real matches in URLs or code identifiers.
test("search excerpts render Markdown as plain text without dropping matches", async () => {
  const archive = excerpt(
    "## Ogrzewanie\n\n**Rekomendacja:**\n\n> Grzejnik w łazience z `termostat_v2` — zobacz [poradnik](https://example.com).",
    "grzejnik w łazience",
  );
  assert.equal(archive, "Ogrzewanie Rekomendacja: Grzejnik w łazience z termostat_v2 — zobacz poradnik.");
  assert.equal(excerpt("Zobacz [plan](https://firma.pl/docs) dzisiaj.", "firma.pl"), "Zobacz [plan](https://firma.pl/docs) dzisiaj.");
  assert.equal(excerpt("Użyj `foo__bar__baz` w kodzie.", "foo__bar__baz"), "Użyj `foo__bar__baz` w kodzie.");

  const host = {
    environmentId: "work",
    ready: true,
    config: { environment: { capabilities: { scopedThreadSearch: true } } },
    client: {
      threads: {
        search: async () => ({
          matches: [
            { threadId: "t1", messageId: "m1", snippet: "> **Rekomendacja…** grzejnik w łazience" },
            { threadId: "t1", messageId: "m2", snippet: "Link [plan](https://firma.pl/docs) grzejnik w łazience" },
          ],
        }),
      },
    },
  };
  const live = await searchThreads(host, ["t1"], "grzejnik w łazience");
  assert.equal(live[0].text, "Rekomendacja… grzejnik w łazience");
  assert.equal(live[1].text, "Link plan grzejnik w łazience");
  const liveUrl = await searchThreads(host, ["t1"], "firma.pl");
  assert.equal(liveUrl[1].text, "Link [plan](https://firma.pl/docs) grzejnik w łazience");
});

test("question-card search opts in only on capable hosts and preserves unrecorded authors in Tet memory", async () => {
  const { createMemory } = await import("../build/seszat/tet/memory.mjs");
  const { createLibrary } = await import("../build/seszat/tet/library.mjs");
  const { DatabaseSync } = await import("node:sqlite");
  const searchCalls = [];
  const contextCalls = [];
  const createdAt = "2026-12-25T10:00:00.000Z";
  const cardTargetId = "item:card-only";
  const thread = { id: "t-qa", title: "Rollout choice", updatedAt: createdAt };
  const makeHost = (questionAnswerSearch) => ({
    environmentId: "work",
    name: "Work",
    ready: true,
    auth: "tok",
    config: { environment: { capabilities: { scopedThreadSearch: true, ...(questionAnswerSearch ? { questionAnswerSearch: true } : {}) } } },
    client: {
      threads: {
        list: async () => [thread],
        search: async (input) => {
          searchCalls.push(input);
          if (!input.includeQuestionAnswers) return { matches: [] };
          return {
            matches: [{
              threadId: "t-qa",
              messageId: cardTargetId,
              source: "user",
              snippet: "Which fallback?\nAmber Vault",
              createdAt,
              quality: 4,
            }],
          };
        },
        readMessageContext: async (input) => {
          contextCalls.push(input);
          if (!input.includeQuestionAnswers) throw new Error("Not found");
          return {
            thread,
            target: {
              messageId: cardTargetId,
              turnItemId: cardTargetId,
              runId: "run-1",
              role: "user",
              text: "Which fallback?\nAmber Vault",
              attachments: [{ id: "att-1", name: "spec.pdf", mimeType: "application/pdf" }],
              streaming: false,
              createdAt,
              updatedAt: createdAt,
            },
            before: [],
            after: [],
          };
        },
      },
    },
  });

  // Older host without capability: searchThreads does not send includeQuestionAnswers.
  const oldHost = makeHost(false);
  assert.deepEqual(await searchThreads(oldHost, ["t-qa"], "Amber Vault"), []);
  assert.equal(searchCalls.at(-1).includeQuestionAnswers, undefined);

  // Capable host: searchThreads opts in and returns the stable card target.
  const capableHost = makeHost(true);
  const directHits = await searchThreads(capableHost, ["t-qa"], "Amber Vault");
  assert.equal(searchCalls.at(-1).includeQuestionAnswers, true);
  assert.equal(directHits.length, 1);
  assert.equal(directHits[0].ref.messageId, cardTargetId);
  assert.match(directHits[0].text, /Amber Vault/);

  // Tet memory search also opts in, returns the card target and its attachment, and never guesses an author.
  const db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const hosts = new Map([["work", capableHost]]);
  const memory = createMemory({ db, lib, hosts, home: capableHost });
  const result = await memory.search("personal", "Amber Vault", {
    visibleThreads: [{ source: "seszat", environmentId: "work", threadId: "t-qa" }],
  });
  assert.equal(contextCalls.at(-1).includeQuestionAnswers, true);
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].ref.messageId, cardTargetId);
  assert.equal(result.hits[0].author, "");
  assert.deepEqual(result.hits[0].files.map((f) => ({ id: f.id, name: f.name })), [
    { id: "att-1", name: "spec.pdf" },
  ]);
  db.close();
});

// Catches a file found by a message that a computer reads with its own grant, while another is away or lost its grant meanwhile.
test("each computer finds delivered files by the words of its own messages", async t => {
  const fileRef = (revisionId, delivery = "confirmed") => ({ version: 1, spaceId: "personal", itemId: "item", revisionId, currentRevisionId: revisionId, origin: "file", delivery });
  const computer = (environmentId, change = () => {}) => ({ environmentId, name: environmentId, generation: 1, catalogSynced: Promise.resolve(true), ready: true,
    threads: new Map([["thread", { id: "thread" }]]), config: { environment: { capabilities: { scopedThreadSearch: true } } },
    client: { threads: { search: async () => ({ matches: [{ threadId: "thread", messageId: "rain", snippet: "ale ulewa ![IMG_4821.jpg](t3-context://v1/image/e40285db-be62" }] }),
      async readMessageContext({ threadId, messageId }) {
        change();
        return { thread: { id: threadId }, target: { messageId, text: "ale ulewa ![IMG_4821.jpg](t3-context://v1/image/e40285db-be62-4a7d-8fa9-29e452857c3d)", attachments: [{ id: "a", fileRef: fileRef("photo-" + environmentId) }, { id: "b", fileRef: fileRef("waiting", "pending") }, { id: "c" }] } };
      } } } });
  const hosts = new Map([["work", computer("work")], ["revoked", computer("revoked", () => { hosts.get("revoked").generation++; })],
    ["away", { ...computer("away"), ready: false }]]);
  const app = workspace({ hosts, emit() {} });
  t.after(() => app.dispose());
  const found = await app.findMessageFiles({ query: "ulewa" });
  assert.deepEqual(found.hits, [{ ref: { source: "seszat", environmentId: "work", threadId: "thread", messageId: "rain" }, text: "ale ulewa IMG_4821.jpg", revisionIds: ["photo-work"] }]);
  assert.equal(found.partial, true);
  assert.deepEqual(found.missed.sort(), ["away", "revoked"]);
  assert.deepEqual((await app.findMessageFiles({ query: "ulewa", thread: { environmentId: "work", threadId: "another" } })).hits, []);

  // The portal asks each computer. One that is too old to look for files is named and adds nothing.
  const host = (environmentId, name) => ({ request: 1, session: 1, nav: { environments: [{ environmentId, name }] } });
  const answer = (environmentId, name, value) => ({ host: host(environmentId, name), request: 1, session: 1, value });
  const environments = [{ environmentId: "work", name: "Laptop" }, { environmentId: "old", name: "Old" }, { environmentId: "away", name: "Away" }];
  const merged = messageFileResults({ values: [answer("work", "x", { hits: found.hits }), answer("old", "y", { hits: [{ ref: { environmentId: "old", threadId: "thread" }, text: "ulewa" }] })] },
    { environments, threads: [{ environmentId: "work", threadId: "thread" }, { environmentId: "old", threadId: "thread" }] });
  assert.deepEqual(merged, { hits: found.hits, partial: true, missed: ["Old", "Away"] });
});
