// SPDX-License-Identifier: MPL-2.0
import { pageDiagnostic, pageErrors, stopDiagnostics, supportsDiagnostic } from "./NostrekaDiagnostics.sys.mjs";

const inputs = ["pointerdown", "keydown", "pagehide"];
const controls =
  "a[href],button,input,textarea,select,summary,[role=button],[role=link],[role=tab],[role=checkbox]";
const visible = (el) =>
  el.isConnected &&
  !el.closest("[inert],[hidden]") &&
  el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
  el.getClientRects().length;
const editable = (el) =>
  el?.localName === "textarea" ||
  (el?.localName === "input" &&
    ["text", "search", "email", "url", "tel", "number"].includes(el.type));

function visibleText(root, limit) {
  if (!root || !visible(root)) return "";
  const document = root.ownerDocument;
  if (root !== document.body && !root.childElementCount) return root.textContent.slice(0, limit);
  const { NodeFilter } = document.defaultView;
  // Visit elements too so FILTER_REJECT skips an entire hidden subtree.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      if (node.matches("script,style,noscript,template,[hidden],[inert],[aria-hidden=true]"))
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
  #refs = new Map();
  #next = 0;

  handleEvent(event) {
    if (!event.isTrusted || !this.#grant) return;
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

  #snapshot() {
    this.#refs.clear();
    const lines = [];
    for (const el of this.document.querySelectorAll(controls)) {
      if (!visible(el) || ["password", "file", "hidden"].includes(el.type)) continue;
      const ref = `e${this.manager.innerWindowId}-${++this.#next}`;
      this.#refs.set(ref, el);
      const name =
        el.getAttribute("aria-label") ||
        visibleText(el.labels?.[0], 160) ||
        visibleText(el, 160) ||
        el.placeholder ||
        el.title ||
        "";
      const kind = el.getAttribute("role") || (el.localName === "input" ? el.type : el.localName);
      lines.push(
        `${kind} ${JSON.stringify(name.trim().slice(0, 160))} [ref=${ref}]${el.disabled ? " disabled" : ""}` +
          (editable(el) && el.value ? ` value=${JSON.stringify(el.value.slice(0, 500))}` : "")
      );
      if (lines.length === 150) break;
    }
    return {
      visibleText: visibleText(this.document.body, 20000),
      accessibilityTree: lines.join("\n"),
      consoleEntries: pageErrors(this, this.#grant),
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
    if (name === "snapshot") return this.#snapshot();
    if (supportsDiagnostic(name)) {
      const result = await pageDiagnostic(this, grant, this.#refs, visible, name, data);
      return this.#grant === grant && this.manager.isCurrentGlobal ? result : null;
    }
    if (!this.#grant.control) return null;
    const { input } = data;
    if (name === "scroll" && Number.isFinite(input.deltaY)) {
      this.contentWindow.scrollBy({ top: input.deltaY, behavior: "instant" });
      return {};
    }
    const el =
      name === "press"
        ? this.document.activeElement
        : this.#refs.get(input.locator?.replace(/^aria-ref=/, ""));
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
    if (name === "press" && input.key === "Enter" && editable(el)) {
      const init = { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true };
      if (el.dispatchEvent(new win.KeyboardEvent("keydown", init)) && this.#grant === grant && el.localName === "input")
        el.form?.requestSubmit();
      el.dispatchEvent(new win.KeyboardEvent("keyup", init));
      return {};
    }
    if (name === "type" && editable(el) && typeof input.text === "string") {
      el.focus({ preventScroll: true });
      if (this.#grant !== grant) return null;
      el.value = (input.clear ? "" : el.value) + input.text;
    } else if (name === "select" && el.localName === "select" && Array.isArray(input.values)) {
      const values = new Set(input.values);
      const options = Array.from(el.options);
      if (
        (!el.multiple && values.size > 1) ||
        input.values.some((v) => !options.some((o) => o.value === v && !o.disabled))
      )
        return null;
      for (const option of options) option.selected = values.has(option.value);
    } else return null;
    for (const type of ["input", "change"])
      el.dispatchEvent(new win.Event(type, { bubbles: true }));
    return name === "select" ? { selected: Array.from(el.selectedOptions, (o) => o.value) } : {};
  }
}
