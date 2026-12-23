// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { pageAutomation } from "../build/seszat/client/page-automation.mjs";

// A page with one field. The browser answers commands like NostrekaBrowser.sys.mjs does.
function tab(answers = {}) {
  const asked = [];
  let dialog;
  const act = pageAutomation(async ({ operation, input, tabId }) => {
    asked.push(operation === "command" ? input.op : operation);
    if (operation in answers) return answers[operation];
    if (operation === "status") return { ok: true, result: { tabId: "tab", url: "https://example.org/", tabs: [], scene: { dialog } } };
    const meta = { tabId: "tab", rev: 1, y: 0, text: "Hello", controls: [{ id: 5, x: 1, v: 1, name: "Name", field: true }], dialog };
    if (input.op in answers) return { ok: true, result: { meta: { ...meta, ...answers[input.op] } } };
    if (input.op === "point") meta.focus = { id: 5, value: "", start: 0, end: 0 };
    return { ok: true, result: { meta } };
  });
  let count = 0;
  const call = (operation, input = {}) =>
    act({ requestId: String(++count), threadId: "thread", tabId: "tab", operation, input, timeoutMs: 1000 });
  const ref = async () => "aria-ref=" + (await call("snapshot", { pixelsRequired: false })).result.accessibilityTree.match(/ref=([^\]]+)/)[1];
  return { call, ref, asked, ask: question => { dialog = question; } };
}

// A script's result is the page's own value. Spreading it once turned text into letters.
test("a script result reaches the agent unchanged", async () => {
  for (const value of ["Two", null, [1, 2], { scene: 1 }]) {
    assert.deepEqual(await tab({ evaluate: { ok: true, result: value } }).call("evaluate"), { ok: true, result: value });
  }
});

// Two calls of one agent used to meet on the page, and the second one failed.
test("actions in one tab take turns", async () => {
  const { call, ref, asked } = tab();
  const locator = await ref();
  asked.length = 0;
  const results = await Promise.all([call("type", { locator, text: "a" }), call("snapshot", { pixelsRequired: false })]);
  assert.ok(results.every(({ ok }) => ok));
  assert.deepEqual(asked, ["point", "edit", "inspect"]);
});

test("an agent answers only the question it has read", async () => {
  const { call, ask } = tab();
  ask({ id: 1, type: "confirm", message: "Delete it?" });
  assert.equal((await call("dialog", { accept: true })).ok, false);
  assert.deepEqual((await call("status")).result.dialog, { type: "confirm", message: "Delete it?", defaultValue: "" });
  assert.equal((await call("dialog", { accept: true })).ok, true);
});

// The host may only move files with bare commands. Everything else has to go through the engine.
test("a bare command cannot act on the page", async () => {
  const { call, asked } = tab();
  for (const op of ["point", "insert", "login", "map"]) await assert.rejects(call("command", { op }));
  assert.deepEqual(asked, []);
  assert.equal((await call("command", { op: "upload", step: "cancel" })).ok, true);
});
