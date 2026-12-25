// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { authorize, redirectUri } from "../overlay/src/zen/urlbar/NostrekaSignIn.sys.mjs";

// A callback in another tab or with a different state must not complete the pending sign-in.
test("desktop sign-in intercepts only its own return and detaches both listeners", async t => {
  let progress, intercept, closed;
  const tab = Object.assign(new EventTarget(), { linkedBrowser: {} });
  const gBrowser = {
    addTabsProgressListener(value) { progress = value; },
    removeTabsProgressListener(value) { assert.equal(progress, value); progress = null; },
    removeTab(value) { closed = value; },
  };
  globalThis.Services = { obs: {
    addObserver(value) { intercept = value; },
    removeObserver(value) { assert.equal(intercept, value); intercept = null; },
  } };
  globalThis.Ci = { nsIContentPolicy: { TYPE_DOCUMENT: 6 } };
  globalThis.Cr = { NS_BINDING_ABORTED: 1 };
  t.after(() => { delete globalThis.Services; delete globalThis.Ci; delete globalThis.Cr; });
  const result = authorize({ gBrowser, setTimeout, clearTimeout },
    () => ({ authorizationUrl: "https://example.org/login?state=expected" }), AbortSignal.timeout(2000), () => tab);
  await setImmediate();
  const uri = { spec: redirectUri + "?state=expected&code=ok&iss=https%3A%2F%2Fexample.org" };
  progress.onLocationChange({}, { isTopLevel: true }, null, uri);
  progress.onLocationChange(tab.linkedBrowser, { isTopLevel: true }, null, { spec: redirectUri + "?state=other" });
  let cancelled;
  intercept({ QueryInterface() { return this; }, URI: uri, cancel(reason) { cancelled = reason; },
    loadInfo: { externalContentPolicyType: 6, browsingContext: { embedderElement: tab.linkedBrowser } } });
  assert.deepEqual(await result, { state: "expected", code: "ok", iss: "https://example.org", error: undefined });
  assert.equal(cancelled, 1);
  assert.equal(closed, tab);
  assert.equal(progress, null);
  assert.equal(intercept, null);
});

// An agent's sign-in returns to a page on its own computer. Missing it would leave a dead tab, and
// taking another address or state would hand the agent someone else's code.
test("an agent's sign-in returns its own redirect address", async t => {
  let progress;
  const tab = Object.assign(new EventTarget(), { linkedBrowser: { stop() {} } });
  const gBrowser = { addTabsProgressListener(value) { progress = value; }, removeTabsProgressListener() {}, removeTab() {} };
  globalThis.Services = { obs: { addObserver() {}, removeObserver() {} } };
  t.after(() => { delete globalThis.Services; });
  const authorizationUrl = "https://example.org/login?state=expected&redirect_uri=" + encodeURIComponent("http://127.0.0.1:1455/callback");
  const result = authorize({ gBrowser, setTimeout, clearTimeout }, () => ({ authorizationUrl }),
    AbortSignal.timeout(2000), () => tab, true);
  await setImmediate();
  const visit = spec => progress.onLocationChange(tab.linkedBrowser, { isTopLevel: true }, null, { spec });
  visit("http://127.0.0.1:1456/callback?state=expected&code=wrong");
  visit("http://127.0.0.1:1455/callback?state=other&code=wrong");
  visit("http://127.0.0.1:1455/callback?state=expected&code=ok");
  assert.equal(await result, "http://127.0.0.1:1455/callback?state=expected&code=ok");
});

async function editor(t) {
  function element(tag) {
    return { tag, children: [], classList: { add() {} }, value: "",
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      scrollIntoView() {}, focus() {},
      querySelectorAll() {
        return this.children.flatMap(c => c.children ? [...(c.type === "password" ? [c] : []), ...c.querySelectorAll()] : []);
      },
    };
  }
  globalThis.document = { createElement: element, documentElement: { dataset: {} } };
  globalThis.window = new EventTarget();
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const { integrations } = await import("../client/view/integrations.js");
  const root = element("div");
  function find(node, tag) {
    return node.tag === tag || node.type === tag ? node : node.children?.map(child => find(child, tag)).find(Boolean);
  }
  return { integrations, root, find };
}

// Editing public settings must neither expose a stored secret nor overwrite it with an empty password.
// A failed save used to throw away the secret the person had just typed.
test("a saved built-in secret is write-only across settings edits", async t => {
  const { integrations, root, find } = await editor(t);
  const entry = { id: "mail", name: "Mail", source: "builtin", kind: "mail", secrets: { tokenEnv: "set" },
    spaces: ["personal", "past"], tools: {}, status: { state: "connected" }, revision: "a" };
  const fields = [{ name: "tokenEnv", type: "secret", required: true, label: { en: "Token", pl: "Token" } }];
  let update, offline = false;
  const spaces = [{ id: "work", name: "Project" }, { id: "old", name: "Archive", archived: true },
    { id: "past", name: "Past", archived: true }, { id: "personal", name: "Personal" }];
  integrations(root, { spaces, signal: new AbortController().signal, async call(params) {
    if (params.op === "list") return { entries: [entry], builtins: [{ kind: "mail", fields }] };
    update = params;
    if (offline) throw new Error("Offline");
    entry.spaces = params.spaces;
  } });
  await setImmediate();
  const form = find(root, "form");
  // Saving other settings must preserve assigned archived Spaces until explicitly unchecked.
  const spaceChoices = form => find(form, "fieldset").children[1].children;
  const choices = spaceChoices(form);
  const { t: translate } = await import("../client/view/ui.js");
  assert.deepEqual(choices.map(label => label.children[1]), ["Personal", "Project", translate("Archive · Archived", "Archive · W archiwum"), translate("Past · Archived", "Past · W archiwum")]);
  find(choices[1], "checkbox").checked = true;
  const password = find(form, "password");
  assert.equal(password.value, "");
  assert.equal(password.required, false);
  form.onsubmit({ preventDefault() {} });
  await setImmediate();
  assert.deepEqual(update.spaces, ["personal", "work", "past"]);
  assert.deepEqual(Object.keys(update.secrets), []);
  const next = find(root, "form");
  find(spaceChoices(next)[2], "checkbox").checked = true;
  find(spaceChoices(next)[3], "checkbox").checked = false;
  const replacement = find(next, "password");
  replacement.value = "fixture";
  offline = true;
  next.onsubmit({ preventDefault() {} });
  await setImmediate();
  assert.equal(replacement.value, "fixture");
  offline = false;
  next.onsubmit({ preventDefault() {} });
  await setImmediate();
  // An archived Space can be turned on, and one turned off stays in the list.
  assert.deepEqual(update.spaces, ["personal", "work", "old"]);
  assert.equal(spaceChoices(find(root, "form")).length, 4);
  assert.equal(update.secrets.tokenEnv, "fixture");
  assert.equal(replacement.value, "");
  assert.equal(find(root, "password").value, "");
});

// A third-party integration must not send the person to another host until they accept the handoff.
test("cross-host sign-in can be cancelled before opening the authorization URL", async t => {
  const { integrations, root, find } = await editor(t);
  const entry = { id: "notes", source: "url", name: "Notes", url: "https://notes.example/mcp",
    spaces: ["personal"], tools: {}, secrets: {}, status: { state: "needs_sign_in" } };
  const calls = [];
  integrations(root, { spaces: [{ id: "personal", name: "Personal" }], signal: new AbortController().signal,
    async call({ op }) {
      calls.push(op);
      if (op === "list") return { entries: [entry], builtins: [] };
      if (op === "signIn") return { entry, issuerHost: "login.example", authorizationUrl: "https://login.example/start" };
    },
    async authorize(begin) {
      const start = await begin();
      if (!start.authorizationUrl) return start;
      calls.push("open");
      return { state: "fixture" };
    },
  });
  await setImmediate();
  for (const accept of [false, true]) {
    const pending = find(find(root, "details"), "button").onclick();
    await setImmediate();
    const status = root.children[0];
    assert.match(find(status, "strong").children[0], /login\.example.*notes\.example/);
    assert.equal(calls.at(-1), "signIn");
    status.children[1].children[accept ? 0 : 1].onclick();
    await pending;
  }
  assert.deepEqual(calls, ["list", "signIn", "list", "signIn", "open", "completeSignIn", "list"]);
});

// A built-in with its own sign-in must offer the button, without asking about a second host it doesn't have.
test("a built-in that signs in connects with one button", async t => {
  const { integrations, root, find } = await editor(t);
  const entry = { id: "onedrive", source: "builtin", kind: "microsoft", name: "OneDrive", spaces: ["personal"], tools: {},
    secrets: { grant: "missing" }, status: { state: "not_connected" } };
  const calls = [];
  integrations(root, { spaces: [{ id: "personal", name: "Personal" }], signal: new AbortController().signal,
    async call({ op }) {
      calls.push(op);
      if (op === "list") return { entries: [entry], builtins: [{ kind: "microsoft", name: "OneDrive", fields: [], signIn: true }] };
      return { entry, issuerHost: "login.example", authorizationUrl: "https://login.example/start" };
    },
    async authorize(begin) {
      await begin();
      return { state: "fixture" };
    },
  });
  await setImmediate();
  await find(find(root, "details"), "button").onclick();
  assert.deepEqual(calls, ["list", "signIn", "completeSignIn", "list"]);
});

// Catches rules hidden on a managed integration, or an unrelated save turning "Ask first" into "Always ask", which
// would switch every rule off.
test("rules can be removed from a managed integration and survive an unrelated save", async t => {
  const { integrations, root, find } = await editor(t);
  const entry = { name: "Mail", kind: "mail", spaces: ["personal"], tools: { send_mail: "confirm", draft_mail: "act" },
    asks: { send_mail: "first" }, secrets: {}, status: { state: "connected" } };
  const rule = { tool: "send_mail", recipient: "ania@example.org" };
  const calls = [];
  integrations(root, { spaces: [{ id: "personal", name: "Personal" }], signal: new AbortController().signal, async call(params) {
    if (params.op !== "list") return void calls.push(params);
    return { builtins: [], entries: [{ ...entry, id: "managed", source: "managed", readOnly: true, rules: [rule] },
      { ...entry, id: "own", source: "builtin", rules: [] }] };
  } });
  await setImmediate();
  const [managed, own] = root.children[1].children.filter(node => node.tag === "details");
  const rules = managed.children[1].children.at(-1);
  assert.equal(rules.children[1].children[0].children[0], rule.recipient);
  await find(rules, "button").onclick();
  assert.deepEqual(calls.pop(), { op: "removeRule", id: "managed", ...rule });

  const form = find(own, "form");
  const [send, draft] = form.children[0].children.filter(node => node.className === "integration-tool").map(node => node.children[1]);
  assert.deepEqual(send.children.map(option => option.value), ["read", "act", "default", "confirm", "off"]);
  draft.value = "off";
  form.onsubmit({ preventDefault() {} });
  await setImmediate();
  const { tools, base } = calls.pop();
  assert.equal(tools.send_mail, base.tools.send_mail);
  assert.equal(tools.draft_mail, "off");
});
