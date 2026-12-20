// SPDX-License-Identifier: MPL-2.0
// Built-in Home Assistant integration: the person's own non-admin Home Assistant user, over its REST API.
// Ported from the Home Assistant bank of the old Tet (nostreka-dot src/providers/home-assistant).
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export const kind = "home-assistant";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OUTAGE_MS = 15 * 60_000; // Unavailability shorter than this is a blip, not an alarm.
const SEARCH_RESULTS = 50;
const HISTORY_POINTS = 500;
const PAGE = 100;
const FEED_CHUNK = 6 * HOUR;
const MAX_ATTRIBUTES = 8_000;

const entityId = z.string().regex(/^[a-z0-9_]+\.[a-z0-9_]+$/).max(160);
const slug = z.string().regex(/^[a-z0-9_]+$/).max(60);
const instant = z.iso.datetime({ offset: true });
const entityState = z.object({
  entity_id: z.string(),
  state: z.string(),
  last_changed: instant,
  last_reported: instant.optional(),
  attributes: z.record(z.string(), z.unknown()),
});
// With minimal_response only the first row of a series carries entity_id and attributes.
const historyRow = z.object({
  entity_id: z.string().optional(),
  state: z.string(),
  last_changed: instant,
  attributes: z.record(z.string(), z.unknown()).optional(),
});
const history = z.array(z.array(historyRow));

// Services in these domains open the house, run code paths of their own or cannot be undone.
const GUARDED_DOMAINS = new Set(["alarm_control_panel", "automation", "button", "camera", "input_button", "lock",
  "notify", "script", "siren", "update"]);
const ACCESS_COVERS = new Set(["door", "garage", "gate"]);
// These run arbitrary commands on the Home Assistant host and are never callable.
const BLOCKED_DOMAINS = new Set(["command_line", "hassio", "pyscript", "python_script", "rest_command", "shell_command"]);
const TARGET_KEYS = ["entity_id", "area_id", "device_id", "floor_id", "label_id"];

const ACCESS_CLASSES = new Set(["door", "garage", "garage_door", "gate", "lock", "opening", "window"]);
const SECURITY_CLASSES = new Set(["carbon_monoxide", "gas", "moisture", "safety", "smoke", "tamper"]);
const PRESENCE_CLASSES = new Set(["occupancy", "presence"]);

const READ = { readOnlyHint: true, openWorldHint: false };

// ---- Settings ----

const settingsShape = z.strictObject({
  url: z.string().max(300),
  tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(120),
  guarded: z.array(entityId).max(64).optional(),
  observed: z.array(entityId).max(64).optional(),
  weather: z.strictObject({
    forecast: z.string().regex(/^weather\.[a-z0-9_]+$/).max(160),
    temperature: z.string().regex(/^sensor\.[a-z0-9_]+$/).max(160).optional(),
    humidity: z.string().regex(/^sensor\.[a-z0-9_]+$/).max(160).optional(),
  }).optional(),
});

function privateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(host) === 6) return /^f[cd]/.test(host);
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(local|lan|internal|home\.arpa)$/.test(host);
}

export function settings(input) {
  const parsed = settingsShape.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "settings";
    throw new Error(`Home Assistant settings are invalid at ${field}.`);
  }
  const { url, ...rest } = parsed.data;
  let endpoint;
  try { endpoint = new URL(url); } catch { throw new Error("Home Assistant url must be an absolute URL."); }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/"
    || !(endpoint.protocol === "https:" || (endpoint.protocol === "http:" && privateHost(endpoint.hostname)))) {
    throw new Error("Home Assistant url must be an HTTPS origin, or an HTTP origin on a private LAN host.");
  }
  return { url: endpoint.origin, ...rest };
}

// ---- Results ----

class Refusal extends Error {}
class Upstream extends Error {
  constructor(status) {
    super(status ? `Home Assistant returned HTTP ${status}.` : "The Home Assistant token is not configured.");
    this.status = status;
  }
}

const result = data => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });

function failure(error) {
  const signIn = error instanceof Upstream && (error.status === 401 || error.status === 403 || error.status === 0);
  const text = error instanceof Refusal || error instanceof Upstream ? error.message
    : error instanceof z.ZodError || error instanceof SyntaxError ? "Home Assistant returned an invalid response."
      : ["TimeoutError", "AbortError"].includes(error?.name) ? "The Home Assistant request timed out."
        : "The Home Assistant request failed.";
  return { isError: true, content: [{ type: "text", text }],
    ...(signIn ? { _meta: { "nostreka/status": "needs_sign_in" } } : {}) };
}

const iso = ms => new Date(ms).toISOString();
const fold = value => value.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ł/g, "l");
const name = attributes => typeof attributes?.friendly_name === "string" ? attributes.friendly_name : undefined;

export function alarmClass(id, state, deviceClass, guarded) {
  const domain = id.split(".")[0];
  const kind = typeof deviceClass === "string" ? deviceClass : "";
  if (state === "unavailable") return "unavailability";
  if (state === "unknown") return undefined;
  if (domain === "alarm_control_panel" || (domain === "binary_sensor" && SECURITY_CLASSES.has(kind))) return "security";
  if (domain === "lock" || guarded.has(id) || ((domain === "cover" || domain === "binary_sensor") && ACCESS_CLASSES.has(kind))) {
    return "access";
  }
  if (domain === "person" || domain === "device_tracker" || (domain === "binary_sensor" && PRESENCE_CLASSES.has(kind))) {
    return "presence";
  }
  return undefined;
}

// Local wall-clock time with its offset, for forecast hours and sensor readings.
function localClock(timeZone) {
  const format = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "longOffset" });
  return value => {
    const p = Object.fromEntries(format.formatToParts(value).map(({ type, value }) => [type, value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${p.timeZoneName.slice(3) || "+00:00"}`;
  };
}

// ---- Server ----

export function createServer(config, ctx) {
  const base = config.url;
  const guardedEntities = new Set(config.guarded ?? []);
  const observed = config.observed ?? [];

  async function ha(path, body) {
    const token = ctx.secret("tokenEnv");
    if (!token) throw new Upstream(0);
    const response = await ctx.fetch(new URL(path, base), {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error", // The token goes only to the configured origin.
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Upstream(response.status);
    }
    return response.json();
  }

  const readState = async id => entityState.parse(await ha(`/api/states/${id}`));
  const allStates = async () => z.array(entityState).parse(await ha("/api/states"));

  async function readHistory(ids, start, end) {
    const series = [];
    for (let offset = 0; offset < ids.length; offset += 64) {
      const query = new URLSearchParams({ filter_entity_id: ids.slice(offset, offset + 64).join(","),
        end_time: iso(end), minimal_response: "1" });
      series.push(...history.parse(await ha(`/api/history/period/${iso(start)}?${query}`)));
    }
    return series;
  }

  // State changes strictly after start and up to end. The first row of each series is the state at start.
  function transitions(series, start, end) {
    const changes = [];
    for (const rows of series) {
      const id = rows[0]?.entity_id;
      if (!id) continue;
      let previous = null;
      for (const row of rows) {
        const at = Date.parse(row.last_changed);
        if (at > start && at <= end && row.state !== previous) {
          changes.push({ entityId: id, name: name(rows[0].attributes), from: previous, state: row.state, changedAt: iso(at) });
        }
        previous = row.state;
      }
    }
    return changes.sort((a, b) => a.changedAt.localeCompare(b.changedAt) || a.entityId.localeCompare(b.entityId));
  }

  async function guarded(domain, entityIds = []) {
    if (!entityIds.length || GUARDED_DOMAINS.has(domain)) return true;
    for (const id of entityIds) {
      const entityDomain = id.split(".")[0];
      if (GUARDED_DOMAINS.has(entityDomain) || guardedEntities.has(id)) return true;
      if (entityDomain === "cover" && ACCESS_COVERS.has(String((await readState(id)).attributes.device_class))) return true;
    }
    return false;
  }

  async function call({ domain, service, entityIds, data }) {
    if (BLOCKED_DOMAINS.has(domain)) throw new Refusal(`The ${domain} domain runs code on the Home Assistant host and is blocked.`);
    const changed = z.array(z.object({ entity_id: z.string(), state: z.string() })).parse(
      await ha(`/api/services/${domain}/${service}`, { ...data, ...(entityIds ? { entity_id: entityIds } : {}) }));
    return { action: `${domain}.${service}`, ...(entityIds ? { entityIds } : {}),
      changed: changed.slice(0, PAGE).map(row => ({ entityId: row.entity_id, state: row.state })) };
  }

  async function readWeather({ since, until }) {
    const now = ctx.now();
    const start = since ? Date.parse(since) : now;
    const end = until ? Date.parse(until) : start + DAY;
    if (end <= start || end - start > 48 * HOUR) throw new Refusal("Choose a positive weather interval of up to 48 hours.");
    const local = localClock(ctx.timeZone);
    const { forecast: forecastId, temperature, humidity } = config.weather;
    const reason = error => error instanceof Upstream ? error.message : failure(error).content[0].text;

    const observation = async (id, unit, min, max) => {
      const source = { source: "Home Assistant outdoor sensor", entityId: id, unit };
      try {
        const { state, last_reported: lastReported, attributes } = await readState(id);
        const reported = lastReported ? Date.parse(lastReported) : NaN;
        const reading = Number.isFinite(reported) && reported <= now
          ? { reportedAt: local(reported), ageMinutes: Math.floor((now - reported) / 60_000) } : {};
        if (state === "unavailable" || state === "unknown" || attributes.restored === true) {
          return { ...source, ...reading, status: "unavailable",
            reason: `Sensor state is ${attributes.restored === true ? "restored" : state}.` };
        }
        const value = Number(state);
        if (!state.trim() || !Number.isFinite(value) || value < min || value > max || attributes.unit_of_measurement !== unit) {
          return { ...source, ...reading, status: "unavailable", reason: "Invalid sensor value or unit." };
        }
        if (!("ageMinutes" in reading)) return { ...source, status: "unavailable", reason: "No valid last_reported timestamp." };
        if (now - reported > 2 * HOUR) return { ...source, ...reading, status: "stale", lastValue: value };
        return { ...source, ...reading, status: "fresh", value };
      } catch (error) {
        if (error instanceof Upstream && (error.status === 401 || error.status === 403 || error.status === 0)) throw error;
        return { ...source, status: "unavailable", reason: reason(error) };
      }
    };

    const forecastRows = z.object({ service_response: z.record(z.string(), z.object({
      forecast: z.array(z.object({
        datetime: instant,
        condition: z.string().max(40).nullish(),
        temperature: z.number().nullish(),
        precipitation: z.number().nullish(),
        precipitation_probability: z.number().nullish(),
        humidity: z.number().nullish(),
        wind_speed: z.number().nullish(),
        wind_gust_speed: z.number().nullish(),
      })).nullable(),
    })) });
    const [forecast, entity, outdoorTemperature, outdoorHumidity] = await Promise.all([
      ha("/api/services/weather/get_forecasts?return_response", { entity_id: forecastId, type: "hourly" })
        .then(payload => ({ rows: forecastRows.parse(payload).service_response[forecastId]?.forecast }))
        .catch(error => {
          if (error instanceof Upstream && (error.status === 401 || error.status === 403 || error.status === 0)) throw error;
          return { reason: reason(error) };
        }),
      readState(forecastId).catch(() => undefined),
      temperature ? observation(temperature, "°C", -Infinity, Infinity) : undefined,
      humidity ? observation(humidity, "%", 0, 100) : undefined,
    ]);
    const unit = key => z.string().max(20).safeParse(entity?.attributes[key]).data ?? null;
    const hours = new Map();
    for (const { datetime, ...row } of forecast.rows ?? []) {
      const at = Date.parse(datetime);
      if (at % HOUR === 0 && at >= start && at < end) hours.set(at, { at: local(at), ...row });
    }
    const expectedHours = Math.ceil(end / HOUR) - Math.ceil(start / HOUR);
    const missing = forecast.reason ?? (!forecast.rows ? "Home Assistant returned no hourly forecast for this entity."
      : !hours.size ? "Home Assistant returned no hourly forecast in the requested interval." : undefined);
    return {
      checkedAt: local(now),
      timeZone: ctx.timeZone,
      requested: { since: local(start), until: local(end) },
      forecast: {
        source: "Home Assistant weather entity",
        entityId: forecastId,
        status: missing ? "unavailable" : hours.size < expectedHours ? "partial" : "available",
        ...(missing ? { reason: missing } : {}),
        coverage: { expectedHours, returnedHours: hours.size },
        units: { temperature: unit("temperature_unit"), precipitation: unit("precipitation_unit"),
          windSpeed: unit("wind_speed_unit"), humidity: "%", precipitationProbability: "%" },
        hours: [...hours].sort(([a], [b]) => a - b).map(([, row]) => row),
      },
      outdoors: {
        ...(outdoorTemperature ? { temperature: outdoorTemperature } : {}),
        ...(outdoorHumidity ? { humidity: outdoorHumidity } : {}),
      },
    };
  }

  async function reviewHome() {
    const now = ctx.now();
    const live = await allStates();
    const current = [];
    const watched = [];
    for (const { entity_id: id, state, attributes, last_changed: lastChanged } of live) {
      const kind = alarmClass(id, state, attributes.device_class, guardedEntities);
      if (kind && (kind !== "unavailability" || now - Date.parse(lastChanged) >= OUTAGE_MS)) {
        current.push({ entityId: id, name: name(attributes), state, lastChanged, alarmClass: kind });
      }
      const usual = alarmClass(id, "on", attributes.device_class, guardedEntities);
      if (usual === "access" || usual === "security") watched.push(id);
    }
    const deviceClass = new Map(live.map(row => [row.entity_id, row.attributes.device_class]));
    const lastDay = transitions(await readHistory(watched, now - DAY, now), now - DAY, now).map(change => ({
      ...change, alarmClass: alarmClass(change.entityId, "on", deviceClass.get(change.entityId), guardedEntities),
    }));
    const counts = {};
    for (const { alarmClass: kind } of lastDay) counts[kind] = (counts[kind] ?? 0) + 1;
    return { checkedAt: iso(now), current: current.slice(0, PAGE), currentTotal: current.length,
      lastDay: { counts, recent: lastDay.slice(-40) } };
  }

  const server = new McpServer({ name: "home-assistant", version: "1" });
  const tool = (toolName, spec, handler) => server.registerTool(toolName, spec, async args => {
    try { return result(await handler(args)); } catch (error) { return failure(error); }
  });
  const action = {
    domain: slug,
    service: slug,
    entityIds: z.array(entityId).min(1).max(50).optional(),
    data: z.record(z.string(), z.unknown())
      .refine(data => !TARGET_KEYS.some(key => key in data), { message: "Name the target entities in entityIds, not in data." })
      .optional(),
  };

  tool("find_entities", {
    description: `Find Home Assistant entities whose ID or name contains all the given words, in a domain, or both. Returns up to ${SEARCH_RESULTS} matches with their current state.`,
    inputSchema: { query: z.string().min(1).max(100).optional(), domain: slug.optional() },
    annotations: READ,
  }, async ({ query, domain }) => {
    if (!query && !domain) throw new Refusal("Choose words to search for, a domain, or both.");
    const words = fold(query ?? "").split(/\s+/).filter(Boolean);
    const matches = (await allStates()).filter(({ entity_id: id, attributes }) => (!domain || id.startsWith(`${domain}.`))
      && words.every(word => fold(`${id} ${name(attributes) ?? ""}`).includes(word)));
    return { total: matches.length, entities: matches.slice(0, SEARCH_RESULTS).map(({ entity_id: id, state, attributes }) => ({
      entityId: id, name: name(attributes), state,
      ...(typeof attributes.unit_of_measurement === "string" ? { unit: attributes.unit_of_measurement } : {}),
    })) };
  });

  tool("read_entity", {
    description: "Read the current state and attributes of one Home Assistant entity.",
    inputSchema: { entityId },
    annotations: READ,
  }, async ({ entityId: id }) => {
    const row = await readState(id);
    const big = JSON.stringify(row.attributes).length > MAX_ATTRIBUTES;
    return { entityId: id, state: row.state, changedAt: row.last_changed,
      ...(big ? { attributeNames: Object.keys(row.attributes).slice(0, 200), attributesTruncated: true }
        : { attributes: row.attributes }) };
  });

  tool("read_history", {
    description: `Read the recorded state changes of one Home Assistant entity over up to 24 hours. Long histories are evenly sampled to at most ${HISTORY_POINTS} points.`,
    inputSchema: { entityId, since: instant, until: instant },
    annotations: READ,
  }, async ({ entityId: id, since, until }) => {
    const start = Date.parse(since);
    const end = Date.parse(until);
    if (end <= start || end - start > DAY) throw new Refusal("Choose a positive history interval of up to 24 hours.");
    const query = new URLSearchParams({ filter_entity_id: id, end_time: iso(end), minimal_response: "1",
      no_attributes: "1", significant_changes_only: "1" });
    const rows = history.parse(await ha(`/api/history/period/${iso(start)}?${query}`)).flat()
      .map(row => ({ state: row.state, changedAt: row.last_changed }));
    const every = Math.ceil(rows.length / HISTORY_POINTS) || 1;
    return { entityId: id, total: rows.length, ...(every > 1 ? { sampledEvery: every } : {}),
      changes: rows.filter((_, index) => index % every === 0) };
  });

  tool("review_home", {
    description: "Review the home: entities currently in an alarm class (security, access, presence, sustained unavailability) and the last 24 hours of access and security state changes.",
    inputSchema: {},
    annotations: READ,
  }, reviewHome);

  if (config.weather) {
    tool("read_weather", {
      description: "Read the hourly forecast from the home's Home Assistant weather entity and the current outdoor temperature and humidity sensors, for up to 48 hours (default: the next 24). Only readings marked fresh are current.",
      inputSchema: { since: instant.optional(), until: instant.optional() },
      annotations: READ,
    }, readWeather);
  }

  tool("call_service", {
    description: "Call an ordinary Home Assistant service on the listed entities, such as light.turn_on with brightness_pct in data, switch.turn_off or climate.set_temperature. Gates, locks, the alarm and other guarded actions are refused here; use call_guarded_service.",
    inputSchema: action,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _meta: { "nostreka/class": "act" },
  }, async input => {
    if (await guarded(input.domain, input.entityIds)) {
      throw new Refusal(`${input.domain}.${input.service} on these entities is guarded. Use call_guarded_service, which needs the person's confirmation.`);
    }
    return call(input);
  });

  tool("call_guarded_service", {
    description: "Call a guarded Home Assistant service: the gate and access covers, locks, the alarm, cameras, scripts, buttons, automations, notifications, updates and services without target entities. The person confirms the exact service and entities first.",
    inputSchema: action,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: { "nostreka/class": "confirm" },
  }, call);

  if (observed.length) {
    tool("change_token", {
      description: "Read an opaque token that changes whenever an observed Home Assistant entity changes state.",
      inputSchema: {},
      annotations: READ,
    }, async () => {
      const versions = await Promise.all(observed.map(id => readState(id).then(
        row => [id, row.state, row.last_changed],
        error => { if (error instanceof Upstream && error.status === 404) return [id, null]; throw error; })));
      return { token: createHash("sha256").update(JSON.stringify(versions)).digest("base64url") };
    });

    tool("read_changes", {
      description: "Read state changes of the observed Home Assistant entities in a time window, oldest first.",
      inputSchema: { since: instant, asOf: instant, cursor: z.string().max(500).optional() },
      annotations: READ,
    }, async ({ since, asOf, cursor }) => {
      const start = Date.parse(since);
      const end = Date.parse(asOf);
      let at = { start, skip: 0 };
      if (cursor) {
        try {
          at = z.object({ start: z.number().int(), skip: z.number().int().nonnegative() })
            .parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
        } catch { throw new Refusal("The change cursor is invalid."); }
        if (at.start < start || at.start >= end) throw new Refusal("The change cursor is outside this window.");
      }
      if (end <= at.start) return { records: [] };
      const until = Math.min(end, at.start + FEED_CHUNK);
      const changes = transitions(await readHistory(observed, at.start, until), at.start, until);
      const page = changes.slice(at.skip, at.skip + PAGE);
      const next = changes.length > at.skip + PAGE ? { start: at.start, skip: at.skip + PAGE }
        : until < end ? { start: until, skip: 0 } : undefined;
      return {
        records: page.map(change => ({ id: `${change.entityId}@${change.changedAt}`, version: change.changedAt,
          available: true, data: change })),
        ...(next ? { nextCursor: Buffer.from(JSON.stringify(next)).toString("base64url") } : {}),
      };
    });
  }

  return server;
}
