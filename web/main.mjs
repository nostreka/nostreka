// SPDX-License-Identifier: MPL-2.0
import { once } from "node:events";
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { fail } from "../shared/seszat.mjs";
import { sessions } from "./access.mjs";
import { attach, connect } from "./host.mjs";
import { geckoPolicy, previewPolicy, publicAsset, serveAsset } from "../client/pages.mjs";

function assets() {
  const result = new Map();
  result.set("/NOTICES.txt", publicAsset("NOTICES.txt", new URL("../client/NOTICES", import.meta.url)));
  for (const dir of ["../client/view/", "./page/"]) {
    const base = new URL(dir, import.meta.url);
    for (const name of readdirSync(base)) {
      if (dir.startsWith("..") && ["file.html", "file.js", "file.css", "bridge.js", "index.html"].includes(name)) continue;
      const asset = publicAsset(name, new URL(name, base));
      if (asset) result.set(name === "index.html" ? "/" : "/" + name, asset);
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

function listen(origin, clients, host, authorized) {
  const files = assets();
  return createServer({ maxHeaderSize: 8192, requestTimeout: 60_000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", req.url === "/preview.html" ? previewPolicy : req.url === "/gecko.html" ? geckoPolicy :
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
      const asset = files.get(req.url);
      if (req.method === "GET" && asset) return serveAsset(req, res, asset);
      const action = /^\/api\/(begin|session|logout|open|poll|call|close|search|resolve)$/.exec(req.url)?.[1];
      if (!action || req.method !== "POST") fail(404, "Not found.");
      if (req.headers.origin !== origin.origin || req.headers["content-type"] !== "application/json") {
        fail(403, "Use this host's web app.");
      }
      const begin = action === "begin";
      if (begin && Object.keys(await body(req, 1024)).length) fail(400, "Request access on this host.");
      const client = clients.authenticate(req.headers.authorization, origin.origin, begin);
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
      if (!running) fail(503, "This computer is offline.");
      let image;
      const transfer = action === "call" && data.method === "threadMediaRead" && data.params?.pipelined
        ? { signal: abort.signal, write(bytes) { image = bytes; } } : undefined;
      const value = action === "open" ? await running.open(client, data, abort.signal) :
        await running.request(client, action, data, abort.signal, transfer);
      if (!authorized(client)) fail(401, "Access ended.");
      if (host() !== running) fail(503, "This computer is offline.");
      if (image) {
        const metadata = Buffer.from(JSON.stringify({ value }));
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Nostreka-Metadata-Length": metadata.length });
        res.write(metadata);
        return res.end(image);
      }
      if (action === "call" && data.method === "spaceFilesDownloadChunk") {
        res.writeHead(200, { "Content-Type": "application/octet-stream", ETag: value.etag });
        return res.end(value.bytes);
      }
      reply(200, { value });
    } catch (error) {
      const known = [400, 401, 403, 404, 409, 410, 413, 426, 429, 502, 503].includes(error.status);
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
    port: { type: "string", default: "4822" }, "host-only": { type: "boolean" },
  } });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid web port.");
  const url = process.env.NOSTREKA_WEB_ORIGIN || "http://127.0.0.1:" + port;
  const origin = new URL(url);
  const local = origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (url !== origin.origin || (!local && origin.protocol !== "https:")) throw new Error("Set a bare HTTPS web origin.");
  const bind = process.env.NOSTREKA_WEB_BIND ?? "127.0.0.1";
  if (bind !== "127.0.0.1" && (bind !== "0.0.0.0" || local)) throw new Error("Use a private HTTPS proxy for web access.");
  const clients = sessions(home, !!values["host-only"]);
  const authorized = client => {
    try {
      const row = clients.current(client.digest, origin.origin);
      return row?.approved && row.id === client.id;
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
    const link = await attach(home, !!values["host-only"], clients.environment, () => {
      ended = true;
      if (monitor === link) offline();
    }, { ownerSession: true });
    try {
      const { environmentId, origin, access: token, tet, standaloneLibrary } = link.frame;
      const next = await connect({ hosts: [{ environmentId, name: "Nostreka AI", url: origin,
        auth: { type: "bearer", token } }], tet, standaloneLibrary }, authorized);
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
  const server = listen(origin, clients, () => host, authorized);
  function close() {
    if (closing) return;
    closing = true;
    clearTimeout(retry);
    server.close();
    server.closeAllConnections();
    host?.dispose();
    monitor?.close();
    clients.close();
  }
  try {
    await start();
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
