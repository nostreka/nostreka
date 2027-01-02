// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parseChangelogEntries } from "../.github/scripts/changelog-feed.mjs";
import { packagedChanges } from "../seszat/changes.mjs";
import { createDailyReport } from "../tet/daily-report.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";
import { parseCall } from "../build/seszat/tet/tools.mjs";

const hour = 3_600_000, signal = new AbortController().signal;
const change = (day, title, more = {}) => ({ id: `${day}/${title}`, day, title, text: title + ".", in: ["home"], needs: [], ...more });

// One home whose package gets newer. `turn` is what Tet does when it is woken, and `sent` is what the person sees.
function start(t, entries = []) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const w = { now: Date.parse("2026-07-01T10:00:00Z"), entries, on: new Set(), sent: [], prompts: [], turn: null, results: new Map(), background: true };
  const quietHours = { start: "22:00", end: "08:00", timeZone: "UTC" };
  w.quietHours = quietHours;
  w.boot = (more = []) => {
    w.entries = [...more, ...w.entries];
    w.matters = createMatters(db, {
      now: () => w.now, backgroundWork: { enabled: true }, changed() {}, settings: () => ({}), integrations: { list: () => [] }, featureChanges: w.entries,
      quietHours, updateWake: async () => {}, allowed: () => true, readable: () => true,
      recent: () => ({ messages: [], lastAt: 0, threadId: "tet" }), home: { ready: true, client: { threads: { wait: () => new Promise(() => {}) } } },
      eventResult: async ({ eventId }) => w.results.get(eventId) ?? "completed",
      async startEvent(s, event, signal, claim) {
        if (w.startError) throw w.startError;
        if (!claim("tet", { messages: [], lastAt: 0, threadId: "tet" })) return;
        w.prompts.push(event.text);
        const offered = JSON.parse(db.prepare("SELECT data FROM tet_events WHERE eventId=?").get(event.eventId).data).features;
        await w.turn?.({ offered, event,
          say: (text, featureNews) => w.matters.events.respond(event, "tet", "say", { text, featureNews }, async message => { w.sent.push(message); if (w.crash) throw new Error("crash"); }),
          defer: args => w.matters.events.respond(event, "tet", "defer", { reason: "Nothing fits", ...args }) });
      },
    });
    w.matters.news.attach({ arrived: () => w.matters.events.newsArrived(), reachable: () => true, deliver: async () => {}, show: async () => {},
      task: async (caller, from, name) => ({ uid: "uid", name, title: "Tło", matter: "Sprawa", projectId: "kata-x", works: true }) });
    w.matters.features.attach({ has: need => w.on.has(need), reachable: () => w.background });
  };
  w.report = text => {
    const report = createDailyReport(db, { now: () => w.now, quietHours, enabled: () => true, news: w.matters.news, features: w.matters.features,
      spaces: () => [{ id: "personal", name: "Personal", seesOthers: true }], care: () => ({ mode: "care" }),
      settings: () => ({ items: { report: "daily" }, spaces: {}, levels: {} }),
      reports: async () => ({ reports: text ? [{ id: "1", space: "Personal", symptom: text, link: "nostreka://task/1" }] : [] }),
      write: async () => ({ output: { items: [{ record: 1, could: "Change", text }] } }),
      deliver: async (eventId, text) => w.sent.push({ eventId, text }) });
    w.matters.events.attachReport(report);
    return report;
  };
  w.at = async time => { w.now = Date.parse(time); await w.matters.check(signal); };
  w.boot();
  return w;
}

test("the first start tells no history, and a new change comes once in the morning, also after a restart", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.turn = ({ say, offered }) => say("Nowe.", offered);
  await w.at("2026-07-02T08:00:00Z");
  assert.equal(w.prompts.length, 0);
  w.boot([change("2026-07-01", "New")]);
  await w.at("2026-07-02T14:00:00Z");
  assert.equal(w.prompts.length, 0, "an update in the afternoon waits");
  assert.equal(w.matters.nextDue(), Date.parse("2026-07-03T08:00:00Z"));
  await w.at("2026-07-03T08:00:00Z");
  assert.deepEqual(w.sent.map(row => row.text), ["Nowe."]);
  w.boot();
  await w.at("2026-07-03T12:00:00Z");
  await w.at("2026-07-04T08:00:00Z");
  assert.equal(w.prompts.length, 1);
  assert.deepEqual(w.matters.features.list(14).changes.map(row => [row.title, !!row.told]), [["New", true], ["Old", false]]);
});

test("a part that is off becomes news when it is switched on, however late", async t => {
  const w = start(t, [change("2026-06-30", "Projects", { needs: ["projects"] }), change("2026-06-30", "Old")]);
  w.turn = ({ say, offered }) => say("Projekty.", offered);
  await w.at("2026-07-02T08:00:00Z");
  assert.equal(w.prompts.length, 0);
  assert.deepEqual(w.matters.features.list(14).changes[0].switchedOffHere, ["projects"]);
  w.on.add("projects");
  w.boot();
  await w.at("2026-09-20T08:00:00Z");
  assert.match(w.prompts[0], /"title":"Projects"/);
  assert.doesNotMatch(w.prompts[0], /"title":"Old"/);
});

test("a change in an app waits until an app the person uses has it", async t => {
  const w = start(t);
  w.boot();
  w.matters.features.attach({ has: () => false, reachable: () => true });
  w.entries = [change("2026-06-01", "Old")];
  w.boot([change("2026-07-02", "Phone", { in: ["phone"] }), change("2026-07-02", "Both", { in: ["desktop", "web"] })]);
  // The first package with a list passes over what is there, so the changes come with the next one.
  w.boot([change("2026-07-03", "Phone 2", { in: ["phone"] }), change("2026-07-03", "Both 2", { in: ["desktop", "web"] })]);
  w.turn = ({ say, offered }) => say("Nowe.", offered);
  w.now = Date.parse("2026-07-04T07:00:00Z");
  w.matters.features.seen({ app: "desktop", through: "2026-07-02" });
  w.matters.features.seen({ app: "fridge", through: "2026-07-09" });
  await w.at("2026-07-04T08:00:00Z");
  assert.equal(w.prompts.length, 0);
  w.matters.features.seen({ app: "desktop", through: "2026-07-03" });
  await w.at("2026-07-05T08:00:00Z");
  assert.match(w.prompts[0], /"title":"Both 2".*"worksIn":\["desktop"\]/);
  assert.doesNotMatch(w.prompts[0], /Phone/);
});

test("when nothing fits the person hears nothing and the list does not come back", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([change("2026-07-01", "New")]);
  w.turn = ({ defer }) => defer({});
  await w.at("2026-07-02T08:00:00Z");
  await w.at("2026-07-02T09:00:00Z");
  await w.at("2026-07-03T08:00:00Z");
  assert.deepEqual([w.prompts.length, w.sent.length], [1, 0]);
});

test("silence gets one more try and then the next morning", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([change("2026-07-01", "New")]);
  for (const minute of ["00", "01", "02", "30"]) await w.at(`2026-07-02T08:${minute}:00Z`);
  await w.at("2026-07-02T15:00:00Z");
  assert.equal(w.prompts.length, 2);
  await w.at("2026-07-03T08:00:00Z");
  assert.equal(w.prompts.length, 3);
});

test("report, news about own work and new features share one message, and the report goes alone when nothing fits", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([change("2026-07-01", "New")]);
  let report = w.report("Kopia nie działa.");
  await w.matters.news.share({}, { environmentId: "home", threadId: "worker" }, { task: "app#abcd", works: "Działa tło.", next: "Nic." }, signal);
  w.turn = async ({ say, offered }) => {
    await assert.rejects(say("Dwie rzeczy."), /featureNews/);
    await assert.rejects(say("Dwie rzeczy.", ["other"]), /only ids/);
    return say("Dwie rzeczy.", offered);
  };
  await w.at("2026-07-02T08:00:00Z");
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /Kopia nie działa.*Dwie rzeczy\..*\[Sprawa\]/s);
  w.boot([change("2026-07-02", "Newer")]);
  report = w.report("Druga rzecz.");
  w.turn = ({ defer }) => defer({});
  await w.at("2026-07-03T08:00:00Z");
  w.now += 5 * 60_000;
  await report.check();
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1].text, /Druga rzecz/);
});

test("the whole list reaches Tet, and only what it got is settled", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  const many = Array.from({ length: 110 }, (_, i) => change("2026-07-01", "Entry " + i));
  w.boot(many);
  w.turn = ({ say }) => say("Nowe.", ["2026-07-01/Entry 109"]);
  await w.at("2026-07-02T08:00:00Z");
  assert.match(w.prompts[0], /"title":"Entry 109"/);
  const first = w.matters.features.list(14), second = w.matters.features.list(14, first.nextOffset);
  assert.equal(first.changes.length + second.changes.length, 111);
  assert.ok(second.changes.find(row => row.title === "Entry 109").told);
  // More than one turn takes: the rest comes the next morning.
  w.boot(Array.from({ length: 30 }, (_, i) => change("2026-07-02", "Long " + i, { text: "x".repeat(4000) })));
  w.turn = ({ say, offered }) => say("Nowe.", offered.slice(0, 1));
  await w.at("2026-07-03T08:00:00Z");
  assert.ok(w.prompts[1].length < 100_000);
  assert.doesNotMatch(w.prompts[1], /"title":"Long 29"/);
  await w.at("2026-07-03T09:00:00Z");
  assert.equal(w.prompts.length, 2);
  await w.at("2026-07-04T08:00:00Z");
  assert.match(w.prompts[2], /"title":"Long 29"/);
  assert.doesNotMatch(w.prompts[2], /"title":"Long 0"/);
});

test("a home that was off in the morning waits for the next one, and a late end of quiet hours still counts", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.turn = ({ say, offered }) => say("Nowe.", offered);
  w.boot([change("2026-07-01", "New")]);
  await w.at("2026-07-02T17:00:00Z");
  assert.equal(w.prompts.length, 0);
  assert.equal(w.matters.nextDue(), Date.parse("2026-07-03T08:00:00Z"));
  w.quietHours.end = "12:30";
  await w.at("2026-07-03T12:00:00Z");
  assert.equal(w.prompts.length, 0);
  assert.equal(w.matters.nextDue(), Date.parse("2026-07-03T12:30:00Z"));
  await w.at("2026-07-03T12:30:00Z");
  assert.equal(w.sent.length, 1);
});

test("a crash after the message went out tells nothing twice", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([change("2026-07-01", "New")]);
  w.crash = true;
  w.turn = ({ say, offered, event }) => { w.results.set(event.eventId, "said"); return say("Nowe.", offered); };
  await w.at("2026-07-02T08:00:00Z");
  w.boot();
  await w.at("2026-07-02T09:00:00Z");
  await w.at("2026-07-03T08:00:00Z");
  assert.deepEqual([w.sent.length, w.prompts.length], [1, 1]);
  assert.ok(w.matters.features.list(14).changes[0].told);
});

test("switched off it stays silent but still answers, and back on it does not catch up", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.turn = ({ say, offered }) => say("Nowe.", offered);
  w.matters.features.switch(false);
  w.boot([change("2026-07-01", "Missed")]);
  await w.at("2026-07-02T08:00:00Z");
  assert.equal(w.matters.nextDue(), null);
  assert.equal(w.matters.features.list(14).featureNews, "off");
  assert.equal(w.matters.features.list(14).changes.length, 2);
  w.matters.features.switch(true);
  await w.at("2026-07-03T08:00:00Z");
  assert.equal(w.prompts.length, 0);
  w.boot([change("2026-07-03", "New")]);
  await w.at("2026-07-04T08:00:00Z");
  assert.equal(w.prompts.length, 1);
  assert.doesNotMatch(w.prompts[0], /Missed/);
});

test("the package leaves out other products and waits for the Seszat release with the change", () => {
  const section = (id, body) => `<section class="details day" id="${id}"><h2><a href="#${id}"><time datetime="${id}">Day</time></a></h2><div>${body}</div></section>`;
  const li = (attrs, title, ref) => `<li ${attrs}><strong>${title}.</strong> Text &amp; more. <a href="https://github.com/nostreka/x/pull/1">${ref}</a></li>`;
  const shipped = version => `<p class="shipped">Released <a href="https://github.com/nostreka/seszat/releases/tag/v${version}">Seszat ${version}</a></p>`;
  const html = section("2026-07-02", `<ul>${li('data-in="home"', "Late", "seszat#3")}</ul>${shipped("1.2.10")}`) +
    section("2026-07-01", `<ul>${li('data-in="desktop web" data-needs="projects"', "App", "nostreka#1")}${li('data-in="other"', "Khnum", "khnum#1")}${li('data-in="home"', "Engine", "seszat#2")}</ul>${shipped("1.2.9")}`);
  const days = parseChangelogEntries(html);
  const titles = seszat => packagedChanges(days, { seszat, tasks: "0.1.0" }).entries.map(entry => entry.title);
  assert.deepEqual(titles("1.2.9"), ["App."]);
  assert.deepEqual(titles("1.2.10"), ["App.", "Engine."]);
  assert.deepEqual(packagedChanges(days, { seszat: "1.2.9" }), { through: "2026-07-02",
    entries: [{ day: "2026-07-01", id: "2026-07-01/nostreka#1", title: "App.", text: "Text & more.", in: ["desktop", "web"], needs: ["projects"] }] });
  assert.throws(() => parseChangelogEntries(html.replace('data-in="other"', "")), /data-in/);
  assert.throws(() => parseChangelogEntries(html.replace("projects", "project")), /data-needs/);
  const secHtml = section("2026-07-02", `<ul>${li('data-in="desktop" data-security="important"', "Sec fix", "nostreka#99")}</ul>`);
  assert.equal(parseChangelogEntries(secHtml)[0].entries[0].security, true);
  assert.throws(() => parseChangelogEntries(secHtml.replace("important", "high")), /data-security/);
});

test("a desktop feature waiting in a downloaded update comes with a restart request and tabs info, and counts as reminded", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([change("2026-07-02", "Projects UI", { in: ["desktop"] })]);
  w.now = Date.parse("2026-07-02T07:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "mac-1", name: "MacBook",
    version: "0.1a50", buildId: "20260701120000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260702060000", through: "2026-07-02" },
  });
  w.turn = ({ say, offered }) => say("Nowe projekty — uruchom ponownie Nostrekę, karty zostaną.", offered);
  await w.at("2026-07-02T08:00:00Z");
  assert.equal(w.prompts.length, 1);
  assert.match(w.prompts[0], /"needsRestart":\[.*"name":"MacBook".*"keepsTabs":true/);
  assert.match(w.prompts[0], /open tabs/);
  // Already reminded via feature news, so waiting 4 more days sends no second bare reminder.
  await w.at("2026-07-06T08:00:00Z");
  assert.equal(w.prompts.length, 1);
});

test("a waiting update without news reminds once after 3 days, newer versions do not reset or repeat, and restart clears it", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.turn = ({ say }) => say("Uruchom ponownie Nostrekę.");
  w.now = Date.parse("2026-07-01T10:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "pc-1", name: "Draugr",
    version: "0.1a50", buildId: "20260701090000", keepsTabs: false,
    pending: { version: "0.1a51", buildId: "20260701100000" },
  });
  // Too early on days 1 and 2.
  await w.at("2026-07-02T08:00:00Z");
  await w.at("2026-07-03T08:00:00Z");
  assert.equal(w.prompts.length, 0);
  // A newer pending version on day 3 keeps the original pendingSince (2026-07-01T10:00Z).
  w.now = Date.parse("2026-07-03T12:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "pc-1", name: "Draugr",
    version: "0.1a50", buildId: "20260701090000", keepsTabs: false,
    pending: { version: "0.1a52", buildId: "20260703110000" },
  });
  // Day 4 morning (>= 3 days since 2026-07-01T10:00Z): reminds once.
  await w.at("2026-07-05T08:00:00Z");
  assert.equal(w.prompts.length, 1);
  assert.match(w.prompts[0], /"keepsTabs":false/);
  assert.equal(w.sent.length, 1);
  // Another newer version during the same waiting spell does NOT trigger a second reminder.
  w.now = Date.parse("2026-07-06T07:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "pc-1", name: "Draugr",
    version: "0.1a50", buildId: "20260701090000", keepsTabs: false,
    pending: { version: "0.1a53", buildId: "20260706060000" },
  });
  await w.at("2026-07-10T08:00:00Z");
  assert.equal(w.prompts.length, 1);
  // After restart (pending: null), status shows no pending update.
  w.now = Date.parse("2026-07-10T09:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-06", computer: "pc-1", name: "Draugr",
    version: "0.1a53", buildId: "20260706060000", keepsTabs: false,
    pending: null,
  });
  assert.equal(w.matters.features.desktopStatus().computers[0].pendingUpdate, undefined);
});

test("an important security fix writes immediately outside quiet hours, waits during quiet hours, and vanishes on restart", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([change("2026-07-02", "Critical fix", { in: ["desktop"], security: true })]);
  w.turn = ({ say }) => say("Ważna poprawka bezpieczeństwa — uruchom ponownie Nostrekę.");
  // Arrives during quiet hours (23:00): waits until 08:00.
  w.now = Date.parse("2026-07-02T23:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "mac-1", name: "MacBook",
    version: "0.1a50", buildId: "20260701120000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260702220000", through: "2026-07-02" },
  });
  await w.at("2026-07-02T23:00:00Z");
  assert.equal(w.prompts.length, 0);
  assert.equal(w.matters.nextDue(), Date.parse("2026-07-03T08:00:00Z"));
  // User restarts before quiet hours end -> unsent reminder disappears.
  w.now = Date.parse("2026-07-03T07:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-02", computer: "mac-1", name: "MacBook",
    version: "0.1a51", buildId: "20260702220000", keepsTabs: true, pending: null,
  });
  await w.at("2026-07-03T08:00:00Z");
  assert.equal(w.prompts.length, 0);
  // Second computer downloads the security fix in the afternoon (14:30): Tet writes immediately, not waiting for morning.
  w.now = Date.parse("2026-07-03T14:30:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "pc-2", name: "Draugr",
    version: "0.1a50", buildId: "20260701120000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260702220000", through: "2026-07-02" },
  });
  assert.equal(w.matters.nextDue(), Date.parse("2026-07-03T14:30:00Z"));
  await w.at("2026-07-03T14:30:00Z");
  assert.equal(w.prompts.length, 1);
  assert.match(w.prompts[0], /Critical fix/);
  assert.match(w.prompts[0], /"name":"Draugr".*"multipleComputers":true/);
});

test("unused computers do not trigger reminders and turning reminders off works independently of feature news", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.turn = ({ say }) => say("Przypomnienie.");
  w.now = Date.parse("2026-07-01T09:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "old-laptop", name: "Stary",
    version: "0.1a40", buildId: "20260701080000", keepsTabs: true,
    pending: { version: "0.1a41", buildId: "20260701090000" },
  });
  // After 15 days without being seen, the unused computer triggers nothing.
  await w.at("2026-07-16T08:00:00Z");
  assert.equal(w.prompts.length, 0);
  // Active computer with reminders switched off triggers nothing.
  w.matters.features.switchReminders(false);
  w.now = Date.parse("2026-07-16T09:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "active-mac", name: "MacBook",
    version: "0.1a50", buildId: "20260701080000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260716080000" },
  });
  await w.at("2026-07-20T08:00:00Z");
  assert.equal(w.prompts.length, 0);
  assert.equal(w.matters.features.desktopStatus().updateReminders, "off");
  // Switching reminders back on resumes them.
  w.matters.features.switchReminders(true);
  await w.at("2026-07-21T08:00:00Z");
  assert.equal(w.prompts.length, 1);
  assert.doesNotMatch(w.prompts[0], /"multipleComputers":true/);
});

test("update_reminders tool parses status as read-only and on/off as state changes", () => {
  assert.equal(parseCall("update_reminders", { action: "status" }).change, false);
  assert.equal(parseCall("update_reminders", { action: "off" }).change, true);
  assert.equal(parseCall("update_reminders", { action: "on" }).change, true);
});

test("an earlier build from the same day or a build without pending.through does not claim newer changes", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([
    change("2026-07-02", "Same-day feature", { in: ["desktop"] }),
    change("2026-07-02", "Same-day security", { in: ["desktop"], security: true }),
  ]);
  w.turn = ({ say, offered }) => say("Wiadomość.", offered);
  // Morning build from 2026-07-02 whose changes.json only reaches 2026-07-01.
  w.now = Date.parse("2026-07-02T07:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "mac-1", name: "MacBook",
    version: "0.1a50", buildId: "20260701120000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260702060000", through: "2026-07-01" },
  });
  await w.at("2026-07-02T08:00:00Z");
  assert.equal(w.prompts.length, 0);
  // Build without pending.through also claims no specific changes or security fixes.
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "mac-1", name: "MacBook",
    version: "0.1a50", buildId: "20260701120000", keepsTabs: true,
    pending: { version: "0.1a52", buildId: "20260702120000" },
  });
  await w.at("2026-07-02T14:00:00Z");
  assert.equal(w.prompts.length, 0);
  // Later build that declares pending.through: 2026-07-02 triggers the urgent security fix immediately.
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "mac-1", name: "MacBook",
    version: "0.1a53", buildId: "20260701120000", keepsTabs: true,
    pending: { version: "0.1a53", buildId: "20260702180000", through: "2026-07-02" },
  });
  await w.at("2026-07-02T18:30:00Z");
  assert.equal(w.prompts.length, 1);
  assert.match(w.prompts[0], /Same-day security/);
});

test("a restart between turn start and say rejects the stale turn and re-queues remaining news", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([
    change("2026-07-02", "Home feature", { in: ["home"] }),
    change("2026-07-02", "Desktop feature", { in: ["desktop"] }),
  ]);
  w.now = Date.parse("2026-07-02T07:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "mac-1", name: "MacBook",
    version: "0.1a50", buildId: "20260701120000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260702060000", through: "2026-07-02" },
  });
  let step = 0;
  w.turn = async ({ say, offered }) => {
    step += 1;
    if (step === 1) {
      // Computer restarts while Tet is composing its reply!
      w.matters.features.seen({
        app: "desktop", through: "2026-07-02", computer: "mac-1", name: "MacBook",
        version: "0.1a51", buildId: "20260702060000", keepsTabs: true, pending: null,
      });
      await assert.rejects(say("Uruchom ponownie MacBooka.", offered), /no longer active/);
      return;
    }
    await say("Nowa funkcja już działa.", offered);
  };
  await w.at("2026-07-02T08:00:00Z");
  assert.equal(w.sent.length, 0);
  // Next check reconciles the rejected turn and immediately delivers fresh news without needsRestart.
  await w.at("2026-07-02T08:01:00Z");
  assert.equal(w.prompts.length, 2);
  assert.doesNotMatch(w.prompts[1], /needsRestart/);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].text, "Nowa funkcja już działa.");
});

test("defer nextCheck and failure backoff are respected for both urgent and waiting restart reminders", async t => {
  // 1) Urgent security reminder: defer nextCheck + failure backoff.
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([change("2026-07-02", "Urgent sec", { in: ["desktop"], security: true })]);
  w.now = Date.parse("2026-07-02T14:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "mac-1", name: "MacBook",
    version: "0.1a50", buildId: "20260701120000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260702120000", through: "2026-07-02" },
  });
  const later = "2026-07-02T16:00:00Z";
  w.turn = ({ defer }) => defer({ nextCheck: later });
  await w.at("2026-07-02T14:00:00Z");
  assert.equal(w.prompts.length, 1);
  assert.equal(w.matters.nextDue(), Date.parse(later));
  await w.at("2026-07-02T15:00:00Z");
  assert.equal(w.prompts.length, 1, "must not re-run before nextCheck");
  // Simulate turn failure at 16:00 -> exponential backoff (60s), no tight loop.
  w.turn = ({ event }) => { w.results.set(event.eventId, "failed"); };
  await w.at("2026-07-02T16:00:00Z");
  assert.equal(w.prompts.length, 2);
  await w.at("2026-07-02T16:00:10Z");
  assert.equal(w.prompts.length, 2, "must respect failure backoff");
  assert.equal(w.matters.nextDue(), Date.parse("2026-07-02T16:01:10Z"));

  // 2) Bare 3-day waiting reminder: defer nextCheck + failure backoff.
  const w2 = start(t, [change("2026-06-30", "Old")]);
  w2.now = Date.parse("2026-07-01T10:00:00Z");
  w2.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "pc-1", name: "Draugr",
    version: "0.1a50", buildId: "20260701090000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260701100000" },
  });
  const later2 = "2026-07-05T10:00:00Z";
  w2.turn = ({ defer }) => defer({ nextCheck: later2 });
  await w2.at("2026-07-05T08:00:00Z");
  assert.equal(w2.prompts.length, 1);
  assert.equal(w2.matters.nextDue(), Date.parse(later2));
  await w2.at("2026-07-05T09:00:00Z");
  assert.equal(w2.prompts.length, 1, "must not re-run waiting reminder before nextCheck");
  w2.turn = ({ event }) => { w2.results.set(event.eventId, "failed"); };
  await w2.at("2026-07-05T10:00:00Z");
  assert.equal(w2.prompts.length, 2);
  await w2.at("2026-07-05T10:00:10Z");
  assert.equal(w2.prompts.length, 2, "must respect waiting reminder failure backoff");
  assert.equal(w2.matters.nextDue(), Date.parse("2026-07-05T10:01:10Z"));
});

test("know_news on the last news piece allows defer to return closed:true, and withdrawn news invalidates cleanly", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  const piece = await w.matters.news.share({}, { environmentId: "home", threadId: "worker" }, { task: "app#abcd", works: "Działa.", next: "Nic." }, signal);
  let deferResult;
  w.turn = async ({ defer }) => {
    w.matters.news.know([piece.id], { id: piece.id, from: "conversation", reason: "Person already saw it in thread" });
    deferResult = await defer({});
  };
  await w.at("2026-07-01T10:01:00Z");
  assert.deepEqual(deferResult, { closed: true });

  // Withdrawing a piece mid-turn makes active() reject with 409 instead of throwing a TypeError.
  const piece2 = await w.matters.news.share({}, { environmentId: "home", threadId: "worker" }, { task: "app#efgh", works: "Działa 2.", next: "Nic." }, signal);
  w.turn = async ({ say }) => {
    await w.matters.news.share({}, { environmentId: "home", threadId: "worker" }, { withdraw: piece2.id }, signal);
    await assert.rejects(say("Stara nowina."), /no longer active/);
  };
  await w.at("2026-07-01T11:00:00Z");
  assert.equal(w.sent.length, 0);
});

test("morning defer and failure backoff hold when one computer qualifies for both urgent security and 3-day waiting", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  // Update waits > 3 days (since 2026-07-01T10:00Z).
  w.now = Date.parse("2026-07-01T10:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "mac-1", name: "MacBook",
    version: "0.1a50", buildId: "20260701090000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260701100000", through: "2026-07-05" },
  });
  // On morning of 2026-07-05, an important security fix also matches the same computer.
  w.boot([change("2026-07-05", "Morning urgent sec", { in: ["desktop"], security: true })]);
  const later = "2026-07-05T10:00:00Z";
  w.turn = ({ defer }) => defer({ nextCheck: later });
  await w.at("2026-07-05T08:00:00Z");
  assert.equal(w.prompts.length, 1);
  assert.equal(w.matters.nextDue(), Date.parse(later));
  await w.at("2026-07-05T09:00:00Z");
  assert.equal(w.prompts.length, 1, "must not preempt deferred urgent+waiting reminder");
  // Failure at 10:00 backs off instead of looping.
  w.turn = ({ event }) => { w.results.set(event.eventId, "failed"); };
  await w.at("2026-07-05T10:00:00Z");
  assert.equal(w.prompts.length, 2);
  await w.at("2026-07-05T10:00:10Z");
  assert.equal(w.prompts.length, 2, "must not loop on failure for overlapping urgent+waiting");
  assert.equal(w.matters.nextDue(), Date.parse("2026-07-05T10:01:10Z"));
});

test("a second computer downloading the update mid-turn is not marked reminded by a message that only named the first", async t => {
  const w = start(t, [change("2026-06-30", "Old")]);
  w.boot([change("2026-07-02", "New desktop UI", { in: ["desktop"] })]);
  w.now = Date.parse("2026-07-02T07:00:00Z");
  w.matters.features.seen({
    app: "desktop", through: "2026-07-01", computer: "comp-a", name: "MacBook",
    version: "0.1a50", buildId: "20260701120000", keepsTabs: true,
    pending: { version: "0.1a51", buildId: "20260702060000", through: "2026-07-02" },
  });
  w.turn = async ({ say, offered }) => {
    // Computer B downloads the update while Tet is composing the message that only names Computer A.
    w.matters.features.seen({
      app: "desktop", through: "2026-07-01", computer: "comp-b", name: "Draugr",
      version: "0.1a50", buildId: "20260701120000", keepsTabs: true,
      pending: { version: "0.1a51", buildId: "20260702073000", through: "2026-07-02" },
    });
    await say("Nowe UI na MacBooku — uruchom ponownie.", offered);
  };
  await w.at("2026-07-02T08:00:00Z");
  assert.equal(w.sent.length, 1);
  const status = w.matters.features.desktopStatus().computers;
  const compA = status.find(c => c.name === "MacBook");
  const compB = status.find(c => c.name === "Draugr");
  assert.ok(compA.pendingUpdate.remindedAt, "comp-a was named in the message and should be marked reminded");
  assert.equal(compB.pendingUpdate.remindedAt, undefined, "comp-b joined mid-turn and must NOT be marked reminded");
  // After 3 days, comp-b still receives its own waiting reminder.
  w.turn = ({ say }) => say("Przypomnienie dla Draugra.");
  await w.at("2026-07-06T08:00:00Z");
  assert.equal(w.sent.length, 2);
  assert.match(w.prompts[1], /"name":"Draugr"/);
  assert.doesNotMatch(w.prompts[1], /"name":"MacBook"/);
});

test("startEvent failure before claim backs off 5 minutes when morning news kinds overlap", async t => {
  const cases = [
    {
      name: "home feature news + 3-day waiting update",
      setup(w) {
        w.now = Date.parse("2026-07-01T10:00:00Z");
        w.matters.features.seen({
          app: "desktop", through: "2026-07-01", computer: "comp-a", name: "MacBook",
          version: "0.1a50", buildId: "20260701090000", keepsTabs: true,
          pending: { version: "0.1a51", buildId: "20260701100000", through: "2026-07-01" },
        });
        w.boot([change("2026-07-05", "Morning home news")]);
      },
    },
    {
      name: "urgent security on B + 3-day waiting update on A",
      setup(w) {
        w.now = Date.parse("2026-07-01T10:00:00Z");
        w.matters.features.seen({
          app: "desktop", through: "2026-07-01", computer: "comp-a", name: "MacBook",
          version: "0.1a50", buildId: "20260701090000", keepsTabs: true,
          pending: { version: "0.1a51", buildId: "20260701100000", through: "2026-07-01" },
        });
        w.now = Date.parse("2026-07-05T07:00:00Z");
        w.matters.features.seen({
          app: "desktop", through: "2026-07-01", computer: "comp-b", name: "Draugr",
          version: "0.1a50", buildId: "20260701090000", keepsTabs: true,
          pending: { version: "0.1a52", buildId: "20260705060000", through: "2026-07-05" },
        });
        w.boot([change("2026-07-05", "Urgent sec on B", { in: ["desktop"], security: true })]);
      },
    },
    {
      name: "urgent security + home feature news",
      setup(w) {
        w.now = Date.parse("2026-07-05T07:00:00Z");
        w.matters.features.seen({
          app: "desktop", through: "2026-07-01", computer: "comp-b", name: "Draugr",
          version: "0.1a50", buildId: "20260701090000", keepsTabs: true,
          pending: { version: "0.1a52", buildId: "20260705060000", through: "2026-07-05" },
        });
        w.boot([
          change("2026-07-05", "Morning home news"),
          change("2026-07-05", "Urgent sec on B", { in: ["desktop"], security: true }),
        ]);
      },
    },
  ];
  for (const c of cases) {
    const w = start(t, [change("2026-06-30", "Old")]);
    c.setup(w);
    w.startError = Object.assign(new Error("Conversation unavailable"), { status: 404 });
    const t0 = Date.parse("2026-07-05T08:00:00Z");
    w.now = t0;
    await w.matters.check(signal);
    assert.equal(w.matters.nextDue(), t0 + 5 * 60_000, `${c.name}: first retry should be +5m`);
    w.now = w.matters.nextDue();
    await w.matters.check(signal);
    assert.equal(w.matters.nextDue(), t0 + 10 * 60_000, `${c.name}: second retry should be +5m`);
  }
});
