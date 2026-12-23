// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { linkedRequests } from "../client/pull-requests.mjs";

test("An older shell delta cannot resurrect a failure after refresh or restore a dismissed link", () => {
  const snapshot = { state: "open", checksState: "failing", syncedAt: "2026-01-01T12:00:00Z" };
  const link = { url: "https://forge.example/change/2", snapshot };
  const thread = { pullRequests: [link, { ...link, source: "stack-dismissed" }] };
  const previous = linkedRequests(thread);
  assert.equal(previous.length, 1);
  assert.equal(previous[0].attention, true);
  previous[0] = { ...previous[0], attention: false, readAt: previous[0].readAt + 1 };
  assert.equal(linkedRequests(thread, previous)[0].attention, false);
  assert.equal(linkedRequests({ pullRequests: [] }, previous), undefined);
  snapshot.state = "merged";
  assert.equal(linkedRequests(thread)[0].attention, false);
});
