// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { createUpdateMonitor } from "../build/seszat/tet/updates.mjs";

const minute = 60_000;
const hour = 60 * minute;

function harness(t, start, names = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = Date.parse(start);
  const posted = [];
  const home = { ready: true };
  const work = { hostName: id => names[id] ?? id };
  const open = () => createUpdateMonitor(db, {
    home,
    work,
    now: () => now,
    async deliver(eventId, text) { posted.push({ eventId, text }); },
  });
  return {
    posted,
    open,
    advance: ms => { now += ms; },
  };
}

// Polling and home restarts must post at most one event per build and state, naming known hosts and falling back to device IDs.
test("update monitor posts once per build and state across polls and restarts", async t => {
  const devA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const devB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const h = harness(t, "2026-12-20T09:00:00Z", { [devA]: "Hephaistos" });
  let monitor = h.open();
  t.after(() => monitor.close());

  // Holder presence comes from updates.holder.online even when the home has no route to the holder.
  const onlineStatus = {
    routes: [],
    updates: {
      busy: true, failedBuilds: [], failures: [],
      holder: { id: devA, build: 437, online: true }, builds: { [devA]: 436 },
    },
  };
  await monitor.observe(onlineStatus);
  h.advance(20 * minute);
  await monitor.observe(onlineStatus);
  assert.equal(h.posted.length, 0);

  // Restart preserves onlineSince so 10 minutes later crosses the 30-minute threshold.
  await monitor.close();
  monitor = h.open();
  h.advance(10 * minute);
  await monitor.observe(onlineStatus);
  await monitor.observe(onlineStatus);
  assert.equal(h.posted.length, 1);
  assert.equal(h.posted[0].eventId, `update/437/stalled/${devA}`);
  assert.match(h.posted[0].text, /Hephaistos/);
  assert.match(h.posted[0].text, /437/);

  // Build fails and releases the slot; failure attribution uses Connect's reporter even if a different holder was seen earlier.
  const failedStatus = {
    routes: [],
    updates: {
      busy: false, failedBuilds: [437], failures: [{ build: 437, device: devB }],
      holder: null, builds: { [devA]: 436, [devB]: 436 },
    },
  };
  await monitor.observe(failedStatus);
  await monitor.close();
  monitor = h.open();
  await monitor.observe(failedStatus);
  assert.equal(h.posted.length, 2);
  assert.equal(h.posted[1].eventId, `update/437/failed/${devB}`);
  assert.match(h.posted[1].text, new RegExp(devB));

  // Unknown host falls back to opaque device ID; transcript marks update events as non-Tet system messages.
  const unknownStatus = {
    routes: [],
    updates: {
      busy: true, failedBuilds: [437], failures: [{ build: 437, device: devB }],
      holder: { id: devB, build: 438, online: true }, builds: { [devB]: 436 },
    },
  };
  await monitor.observe(unknownStatus);
  h.advance(30 * minute);
  await monitor.observe(unknownStatus);
  assert.equal(h.posted.length, 3);
  assert.equal(h.posted[2].eventId, `update/438/stalled/${devB}`);
  assert.match(h.posted[2].text, new RegExp(devB));

  const projection = {
    thread: { id: "tet", modelSelection: {} },
    runs: [],
    runtimeRequests: [],
    turnItems: [],
    visibleTurnItems: [],
    messages: [{
      id: "m1", threadId: "tet", role: "system", createdBy: "system", creationSource: "sdk",
      applicationEvent: { agentId: "tet", eventId: h.posted[0].eventId },
      createdAt: "2026-12-20T09:30:00Z", text: h.posted[0].text,
    }],
  };
  const [card] = transcript(projection, "home").messages;
  assert.equal(card.role, "system");
  assert.equal(card.author, "Update");
  assert.deepEqual(card.update, { build: 437, state: "stalled", deviceId: devA });
});

// A sleeping laptop offline under 24 hours must not post an event; crossing 24 hours posts once.
test("an asleep holder under 24 hours posts nothing and posts once at 24 hours", async t => {
  const laptop = "ccccccccccccccccccccccccccccccccccccccccccc";
  const h = harness(t, "2026-12-20T09:00:00Z", { [laptop]: "Hlidskjalf" });
  let monitor = h.open();
  t.after(() => monitor.close());

  const asleep = {
    routes: [{ id: "r3", host: laptop, mode: "control", pending: false }],
    updates: {
      busy: true, failedBuilds: [], failures: [],
      holder: { id: laptop, build: 440, online: false }, builds: { [laptop]: 439 },
    },
  };
  await monitor.observe(asleep);
  h.advance(12 * hour);
  await monitor.observe(asleep);
  await monitor.close();
  monitor = h.open();
  h.advance(11 * hour + 59 * minute);
  await monitor.observe(asleep);
  assert.equal(h.posted.length, 0);

  h.advance(minute);
  await monitor.observe(asleep);
  await monitor.observe(asleep);
  assert.equal(h.posted.length, 1);
  assert.equal(h.posted[0].eventId, `update/440/offline/${laptop}`);
  assert.match(h.posted[0].text, /Hlidskjalf/);
  assert.match(h.posted[0].text, /440/);
  assert.match(h.posted[0].text, /24 hours/);
});
