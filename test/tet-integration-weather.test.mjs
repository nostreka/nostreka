// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { createServer, kind, settings } from "../build/seszat/tet/integration-weather.mjs";

const CONFIG = {
  latitude: 52.56,
  longitude: 16.58,
  place: "Jasionna",
  imgw: { teryt: "3024" },
};

function makeHarness({ now = "2026-12-20T10:00:00Z", timeZone = "Europe/Warsaw", fetchImpl }) {
  let currentNow = Date.parse(now);
  const store = new Map();
  const requests = [];
  const ctx = {
    secret: () => undefined,
    state: {
      get: key => {
        const value = store.get(key);
        return value === undefined ? undefined : structuredClone(value);
      },
      set: (key, value) => {
        if (value === undefined) store.delete(key);
        else store.set(key, structuredClone(value));
      },
    },
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      requests.push({ url, init });
      return fetchImpl(url, init);
    },
    now: () => currentNow,
    timeZone,
    signal: new AbortController().signal,
  };

  async function connect(t, config = CONFIG) {
    const server = createServer(config, ctx);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    t.after(async () => {
      await client.close();
      await server.close();
    });
    return client;
  }

  return {
    ctx,
    requests,
    connect,
    setNow: iso => { currentNow = Date.parse(iso); },
    advanceMs: ms => { currentNow += ms; },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Catches regressions in module export kind, settings validation, tool registration, or read-only annotations.
test("lists read-only weather tools and validates settings", async t => {
  assert.equal(kind, "weather");
  assert.deepEqual(
    settings({ latitude: 52.56, longitude: 16.58, place: "  Jasionna  ", imgw: { teryt: "3024" } }),
    CONFIG,
  );
  assert.deepEqual(
    settings({ latitude: 52.56, longitude: 16.58, place: "London" }),
    { latitude: 52.56, longitude: 16.58, place: "London" },
  );
  assert.throws(() => settings({ latitude: 95, longitude: 16, place: "X" }), /latitude/);
  assert.throws(() => settings({ latitude: 52, longitude: 16, place: "X", imgw: { teryt: "302" } }), /teryt/);

  const h = makeHarness({ fetchImpl: async () => jsonResponse([]) });
  const client = await h.connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map(tool => tool.name).sort(),
    ["change_token", "forecast", "read_changes", "warnings"],
  );
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be read-only`);
  }

  const noImgwClient = await h.connect(t, { latitude: 51.5, longitude: -0.12, place: "London" });
  const noImgwTools = await noImgwClient.listTools();
  assert.deepEqual(noImgwTools.tools.map(tool => tool.name).sort(), ["forecast", "warnings"]);
});

// Catches regressions in Open-Meteo request parameters, timezone handling, current conditions, or hourly forecast slicing.
test("forecast returns Open-Meteo current conditions and matching hourly window in home time zone", async t => {
  const fixture = {
    latitude: 52.56,
    longitude: 16.58,
    timezone: "Europe/Warsaw",
    current: {
      time: "2026-12-20T11:00",
      temperature_2m: 2.5,
      apparent_temperature: -0.4,
      relative_humidity_2m: 84,
      precipitation: 0.0,
      weather_code: 3,
      wind_speed_10m: 14.2,
      wind_gusts_10m: 24.0,
      is_day: 1,
    },
    hourly: {
      time: ["2026-12-20T10:00", "2026-12-20T11:00", "2026-12-20T12:00", "2026-12-20T13:00"],
      temperature_2m: [1.8, 2.5, 3.1, 2.9],
      apparent_temperature: [-1.0, -0.4, 0.2, 0.0],
      precipitation_probability: [10, 20, 65, 40],
      precipitation: [0.0, 0.0, 0.8, 0.2],
      weather_code: [3, 3, 61, 61],
      wind_speed_10m: [12.0, 14.2, 16.5, 15.0],
      wind_gusts_10m: [20.0, 24.0, 29.0, 26.0],
    },
  };

  const h = makeHarness({
    now: "2026-12-20T10:15:00Z", // 11:15 in Europe/Warsaw (CET)
    timeZone: "Europe/Warsaw",
    fetchImpl: async url => {
      assert.match(url, /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?/);
      return jsonResponse(fixture);
    },
  });

  const client = await h.connect(t);
  const result = await client.callTool({ name: "forecast", arguments: { granularity: "hourly", hours: 2 } });
  assert.equal(result.isError, undefined);
  const data = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), data);
  assert.equal(data.source, "Open-Meteo");
  assert.equal(data.place, "Jasionna");
  assert.equal(data.timeZone, "Europe/Warsaw");
  assert.equal(data.current.temperatureC, 2.5);
  assert.equal(data.current.condition, "Overcast");
  assert.equal(data.hourly.length, 2);
  assert.equal(data.hourly[0].time, "2026-12-20T11:00");
  assert.equal(data.hourly[1].time, "2026-12-20T12:00");
  assert.equal(data.hourly[1].temperatureC, 3.1);
  assert.equal(data.hourly[1].precipitationMm, 0.8);
  assert.equal(data.hourly[1].condition, "Slight rain");

  const reqUrl = new URL(h.requests[0].url);
  assert.equal(reqUrl.searchParams.get("latitude"), "52.56");
  assert.equal(reqUrl.searchParams.get("longitude"), "16.58");
  assert.equal(reqUrl.searchParams.get("timezone"), "Europe/Warsaw");
});

// Catches regressions in IMGW TERYT filtering, Europe/Warsaw timestamp parsing, restart deduplication, revision detection, and expiry surfacing.
test("IMGW change feed surfaces out-of-area skip, new warning, restart repeat skip, revision, and expiry once each", async t => {
  let feedRows = [
    {
      id: "W-OTHER",
      nazwa_zdarzenia: "Silny wiatr",
      stopien: "2",
      teryt: ["1465"],
      opublikowano: "2026-12-20 09:00:00",
      obowiazuje_od: "2026-12-20 10:00:00",
      obowiazuje_do: "2026-12-20 22:00:00",
      tresc: "Wiatr poza powiatem.",
    },
  ];

  const h = makeHarness({
    now: "2026-12-20T10:00:00Z",
    fetchImpl: async url => {
      assert.equal(url, "https://danepubliczne.imgw.pl/api/data/warningsmeteo");
      return jsonResponse(feedRows);
    },
  });

  // 1. Out-of-area warning only: no warnings and no changes.
  let client = await h.connect(t);
  const w0 = await client.callTool({ name: "warnings", arguments: {} });
  assert.equal(w0.structuredContent.source, "IMGW-PIB");
  assert.equal(w0.structuredContent.coverage, "known");
  assert.deepEqual(w0.structuredContent.warnings, []);

  const tok0 = (await client.callTool({ name: "change_token", arguments: {} })).structuredContent.token;
  const ch0 = (await client.callTool({
    name: "read_changes",
    arguments: { since: "2026-12-20T09:00:00Z", asOf: "2026-12-20T10:00:00Z" },
  })).structuredContent;
  assert.deepEqual(ch0.records, []);

  // 2. New in-area warning appears.
  h.setNow("2026-12-20T10:05:00Z");
  feedRows = [
    ...feedRows,
    {
      id: "W-3024-1",
      nazwa_zdarzenia: "Oblodzenie",
      stopien: "1",
      teryt: ["3024", "3021"],
      opublikowano: "2026-12-20 11:02:00",
      obowiazuje_od: "2026-12-20 12:00:00",
      obowiazuje_do: "2026-12-20 20:00:00",
      prawdopodobienstwo: "80",
      tresc: "Prognozuje się zamarzanie mokrej nawierzchni dróg.",
    },
  ];

  const w1 = (await client.callTool({ name: "warnings", arguments: {} })).structuredContent;
  assert.equal(w1.coverage, "known");
  assert.equal(w1.warnings.length, 1);
  assert.equal(w1.warnings[0].event, "Oblodzenie");
  assert.equal(w1.warnings[0].level, "1");
  assert.equal(w1.warnings[0].startsAt, "2026-12-20T12:00:00+01:00");
  assert.equal(w1.warnings[0].endsAt, "2026-12-20T20:00:00+01:00");
  assert.equal(w1.warnings[0].url, "https://danepubliczne.imgw.pl/api/data/warningsmeteo");
  assert.deepEqual(w1.warnings[0].untrusted, ["event", "description"]);

  const tok1 = (await client.callTool({ name: "change_token", arguments: {} })).structuredContent.token;
  assert.notEqual(tok1, tok0);
  const ch1 = (await client.callTool({
    name: "read_changes",
    arguments: { since: "2026-12-20T10:00:00Z", asOf: "2026-12-20T10:05:00Z" },
  })).structuredContent;
  assert.equal(ch1.records.length, 1);
  assert.equal(ch1.records[0].id, "W-3024-1");
  assert.equal(ch1.records[0].available, true);
  assert.equal(ch1.records[0].data.change, "new");
  assert.equal(ch1.records[0].data.source, "IMGW-PIB");

  // 3. Repeat after a "restart" (new server on the same state): unchanged token and no new records.
  h.setNow("2026-12-20T10:10:00Z");
  client = await h.connect(t);
  const tok2 = (await client.callTool({ name: "change_token", arguments: {} })).structuredContent.token;
  assert.equal(tok2, tok1);
  const ch2 = (await client.callTool({
    name: "read_changes",
    arguments: { since: "2026-12-20T10:05:00Z", asOf: "2026-12-20T10:10:00Z" },
  })).structuredContent;
  assert.deepEqual(ch2.records, []);

  // 4. Material revision (upgraded to level 2 and extended validity): surfaces once.
  h.setNow("2026-12-20T10:15:00Z");
  feedRows = [
    feedRows[0],
    {
      ...feedRows[1],
      stopien: "2",
      opublikowano: "2026-12-20 11:14:00",
      obowiazuje_do: "2026-12-20 22:00:00",
      tresc: "Silne oblodzenie dróg i chodników.",
    },
  ];
  const tok3 = (await client.callTool({ name: "change_token", arguments: {} })).structuredContent.token;
  assert.notEqual(tok3, tok2);
  const ch3 = (await client.callTool({
    name: "read_changes",
    arguments: { since: "2026-12-20T10:10:00Z", asOf: "2026-12-20T10:15:00Z" },
  })).structuredContent;
  assert.equal(ch3.records.length, 1);
  assert.equal(ch3.records[0].id, "W-3024-1");
  assert.equal(ch3.records[0].available, true);
  assert.notEqual(ch3.records[0].version, ch1.records[0].version);
  assert.equal(ch3.records[0].data.change, "revised");
  assert.equal(ch3.records[0].data.level, "2");

  // 5. Expiry (clock passes 22:00+01:00 = 21:00Z even if row is still in feed): surfaces as unavailable with a distinct version.
  h.setNow("2026-12-20T21:05:00Z");
  const tok4 = (await client.callTool({ name: "change_token", arguments: {} })).structuredContent.token;
  assert.notEqual(tok4, tok3);
  const ch4 = (await client.callTool({
    name: "read_changes",
    arguments: { since: "2026-12-20T10:15:00Z", asOf: "2026-12-20T21:05:00Z" },
  })).structuredContent;
  assert.equal(ch4.records.length, 1);
  assert.equal(ch4.records[0].id, "W-3024-1");
  assert.equal(ch4.records[0].available, false);
  assert.equal(ch4.records[0].version, `${ch3.records[0].version}:expired`);
  assert.equal(ch4.records[0].data.change, "expired");

  // After another restart post-expiry, token stays stable; read_changes stays pure and returns the expiry in any
  // overlapping window covering its timestamp, while home-level (id, version) dedup delivers it once.
  h.setNow("2026-12-20T21:10:00Z");
  client = await h.connect(t);
  const tok5 = (await client.callTool({ name: "change_token", arguments: {} })).structuredContent.token;
  assert.equal(tok5, tok4);
  const ch5 = (await client.callTool({
    name: "read_changes",
    arguments: { since: "2026-12-20T21:04:00Z", asOf: "2026-12-20T21:10:00Z" },
  })).structuredContent;
  assert.deepEqual(ch5.records, ch4.records);
  const dedupedExpiries = new Map(
    [...ch4.records, ...ch5.records].map(record => [`${record.id}\0${record.version}`, record]),
  );
  assert.equal(dedupedExpiries.size, 1);

  const ch6 = (await client.callTool({
    name: "read_changes",
    arguments: { since: "2026-12-20T21:05:00Z", asOf: "2026-12-20T21:10:00Z" },
  })).structuredContent;
  assert.deepEqual(ch6.records, []);
});

// Catches regressions where an unavailable or invalid IMGW feed is misreported as "no warnings" instead of unknown coverage.
test("unavailable IMGW feed reports unknown coverage and does not falsely clear warnings", async t => {
  let mode = "error";
  const h = makeHarness({
    now: "2026-12-20T10:00:00Z",
    fetchImpl: async () => {
      if (mode === "error") return new Response("Service Unavailable", { status: 503 });
      if (mode === "invalid") return jsonResponse({ status: false, message: "unexpected" });
      if (mode === "none") return jsonResponse({ message: "Brak ostrzeżeń meteorologicznych" });
      return jsonResponse([]);
    },
  });

  const client = await h.connect(t);

  // HTTP 503 -> coverage: "unknown", no warnings array.
  const failed = await client.callTool({ name: "warnings", arguments: {} });
  assert.equal(failed.isError, undefined);
  assert.equal(failed.structuredContent.source, "IMGW-PIB");
  assert.equal(failed.structuredContent.coverage, "unknown");
  assert.equal("warnings" in failed.structuredContent, false);
  assert.match(failed.structuredContent.reason, /503/);

  // Change feed reports isError with unknown coverage on failed fetch.
  const failedTok = await client.callTool({ name: "change_token", arguments: {} });
  assert.equal(failedTok.isError, true);
  assert.match(failedTok.content[0].text, /unknown/i);

  // Invalid feed schema -> coverage: "unknown".
  mode = "invalid";
  const invalid = await client.callTool({ name: "warnings", arguments: {} });
  assert.equal(invalid.structuredContent.coverage, "unknown");

  // Successful empty array -> coverage: "known" with empty warnings list.
  mode = "empty";
  const empty = await client.callTool({ name: "warnings", arguments: {} });
  assert.equal(empty.structuredContent.coverage, "known");
  assert.deepEqual(empty.structuredContent.warnings, []);

  // With no warning in force anywhere IMGW sends this message instead of an empty array.
  mode = "none";
  const none = await client.callTool({ name: "warnings", arguments: {} });
  assert.equal(none.structuredContent.coverage, "known");
  assert.deepEqual(none.structuredContent.warnings, []);
  assert.equal((await client.callTool({ name: "change_token", arguments: {} })).isError, undefined);
});

// Catches the weather built-in missing from the home's registry, or its forecast not reaching Tet as a read.
test("the home serves the weather built-in from its registry as a read", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { createIntegrations } = await import("../build/seszat/tet/integrations.mjs");
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async input => {
    const url = typeof input === "string" ? input : input.url;
    assert.match(url, /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?/);
    return jsonResponse({ timezone: "Europe/Warsaw", current: { temperature_2m: 2.5, weather_code: 3 },
      hourly: { time: ["2026-12-20T11:00"], temperature_2m: [2.5], weather_code: [3] } });
  };
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const integrations = createIntegrations([{ id: "weather", name: "Pogoda", builtin: { kind: "weather", ...CONFIG } }],
    { db, now: () => Date.parse("2026-12-20T10:15:00Z"), timeZone: "Europe/Warsaw" });
  assert.deepEqual(integrations.list("personal").map(row => row.id), ["weather"]);
  const inspected = await integrations.inspect("personal", "weather");
  assert.equal(inspected.status, "available");
  assert.deepEqual(inspected.tools.map(tool => [tool.name, tool.class]).sort(),
    [["forecast", "read"], ["warnings", "read"]]);
  const result = await integrations.read("personal", "weather", "forecast", { hours: 1 });
  assert.equal(result.structuredContent.current.temperatureC, 2.5);
  assert.equal(result.structuredContent.hourly[0].time, "2026-12-20T11:00");
});
