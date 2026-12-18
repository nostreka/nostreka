// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createWatches } from "../tet/watches.mjs";

const spaceId = "workshop";
const request = {
  spaceId, feedId: "engine", confirmed: true, agreement: "Bring me back when the engine ships.",
  ref: { source: "seszat", environmentId: "work", threadId: "plan", messageId: "decision" },
};
const destination = { source: "seszat", environmentId: "home", threadId: "tet" };
const release = { id: "42", version: "v2", url: "https://example.org/notes/v2" };
const feedUrl = () => "https://example.org/releases";

// A feed match and opening Spaces used to consume delivery even if the contact never acknowledged it.
test("the first release survives quiet hours, lost acknowledgement and two restarts", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = Date.parse("2026-07-01T22:00:00Z");
  let feed = [], contacts = 0, scheduled = false;
  const attempts = [], messages = new Map();
  const hooks = {
    feedUrl, now: () => now, allowed: () => true, readFeed: () => feed,
    ensureDestination: s => { assert.equal(s, spaceId); contacts++; return destination; },
    schedule: () => { scheduled = true; }, unschedule: () => { scheduled = false; },
    async deliver(item, current) {
      if (!await current()) return false;
      attempts.push(item);
      messages.set(item.event.eventId, item.event.text);
      if (attempts.length === 1) throw new Error("Lost acknowledgement");
      return true;
    },
  };
  let watches = createWatches(db, { ...hooks, quietHours: { start: "21:00", end: "07:00", timeZone: "UTC" } });
  const [watch, same] = await Promise.all([watches.create(request), watches.create(request)]);
  assert.equal(watch.id, same.id);
  assert.match(watch.timing, /21:00.*07:00.*UTC/);
  assert.equal(contacts, 1);
  assert.ok(scheduled);
  watches = createWatches(db, hooks);
  await watches.restore();
  feed = [{ ...release, prerelease: true }];
  assert.equal((await watches.check(watch.id)).result, "unchanged");
  const published = { ...release, url: "https://github.com/example/engine/releases/tag/v2" };
  feed = [published, published];
  assert.equal((await watches.check(watch.id)).result, "quiet");
  assert.equal(attempts.length, 0);
  const saved = JSON.parse(db.prepare("SELECT delivery FROM tet_watches").get().delivery);
  assert.deepEqual(saved.destination, destination);
  now += 10 * 3_600_000;
  feed = [];
  assert.equal((await watches.check(watch.id)).result, "unknown");
  assert.deepEqual(attempts[0].event, saved.event);
  const panel = await watches.panel(spaceId);
  assert.equal(panel.watches[0].status, "active");
  assert.ok(panel.watches[0].risk);
  assert.deepEqual(panel.notifications, []);
  assert.equal(await watches.readNotification(watch.id, spaceId), false);
  assert.ok(scheduled);
  watches = createWatches(db, hooks);
  await watches.restore();
  await watches.restore();
  await watches.check(watch.id);
  assert.equal(contacts, 1);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.deepEqual(attempts[0].destination, destination);
  assert.equal(messages.size, 1);
  assert.equal(attempts[0].event.text, "example/engine [v2](<https://github.com/example/engine/releases/tag/v2>) · [Original message](<t3-thread://v2/work/plan#decision>)");
  assert.equal((await watches.list(spaceId))[0].status, "delivered");
  const [notification] = (await watches.panel(spaceId)).notifications;
  assert.deepEqual(notification.release, published);
  assert.equal(notification.eventId, saved.event.eventId);
  // A project watch must raise the shared Tet badge until its delivered event is acknowledged.
  assert.deepEqual(watches.unreadEvents().map(row => row.eventId), [notification.eventId]);
  assert.equal(await watches.readNotification(watch.id, spaceId), true);
  assert.deepEqual(watches.unreadEvents(), []);
  assert.equal(scheduled, false);
});

// A failed check must preserve the baseline, and a pending send must not outlive access or cancellation.
test("an at-risk watch still requires the source grant and a current agreement at send time", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let feed = [], allowed = true, sent = 0, now = 0;
  const binding = Promise.withResolvers(), proceed = Promise.withResolvers();
  const hooks = {
    feedUrl, now: () => now, allowed: () => allowed, readFeed: () => feed,
    schedule() {}, unschedule() {},
    async deliver(item, current) {
      binding.resolve();
      await proceed.promise;
      if (!await current()) return false;
      sent++;
      return true;
    },
  };
  await assert.rejects(createWatches(db, { ...hooks, ensureDestination: () => null }).create(request), { status: 503 });
  const noWake = createWatches(db, { ...hooks, ensureDestination: () => destination, schedule: () => false });
  await assert.rejects(noWake.create(request), { status: 503 });
  assert.deepEqual(await noWake.list(spaceId), []);
  const watches = createWatches(db, { ...hooks, ensureDestination: () => destination });
  const watch = await watches.create(request);
  now = 60_000;
  feed = [release, null];
  assert.equal((await watches.check(watch.id)).result, "unknown");
  const [risk] = await watches.list(spaceId);
  assert.ok(risk.risk);
  assert.equal(risk.lastCheckedAt, watch.lastCheckedAt);
  feed = [release];
  const checking = watches.check(watch.id);
  await binding.promise;
  allowed = false;
  proceed.resolve();
  await checking;
  assert.deepEqual(await watches.panel(spaceId), { watches: [], notifications: [] });
  await watches.restore();
  allowed = true;
  await watches.cancel(watch.id, spaceId);
  await watches.restore();
  await watches.check(watch.id);
  assert.equal((await watches.list(spaceId))[0].status, "cancelled");
  assert.equal(sent, 0);
});
