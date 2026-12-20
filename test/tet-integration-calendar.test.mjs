// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { createServer, settings } from "../build/seszat/tet/integration-calendar.mjs";

const config = settings({ protocol: "jmap", sessionUrl: "https://mx.example/.well-known/jmap", tokenEnv: "TEST_TOKEN" });
const window = { since: "2026-01-01T00:00:00Z", asOf: "2026-01-02T00:00:00Z" };

async function fixture(t, respond, session = {}) {
  const state = new Map();
  const calls = [];
  const ctx = {
    state, now: () => Date.parse(window.asOf), timeZone: "Europe/Warsaw",
    secret: field => field === "tokenEnv" ? "fixture" : undefined,
    async fetch(url, init) {
      assert.equal(init.redirect, "manual");
      assert.equal(init.headers.Authorization, "Bearer fixture");
      if (url === config.sessionUrl) return Response.json({ apiUrl: "https://mx.example/jmap",
        primaryAccounts: { "urn:ietf:params:jmap:calendars": "account" }, ...session });
      calls.push(url);
      assert.equal(url, "https://mx.example/jmap");
      const { methodCalls, using } = JSON.parse(init.body);
      const [[method, args, tag]] = methodCalls;
      assert.equal(args.accountId, "account");
      assert.ok(using.includes("urn:ietf:params:jmap:calendars"));
      const data = respond(method, args);
      return data instanceof Response ? data : Response.json({ methodResponses: [[method, { accountId: "account", ...data }, tag]] });
    },
  };
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(config, ctx).connect(b);
  await client.connect(a);
  t.after(() => client.close());
  const run = (name, args = {}) => client.callTool({ name, arguments: args });
  async function call(name, args) {
    const result = await run(name, args);
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  }
  return { client, call, run, calls };
}

// Prevent invitations from inheriting the authority of a personal event.
test("calendar tool authority", async t => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.name,
    tool.annotations?.readOnlyHint ? "read" : tool._meta["nostreka/class"]])), {
    list_calendars: "read", list_calendar_events: "read", create_calendar_event: "act",
    invite_calendar_guests: "confirm", change_token: "read", read_changes: "read",
  });
});

// Catch UTC conversion shifting a floating all-day event or a local interval at DST.
test("local intervals, all-day dates and invitation delivery", async t => {
  const creations = [];
  const { call } = await fixture(t, (method, args) => {
    switch (method) {
      case "Calendar/get": return { list: [{ id: "cal", name: "Private" }] };
      case "CalendarEvent/query":
        assert.equal(args.timeZone, "Europe/Warsaw");
        assert.equal(args.expandRecurrences, true);
        assert.deepEqual(args.filter, { after: "2026-03-29T00:00:00", before: "2026-03-30T00:00:00", inCalendar: "cal" });
        return { ids: ["one"], total: 1 };
      case "CalendarEvent/get": return { list: [{ id: "one", title: "Day", start: "2026-03-29T00:00:00",
        duration: "P1D", showWithoutTime: true, timeZone: null }] };
      case "ParticipantIdentity/get": return { list: [{ isDefault: true, calendarAddress: "mailto:me@example.org" }] };
      case "CalendarEvent/set":
        creations.push(args);
        return { created: { item: { id: "saved" } } };
      default: assert.fail(method);
    }
  });
  const calendarId = (await call("list_calendars")).calendars[0].id;
  const { events } = await call("list_calendar_events", { calendarId, from: "2026-03-29", to: "2026-03-30" });
  assert.equal(events[0].start, "2026-03-29");
  assert.ok(events[0].untrusted.includes("title"));
  await call("create_calendar_event", { calendarId, title: "Day", start: "2026-03-29", duration: "P1D" });
  assert.equal(creations[0].sendSchedulingMessages, false);
  assert.equal(creations[0].create.item.participants, undefined);
  assert.equal(creations[0].create.item.showWithoutTime, true);
  assert.equal(creations[0].create.item.timeZone, null);
  await call("invite_calendar_guests", { calendarId, title: "Call", start: "2026-03-29T12:00:00",
    duration: "PT1H", participants: ["you@example.org"], timeZone: "America/New_York" });
  assert.equal(creations[1].sendSchedulingMessages, true);
  assert.equal(creations[1].create.item.timeZone, "America/New_York");
  assert.equal(creations[1].create.item.participants.guest0.sendTo.imip, "mailto:you@example.org");
});

// Catch skipped updates, lost tombstones or advancing a checkpoint on a retried page.
test("calendar observation replays changes by window and cursor", async t => {
  const { call } = await fixture(t, (method, args) => {
    if (method === "CalendarEvent/get") return { state: "initial", list: args.ids.map(id => ({ id, title: "Appointment" })) };
    assert.equal(method, "CalendarEvent/changes");
    if (args.sinceState === "initial") return { created: ["new"], updated: ["changed"], destroyed: [],
      newState: "middle", hasMoreChanges: true };
    assert.equal(args.sinceState, "middle");
    return { created: [], updated: [], destroyed: ["removed"], newState: "end", hasMoreChanges: false };
  });
  assert.equal((await call("change_token")).token, "initial");
  assert.equal((await call("change_token")).token, "end");
  const page = await call("read_changes", window);
  assert.deepEqual(page.records.map(record => record.id), ["new", "changed"]);
  assert.deepEqual(await call("read_changes", window), page);
  const last = await call("read_changes", { ...window, cursor: page.nextCursor });
  assert.deepEqual(last.records, [{ id: "removed", version: "end", data: null, available: false }]);
  assert.deepEqual((await call("read_changes", { ...window, asOf: "2026-01-01T23:59:59Z" })).records, []);
});

// Catch forbidden calendar requests being presented as empty calendars.
test("a forbidden calendar requires sign-in", async t => {
  const { run } = await fixture(t, () => new Response(null, { status: 403 }));
  const result = await run("list_calendars");
  assert.equal(result.isError, true);
  assert.equal(result._meta["nostreka/status"], "needs_sign_in");
});
