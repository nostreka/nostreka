// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { listThreads, sourceThread } from "../build/seszat/tet/lineage.mjs";
import { createMemory } from "../build/seszat/tet/memory.mjs";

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
      config: { environment: { capabilities: { scopedThreadSearch: true, ephemeralGeneration: true } } },
      client: {
        rpc(_, { prompt }) {
          prompts.push(prompt);
          return { output: prompts.length === 1 ? { queries: [] } : { answer: "Found", citations: [1] } };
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
  }
});
