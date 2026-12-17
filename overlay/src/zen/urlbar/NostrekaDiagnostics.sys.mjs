// SPDX-License-Identifier: MPL-2.0
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const interrupted = "PreviewAutomationControlInterruptedError";
const unsupported = "PreviewAutomationUnsupportedClientError";
const invalid = "PreviewAutomationInvalidSelectorError";
const timeout = "PreviewAutomationTimeoutError";
// Page expressions can throw arbitrary objects. Only read tags we created.
const errors = new WeakMap();
function diagnosticError(tag) {
  const error = Object.assign(new Error("Page action failed"), { tag });
  errors.set(error, tag);
  return error;
}
const fail = tag => { throw diagnosticError(tag); };

export function supportsDiagnostic(operation) {
  return ["waitFor", "hover", "setColorScheme", "evaluate"].includes(operation);
}

export async function diagnose({ item, actor, request, deadline, live }) {
  const { operation, input } = request;
  const check = () => {
    if (!live(item) || item.actor !== actor || !actor.manager.isCurrentGlobal) fail(interrupted);
    if (Date.now() >= deadline) fail(timeout);
  };
  check();
  if ((!item.control && operation !== "waitFor") ||
      (item.personal && (operation === "evaluate" || input.selector !== undefined)) ||
      !supportsDiagnostic(operation)) fail(unsupported);
  if (operation === "setColorScheme") {
    const { colorScheme } = input;
    if (!["light", "dark", "system"].includes(colorScheme)) fail(unsupported);
    const context = item.tab.linkedBrowser.browsingContext;
    item.previousScheme ??= context.prefersColorSchemeOverride;
    context.prefersColorSchemeOverride = colorScheme === "system" ? "none" : colorScheme;
    return { tabId: item.id, colorScheme };
  }
  const result = await actor.sendQuery(operation, { id: item.id, input, deadline });
  check();
  if (!result) fail(interrupted);
  if (result.error) fail(result.error);
  return result.value;
}

export function pageErrors(actor, grant) {
  if (!grant.isolated || !grant.control) return [];
  const id = actor.manager.innerWindowId;
  const entries = [];
  const add = (time, text) => {
    if (Number.isFinite(time) && time >= grant.since)
      entries.push({ level: "error", text: text.slice(0, 1000), timestamp: new Date(time).toISOString() });
  };
  const storage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
  for (const event of storage.getEvents(id)) {
    const row = event.wrappedJSObject;
    if (row.innerID !== id || !["error", "assert"].includes(row.level)) continue;
    // Never invoke a page object's getters or toString from chrome.
    const parts = row.arguments.slice(0, 20).map(value =>
      value == null || ["string", "boolean", "number"].includes(typeof value)
        ? String(value).slice(0, 1000) : "[object]");
    add(row.timeStamp, parts.join(" "));
  }
  for (const row of Services.console.getMessageArray() ?? []) {
    if (row instanceof Ci.nsIScriptError && row.innerWindowID === id &&
        !(row.flags & (Ci.nsIScriptError.warningFlag | Ci.nsIScriptError.infoFlag)))
      add(row.timeStamp, row.errorMessage);
  }
  return entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp)).slice(-30);
}

export function stopDiagnostics(grant) {
  grant.stop?.();
}

function target(document, refs, input) {
  if (input.locator !== undefined) {
    if (!/^aria-ref=e\d+-\d+$/.test(input.locator)) fail(unsupported);
    const el = refs.get(input.locator.slice(9));
    if (!el?.isConnected) fail(invalid);
    return el;
  }
  if (input.selector !== undefined) {
    try { return document.querySelector(input.selector); }
    catch { fail(invalid); }
  }
}

function waitFor(document, refs, input, grant, deadline) {
  const { text, urlIncludes, locator, selector } = input;
  if ([text, urlIncludes, locator, selector].every(v => v === undefined)) fail(unsupported);
  return new Promise(resolve => {
    let timer;
    const finish = result => {
      clearTimeout(timer);
      delete grant.stop;
      resolve(result);
    };
    grant.stop = () => finish(null);
    function check() {
      if (Date.now() >= deadline) return finish({ error: timeout });
      try {
        // A wait must not become an oracle for a personal tab's query or fragment.
        const url = grant.isolated ? document.documentURI : document.location.origin + document.location.pathname;
        if ((urlIncludes === undefined || url.includes(urlIncludes)) &&
            (text === undefined || document.body?.innerText.includes(text)) &&
            ((locator === undefined && selector === undefined) || target(document, refs, input)))
          return finish({ value: {} });
      } catch (error) {
        return finish({ error: errors.get(error) ?? invalid });
      }
      timer = setTimeout(check, Math.min(100, deadline - Date.now()));
    }
    check();
  });
}

function hover(win, refs, input, visible) {
  let { x, y } = input;
  if (input.locator !== undefined || input.selector !== undefined) {
    const el = target(win.document, refs, input);
    if (!el || !visible(el)) fail(invalid);
    el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    x = (Math.max(0, rect.left) + Math.min(win.innerWidth, rect.right)) / 2;
    y = (Math.max(0, rect.top) + Math.min(win.innerHeight, rect.bottom)) / 2;
    if (!el.contains(win.document.elementFromPoint(x, y))) fail(invalid);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 ||
      x >= win.innerWidth || y >= win.innerHeight) fail(invalid);
  win.synthesizeMouseEvent("mousemove", x, y, { buttons: 0 }, { toWindow: true });
  return { value: {} };
}

async function evaluate(win, input, grant, deadline) {
  if (!grant.isolated || !grant.control || !win.document.nodePrincipal.isContentPrincipal ||
      typeof input.expression !== "string" || input.expression.length > 64000) fail(unsupported);
  const sandbox = Cu.Sandbox(win, {
    sandboxPrototype: win, sameZoneAs: win, wantComponents: false, wantXrays: false,
  });
  const cancelled = Promise.withResolvers();
  grant.stop = () => cancelled.reject(diagnosticError(interrupted));
  const timer = setTimeout(() => cancelled.reject(diagnosticError(timeout)), deadline - Date.now());
  try {
    const result = Cu.evalInSandbox(input.expression, sandbox);
    const value = input.awaitPromise === false ? result : await Promise.race([result, cancelled.promise]);
    const encoded = JSON.stringify(value ?? null);
    if (!encoded) fail(unsupported);
    if (encoded.length > 65536 || new TextEncoder().encode(encoded).length > 65536)
      fail("PreviewAutomationResultTooLargeError");
    return { value: JSON.parse(encoded) };
  } finally {
    delete grant.stop;
    clearTimeout(timer);
    Cu.nukeSandbox(sandbox);
  }
}

export async function pageDiagnostic(actor, grant, refs, visible, name, { input, deadline }) {
  if (!(deadline > Date.now())) return { error: timeout };
  // Personal tabs expose only locators from the visible snapshot. Raw selectors
  // can probe hidden inputs and arbitrary attributes one character at a time.
  if (!grant.isolated && input.selector !== undefined) return { error: unsupported };
  try {
    if (name === "waitFor") return await waitFor(actor.document, refs, input, grant, deadline);
    if (!grant.control) return null;
    if (name === "hover") return hover(actor.contentWindow, refs, input, visible);
    if (name === "evaluate") return await evaluate(actor.contentWindow, input, grant, deadline);
    return { error: unsupported };
  } catch (error) {
    return { error: errors.get(error) ?? "PreviewAutomationExecutionError" };
  }
}
