// SPDX-License-Identifier: MPL-2.0
import { once } from "node:events";
import { constants } from "node:http2";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const descriptor = "/.well-known/seszat/environment";
const upload = /^\/api\/attachments\/upload\/[\w-]+\.[\w-]+$/;
const thread = /^\/api\/links\/thread\/(stream|history|item)\?[^#\s]*$/;
const requestHeaders = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version",
  "seszat-mode-limit", "seszat-sender-thread", "seszat-link-label", "t3-question-cursor"];
const replyHeaders = ["content-type", "mcp-session-id", "seszat-link-expires-at"];
const pick = (headers, allowed) => Object.fromEntries(allowed.filter(key => headers.has(key)).map(key => [key, headers.get(key)]));

// Never resolve a supplied URL, follow redirects or pass through caller credentials.
// The grant controls the connection. Only the receiver can use the engine bearer.
export async function forward(stream, headers, origin, session, changed) {
  const method = headers[":method"], path = headers[":path"];
  const authenticated = method === "POST" && path === "/mcp" || method === "GET" && thread.test(path);
  if (!authenticated && !(method === "GET" && path === descriptor || method === "POST" && upload.test(path))) {
    stream.respond({ ":status": 403, "peer-generation": session.generation, "peer-expiry": String(session.expiresAt) });
    return stream.end();
  }
  const stop = new AbortController();
  stream.once("close", () => stop.abort());
  const fields = Object.fromEntries(requestHeaders.filter(key => typeof headers[key] === "string").map(key => [key, headers[key]]));
  if (authenticated) fields.authorization = "Bearer " + session.token;
  const response = await fetch(origin + path, { method, headers: fields, signal: stop.signal,
    redirect: "error", ...(method === "POST" && { body: stream, duplex: "half" }) });
  if (authenticated) {
    const expiry = Date.parse(response.headers.get("seszat-link-expires-at"));
    if (response.status === 401) {
      await response.body?.cancel();
      return changed(null);
    }
    if (expiry > session.expiresAt) changed(expiry);
  }
  stream.respond({ ":status": response.status, ...pick(response.headers, replyHeaders),
    "peer-generation": session.generation, "peer-expiry": String(session.expiresAt) });
  if (response.body) await pipeline(response.body, stream);
  else stream.end();
}

// HTTP/2 keeps long-lived subscriptions independent of requests and uploads.
// Its stream windows bound buffering even when one side reads slowly.
export async function request(client, path, init, metadata) {
  const { method = "GET", signal, body } = init;
  signal?.throwIfAborted();
  const stream = client.request({ ":method": method, ":path": path, ...pick(new Headers(init.headers), requestHeaders) },
    { signal, endStream: body == null });
  stream.on("error", () => {});
  if (body != null) {
    if (body instanceof ReadableStream) pipeline(body, stream).catch(() => stream.destroy());
    else stream.end(body);
  }
  // A socket can close before any headers arrive without emitting an error.
  const closed = new AbortController();
  stream.once("close", () => closed.abort(new Error("Peer disconnected.")));
  const [headers] = await once(stream, "response", { signal: closed.signal });
  const status = headers[":status"];
  if (!metadata(headers["peer-generation"], Number(headers["peer-expiry"]))) {
    stream.close(constants.NGHTTP2_CANCEL);
    throw new Error("Peer session changed.");
  }
  const fields = Object.fromEntries(replyHeaders.filter(key => headers[key]).map(key => [key, headers[key]]));
  return new Response([204, 205, 304].includes(status) ? null : Readable.toWeb(stream), { status, headers: fields });
}
