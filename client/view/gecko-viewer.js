// SPDX-License-Identifier: MPL-2.0
// What the person does in a page. Reading and scrolling can end at any time.
const inputs = ["edit", "insert", "paste", "key", "select", "point"];
const quiet = 120;

// A new document can start numbering requests at 1 again. Keep wire IDs
// unique for the entire media session so late patches never cross grants.
export function geckoViewer(send, ready, signIn, menu) {
  let next = 0, port, packet, pick, token = 0, reveals = false, sought, attempt = 0;
  const pending = new Map();
  // The viewer sends one action at a time and keeps the next ones, so it has nothing left only a moment after
  // the last one was answered.
  const typing = new Set();
  let last = 0, timer, waiter;
  function rest() {
    clearTimeout(timer);
    if (!waiter || port && typing.size) return;
    const left = port ? last + quiet - Date.now() : 0;
    if (left > 0) return void (timer = setTimeout(rest, left));
    waiter.resolve();
    waiter = null;
  }
  function done(wire) {
    pending.delete(wire);
    if (typing.delete(wire)) last = Date.now();
    rest();
  }
  function detach() {
    port?.close();
    port = packet = pick = sought = null;
    reveals = false;
    pending.clear();
    typing.clear();
    rest();
    signIn?.(null);
  }
  function request(epoch, command, id, bytes) {
    const wire = ++next;
    if (id !== undefined) pending.set(wire, id);
    if (id !== undefined && inputs.includes(command.op)) typing.add(wire);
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
      ...(interactive && menu && { menu: true }), ...(interactive && fields && { reveal: true }) }, "*", [port2]);
  }
  function expire(wire) {
    if (packet?.wire === wire) packet = null;
    if (!pending.has(wire)) return;
    port.postMessage({ id: pending.get(wire), error: "expired" });
    done(wire);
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
    port.postMessage({ id: pending.get(gecko), raw }, [raw]);
    done(gecko);
    packet = null;
  }
  return {
    attach, detach, expire, receive,
    pick(finish) {
      if (!pick && !finish) return;
      pick = finish;
      port?.postMessage({ type: "pick", token: finish ? ++token : null });
    },
    // Resolves once everything the person typed or clicked has been answered, or the page is gone.
    settled() {
      waiter ??= Promise.withResolvers();
      const { promise } = waiter;
      rest();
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
