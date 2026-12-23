// SPDX-License-Identifier: MPL-2.0
// Built-in weather integration: Open-Meteo forecasts and official IMGW-PIB warnings with a change feed.
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export const kind = "weather";
export const fields = [
  { name: "place", label: { en: "Place", pl: "Miejscowość" }, type: "text", required: true },
  { name: "latitude", label: { en: "Latitude", pl: "Szerokość geograficzna" }, type: "number", required: true },
  { name: "longitude", label: { en: "Longitude", pl: "Długość geograficzna" }, type: "number", required: true },
  { name: "imgw.teryt", label: { en: "County TERYT code for IMGW warnings", pl: "Kod TERYT powiatu do ostrzeżeń IMGW" }, type: "text" },
];

const OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast";
const IMGW_FEED_URL = "https://danepubliczne.imgw.pl/api/data/warningsmeteo";
const STATE_KEY = "imgw_warnings";
const MAX_EVENTS = 50;
const MAX_PAGE = 100;
const MAX_HOURS = 168;
const MAX_DAYS = 16;

const SETTINGS_KEYS = new Set(["latitude", "longitude", "place", "imgw"]);
const IMGW_KEYS = new Set(["teryt"]);
const POWIAT_RE = /^[0-9]{4}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_TS_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/;
const OFFSET_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const WARSAW_FMT = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Warsaw",
  dateStyle: "short",
  timeStyle: "medium",
});

const WMO_CODES = {
  0: "Clear sky",
  1: "Mainly clear",
  2: "Partly cloudy",
  3: "Overcast",
  45: "Fog",
  48: "Depositing rime fog",
  51: "Light drizzle",
  53: "Moderate drizzle",
  55: "Dense drizzle",
  56: "Light freezing drizzle",
  57: "Dense freezing drizzle",
  61: "Slight rain",
  63: "Moderate rain",
  65: "Heavy rain",
  66: "Light freezing rain",
  67: "Heavy freezing rain",
  71: "Slight snow fall",
  73: "Moderate snow fall",
  75: "Heavy snow fall",
  77: "Snow grains",
  80: "Slight rain showers",
  81: "Moderate rain showers",
  82: "Violent rain showers",
  85: "Slight snow showers",
  86: "Heavy snow showers",
  95: "Thunderstorm",
  96: "Thunderstorm with slight hail",
  99: "Thunderstorm with heavy hail",
};

const optionalString = max =>
  z.union([z.string(), z.number().transform(String)])
    .transform(value => value.trim())
    .pipe(z.string().max(max))
    .transform(value => (value.length ? value : undefined))
    .optional();

// With no warning in force anywhere, IMGW answers with this message instead of an empty list.
const imgwNoWarningsSchema = z.object({ message: z.string().trim().regex(/^Brak ostrzeżeń meteorologicznych\.?$/i) })
  .transform(() => []);

const imgwFeedSchema = z.array(
  z.object({
    id: z.string().trim().min(1).max(120),
    nazwa_zdarzenia: z.string().trim().min(1).max(200),
    stopien: z.union([z.enum(["1", "2", "3"]), z.number().int().min(1).max(3).transform(String)]),
    teryt: z.array(z.string().regex(POWIAT_RE)).min(1).max(400),
    opublikowano: z.string().trim().min(1).max(40),
    obowiazuje_od: z.string().trim().min(1).max(40),
    obowiazuje_do: z.string().trim().min(1).max(40),
    prawdopodobienstwo: optionalString(40),
    tresc: optionalString(4000),
    komentarz: optionalString(4000),
  }),
);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function settings(input) {
  if (!isPlainObject(input)) throw new Error("Weather settings must be an object.");
  for (const key of Object.keys(input)) {
    if (!SETTINGS_KEYS.has(key)) throw new Error(`Unknown weather setting: ${key}.`);
  }
  const { latitude, longitude, place, imgw } = input;
  if (typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new Error("Weather latitude must be a number between -90 and 90.");
  }
  if (typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("Weather longitude must be a number between -180 and 180.");
  }
  const trimmedPlace = typeof place === "string" ? place.trim() : "";
  if (!trimmedPlace || trimmedPlace.length > 120) {
    throw new Error("Weather place must be a non-empty string up to 120 characters.");
  }
  const normalized = { latitude, longitude, place: trimmedPlace };
  if (imgw !== undefined) {
    if (!isPlainObject(imgw)) throw new Error("Weather imgw setting must be an object.");
    for (const key of Object.keys(imgw)) {
      if (!IMGW_KEYS.has(key)) throw new Error(`Unknown weather imgw setting: ${key}.`);
    }
    if (typeof imgw.teryt !== "string" || !POWIAT_RE.test(imgw.teryt)) {
      throw new Error("Weather imgw.teryt must be a 4-digit Polish powiat TERYT code.");
    }
    normalized.imgw = { teryt: imgw.teryt };
  }
  return normalized;
}

function okResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function errorResult(message) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function truncate(text, max) {
  if (typeof text !== "string" || text.length <= max) return text;
  return text.slice(0, max) + " [truncated]";
}

function parseImgwTimestamp(raw, boundary) {
  if (OFFSET_TS_RE.test(raw)) {
    const time = Date.parse(raw);
    if (!Number.isFinite(time)) throw new Error("IMGW returned an invalid timestamp.");
    return new Date(time).toISOString();
  }
  if (!LOCAL_TS_RE.test(raw)) throw new Error("IMGW returned an invalid timestamp format.");
  const canonical = raw.replace("T", " ");
  const iso = canonical.replace(" ", "T");
  const candidates = ["+02:00", "+01:00"]
    .map(offset => iso + offset)
    .filter(timestamp => {
      const time = Date.parse(timestamp);
      return Number.isFinite(time) && WARSAW_FMT.format(time) === canonical;
    });
  const timestamp = boundary === "start" ? candidates[0] : candidates.at(-1);
  if (!timestamp) throw new Error("IMGW returned an invalid Europe/Warsaw timestamp.");
  return timestamp;
}

function warningVersion(warning) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        warning.id,
        warning.event,
        warning.level,
        warning.startsAt,
        warning.endsAt,
        warning.probability ?? "",
        warning.description ?? "",
        warning.comment ?? "",
      ]),
    )
    .digest("hex")
    .slice(0, 24);
}

function warningUntrustedFields(warning) {
  const fields = ["event"];
  if (warning.description) fields.push("description");
  if (warning.comment) fields.push("comment");
  return fields;
}

function formatWarningOutput(warning, teryt) {
  return {
    id: warning.id,
    event: warning.event,
    level: warning.level,
    teryt,
    areas: warning.areas,
    publishedAt: warning.publishedAt,
    startsAt: warning.startsAt,
    endsAt: warning.endsAt,
    ...(warning.probability ? { probability: warning.probability } : {}),
    ...(warning.description ? { description: warning.description } : {}),
    ...(warning.comment ? { comment: warning.comment } : {}),
    url: IMGW_FEED_URL,
    untrusted: warningUntrustedFields(warning),
  };
}

function formatWarningChangeData(warning, cfg, change) {
  const description = warning.description ? truncate(warning.description, 500) : undefined;
  const comment = warning.comment ? truncate(warning.comment, 500) : undefined;
  return {
    source: "IMGW-PIB",
    place: cfg.place,
    teryt: cfg.imgw.teryt,
    change,
    ...(change !== "expired" && { alert: true }),
    event: warning.event,
    level: warning.level,
    startsAt: warning.startsAt,
    endsAt: warning.endsAt,
    ...(warning.probability ? { probability: warning.probability } : {}),
    ...(description ? { description } : {}),
    ...(comment ? { comment } : {}),
    untrusted: warningUntrustedFields({ description, comment }),
  };
}

async function fetchJson(ctx, url, label) {
  let response;
  try {
    response = await ctx.fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "error",
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error(`The ${label} request timed out.`);
    }
    throw new Error(`Could not reach ${label}.`);
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`${label} returned HTTP ${response.status}.`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`${label} returned invalid JSON.`);
  }
}

async function fetchImgwWarnings(ctx, teryt) {
  const raw = await fetchJson(ctx, IMGW_FEED_URL, "IMGW-PIB");
  let rows;
  try {
    rows = z.union([imgwFeedSchema, imgwNoWarningsSchema]).parse(raw);
  } catch {
    throw new Error("IMGW-PIB returned invalid meteorological warning data.");
  }
  const now = ctx.now();
  const latest = new Map();
  for (const row of rows) {
    if (!row.teryt.includes(teryt)) continue;
    const startsAt = parseImgwTimestamp(row.obowiazuje_od, "start");
    const endsAt = parseImgwTimestamp(row.obowiazuje_do, "end");
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new Error("IMGW-PIB returned an invalid warning validity interval.");
    }
    const publishedAt = parseImgwTimestamp(row.opublikowano, "start");
    const warning = {
      id: row.id,
      event: row.nazwa_zdarzenia,
      level: row.stopien,
      areas: [...new Set(row.teryt)].sort(),
      publishedAt,
      startsAt,
      endsAt,
      ...(row.prawdopodobienstwo ? { probability: row.prawdopodobienstwo } : {}),
      ...(row.tresc ? { description: row.tresc } : {}),
      ...(row.komentarz ? { comment: row.komentarz } : {}),
    };
    const previous = latest.get(warning.id);
    if (!previous || Date.parse(warning.publishedAt) >= Date.parse(previous.publishedAt)) {
      latest.set(warning.id, warning);
    }
  }
  const active = [...latest.values()]
    .filter(warning => Date.parse(warning.endsAt) > now)
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id));
  return active;
}

function loadImgwState(ctx, teryt) {
  const stored = ctx.state.get(STATE_KEY);
  if (
    isPlainObject(stored) &&
    stored.teryt === teryt &&
    isPlainObject(stored.active) &&
    Array.isArray(stored.events) &&
    typeof stored.seq === "number" &&
    Number.isInteger(stored.seq) &&
    stored.seq >= 0
  ) {
    return {
      teryt,
      active: { ...stored.active },
      events: [...stored.events],
      seq: stored.seq,
    };
  }
  return { teryt, active: {}, events: [], seq: 0 };
}

function makeChangeToken(teryt, seq) {
  return `imgw:${teryt}:${seq}`;
}

async function syncImgwState(cfg, ctx) {
  const teryt = cfg.imgw.teryt;
  const activeList = await fetchImgwWarnings(ctx, teryt);
  const state = loadImgwState(ctx, teryt);
  const now = ctx.now();
  const nextActive = {};
  let changed = false;

  for (const warning of activeList) {
    const version = warningVersion(warning);
    nextActive[warning.id] = { version, warning };
    const prev = state.active[warning.id];
    if (!prev) {
      state.seq += 1;
      state.events.push({
        seq: state.seq,
        at: now,
        id: warning.id,
        version,
        available: true,
        url: IMGW_FEED_URL,
        data: formatWarningChangeData(warning, cfg, "new"),
      });
      changed = true;
    } else if (prev.version !== version) {
      state.seq += 1;
      state.events.push({
        seq: state.seq,
        at: now,
        id: warning.id,
        version,
        available: true,
        url: IMGW_FEED_URL,
        data: formatWarningChangeData(warning, cfg, "revised"),
      });
      changed = true;
    }
  }

  for (const [id, prev] of Object.entries(state.active)) {
    if (nextActive[id]) continue;
    state.seq += 1;
    state.events.push({
      seq: state.seq,
      at: now,
      id,
      version: `${prev.version}:expired`,
      available: false,
      url: IMGW_FEED_URL,
      data: formatWarningChangeData(prev.warning, cfg, "expired"),
    });
    changed = true;
  }

  state.active = nextActive;
  if (state.events.length > MAX_EVENTS) {
    state.events = state.events.slice(-MAX_EVENTS);
  }
  if (changed || !ctx.state.get(STATE_KEY)) {
    ctx.state.set(STATE_KEY, state);
  }
  return state;
}

function currentLocalHour(nowMs, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  const get = type => parts.find(part => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:00`;
}

function wmoDescription(code) {
  return typeof code === "number" && Object.hasOwn(WMO_CODES, code) ? WMO_CODES[code] : "Unknown";
}

function pickNumber(array, index) {
  const value = Array.isArray(array) ? array[index] : undefined;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function pickString(array, index) {
  const value = Array.isArray(array) ? array[index] : undefined;
  return typeof value === "string" ? value : null;
}

function parseCurrent(current) {
  if (!isPlainObject(current)) return null;
  const code = typeof current.weather_code === "number" ? current.weather_code : null;
  return {
    time: typeof current.time === "string" ? current.time : null,
    temperatureC: typeof current.temperature_2m === "number" ? current.temperature_2m : null,
    apparentTemperatureC: typeof current.apparent_temperature === "number" ? current.apparent_temperature : null,
    relativeHumidityPct: typeof current.relative_humidity_2m === "number" ? current.relative_humidity_2m : null,
    precipitationMm: typeof current.precipitation === "number" ? current.precipitation : null,
    weatherCode: code,
    condition: code === null ? null : wmoDescription(code),
    windSpeedKmh: typeof current.wind_speed_10m === "number" ? current.wind_speed_10m : null,
    windGustsKmh: typeof current.wind_gusts_10m === "number" ? current.wind_gusts_10m : null,
    isDay: typeof current.is_day === "number" ? current.is_day === 1 : null,
  };
}

async function handleForecast(cfg, ctx, args) {
  const granularity = args.granularity ?? "hourly";
  const timeZone = typeof ctx.timeZone === "string" && ctx.timeZone ? ctx.timeZone : "UTC";
  const hasRange = args.startDate !== undefined || args.endDate !== undefined;
  if (hasRange && (!args.startDate || !args.endDate)) {
    return errorResult("Both startDate and endDate must be provided together.");
  }
  if (hasRange && args.startDate > args.endDate) {
    return errorResult("startDate must be on or before endDate.");
  }

  const params = new URLSearchParams({
    latitude: String(cfg.latitude),
    longitude: String(cfg.longitude),
    timezone: timeZone,
    current: "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,is_day",
  });

  if (granularity === "hourly") {
    params.set(
      "hourly",
      "temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_gusts_10m",
    );
    if (hasRange) {
      params.set("start_date", args.startDate);
      params.set("end_date", args.endDate);
    } else {
      const hours = args.hours ?? 24;
      params.set("forecast_days", String(Math.min(MAX_DAYS, Math.max(1, Math.ceil(hours / 24) + 1))));
    }
  } else {
    params.set(
      "daily",
      "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max,sunrise,sunset",
    );
    if (hasRange) {
      params.set("start_date", args.startDate);
      params.set("end_date", args.endDate);
    } else {
      params.set("forecast_days", String(args.days ?? 7));
    }
  }

  let payload;
  try {
    payload = await fetchJson(ctx, `${OPEN_METEO_URL}?${params.toString()}`, "Open-Meteo");
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : "Could not fetch Open-Meteo forecast.");
  }
  if (!isPlainObject(payload)) return errorResult("Open-Meteo returned an invalid forecast payload.");

  const result = {
    source: "Open-Meteo",
    sourceUrl: "https://open-meteo.com/",
    place: cfg.place,
    latitude: cfg.latitude,
    longitude: cfg.longitude,
    timeZone: typeof payload.timezone === "string" ? payload.timezone : timeZone,
    granularity,
    current: parseCurrent(payload.current),
  };

  if (granularity === "hourly") {
    const hourly = payload.hourly;
    if (!isPlainObject(hourly) || !Array.isArray(hourly.time)) {
      return errorResult("Open-Meteo returned invalid hourly forecast data.");
    }
    let startIndex = 0;
    let limit = MAX_HOURS;
    if (!hasRange) {
      const nowHour = currentLocalHour(ctx.now(), result.timeZone);
      const found = hourly.time.findIndex(time => typeof time === "string" && time >= nowHour);
      startIndex = found >= 0 ? found : 0;
      limit = args.hours ?? 24;
    }
    const endIndex = Math.min(hourly.time.length, startIndex + limit);
    const entries = [];
    for (let i = startIndex; i < endIndex; i++) {
      const code = pickNumber(hourly.weather_code, i);
      entries.push({
        time: pickString(hourly.time, i),
        temperatureC: pickNumber(hourly.temperature_2m, i),
        apparentTemperatureC: pickNumber(hourly.apparent_temperature, i),
        precipitationMm: pickNumber(hourly.precipitation, i),
        precipitationProbabilityPct: pickNumber(hourly.precipitation_probability, i),
        weatherCode: code,
        condition: code === null ? null : wmoDescription(code),
        windSpeedKmh: pickNumber(hourly.wind_speed_10m, i),
        windGustsKmh: pickNumber(hourly.wind_gusts_10m, i),
      });
    }
    result.hourly = entries;
  } else {
    const daily = payload.daily;
    if (!isPlainObject(daily) || !Array.isArray(daily.time)) {
      return errorResult("Open-Meteo returned invalid daily forecast data.");
    }
    const limit = hasRange ? MAX_DAYS : (args.days ?? 7);
    const endIndex = Math.min(daily.time.length, limit);
    const entries = [];
    for (let i = 0; i < endIndex; i++) {
      const code = pickNumber(daily.weather_code, i);
      entries.push({
        date: pickString(daily.time, i),
        weatherCode: code,
        condition: code === null ? null : wmoDescription(code),
        temperatureMaxC: pickNumber(daily.temperature_2m_max, i),
        temperatureMinC: pickNumber(daily.temperature_2m_min, i),
        precipitationSumMm: pickNumber(daily.precipitation_sum, i),
        precipitationProbabilityMaxPct: pickNumber(daily.precipitation_probability_max, i),
        windSpeedMaxKmh: pickNumber(daily.wind_speed_10m_max, i),
        windGustsMaxKmh: pickNumber(daily.wind_gusts_10m_max, i),
        sunrise: pickString(daily.sunrise, i),
        sunset: pickString(daily.sunset, i),
      });
    }
    result.daily = entries;
  }

  return okResult(result);
}

async function handleWarnings(cfg, ctx) {
  const checkedAt = new Date(ctx.now()).toISOString();
  if (!cfg.imgw) {
    return okResult({
      source: "IMGW-PIB",
      url: IMGW_FEED_URL,
      place: cfg.place,
      coverage: "not_configured",
      checkedAt,
      reason: "IMGW-PIB warnings are not configured for this place.",
    });
  }
  try {
    const warnings = await fetchImgwWarnings(ctx, cfg.imgw.teryt);
    return okResult({
      source: "IMGW-PIB",
      url: IMGW_FEED_URL,
      place: cfg.place,
      teryt: cfg.imgw.teryt,
      coverage: "known",
      checkedAt,
      warnings: warnings.map(warning => formatWarningOutput(warning, cfg.imgw.teryt)),
    });
  } catch (error) {
    return okResult({
      source: "IMGW-PIB",
      url: IMGW_FEED_URL,
      place: cfg.place,
      teryt: cfg.imgw.teryt,
      coverage: "unknown",
      checkedAt,
      reason: error instanceof Error ? error.message : "Could not read IMGW-PIB warnings.",
    });
  }
}

export function createServer(config, ctx) {
  const cfg = settings(config);
  const server = new McpServer({ name: "nostreka-weather", version: "1.0.0" });

  server.registerTool(
    "forecast",
    {
      title: "Weather forecast",
      description:
        "Get current weather conditions and an hourly or daily forecast for the configured place from Open-Meteo.",
      inputSchema: {
        granularity: z.enum(["hourly", "daily"]).optional(),
        hours: z.number().int().min(1).max(MAX_HOURS).optional(),
        days: z.number().int().min(1).max(MAX_DAYS).optional(),
        startDate: z.string().regex(DATE_RE).optional(),
        endDate: z.string().regex(DATE_RE).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async args => handleForecast(cfg, ctx, args),
  );

  server.registerTool(
    "warnings",
    {
      title: "IMGW-PIB meteorological warnings",
      description:
        "Get current and upcoming official IMGW-PIB meteorological warnings for the configured Polish powiat. Unknown coverage means the feed check failed.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => handleWarnings(cfg, ctx),
  );

  if (cfg.imgw) {
    server.registerTool(
      "change_token",
      {
        title: "IMGW-PIB warnings change token",
        description: "Return an opaque token that changes whenever in-area IMGW-PIB warnings change.",
        inputSchema: {},
        annotations: { readOnlyHint: true },
      },
      async () => {
        try {
          const state = await syncImgwState(cfg, ctx);
          return okResult({ token: makeChangeToken(cfg.imgw.teryt, state.seq) });
        } catch (error) {
          const reason = error instanceof Error ? error.message : "Could not read IMGW-PIB warnings.";
          return errorResult(`IMGW-PIB warning coverage is unknown: ${reason}`);
        }
      },
    );

    server.registerTool(
      "read_changes",
      {
        title: "IMGW-PIB warnings change feed",
        description: "Read new, revised, or expired in-area IMGW-PIB meteorological warnings in a time window.",
        inputSchema: {
          since: z.string().min(1).max(64),
          asOf: z.string().min(1).max(64),
          cursor: z.string().min(1).max(64).optional(),
        },
        annotations: { readOnlyHint: true },
      },
      async ({ since, asOf, cursor }) => {
        const sinceMs = Date.parse(since);
        const asOfMs = Date.parse(asOf);
        if (!Number.isFinite(sinceMs) || !Number.isFinite(asOfMs)) {
          return errorResult("since and asOf must be valid ISO timestamps.");
        }
        const offset = cursor === undefined ? 0 : Number.parseInt(cursor, 10);
        if (!Number.isInteger(offset) || offset < 0) {
          return errorResult("Invalid change feed cursor.");
        }
        let state;
        try {
          state = await syncImgwState(cfg, ctx);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "Could not read IMGW-PIB warnings.";
          return errorResult(`IMGW-PIB warning coverage is unknown: ${reason}`);
        }
        const matched = state.events.filter(event =>
          sinceMs === asOfMs
            ? event.at === asOfMs
            : event.at > sinceMs && event.at <= asOfMs,
        );
        const slice = matched.slice(offset, offset + MAX_PAGE);
        const records = slice.map(({ id, version, available, url, data }) => ({
          id,
          version,
          available,
          url,
          data,
        }));
        const nextOffset = offset + slice.length;
        return okResult({
          records,
          ...(nextOffset < matched.length ? { nextCursor: String(nextOffset) } : {}),
        });
      },
    );
  }

  return server;
}
