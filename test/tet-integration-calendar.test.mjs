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

// ---- CalDAV, CardDAV & ICS fixtures ----

const xmlResponse = (xml, status = 207) => new Response(xml, {
  status,
  headers: { "Content-Type": "application/xml; charset=utf-8" },
});

function escapeXml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function openServer(t, cfg, ctx) {
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(cfg, ctx).connect(b);
  await client.connect(a);
  t.after(() => client.close());
  const run = (name, args = {}) => client.callTool({ name, arguments: args });
  async function call(name, args = {}) {
    const result = await run(name, args);
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  }
  return { client, call, run };
}

function caldavFixture(t, {
  ctag = "ctag-1",
  calendarObjects = [],
  vcards = [],
  statusOverride = null,
  now = () => Date.parse("2026-03-28T10:00:00Z"),
  onPut = null,
} = {}) {
  const cfg = settings({
    protocol: "caldav",
    serverUrl: "https://dav.example.org/dav/",
    username: "alice@example.org",
    passwordEnv: "CALDAV_PASS",
  });
  const state = new Map();
  const requests = [];
  const ctx = {
    state,
    now,
    timeZone: "Europe/Warsaw",
    secret: field => field === "passwordEnv" ? "app-secret-pass" : undefined,
    async fetch(url, init = {}) {
      const method = (init.method ?? "GET").toUpperCase();
      const body = typeof init.body === "string" ? init.body : "";
      requests.push({ url, method, body, headers: init.headers });
      assert.equal(init.redirect, "manual");
      if (statusOverride) return new Response(null, { status: statusOverride });
      assert.equal(init.headers?.authorization ?? init.headers?.Authorization,
        "Basic " + Buffer.from("alice@example.org:app-secret-pass").toString("base64"));

      if (url === "https://dav.example.org/.well-known/caldav" || url === "https://dav.example.org/.well-known/carddav") {
        return new Response(null, { status: 404 });
      }

      if (method === "PROPFIND" && url === "https://dav.example.org/dav/") {
        return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
          <d:multistatus xmlns:d="DAV:">
            <d:response>
              <d:href>/dav/</d:href>
              <d:propstat>
                <d:prop><d:current-user-principal><d:href>/dav/principals/alice/</d:href></d:current-user-principal></d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
          </d:multistatus>`);
      }

      if (method === "PROPFIND" && url === "https://dav.example.org/dav/principals/alice/") {
        if (body.includes("calendar-user-address-set")) {
          return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
            <d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
              <d:response>
                <d:href>/dav/principals/alice/</d:href>
                <d:propstat>
                  <d:prop>
                    <c:calendar-user-address-set>
                      <d:href>mailto:alice@example.org</d:href>
                    </c:calendar-user-address-set>
                  </d:prop>
                  <d:status>HTTP/1.1 200 OK</d:status>
                </d:propstat>
              </d:response>
            </d:multistatus>`);
        }
        return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
          <d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav">
            <d:response>
              <d:href>/dav/principals/alice/</d:href>
              <d:propstat>
                <d:prop>
                  <c:calendar-home-set><d:href>/dav/calendars/alice/</d:href></c:calendar-home-set>
                  <card:addressbook-home-set><d:href>/dav/addressbooks/alice/</d:href></card:addressbook-home-set>
                </d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
          </d:multistatus>`);
      }

      if (method === "PROPFIND" && url === "https://dav.example.org/dav/calendars/alice/") {
        const currentCtag = typeof ctag === "function" ? ctag() : ctag;
        return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
          <d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">
            <d:response>
              <d:href>/dav/calendars/alice/personal/</d:href>
              <d:propstat>
                <d:prop>
                  <d:displayname>Personal</d:displayname>
                  <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
                  <cs:getctag>${escapeXml(currentCtag)}</cs:getctag>
                  <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
                </d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
          </d:multistatus>`);
      }

      if (method === "PROPFIND" && url === "https://dav.example.org/dav/calendars/alice/personal/") {
        return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
          <d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
            <d:response>
              <d:href>/dav/calendars/alice/personal/</d:href>
              <d:propstat>
                <d:prop>
                  <d:supported-report-set>
                    <d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report>
                    <d:supported-report><d:report><c:calendar-multiget/></d:report></d:supported-report>
                  </d:supported-report-set>
                </d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
          </d:multistatus>`);
      }

      if (method === "REPORT" && url === "https://dav.example.org/dav/calendars/alice/personal/") {
        const list = typeof calendarObjects === "function" ? calendarObjects() : calendarObjects;
        const responses = list.map(obj => `
          <d:response>
            <d:href>${escapeXml(obj.href)}</d:href>
            <d:propstat>
              <d:prop>
                <d:getetag>${escapeXml(obj.etag)}</d:getetag>
                <c:calendar-data>${escapeXml(obj.data)}</c:calendar-data>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>`).join("");
        return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
          <d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses}</d:multistatus>`);
      }

      if (method === "PUT" && url.startsWith("https://dav.example.org/dav/calendars/alice/personal/")) {
        onPut?.({ url, body });
        return new Response(null, { status: 201, headers: { ETag: '"created-1"' } });
      }

      if (method === "PROPFIND" && url === "https://dav.example.org/dav/addressbooks/alice/") {
        return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
          <d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">
            <d:response>
              <d:href>/dav/addressbooks/alice/default/</d:href>
              <d:propstat>
                <d:prop>
                  <d:displayname>Contacts</d:displayname>
                  <d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>
                </d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
          </d:multistatus>`);
      }

      if (method === "PROPFIND" && url === "https://dav.example.org/dav/addressbooks/alice/default/") {
        return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
          <d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">
            <d:response>
              <d:href>/dav/addressbooks/alice/default/</d:href>
              <d:propstat>
                <d:prop>
                  <d:supported-report-set>
                    <d:supported-report><d:report><card:addressbook-query/></d:report></d:supported-report>
                    <d:supported-report><d:report><card:addressbook-multiget/></d:report></d:supported-report>
                  </d:supported-report-set>
                </d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
          </d:multistatus>`);
      }

      if (method === "REPORT" && url === "https://dav.example.org/dav/addressbooks/alice/default/") {
        const responses = vcards.map(card => `
          <d:response>
            <d:href>${escapeXml(card.href)}</d:href>
            <d:propstat>
              <d:prop>
                <d:getetag>${escapeXml(card.etag)}</d:getetag>
                <card:address-data>${escapeXml(card.data)}</card:address-data>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>`).join("");
        return xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
          <d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">${responses}</d:multistatus>`);
      }

      assert.fail(`Unexpected DAV request: ${method} ${url}`);
    },
  };
  return openServer(t, cfg, ctx).then(server => ({ ...server, requests, state }));
}

// Catch CalDAV calendar discovery or tool authority classes drifting from JMAP.
test("CalDAV calendar listing and tool authority", async t => {
  const { client, call } = await caldavFixture(t);
  const { tools } = await client.listTools();
  assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.name,
    tool.annotations?.readOnlyHint ? "read" : tool._meta["nostreka/class"]])), {
    list_calendars: "read",
    list_calendar_events: "read",
    create_calendar_event: "act",
    invite_calendar_guests: "confirm",
    list_contacts: "read",
    search_contacts: "read",
    change_token: "read",
    read_changes: "read",
  });
  const { calendars, untrusted } = await call("list_calendars");
  assert.deepEqual(untrusted, ["calendars"]);
  assert.equal(calendars.length, 1);
  assert.equal(calendars[0].id, "https://dav.example.org/dav/calendars/alice/personal/");
  assert.equal(calendars[0].name, "Personal");
});

// Catch recurrence expansion dropping moved instances or shifting all-day dates across Europe/Warsaw DST.
test("CalDAV interval read expands recurring moved instance and all-day event across Europe/Warsaw DST", async t => {
  const recurringIcs = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//Test//EN",
    "BEGIN:VEVENT",
    "UID:standup-1",
    "DTSTART;TZID=Europe/Warsaw:20260328T090000",
    "DURATION:PT1H",
    "RRULE:FREQ=DAILY;COUNT=3",
    "SUMMARY:Daily Standup",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:standup-1",
    "RECURRENCE-ID;TZID=Europe/Warsaw:20260329T090000",
    "DTSTART;TZID=Europe/Warsaw:20260329T110000",
    "DURATION:PT1H",
    "SUMMARY:Daily Standup (moved)",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const allDayIcs = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//Test//EN",
    "BEGIN:VEVENT",
    "UID:dst-day-1",
    "DTSTART;VALUE=DATE:20260329",
    "DTEND;VALUE=DATE:20260330",
    "SUMMARY:Spring Forward Day",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const { call } = await caldavFixture(t, {
    calendarObjects: [
      { href: "/dav/calendars/alice/personal/standup-1.ics", etag: '"e1"', data: recurringIcs },
      { href: "/dav/calendars/alice/personal/dst-day-1.ics", etag: '"e2"', data: allDayIcs },
    ],
  });

  const { events, total } = await call("list_calendar_events", {
    calendarId: "https://dav.example.org/dav/calendars/alice/personal/",
    from: "2026-03-28",
    to: "2026-03-31",
    timeZone: "Europe/Warsaw",
  });
  assert.equal(total, 4);

  const byStart = events.map(ev => ({
    uid: ev.uid,
    title: ev.title,
    start: ev.start,
    allDay: ev.allDay,
    timeZone: ev.timeZone,
    duration: ev.duration,
  }));
  assert.deepEqual(byStart, [
    { uid: "standup-1", title: "Daily Standup", start: "2026-03-28T09:00:00", allDay: false, timeZone: "Europe/Warsaw", duration: "PT1H" },
    { uid: "dst-day-1", title: "Spring Forward Day", start: "2026-03-29", allDay: true, timeZone: null, duration: "P1D" },
    { uid: "standup-1", title: "Daily Standup (moved)", start: "2026-03-29T11:00:00", allDay: false, timeZone: "Europe/Warsaw", duration: "PT1H" },
    { uid: "standup-1", title: "Daily Standup", start: "2026-03-30T09:00:00", allDay: false, timeZone: "Europe/Warsaw", duration: "PT1H" },
  ]);
  assert.ok(events[0].untrusted.includes("title"));
});

// Catch personal CalDAV events sending invitations or invited events missing organizer and attendee properties.
test("CalDAV personal event creation runs as act and invitation as confirm", async t => {
  const puts = [];
  let currentCtag = "ctag-1";
  let currentObjects = [
    {
      href: "/dav/calendars/alice/personal/init.ics",
      etag: '"e1"',
      data: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:init\r\nDTSTART;VALUE=DATE:20260328\r\nDTEND;VALUE=DATE:20260329\r\nSUMMARY:Initial\r\nEND:VEVENT\r\nEND:VCALENDAR",
    },
  ];
  let clock = Date.parse("2026-03-28T10:00:00Z");
  const { call } = await caldavFixture(t, {
    ctag: () => currentCtag,
    calendarObjects: () => currentObjects,
    now: () => clock,
    onPut: put => puts.push(put),
  });

  const calendarId = "https://dav.example.org/dav/calendars/alice/personal/";
  const personal = await call("create_calendar_event", {
    calendarId,
    title: "Dentist",
    start: "2026-03-29",
    duration: "P1D",
  });
  assert.ok(personal.id);
  assert.equal(puts.length, 1);
  assert.match(puts[0].body, /SUMMARY:Dentist/);
  assert.match(puts[0].body, /DTSTART;VALUE=DATE:20260329/);
  assert.match(puts[0].body, /DTEND;VALUE=DATE:20260330/);
  assert.doesNotMatch(puts[0].body, /ATTENDEE|ORGANIZER/);

  const invited = await call("invite_calendar_guests", {
    calendarId,
    title: "Design Review",
    start: "2026-03-29T14:00:00",
    duration: "PT1H",
    timeZone: "Europe/Warsaw",
    participants: ["bob@example.org"],
  });
  assert.ok(invited.id);
  assert.equal(puts.length, 2);
  const invitedUnfolded = puts[1].body.replace(/\r\n[ \t]/g, "");
  assert.match(invitedUnfolded, /ORGANIZER:mailto:alice@example\.org/);
  assert.match(invitedUnfolded, /ATTENDEE;.*mailto:bob@example\.org/);
  assert.match(invitedUnfolded, /DTSTART;TZID=Europe\/Warsaw:20260329T140000/);

  // Verify CalDAV change feed detects additions and deletions via CTag/ETag.
  const t1 = (await call("change_token")).token;
  clock = Date.parse("2026-03-28T10:05:00Z");
  currentCtag = "ctag-2";
  currentObjects = [
    {
      href: "/dav/calendars/alice/personal/added.ics",
      etag: '"e2"',
      data: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:added\r\nDTSTART;VALUE=DATE:20260330\r\nDTEND;VALUE=DATE:20260331\r\nSUMMARY:Added\r\nEND:VEVENT\r\nEND:VCALENDAR",
    },
  ];
  const t2 = (await call("change_token")).token;
  assert.notEqual(t2, t1);
  const feed = await call("read_changes", {
    since: "2026-03-28T10:00:00Z",
    asOf: "2026-03-28T10:06:00Z",
  });
  assert.equal(feed.records.length, 2);
  assert.equal(feed.records[0].available, true);
  assert.equal(feed.records[0].data.title, "Added");
  assert.equal(feed.records[1].available, false);
  assert.equal(feed.records[1].data, null);
});

// Catch CardDAV contact listing or diacritic-insensitive search dropping vCard fields.
test("CardDAV lists and searches contacts", async t => {
  const { call } = await caldavFixture(t, {
    vcards: [
      {
        href: "/dav/addressbooks/alice/default/c1.vcf",
        etag: '"v1"',
        data: [
          "BEGIN:VCARD",
          "VERSION:3.0",
          "UID:contact-1",
          "FN:Łukasz Nowak",
          "EMAIL;TYPE=WORK:lukasz@example.org",
          "TEL;TYPE=CELL:+48 600 111 222",
          "ORG:Nostreka",
          "END:VCARD",
        ].join("\r\n"),
      },
      {
        href: "/dav/addressbooks/alice/default/c2.vcf",
        etag: '"v2"',
        data: [
          "BEGIN:VCARD",
          "VERSION:3.0",
          "UID:contact-2",
          "FN:Anna Kowalska",
          "EMAIL:anna@example.org",
          "END:VCARD",
        ].join("\r\n"),
      },
    ],
  });

  const listed = await call("list_contacts");
  assert.equal(listed.total, 2);
  assert.equal(listed.contacts[0].name, "Anna Kowalska");
  assert.equal(listed.contacts[1].name, "Łukasz Nowak");
  assert.deepEqual(listed.contacts[1].emails, ["lukasz@example.org"]);
  assert.deepEqual(listed.contacts[1].phones, ["+48 600 111 222"]);
  assert.equal(listed.contacts[1].organization, "Nostreka");
  assert.ok(listed.contacts[1].untrusted.includes("name"));

  const found = await call("search_contacts", { query: "lukasz" });
  assert.equal(found.total, 1);
  assert.equal(found.contacts[0].id, "contact-1");
});

// Catch ICS links exposing write tools, leaking a secret urlEnv, or missing feed changes.
test("ICS link is read-only, keeps urlEnv private, and reports changes in the feed", async t => {
  const secretUrl = "https://calendar.example.org/private-s3cr3t-token/basic.ics";
  const cfg = settings({ protocol: "ics", name: "School", urlEnv: "SCHOOL_ICS_URL" });
  let clock = Date.parse("2026-03-28T10:00:00Z");
  let icsBody = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "X-WR-CALNAME:School Calendar",
    "BEGIN:VEVENT",
    "UID:holiday-1",
    "DTSTART;VALUE=DATE:20260405",
    "DTEND;VALUE=DATE:20260406",
    "SUMMARY:Easter Sunday",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const { client, call } = await openServer(t, cfg, {
    state: new Map(),
    now: () => clock,
    timeZone: "Europe/Warsaw",
    secret: field => field === "urlEnv" ? secretUrl : undefined,
    async fetch(url, init = {}) {
      assert.equal(url, secretUrl);
      assert.equal(init.redirect, "manual");
      return new Response(icsBody, { status: 200, headers: { "Content-Type": "text/calendar" } });
    },
  });

  const { tools } = await client.listTools();
  assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.name,
    tool.annotations?.readOnlyHint ? "read" : tool._meta["nostreka/class"]])), {
    list_calendars: "read",
    list_calendar_events: "read",
    change_token: "read",
    read_changes: "read",
  });

  const cals = await call("list_calendars");
  assert.deepEqual(cals.calendars, [{ id: "ics", name: "School", readOnly: true }]);
  assert.ok(!JSON.stringify(cals).includes("s3cr3t"));

  const t1 = (await call("change_token")).token;
  clock = Date.parse("2026-03-28T10:10:00Z");
  icsBody = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:holiday-1",
    "DTSTART;VALUE=DATE:20260405",
    "DTEND;VALUE=DATE:20260406",
    "SUMMARY:Easter Sunday",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:holiday-2",
    "DTSTART;VALUE=DATE:20260406",
    "DTEND;VALUE=DATE:20260407",
    "SUMMARY:Easter Monday",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const t2 = (await call("change_token")).token;
  assert.notEqual(t2, t1);

  const changes = await call("read_changes", {
    since: "2026-03-28T10:00:00Z",
    asOf: "2026-03-28T10:15:00Z",
  });
  assert.equal(changes.records.length, 1);
  assert.equal(changes.records[0].available, true);
  assert.equal(changes.records[0].data.title, "Easter Monday");
  assert.equal(changes.records[0].data.start, "2026-04-06");
  assert.ok(!JSON.stringify(changes).includes("s3cr3t"));
});

// Catch CalDAV 401 authentication failures not surfacing needs_sign_in.
test("CalDAV 401 requires sign-in", async t => {
  const { run } = await caldavFixture(t, { statusOverride: 401 });
  const result = await run("list_calendars");
  assert.equal(result.isError, true);
  assert.equal(result._meta["nostreka/status"], "needs_sign_in");
});
