// SPDX-License-Identifier: MPL-2.0
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const interrupted = "PreviewAutomationControlInterruptedError";
const unsupported = "PreviewAutomationUnsupportedClientError";
const timeout = "PreviewAutomationTimeoutError";
// Page expressions can throw arbitrary objects. Only read tags we created.
const errors = new WeakMap();
function diagnosticError(tag) {
  const error = Object.assign(new Error("Page action failed"), { tag });
  errors.set(error, tag);
  return error;
}
const fail = tag => { throw diagnosticError(tag); };

export const supportsDiagnostic = operation => operation === "evaluate";

export async function diagnose({ item, actor, request, deadline, current }) {
  const { operation, input } = request;
  const check = () => {
    if (!current()) fail(interrupted);
    if (Date.now() >= deadline) fail(timeout);
  };
  check();
  if (item.personal || !item.control) fail(unsupported);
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

export async function pageDiagnostic(actor, grant, name, { input, deadline }) {
  if (!(deadline > Date.now())) return { error: timeout };
  try {
    return name === "evaluate" ? await evaluate(actor.contentWindow, input, grant, deadline) : { error: unsupported };
  } catch (error) {
    return { error: errors.get(error) ?? "PreviewAutomationExecutionError" };
  }
}
