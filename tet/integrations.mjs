// SPDX-License-Identifier: MPL-2.0
// Owner-configured MCP integrations for Tet: authorized read-only tools and an observed change feed.
// Every operation opens its own short session, so nothing is shared between calls.
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createKata } from "./kata.mjs";

const TIMEOUT_MS = 30_000; // One deadline for a whole operation, including every page.
const MAX_RESPONSE_BYTES = 1_000_000; // Per HTTP response, error bodies included.
const MAX_TOOL_PAGES = 5;
const MAX_CHANGE_PAGES = 5;
const MAX_TEXT = 100_000;
const MAX_ARGS = 16_000;
const OVERLAP_MS = 60_000; // Consecutive change windows overlap to absorb clock skew and late records.
const MAX_SEEN = 500; // Record versions remembered to drop repeats from the overlap.
const OBSERVER_TOOLS = ["change_token", "read_changes"];
const FIELDS = new Set(["id", "name", "url", "tokenEnv", "spaces", "readTools", "observer", "taskSource"]);

class IntegrationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function fail(status, message) {
  throw new IntegrationError(status, message);
}

const short = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
const distinct = value => Array.isArray(value) && value.length <= 100 && new Set(value).size === value.length;

// HTTPS, or plain HTTP to this machine's loopback only. Never resolve a supplied name.
function trusted(url) {
  return !!url && !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)));
}

function declare(entry, index) {
  const { id, name, url, tokenEnv, spaces = ["personal"], readTools = [], observer = false, taskSource } = entry ?? {};
  const target = URL.parse(url);
  if (!entry || typeof entry !== "object" || Object.keys(entry).some(key => !FIELDS.has(key)) ||
      !short(id, 40) || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) ||
      !short(name?.trim?.(), 150) || !trusted(target) ||
      (tokenEnv !== undefined && !(short(tokenEnv, 128) && /^[A-Z_][A-Z0-9_]*$/.test(tokenEnv))) ||
      !distinct(spaces) || !spaces.length || !spaces.every(space => short(space, 200)) ||
      !distinct(readTools) || !readTools.every(tool => short(tool, 128) && !OBSERVER_TOOLS.includes(tool)) ||
      typeof observer !== "boolean" || (taskSource !== undefined && (taskSource !== "kata" || !tokenEnv))) {
    fail(400, `Integration ${index + 1} needs an id, a name and an HTTPS or loopback MCP url, ` +
      "with optional tokenEnv, spaces, readTools (without observer tools), observer and taskSource (kata with tokenEnv) only.");
  }
  const revision = createHash("sha256").update(JSON.stringify([target.href, tokenEnv ?? null])).digest("hex");
  return { id, name: name.trim(), url: target.href, origin: target.origin, tokenEnv,
    spaces: [...spaces], readTools: [...readTools], observer, taskSource, revision: revision.slice(0, 16) };
}

// Removes the credential from anything that came back, in its plain, JSON-escaped and URL-encoded forms.
function redactor(secret) {
  if (!secret) return value => value;
  const forms = new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]);
  for (const form of [...forms]) forms.add(form.replace(/%[0-9A-F]{2}/g, code => code.toLowerCase()));
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  return value => {
    if (value === undefined) return value;
    const json = ordered.reduce((text, form) => text.replaceAll(form, "[redacted]"), JSON.stringify(value));
    try {
      return JSON.parse(json);
    } catch {
      fail(502, "The integration answer was withheld because it could not be redacted.");
    }
  };
}

// Requests stay on the configured origin, carry the credential only there and never follow redirects.
function guardedFetch(origin, secret, scope, stop) {
  const refuse = message => {
    stop.abort(new IntegrationError(502, message));
    scope.throwIfAborted();
  };
  return async (input, init = {}) => {
    const url = new URL(input?.url ?? input);
    if (url.origin !== origin) refuse("The integration tried to leave its trusted origin.");
    const headers = new Headers(init.headers);
    if (secret) headers.set("authorization", `Bearer ${secret}`);
    const signal = init.signal ? AbortSignal.any([init.signal, scope]) : scope;
    const response = await fetch(url, { ...init, headers, signal, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      refuse("The integration answered with a redirect.");
    }
    if (!response.body || response.status === 204 || response.status === 205) return response;
    let size = 0;
    const body = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size <= MAX_RESPONSE_BYTES) return controller.enqueue(chunk);
        stop.abort(new IntegrationError(502, "The integration answer is too large."));
        controller.error(stop.signal.reason);
      },
    }));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

async function session(bank, signal, work) {
  const secret = bank.tokenEnv ? process.env[bank.tokenEnv]?.trim() ?? "" : "";
  if (bank.tokenEnv && !secret) fail(401, "This integration needs sign-in.");
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const stop = new AbortController();
  const scope = AbortSignal.any([deadline, stop.signal, ...(signal ? [signal] : [])]);
  const transport = new StreamableHTTPClientTransport(new URL(bank.url), {
    fetch: guardedFetch(bank.origin, secret, scope, stop),
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1 },
  });
  const client = new Client({ name: "tet", version: "1.0.0" });
  const options = { signal: scope, timeout: TIMEOUT_MS };
  const hide = redactor(secret);
  try {
    await client.connect(transport, options);
    return await work({
      hide,
      async tools() {
        const tools = [];
        let cursor;
        for (let page = 0; page < MAX_TOOL_PAGES; page++) {
          const result = await client.listTools(cursor ? { cursor } : undefined, options);
          tools.push(...result.tools);
          if (!(cursor = result.nextCursor)) return tools;
        }
        fail(502, "The integration lists too many tools.");
      },
      call: async (name, args) => hide(await client.callTool({ name, arguments: args }, undefined, options)),
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (stop.signal.aborted) throw stop.signal.reason;
    if (error instanceof IntegrationError) throw error;
    if (error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403)) {
      fail(401, "This integration needs sign-in.");
    }
    if (deadline.aborted) fail(504, "The integration did not answer in time.");
    fail(502, "The integration did not answer.");
  } finally {
    // Abort a slow DELETE through guardedFetch without holding up the caller.
    const cleanup = setTimeout(() => stop.abort(), 2000).unref();
    void transport.terminateSession().catch(() => {}).then(() => client.close())
      .catch(() => {}).finally(() => clearTimeout(cleanup));
  }
}

// A tool qualifies only when the server lists exactly one tool of that name and declares it read-only.
function readOnly(tools, name) {
  const found = tools.filter(tool => tool.name === name);
  return found.length === 1 && found[0].annotations?.readOnlyHint === true ? found[0] : null;
}

// A tool error is a failure, never an observation. Its (already redacted) text explains it briefly.
function readResult(result) {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const texts = blocks.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text);
  let text = texts.join("\n\n");
  if (result.isError) fail(502, `The integration tool failed: ${text.slice(0, 300) || "no details"}`);
  if (texts.length < blocks.length) text += `\n[${blocks.length - texts.length} non-text content blocks omitted]`;
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + "\n[truncated]";
  const structured = result.structuredContent;
  const keep = structured && typeof structured === "object" && JSON.stringify(structured).length <= MAX_TEXT;
  return { content: [{ type: "text", text }], ...(keep ? { structuredContent: structured } : {}) };
}

function feedData(result) {
  if (result.isError) fail(502, "The integration change feed failed.");
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  try {
    return JSON.parse(result.content?.filter(block => block?.type === "text").at(-1)?.text);
  } catch {
    fail(502, "The integration change feed is invalid.");
  }
}

function feedPage(data) {
  const { records, nextCursor } = data ?? {};
  if (!Array.isArray(records) || records.length > 100 || (nextCursor != null && !short(nextCursor, 2000))) {
    fail(502, "The integration change feed is invalid.");
  }
  return {
    nextCursor: nextCursor || null,
    records: records.map(record => {
      const { id, version, available = true, url, data } = record ?? {};
      if (!short(id, 500) || !short(version, 500) || typeof available !== "boolean") {
        fail(502, "The integration change feed is invalid.");
      }
      return { id, version, available, ...(typeof url === "string" ? { url } : {}), data: data ?? null };
    }),
  };
}

const instant = value => typeof value === "string" && !Number.isNaN(Date.parse(value));

// null starts a new baseline. A checkpoint from another revision of the integration does too.
function resumed(previous, revision) {
  if (previous == null) return null;
  const { revision: from, changeToken, asOf, since, cursor, seen } = previous;
  if (typeof from !== "string" || !instant(asOf) || !short(changeToken, 512) ||
      (cursor !== undefined && !(short(cursor, 2000) && instant(since))) ||
      !Array.isArray(seen) || seen.length > MAX_SEEN || !seen.every(digest => /^[0-9a-f]{16}$/.test(digest))) {
    fail(400, "This change checkpoint is invalid.");
  }
  return from === revision ? { changeToken, asOf, since, cursor, seen } : null;
}

const recordDigest = ({ id, version }) => createHash("sha256").update(`${id}\n${version}`).digest("hex").slice(0, 16);

export function createIntegrations(config = []) {
  if (!Array.isArray(config)) fail(400, "Integrations must be a list.");
  const banks = config.map(declare);
  if (new Set(banks.map(bank => bank.id)).size !== banks.length) fail(400, "Integration IDs must be unique.");
  const sources = banks.filter(bank => bank.taskSource);
  if (sources.length > 1) fail(400, "Choose one Kata task source.");

  function find(spaceId, id) {
    const bank = banks.find(bank => bank.id === id);
    if (!bank || !bank.spaces.includes(spaceId)) fail(404, "This integration is unavailable here.");
    return bank;
  }

  return {
    // Only the owner's proposal handler gets a close operation. Interactive tools still require readOnlyHint.
    kata: sources.length ? createKata((signal, work) => session(sources[0], signal, async ({ tools, call }) => {
      let listed = await tools();
      return work(async (name, args = {}) => {
        if (!readOnly(listed, name)) fail(502, "Kata does not offer the requested read.");
        const result = await call(name, args);
        // A deleted issue can still have an entry in the close audit.
        if (name === "kata.show" && result.isError && result.content?.[0]?.text?.startsWith("404 issue_not_found")) return null;
        if (result.isError || !result.structuredContent) fail(502, "Kata could not complete the read.");
        if (name.startsWith("kata.load_")) listed = await tools();
        return result.structuredContent;
      }, async args => {
        const result = await call("kata.close", args);
        if (result.isError || !result.structuredContent) fail(502, "Kata could not close this task.");
        return result.structuredContent;
      });
    })) : null,

    list(spaceId) {
      return banks.filter(bank => bank.spaces.includes(spaceId))
        .map(({ id, name, observer, revision, readTools }) => ({ id, name, observer, revision, readTools }));
    },

    async inspect(spaceId, id, signal) {
      const bank = find(spaceId, id);
      try {
        return await session(bank, signal, async ({ tools, hide }) => {
          const listed = await tools();
          return hide({
            status: "available",
            tools: bank.readTools.map(name => readOnly(listed, name)).filter(Boolean)
              .map(({ name, description, inputSchema }) => ({ name,
                description: typeof description === "string" ? description.slice(0, 2000) : "", inputSchema })),
          });
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        return { status: error.status === 401 ? "needs_sign_in" : "unavailable", tools: [] };
      }
    },

    async read(spaceId, id, tool, args, signal) {
      const bank = find(spaceId, id);
      if (typeof tool !== "string" || !bank.readTools.includes(tool)) {
        fail(403, "This tool is not an authorized read for this integration.");
      }
      args ??= {};
      let json;
      try {
        if (typeof args === "object" && !Array.isArray(args)) json = JSON.stringify(args);
      } catch {}
      if (!json || json.length > MAX_ARGS) fail(400, "Read arguments must be a small JSON object.");
      return session(bank, signal, async ({ tools, call }) => {
        if (!readOnly(await tools(), tool)) fail(403, "The integration does not offer this tool as a read.");
        return readResult(await call(tool, JSON.parse(json)));
      });
    },

    async changes(spaceId, id, previous, signal) {
      const bank = find(spaceId, id);
      if (!bank.observer) fail(403, "This integration is not observed.");
      const last = resumed(previous, bank.revision);
      return session(bank, signal, async ({ tools, call }) => {
        const listed = await tools();
        if (!OBSERVER_TOOLS.every(name => readOnly(listed, name))) {
          fail(502, "The integration does not offer a read-only change feed.");
        }
        const { token: changeToken } = feedData(await call("change_token", {})) ?? {};
        if (!short(changeToken, 512)) fail(502, "The integration change feed is invalid.");
        // Taken after the token, so a window ending here covers everything the token reflects.
        const at = new Date().toISOString();
        const { revision } = bank;
        if (!last || (!last.cursor && last.changeToken === changeToken)) {
          return { records: [], checkpoint: { revision, changeToken, asOf: at, seen: last?.seen ?? [] } };
        }
        // A pending window keeps the token it started with: once read to the end, it covers that token.
        const window = last.cursor ? { since: last.since, asOf: last.asOf }
          : { since: new Date(Date.parse(last.asOf) - OVERLAP_MS).toISOString(), asOf: at };
        const covered = last.cursor ? last.changeToken : changeToken;
        let cursor = last.cursor ?? null;
        const seen = new Set(last.seen);
        const records = [];
        for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
          const result = feedPage(feedData(await call("read_changes", { ...window, ...(cursor ? { cursor } : {}) })));
          // Versions already returned (from the overlap) are skipped. Unavailable records always pass.
          for (const record of result.records) {
            const digest = recordDigest(record);
            if (record.available && seen.has(digest)) continue;
            if (record.available) seen.add(digest);
            records.push(record);
          }
          if (!(cursor = result.nextCursor)) break;
        }
        const checkpoint = { revision, changeToken: covered, asOf: window.asOf,
          ...(cursor ? { since: window.since, cursor } : {}), seen: [...seen].slice(-MAX_SEEN) };
        return { records, checkpoint };
      });
    },
  };
}
