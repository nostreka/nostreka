// SPDX-License-Identifier: MPL-2.0
// What a person sees of a requested page, and what happens to it, in every order in which Seszat, Browser and other
// devices can speak. The phone runs the same table.
import assert from "node:assert/strict";
import test from "node:test";
import { tabKey, viewOf, NO_PAGES } from "../shared/remote-pages.mjs";
import { CASES, explore, play } from "./remote-pages.cases.mjs";

for (const [group, rows] of Object.entries(CASES)) for (const row of rows) test(group + ": " + row.name, () => {
  const { does, looks, over, shows, answers } = play(row);
  assert.deepEqual(does, row.does);
  if (row.looks) assert.deepEqual(looks, row.looks);
  if (row.over) assert.deepEqual(over, row.over);
  for (const [name, value] of Object.entries(row.shows ?? {})) assert.deepEqual(shows[name], value, name);
  assert.deepEqual(answers, row.answers ?? {});
});

test("its rules hold in random orders with a second device and late, lost and outdated messages", () => {
  assert.equal(explore({ runs: 5000, moves: 60 }), null);
});

// Two tabs without an ID must never count as the same one.
test("a device or an incomplete tab has no page", () => {
  assert.equal(tabKey(undefined), null);
  assert.equal(tabKey({ browser: "b", worker: "w", peer: "p", thread: "t" }), null);
  assert.deepEqual([viewOf(NO_PAGES, null).mine, viewOf(NO_PAGES, null).pending], [false, null]);
});
