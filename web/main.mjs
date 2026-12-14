// SPDX-License-Identifier: MPL-2.0
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, request } from "node:http";
import { parseArgs } from "node:util";
import { fail } from "../shared/seszat.mjs";
import { owner } from "../connect/owner.mjs";
import { readConfig } from "../tet/devices.mjs";
import { sessions } from "./access.mjs";
import { attach, connect } from "./host.mjs";
import { previewPolicy } from "../client/pages.mjs";

function assets() {
  const result = new Map();
  const types = { js: "text/javascript", css: "text/css", html: "text/html", svg: "image/svg+xml", woff2: "font/woff2" };
  for (const dir of ["../client/view/", "./page/"]) {
    const base = new URL(dir, import.meta.url);
    for (const name of readdirSync(base)) {
      if (dir.startsWith("..") && ["file.html", "file.js", "file.css", "bridge.js", "index.html"].includes(name)) continue;
      const type = types[name.split(".").at(-1)];
      if (typeof type !== "string") continue;
      result.set(name === "index.html" ? "/" : "/" + name, { type, bytes: readFileSync(new URL(name, base)) });
    }
  }
  return result;
}

async function body(req, limit = 75 * 1024 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) fail(413, "Choose a smaller attachment.");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch { /* Invalid JSON. */ }
  fail(400, "Invalid request.");
}

// Native clients authenticate to Tet with their own revocable grants.
// The web session and its service credentials cannot authorize this route.
async function callTet(req, res, path, signal) {
  const { authorization } = req.headers;
  if (req.headers.origin || req.headers["sec-fetch-site"] || !/^Bearer [\w-]{32,128}$/.test(authorization)) {
    fail(401, "Reconnect to Tet.");
  }
  if (req.headers["content-type"] !== "application/json") fail(400, "Invalid request.");
  const { connect, port, socket } = readConfig(path);
  if (!connect) fail(403, "Tet is unavailable.");
  const response = await new Promise((resolve, reject) => {
    const call = request({
      ...(socket ? { socketPath: socket } : { hostname: "127.0.0.1", port }),
      method: "POST", path: "/call", headers: { authorization, "Content-Type": "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
    }, resolve);
    call.on("error", reject);
    req.pipe(call);
  });
  res.writeHead(response.statusCode, { "Content-Type": "application/json" });
  response.on("error", () => res.destroy());
  response.pipe(res);
}

function listen(origin, clients, host, authorized, operator, binding, checkAccess) {
  const files = assets();
  const index = files.get("/");
  const page = index.bytes.toString().replace('name="connect" content=""',
    'name="connect" content="' + (operator?.origin ?? "") + '"');
  index.bytes = Buffer.from(page);
  return createServer({ maxHeaderSize: 8192, requestTimeout: 60_000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", req.url === "/preview.html" ? previewPolicy :
      "default-src 'none'; script-src 'self'; style-src 'self'; " +
      "connect-src 'self'; img-src 'self' blob: data:; frame-src blob: 'self'; font-src 'self'; " +
      "form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    function reply(status, data) {
      if (abort.signal.aborted) return;
      const json = JSON.stringify(data);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(json);
    }
    try {
      if (req.method === "GET" && req.url === "/healthz") return reply(200, { ok: true });
      if (req.headers.host !== origin.host) fail(403, "Unexpected host.");
      if (operator?.tetConfig && req.method === "POST" && req.url === "/call") {
        checkAccess();
        return await callTet(req, res, operator.tetConfig, abort.signal);
      }
      const asset = files.get(req.url);
      if (req.method === "GET" && asset) {
        res.writeHead(200, { "Content-Type": asset.type + "; charset=utf-8" });
        return res.end(asset.bytes);
      }
      if (operator && req.method === "POST" && req.url === "/connect") {
        if (req.headers.origin !== operator.origin ||
            req.headers["content-type"] !== "application/x-www-form-urlencoded" ||
            Number(req.headers["content-length"]) !== 50) fail(403, "Open this host through Connect.");
        let form = "";
        for await (const chunk of req) form += chunk;
        const ticket = /^ticket=([\w-]{43})$/.exec(form)?.[1];
        if (!ticket) fail(400, "Invalid sign-in request.");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(page.replace("</head>", '<meta name="ticket" content="' + ticket + '"></head>'));
      }
      const action = /^\/api\/(begin|session|logout|open|poll|call|close|search|resolve)$/.exec(req.url)?.[1];
      if (!action || req.method !== "POST") fail(404, "Not found.");
      if (req.headers.origin !== origin.origin || req.headers["content-type"] !== "application/json") {
        fail(403, "Use this host's web app.");
      }
      checkAccess();
      const begin = action === "begin";
      if (begin && operator) {
        const { ticket } = await body(req, 1024);
        if (!/^[\w-]{43}$/.test(ticket) || !await operator.redeem(ticket).catch(() => false)) {
          fail(401, "Sign in through Connect.");
        }
      }
      const client = clients.authenticate(req.headers.authorization, origin.origin, begin, binding);
      const { id, approved, expires } = client;
      if (action === "begin" || action === "session") return reply(200, { id, approved: !!approved, expires });
      if (action === "logout") {
        clients.remove(id);
        host()?.revoke(id);
        return reply(200, {});
      }
      if (!approved) fail(403, "This browser is waiting for approval.");
      const data = await body(req);
      if (!authorized(client)) fail(401, "Access ended.");
      const running = host();
      if (!running) fail(503, "This host is offline.");
      const value = action === "open" ? await running.open(client, data) :
        await running.request(client, action, data, abort.signal);
      checkAccess();
      if (!authorized(client)) fail(401, "Access ended.");
      if (host() !== running) fail(503, "This host is offline.");
      reply(200, { value });
    } catch (error) {
      const known = [400, 401, 403, 404, 409, 410, 413, 429, 502, 503].includes(error.status);
      reply(known ? error.status : 500, { error: known ? error.message : "Could not complete the request." });
    }
  });
}

async function main(home, args) {
  process.umask(0o077);
  if (["list", "approve", "revoke"].includes(args[0]) && args.length <= 2) {
    const clients = sessions(home);
    try { return clients.command(...args); } finally { clients.close(); }
  }
  const { values } = parseArgs({ args, options: {
    connect: { type: "string" }, port: { type: "string", default: "4822" }, "host-only": { type: "boolean" },
  } });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid web port.");
  const operator = values.connect && await owner(values.connect).web();
  const url = process.env.NOSTREKA_WEB_ORIGIN || operator?.webOrigin || "http://127.0.0.1:" + port;
  const origin = new URL(url);
  const local = origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (url !== origin.origin || (!local && origin.protocol !== "https:")) throw new Error("Set a bare HTTPS web origin.");
  if (operator && operator.webOrigin !== url) throw new Error("Web origin differs from Connect enrollment.");
  const bind = process.env.NOSTREKA_WEB_BIND ?? "127.0.0.1";
  if (bind !== "127.0.0.1" && (bind !== "0.0.0.0" || local)) throw new Error("Use a private HTTPS proxy for web access.");
  const web = operator?.web;
  if (web && values["host-only"]) throw new Error("Use either assigned hosts or a local host.");
  const clients = sessions(home, !!web);
  const binding = JSON.stringify([clients.environment, url, operator?.id, operator?.accountId, !!values["host-only"],
    web?.hosts.map(h => [h.environmentId, h.url, h.person?.subject]), web?.tet?.owner, web?.tet?.homeEnvironmentId]);
  let access = true;
  function checkAccess() {
    if (access === false) fail(401, "Access ended.");
  }
  const authorized = client => {
    try {
      const row = clients.current(client.digest, origin.origin);
      return access !== false && row?.approved && row.id === client.id;
    } catch { return false; }
  };
  let monitor, host, retry;
  let closing = false;
  function offline() {
    host?.dispose();
    host = null;
    if (!closing) retry = setTimeout(() => start().catch(offline), 4000);
  }
  async function start() {
    let ended = false;
    if (web) {
      host = await connect(web, authorized);
      return;
    }
    const link = await attach(home, !!values["host-only"], clients.environment, () => {
      ended = true;
      if (monitor === link) offline();
    });
    try {
      const { environmentId, origin, access: token, tet } = link.frame;
      const next = await connect({ hosts: [{ environmentId, name: "Nostreka AI", url: origin,
        auth: { type: "bearer", token } }], tet }, authorized);
      if (ended || closing) {
        next.dispose();
        throw new Error("The service stopped.");
      }
      monitor = link;
      host = next;
    } catch (error) {
      link.close();
      throw error;
    }
  }
  const server = listen(origin, clients, () => host, authorized, operator, binding, checkAccess);
  let recheck;
  async function checkOperator() {
    const trusted = await operator.check().catch(() => null);
    if (closing) return;
    // A temporary outage does not revoke a local grant. New sign-ins still need a live ticket.
    if (trusted === false) {
      access = false;
      clients.expire(origin.origin);
      return;
    }
    recheck = setTimeout(checkOperator, trusted ? 30_000 : 5000);
  }
  function close() {
    if (closing) return;
    closing = true;
    clearTimeout(retry);
    clearTimeout(recheck);
    server.close();
    server.closeAllConnections();
    host?.dispose();
    monitor?.close();
    clients.close();
  }
  try {
    await start();
    if (operator) recheck = setTimeout(checkOperator, 30_000);
    server.listen(port, bind);
    await once(server, "listening");
    console.log("Nostreka AI web ready at", origin.origin);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, close);
  } catch (error) {
    close();
    throw error;
  }
}

main(process.env.NOSTREKA_HOME, process.argv.slice(2)).catch(error => {
  console.error(error.message || "Web unavailable. Start the personal service first.");
  process.exitCode = 1;
});
