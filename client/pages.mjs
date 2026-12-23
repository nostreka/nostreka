// SPDX-License-Identifier: MPL-2.0
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

// Only this opaque child may run a result's inline scripts. It has no connection to the view bridge.
export const previewPolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob:; " +
  "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; " +
  "frame-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

export const geckoPolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; " +
  "style-src 'unsafe-inline'; img-src data: blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

const types = { js: "text/javascript", css: "text/css", html: "text/html", svg: "image/svg+xml", woff2: "font/woff2", txt: "text/plain" };
const view = new URL("./view/", import.meta.url);

export function compress(bytes) {
  return { gzip: gzipSync(bytes), br: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) };
}

function representation(bytes) {
  const hash = createHash("sha256").update(bytes).digest("base64url").slice(0, 24);
  return { bytes, etag: '"' + hash + '"' };
}

export function publicAsset(name, url, connect, locale) {
  const type = types[name.split(".").at(-1)];
  if (typeof type !== "string") return;
  let bytes = readFileSync(url);
  if (connect && name === "index.html") {
    bytes = Buffer.from(bytes.toString().replace('name="connect" content=""', 'name="connect" content="' + connect + '"'));
  }
  if (locale && type === "text/html") {
    bytes = Buffer.from(bytes.toString().replace('data-locale=""', 'data-locale="' + locale + '"'));
  }
  if (type === "font/woff2") return { type, bytes, immutable: /-[A-Z0-9]{8}\.woff2$/.test(name) };
  // Files filled in here are not the ones compressed at build time.
  const { gzip, br } = url.href.startsWith(view.href) && !(locale && type === "text/html")
    ? { gzip: readFileSync(new URL(name + ".gz", view)), br: readFileSync(new URL(name + ".br", view)) }
    : compress(bytes);
  return { type, identity: representation(bytes), gzip: representation(gzip), br: representation(br) };
}

function encoding(header = "") {
  const weights = new Map();
  for (const token of header.toLowerCase().split(",")) {
    const [name, q = "1"] = token.trim().split(/\s*;\s*q\s*=\s*/);
    weights.set(name, Number(q));
  }
  const br = weights.get("br") ?? weights.get("*") ?? 0;
  const gzip = weights.get("gzip") ?? weights.get("*") ?? 0;
  const identity = weights.get("identity") ?? (weights.get("*") === 0 ? 0 : -1);
  if (br > 0 && br >= gzip && br >= identity) return "br";
  if (gzip > 0 && gzip >= identity) return "gzip";
  if (identity !== 0) return "identity";
}

export function serveAsset(req, res, asset) {
  if (asset.bytes) {
    if (asset.immutable) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Content-Type", asset.type);
    return res.end(asset.bytes);
  }
  res.setHeader("Vary", "Accept-Encoding");
  const coding = encoding(req.headers["accept-encoding"]);
  if (!coding) {
    res.writeHead(406);
    return res.end();
  }
  const { bytes, etag } = asset[coding];
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("ETag", etag);
  const matches = req.headers["if-none-match"]?.split(",").some(value =>
    value.trim() === "*" || value.trim().replace(/^W\//, "") === etag);
  if (matches) {
    res.writeHead(304);
    return res.end();
  }
  res.setHeader("Content-Type", asset.type + "; charset=utf-8");
  if (coding !== "identity") res.setHeader("Content-Encoding", coding);
  res.end(bytes);
}

// Public UI files only. Pasting an address or loading an iframe
// confers no authority. All messages travel through registered native views.
// The browser names the language of its app. Pages on the web follow the reader's browser.
export async function pages(locale) {
  const assets = new Map();
  for (const name of readdirSync(view)) {
    const asset = publicAsset(name, new URL(name, view), undefined, locale);
    if (asset) assets.set("/" + name, asset);
  }
  const server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const path = request.url.split("?")[0];
    const asset = assets.get(path);
    if (request.method !== "GET" || request.headers.host !== "127.0.0.1:" + server.address().port || !asset) {
      response.writeHead(404);
      response.end();
      return;
    }
    const file = path === "/file.html";
    const csp = file ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; " +
      "frame-src 'self' blob:; worker-src blob:; font-src data:; media-src blob: data:;" :
      "script-src 'self'; style-src 'self'; frame-src 'self' blob:; font-src 'self';";
    response.setHeader("Content-Security-Policy", path === "/preview.html" ? previewPolicy : path === "/gecko.html" ? geckoPolicy :
      "default-src 'none'; img-src 'self' blob: data:; base-uri 'none'; " +
      "frame-ancestors 'none'; form-action 'none'; " + csp);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    serveAsset(request, response, asset);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { origin: "http://127.0.0.1:" + server.address().port,
    close() { server.close(); server.closeAllConnections(); } };
}
