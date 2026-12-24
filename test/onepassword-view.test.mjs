// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { workspace } from "../build/seszat/client/workspace.mjs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const key = "ops_made-up-key";
const state = { connected: true, vaults: ["Agents"], sites: [{ site: "shop.example", title: "Shop" }],
  readAt: "2026-12-24T10:00:00.000Z", requests: { used: 3, limit: 500 }, pausedUntil: null, problem: null };

// Settings reach Browser through two lists of allowed actions. An action missing from one of them fails on the desktop only.
test("every sign-in action of Settings gets through the desktop to Browser", async () => {
  const actions = new Set(Array.from(read("client/view/sign-ins.js")
    .matchAll(/\b(?:show\(|call\(id, |action = )"(\w+)"/g), match => match[1]));
  for (const action of ["signIns", "signOut", "signOutAll", "keepSignIns", "onePassword"]) assert.ok(actions.has(action), action);
  const allowed = new Map(Array.from(read("overlay/src/zen/urlbar/NostrekaSync.sys.mjs")
    .matchAll(/case "(\w+)": result = await broker\("(\w+)"/g), match => match.slice(1)));
  const client = read("client/main.mjs"), sent = [];
  const app = workspace({ hosts: new Map(), native: true, emit() {} });
  app.setBrowserHost("browser", { route: { id: "route" }, info: { scope: "owner", keptSignIns: true, onePassword: true },
    signal: new AbortController().signal, client: { async call(body) {
      sent.push(body);
      return { meta: { sites: [], settings: { scope: "shared", revision: 1 }, onePassword: state } };
    } } });
  for (const action of actions) {
    const method = allowed.get(action);
    assert.ok(method, action);
    assert.ok(client.includes(`case "${method}":`), method);
    await app.browserAdmin(method, { host: "browser", routeId: "route" });
  }
  sent.length = 0;
  const admin = target => app.browserAdmin("browserOnePassword", { host: "browser", routeId: "route", target });
  assert.deepEqual(await admin(), { ...state, available: true });
  await admin({ action: "connect", key });
  assert.deepEqual(sent, [{ op: "onepassword", action: "status" }, { op: "onepassword", action: "connect", key }]);
});

// An older Browser refuses an operation that it doesn't know, so it must not be asked.
test("an older Browser is not asked about 1Password", async () => {
  const { onePassword } = await import("../build/seszat/client/browser-service.mjs");
  assert.deepEqual(await onePassword({ info: {} }, { action: "connect", key }), { available: false });
});

function page(t) {
  const texts = node => typeof node === "string" ? node : node.children.map(texts).join("");
  const element = tag => ({ tag, children: [], dataset: {}, classList: { add() {} }, isConnected: false, value: "", focus() {}, setAttribute() {},
    append(...items) { this.replaceChildren(...this.children, ...items); },
    replaceChildren(...items) {
      this.children = items;
      for (const item of items) if (typeof item === "object") item.isConnected = true;
    },
    set textContent(text) { this.children = text ? [text] : []; },
    get textContent() { return texts(this); },
    all(tag) { return this.children.flatMap(child => typeof child === "string" ? [] : [...(child.tag === tag ? [child] : []), ...child.all(tag)]); },
    querySelector(tag) { return this.all(tag)[0]; } });
  globalThis.document = { createElement: element, documentElement: { dataset: { locale: "en" } } };
  globalThis.window = Object.assign(new EventTarget(), { confirm: () => true });
  globalThis.location = { protocol: "https:" };
  t.after(() => { delete globalThis.document; delete globalThis.window; delete globalThis.location; });
  return element("section");
}

// Opening the screen must not spend requests, and the key must leave the page with the click, also when Browser doesn't answer.
test("1Password is read only on a click and the key is sent once", async t => {
  const root = page(t), sent = [];
  let reply = { ...state, connected: false, vaults: [], sites: [], readAt: null }, fails = false;
  const { signIns } = await import("../client/view/sign-ins.js");
  signIns(root, { browsers: [{ id: "browser", name: "Browser" }], signal: new AbortController().signal, async call(id, action, target) {
    if (action !== "onePassword") return { available: false };
    sent.push(target);
    if (fails && target) throw new Error("Refused " + target.key);
    return { ...reply, available: true };
  } });
  await setImmediate();
  assert.deepEqual(sent, [undefined]);
  const connect = async () => {
    const form = root.querySelector("form"), field = form.querySelector("input");
    // A web page's own logins must not learn the key.
    assert.deepEqual([field.type, field.className, field.autocomplete], ["text", "masked", "off"]);
    field.value = ` ${key}\n`;
    form.onsubmit({ preventDefault() {} });
    assert.equal(field.value, "");
    await setImmediate();
    assert.ok(!root.textContent.includes(key));
    assert.ok(root.all("input").every(input => !input.value));
  };
  fails = true;
  await connect();
  assert.deepEqual(sent.splice(0), [undefined, { action: "connect", key }, undefined]);
  assert.match(root.textContent, /Couldn’t confirm/);
  fails = false;
  // The limit outlives a disconnect, so it can be there before any key was given.
  reply = { ...reply, problem: "limit" };
  await connect();
  assert.match(root.textContent, /limit.*The key wasn’t saved/);
  reply = { ...reply, problem: "key" };
  await connect();
  assert.match(root.textContent, /refused the key/);
  reply = state;
  await connect();
  assert.match(root.textContent, /Connected.*Vault: Agents.*Shop.*shop\.example.*3 of 500/s);
  assert.equal(root.querySelector("form"), undefined);
  sent.length = 0;
  root.all("button").find(button => button.textContent === "Read again").onclick();
  await setImmediate();
  root.all("button").find(button => button.textContent === "Disconnect").onclick();
  await setImmediate();
  assert.deepEqual(sent, [{ action: "refresh" }, { action: "disconnect" }]);
});
