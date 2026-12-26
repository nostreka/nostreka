// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../web/page/profile.js", import.meta.url), "utf8");
const { browserSlot, choices, forgetDevice, saveChoice, savedTheme, saveThreadView, signInSlot, threadViews } = await import("data:text/javascript," + encodeURIComponent(source));

test("Chat or Pro, the theme and model choices stay with the browser's access and leave with it", async t => {
  const saved = new Map([[browserSlot, "device"]]);
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) } });
  t.after(() => before ? Object.defineProperty(globalThis, "localStorage", before) : delete globalThis.localStorage);
  saveThreadView("device", true, "one", true);
  saveThreadView("device", true, "two", false, true);
  const { last, threads } = threadViews("device", true);
  assert.deepEqual([last, ...threads], [true, ["one", true], ["two", false]]);
  saveChoice("device", true, "nostreka.theme", "dark");
  saveChoice("device", true, "favorites", '["a"]');
  assert.deepEqual([savedTheme(), choices("device", true)], ["dark", { "nostreka.theme": "dark", favorites: '["a"]' }]);
  await forgetDevice("device", true);
  assert.equal(saveChoice("device", true, "nostreka.theme", "dark"), false);
  assert.equal(saved.size, 0);
});

test("a temporary tab keeps its own choices beside a remembered browser", async t => {
  const stores = { localStorage: new Map([[browserSlot, "remembered"]]), sessionStorage: new Map([[signInSlot, "tab"]]) };
  for (const [name, saved] of Object.entries(stores)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: {
      getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) } });
    t.after(() => before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]);
  }
  saveChoice("tab", false, "favorites", '["a"]');
  assert.deepEqual([choices("tab", false), choices("remembered", true)], [{ favorites: '["a"]' }, {}]);
  await forgetDevice("tab", false);
  assert.deepEqual([stores.localStorage.size, stores.sessionStorage.size], [1, 0]);
});
