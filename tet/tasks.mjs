// SPDX-License-Identifier: MPL-2.0
// Embedded Nostreka Tasks (ntsk) daemon supervision and allowlisted HTTP proxy.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { fail } from "../shared/seszat.mjs";
import { awaitsAcceptance, needsNoQuestion } from "./task-board.mjs";

const DEFAULT_BINARY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "ntsk");
const STARTUP_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 8_000;
const REQUEST_TIMEOUT_MS = 30_000;
const RPC_TIMEOUT_MS = 25_000;
const SSE_CONNECT_TIMEOUT_MS = 10_000;
export const MAX_REQUEST_BYTES = 1 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_CHARS = 4096;

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PATCH", "DELETE"]);
export const ALLOWED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "last-event-id",
  "if-none-match",
  "if-match",
  "idempotency-key",
  "x-idempotency-key",
  "x-kata-confirm",
  "x-seszat-thread-id",
];
export const ALLOWED_RESPONSE_HEADERS = [
  "content-type",
  "etag",
  "retry-after",
  "vary",
  "x-request-id",
];

// Ordinary ledger routes only. Token admin, web UI sessions/daemons, federation,
// external connectors/bridges, issue-sync, bulk imports, purge, author rewrite,
// debug/pprof and openapi stay rejected by default.
const ALLOWED_ROUTES = [
  { methods: ["GET"], pattern: /^\/api\/v1\/(?:ping|health|instance)$/ },
  { methods: ["GET", "POST"], pattern: /^\/api\/v1\/projects$/ },
  { methods: ["POST"], pattern: /^\/api\/v1\/projects\/resolve$/ },
  { methods: ["GET", "PATCH", "DELETE"], pattern: /^\/api\/v1\/projects\/[^/]+$/ },
  { methods: ["POST"], pattern: /^\/api\/v1\/projects\/[^/]+\/(?:restore|merge|metadata)$/ },
  { methods: ["DELETE"], pattern: /^\/api\/v1\/projects\/[^/]+\/aliases\/[^/]+$/ },
  { methods: ["GET"], pattern: /^\/api\/v1\/projects\/[^/]+\/(?:labels|ready|search|digest|events)$/ },
  { methods: ["GET", "POST"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues$/ },
  { methods: ["GET", "PATCH"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+$/ },
  { methods: ["GET"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/graph$/ },
  {
    methods: ["POST"],
    pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/actions\/(?:close|reopen|claim|assign|unassign|priority|move|delete|restore)$/,
  },
  { methods: ["GET"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/lease$/ },
  {
    methods: ["POST"],
    pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/lease\/actions\/(?:acquire|renew|release|force_release)$/,
  },
  { methods: ["POST"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/comments$/ },
  { methods: ["PATCH"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/comments\/[^/]+$/ },
  { methods: ["POST"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/links$/ },
  { methods: ["DELETE"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/links\/[^/]+$/ },
  { methods: ["POST"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/labels$/ },
  { methods: ["DELETE"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/labels\/[^/]+$/ },
  { methods: ["POST"], pattern: /^\/api\/v1\/projects\/[^/]+\/issues\/[^/]+\/metadata$/ },
  { methods: ["GET", "POST"], pattern: /^\/api\/v1\/projects\/[^/]+\/recurrences$/ },
  { methods: ["GET", "PATCH", "DELETE"], pattern: /^\/api\/v1\/projects\/[^/]+\/recurrences\/[^/]+$/ },
  { methods: ["GET"], pattern: /^\/api\/v1\/(?:issues|ready|digest|audit\/closes|events)$/ },
  { methods: ["GET"], pattern: /^\/api\/v1\/issues\/[^/]+$/ },
  { methods: ["GET", "HEAD"], pattern: /^\/api\/v1\/events\/stream$/ },
];

function secretForms(secret) {
  if (!secret) return [];
  const forms = new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]);
  for (const form of [...forms]) forms.add(form.replace(/%[0-9A-F]{2}/g, code => code.toLowerCase()));
  return [...forms].sort((a, b) => b.length - a.length);
}

function redactText(text, secret) {
  if (!secret || !text) return text;
  let out = text;
  for (const form of secretForms(secret)) {
    if (out.includes(form)) out = out.replaceAll(form, "[redacted]");
  }
  return out;
}

function redactJson(value, secret) {
  if (!secret || value === undefined) return value;
  const raw = JSON.stringify(value);
  const redacted = redactText(raw, secret);
  if (redacted === raw) return value;
  try {
    return JSON.parse(redacted);
  } catch {
    fail(502, "Tasks response could not be redacted.");
  }
}

export function isAllowedTasksRoute(method, rawPath) {
  if (typeof method !== "string" || !ALLOWED_METHODS.has(method)) return false;
  if (typeof rawPath !== "string" || !rawPath.startsWith("/api/v1/")) return false;
  if (/[\x00-\x1f\x7f\\?#]/.test(rawPath) || rawPath.includes("//") || /%(?:2e|2f|5c|00)/i.test(rawPath)) {
    return false;
  }
  try {
    if (new URL(rawPath, "http://127.0.0.1").pathname !== rawPath) return false;
  } catch {
    return false;
  }
  const segments = rawPath.split("/").slice(1);
  if (segments.some(seg => !seg || seg === "." || seg === "..")) return false;
  return ALLOWED_ROUTES.some(route => route.methods.includes(method) && route.pattern.test(rawPath));
}

export function isProjectMutation(method, pathname) {
  if (method === "POST" && pathname === "/api/v1/projects") return true;
  if ((method === "PATCH" || method === "DELETE") && /^\/api\/v1\/projects\/[^/]+$/.test(pathname)) return true;
  if (method === "POST" && /^\/api\/v1\/projects\/[^/]+\/(?:restore|merge)$/.test(pathname)) return true;
  return false;
}

export function parseTasksProxyPath(url, prefix = "/tasks") {
  if (typeof url !== "string" || !url.startsWith("/")) return null;
  const queryAt = url.indexOf("?");
  const rawPath = queryAt === -1 ? url : url.slice(0, queryAt);
  const search = queryAt === -1 ? "" : url.slice(queryAt);
  if (/[\x00-\x1f\x7f#]/.test(search)) return null;
  if (!rawPath.startsWith(prefix + "/")) return null;
  const pathname = rawPath.slice(prefix.length);
  return { pathname, search };
}

async function readBoundedBody(stream, limit, signal, status, message) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) fail(status, message);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function createTasksClient(getEndpoint) {
  return {
    endpoint: getEndpoint,
    async request(method, path, { body, signal, timeoutMs = REQUEST_TIMEOUT_MS, ifMatch, once } = {}) {
      const { baseUrl, token } = await getEndpoint(signal);
      const deadline = AbortSignal.timeout(timeoutMs);
      const scope = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const headers = new Headers({
        accept: "application/json",
        "accept-encoding": "identity",
      });
      if (token) headers.set("authorization", `Bearer ${token}`);
      // Writes only on the revision that was read, and creates only once however often it is asked.
      if (ifMatch) headers.set("if-match", ifMatch);
      if (once) headers.set("idempotency-key", once);
      let payload;
      if (body !== undefined) {
        headers.set("content-type", "application/json");
        payload = JSON.stringify(body);
      }
      let response;
      try {
        response = await fetch(`${baseUrl}${path}`, {
          method,
          headers,
          body: payload,
          signal: scope,
          redirect: "manual",
        });
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        if (deadline.aborted) fail(504, "Tasks ledger did not answer in time.");
        fail(502, "Tasks ledger is unavailable.");
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        fail(502, "Unexpected tasks redirect.");
      }
      const raw = response.body
        ? await readBoundedBody(response.body, MAX_RESPONSE_BYTES, scope, 502, "Tasks response is too large.")
        : Buffer.alloc(0);
      if (response.status === 404) return { status: 404, data: null };
      if (ifMatch && response.status === 412) return { status: 412, data: null };
      if (response.status === 401 || response.status === 403) fail(502, "Tasks ledger rejected internal credentials.");
      if (response.status < 200 || response.status >= 300) fail(502, "Tasks ledger request failed.");
      if (!raw.length) return { status: response.status, data: null };
      let parsed;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        fail(502, "Invalid tasks ledger response.");
      }
      return { status: response.status, data: redactJson(parsed, token) };
    },
  };
}

const refusal = async (tasks, method, pathname, body, signal, reasonsIn) => {
  const client = createTasksClient(tasks.endpoint);
  return await awaitsAcceptance(client, method, pathname, signal) ?? await needsNoQuestion(client, method, pathname, body, signal, reasonsIn);
};

// The ledger's own form of an error, so that ntsk shows the reason. Checks what an agent writes and can replace the body.
async function checkedWrite(beforeWrite, write, signal) {
  try {
    return { body: await beforeWrite?.(write, signal) ?? write.body };
  } catch (error) {
    signal?.throwIfAborted();
    if (![400, 401, 403, 404, 409, 413, 503].includes(error.status)) throw error;
    return { refused: { status: error.status === 401 ? 503 : error.status, error: { code: "source_refused", message: error.message } } };
  }
}

// Only a successful claim identifies the thread doing the work, and a successful close the one that finished it.
// Comments also add thread links.
function ownership(record, method, path, headers, status, raw) {
  if (!record || method !== "POST" || status < 200 || status >= 300) return;
  const action = /\/actions\/(claim|unassign|assign|close|delete)$/.exec(path)?.[1];
  if (!action) return;
  let issue;
  try { issue = JSON.parse(raw).issue; } catch { return; }
  const threadId = headers?.["x-seszat-thread-id"];
  if (issue?.uid) record(issue.uid, action === "claim" ? threadId : undefined, action === "close" ? threadId : undefined);
}

export async function proxyTasksRequest(request, response, tasks, {
  signal,
  prefix = "/tasks",
  onProjectMutation,
  beforeWrite, onOwnership,
  reasonsIn,
} = {}) {
  const method = request.method ?? "";
  const parsed = parseTasksProxyPath(request.url ?? "", prefix);
  if (!parsed || !isAllowedTasksRoute(method, parsed.pathname)) {
    response.writeHead(403, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(JSON.stringify({ error: "Tasks route not allowed." }));
    return;
  }

  let body;
  if (method !== "GET" && method !== "HEAD") {
    body = await readBoundedBody(request, MAX_REQUEST_BYTES, signal, 413, "Tasks request is too large.");
  }

  let refused = await refusal(tasks, method, parsed.pathname, body, signal, reasonsIn);
  if (!refused) ({ refused, body } = await checkedWrite(beforeWrite, { method, pathname: parsed.pathname, headers: request.headers, body }, signal));
  if (refused) {
    response.writeHead(refused.status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    response.end(JSON.stringify(refused));
    return;
  }

  const { baseUrl, token } = await tasks.endpoint(signal);
  const sse = method === "GET" && parsed.pathname === "/api/v1/events/stream";
  const connectTimeout = new AbortController();
  const timeoutMs = sse ? SSE_CONNECT_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  const timer = setTimeout(() => connectTimeout.abort(new Error("timeout")), timeoutMs);
  timer.unref?.();

  const headers = new Headers({ "accept-encoding": "identity" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  for (const name of ALLOWED_REQUEST_HEADERS) {
    const value = request.headers[name];
    if (typeof value === "string" && value.length <= 2048) headers.set(name, value);
  }

  const upstreamAbort = new AbortController();
  const onClientAbort = () => upstreamAbort.abort(signal?.reason ?? new Error("aborted"));
  const onTimeoutAbort = () => upstreamAbort.abort(connectTimeout.signal.reason ?? new Error("timeout"));
  signal?.addEventListener("abort", onClientAbort, { once: true });
  connectTimeout.signal.addEventListener("abort", onTimeoutAbort, { once: true });
  if (signal?.aborted) onClientAbort();

  let upstream;
  try {
    upstream = await fetch(`${baseUrl}${parsed.pathname}${parsed.search}`, {
      method,
      headers,
      body: body && body.length > 0 ? body : undefined,
      signal: upstreamAbort.signal,
      redirect: "manual",
    });
  } catch (error) {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onClientAbort);
    connectTimeout.signal.removeEventListener("abort", onTimeoutAbort);
    if (signal?.aborted) return;
    if (connectTimeout.signal.aborted) fail(504, "Tasks ledger did not answer in time.");
    fail(502, "Tasks ledger is unavailable.");
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onClientAbort);
    connectTimeout.signal.removeEventListener("abort", onTimeoutAbort);
    await upstream.body?.cancel().catch(() => {});
    fail(502, "Unexpected tasks redirect.");
  }

  const outHeaders = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  for (const name of ALLOWED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) outHeaders[name] = value;
  }

  if (sse && upstream.ok && upstream.body) {
    clearTimeout(timer);
    connectTimeout.signal.removeEventListener("abort", onTimeoutAbort);
    request.setTimeout?.(0);
    response.setTimeout?.(0);
    outHeaders["Connection"] = "keep-alive";
    outHeaders["X-Accel-Buffering"] = "no";
    response.writeHead(upstream.status, outHeaders);
    response.flushHeaders?.();
    const forms = secretForms(token);
    const reader = upstream.body.getReader();
    try {
      while (!signal?.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        let chunk = Buffer.from(value);
        if (forms.length && forms.some(form => chunk.includes(form))) {
          chunk = Buffer.from(redactText(chunk.toString("utf8"), token), "utf8");
        }
        if (!response.write(chunk) && !signal?.aborted) {
          await new Promise(resolve => response.once("drain", resolve));
        }
      }
    } catch {
      // Client disconnect or daemon shutdown ends the SSE stream cleanly.
    } finally {
      signal?.removeEventListener("abort", onClientAbort);
      await reader.cancel().catch(() => {});
      if (!response.writableEnded) response.end();
    }
    return;
  }

  try {
    let raw = Buffer.alloc(0);
    if (method !== "HEAD" && upstream.status !== 204 && upstream.status !== 304 && upstream.body) {
      raw = await readBoundedBody(
        upstream.body,
        MAX_RESPONSE_BYTES,
        upstreamAbort.signal,
        502,
        "Tasks response is too large.",
      );
      const forms = secretForms(token);
      if (forms.length && forms.some(form => raw.includes(form))) {
        raw = Buffer.from(redactText(raw.toString("utf8"), token), "utf8");
      }
    } else {
      await upstream.body?.cancel().catch(() => {});
    }
    if (signal?.aborted) return;
    ownership(onOwnership, method, parsed.pathname, request.headers, upstream.status, raw);
    response.writeHead(upstream.status, outHeaders);
    if (method === "HEAD" || upstream.status === 204 || upstream.status === 304) {
      response.end();
    } else {
      response.end(raw);
    }
    if (upstream.status >= 200 && upstream.status < 300 && isProjectMutation(method, parsed.pathname)) {
      onProjectMutation?.();
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onClientAbort);
    connectTimeout.signal.removeEventListener("abort", onTimeoutAbort);
  }
}

export async function proxyTasksRpc(params, tasks, { signal, onProjectMutation, beforeWrite, onOwnership, reasonsIn } = {}) {
  if (!tasks) fail(503, "Tasks ledger is unavailable.");
  const { method, pathname, search = "", headers: rawHeaders = {}, bodyBase64 } = params ?? {};
  if (typeof method !== "string" || typeof pathname !== "string" ||
      pathname === "/api/v1/events/stream" || !isAllowedTasksRoute(method, pathname)) {
    fail(403, "Tasks route not allowed.");
  }
  if (typeof search !== "string" || search.length > MAX_SEARCH_CHARS ||
      (search && !search.startsWith("?")) || /[\x00-\x1f\x7f#]/.test(search)) {
    fail(400, "Invalid Tasks query.");
  }
  let body;
  if (bodyBase64 !== undefined && bodyBase64 !== null && bodyBase64 !== "") {
    if (method === "GET" || method === "HEAD") fail(400, "Tasks request body not allowed.");
    if (typeof bodyBase64 !== "string" || bodyBase64.length > Math.ceil(MAX_REQUEST_BYTES * 4 / 3) + 4 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(bodyBase64) || bodyBase64.length % 4 !== 0) {
      fail(400, "Invalid Tasks request body.");
    }
    body = Buffer.from(bodyBase64, "base64");
    if (body.length > MAX_REQUEST_BYTES) fail(413, "Tasks request is too large.");
  }
  let refused = await refusal(tasks, method, pathname, body, signal, reasonsIn);
  if (!refused) ({ refused, body } = await checkedWrite(beforeWrite, { method, pathname, headers: rawHeaders ?? {}, body }, signal));
  if (refused) return { status: refused.status, headers: { "content-type": "application/json" },
    bodyBase64: Buffer.from(JSON.stringify(refused)).toString("base64") };
  const { baseUrl, token } = await tasks.endpoint(signal);
  const headers = new Headers({ "accept-encoding": "identity" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)) {
    for (const name of ALLOWED_REQUEST_HEADERS) {
      const value = rawHeaders[name];
      if (typeof value === "string" && value.length <= 2048 && !/[\r\n\0]/.test(value)) {
        headers.set(name, value);
      }
    }
  }
  const deadline = AbortSignal.timeout(RPC_TIMEOUT_MS);
  const scope = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let upstream;
  try {
    upstream = await fetch(`${baseUrl}${pathname}${search}`, {
      method,
      headers,
      body: body && body.length > 0 ? body : undefined,
      signal: scope,
      redirect: "manual",
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    if (deadline.aborted) fail(504, "Tasks ledger did not answer in time.");
    fail(502, "Tasks ledger is unavailable.");
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => {});
    fail(502, "Unexpected tasks redirect.");
  }
  const outHeaders = {};
  for (const name of ALLOWED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) outHeaders[name] = value;
  }
  let raw = Buffer.alloc(0);
  if (method !== "HEAD" && upstream.status !== 204 && upstream.status !== 304 && upstream.body) {
    raw = await readBoundedBody(upstream.body, MAX_RESPONSE_BYTES, scope, 502, "Tasks response is too large.");
    const forms = secretForms(token);
    if (forms.length && forms.some(form => raw.includes(form))) {
      raw = Buffer.from(redactText(raw.toString("utf8"), token), "utf8");
    }
  } else {
    await upstream.body?.cancel().catch(() => {});
  }
  ownership(onOwnership, method, pathname, rawHeaders, upstream.status, raw);
  if (upstream.status >= 200 && upstream.status < 300 && isProjectMutation(method, pathname)) {
    onProjectMutation?.();
  }
  return {
    status: upstream.status,
    headers: outHeaders,
    bodyBase64: raw.length ? raw.toString("base64") : "",
  };
}

export async function startTasksDaemon({ binary = DEFAULT_BINARY, dir }) {
  if (!dir) fail(400, "Missing Tasks data directory.");
  const tasksDir = join(dir, "tasks");
  mkdirSync(tasksDir, { recursive: true, mode: 0o700 });
  const dbPath = join(tasksDir, "tasks.db");

  let child = null;
  let active = null;
  let starting = null;
  let closing = false;
  let closePromise = null;
  let restartTimer = null;
  let backoffMs = 1000;

  async function spawnOnce() {
    if (closing) fail(503, "Tasks ledger is shutting down.");
    const token = randomBytes(32).toString("base64url");
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: tasksDir,
      NTSK_HOME: tasksDir,
      NTSK_DSN: dbPath,
      NTSK_AUTH_TOKEN: token,
      NTSK_TELEMETRY_ENABLED: "0",
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    };
    const proc = spawn(binary, ["daemon", "start", "--foreground", "--listen", "127.0.0.1:0"], {
      cwd: tasksDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;

    let readyResolve, readyReject;
    const listenReady = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    let settled = false;
    let tail = "";
    const onData = chunk => {
      tail = (tail + chunk.toString("utf8")).slice(-4096);
      if (settled) return;
      const match = /listening on (?:http:\/\/)?(127\.0\.0\.1:(\d+))/.exec(tail);
      if (match) {
        settled = true;
        readyResolve(`http://${match[1]}`);
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);

    proc.once("error", error => {
      if (!settled) {
        settled = true;
        readyReject(error);
      }
    });

    proc.once("exit", (code, sig) => {
      if (child === proc) child = null;
      if (active?.proc === proc) active = null;
      if (!settled) {
        settled = true;
        readyReject(new Error(`ntsk daemon exited before ready (${code ?? sig})`));
      }
      if (!closing) scheduleRestart();
    });

    const startupDeadline = AbortSignal.timeout(STARTUP_TIMEOUT_MS);
    try {
      const baseUrl = await Promise.race([
        listenReady,
        new Promise((_, reject) => {
          startupDeadline.addEventListener("abort", () => reject(new Error("ntsk daemon startup timed out")), { once: true });
        }),
      ]);
      // Confirm the daemon accepts our per-run bearer before exposing the endpoint.
      const ping = await fetch(`${baseUrl}/api/v1/ping`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json", "accept-encoding": "identity" },
        signal: startupDeadline,
        redirect: "manual",
      });
      await ping.body?.cancel().catch(() => {});
      if (!ping.ok) throw new Error(`ntsk daemon ping failed (${ping.status})`);
      if (closing) {
        await terminateChild(proc);
        fail(503, "Tasks ledger is shutting down.");
      }
      active = { baseUrl, token, proc };
      backoffMs = 1000;
      return active;
    } catch (error) {
      await terminateChild(proc);
      if (child === proc) child = null;
      if (active?.proc === proc) active = null;
      throw error;
    }
  }

  function scheduleRestart() {
    if (closing || restartTimer || starting) return;
    const wait = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 15_000);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (closing) return;
      starting = spawnOnce().catch(() => {
        if (!closing) scheduleRestart();
      }).finally(() => {
        starting = null;
      });
    }, wait);
    restartTimer.unref?.();
  }

  async function terminateChild(proc) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = new Promise(resolve => proc.once("exit", resolve));
    try {
      proc.kill("SIGTERM");
    } catch {
      return;
    }
    const timeout = new AbortController();
    const won = await Promise.race([
      exited.then(() => true),
      delay(SHUTDOWN_TIMEOUT_MS, false, { signal: timeout.signal }).catch(() => false),
    ]);
    timeout.abort();
    if (!won && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {}
      await exited;
    }
  }

  async function endpoint(signal) {
    if (closing) fail(503, "Tasks ledger is shutting down.");
    if (active) return { baseUrl: active.baseUrl, token: active.token };
    if (starting) {
      await Promise.race([
        starting,
        ...(signal ? [new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))] : []),
      ]);
      if (active) return { baseUrl: active.baseUrl, token: active.token };
    }
    fail(503, "Tasks ledger is temporarily unavailable.");
  }

  starting = spawnOnce();
  try {
    await starting;
  } finally {
    starting = null;
  }

  const client = createTasksClient(endpoint);
  return {
    endpoint,
    request: client.request,
    async close() {
      if (closePromise) return closePromise;
      closing = true;
      active = null;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      closePromise = (async () => {
        await terminateChild(child);
        await starting?.catch(() => {});
        await terminateChild(child);
        child = null;
      })();
      return closePromise;
    },
  };
}
