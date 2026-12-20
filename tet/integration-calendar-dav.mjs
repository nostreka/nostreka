// SPDX-License-Identifier: MPL-2.0
// CalDAV, CardDAV, and read-only ICS support for the built-in calendar integration.
import { createHash, randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import ICAL from "ical.js";
import { DAVClient } from "tsdav";
import { z } from "zod";
import { clip } from "./integration-jmap.mjs";

const DAY_MS = 86_400_000;
const MAX_RECURRENCES = 10_000;
const MAX_STATE_BYTES = 60_000;
const MAX_FEED_PAGE = 100;
const READ = { readOnlyHint: true };

const envName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/).max(128);
const calendarIdSchema = z.string().min(1);
const timeZoneSchema = z.string().refine(isValidIana, "Expected an IANA time zone.");
const localSchema = z.union([
  z.iso.date(),
  z.iso.datetime({ local: true, precision: 0 }).refine(value => !value.endsWith("Z")),
]);
const instantSchema = z.iso.datetime({ offset: true });
const eventInputSchema = {
  calendarId: calendarIdSchema,
  title: z.string().min(1),
  description: z.string().optional(),
  start: localSchema.describe("Local YYYY-MM-DDTHH:mm:ss or YYYY-MM-DD for an all-day event."),
  duration: z.iso.duration().describe("ISO duration, e.g. PT1H or P1D for an all-day event."),
  timeZone: timeZoneSchema.optional(),
};

const caldavSchema = z.strictObject({
  protocol: z.literal("caldav"),
  serverUrl: z.url({ protocol: /^https$/ }),
  username: z.string().trim().min(1).max(256),
  passwordEnv: envName,
  carddavUrl: z.url({ protocol: /^https$/ }).optional(),
  email: z.email().optional(),
});

const icsIdSchema = z.string().trim().min(1).max(120);
const icsNameSchema = z.string().trim().min(1).max(200);
const icsCalendarSchema = z.strictObject({
  id: icsIdSchema.optional(),
  name: icsNameSchema.optional(),
  url: z.url({ protocol: /^https$/ }),
});

const icsSchema = z.strictObject({
  protocol: z.literal("ics"),
  id: icsIdSchema.optional(),
  name: icsNameSchema.optional(),
  url: z.url({ protocol: /^https$/ }).optional(),
  urlEnv: envName.optional(),
  calendars: z.array(icsCalendarSchema).min(1).max(20).optional(),
});

class CalendarError extends Error {}
class SignIn extends CalendarError {
  constructor(message = "Sign in to the calendar again.") {
    super(message);
  }
}

export function isValidIana(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function cleanHttpsUrl(raw, label, { allowSearch = false } = {}) {
  let url;
  try { url = new URL(raw); } catch { throw new Error(`Invalid ${label}.`); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || (!allowSearch && url.search)) {
    throw new Error(`Invalid ${label}.`);
  }
  return url.href;
}

export function caldavSettings(input) {
  const result = caldavSchema.safeParse(input);
  if (!result.success) throw new Error("Invalid CalDAV settings.");
  const data = result.data;
  return {
    protocol: "caldav",
    serverUrl: cleanHttpsUrl(data.serverUrl, "CalDAV server URL"),
    username: data.username,
    passwordEnv: data.passwordEnv,
    ...(data.carddavUrl ? { carddavUrl: cleanHttpsUrl(data.carddavUrl, "CardDAV server URL") } : {}),
    ...(data.email ? { email: data.email } : {}),
  };
}

export function icsSettings(input) {
  const result = icsSchema.safeParse(input);
  if (!result.success) throw new Error("Invalid ICS settings.");
  const { id, name, url, urlEnv, calendars } = result.data;
  const sources = [url !== undefined, urlEnv !== undefined, calendars !== undefined].filter(Boolean).length;
  if (sources !== 1) throw new Error("ICS settings require exactly one of url, urlEnv, or calendars.");
  if (calendars) {
    if (id !== undefined || name !== undefined) {
      throw new Error("Top-level id and name cannot be combined with calendars.");
    }
    const seen = new Set();
    const normalized = calendars.map((item, index) => {
      const calId = item.id ?? `cal-${index + 1}`;
      if (seen.has(calId)) throw new Error("ICS calendar IDs must be distinct.");
      seen.add(calId);
      return {
        id: calId,
        ...(item.name ? { name: item.name } : {}),
        url: cleanHttpsUrl(item.url, "ICS calendar URL", { allowSearch: true }),
      };
    });
    return { protocol: "ics", calendars: normalized };
  }
  return {
    protocol: "ics",
    id: id ?? "ics",
    ...(name ? { name } : {}),
    ...(url !== undefined
      ? { url: cleanHttpsUrl(url, "ICS URL", { allowSearch: true }) }
      : { urlEnv }),
  };
}

// ---- Time zone & iCalendar helpers ----

const pad2 = n => String(n).padStart(2, "0");
const pad4 = n => String(n).padStart(4, "0");
const midnight = value => value.length === 10 ? `${value}T00:00:00` : value;

function formatDate(y, mo, d) {
  return `${pad4(y)}-${pad2(mo)}-${pad2(d)}`;
}

function formatDateTime(y, mo, d, h, mi, s) {
  return `${formatDate(y, mo, d)}T${pad2(h)}:${pad2(mi)}:${pad2(s)}`;
}

function addDays(dateStr, days) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d + days));
  return formatDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function tzOffsetMs(epochMs, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const get = type => Number(parts.find(p => p.type === type).value);
  const hour = get("hour") === 24 ? 0 : get("hour");
  return Date.UTC(get("year"), get("month") - 1, get("day"), hour, get("minute"), get("second")) - epochMs;
}

function localToEpoch(y, mo, d, h, mi, s, timeZone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const off1 = tzOffsetMs(guess, timeZone);
  const cand1 = guess - off1;
  const off2 = tzOffsetMs(cand1, timeZone);
  return off2 === off1 ? cand1 : guess - off2;
}

function localIsoToEpoch(localStr, timeZone) {
  const full = midnight(localStr);
  const [datePart, timePart] = full.split("T");
  const [y, mo, d] = datePart.split("-").map(Number);
  const [h, mi, s] = timePart.split(":").map(Number);
  return localToEpoch(y, mo, d, h, mi, s, timeZone);
}

function formatDurationSeconds(totalSeconds) {
  let rem = Math.max(0, Math.round(totalSeconds));
  const days = Math.floor(rem / 86400);
  rem -= days * 86400;
  const hours = Math.floor(rem / 3600);
  rem -= hours * 3600;
  const minutes = Math.floor(rem / 60);
  const seconds = rem - minutes * 60;
  let out = "P";
  if (days) out += `${days}D`;
  if (hours || minutes || seconds || !days) {
    out += "T";
    if (hours) out += `${hours}H`;
    if (minutes) out += `${minutes}M`;
    if (seconds || (!days && !hours && !minutes)) out += `${seconds}S`;
  }
  return out;
}

function resolveTimeZone(prop, time, vtzMap) {
  if (time.isDate) return null;
  if (time.zone === ICAL.Timezone.utcTimezone) return "UTC";
  const rawTzid = prop?.getParameter("tzid");
  const tzid = typeof rawTzid === "string" ? rawTzid.trim() : undefined;
  if (tzid) {
    if (isValidIana(tzid)) return tzid;
    const mapped = vtzMap.get(tzid);
    if (mapped && isValidIana(mapped)) return mapped;
    return tzid;
  }
  return null;
}

function icalTimeToEpoch(time, tzid, vtzZones, fallbackTimeZone) {
  if (time.isDate) {
    return localToEpoch(time.year, time.month, time.day, 0, 0, 0, fallbackTimeZone);
  }
  if (tzid === "UTC") {
    return Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
  }
  if (tzid && isValidIana(tzid)) {
    return localToEpoch(time.year, time.month, time.day, time.hour, time.minute, time.second, tzid);
  }
  const vtz = tzid ? vtzZones.get(tzid) : undefined;
  if (vtz) {
    const clone = time.clone();
    clone.zone = vtz;
    return clone.toJSDate().getTime();
  }
  return localToEpoch(time.year, time.month, time.day, time.hour, time.minute, time.second, fallbackTimeZone);
}

function extractVTimezones(vcal) {
  const zones = new Map();
  const names = new Map();
  for (const vtz of vcal.getAllSubcomponents("vtimezone")) {
    const tzid = vtz.getFirstPropertyValue("tzid");
    if (typeof tzid !== "string" || !tzid.trim()) continue;
    const clean = tzid.trim();
    try {
      zones.set(clean, new ICAL.Timezone({ component: vtz, tzid: clean }));
    } catch {
      // Ignore malformed VTIMEZONE blocks; IANA resolution still works.
    }
    const xLic = vtz.getFirstPropertyValue("x-lic-location");
    if (typeof xLic === "string" && isValidIana(xLic.trim())) {
      names.set(clean, xLic.trim());
    }
  }
  return { zones, names };
}

function formatEventOutput({ uid, occurrenceId, calendarId, item, startTime, endTime, tzid, startMs, endMs, recurring, summaryOnly }) {
  const allDay = !!startTime.isDate;
  let start;
  let duration;
  if (allDay) {
    start = formatDate(startTime.year, startTime.month, startTime.day);
    const days = endTime?.isDate
      ? Math.max(1, Math.round((Date.UTC(endTime.year, endTime.month - 1, endTime.day)
        - Date.UTC(startTime.year, startTime.month - 1, startTime.day)) / DAY_MS))
      : 1;
    duration = `P${days}D`;
  } else {
    start = formatDateTime(startTime.year, startTime.month, startTime.day, startTime.hour, startTime.minute, startTime.second);
    const durProp = item.component.getFirstPropertyValue("duration");
    if (durProp && typeof durProp.toSeconds === "function") {
      duration = formatDurationSeconds(durProp.toSeconds());
    } else {
      duration = formatDurationSeconds(Math.max(0, (endMs - startMs) / 1000));
    }
  }
  const id = occurrenceId ? `${uid}#${occurrenceId}` : uid;
  const status = item.component.getFirstPropertyValue("status");
  const location = item.location ? clip(String(item.location), 300) : undefined;
  const description = item.description ? clip(String(item.description), 2000) : undefined;
  const title = clip(item.summary ? String(item.summary) : "", 300);
  const untrusted = summaryOnly ? ["title"] : ["title", ...(description ? ["description"] : []), ...(location ? ["location"] : [])];
  return {
    id,
    uid,
    calendarId,
    title,
    start,
    allDay,
    timeZone: allDay ? null : tzid,
    duration,
    ...(typeof status === "string" && status ? { status: status.toLowerCase() } : {}),
    ...(recurring ? { recurring: true } : {}),
    ...(!summaryOnly && description ? { description } : {}),
    ...(!summaryOnly && location ? { location } : {}),
    untrusted,
  };
}

function parseCalendarName(icsText) {
  try {
    const comp = new ICAL.Component(ICAL.parse(icsText));
    const name = comp.getFirstPropertyValue("x-wr-calname");
    return typeof name === "string" && name.trim() ? name.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function expandIcsEvents(icsText, { calendarId, from, to, timeZone }) {
  let jcal;
  try {
    jcal = ICAL.parse(icsText);
  } catch {
    return [];
  }
  const vcal = new ICAL.Component(jcal);
  const { zones: vtzZones, names: vtzNames } = extractVTimezones(vcal);
  const fromLocal = midnight(from);
  const toLocal = midnight(to);
  const fromMs = localIsoToEpoch(fromLocal, timeZone);
  const toMs = localIsoToEpoch(toLocal, timeZone);

  const masters = new Map();
  const exceptionsByUid = new Map();
  const standalone = [];

  for (const vevent of vcal.getAllSubcomponents("vevent")) {
    const ev = new ICAL.Event(vevent);
    if (!ev.startDate) continue;
    const uid = ev.uid || randomUUID();
    if (ev.isRecurrenceException()) {
      if (!exceptionsByUid.has(uid)) exceptionsByUid.set(uid, []);
      exceptionsByUid.get(uid).push(ev);
    } else if (ev.isRecurring()) {
      masters.set(uid, ev);
    } else {
      standalone.push({ uid, ev });
    }
  }

  for (const [uid, list] of exceptionsByUid) {
    const master = masters.get(uid);
    if (master) {
      for (const exc of list) master.relateException(exc);
    } else {
      for (const exc of list) standalone.push({ uid, ev: exc });
    }
  }

  const results = [];

  function checkAndPush(uid, occurrenceId, item, startTime, endTime, recurring) {
    const dtstartProp = item.component.getFirstProperty("dtstart");
    const dtendProp = item.component.getFirstProperty("dtend");
    const startTz = resolveTimeZone(dtstartProp, startTime, vtzNames);
    const endTz = endTime ? resolveTimeZone(dtendProp ?? dtstartProp, endTime, vtzNames) : startTz;

    let overlaps = false;
    let startMs;
    let endMs;
    if (startTime.isDate) {
      const startDate = formatDate(startTime.year, startTime.month, startTime.day);
      const endDate = endTime?.isDate
        ? formatDate(endTime.year, endTime.month, endTime.day)
        : addDays(startDate, 1);
      overlaps = `${startDate}T00:00:00` < toLocal && `${endDate}T00:00:00` > fromLocal;
      startMs = localToEpoch(startTime.year, startTime.month, startTime.day, 0, 0, 0, timeZone);
      endMs = localToEpoch(
        Number(endDate.slice(0, 4)),
        Number(endDate.slice(5, 7)),
        Number(endDate.slice(8, 10)),
        0, 0, 0, timeZone,
      );
    } else {
      startMs = icalTimeToEpoch(startTime, startTz, vtzZones, timeZone);
      if (endTime) {
        endMs = icalTimeToEpoch(endTime, endTz, vtzZones, timeZone);
      } else {
        const dur = item.duration;
        endMs = dur ? startMs + dur.toSeconds() * 1000 : startMs;
      }
      overlaps = endMs > startMs ? (startMs < toMs && endMs > fromMs) : (startMs >= fromMs && startMs < toMs);
    }

    if (!overlaps) return;
    results.push({
      sortMs: startMs,
      event: formatEventOutput({
        uid, occurrenceId, calendarId, item, startTime, endTime,
        tzid: startTz, startMs, endMs, recurring, summaryOnly: false,
      }),
    });
  }

  for (const { uid, ev } of standalone) {
    const recId = ev.recurrenceId ? ev.recurrenceId.toString() : undefined;
    checkAndPush(uid, recId, ev, ev.startDate, ev.endDate, false);
  }

  for (const [uid, master] of masters) {
    const emittedExceptions = new Set();
    const iter = master.iterator();
    let count = 0;
    let next;
    while ((next = iter.next()) && count < MAX_RECURRENCES) {
      count += 1;
      const details = master.getOccurrenceDetails(next);
      const item = details.item;
      const isOverride = item !== master;
      const recKey = details.recurrenceId.toString();
      if (isOverride) emittedExceptions.add(recKey);

      const masterTz = resolveTimeZone(master.component.getFirstProperty("dtstart"), next, vtzNames);
      const occMs = icalTimeToEpoch(next, masterTz, vtzZones, timeZone);
      // Stop once unshifted occurrences are well past the interval end.
      if (!isOverride && occMs > toMs + 2 * DAY_MS) break;

      const status = item.component.getFirstPropertyValue("status");
      if (typeof status === "string" && status.toUpperCase() === "CANCELLED") continue;
      checkAndPush(uid, recKey, item, details.startDate, details.endDate, true);
    }

    // Include any moved exception whose original recurrenceId fell outside the iterated range.
    for (const exc of exceptionsByUid.get(uid) ?? []) {
      const recKey = exc.recurrenceId?.toString();
      if (recKey && emittedExceptions.has(recKey)) continue;
      const status = exc.component.getFirstPropertyValue("status");
      if (typeof status === "string" && status.toUpperCase() === "CANCELLED") continue;
      checkAndPush(uid, recKey, exc, exc.startDate, exc.endDate, true);
    }
  }

  return results;
}

function summarizeIcsObjects(icsText, calendarId, fallbackId) {
  let jcal;
  try {
    jcal = ICAL.parse(icsText);
  } catch {
    return [];
  }
  const vcal = new ICAL.Component(jcal);
  const { names: vtzNames } = extractVTimezones(vcal);
  const summaries = [];
  for (const vevent of vcal.getAllSubcomponents("vevent")) {
    const ev = new ICAL.Event(vevent);
    if (!ev.startDate) continue;
    const uid = ev.uid || fallbackId || randomUUID();
    const recId = ev.recurrenceId ? ev.recurrenceId.toString() : undefined;
    const key = recId ? `${calendarId}:${uid}#${recId}` : `${calendarId}:${uid}`;
    const dtstartProp = vevent.getFirstProperty("dtstart");
    const tzid = resolveTimeZone(dtstartProp, ev.startDate, vtzNames);
    const start = ev.startDate.isDate
      ? formatDate(ev.startDate.year, ev.startDate.month, ev.startDate.day)
      : formatDateTime(ev.startDate.year, ev.startDate.month, ev.startDate.day,
        ev.startDate.hour, ev.startDate.minute, ev.startDate.second);
    const end = ev.endDate
      ? (ev.endDate.isDate
        ? formatDate(ev.endDate.year, ev.endDate.month, ev.endDate.day)
        : formatDateTime(ev.endDate.year, ev.endDate.month, ev.endDate.day,
          ev.endDate.hour, ev.endDate.minute, ev.endDate.second))
      : undefined;
    const status = vevent.getFirstPropertyValue("status");
    const sequence = vevent.getFirstPropertyValue("sequence");
    const lastMod = vevent.getFirstPropertyValue("last-modified")?.toString();
    const rrule = vevent.getFirstPropertyValue("rrule")?.toString();
    const title = clip(ev.summary ? String(ev.summary) : "", 300);
    const version = createHash("sha256").update(JSON.stringify([
      uid, recId ?? "", title, start, end ?? "", tzid ?? "",
      status ?? "", sequence ?? "", lastMod ?? "", rrule ?? "",
      ev.location ?? "", ev.description ?? "",
    ])).digest("base64url").slice(0, 24);
    summaries.push({
      key,
      version,
      data: {
        id: recId ? `${uid}#${recId}` : uid,
        uid,
        calendarId,
        title,
        start,
        allDay: !!ev.startDate.isDate,
        timeZone: ev.startDate.isDate ? null : tzid,
        ...(typeof status === "string" && status ? { status: status.toLowerCase() } : {}),
        untrusted: ["title"],
      },
    });
  }
  return summaries;
}

function buildIcalEvent({ uid, title, description, start, duration, timeZone, nowMs, organizer, participants }) {
  const allDay = start.length === 10;
  if (allDay && !/^P[1-9]\d*D$/.test(duration)) {
    throw new CalendarError("Use whole days for all-day events.");
  }
  const vcal = new ICAL.Component(["vcalendar", [], []]);
  vcal.updatePropertyWithValue("version", "2.0");
  vcal.updatePropertyWithValue("prodid", "-//Nostreka//Tet Calendar//EN");

  const vevent = new ICAL.Component("vevent");
  vevent.updatePropertyWithValue("uid", uid);
  vevent.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(nowMs), true));
  vevent.updatePropertyWithValue("summary", title);
  if (description) vevent.updatePropertyWithValue("description", description);

  if (allDay) {
    const days = Number(duration.slice(1, -1));
    const endDate = addDays(start, days);
    vevent.updatePropertyWithValue("dtstart", ICAL.Time.fromDateString(start));
    vevent.updatePropertyWithValue("dtend", ICAL.Time.fromDateString(endDate));
  } else {
    const dtstart = new ICAL.Property("dtstart");
    dtstart.setParameter("tzid", timeZone);
    dtstart.setValue(ICAL.Time.fromDateTimeString(start));
    vevent.addProperty(dtstart);
    vevent.updatePropertyWithValue("duration", ICAL.Duration.fromString(duration));
  }

  if (participants?.length) {
    if (!organizer) throw new CalendarError("No organizer address.");
    const orgProp = new ICAL.Property("organizer");
    orgProp.setValue(organizer.startsWith("mailto:") ? organizer : `mailto:${organizer}`);
    vevent.addProperty(orgProp);
    for (const email of participants) {
      const att = new ICAL.Property("attendee");
      att.setParameter("role", "REQ-PARTICIPANT");
      att.setParameter("partstat", "NEEDS-ACTION");
      att.setParameter("rsvp", "TRUE");
      att.setValue(`mailto:${email}`);
      vevent.addProperty(att);
    }
  }

  vcal.addSubcomponent(vevent);
  return vcal.toString();
}

// ---- vCard parsing ----

const fold = value => String(value ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ł/g, "l");

function parseVCard(vcardText, addressBookId, fallbackUrl) {
  let jcard;
  try {
    jcard = ICAL.parse(vcardText);
  } catch {
    return null;
  }
  const comp = new ICAL.Component(jcard);
  const uid = comp.getFirstPropertyValue("uid") || fallbackUrl;
  const fn = comp.getFirstPropertyValue("fn");
  const emails = comp.getAllProperties("email")
    .map(p => String(p.getFirstValue() ?? "").trim())
    .filter(Boolean)
    .slice(0, 10);
  const phones = comp.getAllProperties("tel")
    .map(p => String(p.getFirstValue() ?? "").trim())
    .filter(Boolean)
    .slice(0, 10);
  const rawOrg = comp.getFirstPropertyValue("org");
  const organization = Array.isArray(rawOrg)
    ? rawOrg.filter(Boolean).join(" / ").trim()
    : typeof rawOrg === "string" ? rawOrg.trim() : undefined;
  const bday = comp.getFirstPropertyValue("bday");
  const birthday = bday ? String(bday).slice(0, 32) : undefined;
  const noteRaw = comp.getFirstPropertyValue("note");
  const note = typeof noteRaw === "string" && noteRaw.trim() ? clip(noteRaw.trim(), 500) : undefined;
  const name = clip(typeof fn === "string" && fn.trim() ? fn.trim() : (emails[0] ?? String(uid)), 200);
  const untrusted = ["name"];
  if (emails.length) untrusted.push("emails");
  if (phones.length) untrusted.push("phones");
  if (organization) untrusted.push("organization");
  if (note) untrusted.push("note");
  return {
    id: String(uid),
    addressBookId,
    name,
    ...(emails.length ? { emails } : {}),
    ...(phones.length ? { phones } : {}),
    ...(organization ? { organization: clip(organization, 200) } : {}),
    ...(birthday ? { birthday } : {}),
    ...(note ? { note } : {}),
    untrusted,
  };
}

// ---- Shared tool & feed helpers ----

function okResult(data) {
  const text = JSON.stringify(data);
  return { content: [{ type: "text", text }], structuredContent: JSON.parse(text) };
}

function errorResult(error) {
  const text = error instanceof CalendarError ? error.message : "Calendar operation failed.";
  return {
    isError: true,
    content: [{ type: "text", text }],
    ...(error instanceof SignIn ? { _meta: { "nostreka/status": "needs_sign_in" } } : {}),
  };
}

function registerTool(server, name, access, description, inputSchema, handler) {
  server.registerTool(name, {
    description,
    inputSchema,
    ...(access === "read" ? { annotations: READ } : { _meta: { "nostreka/class": access } }),
  }, async args => {
    try {
      return okResult(await handler(args));
    } catch (error) {
      return errorResult(error);
    }
  });
}

function pruneEvents(state) {
  while (state.events.length > 0 && Buffer.byteLength(JSON.stringify(state)) > MAX_STATE_BYTES) {
    state.events.shift();
  }
}

function readWindowedChanges(events, { since, asOf, cursor }) {
  const sinceMs = Date.parse(since);
  const asOfMs = Date.parse(asOf);
  const offset = cursor === undefined ? 0 : Number.parseInt(cursor, 10);
  if (!Number.isInteger(offset) || offset < 0) throw new CalendarError("Invalid change feed cursor.");
  const matched = events.filter(event =>
    sinceMs === asOfMs ? event.at === asOfMs : event.at > sinceMs && event.at <= asOfMs);
  const slice = matched.slice(offset, offset + MAX_FEED_PAGE);
  const nextOffset = offset + slice.length;
  return {
    records: slice.map(({ id, version, available, data }) => ({ id, version, available, data })),
    ...(nextOffset < matched.length ? { nextCursor: String(nextOffset) } : {}),
  };
}

// ---- Guarded fetch ----

function davFetch(ctx, baseUrl) {
  const origin = new URL(baseUrl).origin;
  return async function guarded(input, init = {}, redirects = 0) {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, baseUrl);
    if (url.origin !== origin || url.username || url.password) {
      throw new CalendarError("Unexpected DAV origin.");
    }
    const response = await ctx.fetch(url.href, { ...init, redirect: "manual" });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel?.().catch(() => {});
      throw new SignIn("Sign in to CalDAV again.");
    }
    const location = response.headers.get("location");
    if (location && response.status >= 300 && response.status < 400 && redirects < 3) {
      await response.body?.cancel?.().catch(() => {});
      return guarded(new URL(location, url).href, init, redirects + 1);
    }
    return response;
  };
}

async function fetchIcs(ctx, targetUrl, headers = {}, redirects = 0) {
  let url;
  try { url = new URL(targetUrl); } catch { throw new CalendarError("Invalid ICS URL."); }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new CalendarError("ICS URL must use HTTPS without embedded credentials.");
  }
  const response = await ctx.fetch(url.href, {
    method: "GET",
    headers: { Accept: "text/calendar, text/plain;q=0.9, */*;q=0.1", ...headers },
    redirect: "manual",
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel?.().catch(() => {});
    throw new SignIn("Sign in to the ICS calendar again.");
  }
  const location = response.headers.get("location");
  if (location && response.status >= 300 && response.status < 400 && redirects < 3) {
    await response.body?.cancel?.().catch(() => {});
    return fetchIcs(ctx, new URL(location, url).href, headers, redirects + 1);
  }
  if (response.status === 304) return { notModified: true };
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new CalendarError(`ICS request failed with HTTP ${response.status}.`);
  }
  return {
    notModified: false,
    text: await response.text(),
    etag: response.headers.get("etag") ?? undefined,
    lastModified: response.headers.get("last-modified") ?? undefined,
  };
}

// ---- CalDAV / CardDAV server ----

export function createCaldavServer(config, ctx) {
  const server = new McpServer({ name: "calendar", version: "1" });
  const stateKey = "caldav.changes";

  async function connectDav(accountType) {
    const password = ctx.secret("passwordEnv");
    if (!password) throw new SignIn("Sign in to CalDAV again.");
    const serverUrl = accountType === "carddav" ? (config.carddavUrl ?? config.serverUrl) : config.serverUrl;
    const client = new DAVClient({
      serverUrl,
      credentials: { username: config.username, password },
      authMethod: "Basic",
      defaultAccountType: accountType,
      fetch: davFetch(ctx, serverUrl),
    });
    await client.login();
    return client;
  }

  function formatCalendar(cal) {
    const name = typeof cal.displayName === "string"
      ? cal.displayName
      : (cal.displayName?._text ?? cal.url);
    return {
      id: cal.url,
      name: clip(String(name), 200),
      ...(cal.timezone ? { timeZone: cal.timezone } : {}),
      ...(typeof cal.description === "string" && cal.description ? { description: clip(cal.description, 500) } : {}),
      ...(cal.calendarColor ? { color: String(cal.calendarColor) } : {}),
    };
  }

  registerTool(server, "list_calendars", "read", "List CalDAV calendars, time zones and metadata.", {
    offset: z.number().int().nonnegative().default(0),
  }, async ({ offset }) => {
    const client = await connectDav("caldav");
    const raw = await client.fetchCalendars();
    const list = raw.map(formatCalendar);
    return {
      calendars: list.slice(offset, offset + 50),
      untrusted: ["calendars"],
      ...(offset + 50 < list.length ? { nextOffset: offset + 50 } : {}),
    };
  });

  registerTool(server, "list_calendar_events", "read",
    "List CalDAV events overlapping a local date or time interval, including recurrences.", {
      from: localSchema,
      to: localSchema,
      calendarId: calendarIdSchema.optional(),
      timeZone: timeZoneSchema.optional(),
      offset: z.number().int().nonnegative().default(0),
    }, async ({ from, to, calendarId, timeZone = ctx.timeZone, offset }) => {
      if (midnight(from) >= midnight(to)) throw new CalendarError("Expected an increasing interval.");
      const client = await connectDav("caldav");
      const calendars = await client.fetchCalendars();
      const selected = calendarId ? calendars.filter(cal => cal.url === calendarId) : calendars;
      if (calendarId && !selected.length) throw new CalendarError("Calendar not found.");

      const fromMs = localIsoToEpoch(from, timeZone);
      const toMs = localIsoToEpoch(to, timeZone);
      const timeRange = {
        start: new Date(fromMs - DAY_MS).toISOString(),
        end: new Date(toMs + DAY_MS).toISOString(),
      };

      const expanded = [];
      for (const cal of selected) {
        const objects = await client.fetchCalendarObjects({ calendar: cal, timeRange });
        for (const obj of objects) {
          if (typeof obj.data !== "string") continue;
          expanded.push(...expandIcsEvents(obj.data, { calendarId: cal.url, from, to, timeZone }));
        }
      }
      expanded.sort((a, b) => a.sortMs - b.sortMs || a.event.id.localeCompare(b.event.id));
      const all = expanded.map(row => row.event);
      const page = all.slice(offset, offset + 20);
      return {
        events: page,
        timeZone,
        total: all.length,
        ...(page.length && offset + page.length < all.length ? { nextOffset: offset + page.length } : {}),
      };
    });

  async function createEvent({ calendarId, title, start, duration, description, timeZone = ctx.timeZone }, participants) {
    const client = await connectDav("caldav");
    const calendars = await client.fetchCalendars();
    const calendar = calendars.find(cal => cal.url === calendarId);
    if (!calendar) throw new CalendarError("Calendar not found.");
    let organizer;
    if (participants?.length) {
      let addresses = [];
      try {
        addresses = await client.fetchCalendarUserAddresses({ account: client.account });
      } catch (error) {
        if (error instanceof SignIn) throw error;
      }
      organizer = addresses.find(addr => typeof addr === "string" && addr.startsWith("mailto:"))
        ?? (config.email ? `mailto:${config.email}` : undefined)
        ?? (config.username.includes("@") ? `mailto:${config.username}` : undefined);
      if (!organizer) throw new CalendarError("No organizer address.");
    }
    const uid = randomUUID();
    const iCalString = buildIcalEvent({
      uid, title, description, start, duration, timeZone, nowMs: ctx.now(), organizer, participants,
    });
    const response = await client.createCalendarObject({
      calendar,
      filename: `${uid}.ics`,
      iCalString,
    });
    if (!response.ok) throw new CalendarError(`Event creation failed with HTTP ${response.status}.`);
    return { id: uid };
  }

  registerTool(server, "create_calendar_event", "act", "Create a personal event without guests.",
    eventInputSchema, args => createEvent(args));

  registerTool(server, "invite_calendar_guests", "confirm", "Create an event and send invitations to participants.",
    { ...eventInputSchema, participants: z.array(z.email()).min(1).max(100) },
    args => createEvent(args, args.participants));

  async function loadContacts(addressBookId) {
    const client = await connectDav("carddav");
    const books = await client.fetchAddressBooks();
    const selected = addressBookId ? books.filter(book => book.url === addressBookId) : books;
    if (addressBookId && !selected.length) throw new CalendarError("Address book not found.");
    const contacts = [];
    for (const book of selected) {
      const vcards = await client.fetchVCards({ addressBook: book });
      for (const card of vcards) {
        if (typeof card.data !== "string") continue;
        const parsed = parseVCard(card.data, book.url, card.url);
        if (parsed) contacts.push(parsed);
      }
    }
    contacts.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return contacts;
  }

  registerTool(server, "list_contacts", "read", "List contacts from CardDAV address books.", {
    addressBookId: calendarIdSchema.optional(),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(50).default(50),
  }, async ({ addressBookId, offset, limit }) => {
    const all = await loadContacts(addressBookId);
    const page = all.slice(offset, offset + limit);
    return {
      contacts: page,
      total: all.length,
      ...(offset + page.length < all.length ? { nextOffset: offset + page.length } : {}),
    };
  });

  registerTool(server, "search_contacts", "read", "Search contacts in CardDAV address books by name, email, phone or organization.", {
    query: z.string().trim().min(1).max(120),
    addressBookId: calendarIdSchema.optional(),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(50).default(50),
  }, async ({ query, addressBookId, offset, limit }) => {
    const words = fold(query).split(/\s+/).filter(Boolean);
    const all = await loadContacts(addressBookId);
    const matched = all.filter(contact => {
      const haystack = fold([
        contact.name,
        ...(contact.emails ?? []),
        ...(contact.phones ?? []),
        contact.organization ?? "",
      ].join(" "));
      return words.every(word => haystack.includes(word));
    });
    const page = matched.slice(offset, offset + limit);
    return {
      contacts: page,
      total: matched.length,
      ...(offset + page.length < matched.length ? { nextOffset: offset + page.length } : {}),
    };
  });

  registerTool(server, "change_token", "read", "Read the current CalDAV change token.", {}, async () => {
    const client = await connectDav("caldav");
    const calendars = await client.fetchCalendars();
    const prev = ctx.state.get(stateKey);
    const initial = !prev;
    const state = prev
      ? { seq: prev.seq ?? 0, calendars: { ...(prev.calendars ?? {}) }, events: [...(prev.events ?? [])] }
      : { seq: 0, calendars: {}, events: [] };
    const now = ctx.now();
    const seenUrls = new Set();
    let changed = false;

    for (const cal of calendars) {
      seenUrls.add(cal.url);
      const token = cal.syncToken ?? cal.ctag ?? null;
      const prevCal = state.calendars[cal.url];
      if (!initial && prevCal && token && prevCal.token === token) continue;

      const objects = await client.fetchCalendarObjects({ calendar: cal });
      const nextObjects = {};
      for (const obj of objects) {
        if (typeof obj.data !== "string") continue;
        const summaries = summarizeIcsObjects(obj.data, cal.url, obj.url);
        for (const item of summaries) {
          const version = obj.etag ? `${obj.etag}:${item.version}` : item.version;
          nextObjects[item.key] = { version };
          if (!initial) {
            const old = prevCal?.objects?.[item.key];
            if (!old || old.version !== version) {
              state.events.push({ at: now, id: item.key, version, available: true, data: item.data });
              changed = true;
            }
          }
        }
      }
      if (!initial && prevCal?.objects) {
        for (const [key, old] of Object.entries(prevCal.objects)) {
          if (nextObjects[key]) continue;
          state.events.push({ at: now, id: key, version: `${old.version}:deleted`, available: false, data: null });
          changed = true;
        }
      }
      state.calendars[cal.url] = { token, objects: nextObjects };
    }

    for (const [calUrl, prevCal] of Object.entries(state.calendars)) {
      if (seenUrls.has(calUrl)) continue;
      if (!initial && prevCal?.objects) {
        for (const [key, old] of Object.entries(prevCal.objects)) {
          state.events.push({ at: now, id: key, version: `${old.version}:deleted`, available: false, data: null });
          changed = true;
        }
      }
      delete state.calendars[calUrl];
    }

    if (changed) state.seq += 1;
    pruneEvents(state);
    if (initial || changed) ctx.state.set(stateKey, state);

    const fingerprint = calendars
      .map(cal => [cal.url, cal.syncToken ?? cal.ctag ?? ""])
      .sort((a, b) => a[0].localeCompare(b[0]));
    const digest = createHash("sha256").update(JSON.stringify([state.seq, fingerprint])).digest("base64url").slice(0, 32);
    return { token: `caldav:${state.seq}:${digest}` };
  });

  registerTool(server, "read_changes", "read", "Read one page of CalDAV changes in the observation window.", {
    since: instantSchema,
    asOf: instantSchema,
    cursor: z.string().min(1).max(500).optional(),
  }, async ({ since, asOf, cursor }) => {
    const state = ctx.state.get(stateKey);
    return readWindowedChanges(state?.events ?? [], { since, asOf, cursor });
  });

  return server;
}

// ---- Read-only ICS server ----

export function createIcsServer(config, ctx) {
  const server = new McpServer({ name: "calendar", version: "1" });
  const stateKey = "ics.changes";

  function resolveFeeds() {
    if (config.calendars) return config.calendars.map(cal => ({ ...cal, secret: false }));
    if (config.urlEnv) {
      const secretUrl = ctx.secret("urlEnv");
      if (!secretUrl) throw new SignIn("ICS calendar URL secret is not configured.");
      return [{ id: config.id, name: config.name, url: secretUrl, secret: true }];
    }
    return [{ id: config.id, name: config.name, url: config.url, secret: false }];
  }

  registerTool(server, "list_calendars", "read", "List configured read-only ICS calendars.", {
    offset: z.number().int().nonnegative().default(0),
  }, async ({ offset }) => {
    const feeds = resolveFeeds();
    const list = [];
    for (const feed of feeds) {
      let name = feed.name;
      if (!name) {
        const fetched = await fetchIcs(ctx, feed.url);
        name = parseCalendarName(fetched.text) ?? feed.id;
      }
      list.push({ id: feed.id, name: clip(name, 200), readOnly: true });
    }
    return {
      calendars: list.slice(offset, offset + 50),
      untrusted: ["calendars"],
      ...(offset + 50 < list.length ? { nextOffset: offset + 50 } : {}),
    };
  });

  registerTool(server, "list_calendar_events", "read",
    "List events from read-only ICS calendars overlapping a local date or time interval, including recurrences.", {
      from: localSchema,
      to: localSchema,
      calendarId: calendarIdSchema.optional(),
      timeZone: timeZoneSchema.optional(),
      offset: z.number().int().nonnegative().default(0),
    }, async ({ from, to, calendarId, timeZone = ctx.timeZone, offset }) => {
      if (midnight(from) >= midnight(to)) throw new CalendarError("Expected an increasing interval.");
      const feeds = resolveFeeds();
      const selected = calendarId ? feeds.filter(feed => feed.id === calendarId) : feeds;
      if (calendarId && !selected.length) throw new CalendarError("Calendar not found.");

      const expanded = [];
      for (const feed of selected) {
        const fetched = await fetchIcs(ctx, feed.url);
        expanded.push(...expandIcsEvents(fetched.text, { calendarId: feed.id, from, to, timeZone }));
      }
      expanded.sort((a, b) => a.sortMs - b.sortMs || a.event.id.localeCompare(b.event.id));
      const all = expanded.map(row => row.event);
      const page = all.slice(offset, offset + 20);
      return {
        events: page,
        timeZone,
        total: all.length,
        ...(page.length && offset + page.length < all.length ? { nextOffset: offset + page.length } : {}),
      };
    });

  registerTool(server, "change_token", "read", "Read the current ICS calendar change token.", {}, async () => {
    const feeds = resolveFeeds();
    const prev = ctx.state.get(stateKey);
    const initial = !prev;
    const state = prev
      ? { seq: prev.seq ?? 0, feeds: { ...(prev.feeds ?? {}) }, events: [...(prev.events ?? [])] }
      : { seq: 0, feeds: {}, events: [] };
    const now = ctx.now();
    const seenIds = new Set();
    let changed = false;

    for (const feed of feeds) {
      seenIds.add(feed.id);
      const prevFeed = state.feeds[feed.id];
      const condHeaders = {};
      if (!initial && prevFeed?.etag) condHeaders["If-None-Match"] = prevFeed.etag;
      if (!initial && prevFeed?.lastModified) condHeaders["If-Modified-Since"] = prevFeed.lastModified;

      const fetched = await fetchIcs(ctx, feed.url, condHeaders);
      if (fetched.notModified) continue;

      const summaries = summarizeIcsObjects(fetched.text, feed.id);
      const nextActive = {};
      for (const item of summaries) {
        nextActive[item.key] = { version: item.version };
        if (!initial) {
          const old = prevFeed?.active?.[item.key];
          if (!old || old.version !== item.version) {
            state.events.push({ at: now, id: item.key, version: item.version, available: true, data: item.data });
            changed = true;
          }
        }
      }
      if (!initial && prevFeed?.active) {
        for (const [key, old] of Object.entries(prevFeed.active)) {
          if (nextActive[key]) continue;
          state.events.push({ at: now, id: key, version: `${old.version}:removed`, available: false, data: null });
          changed = true;
        }
      }
      state.feeds[feed.id] = {
        ...(fetched.etag ? { etag: fetched.etag } : {}),
        ...(fetched.lastModified ? { lastModified: fetched.lastModified } : {}),
        active: nextActive,
      };
    }

    for (const [feedId, prevFeed] of Object.entries(state.feeds)) {
      if (seenIds.has(feedId)) continue;
      if (!initial && prevFeed?.active) {
        for (const [key, old] of Object.entries(prevFeed.active)) {
          state.events.push({ at: now, id: key, version: `${old.version}:removed`, available: false, data: null });
          changed = true;
        }
      }
      delete state.feeds[feedId];
    }

    if (changed) state.seq += 1;
    pruneEvents(state);
    if (initial || changed) ctx.state.set(stateKey, state);

    const digest = createHash("sha256")
      .update(JSON.stringify([state.seq, feeds.map(f => f.id).sort()]))
      .digest("base64url")
      .slice(0, 32);
    return { token: `ics:${state.seq}:${digest}` };
  });

  registerTool(server, "read_changes", "read", "Read one page of ICS calendar changes in the observation window.", {
    since: instantSchema,
    asOf: instantSchema,
    cursor: z.string().min(1).max(500).optional(),
  }, async ({ since, asOf, cursor }) => {
    const state = ctx.state.get(stateKey);
    return readWindowedChanges(state?.events ?? [], { since, asOf, cursor });
  });

  return server;
}
