// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../web/page/profile.js", import.meta.url), "utf8");
const { browserSlot, forgetDevice, saveChoice, savedChoice, saveThreadView, threadViews } = await import("data:text/javascript," + encodeURIComponent(source));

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
  saveChoice("theme", "dark");
  saveChoice("favorites", '["a"]');
  assert.deepEqual([savedChoice("theme"), savedChoice("favorites")], ["dark", '["a"]']);
  await forgetDevice("device", true);
  assert.equal(saved.size, 0);
});
