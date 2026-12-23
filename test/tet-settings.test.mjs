// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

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
test("Tet's settings say when the home is away, too old or did not save", async t => {
  globalThis.window = new EventTarget();
  globalThis.document = { body: {}, createElement: element, createElementNS: (_, tag) => element(tag) };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const { tetSettings } = await import("../client/view/tet-settings.js");
  const refuse = status => { throw Object.assign(new Error("no"), { status }); };
  const home = { tetModel: () => refuse(400), backgroundSettings: () => ({ work: true, memory: true, ideas: true }),
    quietHours: () => ({ start: "22:00", end: "08:00", timeZone: "Europe/Warsaw" }) };
  let answers = { ...home, quietHours: () => refuse(503) };
  const root = tetSettings({ call: async (method, params) => answers[method](params) });
  const switches = () => root.all(node => node.role === "switch");
  await delay(1);
  assert.match(root.text, /Can’t reach Tet’s home/);
  assert.equal(switches().length, 0);

  answers = home;
  await root.all(node => node.tag === "button")[0].fire("click");
  await delay(1);
  assert.match(root.text, /older version.*Tet’s model and token usage\./);
  const [, memory] = switches();
  assert.equal(memory.checked, true);

  answers = { ...home, backgroundSettings: params => "memory" in params ? refuse(503) : home.backgroundSettings() };
  memory.checked = false;
  await memory.fire("change");
  assert.equal(memory.checked, true);
  assert.match(root.text, /Couldn’t save/);
});
