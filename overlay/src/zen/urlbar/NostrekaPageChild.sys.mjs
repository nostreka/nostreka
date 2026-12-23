// SPDX-License-Identifier: MPL-2.0
import { pageDiagnostic, pageErrors, stopDiagnostics, supportsDiagnostic } from "./NostrekaDiagnostics.sys.mjs";

const inputs = ["pointerdown", "keydown", "pagehide"];
const visible = (el) =>
  el.isConnected &&
  !el.closest("[inert],[hidden]") &&
  el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
  el.getClientRects().length;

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

// The page script reads and operates one document. Remote Firefox runs the same
// one, so an agent finds the same controls and actions in both places.
export class NostrekaPageChild extends JSWindowActorChild {
  #grant;
  #page;

  handleEvent(event) {
    // The input of an agent is trusted as well, but Gecko marks it.
    if (!event.isTrusted || event.isSynthesized || !this.#grant) return;
    if (event.type !== "pagehide" && !this.#grant.control) return;
    const { id } = this.#grant;
    this.#stop();
    if (event.type !== "pagehide") this.sendAsyncMessage("TakeBack", { id });
  }

  #stop() {
    if (!this.#grant) return;
    stopDiagnostics(this.#grant);
    this.#grant.stopped.resolve(null);
    this.#grant = null;
    // Nothing the script still waits for can reach the page any more.
    if (this.#page) Cu.nukeSandbox(this.#page);
    this.#page = null;
    for (const type of inputs) this.contentWindow.removeEventListener(type, this, true);
  }

  async #script() {
    if (this.#page) return this.#page;
    const { contentWindow } = this;
    const page = this.#page = Cu.Sandbox(Services.scriptSecurityManager.getSystemPrincipal(), {
      sandboxPrototype: contentWindow, sameZoneAs: contentWindow, wantGlobalProperties: ["ChromeUtils"],
    });
    Services.scriptloader.loadSubScript("resource:///modules/NostrekaPageScript.js", page);
    await page.pageScript({ op: "state", base: this.#grant.base });
    return page;
  }

  async receiveMessage({ name, data }) {
    if (name === "ShareText" && this.manager.isCurrentGlobal) {
      const selection = this.contentWindow.getSelection()?.toString();
      return selection ? selection.trim().slice(0, 12000) : visibleText(this.document.body, 12000);
    }
    if (name === "Grant") {
      if (!this.manager.isCurrentGlobal) return false;
      this.#stop();
      this.#grant = { ...data, stopped: Promise.withResolvers() };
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
    if (supportsDiagnostic(name)) {
      const result = await pageDiagnostic(this, grant, name, data);
      return this.#grant === grant && this.manager.isCurrentGlobal ? result : null;
    }
    if (name === "Errors") return pageErrors(this, grant);
    const page = await Promise.race([this.#script(), grant.stopped.promise]);
    if (!page || this.#grant !== grant) return null;
    if (name === "Frame") {
      const shown = page.remoteFrame(data.frame, data.points, data.enter);
      return data.enter ? !!shown : shown && Array.from(shown);
    }
    const { request } = data;
    if (name !== "Run" || (!grant.control && !["map", "state"].includes(request.op))) return null;
    const result = await Promise.race([page.remoteTabs({ ...request, desktop: true, uploads: true }), grant.stopped.promise]);
    if (!result || this.#grant !== grant) return null;
    // The rest of a map describes pixels for the viewer of a remote page.
    const { boxes, panels, scrolls, stale, under, editors, ...state } = result;
    // The page can be larger than its tab until the tab is shown again. Positions follow the page.
    const { innerWidth, innerHeight, devicePixelRatio } = this.contentWindow;
    return JSON.parse(JSON.stringify({ ...state, size: [innerWidth, innerHeight, devicePixelRatio] }));
  }
}
