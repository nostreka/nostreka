// SPDX-License-Identifier: MPL-2.0
import { changedParts } from "../shared/parts.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { readHostLoad } from "../client/inspection.mjs";
import { connect } from "./host.mjs";
import { guidanceEditor, serveGuidance } from "../connect/guidance.mjs";
import { channelTransport, homeGrant, receiveFiles, sendBytes, sendFile, serveRemote } from "../shared/remote.mjs";
import { fail, granted, requirePersonal } from "../shared/seszat.mjs";

export async function serveContact(channel, route, home, tet, active, notifications) {
  const generation = home.generation;
  const current = () => active() && home.ready && granted(home) && generation === home.generation;
  if (!current()) return channel.close();
  if (!home.person) await requirePersonal(home.client);
  if (!current()) return channel.close();
  if (route.service === "guidance") return serveGuidance(channel, route, tet, current);
  if (route.service !== "tet") return channel.close();
  const permanent = !route.web && route.expires === undefined;
  const guidance = permanent || route.web ? await guidanceEditor(tet, route.device, current, { permanent }) : undefined;
  serveDevice(channel, route.device, { tet, client: home.client, current, web: route.web, guidance,
    ...(notifications && permanent && { notifications: key => notifications(route.device, key) }) }, current);
}

// Both clients prove possession of the same kind of device grant. Only an
// encrypted first message selects the protocol. It cannot change the service.
export function serveDevice(channel, device, service, current, onHostHello) {
  channel.onmessage = message => {
    if (!current()) return channel.close();
    const finish = channel.onclose;
    if (!service.web && message?.hello === true && Number.isSafeInteger(message.id)) {
      serveRemote(channel, service);
    } else if (Number.isSafeInteger(message?.request) && typeof message.action === "string") {
      servePage(channel, device, service.host, service.tet, current, service.client, service.guidance);
    } else return channel.close();
    const close = channel.onclose, receive = channel.onmessage;
    channel.onclose = code => { try { close(code); } finally { finish?.(code); } };
    channel.onmessage = next => current() ? receive(next) : channel.close();
    channel.onmessage(message);
    if (message.hello === true && Number.isSafeInteger(message.id) && current()) onHostHello?.();
  };
}

// Track in-flight moves per (Tet home, device) across channel reconnects so a reconnected
// page cannot read a pre-move catalog while an earlier move from the same device is still settling.
const deviceMoves = new WeakMap();
function movesFor(tet, device) {
  let byDevice = deviceMoves.get(tet);
  if (!byDevice) { byDevice = new Map(); deviceMoves.set(tet, byDevice); }
  let state = byDevice.get(device);
  if (!state) { state = { moving: new Set(), ended: 0 }; byDevice.set(device, state); }
  return state;
}

// Each grant owns a separate workspace, even when both services run on one computer.
function servePage(channel, device, host, tet, current, hostClient, guidance) {
  if (Boolean(host) === Boolean(tet)) throw new Error("Serve exactly one host or Tet home.");
  const client = { id: device };
  const lifetime = new AbortController();
  const authorized = c => c === client && !lifetime.signal.aborted && current();
  const home = tet && { ...homeGrant(tet), transport: () => channelTransport(channel) };
  const app = connect({ hosts: host ? [host] : [], tet: home, remote: true }, authorized, channel.close);
  // The page trusts a list it asks for after a move. One read before the move ended, in either way, must not answer it.
  // A refused preview counts too: it can be the first sign that another device moved the thread.
  const moves = tet ? movesFor(tet, device) : null;
  let read = moves ? moves.ended : 0;
  async function readMoves(signal) {
    while (moves.moving.size) {
      let stop;
      const aborted = new Promise((_, reject) => {
        stop = () => reject(signal.reason);
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
      try { await Promise.race([Promise.allSettled(moves.moving), aborted]); }
      finally { signal.removeEventListener("abort", stop); }
      signal.throwIfAborted();
    }
    if (read === moves.ended) return;
    const seen = moves.ended;
    await app.refreshHome();
    read = seen;
  }
  async function run(action, data, signal, transfer) {
    // Reopening a parked host creates a new workspace. Even a connected SDK
    // has no threads or projects until its first shell snapshot arrives.
    if (host && ["navigation", "open", "search", "resolve", "hostLoad", "usageLimits", "stopListedThread", "peekThreads", "scheduledTasks"].includes(action)) {
      // Opening a thread the first list left out waits for it. Older pages read the list only once, so they get it whole.
      const first = action === "open" || (action === "navigation" && data?.partial);
      const ready = await Promise.race([first ? app.firstList : app.firstShell, delay(12_000, false, { signal })]);
      signal.throwIfAborted();
      if (!ready) fail(503, "This computer is offline.");
    }
    if (tet && action === "navigation") await readMoves(signal);
    if (tet && ["navigation", "open", "search", "resolve"].includes(action)) await app.ensureHome();
    if (!authorized(client)) return channel.close();
    if (action === "finishHandoff" && home) {
      const { status, data: reply } = await home.request({ method: action, spaceId: "personal", params: data }, signal);
      if (status !== 200) fail(status, reply.error);
      return reply.value;
    }
    // The thread can be on a computer that this home does not open for the page.
    if (action === "conversationLookup" && home) {
      const { status, data: reply } = await home.request({ method: action, spaceId: "personal",
        params: { ref: { source: "seszat", ...data.ref }, off: data.off } }, signal);
      if (status !== 200) fail(status, reply.error);
      return reply.value;
    }
    if ((action === "threadFiles" || action === "deleteThreadFiles") && home) {
      const { status, data: reply } = await home.request({ method: action, spaceId: "personal",
        params: { ref: { source: "seszat", ...data.ref }, files: data.files, pending: data.pending } }, signal);
      if (status !== 200) fail(status, reply.error);
      return reply.value;
    }
    if (action === "setThreadProject" && home) {
      const { status, data: reply } = await home.request({ method: action, spaceId: data.spaceId,
        params: { ref: { source: "seszat", ...data.ref }, projectId: data.projectId ?? null } }, signal);
      if (status !== 200) fail(status, reply.error);
      return reply.value;
    }
    if ((action === "previewMove" || action === "move") && home) {
      const { spaceId, ref, to, preview } = data;
      // Keep an in-flight move attached to the home until it settles so a reconnected channel waits for its outcome.
      const answer = home.request({ method: action, spaceId, params: { ref, to, preview } },
        action === "move" ? AbortSignal.timeout(190_000) : signal);
      const done = answer.then(({ status }) => action === "move" || status !== 200, () => true)
        .then(changed => { if (changed) moves.ended++; moves.moving.delete(done); });
      if (action === "move") moves.moving.add(done);
      await done;
      signal.throwIfAborted();
      const { status, data: reply } = await answer;
      if (status !== 200) fail(status, reply.error);
      return reply.value;
    }
    if (action === "reserve" && home) {
      const ask = async (method, params) => {
        const { status, data: reply } = await home.request({ method, spaceId: data.spaceId, params }, signal);
        if (status !== 200) fail(status, reply.error);
        return reply.value;
      };
      const { archive } = data;
      const ref = await ask("reserve", { environmentId: data.environmentId, archive, replaces: data.replaces, handoffFrom: data.handoffFrom,
        ...(data.projectId !== undefined && { projectId: data.projectId }) });
      if (!archive) return ref;
      const { context, contextFiles } = await ask("history", { ref: archive });
      return { ...ref, context, contextFiles };
    }
    if (action === "hostLoad") {
      if ((!host && !(tet && hostClient)) || !data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length) {
        fail(403, "Access to this computer is unavailable.");
      }
      if (host) return app.hostLoad(client, signal);
      const sample = await readHostLoad(hostClient, signal);
      if (!authorized(client)) fail(403, "Access to this computer ended.");
      return sample;
    }
    if (action === "usageLimits" && host) return app.usageLimits(client, signal);
    if (action === "scheduledTasks" && host) return app.scheduledTasks(client, { ...data, environmentId: host.environmentId }, signal);
    if (action === "stopListedThread" && host) return app.stopListedThread({ environmentId: host.environmentId, threadId: data.threadId });
    if (action === "peekThreads" && host) return app.peekThreads({ environmentId: host.environmentId, threadIds: data.threadIds }, signal);
    if (action === "guidance") {
      if (!guidance) fail(403, "Guidance access unavailable.");
      if (!data || typeof data !== "object" || Array.isArray(data)) fail(400, "Invalid request.");
      const { status, data: reply } = await guidance(data, signal);
      if (!authorized(client)) return channel.close();
      if (status !== 200) fail(status, reply?.error || "Guidance access unavailable.");
      return reply.value;
    }
    if (action === "navigation") {
      const nav = app.navigation();
      return changedParts(guidance ? { ...nav, guidance: true } : nav, data?.have);
    }
    if (action === "open") return app.open(client, data, signal);
    if (action === "resolve" && host) return app.resolve(data.ref);
    return app.request(client, action, data, signal, transfer);
  }
  channel.onclose = code => { lifetime.abort(); app.dispose({ revoked: code === 4003 }); };
  const binary = channel.binary === true;
  const active = new Map();
  let uploads = 0;
  async function handle({ request, action, data }) {
    if (!Number.isSafeInteger(request) || active.has(request) || active.size >= 32) return channel.close();
    const controller = new AbortController();
    active.set(request, controller);
    const signal = AbortSignal.any([controller.signal, lifetime.signal, AbortSignal.timeout(190_000)]);
    let reply;
    try {
      const call = binary && action === "call" && data.method;
      const uploading = call === "send" || call === "respond" || call === "dictate" || call === "spaceFilesUploadChunk";
      if ((uploading || call === "askMemory") && data.params?.files !== undefined &&
          (!Array.isArray(data.params.files) || !uploading)) fail(400, "Invalid attachments.");
      if (uploading && data.params?.files?.length) {
        if (uploads >= 4) fail(429, "Too many uploads.");
        try { controller.upload = receiveFiles(data.params.files, signal); }
        catch { fail(400, "Invalid attachments."); }
        uploads++;
        data.params.files = controller.upload.files;
      }
      // Keep preview bytes off the RPC lane so input replies aren't queued behind images.
      const download = ["openFile", "previewFile", "openSaved", "spaceFilesDownloadChunk"].includes(call) ||
        (call === "readThreadResource" && data.params?.kind === "download") ||
        (call === "threadMediaRead" && data.params.pipelined);
      const transfer = download ? { signal, write(bytes) {
        if (!authorized(client)) return channel.close();
        return sendBytes(channel, request, bytes, signal);
      } } : undefined;
      let value = await run(action, data, signal, transfer);
      if (!authorized(client)) return channel.close();
      if (guidance && value?.navigation) value = { ...value, navigation: { ...value.navigation, guidance: true } };
      if (binary && action === "open") value.binary = true;
      if (download && value.base64 !== undefined) value = await sendFile(channel, request, value, signal);
      signal.throwIfAborted();
      reply = { request, status: 200, value };
    } catch (error) {
      const safe = [400, 401, 403, 404, 409, 410, 413, 426, 429, 502, 503].includes(error.status);
      reply = { request, status: safe ? error.status : 500, error: safe ? error.message : "Request failed." };
    } finally {
      if (controller.upload) uploads--;
      controller.abort();
      active.delete(request);
    }
    if (!authorized(client)) return channel.close();
    await channel.send(reply);
  }
  if (binary) channel.onbinary = async (id, bytes) => {
    if (!current()) return channel.close();
    const controller = active.get(id);
    try { await controller?.upload?.write(bytes); }
    catch { controller?.abort(); }
  };
  channel.onmessage = message => {
    if (binary && (message.abort || message.end)) {
      if (!current()) return channel.close();
      const controller = active.get(message.request);
      if (message.abort) return controller?.abort();
      try { controller?.upload?.end(); } catch { controller?.abort(); }
      return;
    }
    // Do not wait for a request here. Its own file chunks may be next.
    void handle(message).catch(() => channel.close());
  };
}
