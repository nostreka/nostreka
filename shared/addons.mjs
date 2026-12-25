// SPDX-License-Identifier: MPL-2.0
// What add-ons read on this computer: GET /addon/state and GET /addon/events. Both loopback bridges serve it, the one
// of a paired host (connect/tasks-bridge.mjs) and the one of a local home (tet/main.mjs).
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export const isAddonRoute = url => /^\/addon(?:[/?]|$)/.test(url ?? "");

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

// `file` is the supervisor's list of running add-ons: { name: { digest, access } }. `read(after, signal)` asks the home
// for { version, value }, without the value while the version is still `after`. One request serves every open stream.
// A comment every `beat` tells a quiet stream from a dead connection. Add-ons count on one at least every 30 seconds.
export function addonRoutes({ file, read, recheck = 500, beat = 25_000, pause = 1000 }) {
  const streams = new Set();
  let feed, timer, pulse;

  function entries() {
    try { return Object.entries(JSON.parse(readFileSync(file, "utf8"))); } catch { return []; }
  }
  function authorize({ authorization, origin, "sec-fetch-site": site }) {
    if (!authorization?.startsWith("Bearer ") || origin || site) return;
    const given = createHash("sha256").update(authorization.slice(7)).digest();
    let found;
    for (const [name, entry] of entries()) {
      const digest = Buffer.from(typeof entry?.digest === "string" ? entry.digest : "", "hex");
      if (digest.length === given.length && timingSafeEqual(digest, given)) {
        found = { access: Array.isArray(entry.access) ? entry.access : [], key: JSON.stringify([name, entry]) };
      }
    }
    return found;
  }
  function allowed({ threads, tet, ...rest }, access) {
    return JSON.stringify({ ...rest, ...(access.includes("threads:read") && { threads }), ...(access.includes("tet:read") && { tet }) });
  }
  function answer(response, status, body, more) {
    if (!response.headersSent) response.writeHead(status, { "Content-Type": "application/json", ...headers, ...more });
    response.end(body);
  }
  // An older home refuses the request, which to an add-on is the same as a home that is away.
  const unavailable = response => answer(response, 503, '{"error":"Tet home is unavailable."}');

  // The bridge shares its channel to the home with other requests. A busy moment there does not mean the home is away.
  async function ask(after, signal) {
    for (let tries = 1; ; tries++) {
      try { return await read(after, signal); } catch (error) {
        if (error?.status !== 429 || tries === 10) throw error;
        await delay(pause, undefined, { signal });
      }
    }
  }
  const over = response => response.destroyed || response.writableEnded;
  // The only way out of `streams`. Nothing is written to a response that has left.
  function remove(stream) {
    if (!streams.delete(stream) || streams.size) return;
    clearInterval(timer);
    clearInterval(pulse);
    timer = pulse = undefined;
    feed?.controller.abort();
    feed = undefined;
  }
  function send(stream) {
    const { response, access } = stream;
    // A program that stopped reading gets only the newest state once it goes on.
    if (!feed?.value || !streams.has(stream) || over(response) || response.writableNeedDrain) return;
    if (!response.headersSent) response.writeHead(200, { "Content-Type": "text/event-stream", ...headers });
    const text = allowed(feed.value, access);
    if (text === stream.sent) return;
    stream.sent = text;
    response.write(`data: ${text}\n\n`);
  }
  function check() {
    const current = new Set(entries().map(entry => JSON.stringify(entry)));
    for (const stream of streams) {
      if (current.has(stream.key)) continue;
      remove(stream);
      stream.response.destroy();
    }
  }
  function keepAlive() {
    for (const { response } of streams) {
      if (response.headersSent && !over(response) && !response.writableNeedDrain) response.write(": quiet\n\n");
    }
  }
  async function follow(current) {
    const { signal } = current.controller;
    try {
      while (!signal.aborted) {
        const { version, value } = await ask(current.version, signal);
        if (signal.aborted) return;
        if (!value) continue;
        Object.assign(current, { version, value });
        check();
        for (const stream of streams) send(stream);
      }
    } catch {
      if (signal.aborted) return;
      for (const stream of streams) {
        remove(stream);
        const { response } = stream;
        if (over(response)) continue;
        response.headersSent ? response.end() : unavailable(response);
      }
    }
  }
  function open(response, { access, key }) {
    const stream = { response, access, key };
    streams.add(stream);
    timer ??= setInterval(check, recheck);
    pulse ??= setInterval(keepAlive, beat);
    response.on("drain", () => send(stream));
    response.on("close", () => remove(stream));
    send(stream);
    if (!feed) void follow(feed = { controller: new AbortController() });
  }

  return async function handle(request, response) {
    const addon = authorize(request.headers);
    if (!addon) return answer(response, 401, '{"error":"Add-on access denied."}');
    if (!["/addon/state", "/addon/events"].includes(request.url)) return answer(response, 404, '{"error":"Not found."}');
    if (request.method !== "GET") return answer(response, 405, '{"error":"Use GET."}', { Allow: "GET" });
    if (request.url === "/addon/events") return open(response, addon);
    const controller = new AbortController();
    response.on("close", () => controller.abort());
    try {
      const { value } = await ask(undefined, controller.signal);
      if (!value) return unavailable(response);
      answer(response, 200, allowed(value, addon.access));
    } catch {
      if (!controller.signal.aborted) unavailable(response);
    }
  };
}
