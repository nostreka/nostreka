// SPDX-License-Identifier: MPL-2.0
// Device wire formats adapted from T3 Code, packages/client-runtime/src/device/stream.ts.
// Copyright (c) 2026 T3 Tools Inc. See seszat/T3-LICENSE (MIT).

// Leave room for base64 and the bridge envelope, even for large screenshots.
const chunkBytes = 576 * 1024;
const frameLimit = 32 * 1024 * 1024;
const ack = JSON.stringify({ type: "ack" });
const previewInput = new Set(["mouse", "wheel", "key", "text", "resize", "navigate", "history",
  "reload", "stopLoading", "selectMenu", "dialog"]);

export async function mediaSession(host, threadId, tab, signal, size, render) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const life = controller.signal;
  const device = tab.kind === "device";
  const sessionThreadId = tab.sessionThreadId ?? threadId;
  const { hostId, deviceId } = tab;
  // Picks the hub and its input format.
  const platform = tab.serveSim ? "ios" : tab.platform;
  const target = { hostId, deviceId, platform };
  const events = new Map();
  let socket, waiting, terminal, active, latest, offset, control, admission, origin;
  let admitted = false, unavailable = false, interactive = false, opening = false;
  const chunks = [];
  let packet, epoch = 0;
  let screen, previous, timer, capturing = false;

  function update(data, key = data.type) {
    events.set(key, data);
    waiting?.resolve();
  }

  function transmit(data) {
    if (socket?.readyState === 1) socket.send(data);
  }

  function disconnect() {
    clearTimeout(admission);
    admitted = unavailable = false;
    const old = socket;
    socket = null;
    chunks.length = 0;
    packet = null;
    old?.close();
  }

  const cancel = () => close();
  function close(code = 1000) {
    if (terminal) return;
    terminal = { type: "closed", code };
    signal?.removeEventListener("abort", cancel);
    controller.abort();
    clearTimeout(timer);
    disconnect();
    events.clear();
    active = latest = previous = null;
    waiting?.resolve();
  }
  signal?.addEventListener("abort", cancel, { once: true });

  // One partially transferred frame and one replacement. A superseded JPEG
  // still consumes a slot in the server's acknowledgement window.
  function frame(bytes) {
    if (!bytes.length || bytes.length > frameLimit) return close(1009);
    if (!device && latest) transmit(ack);
    // Keep the address with the actual pixels across dropped frames and
    // chunked reads. A later navigation must not relabel an earlier frame.
    latest = { bytes, origin };
    waiting?.resolve();
  }

  async function capture() {
    capturing = true;
    try {
      const bytes = await host.deviceScreenshot(target, life);
      if (life.aborted) return;
      const png = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      if (!previous?.equals(png)) {
        previous = png;
        frame(png);
      }
    } catch {
      if (!life.aborted) close(1011);
    } finally {
      capturing = false;
      if (!life.aborted) timer = setTimeout(() => {
        timer = null;
        if (waiting) void capture();
      }, 500);
    }
  }

  async function read(cancelRead, binary = false) {
    cancelRead?.throwIfAborted();
    if (waiting) throw new Error("A media read is already in progress.");
    if (!terminal && !events.size && !chunks.length && !active && !latest) {
      waiting = Promise.withResolvers();
      const { resolve, promise } = waiting;
      const timeout = setTimeout(resolve, 8000);
      cancelRead?.addEventListener("abort", resolve, { once: true });
      if (device && !timer && !capturing) void capture();
      try {
        await promise;
        cancelRead?.throwIfAborted();
      } finally {
        waiting = null;
        clearTimeout(timeout);
        cancelRead?.removeEventListener("abort", resolve);
      }
    }
    if (terminal) return terminal;
    if (events.size) {
      const [type, message] = events.entries().next().value;
      events.delete(type);
      return message;
    }
    // Gecko patches are incremental. Keep every piece in order, and return
    // the host's credit only when the bridge consumes it.
    if (chunks.length) {
      const { bytes, ...metadata } = chunks.shift();
      transmit(ack);
      return { type: "frame", ...metadata, ...(binary ? { bytes } : { base64: bytes.toString("base64") }) };
    }
    if (!active && !latest) return null;
    if (!active) {
      active = latest;
      latest = null;
      offset = 0;
    }
    const bytes = active.bytes.subarray(offset, offset + chunkBytes);
    const start = offset === 0;
    offset += chunkBytes;
    const more = offset < active.bytes.length;
    const result = { type: "frame", start, more, ...(binary ? { bytes } : { base64: bytes.toString("base64") }) };
    if (!more) {
      if (active.origin !== undefined) result.origin = active.origin;
      active = null;
      if (!device) transmit(ack);
    }
    return result;
  }

  function deviceControl() {
    const ready = admitted && !unavailable;
    control = { type: "control", controller: ready ? "you" : "unclaimed", canOperate: !unavailable };
    update(control);
  }

  function inputMessage(data) {
    if (platform !== "ios" || typeof data === "string") return;
    const bytes = Buffer.from(data);
    if (bytes[0] === 0x83) {
      clearTimeout(admission);
      admitted = true;
    } else if (bytes[0] === 0x82) {
      screen = JSON.parse(bytes.toString("utf8", 1));
      unavailable = screen.inputUnavailable === true;
    } else return;
    deviceControl();
  }

  function previewMessage(data) {
    if (typeof data !== "string") {
      if (data.byteLength === 0) transmit(ack); // latency probe
      else if (packet) {
        if (data.byteLength > 512 * 1024 || data.byteLength > packet.left) return close(1002);
        const start = packet.left === packet.total;
        packet.left -= data.byteLength;
        chunks.push({ gecko: packet.id, total: packet.total, start, more: packet.left > 0, bytes: Buffer.from(data) });
        if (!packet.left) packet = null;
        waiting?.resolve();
      } else if (control?.renderer === "gecko-v1") close(1002);
      else frame(Buffer.from(data));
      return;
    }
    if (Buffer.byteLength(data) > chunkBytes) return close(1009);
    const message = JSON.parse(data);
    if (message.type === "geckoRefresh" && control?.renderer === "gecko-v1")
      return update({ type: "geckoRefresh" });
    if (message.type === "gecko" && control?.renderer === "gecko-v1") {
      const { id, bytes } = message;
      if (!Number.isSafeInteger(id) || id < 1) return close(1002);
      if (message.error === "expired") {
        if (packet?.id === id) packet = null;
        // Credit even unread chunks, but never forward revoked pixels.
        for (let i = chunks.length - 1; i >= 0; i--) {
          if (chunks[i].gecko !== id) continue;
          chunks.splice(i, 1);
          transmit(ack);
        }
        return update({ type: "gecko", id, error: "expired" }, `expired:${id}`);
      }
      if (packet || !Number.isSafeInteger(bytes) || bytes < 4 || bytes > frameLimit) return close(1002);
      packet = { id, total: bytes, left: bytes };
    } else if (message.type === "origin") {
      const url = typeof message.origin === "string" && message.origin.length <= 2048 && URL.parse(message.origin);
      origin = url && (url.protocol === "https:" || url.protocol === "http:") && url.origin === message.origin ? url.origin : null;
    } else if (message.type === "control") {
      origin = undefined;
      // Watch-only attachment deliberately asks for no input scope. The
      // interactive socket's reply is authoritative about the user's grant.
      if (message.renderer === "gecko-v1" && render !== message.renderer) return close(1002);
      if (!control || ["generation", "private", "controller", "canOperate", "renderer"].some(key => control[key] !== message[key])) epoch++;
      control = { ...message, interactive };
      if (control.renderer === "gecko-v1") control.epoch = epoch;
      if (control.controller !== "you" || control.private !== false) {
        events.delete("element");
        events.delete("clipboard");
      }
      update(control);
    } else if (message.type === "element" || message.type === "clipboard") {
      if (control?.controller === "you" && control.canOperate && control.private === false) update(message);
    } else if (["viewport", "selectMenu", "selectMenuClosed", "pointer", "hostSetup"].includes(message.type)) {
      if (message.type === "selectMenuClosed") events.delete("selectMenu");
      if (message.type === "selectMenu") events.delete("selectMenuClosed");
      update(message);
    }
  }

  function inputLost() {
    disconnect();
    unavailable = true;
    deviceControl();
  }

  async function connect(take, dimensions = size) {
    opening = true;
    try {
      const next = await host.openMedia(device ? target : {
        threadId: sessionThreadId, tabId: tab.tabId, interactive: !!take,
        ...(render === "gecko-v1" && { render }),
        ...(dimensions && { maxWidth: dimensions.maxWidth, maxHeight: dimensions.maxHeight }),
      }, life);
      if (life.aborted) {
        next.close();
        life.throwIfAborted();
      }
      disconnect();
      socket = next;
      socket.binaryType = "arraybuffer";
      if (!device) {
        interactive = !!take;
        origin = undefined;
        events.clear();
        active = latest = control = null;
      }
      next.addEventListener("message", ({ data }) => {
        if (socket !== next) return;
        try {
          if (device) inputMessage(data);
          else previewMessage(data);
        } catch { close(1002); }
      });
      next.addEventListener("close", event => {
        if (socket === next) device ? inputLost() : close(event.code);
      });
      next.addEventListener("error", () => {
        if (socket === next) device ? inputLost() : close(1011);
      });
      if (device) {
        if (platform === "ios") admission = setTimeout(inputLost, 5000);
        else {
          admitted = true;
          deviceControl();
        }
      } else if (take) transmit(JSON.stringify(take));
    } catch (error) {
      if (!device || life.aborted) throw error;
      inputLost();
    } finally {
      opening = false;
    }
  }

  async function send(data) {
    life.throwIfAborted();
    if (!device && data?.type === "gecko") {
      // A command already in flight when the iframe was detached must not
      // run under the next grant, even if the same person takes over again.
      if (opening || control?.renderer !== "gecko-v1" || data.epoch !== epoch) return;
      const { id, command } = data;
      const mine = interactive && control.controller === "you" && control.canOperate;
      if (!Number.isSafeInteger(id) || id < 1 || !command || typeof command.op !== "string" ||
          !mine && (control.private || !(command.op === "attach" || command.op === "sync" && !command.scroll)))
        throw new Error("Invalid viewer command.");
      socket.send(JSON.stringify({ type: "gecko", id, command }));
      return;
    }
    if (opening || !control) throw new Error("Media is connecting.");
    if (data?.type === "takeControl") {
      if (control.controller === "another-viewer") throw new Error("Another viewer has control.");
      if (device) return connect(true);
      const take = { type: "takeControl", private: data.private === true };
      if (take.private && typeof control.private !== "boolean") throw new Error("Private control unavailable.");
      // Interactive attachment takes unclaimed tabs automatically. Never
      // request it because of a render, a reconnect or a pointer event.
      if (!interactive) return connect(take, data.size);
      if (control.canOperate) socket.send(JSON.stringify(take));
      return;
    }
    if (control.controller !== "you" || !control.canOperate) {
      // Input cleanup can race with revocation. There is nothing left to release on this socket.
      if (data.action === "up" && ["mouse", "touch", "key"].includes(data.type)) return;
      throw new Error("You do not have control.");
    }
    if (data.type === "releaseControl") {
      if (device) {
        disconnect();
        deviceControl();
      } else socket.send(JSON.stringify({ type: "releaseControl" }));
    } else if (device) {
      deviceInput(socket, data, platform, screen);
    } else if (data.type === "zoom") {
      await host.threadTabs.zoom(sessionThreadId, tab.tabId, data.step, life);
    } else if (data.type === "describeElement") {
      const { x, y } = data;
      if (control.private !== false || ![x, y].every(n => Number.isSafeInteger(n) && n >= 0))
        throw new Error("Cannot describe this element.");
      socket.send(JSON.stringify({ type: "describeElement", x, y }));
    } else if (previewInput.has(data.type)) {
      if (data.type === "dialog" && data.accept && control.private !== true &&
          (control.dialog?.type === "auth" || data.authChallengeId !== undefined)) {
        throw new Error("Private control required.");
      }
      socket.send(JSON.stringify(data));
    } else throw new Error("Invalid input.");
  }

  if (device) deviceControl();
  else {
    try {
      await connect(false);
      if (!life.aborted) host.threadTabs?.watchNavigation(sessionThreadId, tab.tabId, update, life);
    } catch (error) { close(); throw error; }
  }
  return {
    read, send, close,
    get terminal() { return terminal; },
    get privateControl() {
      return !terminal && !device && interactive && !!control?.canOperate &&
        control.controller === "you" && control.private === true;
    },
  };
}

// The hub accepts more commands than this viewer needs. Never forward a raw
// packet from the view. Construct only touch, keyboard and hardware input.
const hidKeys = {
  Enter: 40, Escape: 41, Backspace: 42, Tab: 43, Space: 44, Minus: 45, Equal: 46,
  BracketLeft: 47, BracketRight: 48, Backslash: 49, Semicolon: 51, Quote: 52,
  Backquote: 53, Comma: 54, Period: 55, Slash: 56, Delete: 76, ArrowRight: 79,
  ArrowLeft: 80, ArrowDown: 81, ArrowUp: 82, ControlLeft: 224, ShiftLeft: 225,
  AltLeft: 226, MetaLeft: 227, ControlRight: 228, ShiftRight: 229, AltRight: 230, MetaRight: 231,
};
const androidKeys = { ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, Tab: 61,
  Enter: 66, Backspace: 67, Delete: 112, Home: 122, End: 123, PageUp: 92, PageDown: 93 };

function deviceInput(socket, data, platform, screen) {
  const ios = platform === "ios";
  const tagged = (tag, value) => socket.send(Buffer.concat([Buffer.of(tag), Buffer.from(JSON.stringify(value))]));
  const json = value => socket.send(JSON.stringify(value));
  const { type, action, code, key } = data;
  if (type === "touch" && ["down", "move", "up"].includes(action)) {
    let { x, y } = data;
    if (![x, y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) throw new Error("Invalid point.");
    if (!ios) return json({ type, action, x, y });
    if (screen && screen.width <= screen.height) {
      if (screen.orientation === "landscape_left") [x, y] = [y, 1 - x];
      if (screen.orientation === "landscape_right") [x, y] = [1 - y, x];
      if (screen.orientation === "portrait_upside_down") [x, y] = [1 - x, 1 - y];
    }
    return tagged(3, { type: { down: "begin", move: "move", up: "end" }[action], x, y });
  }
  if (type === "button" && ["home", "back", "recents", "power"].includes(data.button)) {
    if (!ios) return json({ type: data.button });
    return tagged(4, { button: { home: "home", back: "back", recents: "app_switcher", power: "lock" }[data.button] });
  }
  if (type === "key" && (action === "down" || action === "up")) {
    if (ios) {
      const usage = /^Key[A-Z]$/.test(code) ? code.charCodeAt(3) - 61 :
        /^Digit[0-9]$/.test(code) ? 29 + (Number(code[5]) || 10) : hidKeys[code];
      if (Number.isInteger(usage)) tagged(6, { type: action, usage });
    } else if (action === "down") {
      if (key === "Escape") json({ type: "back" });
      else if (Number.isInteger(androidKeys[key])) json({ type: "key", keycode: androidKeys[key] });
      else if (typeof data.text === "string" && data.text.length <= 2) json({ type: "text", text: data.text });
    }
    return;
  }
  if (!ios && type === "text" && typeof data.text === "string" && data.text.length <= 4000) {
    // At most 300 UTF-8 bytes per packet, without splitting a code point.
    const chars = Array.from(data.text);
    for (let i = 0; i < chars.length; i += 75) json({ type, text: chars.slice(i, i + 75).join("") });
    return;
  }
  throw new Error("Invalid device input.");
}
