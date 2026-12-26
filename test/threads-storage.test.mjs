// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = { addEventListener() {} };
globalThis.document = { documentElement: { dataset: {} } };
const { previewGroups, removalSummary } = await import("../client/view/threads-storage.js");

// An undecided worktree shown as kept or removed, or one the engine left out of a long list, would mislead the person confirming it.
test("a preview keeps undecided and unlisted worktrees visible", () => {
  const entries = ["remove", "unknown", "keep"].map(outcome => ({ kind: "worktree", outcome }));
  entries.push({ kind: "logs", outcome: "remove" });
  const groups = previewGroups({ entries, categories: [{ kind: "worktree", counts: { remove: 4, unknown: 1, keep: 1 } }] });
  assert.deepEqual(groups.unknown, { listed: [entries[1]], more: 0 });
  assert.deepEqual(groups.keep.listed, [entries[2]]);
  assert.deepEqual(groups.remove, { listed: [entries[0], entries[3]], more: 3 });
});

test("managed previews count only omitted sizes and mark incomplete totals", () => {
  const entries = Array.from({ length: 1000 }, (_, i) => ({ bytes: 1000 - i, bytesComplete: true }));
  assert.deepEqual(removalSummary(entries.slice(0, 50)).more, 0);
  entries[0].bytesComplete = false;
  const summary = removalSummary(entries);
  assert.deepEqual(summary.listed, entries.slice(0, 50));
  assert.equal(summary.more, 950);
  assert.equal(summary.bytes, 950 * 951 / 2);
  assert.equal(summary.bytesComplete, true);
  entries[50].bytesComplete = false;
  assert.equal(removalSummary(entries).bytesComplete, false);
  entries[50] = { bytes: null, bytesComplete: true };
  assert.equal(removalSummary(entries).bytesComplete, false);
  assert.equal(removalSummary(entries).bytes, summary.bytes - 950);
});
