// SPDX-License-Identifier: MPL-2.0

const modifiers = e => Number(e.altKey) + 2 * e.ctrlKey + 4 * e.metaKey + 8 * e.shiftKey;
const clamp = n => Math.max(0, Math.min(1, n));

// The canvas is fitted to the frame. Chromium expects CSS pixels even when
// the JPEG is downscaled for motion. Both device hubs expect fractions.
export function screenPoint(canvas, e, size) {
  const rect = canvas.getBoundingClientRect();
  const x = clamp((e.clientX - rect.left) / rect.width);
  const y = clamp((e.clientY - rect.top) / rect.height);
  return size ? { x: Math.min(x * size.width, size.width - 1), y: Math.min(y * size.height, size.height - 1) } : { x, y };
}

export function bindInput(canvas, device, viewport, send) {
  const life = new AbortController();
  const options = { signal: life.signal };
  const keys = new Map();
  let press, click, touch;

  const point = e => screenPoint(canvas, e, device ? null : viewport.current || canvas);

  function mouse(action, point, e) {
    send({ type: device ? "touch" : "mouse", action, ...point, modifiers: e ? modifiers(e) : 0,
      button: press?.button ?? "none", buttons: action === "up" ? 0 : action === "down" ? e.buttons || 1 : e.buttons,
      clickCount: action === "move" ? 0 : press?.count ?? 1 });
  }
  function cancel() {
    if (press && !touch) mouse("up", press.point);
    press = touch = null;
    for (const key of keys.values()) send({ ...key, action: "up", modifiers: 0 });
    keys.clear();
  }

  canvas.addEventListener("pointerdown", e => {
    if (!e.isPrimary || press || e.button < 0 || e.button > (device ? 0 : 2)) return;
    e.preventDefault();
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    const button = ["left", "middle", "right"][e.button];
    const count = click?.button === button && e.timeStamp - click.time < 450 &&
      Math.hypot(click.x - e.clientX, click.y - e.clientY) < 5 ? click.count + 1 : 1;
    click = { count, time: e.timeStamp, x: e.clientX, y: e.clientY, button };
    press = { point: point(e), count, button, id: e.pointerId };
    if (!device && e.pointerType === "touch") touch = { start: press.point, scrolling: false };
    else mouse("down", press.point, e);
  }, options);

  canvas.addEventListener("pointermove", e => {
    if (!e.isPrimary || (press ? press.id !== e.pointerId : device || e.buttons || e.pointerType === "touch")) return;
    const pos = point(e);
    if (touch) {
      if (!touch.scrolling && Math.hypot(touch.start.x - pos.x, touch.start.y - pos.y) < 6) return;
      touch.scrolling = true;
      send({ type: "wheel", ...touch.start, deltaX: press.point.x - pos.x, deltaY: press.point.y - pos.y });
    } else mouse("move", pos, e);
    if (press) press.point = pos;
  }, options);

  canvas.addEventListener("pointerup", e => {
    if (press?.id !== e.pointerId) return;
    if (touch && !touch.scrolling) mouse("down", touch.start, e);
    if (!touch?.scrolling) mouse("up", point(e), e);
    press = touch = null;
  }, options);
  canvas.addEventListener("lostpointercapture", e => { if (press?.id === e.pointerId) cancel(); }, options);
  canvas.addEventListener("contextmenu", e => e.preventDefault(), options);
  if (!device) canvas.addEventListener("wheel", e => {
    e.preventDefault();
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1;
    send({ type: "wheel", ...point(e), deltaX: e.deltaX * scale, deltaY: e.deltaY * scale, modifiers: modifiers(e) });
  }, { ...options, passive: false });

  canvas.addEventListener("keydown", e => {
    if (!e.isTrusted || e.isComposing || ((e.ctrlKey || e.metaKey) && e.code === "KeyV")) return;
    if (e.key === "Tab" && e.shiftKey) return; // Leave the remote surface.
    e.preventDefault();
    const id = e.code || e.key;
    if (e.repeat && !keys.has(id)) return;
    const key = { type: "key", action: "down", key: e.key, code: e.code, keyCode: e.keyCode, modifiers: modifiers(e) };
    keys.set(id, key);
    const printable = Array.from(e.key).length === 1 && (!e.ctrlKey && !e.metaKey || e.getModifierState("AltGraph"));
    send({ ...key, text: printable ? e.key : !device && e.key === "Enter" ? "\r" : undefined });
  }, options);
  canvas.addEventListener("keyup", e => {
    const id = e.code || e.key;
    if (!keys.has(id)) return;
    e.preventDefault();
    send({ ...keys.get(id), action: "up", modifiers: modifiers(e) });
    keys.delete(id);
  }, options);
  // Paste can target the selection left in the composer even when the canvas has focus.
  if (device !== "ios") canvas.ownerDocument.addEventListener("paste", e => {
    if (canvas.ownerDocument.activeElement !== canvas) return;
    e.preventDefault();
    e.stopPropagation();
    const text = e.clipboardData.getData("text/plain");
    if (text) send({ type: "text", text: text.slice(0, device ? 4000 : 10000) });
  }, { ...options, capture: true });
  canvas.addEventListener("blur", cancel, options);
  window.addEventListener("blur", cancel, options);
  return () => { cancel(); life.abort(); };
}
