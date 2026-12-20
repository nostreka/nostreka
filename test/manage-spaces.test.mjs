// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";

// A library refresh must not replace the expanded disclosure and drop keyboard focus.
test("Manage Spaces keeps the focused search summary across library revisions", async t => {
  function node(tag) {
    return { tag, children: [], dataset: {}, isConnected: true, setAttribute() {}, addEventListener() {},
      get firstElementChild() { return this.children[0]; },
      focus() { document.activeElement = this; },
      append(...items) {
        for (const item of items) if (item.tag) item.parentElement = this;
        this.children.push(...items);
      },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      querySelectorAll(selector) {
        return this.children.flatMap(child => child.tag === selector ? [child] : child.querySelectorAll?.(selector) ?? []);
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; } };
  }
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { hidden: true, documentElement: {},
    createElement: node, createElementNS: (_, tag) => node(tag) });
  const { spacesView } = await import("../client/view/spaces.js");
  const main = node("main");
  const state = { section: "spaces", libraryAvailable: true, spaceId: "personal", libraryRevision: 1,
    spaces: [{ id: "personal", name: "Personal" }] };
  const view = spacesView(main, state);
  t.after(() => { view.dispose(); delete globalThis.window; delete globalThis.document; });
  view.update(state);
  const details = main.querySelector("details");
  details.open = true;
  details.querySelector("summary").focus();
  view.update({ ...structuredClone(state), libraryRevision: 2 });
  assert.equal(main.querySelector("details").open, true);
  assert.equal(main.querySelector("summary"), document.activeElement);

  view.update({ ...state, spaces: [{ id: "added", name: "Added" }, ...state.spaces] });
  const moved = main.querySelectorAll("details")[1];
  assert.equal(moved.open, true);
  assert.equal(moved.querySelector("summary"), document.activeElement);
});
