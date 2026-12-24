// SPDX-License-Identifier: MPL-2.0
import { call } from "./bridge.js";
import { request, t } from "./ui.js";

const disconnected = t("Connection lost.", "Utracono połączenie.");
const denied = t("You don’t have access to this view.", "Nie masz dostępu do tego widoku.");

// One mounted, visible surface owns one session. Even an open that resolves
// after navigation has to yield its ID for cleanup, so use the bridge directly.
export function stream(threadId, tab, canvas, handlers) {
  let id, pipelined, stopped = false, writing = false, parts = [], painted = false;
  let origin, interactive = false, written = Promise.resolve(), changing, epoch;
  const { stage } = handlers;
  const size = () => {
    const scale = Math.min(window.devicePixelRatio, 2);
    return { maxWidth: Math.round(stage.clientWidth * scale), maxHeight: Math.round(stage.clientHeight * scale) };
  };
  let stopWatchingSize, watchSize, socketSize;
  const queue = [];
  const viewer = handlers.viewer?.(send);
  const drop = () => call("threadMediaClose", { id }).catch(() => {});
  function close() {
    if (stopped) return;
    stopped = true;
    stopWatchingSize?.();
    viewer?.detach();
    replies.clear();
    queue.length = 0;
    parts = [];
    canvas.width = 0;
    // A hand-back that Browser has already been asked for is answered first.
    if (id) changing ? void changing.then(drop) : void drop();
  }

  function fail(error) {
    if (stopped) return;
    close();
    if (tab.remoteBrowser && error?.status === 410) return handlers.expired();
    if (tab.remoteBrowser && error?.code === "browser-access") return handlers.desktop("access");
    if (tab.remoteBrowser && error?.status === 426) return handlers.desktop("update");
    handlers.error(error?.status === 403 ? denied : typeof error === "string" ? error : disconnected);
  }

  // The web bridge uses independent requests. Keep key and pointer edges in
  // order, coalescing only motion that has no intervening click or keystroke.
  async function write() {
    writing = true;
    try {
      while (!stopped && queue.length) {
        // Flush the events accumulated during one round trip in a single request.
        const data = pipelined && queue.length > 1 ? queue.splice(0) : queue.shift();
        await call("threadMediaSend", { id, data });
      }
    } catch (error) {
      queue.length = 0;
      fail(error);
    }
    finally { writing = false; }
  }
  function send(data) {
    if (!id || stopped) return;
    if (data.type === "takeControl" && tab.kind === "preview") {
      watchSize(false);
      data = { ...data, size: size() };
      if (!interactive) socketSize = data.size;
    }
    const tail = queue.at(-1);
    if (tail?.type === data.type && (data.type === "resize" ||
        (tail.action === "move" && data.action === "move" && tail.buttons === data.buttons))) {
      queue.pop();
    } else if (tail?.type === "wheel" && data.type === "wheel" && tail.modifiers === data.modifiers) {
      tail.deltaX += data.deltaX;
      tail.deltaY += data.deltaY;
      return;
    }
    if (queue.length >= 128) return fail(disconnected);
    queue.push(data);
    if (!writing) written = write();
  }
  // Take a Browser tab or hand it back, after whatever the person did in it. The answer is Browser's own.
  // An agent that gets the page back must find in it what the person typed, or not get it. So a view that
  // closes before that keeps the page.
  function change(change) {
    const began = Date.now();
    async function run() {
      const arrived = change.take || await viewer?.settled() !== false;
      await written;
      // The page can also have changed hands meanwhile, which takes its viewer away.
      if (stopped || !arrived) return { changed: false, ...(!change.take && (stopped || epoch === change.epoch) && { unsent: true }) };
      return call("threadMediaControl", { id, change: { ...change, ...(!change.take && { waited: Date.now() - began }) } });
    }
    const sent = run();
    changing = sent.catch(() => {});
    return sent;
  }

  async function draw(message) {
    if (message.start) parts = [];
    const bytes = message.bytes ?? (Uint8Array.fromBase64 ? Uint8Array.fromBase64(message.base64) :
      Uint8Array.from(atob(message.base64), c => c.charCodeAt(0)));
    if (message.gecko) return viewer.receive(message, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    parts.push(bytes);
    if (message.more) return;
    const type = tab.kind === "device" ? "image/png" : "image/jpeg";
    const blob = new Blob(parts, { type });
    parts = [];
    const frame = await createImageBitmap(blob);
    try {
      if (stopped) return;
      if (!painted || canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = frame.width;
        canvas.height = frame.height;
        canvas.parentElement.style.setProperty("--ratio", frame.width / frame.height);
      }
      canvas.getContext("2d", { alpha: false }).drawImage(frame, 0, 0);
      if (origin !== message.origin) {
        origin = message.origin;
        handlers.origin(origin);
      }
      if (!painted) {
        painted = true;
        handlers.ready(true);
      }
    } finally { frame.close(); }
  }

  async function open() {
    socketSize = tab.kind === "preview" ? size() : undefined;
    const render = viewer ? "gecko-v1" : undefined;
    ({ id, pipelined } = await call("threadMediaOpen", { threadId, tab, size: socketSize, render,
      languages: navigator.languages }));
    if (stopped) return drop();
    // Capture limits are fixed at socket open. Reopen a watch after a substantial
    // resize, but never interrupt control (especially private sign-in) to do so.
    if (socketSize) {
      let resizeTimer, watching = true;
      function resized() {
        clearTimeout(resizeTimer);
        if (!watching) return;
        const { maxWidth, maxHeight } = size();
        if (maxWidth && maxHeight && (Math.abs(maxWidth - socketSize.maxWidth) > socketSize.maxWidth * 0.15 ||
            Math.abs(maxHeight - socketSize.maxHeight) > socketSize.maxHeight * 0.15)) {
          resizeTimer = setTimeout(handlers.retry, 300);
        }
      }
      watchSize = enabled => {
        if (watching === enabled) return;
        watching = enabled;
        resized();
      };
      const observer = new ResizeObserver(resized);
      observer.observe(stage);
      window.addEventListener("resize", resized);
      stopWatchingSize = () => {
        observer.disconnect();
        window.removeEventListener("resize", resized);
        clearTimeout(resizeTimer);
      };
    }
    poll();
    if (pipelined) poll();
  }

  // Two outstanding reads overlap the round trip and image decode. Independent
  // web requests can finish out of order, including across a control change.
  const replies = new Map();
  let next = 0, draining = false, lastControl = -1;
  function poll() {
    void request("threadMediaRead", { id, pipelined }).then(receive).catch(fail);
  }
  async function receive(reply) {
    if (stopped) return;
    // A close revokes even earlier pixels still in transit or decoding.
    const incoming = pipelined ? reply.message : reply;
    if (incoming?.type === "closed") {
      if (incoming.code === 1012) {
        close();
        return handlers.retry();
      }
      if (incoming.code === 4404 && tab.remoteBrowser) return fail({ status: 410 });
      if (incoming.code === 4405) {
        close();
        return handlers.finished(incoming.opener);
      }
      return fail(incoming.code === 4404 ? t("This tab was closed.", "Karta została zamknięta.") :
        incoming.code === 4503 ? t("The browser on the computer needs setup.", "Przeglądarka na komputerze wymaga konfiguracji.") :
          disconnected);
    }
    // A revocation can overtake a large binary read. Retire the document
    // immediately and ignore older grants when the missing read lands.
    const sequence = pipelined ? reply.sequence : next;
    if (incoming?.type === "gecko" && incoming.error === "expired") viewer.expire(incoming.id);
    if (incoming?.type === "control" && incoming.renderer === "gecko-v1" && sequence > lastControl) {
      lastControl = sequence;
      ({ interactive, epoch } = incoming);
      watchSize(false);
      handlers.control(incoming);
    }
    replies.set(sequence, incoming);
    if (draining) return;
    draining = true;
    while (!stopped && replies.has(next)) {
      const message = replies.get(next);
      replies.delete(next++);
      poll();
      if (!message) {
        if (!painted) handlers.waiting();
        continue;
      }
      switch (message.type) {
        case "frame": await draw(message); break;
        case "geckoRefresh": viewer.refresh(); break;
        case "opened": handlers.opened(message); break;
        case "navigation": handlers.navigation(message); break;
        case "control":
          if (message.renderer === "gecko-v1") break;
          if (!interactive && message.interactive) {
            // The new interaction socket may have attached to a different
            // document. Wait for its own pixels before accepting input.
            interactive = true;
            painted = false;
            parts = [];
            origin = undefined;
            canvas.width = 0;
            handlers.viewport.current = null;
            handlers.ready(false);
            handlers.origin(undefined);
          }
          const mine = message.controller === "you" && message.canOperate;
          if (!mine) queue.length = 0;
          if (message.interactive) watchSize(!mine);
          handlers.control(message);
          break;
        case "viewport": handlers.viewport.current = message; break;
        case "element": case "clipboard": handlers.reply(message); break;
        case "selectMenu": handlers.menu(message); break;
        case "selectMenuClosed": handlers.menu(null); break;
        case "pointer": handlers.pointer(message); break;
      }
    }
    draining = false;
  }
  void open().catch(fail);
  return { send, change, close, viewer, get id() { return id; }, get stopped() { return stopped; } };
}
