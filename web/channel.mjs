// SPDX-License-Identifier: MPL-2.0
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "./host.mjs";
import { contactGrant, receiveFiles, sendBytes, sendFile } from "../shared/remote.mjs";
import { fail, granted, requirePersonal } from "../shared/seszat.mjs";

export async function serveContact(channel, device, home, tet) {
  const generation = home.generation;
  const current = () => home.ready && granted(home) && generation === home.generation;
  if (!current()) return channel.close();
  if (!home.person) await requirePersonal(home.client);
  if (!current()) return channel.close();
  servePage(channel, device, null, tet, current);
}

// Each grant owns a separate workspace, even when both services run on one computer.
export function servePage(channel, device, host, tet, current = () => true) {
  if (Boolean(host) === Boolean(tet)) throw new Error("Serve exactly one host or Tet home.");
  const client = { id: device };
  const lifetime = new AbortController();
  const authorized = c => c === client && !lifetime.signal.aborted && current();
  const app = connect({ hosts: host ? [host] : [], tet: tet && contactGrant(tet) }, authorized, channel.close);
  async function run(action, data, signal, transfer) {
    // Reopening a parked host creates a new workspace. Even a connected SDK
    // has no threads or projects until its first shell snapshot arrives.
    if (host && ["navigation", "open", "search", "resolve"].includes(action)) {
      const ready = await Promise.race([app.firstShell, delay(12_000, false, { signal })]);
      signal.throwIfAborted();
      if (!ready) fail(503, "This host is offline.");
    }
    if (!authorized(client)) return channel.close();
    if (action === "navigation") return app.navigation();
    if (action === "open") return app.open(client, data, signal);
    if (action === "resolve" && host) return app.resolve(data.ref);
    return app.request(client, action, data, signal, transfer);
  }
  channel.onclose = () => { lifetime.abort(); app.dispose(); };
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
      const uploading = call === "send" || call === "respond";
      if ((uploading || call === "askMemory") && data.params?.files !== undefined &&
          (!Array.isArray(data.params.files) || !uploading)) fail(400, "Invalid attachments.");
      if (uploading && data.params?.files?.length) {
        if (uploads >= 4) fail(429, "Too many uploads.");
        try { controller.upload = receiveFiles(data.params.files, signal); }
        catch { fail(400, "Invalid attachments."); }
        uploads++;
        data.params.files = controller.upload.files;
      }
      const download = ["openFile", "previewFile", "openSaved"].includes(call);
      const transfer = download ? { signal, write(bytes) {
        if (!authorized(client)) return channel.close();
        return sendBytes(channel, request, bytes, signal);
      } } : undefined;
      let value = await run(action, data, signal, transfer);
      if (!authorized(client)) return channel.close();
      if (binary && action === "open") value.binary = true;
      if (download && value.base64 !== undefined) value = await sendFile(channel, request, value, signal);
      signal.throwIfAborted();
      reply = { request, status: 200, value };
    } catch (error) {
      const safe = [400, 401, 403, 404, 409, 410, 413, 429, 502, 503].includes(error.status);
      reply = { request, status: safe ? error.status : 500, error: safe ? error.message : "Request failed." };
    } finally {
      if (controller.upload) uploads--;
      controller.abort();
      active.delete(request);
    }
    if (!lifetime.signal.aborted) await channel.send(reply);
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
