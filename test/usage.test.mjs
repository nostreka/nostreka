// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { readLimits } from "../build/seszat/client/usage.mjs";
import { collectLimits, usageRange, usageTotals } from "../client/view/usage-data.js";

// Only owners can see subscriptions, which must merge across hosts without reviving stale windows or burying an exhausted one.
test("conversation limits merge logins and hub readings across hosts without management", async () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  const checkedAt = new Date(now).toISOString();
  const usageLimits = { checkedAt, windows: [{ label: "Week", usedPercent: 9 }], credentialFingerprint: "private" };
  const provider = { driver: "codex", enabled: true, installed: true, instanceId: "codex", usageLimits,
    auth: { email: "ALEx@example.org" } };
  const hub = { id: "hub", label: "Team", accounts: [{ driver: "codex", id: "alex", email: "alex@example.org",
    workspaceId: "work", usageLimits: { checkedAt, windows: [{ label: "Week", usedPercent: 81 }] } }] };
  const pools = [{ published: true, poolId: "A", known: true, windows: [
    { windowId: "session", state: "known", remainingPercent: 72 },
    { windowId: "week", stale: true, state: "known", remainingPercent: 2 },
    { windowId: "model", state: "unknown", remainingPercent: 20 },
  ] }, { published: true, poolId: "B", known: false, windows: [
    { windowId: "session", state: "exhausted", exhausted: true, remainingPercent: null },
  ] }];
  const hosts = await Promise.all(["Studio", "Laptop", "Atlas"].map(async (name, index) => {
    let subscriptions = 0;
    const host = { name, environmentId: name, ready: true, controller: new AbortController(),
      environmentOwnerSubject: "owner", person: { subject: "guest", expiresAt: new Date(Date.now() + 60_000).toISOString() },
      config: { environment: { capabilities: { threadModelRouting: true } }, providers: index ? [] : [provider] },
      client: {
        async rpc(method) {
          assert.equal(method, "server.getModelRoutingState");
          return { poolBudgetFresh: true, pools };
        },
        async *subscribe(method, options) {
          subscriptions++;
          assert.equal(method, "subscribeServerConfig");
          assert.equal(options.usageLimitSources, true);
          yield { type: "usageLimitSourcesUpdated", payload: { sources: index ? [hub] : [] } };
        },
      } };
    const connections = new Map([[name, host]]);
    const [guest] = await readLimits(connections);
    assert.equal(subscriptions, 0);
    host.person = { ...host.person, subject: "owner" };
    const [owner] = await readLimits(connections);
    assert.deepEqual(guest, { name, environmentId: name, pools: owner.pools, update: false });
    return owner;
  }));
  assert.ok(!JSON.stringify(hosts).includes("private"));
  const result = collectLimits(hosts, now);
  assert.deepEqual(result.pools.map(p => p.windows.map(w => w.remaining)), [[0], [72, null, null]]);
  assert.equal(result.accounts.length, 1);
  assert.deepEqual(result.accounts[0].hosts, ["Studio", "Laptop", "Atlas"]);
  assert.equal(result.accounts[0].windows[0].remaining, 19);
  assert.equal(collectLimits(hosts, now + 3600000).accounts[0].windows[0].remaining, null);
  hosts[0].accounts[0].checkedAt = new Date(now + 3600000).toISOString();
  assert.equal(collectLimits(hosts, now + 3600000).accounts[0].windows[0].remaining, 91);
  hosts[2].accounts[0].workspace = "personal";
  assert.equal(collectLimits(hosts, now).accounts.length, 3);
});

// Combined history must count shared transcripts and reasoning exactly once, including across a daylight-saving boundary.
test("usage preserves empty periods and totals per model for all four ranges", () => {
  for (const days of [1, 7, 30, 90]) {
    const range = usageRange(days, new Date("2026-10-25T14:00:00Z"));
    const summary = { sources: [{ status: "ok", fingerprint: { provider: "codex", physicalSourceId: "disk" } }],
      buckets: [{ model: "example", provider: "codex", day: range.sinceDay, hourStart: range.sinceTime,
        totals: { uncachedInputTokens: 10, cachedInputTokens: 15, cacheCreationTokens: 2, outputTokens: 11, reasoningTokens: 8 },
        costUsd: 1.5, unpricedRecords: 0 }] };
    const { periods, sum, models } = usageTotals([summary, summary], range);
    assert.equal(periods.length, days === 1 ? 24 : days);
    assert.equal(sum.tokens, 38);
    assert.equal(models.get("example").cost, 1.5);
    assert.equal(periods[0].models.get("example").tokens, 38);
  }
});
