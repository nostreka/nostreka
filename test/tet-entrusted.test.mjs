// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createMatters } from "../build/seszat/tet/matters.mjs";
import { contactEvents } from "../build/seszat/tet/notifier.mjs";
import { role } from "../build/seszat/tet/skills.mjs";
import { parseCall } from "../build/seszat/tet/tools.mjs";

const signal = new AbortController().signal;

test("entrusted matter can be created, listed, passed to initiative, and ended cleanly", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const origin = { ...ref, messageId: "msg-1" };
  let now = Date.parse("2026-07-01T10:00:00Z");
  const prompts = [];
  const wakes = [];
  let matters;
  const hooks = {
    now: () => now,
    backgroundWork: { enabled: true },
    changed() {},
    settings: () => ({}),
    quietHours: { start: "22:00", end: "06:00", timeZone: "UTC" },
    initiativeSpaces: [{ spaceId: "personal", heartbeat: true }],
    integrations: { list: () => [] },
    updateWake: async () => new Date(now + 60_000).toISOString(),
    allowed: s => s === "personal",
    readable: () => true,
    recent: () => ({ messages: [{ id: "msg-1", role: "user", text: "Pomóż mi prowadzić sprawę z fikcyjnym urzędem" }], lastAt: 0 }),
    lookup: () => [],
    home: {
      ready: true,
      model: { async current() {} },
      usage: { add() {} },
      config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: {
        async rpc(method, { prompt }) {
          prompts.push(prompt);
          if (!prompt.includes('"evidence":')) {
            return { output: { question: "Czy pojawiło się nowe ustalenie w powierzonej sprawie?", historyQuery: "", checkSource: false } };
          }
          const payload = JSON.parse(prompt.split("\n").at(-1));
          const activeId = payload.entrusted?.[0]?.id ?? "";
          return {
            output: {
              message: "Warto sprawdzić nowe pismo w sprawie z fikcyjnym urzędem.",
              evidence: [1],
              hypothesis: "Dotyczy aktywnej powierzonej sprawy.",
              repeats: 0,
              later: "",
              entrusted: activeId,
            },
          };
        },
      },
    },
    async startEvent(s, event, _signal, claim) {
      if (!claim("tet", hooks.recent(s))) return;
      wakes.push(event);
      await matters.events.respond(event, "tet", "say", { text: "Sprawdzam nowe pismo." }, () => {});
    },
  };
  matters = createMatters(db, hooks);

  // Create an entrusted matter
  const created = await matters.add("personal", origin, "entrusted", {
    title: "Fikcyjna sprawa urzędowa",
    scope: "Pilnować terminu odwołania i nowych pism",
  }, signal);
  assert.equal(created.kind, "entrusted");
  assert.equal(created.status, "active");
  assert.equal(created.title, "Fikcyjna sprawa urzędowa");
  assert.equal(created.scope, "Pilnować terminu odwołania i nowych pism");
  assert.equal(matters.entrusted("personal").length, 1);
  assert.equal(matters.allEntrusted(s => s === "personal").length, 1);
  assert.equal(matters.allEntrusted(() => false).length, 0);
  assert.ok(matters.entrustedActive("personal", created.id));
  assert.equal(matters.list("personal").find(row => row.id === created.id)?.scope, created.scope);

  // Only cancelling is permitted on an entrusted matter
  await assert.rejects(matters.manage("personal", created.id, "pause"), { status: 400 });

  // Background check passes the active entrusted matter and queues an event referencing it
  matters.afterMessage("personal", origin);
  now += 15 * 60_000;
  await matters.check(signal);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /Entrusted matter "Fikcyjna sprawa urzędowa"/);
  assert.ok(prompts.some(p => p.includes('"entrusted":[{"id":"' + created.id)));

  // Ending the entrusted matter moves it out of active into endedEntrusted and is idempotent
  const ended = await matters.manage("personal", created.id, "cancel", undefined, created.revision);
  assert.equal(ended.status, "cancelled");
  assert.ok(ended.endedAt);
  assert.equal(matters.entrusted("personal").length, 0);
  assert.equal(matters.entrustedActive("personal", created.id), undefined);
  assert.equal(matters.endedEntrusted("personal").length, 1);
  const endedAgain = await matters.manage("personal", created.id, "cancel");
  assert.equal(endedAgain.status, "cancelled");
});

test("ending an entrusted matter invalidates a queued idea tied to it", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const origin = { ...ref, messageId: "msg-2" };
  let now = Date.parse("2026-07-01T10:00:00Z");
  let delivered = 0;
  let matters;
  const hooks = {
    now: () => now,
    backgroundWork: { enabled: true },
    changed() {},
    settings: () => ({}),
    quietHours: { start: "22:00", end: "06:00", timeZone: "UTC" },
    initiativeSpaces: [{ spaceId: "personal", heartbeat: true }],
    integrations: { list: () => [] },
    updateWake: async () => new Date(now + 60_000).toISOString(),
    allowed: s => s === "personal",
    readable: () => true,
    recent: () => ({ messages: [{ id: "msg-2", role: "user", text: "Sprawa z fikcyjną umową" }], lastAt: 0 }),
    lookup: () => [],
    home: {
      ready: true,
      model: { async current() {} },
      usage: { add() {} },
      config: { environment: { capabilities: { ephemeralGeneration: true } } },
      client: {
        async rpc(method, { prompt }) {
          if (!prompt.includes('"evidence":')) {
            return { output: { question: "Sprawdzić termin?", historyQuery: "", checkSource: false } };
          }
          const payload = JSON.parse(prompt.split("\n").at(-1));
          return {
            output: {
              message: "Zbliża się termin fikcyjnej umowy.",
              evidence: [1],
              hypothesis: "Powierzona sprawa.",
              repeats: 0,
              later: "2026-07-02T10:00:00Z",
              entrusted: payload.entrusted[0].id,
            },
          };
        },
      },
    },
    async startEvent(s, event, _signal, claim) {
      if (!claim("tet", hooks.recent(s))) return;
      delivered++;
      await matters.events.respond(event, "tet", "say", { text: "Zbliża się termin." }, () => {});
    },
  };
  matters = createMatters(db, hooks);
  const created = await matters.add("personal", origin, "entrusted", {
    title: "Fikcyjna umowa",
    scope: "Pilnować wypowiedzenia",
  }, signal);

  // Queue a deferred idea tied to the entrusted matter
  matters.afterMessage("personal", origin);
  now += 15 * 60_000;
  await matters.check(signal);
  assert.equal(delivered, 0);

  // Cancel the entrusted matter before the deferred idea comes due
  await matters.manage("personal", created.id, "cancel");

  // Advance past the deferred time: the queued idea must be dropped and never delivered
  now = Date.parse("2026-07-02T10:05:00Z");
  await matters.check(signal);
  assert.equal(delivered, 0);
});

test("entrusted card event is silent in push notifications and tool schemas validate cleanly", () => {
  const projection = {
    thread: { id: "tet" },
    runs: [],
    runtimeRequests: [],
    turnItems: [],
    visibleTurnItems: [],
    messages: [{
      id: "m1",
      threadId: "tet",
      role: "system",
      createdBy: "system",
      creationSource: "sdk",
      applicationEvent: { agentId: "tet", eventId: "entrusted/abc123" },
      createdAt: "2026-07-01T10:00:00Z",
      text: "Fikcyjna sprawa\nPilnować terminu",
    }],
  };
  assert.deepEqual(contactEvents(projection), []);

  // Tool schema validation
  const entrust = parseCall("entrust_matter", { title: "Fikcyjna sprawa", scope: "Pilnować terminu" });
  assert.equal(entrust.change, true);

  const inform = parseCall("inform_agent", {
    environmentId: "host-1",
    threadId: "thread-1",
    fact: "W fikcyjnym wątku ustalono inny termin.",
    source: "Wątek B, wiadomość #4",
  });
  assert.equal(inform.change, true);

  // start_matter cannot combine threadOnly with entrusted
  assert.throws(() => parseCall("start_matter", {
    environmentId: "host-1",
    title: "Praca",
    brief: "Sprawdź",
    threadOnly: true,
    entrusted: "abc",
  }), { status: 400 });

  // Tet role instructions allow inform_agent in event turns and document entrusted matters
  assert.doesNotMatch(role, /Never write to or stop those agents in an event turn\./);
  assert.match(role, /inform_agent/);
  assert.match(role, /entrust_matter/);
});
