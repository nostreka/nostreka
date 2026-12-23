// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";

async function renderSpaces(t) {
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
  return { main, state, view };
}

// A library refresh must not replace the expanded disclosure and drop keyboard focus.
test("Manage Spaces keeps the focused search summary across library revisions", async t => {
  const { main, state, view } = await renderSpaces(t);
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

// Catalog updates must show agent edits and remove the description line when cleared.
test("Manage Spaces follows description changes without leaving an empty line", async t => {
  const { main, state, view } = await renderSpaces(t);
  const update = description => {
    view.update({ ...state, spaces: [{ ...state.spaces[0], description }] });
    return main.querySelector("h3").parentElement;
  };
  assert.deepEqual(update("Travel plans").querySelector("p").children, ["Travel plans"]);
  assert.equal(update("").querySelector("p"), null);
});

// Catches a project offered as a Space, a project that disappears from its Space, or a list that ignores new activity.
test("Manage Spaces keeps projects inside their Space and unfolds one an agent takes up", async t => {
  const { main, state, view } = await renderSpaces(t);
  const project = id => ({ id, name: id, parentId: "work", kataProject: id });
  const spaces = [...state.spaces, { id: "work", name: "Work" }, project("app"), project("site"),
    { id: "old", name: "old", kataProject: "old" }];
  const names = nodes => nodes.map(node => node.children.at(-1));
  const lists = node => (node.children ?? []).flatMap(child => child.className === "space-projects" ? [child] : lists(child));
  const shown = () => lists(main).map(list => list.children.map(row =>
    row.tag === "details" ? names(row.children.slice(1).map(line => line.children[0])) : names([row.children[0]])[0]));
  view.update({ ...state, spaces, activeProjects: ["app"] });
  // An older project that no Space holds yet is still listed like one.
  assert.deepEqual(names(main.querySelectorAll("h3")), ["Personal", "Work", "old"]);
  assert.deepEqual(shown(), [["app", ["site"]]]);
  view.update({ ...state, spaces, activeProjects: ["app", "site"] });
  assert.deepEqual(shown(), [["app", "site"]]);
});
