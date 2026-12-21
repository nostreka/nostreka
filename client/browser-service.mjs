// SPDX-License-Identifier: MPL-2.0
import { packet } from "../shared/browser-protocol.mjs";
import { fail } from "../shared/seszat.mjs";

async function lookup(service, descriptor, environment) {
  if (!service) fail(503, "Reconnect to the remote browser.");
  const { browser, peer, thread, worker, tab } = descriptor;
  if (service.info.worker !== worker) fail(410, "Firefox restarted. Open a new page.");
  const { meta } = await service.client.call({ op: "catalog" });
  if (!meta.tabs) fail(503, "Remote browser unavailable.");
  const record = meta.tabs.find(row => row.browser === browser && row.worker === worker &&
    row.environment === environment && row.peer === peer && row.thread === thread && row.tab === tab);
  if (!record) fail(410, "This remote tab is no longer available.");
  return { record, settings: meta.settings };
}

export async function closeRemoteTab(service, descriptor, environment) {
  const { record } = await lookup(service, descriptor, environment);
  const { meta } = await service.client.call({ op: "close", tab: record.tab, worker: record.worker, generation: record.generation });
  if (!meta.closed) fail(409, "Could not close the remote tab.");
}

// Adapt the direct Browser channel to the existing sandboxed Gecko viewer.
// There is no capture timer. Only a mounted viewer requests a patch.
export async function remoteViewer(service, descriptor, environment, signal) {
  let { record, settings } = await lookup(service, descriptor, environment);
  const { client, route } = service;
  const { tab, worker } = descriptor;
  const mine = () => record.controller === "owner" && record.owner === route.device;
  const frames = [];
  let terminal, waiting, control, bytes = 0, refreshing = false, dirty = false;
  function publish() {
    control = { type: "control", renderer: "gecko-v1", remoteBrowser: true,
      epoch: record.generation, generation: record.generation, private: record.private,
      controller: mine() ? "you" : record.controller === "owner" ? "another-viewer" : "agent",
      interactive: mine(), canOperate: mine(), loginScope: record.partition === "shared" ? "shared" : "thread",
      newTabScope: settings.scope, transport: service.channel.path };
    waiting?.resolve();
  }
  function apply(next, preference) {
    if (terminal) return;
    if (preference && preference.revision >= settings.revision) settings = preference;
    if (next && next.version >= record.version) {
      if (next.generation !== record.generation) {
        frames.length = bytes = 0;
      }
      record = next;
    }
    publish();
  }
  async function refresh() {
    dirty = true;
    if (refreshing) return;
    refreshing = true;
    try {
      while (dirty && !terminal) {
        dirty = false;
        const next = await lookup(service, descriptor, environment);
        apply(next.record, next.settings);
      }
    } catch { close(); }
    finally { refreshing = false; }
  }
  const unsubscribe = client.subscribe(() => void refresh());
  function close() {
    unsubscribe();
    signal.removeEventListener("abort", close);
    service.signal.removeEventListener("abort", close);
    frames.length = bytes = 0;
    terminal = { type: "closed", code: 4003 };
    waiting?.resolve();
  }
  signal.addEventListener("abort", close, { once: true });
  service.signal.addEventListener("abort", close, { once: true });
  if (signal.aborted || service.signal.aborted) close();
  publish();
  async function read(cancel, binary = false) {
    cancel?.throwIfAborted();
    if (!terminal && !control && !frames.length) {
      const wake = waiting = Promise.withResolvers();
      const timer = setTimeout(wake.resolve, 8000);
      cancel?.addEventListener("abort", wake.resolve, { once: true });
      await wake.promise;
      clearTimeout(timer);
      cancel?.removeEventListener("abort", wake.resolve);
      waiting = null;
      cancel?.throwIfAborted();
    }
    if (terminal) return terminal;
    if (control) {
      const value = control;
      control = null;
      return value;
    }
    if (!frames.length) return null;
    const frame = frames.shift();
    if (!frame.bytes) return frame;
    bytes -= frame.bytes.length;
    if (binary) return frame;
    const { bytes: content, ...meta } = frame;
    return { ...meta, base64: content.toString("base64") };
  }
  async function send(data) {
    if (terminal) fail(403, "Browser access ended.");
    const generation = record.generation;
    const target = { tab, worker, generation };
    if (data.type === "takeControl" || data.type === "releaseControl") {
      const { meta } = await client.call({ ...target, op: "control",
        controller: data.type === "takeControl" ? "owner" : "executor", private: data.private === true });
      if (!meta.record || meta.refused) return refresh();
      return apply(meta.record);
    }
    if (data.type !== "gecko") fail(400, "Invalid remote browser action.");
    const { command, id, epoch } = data;
    if (generation !== epoch || !Number.isSafeInteger(id) || id < 1 || typeof command?.op !== "string") return;
    if (!mine() && (record.private || !(command.op === "attach" || command.op === "sync" && !command.scroll)))
      fail(403, "Take control before sending input.");
    if (command.op === "profile") {
      const { meta } = await client.call({ op: "settings", scope: command.scope, revision: settings.revision });
      return meta.settings ? apply(null, meta.settings) : refresh();
    }
    const result = await client.call({ ...target, op: "command", command });
    if (terminal || generation !== record.generation) return;
    const { record: next, ...meta } = result.meta;
    if (next?.generation !== undefined && next.generation !== generation ||
        ["expired", "revoked", "controller", "private"].includes(meta.refused)) {
      frames.push({ type: "gecko", id, error: "expired" });
      waiting?.resolve();
      return refresh();
    }
    if (next && next.version >= record.version) record = next;
    const raw = packet(meta, result.bytes).subarray(4);
    if (bytes + raw.length > 32 * 1024 * 1024 || frames.length > 128) return close();
    bytes += raw.length;
    for (let at = 0; at < raw.length; at += 256 * 1024) {
      const slice = raw.subarray(at, at + 256 * 1024);
      frames.push({ type: "frame", gecko: id, total: raw.length, start: !at,
        more: at + slice.length < raw.length, bytes: slice });
    }
    waiting?.resolve();
  }
  return { send, read, close, get terminal() { return terminal; },
    get privateControl() { return !terminal && mine() && record.private; } };
}
