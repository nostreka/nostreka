// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// The page reads its language once, when it loads. A second copy of it loads for Polish.
registerHooks({ resolve(name, context, next) {
  const found = next(name, context);
  return context.parentURL?.endsWith("?pl") ? { ...found, url: found.url + "?pl" } : found;
} });

// The bridge listens on the window it was first loaded in.
const bridges = {};
async function renderSpaces(t, language = "", spaces = [{ id: "personal", name: "Personal" }]) {
  function node(tag) {
    return { tag, children: [], dataset: {}, isConnected: true, setAttribute(name, value) { this[name] = value; }, addEventListener(type, fn) { this["on" + type] = fn; },
      get firstElementChild() { return this.children[0]; },
      get childElementCount() { return this.children.filter(child => child.tag).length; },
      focus() { document.activeElement = this; },
      append(...items) {
        for (const item of items) if (item.tag) item.parentElement = this;
        this.children.push(...items);
      },
      prepend(...items) {
        for (const item of items) if (item.tag) item.parentElement = this;
        this.children.unshift(...items);
      },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      querySelectorAll(selector) {
        const match = child => selector.startsWith(".")
          ? selector.slice(1).split(".").every(cls => String(child.className || "").split(/\s+/).includes(cls))
          : child.tag === selector;
        return this.children.flatMap(child => match(child) ? [child] : child.querySelectorAll?.(selector) ?? []);
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; } };
  }
  globalThis.window = new EventTarget();
  bridges[language] ??= window;
  globalThis.document = Object.assign(new EventTarget(), { hidden: true, documentElement: { dataset: { locale: language || "en" } },
    createElement: node, createElementNS: (_, tag) => node(tag) });
  const { spacesView } = await import("../client/view/spaces.js" + (language && "?" + language));
  const main = node("main");
  const state = { section: "spaces", libraryAvailable: true, spaceId: "personal", libraryRevision: 1, spaces };
  const view = spacesView(main, state);
  t.after(() => { view.dispose(); delete globalThis.window; delete globalThis.document; });
  view.update(state);
  return { main, state, view };
}

// Opens dialogs on the fake page and answers every request the page sends.
function dialogs(t, language = "") {
  const boxes = [], sent = [];
  const noticeEl = document.createElement("div");
  document.querySelector = selector => selector === "dialog" ? boxes.at(-1) ?? null : (selector === "#notice" ? noticeEl : null);
  document.body = { append(box) { Object.assign(box, { remove() {}, showModal() { box.open = true; }, close() { box.open = false; } }); boxes.push(box); } };
  globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
  t.after(() => { delete globalThis.Option; });
  window.addEventListener("WebChannelMessageToChrome", ({ detail }) => {
    const { requestId, method, params } = JSON.parse(detail).message;
    sent.push([method, params]);
    bridges[language].dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message: { requestId } } }));
  });
  return { boxes, sent, press: (node, label) => node.querySelectorAll("button").find(button => button.children.includes(label)).onclick() };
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
  assert.deepEqual(names(names(main.querySelectorAll("h3"))), ["Personal", "Work", "old"]);
  assert.deepEqual(shown(), [["app", ["site"]]]);
  view.update({ ...state, spaces, activeProjects: ["app", "site"] });
  assert.deepEqual(shown(), [["app", "site"]]);
});

// Catches a dialog that stays open over the restored project and still says it is archived.
test("restoring a project closes its form", async t => {
  const { main, state, view } = await renderSpaces(t);
  const { boxes, sent, press } = dialogs(t);
  view.update({ ...state, spaces: [...state.spaces, { id: "app", name: "app", parentId: "personal", kataProject: "app", archived: true }] });
  press(main.querySelectorAll("details").at(-1), "Edit");
  assert.equal(boxes.at(-1).open, true);
  await press(boxes.at(-1), "Restore");
  assert.deepEqual(sent.at(-1), ["editSpace", { id: "app", archived: false }]);
  assert.equal(boxes.at(-1).open, false);
});

// Catches archived Spaces mixed into everyday choices, or missing where the person deliberately picks a place.
test("choosing a Space offers the archived ones under their own fold", async t => {
  await renderSpaces(t);
  const { boxes, sent, press } = dialogs(t);
  const { chooseSpace } = await import("../client/view/spaces.js");
  const spaces = [{ id: "personal", name: "Personal" }, { id: "flat", name: "Flat", archived: true }, { id: "work", name: "Work" },
    { id: "app", name: "app", parentId: "flat", kataProject: "app", archived: true }];
  chooseSpace({ mode: "thread", spaceId: "personal", spaces, libraryAvailable: true });
  const box = boxes.at(-1), [fold] = box.querySelectorAll("details");
  const names = node => node.querySelectorAll("button").filter(button => button.className.includes("grow")).map(button => button.children.at(-1));
  assert.deepEqual([names(box), names(fold)], [["Personal", "Work", "Flat"], ["Flat"]]);
  assert.deepEqual(fold.querySelectorAll("summary")[0].children, ["Archived Spaces (1)"]);
  await press(fold, "Flat");
  assert.deepEqual([sent.at(-1), box.open], [["switchSpace", { spaceId: "flat" }], false]);
});

// Catches switches that speak only of searching, a list of Spaces that disagrees with what agents can reach, and a form
// that lists the saved access instead of the chosen one.
for (const [language, words] of Object.entries({
  "": { edit: "Edit", create: "Create a Space", save: "Create", all: "Sees all other Spaces", mixed: "Sees 2 Spaces · Visible to 2", none: "Sees only itself · Hidden",
    explains: [/search/i, /context/, /change (their|its) files/, /Spaces you add later/], keeps: /use only this Space, even after you add others/, closed: /can’t search.*\. This includes Spaces you add later/ },
  pl: { edit: "Edytuj", create: "Utwórz Space", save: "Utwórz", all: "Widzi wszystkie inne Spaces", mixed: "Widzi 2 Spaces · Widoczny dla 2", none: "Widzi tylko siebie · Niewidoczny",
    explains: [/przeszukiwać/, /kontekst/, /zmieniać w (nich|nim) pliki/, /Spaces dodanych później/], keeps: /tylko z tego Space, także gdy dodasz nowe/, closed: /nie mogą przeszukiwać.*\. Dotyczy to też Spaces dodanych później/ },
})) test(`the switches of a Space say and list what agents can reach${language && ", in Polish"}`, async t => {
  const text = node => typeof node === "string" ? node : node.children.map(text).join("");
  const space = (name, seesOthers, visibleToOthers) => ({ id: name.toLowerCase(), name, seesOthers, visibleToOthers });
  const { main } = await renderSpaces(t, language, [space("Personal", true, true), space("Work", true, true), space("Hidden", true, false),
    space("Apart", false, true), { ...space("App", true, true), parentId: "work", kataProject: "app" }]);
  const { boxes, sent, press } = dialogs(t, language);
  const access = node => {
    const [summary, from, to] = node.querySelectorAll("details")[0].children.map(text);
    const found = part => ["Personal", "Work", "Hidden", "Apart", "App"].filter(name => part.split(": ")[1]?.split(".")[0].split(", ").includes(name));
    return { summary, from, to, sources: found(from), readers: found(to) };
  };
  const rows = main.querySelectorAll("h3").map(name => name.parentElement.parentElement.parentElement);
  const personal = access(rows[0]);
  assert.deepEqual([personal.summary, personal.sources, personal.readers], [words.mixed, ["Work", "Apart"], ["Work", "Hidden"]]);
  assert.deepEqual([access(rows[2]).readers, access(rows[3]).sources], [[], []]);
  assert.match(access(rows[2]).to, words.closed);
  assert.match(access(rows[3]).from, words.keeps);

  await press(rows[0], words.edit);
  const [sees, visible] = boxes.at(-1).querySelectorAll("input").filter(input => input.type === "checkbox");
  for (const input of [sees, visible]) {
    // A screen reader reads the explanation along with the name of the switch.
    const [hint] = input.parentElement.querySelectorAll("small");
    assert.equal(input["aria-describedby"], hint.id);
    for (const part of words.explains) assert.match(text(hint), part);
  }
  assert.equal(boxes.at(-1).querySelector("details").open, undefined);
  assert.deepEqual(access(boxes.at(-1)), personal);
  sees.checked = false;
  sees.onchange();
  assert.deepEqual([access(boxes.at(-1)).sources, access(boxes.at(-1)).readers], [[], ["Work", "Hidden"]]);
  visible.checked = false;
  visible.onchange();
  assert.equal(access(boxes.at(-1)).summary, words.none);
  sees.checked = visible.checked = true;
  sees.onchange();
  assert.deepEqual(access(boxes.at(-1)), personal);

  await press(main, words.create);
  const created = boxes.at(-1);
  assert.deepEqual([access(created).sources, access(created).readers], [["Personal", "Work", "Apart"], ["Personal", "Work", "Hidden"]]);
  created.querySelector("input").value = "Next";
  await press(created, words.save);
  assert.deepEqual(sent.at(-1), ["createSpace", { name: "Next", description: "", seesOthers: true, visibleToOthers: true }]);
});

// Catches switches that contradict the Space a project is about to join, or a choice lost when it stays on its own.
test("a project shows the switches of the Space it moves into and keeps its own choice", async t => {
  const space = (id, seesOthers, visibleToOthers, more) => ({ id, name: id, seesOthers, visibleToOthers, ...more });
  const { main } = await renderSpaces(t, "", [space("personal", true, true), space("closed", false, false), space("app", true, true, { kataProject: "app" })]);
  const { boxes, sent, press } = dialogs(t);
  await press(main.querySelectorAll("h3").at(-1).parentElement.parentElement.parentElement, "Edit");
  const box = boxes.at(-1), holder = box.querySelector("select");
  const switches = box.querySelectorAll("input").filter(input => input.type === "checkbox");
  const shown = () => [...switches.map(input => input.checked), switches.every(input => input.disabled), box.querySelector("summary").children[0]];
  switches[1].checked = false;
  switches[1].onchange();
  const own = [true, false, false, "Sees 1 Space · Hidden"];
  assert.deepEqual(shown(), own);
  for (const [value, expected] of [["closed", [false, false, true, "Sees 1 Space · Visible to 1"]], ["personal", [true, true, true, "Sees 1 Space · Visible to 1"]], ["", own]]) {
    holder.value = value;
    holder.onchange();
    assert.deepEqual(shown(), expected);
  }
  holder.value = "closed";
  holder.onchange();
  await press(box, "Save changes");
  assert.deepEqual(sent.at(-1), ["editSpace", { id: "app", description: "", parentId: "closed" }]);
});

test("an empty non-archived Space can be deleted from Edit, confirming retained versions when present", async t => {
  const { main } = await renderSpaces(t, "", [
    { id: "personal", name: "Personal", seesOthers: true, visibleToOthers: true },
    { id: "empty", name: "Empty", seesOthers: true, visibleToOthers: true },
  ]);
  const boxes = [], sent = [];
  const noticeEl = document.createElement("div");
  document.querySelector = selector => selector === "dialog" ? boxes.at(-1) ?? null : (selector === "#notice" ? noticeEl : null);
  document.body = { append(box) { Object.assign(box, { remove() {}, showModal() { box.open = true; }, close() { box.open = false; } }); boxes.push(box); } };
  window.addEventListener("WebChannelMessageToChrome", ({ detail }) => {
    const { requestId, method, params } = JSON.parse(detail).message;
    sent.push([method, params]);
    let value;
    if (method === "spaceDeletePreview") {
      value = { id: "empty", name: "Empty", archived: false, personal: false, isProject: false,
        blockers: { projects: 0, threads: 0, files: 0, saved: 0 }, versions: 3,
        computer: { id: "h1", name: "Draugr" }, folder: "/spaces/Empty", available: true };
    } else if (method === "deleteSpace") {
      value = { outcome: "deleted", computer: { id: "h1", name: "Draugr" }, folder: "/spaces/Empty" };
    }
    bridges[""].dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message: { requestId, value } } }));
  });
  const press = (node, label) => node.querySelectorAll("button").find(b => b.children.includes(label)).onclick();
  const row = main.querySelectorAll("h3").at(-1).parentElement.parentElement.parentElement;
  await press(row, "Edit");
  const editBox = boxes.at(-1);
  await press(editBox, "Delete Space");
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(sent.at(-1), ["spaceDeletePreview", { id: "empty" }]);
  const confirmBox = boxes.at(-1);
  const text = confirmBox.querySelectorAll("p").map(p => p.children.join("")).join("\n");
  assert.match(text, /Saved file versions that will be lost: 3/);
  await press(confirmBox, "Delete Space");
  assert.deepEqual(sent.at(-1), ["deleteSpace", { id: "empty", versions: 3 }]);
});
