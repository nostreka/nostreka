// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from "node:crypto";
import { geckoAutomation, geckoOperations, pageRequests } from "@seszat/sdk/gecko";
import { resolvePreviewViewport } from "@seszat/sdk/previewViewport";

export const desktopOperations = ["status", "open", "navigate", "close", "evaluate", "command",
  ...geckoOperations];

const engineHost = {
  unsupported: (message = "Not supported in a desktop tab. Use an aria-ref from the latest preview_snapshot.") =>
    Object.assign(new Error(message), { tag: "PreviewAutomationUnsupportedClientError" }),
  normalizeUrl: url => url,
  resolveViewport: resolvePreviewViewport,
  // The agent's files are on its own host, which sends them in single commands after this.
  upload: async picker => ({ picker }),
};

// Turn an agent's actions into the commands that a remote Firefox tab takes as well.
// `ask` sends one browser request to the chrome of this browser.
export function pageAutomation(ask) {
  // A handover or a new run gives a tab another ID, so the oldest entries are the stale ones.
  const engines = new Map();
  function engineFor(tabId) {
    if (!engines.has(tabId)) {
      if (engines.size === 36) engines.delete(engines.keys().next().value);
      engines.set(tabId, { ...geckoAutomation(tabId, randomBytes(4).toString("hex") + "-", engineHost), last: null });
    }
    return engines.get(tabId);
  }

  async function status(request) {
    const response = await ask(request);
    if (!response?.ok || !response.result) return response;
    const { scene, ...result } = response.result;
    // The next page can reuse the document, and then its references would look current.
    if (request.operation !== "status") for (const id of [request.tabId, result.tabId]) if (id) engineFor(id).invalidate();
    // The agent may answer only a question it has read here.
    if (scene && result.tabId) engineFor(result.tabId).scene.dialog = scene.dialog;
    return { ok: true, result: { ...result, ...pageRequests(scene ?? {}) } };
  }

  async function act(request, engine) {
    const end = Date.now() + request.timeoutMs;
    try {
      const result = await engine.action(request, async command => {
        const response = await ask({ ...request, operation: "command", input: command, timeoutMs: Math.max(500, end - Date.now()) });
        if (!response?.ok) {
          const { _tag: tag, message, detail } = response?.error ?? {};
          throw Object.assign(new Error(message), { tag, detail });
        }
        const { meta, pixels } = response.result;
        engine.update(command, meta);
        return { meta, pixels: Buffer.from(pixels ?? "", "base64") };
      });
      return request.operation === "dialog" ? await status({ ...request, operation: "status", input: {} })
        : { ok: true, result: { ...result, ...(result?.picker && { tabId: request.tabId }) } };
    } catch (error) {
      return { ok: false, error: { _tag: error.tag ?? "PreviewAutomationExecutionError", message: error.message,
        ...(error.detail !== undefined && { detail: error.detail }) } };
    }
  }

  return async request => {
    if (request.operation === "command") {
      if (!["upload", "download"].includes(request.input?.op)) throw new Error("Unexpected browser command.");
      const response = await ask(request);
      return response?.ok ? { ok: true, result: response.result.meta } : response;
    }
    if (["status", "open", "navigate"].includes(request.operation)) return status(request);
    if (!geckoOperations.includes(request.operation)) return ask(request);
    let { tabId } = request;
    if (!tabId) {
      // The browser chooses the tab, or explains why it cannot. Its status works while the page waits for an answer.
      const current = await ask({ ...request, operation: "status", input: {} });
      if (!current?.ok) return current;
      ({ tabId } = current.result);
      if (!tabId) return ask({ ...request, operation: "command", input: { op: "inspect" } });
    }
    const engine = engineFor(tabId);
    // Two calls of one agent must not meet on the page.
    const run = () => act({ ...request, tabId }, engine);
    return engine.last = engine.last ? engine.last.then(run) : run();
  };
}
