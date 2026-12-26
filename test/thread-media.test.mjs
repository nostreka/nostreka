// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { geckoViewer } from "../client/view/gecko-viewer.js";
import { bindInput } from "../client/view/thread-media-input.js";
import { mediaSession } from "../client/thread-media.mjs";

function channel() {
  const socket = new EventTarget();
  socket.readyState = 1;
  socket.sent = [];
  socket.send = data => {
    if (socket.readyState !== 1) throw new DOMException("The socket is not open.", "InvalidStateError");
    socket.sent.push(typeof data === "string" ? JSON.parse(data) : data);
  };
  socket.close = () => { socket.readyState = 3; socket.closed = true; };
  socket.receive = data => socket.dispatchEvent(new MessageEvent("message", {
    data: data instanceof ArrayBuffer ? data : JSON.stringify(data),
  }));
  return socket;
}

// Watching must neither interrupt the agent nor stall on an empty probe, superseded frame or stale socket.
test("preview watches first, acknowledges every frame and only accepts confirmed control", async t => {
  const watch = channel(), input = channel();
  const opens = [];
  const host = { openMedia(options) { opens.push(options); return options.interactive ? input : watch; } };
  const size = { maxWidth: 2000, maxHeight: 1250 };
  const session = await mediaSession(host, "thread", { kind: "preview", tabId: "tab" }, undefined, size);
  t.after(() => session.close());
  assert.deepEqual(opens, [{ threadId: "thread", tabId: "tab", interactive: false, ...size }]);
  const control = { type: "control", controller: "agent", canOperate: false, private: false };
  watch.receive(control);
  watch.receive(new ArrayBuffer(0));
  watch.receive({ type: "origin", origin: "https://previous.example" });
  watch.receive(Uint8Array.of(1).buffer);
  watch.receive({ type: "origin", origin: "https://current.example" });
  watch.receive(Uint8Array.of(2).buffer);
  assert.equal((await session.read()).controller, "agent");
  const image = await session.read();
  assert.equal(image.base64, "Ag==");
  assert.equal(image.origin, "https://current.example");
  assert.deepEqual(watch.sent, Array(3).fill({ type: "ack" }));
  await assert.rejects(session.send({ type: "mouse", action: "down" }));
  // An upgrade takes the new stage size, never a caller-selected tab or interactive flag.
  await session.send({ type: "takeControl", private: true,
    size: { maxWidth: 2200, maxHeight: 1400, tabId: "other", interactive: false } });
  assert.equal(watch.closed, true);
  assert.deepEqual(opens[1], { threadId: "thread", tabId: "tab", interactive: true, maxWidth: 2200, maxHeight: 1400 });
  assert.deepEqual(input.sent, [{ type: "takeControl", private: true }]);
  input.receive({ ...control, canOperate: true, controller: "you", dialog: { type: "auth" } });
  assert.equal((await session.read()).private, false);
  assert.equal(session.privateControl, false);
  await session.send({ type: "describeElement", x: 45, y: 76 });
  assert.deepEqual(input.sent.at(-1), { type: "describeElement", x: 45, y: 76 });
  input.receive({ type: "element", selector: ":root", x: 45, y: 76, generation: 1 });
  assert.equal((await session.read()).selector, ":root");
  input.receive({ type: "clipboard", text: "Sample" });
  assert.equal((await session.read()).text, "Sample");
  await assert.rejects(session.send({ type: "dialog", accept: true }));
  input.receive({ ...control, canOperate: true, controller: "you", private: true });
  watch.receive(control);
  assert.equal((await session.read()).private, true);
  assert.equal(session.privateControl, true);
  await assert.rejects(session.send({ type: "describeElement", x: 45, y: 76 }));
  input.receive({ type: "clipboard", text: "Sample" });
  input.receive({ type: "origin", origin: "https://sign-in.example" });
  input.receive(new ArrayBuffer(610_000));
  assert.ok((await session.read()).more);
  input.receive({ type: "origin", origin: null });
  input.receive(Uint8Array.of(3).buffer);
  assert.equal((await session.read()).origin, "https://sign-in.example");
  assert.equal((await session.read()).origin, null);
  await session.send({ type: "key", action: "down", key: "Enter" });
  assert.equal(input.sent.at(-1).type, "key");
  const pending = session.read();
  session.close();
  assert.equal((await pending).type, "closed");
  assert.equal(input.closed, true);
  assert.equal(session.privateControl, false);
  assert.ok(!input.sent.some(m => m.type === "releaseControl"));
});

// Device PNGs must survive bridge limits and hub input must stay bound to the selected device and protocol.
test("device chunks, input admission, touch encoding and cancellation", async t => {
  const png = Buffer.alloc(1536 * 1024, 17);
  for (const platform of ["ios", "android"]) {
    const target = { hostId: "local", deviceId: "phone", platform };
    const ws = channel();
    const host = {
      openMedia(input) { assert.deepEqual(input, target); return ws; },
      deviceScreenshot(input) { assert.deepEqual(input, target); return png; },
    };
    const session = await mediaSession(host, "thread", { kind: "device", ...target });
    t.after(() => session.close());
    assert.equal((await session.read()).controller, "unclaimed");
    let base64 = "";
    for (;;) {
      const part = await session.read();
      assert.equal(part.type, "frame");
      assert.equal(part.start, !base64);
      assert.ok(Buffer.byteLength(JSON.stringify(part)) < 1024 * 1024);
      base64 += part.base64;
      if (!part.more) break;
    }
    assert.ok(png.equals(Buffer.from(base64, "base64")));
    await session.send({ type: "takeControl" });
    if (platform === "ios") {
      await assert.rejects(session.send({ type: "button", button: "home" }));
      ws.receive(Uint8Array.of(0x83).buffer);
    }
    assert.equal((await session.read()).controller, "you");
    await session.send({ type: "touch", action: "down", x: 0.1, y: 0.7, deviceId: "other" });
    if (platform === "ios") {
      assert.equal(ws.sent[0][0], 3);
      assert.deepEqual(JSON.parse(ws.sent[0].toString("utf8", 1)), { type: "begin", x: 0.1, y: 0.7 });
    } else assert.deepEqual(ws.sent[0], { type: "touch", action: "down", x: 0.1, y: 0.7 });
    await assert.rejects(session.send({ type: "shell" }));
    const stop = new AbortController();
    const pending = session.read(stop.signal);
    stop.abort();
    await assert.rejects(pending, { name: "AbortError" });
    session.close();
    assert.equal(ws.closed, true);
  }
});

// A Simlock host has no serve-emu socket. It takes serve-sim packets for an Android emulator, Back included.
test("an Android emulator on a Simlock host takes input in the iOS hub's format", async t => {
  const ws = channel(), inputs = [];
  const tab = { kind: "device", hostId: "simlock", deviceId: "emulator-5554", platform: "android", serveSim: true };
  const session = await mediaSession({ openMedia(input) { inputs.push(input); return ws; } }, "thread", tab);
  t.after(() => session.close());
  await session.send({ type: "takeControl" });
  assert.deepEqual(inputs, [{ hostId: "simlock", deviceId: "emulator-5554", platform: "ios" }]);
  ws.receive(Uint8Array.of(0x83).buffer);
  await session.send({ type: "touch", action: "down", x: 0.1, y: 0.7 });
  await session.send({ type: "button", button: "back" });
  await session.send({ type: "key", action: "down", key: "h", code: "KeyH", text: "h" });
  assert.deepEqual(ws.sent.map(packet => [packet[0], JSON.parse(packet.toString("utf8", 1))]),
    [[3, { type: "begin", x: 0.1, y: 0.7 }], [4, { button: "back" }], [6, { type: "down", usage: 11 }]]);
});

// A paste targeting the composer's selection belongs to the canvas only while it has focus.
test("preview captures document paste only while focused and bound", t => {
  globalThis.window = new EventTarget();
  t.after(() => delete globalThis.window);
  const ownerDocument = new EventTarget();
  const canvas = Object.assign(new EventTarget(), { ownerDocument });
  const sent = [];
  const unbind = bindInput(canvas, null, {}, event => sent.push(event));
  const paste = () => ownerDocument.dispatchEvent(Object.assign(new Event("paste", { cancelable: true }), {
    clipboardData: { getData: type => type === "text/plain" ? "sample" : "" },
  }));
  assert.equal(paste(), true);
  ownerDocument.activeElement = canvas;
  assert.equal(paste(), false);
  unbind();
  assert.equal(paste(), true);
  assert.deepEqual(sent, [{ type: "text", text: "sample" }]);
});

// Rebinding must release held input once, but a late release after control loss must not disconnect the viewer.
test("input cleanup releases a held mouse or device touch only while in control", async t => {
  globalThis.window = new EventTarget();
  t.after(() => delete globalThis.window);
  for (const device of [null, "android"]) {
    const canvas = Object.assign(new EventTarget(), { ownerDocument: new EventTarget(), focus() {}, setPointerCapture() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) });
    const socket = channel();
    const tab = device ? { kind: "device", platform: device, hostId: "local", deviceId: "phone" } : { kind: "preview", tabId: "tab" };
    const session = await mediaSession({ openMedia: () => socket }, "thread", tab);
    t.after(() => session.close());
    const control = { type: "control", controller: "you", canOperate: true };
    if (device) await session.send({ type: "takeControl" });
    else socket.receive(control);
    const writes = [];
    const viewport = { current: { width: 100, height: 100 } };
    const bind = () => bindInput(canvas, device, viewport, event => writes.push(session.send(event)));
    const unbind = bind();
    const down = Object.assign(new Event("pointerdown"), { isPrimary: true, pointerId: 1, button: 0, clientX: 25, clientY: 50 });
    canvas.dispatchEvent(down);
    unbind();
    canvas.dispatchEvent(down);
    await Promise.all(writes);
    const sent = socket.sent;
    assert.deepEqual(sent.map(e => e.action), ["down", "up"]);
    assert.equal(sent[1].type, device ? "touch" : "mouse");
    if (!device) assert.equal(sent[1].buttons, 0);

    const cleanup = bind();
    canvas.dispatchEvent(down);
    if (device) socket.dispatchEvent(new Event("close"));
    else socket.receive({ ...control, controller: "agent" });
    cleanup();
    await Promise.all(writes);
    assert.deepEqual(sent.map(e => e.action), ["down", "up", "down"]);
  }
});

// Queued probes, frames or control upgrades on a socket that already closed must preserve the real close code.
test("preview keeps queued 1012 and 4404 close codes when a socket closes before flushing", async t => {
  function buffered(events, code) {
    const socket = channel();
    socket.readyState = 3;
    const listen = socket.addEventListener.bind(socket);
    let flushed = false;
    socket.addEventListener = (...args) => {
      listen(...args);
      if (flushed) return;
      flushed = true;
      queueMicrotask(() => {
        for (const data of events) socket.receive(data);
        socket.dispatchEvent(Object.assign(new Event("close"), { code }));
      });
    };
    return socket;
  }

  const closing = buffered([new ArrayBuffer(0), Uint8Array.of(1).buffer, Uint8Array.of(2).buffer], 1012);
  const session = await mediaSession({ openMedia: () => closing }, "thread", { kind: "preview", tabId: "tab" });
  t.after(() => session.close());
  assert.deepEqual(await session.read(), { type: "closed", code: 1012 });

  const watch = channel();
  const gone = buffered([], 4404);
  const upgrade = await mediaSession(
    { openMedia: options => options.interactive ? gone : watch },
    "thread",
    { kind: "preview", tabId: "tab" },
  );
  t.after(() => upgrade.close());
  watch.receive({ type: "control", controller: "unclaimed", canOperate: true, private: false });
  assert.equal((await upgrade.read()).controller, "unclaimed");
  await upgrade.send({ type: "takeControl", private: false });
  assert.deepEqual(await upgrade.read(), { type: "closed", code: 4404 });
});

// A control update between two patches must neither overwrite a chunk nor let old input cross a grant.
test("Gecko keeps every binary chunk and binds input to confirmed control", async t => {
  const watch = channel(), input = channel();
  const host = { openMedia(options) {
    assert.equal(options.render, "gecko-v1");
    return options.interactive ? input : watch;
  } };
  const session = await mediaSession(host, "thread", { kind: "preview", tabId: "tab" }, undefined, undefined, "gecko-v1");
  t.after(() => session.close());
  const control = { type: "control", renderer: "gecko-v1", generation: 1, controller: "agent", canOperate: false, private: false };
  watch.receive(control);
  const { epoch } = await session.read();
  const attach = { type: "gecko", id: 1, command: { op: "attach" } };
  await session.send({ ...attach, epoch });
  await assert.rejects(session.send({ ...attach, epoch, command: { op: "sync", scroll: true } }));
  const first = new Uint8Array(512 * 1024).fill(7);
  watch.receive({ type: "gecko", id: 1, bytes: first.length + 1 });
  watch.receive(first.buffer);
  watch.receive({ ...control, newTabScope: "shared" });
  // Coalesce agent actions without interrupting an incomplete image or changing the grant.
  watch.receive({ type: "geckoRefresh" });
  watch.receive({ type: "geckoRefresh" });
  watch.receive(Uint8Array.of(9).buffer);
  assert.equal((await session.read()).epoch, epoch);
  assert.deepEqual(await session.read(), { type: "geckoRefresh" });
  const head = await session.read(undefined, true), end = await session.read();
  assert.deepEqual([head.gecko, head.start, head.more, end.gecko, end.start, end.more], [1, true, true, 1, false, false]);
  assert.deepEqual(head.bytes, Buffer.from(first));
  assert.equal(end.base64, "CQ==");
  assert.deepEqual(watch.sent, [attach, { type: "ack" }, { type: "ack" }]);
  await session.send({ type: "takeControl", private: true });
  const profile = { type: "gecko", id: 2, command: { op: "profile", scope: "shared" } };
  await session.send({ ...profile, epoch });
  input.receive({ ...control, generation: 2, private: true, controller: "you", canOperate: true });
  const grant = await session.read();
  await session.send({ ...profile, epoch: grant.epoch });
  input.receive({ ...control, generation: 3 });
  await session.send({ ...profile, epoch: grant.epoch });
  assert.deepEqual(input.sent, [{ type: "takeControl", private: true }, profile]);
});

// A replacement document may reuse the same local ID while the previous reply is still in flight.
test("the sandbox receives only its own complete Gecko replies", { timeout: 3000 }, async t => {
  const sent = [];
  const viewer = geckoViewer(message => sent.shift().resolve(message));
  t.after(() => viewer.detach());
  let port;
  const target = { postMessage(message, origin, ports) {
    assert.deepEqual(message, { type: "remote-tabs", interactive: false });
    assert.equal(ports.length, 1);
    [port] = ports;
  } };
  async function attach(epoch) {
    viewer.attach(target, epoch, false);
    const ready = Promise.withResolvers();
    sent.push(ready);
    port.postMessage({ id: 1, command: { op: "attach" } });
    return (await ready.promise).id;
  }
  const old = await attach(1), current = await attach(2);
  const reply = () => new Promise(resolve => { port.onmessage = ({ data }) => resolve(data); });
  port.postMessage({ id: 2, command: { op: "wheel" } });
  assert.deepEqual(await reply(), { id: 2, error: "refused" });
  viewer.receive({ gecko: old, total: 4, start: true }, Uint8Array.of(0, 0, 0, 0));
  viewer.receive({ gecko: current, total: 7, start: true, more: true }, Uint8Array.of(0, 0, 0, 2));
  viewer.refresh();
  assert.deepEqual(await reply(), { type: "refresh" });
  viewer.receive({ gecko: current, total: 7 }, Uint8Array.of(123, 125, 255));
  assert.deepEqual(await reply(), { id: 1, raw: Uint8Array.of(0, 0, 0, 2, 123, 125, 255).buffer });

  // Transferring a small patch must neither copy a standalone buffer nor expose adjacent bytes.
  const patch = Uint8Array.of(0, 0, 0, 2, 123, 125);
  viewer.receive({ gecko: await attach(3), total: 6, start: true }, patch);
  assert.equal(patch.byteLength, 0);
  const expected = { id: 1, raw: Uint8Array.of(0, 0, 0, 2, 123, 125).buffer };
  assert.deepEqual(await reply(), expected);
  const envelope = Uint8Array.of(99, 0, 0, 0, 2, 123, 125, 99);
  viewer.receive({ gecko: await attach(4), total: 6, start: true }, envelope.subarray(1, 7));
  assert.deepEqual(await reply(), expected);
  assert.equal(envelope.byteLength, 8);
});

// A late, unsolicited or repeated pick must never change a draft after cancellation or takeover.
test("only the current Gecko picking gesture can add a quote", { timeout: 3000 }, async t => {
  const viewer = geckoViewer(() => assert.fail("picks stay local"));
  t.after(() => viewer.detach());
  let port;
  const attach = epoch => viewer.attach({
    postMessage(_, origin, ports) { [port] = ports; },
  }, epoch, true);
  const items = [], picked = Promise.withResolvers();
  function pick() {
    const ready = Promise.withResolvers();
    port.onmessage = ({ data }) => { if (data.token) ready.resolve(data.token); };
    viewer.pick(item => { items.push(item); picked.resolve(); });
    return ready.promise;
  }
  attach(1);
  const old = await pick();
  viewer.pick(null);
  port.postMessage({ type: "picked", token: old, item: "cancelled" });
  const current = await pick();
  port.postMessage({ type: "picked", token: old, item: "late" });
  port.postMessage({ type: "picked", token: current, item: "picked" });
  port.postMessage({ type: "picked", token: current, item: "twice" });
  await picked.promise;
  const revoked = await pick();
  attach(2);
  port.postMessage({ type: "picked", token: revoked, item: "revoked" });
  await pick();
  assert.deepEqual(items, ["picked"]);
});

// The outline follows a person's own request. A page that is only watched must neither offer nor accept it.
test("only a viewer in control looks for a kept field", { timeout: 3000 }, async t => {
  const viewer = geckoViewer(() => assert.fail("the search starts in the viewer"));
  t.after(() => viewer.detach());
  let port, first, messages;
  function attach(interactive, fields = true) {
    messages = [];
    viewer.attach({ postMessage(message, origin, ports) {
      first = message;
      [port] = ports;
      port.onmessage = ({ data }) => messages.push(data);
    } }, 1, interactive, false, fields);
  }
  const found = [];
  async function received() {
    await delay(20);
    return messages.filter(({ type }) => type === "reveal");
  }
  attach(false);
  assert.equal(first.reveal, undefined);
  viewer.reveal("field", result => found.push(result));
  port.postMessage({ type: "revealReady" });
  port.postMessage({ type: "revealed", kept: "field", found: true });
  assert.deepEqual(await received(), []);

  // An older Browser gets no offer, and an answer to an earlier view counts for nothing.
  attach(true, false);
  assert.equal(first.reveal, undefined);
  viewer.reveal("field", result => found.push(result));
  port.postMessage({ type: "revealReady" });
  port.postMessage({ type: "revealed", kept: "field", found: true });
  assert.deepEqual(await received(), []);

  attach(true);
  assert.equal(first.reveal, true);
  viewer.reveal("field", result => found.push(result));
  // Nothing was sent yet, so nothing can have been found.
  port.postMessage({ type: "revealed", kept: "field", found: true });
  assert.deepEqual(await received(), []);
  port.postMessage({ type: "revealReady" });
  assert.deepEqual(await received(), [{ type: "reveal", kept: "field", attempt: 1 }]);
  // The person follows another request for the same field before the first search ends.
  viewer.reveal("field", result => found.push(["second", result]));
  assert.deepEqual((await received()).at(-1), { type: "reveal", kept: "field", attempt: 2 });
  port.postMessage({ type: "revealed", kept: "field", found: true, attempt: 1 });
  port.postMessage({ type: "revealed", kept: "field", found: true });
  port.postMessage({ type: "revealed", kept: "other", found: true, attempt: 2 });
  await delay(20);
  assert.deepEqual(found, []);
  port.postMessage({ type: "revealed", kept: "field", found: false, attempt: 2 });
  port.postMessage({ type: "revealed", kept: "field", found: true, attempt: 2 });
  await delay(20);
  assert.deepEqual(found, [["second", false]]);
});

// Fast typing waits inside the viewer, one action behind another. Only the viewer knows when all of it has arrived.
test("the viewer says whether the person's input has arrived", { timeout: 3000 }, async t => {
  const viewer = geckoViewer(() => {});
  t.after(() => viewer.detach());
  let port, first, asked;
  function attach(interactive) {
    asked = [];
    viewer.attach({ postMessage(message, origin, ports) {
      first = message;
      [port] = ports;
      port.onmessage = ({ data }) => asked.push(data);
    } }, 1, interactive);
    port.postMessage({ type: "settleReady" });
    return delay(20);
  }
  await attach(false);
  assert.equal(first.settle, undefined);
  await attach(true);
  assert.equal(first.settle, true);
  // An answer nobody waits for, or one to an earlier question, says nothing about this one.
  port.postMessage({ type: "settled", attempt: 1, ok: true });
  await delay(20);
  let result, wait = viewer.settled().then(ok => { result = ok; });
  assert.equal(viewer.settled(), viewer.settled());
  port.postMessage({ type: "settled", attempt: 0, ok: true });
  await delay(20);
  assert.deepEqual([asked, result], [[{ type: "settle", attempt: 1 }], undefined]);
  port.postMessage({ type: "settled", attempt: 1, ok: false });
  await wait;
  assert.equal(result, false);
  wait = viewer.settled();
  port.postMessage({ type: "settled", attempt: 1, ok: false });
  port.postMessage({ type: "settled", attempt: 2, ok: true });
  assert.equal(await wait, true);
  // A computer that slept wakes up with an old answer, and its timer has not run yet.
  const asleep = viewer.settled(), at = Date.now();
  t.mock.method(Date, "now", () => at + 26_000);
  port.postMessage({ type: "settled", attempt: 3, ok: true });
  assert.equal(await asleep, false);
  t.mock.restoreAll();
  // What a closed or reloaded viewer still held never arrives.
  for (const leave of [() => viewer.detach(), () => attach(true)]) {
    await attach(true);
    wait = viewer.settled();
    leave();
    assert.equal(await wait, false);
  }
});

test("an older viewer has settled a moment after its last input was accepted", { timeout: 6000 }, async t => {
  const sent = [], viewer = geckoViewer(message => sent.push(message.id));
  t.after(() => viewer.detach());
  let port, result;
  assert.equal(await viewer.settled(), true);
  viewer.attach({ postMessage(message, origin, ports) { [port] = ports; } }, 1, true);
  function answer(wire, meta = {}) {
    const json = Buffer.from(JSON.stringify(meta)), raw = new Uint8Array(4 + json.length);
    new DataView(raw.buffer).setUint32(0, json.length);
    raw.set(json, 4);
    viewer.receive({ gecko: wire, total: raw.length, start: true }, raw);
  }
  assert.equal(await viewer.settled(), true);
  // The next key leaves the viewer only after it has shown the answer to this one.
  port.onmessage = async ({ data: { id } }) => {
    if (id !== 1) return;
    await delay(180);
    port.postMessage({ id: 3, command: { op: "insert" } });
  };
  port.postMessage({ id: 1, command: { op: "key" } });
  port.postMessage({ id: 2, command: { op: "sync" } });
  await delay(20);
  const wait = viewer.settled().then(ok => { result = ok; });
  answer(sent[0]);
  await delay(300);
  assert.deepEqual([sent.length, result], [3, undefined]);
  answer(sent[2], { refused: "stale" });
  await wait;
  assert.equal(result, false);
  // The person was told and hands the page back again.
  assert.equal(await viewer.settled(), true);
  // Pieces of a file pass beside the edits. One that arrives later does not make up for a refused edit, but another edit does.
  for (const [first, second, ok] of [["upload", "insert", false], ["insert", "insert", true]]) {
    port.postMessage({ id: 5, command: { op: first } });
    port.postMessage({ id: 6, command: { op: second } });
    await delay(20);
    const [one, two] = sent.slice(-2), both = viewer.settled();
    if (first === "upload") {
      answer(two, { refused: "stale" });
      answer(one);
    } else {
      answer(one, { refused: "stale" });
      answer(two);
    }
    assert.equal(await both, ok);
  }
  // What the person drags has to land too.
  port.postMessage({ id: 7, command: { op: "grab", step: "end" } });
  await delay(20);
  const dropped = viewer.settled();
  answer(sent.at(-1), { refused: "stale" });
  assert.equal(await dropped, false);
  port.postMessage({ id: 4, command: { op: "dialog" } });
  await delay(20);
  const closed = viewer.settled();
  viewer.detach();
  assert.equal(await closed, false);
});

// Expiry must overtake delayed reads, credit unread bytes and leave the next watch request usable.
test("an expired Gecko transfer does not stall the next sync", { timeout: 3000 }, async t => {
  const socket = channel();
  const session = await mediaSession({ openMedia: () => socket }, "thread", { kind: "preview", tabId: "tab" },
    undefined, undefined, "gecko-v1");
  socket.receive({ type: "control", renderer: "gecko-v1", generation: 1, controller: "agent", private: false });
  const { epoch } = await session.read();
  let sent;
  const viewer = geckoViewer(async message => {
    await session.send(message);
    sent.resolve(socket.sent.at(-1).id);
  });
  t.after(() => { viewer.detach(); session.close(); });
  let port;
  viewer.attach({ postMessage(_, origin, ports) { [port] = ports; } }, epoch, false);
  function request(id) {
    sent = Promise.withResolvers();
    port.postMessage({ id, command: { op: "sync", scroll: false } });
    return sent.promise;
  }
  const reply = () => new Promise(resolve => { port.onmessage = ({ data }) => resolve(data); });
  const old = await request(7);
  socket.receive({ type: "gecko", id: old, bytes: 12 });
  socket.receive(new ArrayBuffer(4));
  const first = await session.read(undefined, true);
  viewer.receive(first, first.bytes);
  socket.receive(new ArrayBuffer(4));
  const late = await session.read(undefined, true);
  socket.receive(new ArrayBuffer(2));
  socket.receive({ type: "gecko", id: old, error: "expired" });
  const expired = await session.read();
  assert.deepEqual(expired, { type: "gecko", id: old, error: "expired" });
  assert.equal(socket.sent.filter(message => message.type === "ack").length, 3);
  viewer.expire(expired.id);
  assert.deepEqual(await reply(), { id: 7, error: "expired" });
  const current = await request(8);
  socket.receive({ type: "gecko", id: current, bytes: 6 });
  socket.receive(Uint8Array.of(0, 0, 0, 2).buffer);
  const head = await session.read(undefined, true);
  viewer.receive(head, head.bytes);
  viewer.receive(late, late.bytes);
  socket.receive(Uint8Array.of(123, 125).buffer);
  const tail = await session.read(undefined, true);
  viewer.receive(tail, tail.bytes);
  assert.deepEqual(await reply(), { id: 8, raw: Uint8Array.of(0, 0, 0, 2, 123, 125).buffer });
  assert.equal(socket.sent.filter(message => message.type === "ack").length, 5);
});
