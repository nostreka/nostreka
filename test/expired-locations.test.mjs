// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { inspect, preferredPrepareSource } from "../build/seszat/client/inspection.mjs";

const thread = {
  id: "thread-1",
  modelSelection: { instanceId: "codex", model: "gpt-6" },
  workspaceRoot: "/tmp/neutral",
};

const projection = { thread, visibleTurnItems: [], subagents: [] };

const hostWith = (attached, scopes = ["orchestration:read", "orchestration:operate"]) => ({
  config: { providers: [] },
  client: {
    threads: { getFamily: async () => ({ threads: [] }) },
    rpc: async () => null,
    locations: { read: async () => attached },
    getSessionState: async () => ({ authenticated: true, scopes }),
  },
});

test("inspect separates active locations from expired working locations and prefers an attached reference", async () => {
  const attached = {
    threadId: "thread-1",
    attachments: [
      {
        attachment: { id: "att-ref", threadId: "thread-1", locationId: "loc-ref", role: "reference", detachedAt: null },
        location: { id: "loc-ref", cwd: "/repos/app", gitDirectory: "/repos/app/.git", gitCommonDirectoryIdentity: "repo-id-1" },
        repository: { canonicalKey: "github.com/nostreka/app", displayName: "nostreka/app" },
        branch: "main",
      },
      {
        attachment: { id: "att-exp", threadId: "thread-1", locationId: "loc-exp", role: "working", detachedAt: "2026-12-25T10:00:00.000Z" },
        location: { id: "loc-exp", cwd: "/worktrees/app-old", gitDirectory: "/repos/app/.git/worktrees/old", gitCommonDirectoryIdentity: "repo-id-1" },
        repository: { canonicalKey: "github.com/nostreka/app", displayName: "nostreka/app" },
        branch: "feat/old",
      },
      {
        attachment: { id: "att-exp-noref", threadId: "thread-1", locationId: "loc-exp-2", role: "working", detachedAt: "2026-12-25T11:00:00.000Z" },
        location: { id: "loc-exp-2", cwd: "/worktrees/other-old", gitDirectory: "/repos/other/.git/worktrees/old", gitCommonDirectoryIdentity: "repo-id-2" },
        repository: { canonicalKey: "github.com/nostreka/other", displayName: "nostreka/other" },
        branch: "fix/other",
      },
    ],
    operations: [
      { commandId: "op-done", status: "ready", error: null, change: { type: "refresh" } },
      { commandId: "op-fail", status: "failed", error: "Checkout missing", change: { type: "prepare", sourceLocationId: "loc-exp-2" } },
    ],
  };

  const result = await inspect(hostWith(attached), projection, true, AbortSignal.timeout(1000));
  assert.deepEqual(result.locations, [
    { id: "att-ref", locationId: "loc-ref", path: "/repos/app", repository: "nostreka/app", role: "reference", branch: "main" },
  ]);
  assert.deepEqual(result.expiredLocations, [
    {
      id: "att-exp",
      locationId: "loc-exp",
      sourceLocationId: "loc-ref",
      path: "/worktrees/app-old",
      repository: "nostreka/app",
      branch: "feat/old",
      detachedAt: "2026-12-25T10:00:00.000Z",
    },
    {
      id: "att-exp-noref",
      locationId: "loc-exp-2",
      sourceLocationId: "loc-exp-2",
      path: "/worktrees/other-old",
      repository: "nostreka/other",
      branch: "fix/other",
      detachedAt: "2026-12-25T11:00:00.000Z",
    },
  ]);
  assert.deepEqual(result.locationOperations, [
    { commandId: "op-fail", status: "failed", error: "Checkout missing", sourceLocationId: "loc-exp-2" },
  ]);
  assert.equal(result.canPrepareLocations, true);

  const readOnly = await inspect(hostWith(attached, ["orchestration:read"]), projection, true, AbortSignal.timeout(1000));
  assert.equal(readOnly.canPrepareLocations, false);
});

test("preferredPrepareSource matches by repository canonicalKey when common dir identity differs", () => {
  const active = [
    {
      attachment: { role: "reference" },
      location: { id: "loc-ref", gitDirectory: "/clone/.git", gitCommonDirectoryIdentity: "clone-a" },
      repository: { canonicalKey: "github.com/Nostreka/App" },
    },
  ];
  const expired = {
    location: { id: "loc-exp", gitCommonDirectoryIdentity: "clone-b" },
    repository: { canonicalKey: "github.com/nostreka/app" },
  };
  assert.equal(preferredPrepareSource(expired, active), "loc-ref");
});
