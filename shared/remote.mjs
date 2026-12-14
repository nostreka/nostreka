// SPDX-License-Identifier: MPL-2.0
// Carry one granted Seszat host or Tet home over an authenticated Connect channel.
// The serving side keeps every credential and address. The other side runs the
// normal client against a placeholder origin. Only the HTTP routes the SDK needs,
// signed attachment URLs, the RPC socket and Tet's /call are relayed.
import { randomUUID } from "node:crypto";
import { ORCHESTRATION_PROTOCOL_HEADER, PROVIDER_SEND_TURN_MAX_FILE_BYTES as maxFile } from "@seszat/contracts";
import { tetRequest } from "../client/home.mjs";
import { endpoint } from "./seszat.mjs";

const origin = "https://remote.invalid";
const limit = 190_000;
// File bytes cross in pieces, so RPC frames and pings are never queued behind a whole file.
const piece = 192 * 1024;
const headers = ["accept", ORCHESTRATION_PROTOCOL_HEADER];
const ticketPath = /^\/api\/auth\/websocket-ticket(\/rpc)?$/;
// [method, path, access]: the grant's bearer, or the claim kind a signed URL must carry.
const routes = [
  ["GET", /^\/\.well-known\/seszat\/environment$/],
  ["GET", /^\/api\/auth\/session$/, "bearer"],
  ["POST", ticketPath, "bearer"],
  ["GET", /^\/api\/orchestration\/(shell|threads\/[^/]+(\/(bounded|history|transcript))?)$/, "bearer"],
  ["GET", /^\/api\/assets\/([\w-]+)\.[\w-]+\/[^/]+$/, "attachment"],
  ["POST", /^\/api\/attachments\/upload\/([\w-]+)\.[\w-]+$/, "attachment-upload"],
];

function pick(source) {
  const result = {};
  for (const name of headers) if (typeof source?.[name] === "string") result[name] = source[name];
  return result;
}

// The host verifies the signature and expiry. This only narrows which signed URLs pass.
function claims(payload) {
  try { return JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { return null; }
}

// A Tet grant exposes the contact in each Space, even on a dual-role host.
// Apply the same boundary before a native call and before creating a web view.
export function contactGrant(tet) {
  const { owner, homeEnvironmentId } = tet;
  const post = tet.request ?? tetRequest(tet);
  const denied = { status: 403, data: { error: "Only the Tet contact is available." } };

  async function request({ method, spaceId, params = {} }, signal) {
    const call = fields => post({ method, spaceId, params: fields }, signal);
    const { ref, origin } = params;
    if (params.threadId !== undefined || params.environmentId !== undefined ||
        (ref !== undefined && !["reference", "history", "openFile"].includes(method))) return denied;
    const resolve = ref => post({ method: "contactReference", spaceId, params: { ref } }, signal);
    const archive = async ref => {
      if (ref?.source !== "tet") return null;
      const { status, data } = await resolve(ref);
      const target = data.value;
      return status === 200 && target?.contact && target.spaceId === spaceId && target.ref?.source === "tet"
        ? target.ref : null;
    };
    switch (method) {
      case "identity": return call({});
      case "changes": return call({ after: params.after });
      case "panel":
        return { status: 200, data: { value: { notifications: [], watches: [], jobs: [], helpers: [], workHosts: [] } } };
      case "catalog": {
        const result = await call({ threads: [] });
        if (result.status !== 200) return result;
        const { owner, homeEnvironmentId, tetOnly, available, contacts, contact, spaces } = result.data.value;
        return { status: 200, data: { value: { owner, homeEnvironmentId, tetOnly, available, contacts, contact,
          contactOnly: true, spaces: spaces.map(({ id, name, archived }) => ({ id, name, archived })),
          assignments: [], history: [], files: [], feeds: [] } } };
      }
      case "reference":
        if (!["seszat", "tet"].includes(ref?.source)) return denied;
        return resolve(ref);
      case "history": {
        if (!ref) return call({ before: params.before });
        const target = await archive(ref);
        return target ? call({ ref: target, before: params.before }) : denied;
      }
      case "openFile": {
        const target = await archive(ref);
        return target?.fileId ? call({ ref: target }) : denied;
      }
      case "contact": {
        const { after, through, older } = params;
        return call({ after, through, older });
      }
      case "contactFile": return call({ messageId: params.messageId, fileId: params.fileId });
      case "contactSearch": return call({ query: params.query });
      case "stopTet": return call({ targetRunId: params.targetRunId });
      case "cancelQueuedTet": return call({ targetRunId: params.targetRunId, messageId: params.messageId });
      case "sendTet": {
        const { text, quote, source, preview, files, commandId, targetRunId, queue } = params;
        const reply = params.reply && typeof params.reply === "object"
          ? { messageId: params.reply.messageId, text: params.reply.text } : params.reply;
        if (params.askMemory || params.visibleThreads?.length) return denied;
        const selected = origin && await archive(origin);
        if (origin && !selected) return denied;
        return call({ text, quote, reply, source, preview, files, commandId, targetRunId, queue, origin: selected, visibleThreads: [] });
      }
      default: return denied;
    }
  }
  return { owner, homeEnvironmentId, contactOnly: true, request };
}

export function serveRemote(channel, { host, tet }) {
  if (Boolean(host) === Boolean(tet)) throw new Error("Serve exactly one host or Tet home.");
  const active = new Map();
  const uploads = new Map();
  const tickets = new Map();
  let target, token, post, hello;
  if (host) {
    const { environmentId, name, auth, person } = host;
    if (!environmentId || !name || auth?.type !== "bearer" || !auth.token) throw new Error("Missing host grant.");
    target = endpoint(host.url, host.local);
    token = auth.token;
    hello = { host: { environmentId, name, person: person && { subject: person.subject, expiresAt: person.expiresAt } } };
  } else {
    post = contactGrant(tet).request;
    hello = { tet: { owner: tet.owner, homeEnvironmentId: tet.homeEnvironmentId } };
  }

  // Collect an upload completely before the host sees it, at exactly its signed size.
  function upload(id, size, signal) {
    if (!Number.isSafeInteger(size) || size < 0 || size > maxFile || uploads.size >= 4) throw new Error();
    const parts = [];
    let received = 0;
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      uploads.set(id, message => {
        if (message.end) return received === size ? resolve(Buffer.concat(parts)) : reject(new Error());
        const part = Buffer.from(message.chunk, "base64");
        if ((received += part.length) > size) return reject(new Error());
        parts.push(part);
      });
    }).finally(() => uploads.delete(id));
  }

  async function relay(id, reply, { method, path, headers }, signal) {
    const url = new URL(path, target);
    const [, pattern, access] = routes.find(([m, p]) => m === method && p.test(url.pathname)) ?? [];
    if (url.origin !== target || !pattern || (method !== "GET" && url.search)) throw new Error();
    let body;
    if (access && access !== "bearer") {
      const grant = claims(pattern.exec(url.pathname)[1]);
      if (grant?.kind !== access || url.search) throw new Error();
      if (method === "POST") body = await upload(id, grant.sizeBytes, signal);
    }
    const response = await fetch(url, { method, body, redirect: "error", signal,
      headers: { ...pick(headers), ...(access === "bearer" && { Authorization: "Bearer " + token }) },
    });
    const type = response.headers.get("content-type");
    const head = { status: response.status, headers: type ? { "content-type": type } : {} };
    if (access === "attachment" && response.ok) {
      if (Number(response.headers.get("content-length")) > maxFile) throw new Error();
      let size = 0;
      for await (const part of response.body) {
        if ((size += part.length) > maxFile) throw new Error();
        for (let i = 0; i < part.length; i += piece) {
          await channel.send({ id, chunk: Buffer.from(part.subarray(i, i + piece)).toString("base64") });
        }
      }
      return reply({ ...head, body: "" });
    }
    let text = await response.text();
    if (response.ok && ticketPath.test(url.pathname)) {
      // The other side gets a one-use handle. The real ticket opens the socket here.
      const issued = JSON.parse(text);
      const handle = randomUUID();
      tickets.set(handle, issued.ticket);
      if (tickets.size > 8) tickets.delete(tickets.keys().next().value);
      text = JSON.stringify({ ...issued, ticket: handle });
    }
    reply({ ...head, body: text });
  }

  function open(id, reply, search) {
    const params = new URLSearchParams(search);
    const ticket = tickets.get(params.get("wsTicket"));
    tickets.delete(params.get("wsTicket"));
    if (!ticket) return reply({ close: { code: 1008, reason: "" } });
    params.set("wsTicket", ticket);
    const ws = new WebSocket(target.replace(/^http/, "ws") + "/ws?" + params);
    active.set(id, message => {
      if (typeof message.send === "string" && ws.readyState === WebSocket.OPEN) ws.send(message.send);
      else if (message.send === undefined) ws.close();
    });
    ws.onopen = () => reply({ open: true });
    ws.onmessage = ({ data }) => typeof data === "string" ? reply({ message: data }) : ws.close();
    ws.onclose = ({ code, reason }) => {
      active.delete(id);
      reply({ close: { code, reason } });
    };
  }

  async function request(id, reply, work) {
    const controller = new AbortController();
    active.set(id, () => controller.abort());
    try {
      await work(AbortSignal.any([controller.signal, AbortSignal.timeout(limit)]));
    } catch {
      reply({ error: true }); // Local errors can name the host's address or socket.
    } finally {
      active.delete(id);
    }
  }

  channel.onmessage = message => {
    const { id } = message ?? {};
    if (!Number.isSafeInteger(id)) return;
    if (typeof message.chunk === "string" || message.end) return uploads.get(id)?.(message);
    if (active.has(id)) return active.get(id)(message);
    const reply = data => void channel.send({ id, ...data }).catch(() => {});
    if (message.hello) reply(hello);
    else if (host && message.fetch) void request(id, reply, signal => relay(id, reply, message.fetch, signal));
    else if (host && typeof message.open === "string") open(id, reply, message.open);
    else if (tet && message.call) {
      const { method, spaceId, params } = message.call;
      void request(id, reply, async signal => {
        if (typeof method !== "string" || typeof spaceId !== "string") throw new Error();
        const { status, data } = await post({ method, spaceId, params }, signal);
        reply({ status, data });
      });
    }
  };
  channel.onclose = () => {
    for (const end of [...active.values()]) end({});
    active.clear();
    uploads.clear();
    tickets.clear();
  };
}

// Returns `{ host }` for pool.register or `{ tet }` for app.setHome. Both end
// with this channel; a new channel needs a new call.
export async function remote(channel) {
  const handlers = new Map();
  let next = 0;
  let closed = false;
  const send = message => channel.send(message);
  channel.onmessage = message => handlers.get(message?.id)?.(message);
  channel.onclose = () => {
    closed = true;
    for (const handler of [...handlers.values()]) handler(null);
    handlers.clear();
  };

  // One request: resolves with its final reply. A file arrives before it in pieces,
  // and an upload body follows the request in pieces.
  function exchange(message, signal, body) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (closed) return reject(new TypeError("fetch failed"));
      const id = ++next;
      const parts = [];
      let size = 0;
      const finish = (reply, error = new TypeError("fetch failed")) => {
        signal?.removeEventListener("abort", abort);
        handlers.delete(id);
        if (!reply || reply.error) return reject(error);
        resolve(parts.length ? { ...reply, body: Buffer.concat(parts) } : reply);
      };
      const stop = error => {
        void send({ id, abort: true }).catch(() => {});
        finish(null, error);
      };
      const abort = () => stop(signal.reason);
      signal?.addEventListener("abort", abort, { once: true });
      handlers.set(id, reply => {
        if (typeof reply?.chunk !== "string") return finish(reply);
        parts.push(Buffer.from(reply.chunk, "base64"));
        if ((size += parts.at(-1).length) > maxFile) stop();
      });
      void (async () => {
        await send({ id, ...message });
        if (!body) return;
        for (let i = 0; i < body.length && handlers.has(id); i += piece) {
          await send({ id, chunk: body.subarray(i, i + piece).toString("base64") });
        }
        if (handlers.has(id)) await send({ id, end: true });
      })().catch(() => handlers.get(id)?.(null));
    });
  }

  const { host, tet } = await exchange({ hello: true });
  if (tet) {
    const { owner, homeEnvironmentId } = tet;
    return { tet: { owner, homeEnvironmentId, contactOnly: true, request: (body, signal) => exchange({ call: body }, signal) } };
  }

  async function fetch(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== origin) throw new TypeError("fetch failed");
    const body = request.body && Buffer.from(await request.arrayBuffer());
    if (body?.length > maxFile) throw new TypeError("fetch failed");
    const reply = await exchange({ fetch: {
      method: request.method, path: url.pathname + url.search, headers: pick(Object.fromEntries(request.headers)),
    } }, request.signal, body);
    const bodyless = [101, 204, 205, 304].includes(reply.status);
    return new Response(bodyless ? null : reply.body, { status: reply.status, headers: reply.headers });
  }

  // The SDK's socket service: a WebSocket-like object whose frames cross the channel.
  function webSocketConstructor(address) {
    const url = new URL(address);
    const id = ++next;
    const socket = Object.assign(new EventTarget(), { readyState: 0, binaryType: "blob",
      send(data) {
        if (socket.readyState !== 1) throw new DOMException("The socket is not open.", "InvalidStateError");
        if (typeof data !== "string") throw new TypeError("Only text frames are relayed.");
        void send({ id, send: data }).catch(() => {});
      },
      close() {
        if (socket.readyState >= 2) return;
        void send({ id, close: true }).catch(() => {});
        end(1000, "");
      },
    });
    function end(code, reason) {
      if (socket.readyState === 3) return;
      handlers.delete(id);
      socket.readyState = 3;
      if (code === 1006) socket.dispatchEvent(new Event("error"));
      socket.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
    }
    if (closed || url.protocol !== "wss:" || url.host !== new URL(origin).host || url.pathname !== "/ws") {
      queueMicrotask(() => end(1006, ""));
      return socket;
    }
    handlers.set(id, message => {
      if (!message) end(1006, "");
      else if (message.open && socket.readyState === 0) {
        socket.readyState = 1;
        socket.dispatchEvent(new Event("open"));
      } else if (typeof message.message === "string" && socket.readyState === 1) {
        socket.dispatchEvent(new MessageEvent("message", { data: message.message }));
      } else if (message.close) end(message.close.code, message.close.reason);
    });
    send({ id, open: url.search }).catch(() => handlers.get(id)?.(null));
    return socket;
  }

  const { environmentId, name, person } = host;
  // A fresh placeholder per channel makes pool.register replace the previous connection.
  // It never leaves this process: the relay sends only the headers listed above.
  return { host: { environmentId, name, url: origin, auth: { type: "bearer", token: randomUUID() },
    person, personal: !person, fetch, webSocketConstructor } };
}
