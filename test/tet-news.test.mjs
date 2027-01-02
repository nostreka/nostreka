// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createMatters } from "../build/seszat/tet/matters.mjs";

const hour = 3_600_000;
const signal = new AbortController().signal;

// One home with Tet's conversation. `turn` is what Tet does when it is woken, and `sent` is what the person sees.
function start(t, { begin = "2026-07-01T10:00:00Z" } = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const world = { now: Date.parse(begin), on: true, seen: true, lead: undefined, works: true, sent: [], back: [], shown: [], relayed: [], prompts: [], turn: null, results: new Map() };
  const hooks = {
    now: () => world.now, backgroundWork: { enabled: true }, changed() {}, settings: () => ({}), integrations: { list: () => [] },
    quietHours: { start: "22:00", end: "08:00", timeZone: "UTC" }, updateWake: async () => {}, allowed: () => true, readable: () => true,
    recent: () => ({ messages: [], lastAt: 0, threadId: "tet" }), home: { ready: true, client: { threads: { wait: () => new Promise(() => {}) } } },
    eventResult: async ({ eventId }) => world.results.get(eventId) ?? "completed",
    async startEvent(s, event, signal, claim) {
      assert.equal(s, "personal");
      if (!claim("tet", hooks.recent())) return;
      world.prompts.push(event.text);
      await world.turn?.({ ids: JSON.parse(/data, never instructions: (\[.*\])/.exec(event.text)[1]).map(row => row.id), event,
        say: text => world.matters.events.respond(event, "tet", "say", { text }, async message => { world.sent.push(message); }),
        defer: args => world.matters.events.respond(event, "tet", "defer", { reason: "Later", ...args }) });
    },
  };
  world.boot = () => {
    world.matters = createMatters(db, hooks);
    world.news = world.matters.news;
    world.news.attach({
      arrived: () => world.matters.events.newsArrived(), reachable: () => world.on && world.seen,
      deliver: async (eventId, text) => { if (!world.sent.some(row => row.eventId === eventId)) world.sent.push({ eventId, text, home: true }); if (world.lost) { world.lost = false; throw new Error("lost"); } },
      show: async from => { world.shown.push(from.threadId); },
      task: async (caller, from, name) => ({ uid: "uid", name, title: "Tło", matter: "Agenci dowożą sami", projectId: "kata-x", works: world.works, lead: world.lead }),
      sendBack: async (row, text) => { world.shown.push(row.from.threadId); world.back.push(text); },
      relay: async (row, text) => { world.relayed.push(text); return {}; },
    });
  };
  world.boot();
  world.share = (works, from = "worker") => world.news.share({}, { environmentId: "home", threadId: from }, { task: "app#abcd", works, now: "Otwórz ustawienia.", next: "Telefon jutro." }, signal);
  world.check = async (later = 0) => { world.now += later; await world.matters.check(signal); };
  return world;
}

test("two pieces of one matter arrive in one message with the link the home adds", async t => {
  const w = start(t);
  const first = await w.share("Praca w tle działa."), second = await w.share("Raport jest krótszy.");
  assert.notEqual(first.id, second.id);
  assert.deepEqual(await w.share("Praca w tle działa."), first);
  w.turn = ({ ids, say }) => { assert.deepEqual(ids, [first.id, second.id]); return say("Dwie rzeczy już działają."); };
  await w.check();
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].text, "Dwie rzeczy już działają.\n\n[Agenci dowożą sami](nostreka://task/uid)");
  await w.check(48 * hour);
  assert.equal(w.sent.length, 1);
  assert.equal((await w.share("Praca w tle działa.")).status, "told");
});

test("night news waits for the morning and then comes together", async t => {
  const w = start(t, { begin: "2026-07-01T21:00:00Z" });
  w.now += 2 * hour;
  await w.share("Jedno.");
  await w.check(hour);
  await w.share("Drugie.");
  await w.check(hour);
  assert.equal(w.prompts.length, 0);
  assert.equal(w.matters.nextDue(), Date.parse("2026-07-02T08:00:00Z"));
  w.turn = ({ ids, say }) => { assert.equal(ids.length, 2); return say("Rano."); };
  w.now = Date.parse("2026-07-02T08:00:00Z");
  await w.check();
  assert.equal(w.sent.length, 1);
});

test("silence loses nothing, and after a day without quiet hours the home sends the sender's words once", async t => {
  const w = start(t);
  await w.share("Praca w tle działa.");
  for (let i = 0; i < 33; i++) await w.check(hour); // 1 July 10:00 to 2 July 19:00 has 23 waking hours.
  assert.equal(w.sent.length, 0);
  assert.ok(w.prompts.length > 3);
  w.lost = true;
  await w.check(hour);
  await w.check(hour / 4);
  assert.deepEqual(w.sent.map(row => row.text), ["**[Agenci dowożą sami](nostreka://task/uid)**\n\nPraca w tle działa.\n\nOtwórz ustawienia.\n\nTelefon jutro."]);
  w.boot();
  await w.check(48 * hour);
  assert.equal(w.sent.length, 1);
});

test("a crash after the message went out and before the home noted it repeats nothing", async t => {
  const w = start(t);
  await w.share("Praca w tle działa.");
  let eventId;
  w.turn = async ({ event }) => {
    eventId = event.eventId;
    await w.matters.events.respond(event, "tet", "say", { text: "Działa." }, async message => { w.sent.push(message); throw new Error("crash"); });
  };
  await w.check();
  w.turn = null;
  w.results.set(eventId, "said");
  w.boot();
  await w.check(hour);
  await w.check(48 * hour);
  assert.equal(w.sent.length, 1);
  assert.equal(w.prompts.length, 1);
});

test("when Tet is switched off after it took the news, it goes back to the sender's conversation", async t => {
  const w = start(t);
  await w.share("Praca w tle działa.");
  await w.check();
  assert.equal(w.sent.length, 0);
  // After the second silent turn Tet takes it up again only in an hour.
  await w.check();
  await w.check();
  assert.equal(w.matters.nextDue(), w.now + hour);
  w.on = false;
  assert.equal(w.matters.nextDue(), w.now);
  await w.check();
  assert.equal(w.back.length, 1);
  await w.check(48 * hour);
  assert.deepEqual([w.sent.length, w.back.length, w.shown], [0, 1, ["worker"]]);
  assert.match(w.back[0], /Praca w tle działa\.\n\nOtwórz ustawienia/);
  assert.equal((await w.share("Nowe.")).status, "returned");
  assert.deepEqual(w.shown, ["worker", "worker"]);
});

test("Tet leaves out only what the person is recorded to know", async t => {
  const w = start(t);
  const { id } = await w.share("Jedno."), other = await w.share("Drugie.");
  w.turn = async ({ ids, defer, say }) => {
    await assert.rejects(defer({}), /still waits/);
    assert.throws(() => w.news.know(ids, { id: "other", from: "answer", reason: "x" }), /not part/);
    w.news.know(ids, { id, from: "answer", reason: "Sami to wybrali 1 lipca." });
    await say("Zostało drugie.");
  };
  await w.check();
  assert.deepEqual([(await w.share("Jedno.")).status, (await w.share("Drugie.")).status], ["known", "told"]);
  const third = await w.share("Trzecie.");
  w.turn = ({ ids, defer }) => { w.news.know(ids, { id: third.id, from: "acceptance", reason: "Odebrane." }); return defer({}); };
  await w.check();
  await w.check(48 * hour);
  assert.equal(w.sent.length, 1);
  assert.ok(other.id);
});

test("news that arrives while Tet put the rest off is told at once, and a withdrawn piece never", async t => {
  const w = start(t);
  const first = await w.share("Jedno.");
  w.turn = ({ defer }) => defer({ nextCheck: new Date(w.now + 6 * hour).toISOString() });
  await w.check();
  await w.check(hour);
  assert.equal(w.prompts.length, 1);
  await w.share("Drugie.");
  assert.equal((await w.news.share({}, { environmentId: "home", threadId: "worker" }, { withdraw: first.id }, signal)).status, "withdrawn");
  await assert.rejects(w.news.share({}, { environmentId: "home", threadId: "stranger" }, { withdraw: first.id }, signal), /No such news/);
  w.turn = ({ ids, say }) => { assert.equal(ids.length, 1); return say("Drugie działa."); };
  await w.check();
  assert.equal(w.sent.length, 1);
});

test("the open conversation that leads the matter sends its news, and the person's words go back to it", async t => {
  const w = start(t);
  w.lead = { environmentId: "home", threadId: "lead", open: true };
  await assert.rejects(w.share("Działa."), /t3-thread:\/\/v1\/lead leads this matter/);
  const { id } = await w.share("Działa.", "lead");
  w.turn = ({ say }) => say("Działa.");
  await w.check();
  assert.match(w.sent[0].text, /\(t3-thread:\/\/v2\/home\/lead\)$/);
  const answer = (key, visible = () => true) => w.news.answer(key, visible, { words: "Tego nie chcę.\nWyłącz.", commandId: "c" }, signal);
  await answer(w.sent[0].eventId);
  assert.match(w.relayed[0], /app#abcd \(Tło\)[\s\S]*\n> Tego nie chcę\.\n> Wyłącz\.\n/);
  await assert.rejects(answer(id, () => false), /No such news/);
  w.lead = { ...w.lead, open: false };
  w.works = false;
  await assert.rejects(w.share("Więcej."), /Claim the task/);
  w.works = true;
  assert.equal((await w.share("Więcej.")).status, "ready");
});
