// SPDX-License-Identifier: MPL-2.0
// Carry one granted Seszat host or Tet home over an authenticated Connect channel.
// The serving side keeps every credential and address. The other side runs the
// normal client against a placeholder origin. Only the HTTP routes the SDK needs,
// signed asset and upload URLs, the RPC socket and Tet's /call are relayed.
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { deflateRawSync, gunzipSync, gzipSync, inflateRawSync } from "node:zlib";
import {
  ORCHESTRATION_PROTOCOL_HEADER, ORCHESTRATION_PROTOCOL_VERSION, PROVIDER_SEND_TURN_MAX_FILE_BYTES as maxFile, SOURCE_CONTROL_MEDIA_ASSET,
} from "@seszat/contracts";
import { spaceFileMethods, tetRequest } from "../client/home.mjs";
import { loadSample, readHostLoad } from "../client/inspection.mjs";
import { hostDictation, maxRecording } from "./dictation.mjs";
import { deviceScreenshot, mediaSocket, openMedia } from "./media.mjs";
import { hostNotificationKinds, notificationKey, tetNotificationKinds } from "./notify.mjs";
import { endpoint, fail } from "./seszat.mjs";

const origin = "https://remote.invalid";
export { origin as remoteOrigin };
const limit = 190_000;
// File bytes cross in pieces, so RPC frames and pings are never queued behind a whole file.
const piece = 192 * 1024;
const binaryPiece = 48 * 1024;
const gzipThreshold = 2048;
// A host media message crosses the binary lane in host order: a five-byte
// header (1 for text, then the length) and its bytes. The channel splits
// pieces further, so only a message's first piece carries the header. A stream
// further behind than this is closed, as the preview host closes a slow viewer.
const mediaLimit = 8 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const headers = ["accept", ORCHESTRATION_PROTOCOL_HEADER];
const assetHeaders = [...headers, "range", "if-none-match", "if-range"];
const assetResponse = ["content-type", "content-length", "content-range", "accept-ranges", "etag", "content-disposition"];
const maxJson = 2 * 1024 * 1024;

function decompressText(encoded) {
  return gunzipSync(Buffer.from(encoded, "base64"), { maxOutputLength: maxFile }).toString("utf8");
}
// Consecutive RPC frames repeat most of their text. Each one is compressed
// against the last 32 KB before it, which both ends of the ordered lane know.
const history = 32 * 1024;
function streamCodec() {
  let dictionary = Buffer.alloc(0);
  function remember(bytes) {
    dictionary = bytes.length >= history ? bytes.subarray(-history) : Buffer.concat([dictionary.subarray(-(history - bytes.length)), bytes]);
  }
  return {
    pack(text) {
      const bytes = Buffer.from(text);
      const packed = deflateRawSync(bytes, dictionary.length ? { dictionary } : undefined).toString("base64");
      remember(bytes);
      return packed;
    },
    unpack(packed) {
      const bytes = inflateRawSync(Buffer.from(packed, "base64"),
        { maxOutputLength: maxFile, ...(dictionary.length && { dictionary }) });
      remember(bytes);
      return bytes.toString("utf8");
    },
  };
}
// The engine sends the next part of a stream only after the last one was
// acknowledged. Over a long link that is one part per round trip, so the host
// acknowledges as soon as the channel's window has taken it.
const streamPart = /^\u001e?\{"_tag":"Chunk","requestId":(\d{1,16}|"[^"]{1,64}")/;
const streamAck = /^\{"_tag":"Ack","requestId":(\d{1,16}|"[^"]{1,64}")/;
const socketPing = '{"_tag":"Ping"}', socketPong = '{"_tag":"Pong"}';
const ticketPath = /^\/api\/auth\/websocket-ticket(\/rpc)?$/;
const jsonPath = /^\/api\/(projects\/mutate|pull-requests\/diff)$/;
const assetPath = /^\/api\/assets\/([\w-]+)\.[\w-]+\/([^/]+)$/;
const assetKinds = new Set([
  "attachment", "workspace-file", "workspace-file-exact", "media-file-exact", "project-favicon",
  "project-favicon-external", "native-app-icon", "environment-theme-background", "tool-output-image",
  "source-control-media", SOURCE_CONTROL_MEDIA_ASSET,
]);
// [method, path, access]: signed URLs never receive the host bearer.
const routes = [
  ["GET", /^\/\.well-known\/seszat\/environment$/],
  ["GET", /^\/api\/auth\/session$/, "bearer"],
  ["POST", ticketPath, "bearer"],
  ["GET", /^\/api\/orchestration\/(shell|threads\/[^/]+(\/(bounded|history|transcript))?)$/, "bearer"],
  ["GET", /^\/api\/projects$/, "bearer"],
  ["POST", jsonPath, "bearer"],
  ["GET", assetPath, "asset"],
  ["HEAD", assetPath, "asset"],
  ["POST", /^\/api\/attachments\/upload\/([\w-]+)\.[\w-]+$/, "attachment-upload"],
];

function pick(source, names) {
  const result = {};
  for (const name of names) if (typeof source?.[name] === "string") result[name] = source[name];
  return result;
}

function assetQuery(params) {
  const seen = new Set();
  for (const [name, value] of params) {
    if (seen.has(name)) return false;
    seen.add(name);
    if (name === "v" && /^[\w.-]{1,128}$/.test(value)) continue;
    if ((name === "fullscreen" || name === "t3-fullscreen") && value === "1") continue;
    return false;
  }
  return true;
}

async function readBody(stream, max) {
  const parts = [];
  let size = 0;
  for await (const bytes of stream) {
    if (!(bytes instanceof Uint8Array) || (size += bytes.byteLength) > max) throw new TypeError("fetch failed");
    if (bytes.length) parts.push(bytes);
  }
  return Buffer.concat(parts, size);
}

// The host verifies the signature and expiry. This only narrows which signed URLs pass.
function claims(payload) {
  try { return JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { return null; }
}

export async function sendBytes(channel, id, bytes, signal) {
  for (let i = 0; i < bytes.length; i += binaryPiece) {
    signal?.throwIfAborted();
    await channel.sendBinary(id, bytes.subarray(i, i + binaryPiece));
  }
}

// The local Tet HTTP API and archived files still use Base64. Decode a piece
// at a time at that boundary, never on the Connect wire.
export async function sendFile(channel, id, { base64, ...file }, signal) {
  const size = Buffer.byteLength(base64, "base64");
  if (size > maxFile) throw new Error("Attachment too large.");
  const chars = binaryPiece / 3 * 4;
  for (let i = 0; i < base64.length; i += chars) {
    await sendBytes(channel, id, Buffer.from(base64.slice(i, i + chars), "base64"), signal);
  }
  return { ...file, size };
}

// writer.abort() queues behind a blocked write. Erroring the transform also
// releases a pending write when the reader never started or has disappeared.
function fileStream() {
  let sink;
  const { readable, writable } = new TransformStream({ start(controller) { sink = controller; } });
  const writer = writable.getWriter();
  return {
    readable, writer, abort: reason => sink.error(reason),
    async write(bytes) {
      // Release binary credit before the sender's 15s link deadline.
      const timer = setTimeout(() => sink.error(new Error("File reader stalled.")), 8000);
      try { await writer.write(bytes); }
      finally { clearTimeout(timer); }
    },
  };
}

function selection({ reuse, fileRef }) {
  const ref = fileRef?.delivery === "confirmed" ? fileRef : reuse;
  if (!ref) return {};
  const { itemId, revisionId } = ref;
  if (typeof itemId !== "string" || typeof revisionId !== "string") throw new Error("Invalid revision.");
  return { reuse: { itemId, revisionId } };
}

// Files on one request arrive in declaration order. A write completes only
// when the corresponding HTTP body reader pulls the authenticated bytes.
export function receiveFiles(metadata, signal) {
  signal.throwIfAborted();
  if (!Array.isArray(metadata) || metadata.length > 100) throw new Error("Invalid attachments.");
  let total = 0;
  const streams = [];
  const files = metadata.map(({ name, mime, size, base64, path, reuse }) => {
    if (path !== undefined || base64 !== undefined || !Number.isSafeInteger(size) || size < 0 ||
        size > maxFile || (total += size) > 56 * 1024 * 1024) throw new Error("Invalid attachment.");
    const stream = fileStream();
    streams.push(stream);
    return { name, mime, size, ...selection({ reuse }), stream: stream.readable };
  });
  let index = 0, received = 0;
  signal.addEventListener("abort", () => {
    for (const stream of streams.slice(index)) stream.abort(signal.reason);
  }, { once: true });
  return {
    files,
    async write(bytes) {
      signal.throwIfAborted();
      if (!files[index] || !bytes.length || bytes.length > binaryPiece || (received += bytes.length) > files[index].size) {
        throw new Error("Invalid file size.");
      }
      await streams[index].write(bytes);
    },
    end() {
      if (files[index]?.size !== received) throw new Error("Incomplete upload.");
      received = 0;
      void streams[index++].writer.close().catch(() => {});
    },
  };
}

// A home grant carries the owner's library and Tet conversation. Live host
// sessions and work commands have separate grants. Only a permanently paired
// device also gets the guidance editor.
const homeMethods = new Set([
  ...spaceFileMethods,
  "identity", "changes", "catalog", "panel", "projectTasks", "projectDocuments", "spaceTasks", "spaceDocuments", "spaceTopics", "editSpaceTopics", "spaceDecisions", "documentDecisions", "resolveTaskProposal", "resolveTask",
  "documentLinks", "citedSource", "taskBoard", "createTask", "changeTasks", "answerTask", "caretaker", "delivery", "frictionReports",
  "history", "search", "similarThreads", "reference", "library", "openFile", "openSaved",
  "conversationLookup", "createSpace", "createProject", "setThreadProject", "previewProjectMove", "editSpace", "spaceDeletePreview", "deleteSpace", "previewMove", "move", "moveSaved", "saveFile", "saveNote", "undoSave",
  "fileSearch", "fileHistory", "separateFile", "mergeFiles", "chooseFileVersion", "restoreFileVersion", "undoFileCorrection",
  "threadFiles", "deleteThreadFiles", "deletedFiles", "deleteFile", "restoreFile", "purgeFile",
  "spaceStorageBindings", "spaceStorageStatus", "setSpaceStorage", "recreateSpaceFolder",
  "contact", "contactReference", "contactSearch", "contactFile", "searchSettings", "memoryPages", "contactMemory", "resolveGuidanceProposal", "contactWork", "writeMatter",
  "integrations", "resolveIntegrationAction",
  "reminders", "watches", "changeReminder", "quietHours", "backgroundSettings", "autonomySettings", "tetModel", "readNotification", "pause", "resume", "cancel", "watch", "helper",
  "reserve", "finishHandoff", "preparePost", "postOutcome", "sendTet", "respondTet", "stopTet", "cancelQueuedTet",
]);
const homeDownloads = new Set(["contactFile", "openFile", "openSaved"]);

export function channelTransport(channel) {
  const relayLimited = channel.limitedUntil > Date.now();
  const mode = !channel.active ? "offline"
    : channel.path === "direct" || channel.path === "relay" ? channel.path : "connecting";
  return { mode, relayLimited, retryAt: relayLimited ? channel.limitedUntil : null };
}

export function homeGrant(tet, native = false, guidance) {
  const { owner, homeEnvironmentId } = tet;
  const post = tet.request ?? tetRequest(tet);
  async function request({ method, spaceId, params = {} }, signal) {
    if (method === "reference" && params.ref?.source === "seszat") method = "contactReference";
    const routing = native && ["routingSettings", "updateModelRouting", "resetModelRouting"].includes(method);
    // The editor refuses every method and parameter outside an `edit` grant.
    if (guidance && !homeMethods.has(method) && !routing) return guidance({ method, spaceId, params }, signal);
    // The owner decides where a thread belongs from any device. Nothing else here may name a live thread.
    const moving = ["previewMove", "move"].includes(method) && params.ref?.source === "seszat";
    const lookup = ["conversationLookup", "threadFiles", "deleteThreadFiles"].includes(method) && params.ref?.source === "seszat";
    const projectAssign = method === "setThreadProject" && params.ref?.source === "seszat";
    if ((!homeMethods.has(method) && !routing) ||
        (method !== "contactReference" && !moving && !lookup && !projectAssign && params.ref?.source === "seszat") ||
        params.statement?.source === "seszat" || params.thread?.source === "seszat" ||
        (params.origin && params.origin.source !== "tet") ||
        (["preparePost", "postOutcome"].includes(method) && (params.kind !== "tet" || params.targetEnvironmentId !== undefined)) ||
        (method === "respondTet" && (params.decision !== undefined || params.feedback !== undefined))) {
      return { status: 403, data: { error: "Unavailable through the Tet home." } };
    }
    if (moving) {
      const { ref: { environmentId, threadId }, to, preview } = params;
      params = { ref: { source: "seszat", environmentId, threadId }, to, preview };
    }
    if (projectAssign) {
      const { ref: { environmentId, threadId }, projectId = null } = params;
      params = { ref: { source: "seszat", environmentId, threadId }, projectId };
    }
    if (method === "threadFiles" || method === "deleteThreadFiles") {
      const { ref, files, pending } = params;
      params = { ref: { source: "seszat", environmentId: ref?.environmentId, threadId: ref?.threadId }, files, pending };
    }
    if (method === "conversationLookup") {
      const { ref, off } = params;
      params = { ...(ref && { ref: { source: "seszat", environmentId: ref.environmentId, threadId: ref.threadId } }), off };
    }
    // A caller cannot nominate live threads for the home's own SDK sessions.
    if (method === "reserve") params = { environmentId: params.environmentId, archive: params.archive, replaces: params.replaces, handoffFrom: params.handoffFrom, ...(params.projectId !== undefined && { projectId: params.projectId }) };
    if (method === "search" || method === "fileSearch" || method === "sendTet") params = { ...params, visibleThreads: [] };
    if ((method === "writeMatter" || (!tet.request && (method === "sendTet" || method === "respondTet"))) &&
        params.files?.some(file => file.stream instanceof ReadableStream)) {
      const files = [];
      for (const { name, mime, stream, reuse } of params.files) {
        const parts = Readable.fromWeb(stream, { signal }).setEncoding("base64");
        files.push({ name, mime, ...selection({ reuse }), base64: (await parts.toArray()).join("") });
      }
      params = { ...params, files };
    }
    const reply = await post({ method, spaceId, params }, signal);
    // The local editor also gets a fresh library. A contact can only receive the decision.
    if (method !== "resolveGuidanceProposal") return reply;
    if (reply.status !== 200) return { status: reply.status, data: { error: reply.data.error } };
    return { status: 200, data: { value: { result: reply.data.value.result } } };
  }
  return { owner, homeEnvironmentId, remote: true, request };
}

// `notifications(key)` stores a phone's notification key for this route's device.
// `guidance(call, signal)` edits the owner's Rules & Skills (connect/guidance.mjs).
// Only a permanent host or Tet route offers them.
export function serveRemote(channel, { host, tet, client, current, notifications, guidance }) {
  const dictation = host && client && (!host.person || host.person.subject === host.environmentOwnerSubject) && hostDictation(host, client);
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
    hello = { host: { environmentId, name, threadRead: !!host.readThreadResource, dictation: !!dictation, media: channel.binary === true,
      peerStatus: host.peerStatus,
      person: person && { subject: person.subject, expiresAt: person.expiresAt },
      ...(notifications && { notifications: true }) } };
  } else {
    post = homeGrant(tet, true, guidance).request;
    hello = { tet: { owner: tet.owner, homeEnvironmentId: tet.homeEnvironmentId,
      ...(guidance && { guidance: true }), ...(notifications && { notifications: true }) } };
  }

  const binary = channel.binary === true;
  let gzip = false, paced = false;
  function compressText(text) {
    if (!gzip || text.length < gzipThreshold) return null;
    const packed = gzipSync(text).toString("base64");
    return packed.length < text.length ? packed : null;
  }
  function receive(id, files, signal) {
    if (uploads.size >= 4) throw new Error();
    const transfer = receiveFiles(files, signal);
    uploads.set(id, transfer);
    return transfer.files;
  }

  // Legacy clients send Base64 chunks before the host request.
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

  async function relay(id, reply, { method, path, headers: input, body: json }, signal) {
    const url = new URL(path, target);
    const [, pattern, access] = routes.find(([m, p]) => m === method && p.test(url.pathname)) ?? [];
    if (url.origin !== target || !pattern || path !== url.pathname + url.search) throw new Error();
    const asset = access === "asset";
    if (method === "POST" && url.search) throw new Error();
    const outgoing = pick(input, asset ? assetHeaders : headers);
    if (access === "bearer") outgoing.Authorization = "Bearer " + token;
    const type = input?.["content-type"];
    let body;
    if (pattern === jsonPath) {
      if (typeof type !== "string" || !/^application\/json(?:; *charset=utf-8)?$/i.test(type) ||
          typeof json !== "string" || Buffer.byteLength(json) > maxJson) throw new Error();
      JSON.parse(json);
      outgoing["content-type"] = type;
      body = json;
    } else if (asset) {
      const [, payload, name] = pattern.exec(url.pathname);
      if (!assetKinds.has(claims(payload)?.kind) || !assetQuery(url.searchParams) ||
          /[/\\\0]/.test(decodeURIComponent(name))) throw new Error();
      outgoing["accept-encoding"] = "identity";
    } else if (access === "attachment-upload") {
      const grant = claims(pattern.exec(url.pathname)[1]);
      if (grant?.kind !== access) throw new Error();
      if (type !== undefined && type !== "") {
        if (typeof type !== "string" || type.length > 256 ||
            !/^[\w.+-]+\/[\w.+-]+(?:; *[\w.-]+=(?:[\w.+-]+|"[\w.+, -]*"))*$/.test(type)) throw new Error();
        outgoing["content-type"] = type;
      }
      body = binary ? receive(id, [{ size: grant.sizeBytes }], signal)[0].stream :
        await upload(id, grant.sizeBytes, signal);
    }
    const response = await fetch(url, { method, body, duplex: "half", redirect: "error", signal, headers: outgoing });
    const head = { status: response.status,
      headers: pick(Object.fromEntries(response.headers), asset ? assetResponse : ["content-type"]) };
    if (method === "HEAD" || !response.body) return reply(head);
    if (asset && response.ok) {
      if (Number(response.headers.get("content-length")) > maxFile) throw new Error();
      if (binary) await channel.send({ id, start: head });
      let size = 0;
      for await (const part of response.body) {
        if ((size += part.length) > maxFile) throw new Error();
        if (binary) await sendBytes(channel, id, part, signal);
        else for (let i = 0; i < part.length; i += piece) {
          await channel.send({ id, chunk: Buffer.from(part.subarray(i, i + piece)).toString("base64") });
        }
      }
      return reply(binary ? { end: true, size } : { ...head, body: "" });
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
    const packed = url.pathname.startsWith("/api/orchestration/") ? compressText(text) : null;
    reply(packed ? { ...head, bodyGzip: packed } : { ...head, body: text });
  }

  function open(id, reply, search, browser) {
    const params = new URLSearchParams(search);
    const ticket = tickets.get(params.get("wsTicket"));
    tickets.delete(params.get("wsTicket"));
    if (!ticket) return reply({ close: { code: 1008, reason: "" } });
    params.set("wsTicket", ticket);
    const address = target.replace(/^http/, "ws") + "/ws?" + params;
    let ws;
    try {
      ws = browser === undefined ? new WebSocket(address) : channel.browser?.open(address, ticket, browser);
    } catch { /* Do not expose local paths or ticket details. */ }
    if (!ws) return reply({ close: { code: 1008, reason: "" } });
    const early = [];
    active.set(id, message => {
      if (typeof message.send === "string" && paced && ws.readyState === WebSocket.CONNECTING && early.length < 64) {
        early.push(message.send);
        return;
      }
      if (typeof message.send === "string" && ws.readyState === WebSocket.OPEN) {
        try { ws.send(message.send); return; } catch { reply({ close: { code: 1006, reason: "" } }); }
      }
      ws.close();
    });
    ws.onopen = () => {
      reply({ open: true, browserOpening: channel.browser?.id });
      for (const text of early.splice(0)) ws.send(text);
    };
    const codec = paced && streamCodec();
    ws.onmessage = ({ data }) => {
      if (typeof data !== "string") return ws.close();
      if (codec) {
        const request = streamPart.exec(data)?.[1];
        void channel.send({ id, messageDeflate: codec.pack(data) }).then(() => {
          if (request && ws.readyState === WebSocket.OPEN) ws.send(`{"_tag":"Ack","requestId":${request}}`);
        }, () => ws.close());
        return;
      }
      const packed = compressText(data);
      reply(packed ? { messageGzip: packed } : { message: data });
    };
    ws.onclose = ({ code, reason }) => {
      active.delete(id);
      reply({ close: { code, reason } });
    };
  }

  // This side mints the media ticket and holds the socket. The peer only
  // chooses a validated route of this grant's host.
  let streams = 0;
  function media(id, reply, input) {
    if (!binary || !channel.active || !current?.() || streams >= 4) return reply({ close: { code: 1013, reason: "" } });
    streams++;
    const control = new AbortController();
    let socket, queued = 0;
    function end(code, reason = "") {
      if (control.signal.aborted) return;
      control.abort();
      streams--;
      active.delete(id);
      socket?.close();
      reply({ close: { code, reason } });
    }
    function forward(data) {
      if (!channel.active || !current()) return end(1008);
      const text = typeof data === "string";
      // Control changes and refresh hints must arrive even if an image has
      // exhausted its binary window. Give them their own ordering key on
      // Connect's control lane. Keep image headers and bytes together.
      if (text && input.render === "gecko-v1" && data.length <= 4096) {
        let message;
        try { message = JSON.parse(data); } catch { return end(1002); }
        if (message?.type === "geckoRefresh" || (message?.type === "control" && message.renderer === "gecko-v1")) {
          reply({ request: "gecko-control:" + id, mediaControl: data });
          return;
        }
      }
      const bytes = text ? Buffer.from(data) : new Uint8Array(data);
      if ((queued += 5 + bytes.length) > mediaLimit) return end(1006);
      const head = new Uint8Array(5 + Math.min(bytes.length, binaryPiece - 5));
      head[0] = text ? 1 : 0;
      new DataView(head.buffer).setUint32(1, bytes.length);
      head.set(bytes.subarray(0, head.length - 5), 5);
      const pieces = [head];
      for (let i = head.length - 5; i < bytes.length; i += binaryPiece) pieces.push(bytes.subarray(i, i + binaryPiece));
      for (const piece of pieces) channel.sendBinary(id, piece).then(() => { queued -= piece.length; }, () => end(1006));
    }
    active.set(id, message => {
      if (!channel.active || !current()) return end(1008);
      try {
        if (socket && typeof message.send === "string") return socket.send(message.send);
        if (socket && typeof message.sendBytes === "string") return socket.send(Buffer.from(message.sendBytes, "base64"));
      } catch { /* A closed host socket ends the stream below. */ }
      end(1000);
    });
    openMedia(host, input, control.signal, true).then(ws => {
      socket = ws;
      ws.addEventListener("message", ({ data }) => forward(data));
      ws.addEventListener("close", ({ code, reason }) => end(code, reason));
      if (control.signal.aborted) return ws.close();
      if (!channel.active || !current()) return end(1008);
      reply({ open: true });
    }, () => end(1006)); // Local errors can name the host's address.
  }

  async function request(id, reply, work) {
    const controller = new AbortController();
    active.set(id, () => controller.abort());
    try {
      await work(AbortSignal.any([controller.signal, AbortSignal.timeout(limit)]));
    } catch {
      reply({ error: true }); // Local errors can name the host's address or socket.
    } finally {
      uploads.delete(id);
      controller.abort();
      active.delete(id);
    }
  }

  if (binary) channel.onbinary = async (id, bytes) => {
    try { await uploads.get(id)?.write(bytes); }
    catch { active.get(id)?.({ abort: true }); }
  };
  channel.onmessage = message => {
    const { id } = message ?? {};
    if (!Number.isSafeInteger(id)) return;
    if (binary && message.end) {
      try { uploads.get(id)?.end(); } catch { active.get(id)?.(message); }
      return;
    }
    if (!binary && (typeof message.chunk === "string" || message.end)) return uploads.get(id)?.(message);
    if (active.has(id)) return active.get(id)(message);
    const reply = data => void channel.send({ id, ...data }).catch(() => {
      // A rejected payload (e.g. too large) must not leave the peer waiting.
      const failure = message.open !== undefined ? { close: { code: 1006, reason: "" } } : { error: true };
      void channel.send({ id, ...failure }).catch(() => channel.close());
      active.get(id)?.({ abort: true });
    });
    if (active.size >= 32) return reply({ error: true });
    if (message.readThreadResource !== undefined) {
      if (!host?.readThreadResource || !current?.() || !channel.active) return reply({ error: true });
      void request(id, reply, async signal => {
        const value = await host.readThreadResource(message.readThreadResource, signal);
        if (channel.active && current() && !signal.aborted) reply({ value });
        else reply({ error: true });
      });
    } else if (message.dictation !== undefined || message.transcribe !== undefined) {
      if (!dictation || !current?.() || !channel.active) return reply({ error: true });
      void request(id, reply, async signal => {
        const size = message.transcribe?.size;
        if (message.transcribe && !(size > 0 && size <= maxRecording)) throw new Error();
        const value = message.transcribe ? await dictation.transcribe(binary
          ? await readBody(receive(id, [{ size }], signal)[0].stream, maxRecording) : await upload(id, size, signal), signal)
          : await dictation.state(signal);
        if (channel.active && current() && !signal.aborted) reply({ value });
        else reply({ error: true });
      });
    } else if (message.hostLoad !== undefined) {
      // Only the operator's authenticated host/tet session can supply the sample.
      if (message.hostLoad !== true || Object.keys(message).length !== 2 ||
          (!host && !tet) || !client || !channel.active || !current?.()) return reply({ error: true });
      void request(id, reply, async signal => {
        const sample = await readHostLoad(client, signal);
        if (channel.active && current()) reply({ sample });
        else reply({ error: true });
      });
    } else if (message.notificationKey !== undefined) {
      const key = notifications && notificationKey(message.notificationKey, host ? hostNotificationKinds : tetNotificationKinds);
      if (!key || !channel.active || !current?.()) return reply({ error: true });
      void request(id, reply, async () => {
        await notifications(key);
        reply(channel.active && current() ? { ok: true } : { error: true });
      });
    } else if (message.hello) {
      if (message.gzip === true) gzip = true;
      if (message.streams !== 1 || !host) return reply(hello);
      paced = true;
      // The peer names the requests every connection starts with, so their answers cost no round trips.
      const first = Array.isArray(message.first) ? message.first.slice(0, 3) : [];
      void Promise.all(first.map(call => new Promise(resolve => {
        relay(undefined, resolve, call, AbortSignal.timeout(5000)).catch(() => resolve(null));
      }))).then(first => reply({ ...hello, streams: 1, first }));
    }
    else if (host && message.fetch) void request(id, reply, signal => relay(id, reply, message.fetch, signal));
    else if (host && message.media !== undefined) media(id, reply, message.media);
    else if (host && message.screenshot !== undefined) {
      if (!binary || !channel.active || !current?.()) return reply({ error: true });
      void request(id, reply, async signal => {
        const bytes = await deviceScreenshot(host, message.screenshot, signal);
        if (!channel.active || !current()) throw new Error();
        await sendBytes(channel, id, bytes, signal);
        reply({ size: bytes.length });
      });
    }
    else if (host && typeof message.open === "string") open(id, reply, message.open, message.browser);
    else if (tet && message.call) {
      const { method, spaceId, params } = message.call;
      void request(id, reply, async signal => {
        if (typeof method !== "string" || typeof spaceId !== "string") throw new Error();
        if (binary && ["sendTet", "respondTet", "writeMatter", "spaceFilesUploadChunk"].includes(method) && params?.files?.length) {
          params.files = receive(id, params.files, signal);
        }
        const { status, data } = await post({ method, spaceId, params }, signal);
        if (status === 200 && method === "spaceFilesDownloadChunk") {
          const { bytes, ...metadata } = data.value;
          await sendBytes(channel, id, bytes, signal);
          data.value = metadata;
        } else if (binary && status === 200 && homeDownloads.has(method)) {
          data.value = await sendFile(channel, id, data.value, signal);
        }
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
  const binary = channel.binary === true;
  const handlers = new Map();
  let next = 0;
  let closed = false;
  const send = message => channel.send(message);
  if (binary) channel.onbinary = (id, bytes) => handlers.get(id)?.write?.(bytes);
  channel.onmessage = message => handlers.get(message?.id)?.(message);
  channel.onclose = () => {
    closed = true;
    for (const handler of [...handlers.values()]) handler(null);
    handlers.clear();
  };

  // A binary fetch resolves at the headers. Its handler stays until the body
  // ends or its reader cancels, including after a channel change.
  function exchange(message, signal, body, files) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (closed) return reject(new TypeError("fetch failed"));
      const id = ++next;
      const chunk = message.call?.method === "spaceFilesDownloadChunk";
      const download = chunk || homeDownloads.has(message.call?.method) || message.screenshot !== undefined;
      const reader = binary && body ? body.getReader() : null;
      const sending = binary && (body || files) ? new AbortController() : null;
      const parts = [];
      let stream;
      let size = 0;
      const finish = (reply, error = new TypeError("fetch failed")) => {
        if (!handlers.delete(id)) return;
        signal?.removeEventListener("abort", abort);
        sending?.abort();
        void reader?.cancel().catch(() => {});
        if (stream) {
          if (reply?.end && reply.size === size) void stream.writer.close().catch(() => {});
          else stream.abort(error);
          return;
        }
        if (!reply || reply.error) return reject(error);
        if (message.screenshot !== undefined) return reply.size === size ? resolve(Buffer.concat(parts)) : reject(error);
        if (binary && download && reply.status === 200) {
          if (reply.data.value?.size !== size) return reject(error);
          if (chunk) reply.data.value.bytes = Buffer.concat(parts);
          else reply.data.value.base64 = Buffer.concat(parts).toString("base64");
          return resolve(reply);
        }
        resolve(parts.length ? { ...reply, body: Buffer.concat(parts) } : reply);
      };
      const stop = error => {
        if (!handlers.has(id)) return;
        void send({ id, abort: true }).catch(() => {});
        finish(null, error);
      };
      const abort = () => stop(signal.reason);
      signal?.addEventListener("abort", abort, { once: true });
      function handle(reply) {
        if (binary && reply?.start && message.fetch && !stream) {
          stream = fileStream();
          stream.writer.closed.catch(stop); // Cancelling the response also stops the host's HTTP reader.
          return resolve({ ...reply.start, body: stream.readable });
        }
        if (binary || typeof reply?.chunk !== "string") return finish(reply);
        parts.push(Buffer.from(reply.chunk, "base64"));
        if ((size += parts.at(-1).length) > maxFile) stop();
      }
      handle.write = async bytes => {
        if ((!stream && !download) || !bytes.length || bytes.length > binaryPiece || (size += bytes.length) > maxFile) return stop();
        if (stream) await stream.write(bytes).catch(stop);
        else parts.push(bytes);
      };
      handlers.set(id, handle);
      void (async () => {
        await send({ id, ...message });
        if (files) {
          for (const file of files) {
            await sendFile(channel, id, file, sending.signal);
            if (!handlers.has(id)) return;
            await send({ id, end: true });
          }
        }
        if (!body) return;
        if (reader) {
          let sent = 0;
          while (handlers.has(id)) {
            const { done, value } = await reader.read();
            if (done) break;
            if ((sent += value.length) > maxFile) throw new TypeError("fetch failed");
            await sendBytes(channel, id, value, sending.signal);
          }
        } else for (let i = 0; i < body.length && handlers.has(id); i += piece) {
          await send({ id, chunk: body.subarray(i, i + piece).toString("base64") });
        }
        if (handlers.has(id)) await send({ id, end: true });
      })().catch(stop);
    });
  }

  async function hostLoad(signal) {
    if (!channel.active) return null;
    const { sample } = await exchange({ hostLoad: true }, signal);
    return channel.active && !signal.aborted ? loadSample(sample) : null;
  }

  const first = [["GET", "/.well-known/seszat/environment"], ["POST", "/api/auth/websocket-ticket/rpc"], ["GET", "/api/auth/session"]]
    .map(([method, path]) => ({ method, path,
      headers: { accept: "application/json", [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION) } }));
  const { host, tet, streams, first: answers } = await exchange({ hello: true, gzip: true, streams: 1, first });
  const known = new Map(first.map(({ method, path }, i) => [method + path, answers?.[i]]).filter(([, answer]) => answer));
  const knownUntil = performance.now() + 20_000;
  if (tet) {
    const { owner, homeEnvironmentId } = tet;
    function request(call, signal) {
      if (call.method === "spaceFilesUploadChunk") {
        const { files: [{ stream, size }], ...params } = call.params;
        return exchange({ call: { ...call, params: { ...params, files: [{ size }] } } }, signal, stream);
      }
      const files = binary && ["sendTet", "respondTet", "writeMatter"].includes(call.method) && call.params?.files;
      if (!files?.length) return exchange({ call }, signal);
      const metadata = files.map(file => ({ name: file.name, mime: file.mime, ...selection(file), size: Buffer.byteLength(file.base64, "base64") }));
      return exchange({ call: { ...call, params: { ...call.params, files: metadata } } }, signal, null, files);
    }
    return { tet: { owner, homeEnvironmentId, remote: true, guidance: tet.guidance === true, request, hostLoad, transport: () => channelTransport(channel) } };
  }

  async function fetch(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== origin) throw new TypeError("fetch failed");
    if (binary && request.method === "POST" && url.pathname.startsWith("/api/attachments/upload/") && !request.body) {
      throw new TypeError("Missing attachment body.");
    }
    const message = { method: request.method, path: url.pathname + url.search,
      headers: pick(Object.fromEntries(request.headers), [...assetHeaders, "content-type"]) };
    let body = request.body;
    if (request.method === "POST" && jsonPath.test(url.pathname)) {
      // Small JSON requests travel in the fetch message. File uploads keep their own lane.
      if (!body) throw new TypeError("fetch failed");
      message.body = utf8.decode(await readBody(body, maxJson));
      body = null;
    } else if (!binary && body) body = await readBody(body, maxFile);
    // One use each: a later request asks the host again.
    const key = message.method + message.path, answer = performance.now() < knownUntil && known.get(key);
    known.delete(key);
    const reply = answer || await exchange({ fetch: message }, request.signal, body);
    const bodyless = request.method === "HEAD" || [101, 204, 205, 304].includes(reply.status);
    let content = bodyless ? null : reply.body;
    if (!bodyless && typeof reply.bodyGzip === "string") {
      try { content = decompressText(reply.bodyGzip); } catch { throw new TypeError("fetch failed"); }
    }
    return new Response(content, { status: reply.status, headers: reply.headers });
  }

  // The SDK's socket service: a WebSocket-like object whose frames cross the channel.
  let opening;
  function connectSocket(address, browser) {
    const url = new URL(address);
    const id = ++next;
    const socket = Object.assign(new EventTarget(), { readyState: 0, binaryType: "blob",
      send(data) {
        if (socket.readyState !== 1) throw new DOMException("The socket is not open.", "InvalidStateError");
        if (typeof data !== "string") throw new TypeError("Only text frames are relayed.");
        if (streams === 1) {
          if (paced.has(streamAck.exec(data)?.[1])) return;
          // The channel itself finds out when its peer is gone. A pause must not end the socket.
          if (data === socketPing) {
            return void queueMicrotask(() => {
              if (socket.readyState === 1) socket.dispatchEvent(new MessageEvent("message", { data: socketPong }));
            });
          }
        }
        void send({ id, send: data }).catch(() => {
          if (socket.readyState !== 1) return;
          end(1006, "");
          void send({ id, close: true }).catch(() => {});
        });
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
    const codec = streams === 1 && streamCodec();
    // Requests whose parts the host acknowledges itself.
    const paced = new Set();
    function opened() {
      if (socket.readyState !== 0) return;
      socket.readyState = 1;
      socket.dispatchEvent(new Event("open"));
    }
    handlers.set(id, message => {
      if (!message || message.error) end(1006, "");
      else if (message.open) {
        opening = message.browserOpening;
        opened();
      } else if (codec && typeof message.messageDeflate === "string" && socket.readyState === 1) {
        let data;
        try { data = codec.unpack(message.messageDeflate); } catch { return end(1006, ""); }
        const request = streamPart.exec(data)?.[1];
        if (request) paced.add(request);
        socket.dispatchEvent(new MessageEvent("message", { data }));
      } else if ((typeof message.message === "string" || typeof message.messageGzip === "string") && socket.readyState === 1) {
        let data;
        try {
          data = typeof message.messageGzip === "string" ? decompressText(message.messageGzip) : message.message;
        } catch {
          return end(1006, "");
        }
        socket.dispatchEvent(new MessageEvent("message", { data }));
      } else if (message.close) end(message.close.code, message.close.reason);
    });
    send({ id, open: url.search, browser }).catch(() => handlers.get(id)?.(null));
    // The host keeps what arrives before its own socket opens.
    if (streams === 1 && browser === undefined) queueMicrotask(opened);
    return socket;
  }

  function openMedia(input, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (closed || !host.media) return reject(Object.assign(new Error("Media is unavailable on this computer."), { status: 503 }));
      const id = ++next;
      let view, message, filled = 0, kind = 0, pending = 0;
      const stop = () => void send({ id, close: true }).catch(() => {});
      const fault = () => { stop(); end(1006); };
      function end(code, reason = "") {
        if (!handlers.delete(id)) return;
        signal?.removeEventListener("abort", abort);
        if (view) return view.end(code, reason);
        reject(signal?.aborted ? signal.reason : Object.assign(new Error("The media stream is unavailable."), { status: 503 }));
      }
      function abort() {
        stop();
        end(1000);
      }
      function transmit(data) {
        const bytes = typeof data === "string" ? null : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data);
        const length = bytes ? bytes.length : data.length;
        if ((pending += length) > mediaLimit) return fault();
        send(bytes ? { id, sendBytes: bytes.toString("base64") } : { id, send: data })
          .then(() => { pending -= length; }, fault);
      }
      function handle(reply) {
        if (reply?.open === true && !view) {
          view = mediaSocket(transmit, () => {
            handlers.delete(id);
            signal?.removeEventListener("abort", abort);
            stop();
          });
          return resolve(view.socket);
        }
        if (view && input.render === "gecko-v1" && typeof reply?.mediaControl === "string")
          return view.receive(reply.mediaControl);
        const { code, reason } = reply?.close ?? {};
        end(Number.isSafeInteger(code) ? code : 1006, typeof reason === "string" ? reason : "");
      }
      handle.write = bytes => {
        if (!view) return fault();
        if (!message) {
          if (bytes.length < 5 || bytes[0] > 1) return fault();
          const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
          if (length > mediaLimit) return fault();
          [kind, message, filled, bytes] = [bytes[0], new Uint8Array(length), 0, bytes.subarray(5)];
        }
        if (filled + bytes.length > message.length) return fault();
        message.set(bytes, filled);
        if ((filled += bytes.length) < message.length) return;
        const data = message;
        message = null;
        if (!kind) return view.receive(data.buffer);
        try { view.receive(utf8.decode(data)); } catch { fault(); }
      };
      handlers.set(id, handle);
      signal?.addEventListener("abort", abort, { once: true });
      send({ id, media: input }).catch(() => end(1006));
    });
  }
  async function screenshot(input, signal) {
    if (!host.media) fail(503, "Screenshots are unavailable on this computer.");
    return exchange({ screenshot: input }, signal).catch(() => {
      signal?.throwIfAborted();
      fail(503, "The screenshot is unavailable.");
    });
  }

  const { environmentId, name, person } = host;
  async function readThreadResource(input, signal) {
    const { value } = await exchange({ readThreadResource: input }, signal).catch(() => {
      signal.throwIfAborted();
      fail(403, "File access unavailable.");
    });
    signal.throwIfAborted();
    if (!channel.active) fail(403, "Computer disconnected.");
    return value;
  }
  async function dictate(message, signal, samples) {
    const { value } = await exchange(message, signal, samples && (binary ? new Blob([samples]).stream() : samples)).catch(() => {
      signal.throwIfAborted();
      fail(503, "Dictation is unavailable.");
    });
    signal.throwIfAborted();
    return value;
  }
  // A fresh placeholder per channel makes pool.register replace the previous connection.
  // It never leaves this process: the relay sends only the headers listed above.
  return { host: { environmentId, name, url: origin, auth: { type: "bearer", token: randomUUID() },
    peerStatus: host.peerStatus ?? "update",
    person, personal: !person, fetch, webSocketConstructor: address => connectSocket(address), hostLoad,
    openMedia, deviceScreenshot: screenshot,
    readThreadResource: host.threadRead === true ? readThreadResource : undefined,
    dictation: host.dictation === true ? {
      state: signal => dictate({ dictation: true }, signal),
      transcribe: (samples, signal) => dictate({ transcribe: { size: samples.length } }, signal, samples),
    } : undefined,
    browserSocket(grant) {
      if (!channel.active || !opening) fail(403, "Browser access requires a permanent host connection.");
      const browser = { ...grant, opening };
      return address => connectSocket(address, browser);
    } } };
}
