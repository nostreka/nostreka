// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

function element(tag) {
  const listeners = {};
  return { tag, children: [], value: "", style: {},
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    setAttribute(name, value) { this[name] = value; },
    addEventListener(type, listener) { listeners[type] = listener; },
    fire(type) { return listeners[type](); },
    focus() {},
    get lastChild() { return this.children.at(-1); },
    get text() { return [this.textContent, ...this.children.map(c => c.text ?? c)].filter(Boolean).join(" "); },
    all(match) { return [...(match(this) ? [this] : []), ...this.children.flatMap(c => c.all?.(match) ?? [])]; },
  };
}

// An empty section, or a switch that stays where a lost save left it, would tell the person something untrue about Tet.
test("Tet's settings say when the home is away, silent, too old or did not save", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.window = new EventTarget();
  globalThis.document = { body: {}, documentElement: { dataset: {} }, createElement: element, createElementNS: (_, tag) => element(tag) };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const { tetSettings } = await import("../client/view/tet-settings.js");
  // In the desktop's Settings, errors come from the browser's own global.
  const refuse = status => { throw Object.assign(runInNewContext("new Error('no')"), { status }); };
  const home = { tetModel: () => refuse(400), backgroundSettings: () => ({ work: true, memory: true, ideas: true }),
    quietHours: () => ({ start: "22:00", end: "08:00", timeZone: "Europe/Warsaw" }) };
  const away = () => refuse(503);
  let answers = { tetModel: away, backgroundSettings: away, quietHours: away };
  const root = tetSettings({ call: async (method, params) => answers[method](params) });
  const switches = () => root.all(node => node.role === "switch");
  await setImmediate();
  assert.match(root.text, /Can’t reach Tet’s home/);
  assert.equal(switches().length, 0);

  const again = () => root.all(node => node.tag === "button" && /Try again/.test(node.text))[0].fire("click");
  answers = { ...home, quietHours: () => new Promise(() => {}) };
  const silent = again();
  await setImmediate();
  t.mock.timers.tick(20_000);
  await silent;
  assert.match(root.text, /older version.*Tet’s model and token usage\./);
  assert.match(root.text, /didn’t answer everything.*loaded: quiet hours\./);
  assert.equal(switches().length, 3);

  answers = home;
  await again();
  assert.doesNotMatch(root.text, /didn’t answer/);
  assert.equal(switches().length, 4);
  const [, memory] = switches();
  assert.equal(memory.checked, true);

  answers = { ...home, backgroundSettings: params => "memory" in params ? refuse(503) : home.backgroundSettings() };
  memory.checked = false;
  await memory.fire("change");
  assert.equal(memory.checked, true);
  assert.match(root.text, /Couldn’t save/);

  answers = { ...home, backgroundSettings: away };
  memory.checked = false;
  await memory.fire("change");
  assert.equal(memory.checked, true);
  assert.match(root.text, /didn’t confirm this/);
});
