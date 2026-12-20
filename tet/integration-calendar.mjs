// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { caldavSettings, createCaldavServer, createIcsServer, icsSettings } from "./integration-calendar-dav.mjs";
import { clip, JmapError, provider, settings as jmapSettings } from "./integration-jmap.mjs";

export const kind = "calendar";
export const fields = [
  { name: "protocol", label: { en: "Protocol", pl: "Protokół" }, type: "select", options: ["jmap", "caldav", "ics"], required: true },
  { name: "sessionUrl", label: { en: "JMAP session URL", pl: "Adres sesji JMAP" }, type: "text" },
  { name: "accountId", label: { en: "JMAP account ID", pl: "Identyfikator konta JMAP" }, type: "text" },
  { name: "tokenEnv", label: { en: "JMAP access token", pl: "Token dostępu JMAP" }, type: "secret" },
  { name: "serverUrl", label: { en: "CalDAV server URL", pl: "Adres serwera CalDAV" }, type: "text" },
  { name: "username", label: { en: "CalDAV username", pl: "Nazwa użytkownika CalDAV" }, type: "text" },
  { name: "passwordEnv", label: { en: "CalDAV app password", pl: "Hasło aplikacji CalDAV" }, type: "secret" },
  { name: "carddavUrl", label: { en: "CardDAV server URL", pl: "Adres serwera CardDAV" }, type: "text" },
  { name: "email", label: { en: "CalDAV organizer email", pl: "E-mail organizatora CalDAV" }, type: "text" },
  { name: "urlEnv", label: { en: "Private ICS URL", pl: "Prywatny adres ICS" }, type: "secret" },
];

export function settings(input) {
  if (input?.protocol === "caldav") return caldavSettings(input);
  if (input?.protocol === "ics") return icsSettings(input);
  return jmapSettings(input);
}
const calendarId = z.string().min(1);
const timeZone = z.string().refine(value => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; }
  catch { return false; }
}, "Expected an IANA time zone.");
const local = z.union([z.iso.date(), z.iso.datetime({ local: true, precision: 0 }).refine(value => !value.endsWith("Z"))]);
const midnight = value => value.length === 10 ? value + "T00:00:00" : value;
const event = {
  calendarId, title: z.string().min(1), description: z.string().optional(),
  start: local.describe("Local YYYY-MM-DDTHH:mm:ss or YYYY-MM-DD for an all-day event."),
  duration: z.iso.duration().describe("ISO duration, e.g. PT1H or P1D for an all-day event."),
  timeZone: timeZone.optional(),
};

async function events(call, ids, summary = false) {
  if (!ids.length) return [];
  const properties = ["id", "calendarIds", "title", "start", "timeZone", "duration", "showWithoutTime", "status"];
  if (!summary) properties.push("description", "locations");
  const { list } = await call("CalendarEvent/get", { ids, properties });
  const byId = new Map(list.map(item => [item.id, item]));
  return ids.map(id => byId.get(id)).filter(Boolean).map(item => ({
    id: item.id, calendarIds: item.calendarIds, title: clip(item.title, 300),
    start: item.showWithoutTime ? item.start.slice(0, 10) : item.start,
    allDay: !!item.showWithoutTime, timeZone: item.timeZone, duration: item.duration, status: item.status,
    ...(!summary && { description: clip(item.description, 2000), locations: item.locations }),
    untrusted: summary ? ["title"] : ["title", "description", "locations"],
  }));
}

async function invitations(call, guests) {
  const { list } = await call("ParticipantIdentity/get");
  const address = (list.find(item => item.isDefault) ?? list[0])?.calendarAddress;
  if (!address?.startsWith("mailto:")) throw new JmapError("No organizer address.");
  const participants = { owner: { "@type": "Participant", sendTo: { imip: address },
    roles: { owner: true, attendee: true }, participationStatus: "accepted" } };
  for (const [index, email] of guests.entries()) {
    participants["guest" + index] = { "@type": "Participant", sendTo: { imip: "mailto:" + email },
      roles: { attendee: true }, participationStatus: "needs-action", expectReply: true };
  }
  return { replyTo: { imip: address }, participants };
}

export function createServer(config, ctx) {
  if (config.protocol === "caldav") return createCaldavServer(config, ctx);
  if (config.protocol === "ics") return createIcsServer(config, ctx);
  const { server, tool, feed } = provider(kind, config, ctx);
  tool("list_calendars", "read", "List calendars, time zones and permissions.", {
    offset: z.number().int().nonnegative().default(0),
  }, async (call, { offset }) => {
    const { list } = await call("Calendar/get", { properties: ["id", "name", "timeZone", "myRights"] });
    return { calendars: list.slice(offset, offset + 50), untrusted: ["calendars"],
      ...(offset + 50 < list.length && { nextOffset: offset + 50 }) };
  });
  tool("list_calendar_events", "read", "List events overlapping a local date or time interval, including recurrences.", {
    from: local, to: local, calendarId: calendarId.optional(), timeZone: timeZone.optional(),
    offset: z.number().int().nonnegative().default(0),
  }, async (call, { from, to, calendarId, timeZone = ctx.timeZone, offset }) => {
    if (midnight(from) >= midnight(to)) throw new JmapError("Expected an increasing interval.");
    const { ids, total } = await call("CalendarEvent/query", {
      filter: { after: midnight(from), before: midnight(to), ...(calendarId && { inCalendar: calendarId }) },
      timeZone, expandRecurrences: true, sort: [{ property: "start", isAscending: true }],
      position: offset, limit: 20, calculateTotal: true,
    });
    return { events: await events(call, ids), timeZone, total,
      ...(ids.length && offset + ids.length < total && { nextOffset: offset + ids.length }) };
  });

  async function create(call, { calendarId, title, start, duration, description, timeZone = ctx.timeZone }, guests) {
    const allDay = start.length === 10;
    if (allDay && !/^P[1-9]\d*D$/.test(duration)) throw new JmapError("Use whole days for all-day events.");
    const result = await call("CalendarEvent/set", {
      sendSchedulingMessages: !!guests,
      create: { item: { "@type": "Event", uid: randomUUID(), calendarIds: { [calendarId]: true },
        title, description, start: midnight(start), duration, timeZone: allDay ? null : timeZone,
        showWithoutTime: allDay, ...(guests && await invitations(call, guests)) } },
    });
    const id = result.created?.item?.id;
    if (!id) throw new JmapError("Event creation failed.");
    return { id };
  }
  tool("create_calendar_event", "act", "Create a personal event without guests.", event,
    (call, args) => create(call, args));
  tool("invite_calendar_guests", "confirm", "Create an event and send invitations to participants.",
    { ...event, participants: z.array(z.email()).min(1).max(100) },
    (call, args) => create(call, args, args.participants));
  feed("CalendarEvent", async (call, ids) => ({ items: await events(call, ids, true) }));
  return server;
}
