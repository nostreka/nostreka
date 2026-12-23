// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { groupOpenThreads } from "../client/view/integration.js";
import { threadNavigation } from "../build/seszat/web/host.mjs";

// Catches wrong heading thresholds, project rows shown as Spaces, lost catalog order, leaked hidden Spaces, or broken pinned/waiting/unknown placement.
test("groups open threads by Space with variant 2a rules and ignores projects and hidden Spaces", () => {
  const spaces = [
    { id: "nostreka", name: "Nostreka" },
    { id: "kata-app", name: "App Project", parentId: "nostreka" },
    { id: "infra", name: "Infra" },
    { id: "personal", name: "Personal" },
    { id: "home", name: "Home" },
    { id: "client", name: "Secret Client", visibleToOthers: false },
  ];

  // Missing catalog: never flash headings or inline Space names.
  const pending = groupOpenThreads([
    { threadId: "a", spaceId: "nostreka" },
    { threadId: "b", spaceId: "nostreka", waiting: true },
  ], []);
  assert.deepEqual(pending.groups, []);
  assert.equal(pending.showSingleSpace, false);
  assert.deepEqual(pending.singles.map(r => r.threadId), ["b", "a"]);

  // One Space in use (Personal or filtered to one non-Personal Space): no headings.
  const oneSpace = groupOpenThreads([
    { threadId: "a", spaceId: "personal" },
    { threadId: "b", spaceId: "personal", waiting: true },
  ], spaces);
  assert.deepEqual(oneSpace.groups, []);
  assert.equal(oneSpace.showSingleSpace, false);
  assert.deepEqual(oneSpace.singles.map(r => r.threadId), ["b", "a"]);

  const filteredOne = groupOpenThreads([
    { threadId: "n1", spaceId: "nostreka" },
    { threadId: "n2", spaceId: "nostreka", waiting: true },
  ], spaces);
  assert.deepEqual(filteredOne.groups, []);
  assert.equal(filteredOne.showSingleSpace, true);
  assert.deepEqual(filteredOne.singles.map(r => r.threadId), ["n2", "n1"]);

  // Multiple Spaces: >= 2 threads get headings in catalog order, project maps to its Space,
  // unknown/missing maps to Personal, hidden Space stays unlabelled with no heading, pinned stays on top, waiting comes first.
  const rows = [
    { threadId: "pin", spaceId: "infra", pinned: true },
    { threadId: "n1", spaceId: "nostreka" },
    { threadId: "n2", spaceId: "kata-app", waiting: true },
    { threadId: "i1", spaceId: "infra" },
    { threadId: "h1", spaceId: "home", waiting: true },
    { threadId: "u1", spaceId: "unknown-space" },
    { threadId: "m1" },
    { threadId: "c1", spaceId: "client" },
    { threadId: "c2", spaceId: "client" },
  ];
  const multi = groupOpenThreads(rows, spaces);
  assert.deepEqual(multi.pinned.map(r => r.threadId), ["pin"]);
  assert.equal(multi.showPinnedSpace(multi.pinned[0]), true);
  assert.deepEqual(multi.groups.map(g => [g.space.id, g.rows.map(r => r.threadId)]), [
    ["nostreka", ["n2", "n1"]],
    ["personal", ["u1", "m1"]],
  ]);
  assert.deepEqual(multi.singles.map(r => [r.threadId, multi.spaceOfRow.get(r)?.id ?? null]), [
    ["h1", "home"],
    ["i1", "infra"],
    ["c1", null],
    ["c2", null],
  ]);
  assert.equal(multi.showSingleSpace, true);
});

// Catches threadNavigation dropping pinned or settled flags needed to keep pinned threads on top and settled threads out of open Space groups.
test("threadNavigation preserves pinned and settled flags for open-thread Space grouping", () => {
  const hosts = new Map([["h1", {
    environmentId: "h1",
    name: "Laptop",
    ready: true,
    projects: [],
    threads: new Map([
      ["t-pin", { id: "t-pin", title: "Pinned", pinned: true, lastMessageAt: "2026-12-23T10:00:00Z" }],
      ["t-open", { id: "t-open", title: "Open", lastMessageAt: "2026-12-23T11:00:00Z" }],
      ["t-settled", { id: "t-settled", title: "Settled", settledAt: "2026-12-23T09:00:00Z", lastMessageAt: "2026-12-23T09:00:00Z" }],
    ]),
  }]]);
  const catalog = {
    spaces: [{ id: "personal", name: "Personal" }],
    threadSpaces: {
      '["h1","t-pin"]': "personal",
      '["h1","t-open"]': "personal",
      '["h1","t-settled"]': "personal",
    },
  };
  const nav = threadNavigation(hosts, "h1", catalog, true);
  const byId = new Map(nav.threads.map(row => [row.threadId, row]));
  assert.equal(byId.get("t-pin").pinned, true);
  assert.equal(byId.get("t-open").pinned, undefined);
  assert.equal(byId.get("t-open").settled, undefined);
  assert.equal(byId.get("t-settled").settled, true);
});
