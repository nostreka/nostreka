// SPDX-License-Identifier: MPL-2.0
import { pageDiagnostic, pageErrors, stopDiagnostics, supportsDiagnostic } from "./NostrekaDiagnostics.sys.mjs";

const inputs = ["pointerdown", "keydown", "pagehide"];
const maxOptions = 250;
const controls =
  "a[href],button,input,textarea,select,summary,[role=button],[role=link],[role=tab],[role=checkbox]," +
  "[role=menuitem],[role=option],[role=gridcell][aria-selected]," +
  "[role=textbox],[contenteditable]:not([contenteditable=false i])";
const visible = (el) =>
  el.isConnected &&
  !el.closest("[inert],[hidden]") &&
  el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
  el.getClientRects().length;
const inViewport = ({ top, right, bottom, left }, { innerWidth, innerHeight }) =>
  bottom > 0 && right > 0 && top < innerHeight && left < innerWidth;
const editingHost = (el) => el.isContentEditable && !el.parentElement?.isContentEditable;
const editable = (el) =>
  editingHost(el) ||
  el.localName === "textarea" ||
  (el.localName === "input" &&
    ["text", "search", "email", "url", "tel", "number"].includes(el.type));

const optionDisabled = (option) => option.matches(":disabled");
const optionShown = (option) =>
  [option, option.closest("optgroup")].every(
    (el) => !el || el.ownerDocument.defaultView.getComputedStyle(el).display !== "none"
  );

function optionList(select, limit) {
  const items = [];
  let length = 0;
  for (const option of select.options) {
    if (!optionShown(option)) continue;
    const item = JSON.stringify(option.label.slice(0, 500)) +
      (option.selected ? " selected" : "") + (optionDisabled(option) ? " disabled" : "");
    if (items.length === maxOptions || length + item.length > limit) {
      items.push("…");
      break;
    }
    items.push(item);
    length += item.length + 2;
  }
  return items.join(", ");
}

// A value wins over a label. Duplicates in a single select resolve to one option,
// keeping the current one when it already matches.
function chooseOptions(select, values) {
  const wanted = new Set(values);
  if (select.matches(":disabled") || (!select.multiple && wanted.size > 1)) return null;
  const options = Array.from(select.options);
  const chosen = new Set();
  for (const value of wanted) {
    let matches = options.filter((o) => o.value === value);
    if (!matches.length) matches = options.filter((o) => o.label === value && optionShown(o));
    const enabled = matches.filter((o) => !optionDisabled(o));
    if (!enabled.length) return null;
    if (select.multiple) for (const option of enabled) chosen.add(option);
    else chosen.add(enabled.find((o) => o.selected) ?? enabled[0]);
  }
  if (options.every((o) => o.selected === chosen.has(o))) return false;
  if (select.multiple) {
    for (const option of options) option.selected = chosen.has(option);
  } else {
    // Deselecting the last option directly makes Gecko reselect the first.
    select.selectedIndex = options.findIndex((o) => chosen.has(o));
  }
  return true;
}

// Scroll the nearest container around an element that can still move, like a wheel would.
function scrollFrom(el, win, top) {
  for (; el; el = el.parentElement) {
    if (!/auto|scroll/.test(win.getComputedStyle(el).overflowY)) continue;
    const before = el.scrollTop;
    el.scrollBy({ top, behavior: "instant" });
    if (el.scrollTop !== before) return;
  }
  win.scrollBy({ top, behavior: "instant" });
}

function typeInEditor(el, { clear, text }) {
  const doc = el.ownerDocument;
  if (doc.activeElement !== el) return false;
  const selection = doc.getSelection();
  if (clear) selection.selectAllChildren(el);
  else {
    // Append inside the last paragraph, before an editor's trailing placeholder break.
    let end = el;
    while (end.lastChild?.isContentEditable && end.lastChild.localName !== "br") end = end.lastChild;
    selection.collapse(end, end.childNodes.length - (end.lastChild?.localName === "br" ? 1 : 0));
  }
  // Gecko edits the selection as plain text and sends beforeinput/input to the editor.
  return doc.execCommand("insertText", false, text);
}

function visibleText(root, limit) {
  if (!root || !visible(root)) return "";
  const document = root.ownerDocument;
  if (root !== document.body && !root.childElementCount) return root.textContent.slice(0, limit);
  const { NodeFilter } = document.defaultView;
  // Visit elements too so FILTER_REJECT skips an entire hidden subtree.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      if (node.matches("script,style,noscript,template,iframe,[hidden],[inert],[aria-hidden=true]"))
        return NodeFilter.FILTER_REJECT;
      if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
          document.defaultView.getComputedStyle(node).display !== "contents") return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  let text = "";
  while (text.length < limit && walker.nextNode()) {
    const node = walker.currentNode;
    const part = node.substringData(0, limit - text.length).trim();
    if (part) text += (text ? " " : "") + part;
  }
  return text.slice(0, limit);
}

// References belong to one granted document and point to the exact nodes
// the agent saw, even when the page reorders them.
export class NostrekaPageChild extends JSWindowActorChild {
  #grant;
  #agentKeys = new WeakSet();
  #refs = new Map();
  #next = 0;

  handleEvent(event) {
    if (!event.isTrusted || this.#agentKeys.has(event) || !this.#grant) return;
    if (event.type !== "pagehide" && !this.#grant.control) return;
    const { id } = this.#grant;
    this.#stop();
    if (event.type !== "pagehide") this.sendAsyncMessage("TakeBack", { id });
  }

  #stop() {
    if (!this.#grant) return;
    stopDiagnostics(this.#grant);
    this.#grant = null;
    this.#refs.clear();
    for (const type of inputs) this.contentWindow.removeEventListener(type, this, true);
  }

  // Only frames the person can see. Chrome decides which of them may be read.
  #frames() {
    const frames = [];
    for (const { id, embedderElement: el } of this.browsingContext.children) {
      if (!el || !visible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) continue;
      const name = (el.getAttribute("aria-label") || el.title || "").trim().slice(0, 160);
      frames.push({ id, name, area: rect.width * rect.height, inView: inViewport(rect, this.contentWindow) });
    }
    // An app's main frame comes before the small ones when a limit applies.
    return frames.sort((a, b) => b.inView - a.inView || b.area - a.area);
  }

  // Frames share one set of limits, so each reply says how much room is left.
  #snapshot(room) {
    this.#refs.clear();
    const inView = [], outside = [];
    // Keep the current scroll position usable even after a long message history.
    for (const el of this.document.querySelectorAll(controls)) {
      if (!visible(el) || ["password", "file", "hidden"].includes(el.type)) continue;
      if (inView.length >= room.controls) break;
      if (inViewport(el.getBoundingClientRect(), this.contentWindow)) inView.push(el);
      else if (outside.length < room.controls) outside.push(el);
    }
    const lines = [];
    let optionRoom = room.options;
    for (const el of inView.concat(outside.slice(0, room.controls - inView.length))) {
      const ref = `e${this.manager.innerWindowId}-${++this.#next}`;
      this.#refs.set(ref, el);
      const editor = editingHost(el);
      const name =
        el.getAttribute("aria-label") ||
        visibleText(el.labels?.[0], 160) ||
        el.getAttribute("aria-placeholder") ||
        visibleText(el, 160) ||
        el.placeholder ||
        el.title ||
        el.querySelector?.("img[alt]")?.alt ||
        "";
      const kind = el.getAttribute("role") ||
        (editor ? "textbox" : el.localName === "input" ? el.type : el.localName);
      const select = el.localName === "select";
      const value = editor ? visibleText(el, 500)
        : select ? Array.from(el.selectedOptions, (o) => o.label).join(", ")
        : editable(el) && el.value;
      const options = select ? optionList(el, optionRoom) : "";
      optionRoom -= options.length;
      lines.push(
        `${kind} ${JSON.stringify(name.trim().slice(0, 160))} [ref=${ref}]${el.disabled ? " disabled" : ""}` +
          (value ? ` value=${JSON.stringify(value.slice(0, 500))}` : "") +
          (el.getAttribute("aria-selected") === "true" ? " [selected]" : "") +
          (options ? ` options=[${options}]` : "")
      );
    }
    const text = visibleText(this.document.body, room.text);
    return {
      page: {
        visibleText: text,
        accessibilityTree: lines.join("\n"),
        consoleEntries: pageErrors(this, this.#grant),
      },
      frames: this.#frames(),
      room: { controls: room.controls - lines.length, options: optionRoom, text: room.text - text.length },
    };
  }

  async receiveMessage({ name, data }) {
    if (name === "ShareText" && this.manager.isCurrentGlobal) {
      const selection = this.contentWindow.getSelection()?.toString();
      return selection ? selection.trim().slice(0, 12000) : visibleText(this.document.body, 12000);
    }
    if (name === "Grant") {
      if (!this.manager.isCurrentGlobal) return false;
      this.#stop();
      this.#grant = data;
      for (const type of inputs)
        this.contentWindow.addEventListener(type, this, { capture: true, passive: true });
      return true;
    }
    if (name === "Stop") {
      if (this.#grant && data.id !== this.#grant.id) return false;
      this.#stop();
      return true;
    }
    const grant = this.#grant;
    if (!grant || data.id !== grant.id || !this.manager.isCurrentGlobal) return null;
    // A queued action may reach the content process after chrome revoked it.
    // Stop can also run while the permission check is in flight.
    if (!await this.sendQuery("Check", { id: grant.id }) ||
        this.#grant !== grant || !this.manager.isCurrentGlobal) return null;
    if (name === "snapshot") return this.#snapshot(data.room);
    if (supportsDiagnostic(name)) {
      const result = await pageDiagnostic(this, grant, this.#refs, visible, name, data);
      return this.#grant === grant && this.manager.isCurrentGlobal ? result : null;
    }
    if (!this.#grant.control) return null;
    const { input } = data;
    const el =
      name === "press"
        ? this.document.activeElement
        : this.#refs.get(input.locator?.replace(/^aria-ref=/, ""));
    if (name === "scroll" && Number.isFinite(input.deltaY)) {
      if (input.locator !== undefined && !el?.isConnected) return null;
      scrollFrom(el, this.contentWindow, input.deltaY);
      return {};
    }
    if (name === "press" && el) {
      const frame = this.browsingContext.children.find((child) => child.embedderElement === el);
      if (frame) return { frame: frame.id };
    }
    if (
      !el ||
      !visible(el) ||
      el.disabled ||
      el.readOnly ||
      ["password", "file", "hidden"].includes(el.type)
    )
      return null;
    const win = this.contentWindow;
    el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    if (name === "click") {
      if (el.localName === "a" && !["https:", "http:"].includes(el.protocol)) return null;
      el.focus({ preventScroll: true });
      if (this.#grant !== grant) return null;
      el.click();
      return {};
    }
    if (el.matches("[aria-readonly=true],[aria-disabled=true]")) return null;
    if (name === "press" && input.key === "Enter" && editable(el)) {
      const init = { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true };
      // Gecko also marks key events dispatched by this privileged actor as trusted.
      const down = new win.KeyboardEvent("keydown", init);
      this.#agentKeys.add(down);
      if (el.dispatchEvent(down) && this.#grant === grant && el.localName === "input")
        el.form?.requestSubmit();
      el.dispatchEvent(new win.KeyboardEvent("keyup", init));
      return {};
    }
    if (name === "type" && editable(el) && typeof input.text === "string") {
      el.focus({ preventScroll: true });
      if (this.#grant !== grant) return null;
      if (editingHost(el)) return typeInEditor(el, input) ? {} : null;
      el.value = (input.clear ? "" : el.value) + input.text;
    } else if (name === "select" && el.localName === "select" && Array.isArray(input.values)) {
      const changed = chooseOptions(el, input.values);
      if (changed === null) return null;
      if (!changed) return { selected: Array.from(el.selectedOptions, (o) => o.value) };
    } else return null;
    for (const type of ["input", "change"])
      el.dispatchEvent(new win.Event(type, { bubbles: true }));
    return name === "select" ? { selected: Array.from(el.selectedOptions, (o) => o.value) } : {};
  }
}
