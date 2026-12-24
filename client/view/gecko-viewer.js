// SPDX-License-Identifier: MPL-2.0
// What a viewer from before `settle` must have finished: everything the person does in a page.
const inputs = ["edit", "insert", "paste", "key", "select", "point", "grab", "dialog", "upload"];
const quiet = 500;
// The viewer answers within 20 seconds. A timer stands still while a computer sleeps, so the clock decides.
const settleMs = 25_000;

// A reply begins with the length of its description.
function refused(raw) {
  const size = raw.byteLength < 4 ? 0 : new DataView(raw).getUint32(0);
  return !!size && !!JSON.parse(new TextDecoder().decode(new Uint8Array(raw, 4, size))).refused;
}

// A new document can start numbering requests at 1 again. Keep wire IDs
// unique for the entire media session so late patches never cross grants.
export function geckoViewer(send, ready, signIn, menu) {
  let next = 0, port, packet, pick, token = 0, reveals = false, sought, attempt = 0;
  const pending = new Map();
  // Before the page goes back, the viewer sends what it still holds and says whether all of it arrived.
  let settles = false, asked = 0, waiter, timer, deadline;
  function settle(ok) {
    clearTimeout(timer);
    waiter?.resolve(ok && Date.now() <= deadline);
    waiter = null;
  }
  // An older viewer sends one action at a time and keeps the next ones, so it has nothing left only a moment
  // after the last one was answered.
  // Pieces of a file pass beside the other input, so an answer to one says nothing about the other.
  const typing = new Map(), refusals = new Map();
  let last = 0;
  function rest() {
    if (!waiter || settles || typing.size) return;
    clearTimeout(timer);
    const left = last + quiet - Date.now();
    if (left > 0) return void (timer = setTimeout(rest, left));
    const ok = !refusals.size;
    refusals.clear();
    settle(ok);
  }
  function done(wire, ok) {
    pending.delete(wire);
    const lane = typing.get(wire);
    if (typing.delete(wire)) {
      last = Date.now();
      if (!ok) refusals.set(lane, Math.max(wire, refusals.get(lane) ?? 0));
      else if (wire > refusals.get(lane)) refusals.delete(lane);
    }
    rest();
  }
  function detach() {
    port?.close();
    port = packet = pick = sought = null;
    reveals = settles = false;
    pending.clear();
    typing.clear();
    refusals.clear();
    last = 0;
    // What the viewer still held is gone with it.
    settle(false);
    signIn?.(null);
  }
  function request(epoch, command, id, bytes) {
    const wire = ++next;
    if (id !== undefined) pending.set(wire, id);
    if (id !== undefined && inputs.includes(command.op)) typing.set(wire, command.op === "upload");
    send({ type: "gecko", epoch, id: wire, command, ...(bytes && { base64: new Uint8Array(bytes).toBase64() }) });
  }
  // The viewer repeats the number, so a late result never ends a newer search for the same field.
  function seek() {
    if (!reveals || !sought) return;
    sought.attempt = ++attempt;
    port.postMessage({ type: "reveal", kept: sought.kept, attempt });
  }
  function attach(target, epoch, interactive, uploads, fields) {
    detach();
    const { port1, port2 } = new MessageChannel();
    port = port1;
    port.onmessage = ({ data }) => {
      if (port !== port1) return;
      if (data?.type === "pickerReady" && interactive) return ready?.(epoch);
      // Its context menu can open a link and save an image on this computer.
      if (["openLink", "save"].includes(data?.type) && interactive) return menu?.(data);
      // Only a viewer in control can look for a field an agent kept.
      if (data?.type === "revealReady" && interactive && fields) {
        reveals = true;
        return seek();
      }
      if (data?.type === "settleReady" && interactive) return void (settles = true);
      if (data?.type === "settled") {
        if (settles && data.attempt === asked) settle(data.ok === true);
        return;
      }
      if (data?.type === "revealed") {
        if (sought?.attempt && data.attempt === sought.attempt && data.kept === sought.kept) {
          const { finish } = sought;
          sought = null;
          finish(data.found === true);
        }
        return;
      }
      if (data?.type === "signIn") return signIn?.({ epoch, login: data.login, passkey: data.passkey });
      if (data?.type === "picked") {
        if (interactive && pick && data.token === token) {
          const finish = pick;
          pick = null;
          finish(data.item);
        }
        return;
      }
      const { id, command, bytes } = data ?? {};
      if (!Number.isSafeInteger(id) || id < 1 || typeof command?.op !== "string" || command.op === "profile" ||
          !interactive && !(command.op === "attach" || command.op === "sync" && !command.scroll)) {
        return port.postMessage({ id, error: "refused" });
      }
      request(epoch, command, id, bytes instanceof ArrayBuffer && command.op === "upload" ? bytes : undefined);
    };
    target.postMessage({ type: "remote-tabs", interactive, ...(uploads && { uploads }),
      ...(interactive && ready && { describe: true }), ...(signIn && { signIn: true }),
      ...(interactive && menu && { menu: true }), ...(interactive && fields && { reveal: true }),
      ...(interactive && { settle: true }) }, "*", [port2]);
  }
  function expire(wire) {
    if (packet?.wire === wire) packet = null;
    if (!pending.has(wire)) return;
    port.postMessage({ id: pending.get(wire), error: "expired" });
    done(wire, false);
  }
  function receive({ gecko, total, start, more }, bytes) {
    if (!pending.has(gecko)) return;
    if (start) {
      // Transfer a complete, dedicated buffer directly. A web response may
      // share its backing store with headers that must stay outside the iframe.
      const whole = !more && bytes.byteLength === total && bytes.buffer.byteLength === total;
      packet = { wire: gecko, raw: whole ? bytes : new Uint8Array(total), offset: 0 };
    }
    if (packet?.wire !== gecko) return;
    if (packet.raw !== bytes) packet.raw.set(bytes, packet.offset);
    packet.offset += bytes.byteLength;
    if (more) return;
    if (packet.offset !== total) throw new Error("Incomplete viewer reply.");
    const raw = packet.raw.buffer;
    const ok = settles || !typing.has(gecko) || !refused(raw);
    port.postMessage({ id: pending.get(gecko), raw }, [raw]);
    done(gecko, ok);
    packet = null;
  }
  return {
    attach, detach, expire, receive,
    pick(finish) {
      if (!pick && !finish) return;
      pick = finish;
      port?.postMessage({ type: "pick", token: finish ? ++token : null });
    },
    // Tells whether everything the person did in the page has arrived. False also when the viewer goes away first.
    settled() {
      if (!port) return Promise.resolve(true);
      if (waiter) return waiter.promise;
      waiter = Promise.withResolvers();
      deadline = Date.now() + settleMs;
      const { promise } = waiter;
      if (settles) {
        timer = setTimeout(settle, settleMs, false);
        port.postMessage({ type: "settle", attempt: ++asked });
      } else rest();
      return promise;
    },
    // Outline a kept field once the viewer can. An older one never answers.
    reveal(kept, finish) {
      sought = { kept, finish };
      seek();
    },
    refresh: () => port?.postMessage({ type: "refresh" }),
    refusePasskey: (epoch, id) => request(epoch, { op: "passkey", id, error: "NotAllowedError" }),
  };
}
