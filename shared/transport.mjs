// SPDX-License-Identifier: MPL-2.0
// Same implementation in a regular web page, the desktop broker and the operator.
// Only a live owner shell can settle a move. An offline destination, or a stale
// source without the newly accepted move, proves nothing about its outcome.
export function reconcileHandoffs(reservations, lookup, finish, pending) {
  for (const id of pending) if (!reservations.some(move => move.handoffId === id)) pending.delete(id);
  for (const move of reservations) {
    const { handoffId, handoffFrom, environmentId, threadId } = move;
    const source = lookup(handoffFrom);
    const state = source?.handoff;
    const matches = state?.handoffId === handoffId && state.environmentId === environmentId;
    const arrived = matches ? state.state === "departed" && state.threadId === threadId : !!lookup(move)?.arrived;
    if (!arrived) {
      if (matches && state.state !== "failed") { pending.add(handoffId); continue; }
      if (!source || (!matches && !pending.has(handoffId) && Date.now() < move.expires)) continue;
    }
    pending.delete(handoffId);
    void finish({ handoffFrom, handoffId, environmentId, threadId, arrived }).catch(() => {});
  }
}

// A device may reach storage even when the home cannot. Reuse the home's live
// measurements, but always report this device's own route.
export async function storageRoute(snapshot, hostId, name, client, signal) {
  const measured = snapshot.remoteHosts?.find(row => row.hostId === hostId && row.online);
  if (measured && client.transport().mode !== "offline") return { ...measured, name, transport: client.transport() };
  const spaces = snapshot.spaces.filter(space => space.remote && space.storageHostId === hostId);
  const live = await client.status(spaces.map(({ spaceId: id, name, folderName, storageRootId }) =>
    ({ id, name, folderName, storageRootId })), signal);
  // Only the home owns bindings and moves. A host reports measurements for its own Spaces.
  const rows = new Map(live.spaces.map(row => [row.spaceId, row]));
  for (const space of spaces) {
    const row = rows.get(space.spaceId);
    if (!row) continue;
    for (const key of ["online", "error", "logicalBytes", "allocatedBytes", "fileCount", "datalessCount",
      "conflictCount", "hasDataless", "hasConflicts"]) space[key] = row[key];
  }
  return { hostId, name, roots: live.roots, transport: client.transport(), online: true };
}

// Only for independent reads. Give slower hosts a short grace period after
// the first reply. A failed host is never evidence of an empty result.
export async function readHosts(hosts, read, signal, timeout = 9000, grace = 1500) {
  signal?.throwIfAborted();
  const stop = new AbortController();
  const done = Promise.withResolvers();
  const deadline = setTimeout(done.resolve, timeout);
  signal?.addEventListener("abort", done.resolve, { once: true });
  const pending = hosts.entries();
  const replies = [];
  let late;
  async function worker() {
    for (const [index, host] of pending) {
      if (stop.signal.aborted) return;
      try {
        const reply = await read(host, stop.signal);
        if (stop.signal.aborted) return;
        replies[index] = reply;
        late ??= setTimeout(done.resolve, grace);
      } catch { /* Missing replies are reported below. */ }
    }
  }
  const workers = Array.from({ length: Math.min(3, hosts.length) }, worker);
  try { await Promise.race([Promise.all(workers), done.promise]); }
  finally {
    stop.abort();
    clearTimeout(deadline);
    clearTimeout(late);
    signal?.removeEventListener("abort", done.resolve);
  }
  signal?.throwIfAborted();
  // Sparse slots belong to failed or unfinished reads. Keep the caller's order.
  const values = Object.values(replies);
  return { values, partial: values.length !== hosts.length };
}

// Bytes each service sent and received directly and through the relay since the last
// take. An installed device keeps them for itself. Nothing here goes to Connect.
let traffic = {};
export function count(service, path, bytes) {
  (traffic[service] ??= { direct: 0, relay: 0 })[path] += bytes;
}
export function takeTraffic() {
  const taken = traffic;
  traffic = {};
  return taken;
}

const random = () => crypto.getRandomValues(new Uint8Array(32));
export const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
export const decode = value => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
// Only a confirmed v2 session may exchange descriptions or application data.
export function directPath(route, Peer, { signal, receive, up, down }) {
  const offerer = route.side === "device";
  let peer, data, attempt, negotiation, retry, disabled, closed, failures = 0;
  function drop() {
    clearTimeout(negotiation);
    clearTimeout(retry);
    const old = peer;
    peer = data = attempt = null;
    void old?.close();
    if (closed) return;
    if (old) down();
    if (offerer && Peer && !disabled) {
      const ms = Math.min(60000, 4000 * 2 ** Math.min(failures++, 4));
      retry = setTimeout(negotiate, ms * (0.75 + Math.random() / 2));
    }
  }
  async function negotiate(offer) {
    if (!Peer || disabled || closed || (offerer ? offer || peer : !offer)) return;
    if (peer) drop();
    const id = attempt = offer?.id ?? encode(random());
    try {
      const pc = peer = new Peer({ iceServers: route.stun ? [{ urls: route.stun }] : [], iceUseDefaultStunServer: false });
      negotiation = setTimeout(drop, 15000);
      const failed = () => { if (pc === peer) drop(); };
      pc.onconnectionstatechange = () => {
        if (["closed", "failed", "disconnected"].includes(pc.connectionState)) failed();
      };
      const dc = data = pc.createDataChannel("nostreka", { negotiated: true, id: 0 });
      dc.binaryType = "arraybuffer";
      dc.onmessage = event => { if (pc === peer) receive(event.data); };
      dc.onerror = dc.onclose = failed;
      dc.onopen = () => {
        if (pc !== peer) return;
        failures = 0;
        clearTimeout(negotiation);
        up();
      };
      if (offer) await pc.setRemoteDescription(offer.description);
      await pc.setLocalDescription(offer ? await pc.createAnswer() : await pc.createOffer());
      if (pc.iceGatheringState !== "complete") await new Promise(resolve => {
        const timer = setTimeout(resolve, 4000);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") { clearTimeout(timer); resolve(); }
        };
      });
      if (pc !== peer) return;
      const { type, sdp } = pc.localDescription;
      await signal({ id, description: { type, sdp } });
    } catch { if (id === attempt) drop(); }
  }
  return {
    start: () => negotiate(),
    drop,
    close() { closed = true; drop(); },
    onlyRelay(value) { disabled = !!value; if (disabled) drop(); else void negotiate(); },
    description(message) {
      if (!offerer && message.description?.type === "offer") void negotiate(message);
      else if (offerer && peer && message.id === attempt && message.description?.type === "answer") {
        const pc = peer;
        pc.setRemoteDescription(message.description).catch(() => { if (pc === peer) drop(); });
      }
    },
    send(frame) {
      if (data?.readyState !== "open") return false;
      try { data.send(frame.buffer); return true; } catch { drop(); return false; }
    },
  };
}

export function connectRoute(route, options = {}) {
  const { control, offer } = options;
  if (!control?.active || route.mode !== "control") throw new Error("Missing control channel.");
  return control.open(route, options, offer);
}

// What the library refused must not come back from a message once the library is out of reach.
// It counts until the library itself hands the version over again.
export function refusals() {
  const known = new Map();
  const key = ({ spaceId, id, versionId }) => JSON.stringify([spaceId, id, versionId]);
  return {
    note(version, error) { if ([403, 404, 410].includes(error.status)) known.set(key(version), error.status); },
    forget: version => known.delete(key(version)),
    status: version => known.get(key(version)),
  };
}

// Completes an answer of changedParts() (parts.mjs) from the lists that its reader named.
export function joinParts(base, { changes = {}, ...value }) {
  for (const [name, change] of Object.entries(changes)) {
    const known = base?.[name];
    if (!known) throw new Error("Unknown list.");
    if (!change) {
      value[name] = known;
      continue;
    }
    const list = change.object ? Object.entries(known) : known;
    const rows = change.steps.flatMap(step => Array.isArray(step) ? list.slice(step[0], step[0] + step[1]) : [step.row]);
    value[name] = change.object ? Object.fromEntries(rows) : rows;
  }
  return value;
}
