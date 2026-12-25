// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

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

// The chooser of a move over the fake page. `answer(method, params)` stands in for the home.
async function moving(t, answer, state = {}, language = "") {
  const spaces = [{ id: "personal", name: "Personal" }, { id: "work", name: "Work" }, { id: "app", name: "app", parentId: "work", kataProject: "app" }, { id: "home", name: "Home" }];
  const page = await renderSpaces(t, language, spaces);
  const { chooseSpace } = await import("../client/view/spaces.js" + (language && "?" + language));
  const boxes = [], sent = [], notes = [];
  const bar = Object.assign(document.createElement("aside"), { replaceChildren() { this.children = []; }, append(...items) { this.children = items; notes.push(items); } });
  const text = node => typeof node === "string" ? node : (node.textContent ?? "") + (node.children ?? []).map(text).join("");
  const buttons = node => node.querySelectorAll("button");
  document.querySelector = selector => selector === "#notice" ? bar : selector.startsWith("dialog[open] [role=alert]") ?
    boxes.at(-1)?.open ? boxes.at(-1).children.at(-1) : null : boxes.at(-1)?.open ? boxes.at(-1) : null;
  document.body = { append(box) {
    const alert = box.querySelector;
    Object.assign(box, { classList: { add() {} }, remove() {}, showModal() { box.open = true; }, close() { if (box.open) { box.open = false; box.onclose(); } },
      querySelector(selector) { return selector === "[role=alert]" ? box.children.at(-1) : alert.call(box, selector); } });
    boxes.push(box);
  } };
  const onMessage = async ({ detail }) => {
    const { requestId, method, params } = JSON.parse(detail).message;
    if (method === "place") return;
    sent.push([method, params]);
    let message;
    try { message = { requestId, value: await answer(method, params) }; } catch (error) { message = { requestId, error: error.message, status: error.status }; }
    bridges[language].dispatchEvent(new CustomEvent("WebChannelMessageToContent", { detail: { id: "nostreka", message } }));
  };
  window.addEventListener("WebChannelMessageToChrome", onMessage);
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  const rows = () => new Map(buttons(boxes.at(-1).children[2]).filter(b => b.children[1]?.className === "grow")
    .map(b => [b.children[1].children[0], { button: b, reach: b.children[1].children[1].children.map(text), more: text(b.parentElement.children[1]) }]));
  return { ...page, boxes, sent, notes, text, settle, rows, note: () => text(notes.at(-1)[0]), alert: () => boxes.at(-1).children.at(-1).textContent,
    press: (node, label) => buttons(node).find(b => b.children.includes(label)).onclick(), undo: () => notes.at(-1)[1].onclick(),
    choose: (item, moved) => chooseSpace({ mode: "thread", threadId: "t", spaceId: "personal", spaces, libraryAvailable: true, ...state }, item, moved) };
}
const refuse = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };

// Catches a second question after the person picked a Space, a row that hides who gains access, or an undo that ignores a change.
test("picking a Space moves the thread at once and can be taken back", async t => {
  const readers = { work: ["Work"], home: ["Home", "Work", "Garden", "Shop"] };
  let changed = false;
  const { reset } = await import("../client/view/ui.js");
  const { boxes, sent, settle, rows, note, undo, choose, press } = await moving(t, (method, { spaceId, preview }) => {
    if (method === "previewMove") return { readers: readers[spaceId] ?? [], unavailable: spaceId === "work" ? ["Lease"] : [], preview: "p-" + spaceId,
      ...(spaceId === "home" && { matter: { space: "Personal", continues: false } }) };
    if (changed) refuse("Access changed. Review the move again.");
    // The thread shows up in its new Space, and the view is drawn again, before the answer comes.
    reset(true);
    return { undo: "back" };
  });
  choose();
  assert.equal(rows().get("Work").button.disabled, true);
  await settle();
  assert.deepEqual([...rows()].map(([name, row]) => [name, row.reach]), [["Personal", ["Already here"]],
    ["Work", ["No other Space gains access", "The thread loses access to: Lease"]],
    ["Home", ["Other Spaces with new access: 3", "Tet’s matter stays in Personal. Tet won’t be able to continue it."]]]);
  assert.equal(rows().get("Home").more, "Show namesNew access: Work, Garden, Shop");
  sent.length = 0;
  await rows().get("Home").button.onclick();
  assert.deepEqual(sent.splice(0), [["move", { spaceId: "home", preview: "p-home" }]]);
  assert.deepEqual([boxes.length, boxes[0].open], [1, false]);
  assert.match(note(), /^Moved to “Home”\. Undo changes .* not what has already been read\.$/);
  await undo();
  assert.deepEqual(sent.splice(0), [["move", { spaceId: "personal", preview: "back" }]]);
  assert.equal(note(), "Move undone");

  // Access changed after the move. The way back shows what it means now.
  choose();
  await settle();
  await rows().get("Work").button.onclick();
  changed = true;
  await undo();
  await settle();
  assert.deepEqual([boxes.length, boxes.at(-1).open], [3, true]);
  assert.equal(rows().get("Work").button.disabled, true);
  assert.equal(rows().get("Personal").button.disabled, false);
  press(boxes.at(-1), "Create a Space");
  assert.equal(boxes.length, 4);
});

// Catches an archived Space missing from a move, mixed into everyday ones or checked before anybody asks for it, and a
// notice or a way back that forgets that it is archived.
test("a move offers archived Spaces in a fold and can go back to one", async t => {
  const spaces = [{ id: "personal", name: "Personal" }, { id: "flat", name: "Flat", archived: true }, { id: "work", name: "Work" }];
  let changed = false;
  const { boxes, sent, settle, rows, note, undo, choose, text } = await moving(t, (method, { spaceId }) => {
    if (method === "previewMove") return { readers: [], unavailable: [], preview: "p-" + spaceId };
    if (changed) refuse("Access changed. Review the move again.");
    return { undo: "back" };
  }, { spaces });
  choose();
  await settle();
  const fold = () => boxes.at(-1).querySelectorAll("details").find(node => node.className === "archived-spaces");
  assert.equal(text(fold().children[0]), "Archived Spaces (1)");
  assert.deepEqual(sent.map(([, params]) => params.spaceId), ["work"]);
  assert.deepEqual([fold().querySelectorAll("button").length, rows().get("Flat").button.disabled], [1, true]);
  fold().open = true;
  fold().ontoggle();
  await settle();
  assert.deepEqual([rows().get("Flat").button.disabled, rows().get("Flat").reach], [false, ["No other Space gains access"]]);
  sent.length = 0;
  await rows().get("Flat").button.onclick();
  assert.deepEqual([sent.splice(0), note()], [[["move", { spaceId: "flat", preview: "p-flat" }]], "Moved to “Flat · Archived”."]);
  await undo();
  assert.equal(note(), "Move undone");

  // From an archived Space to an everyday one, where the way back needs a new look: its fold is open.
  choose({ id: "plan", title: "Plan", spaceId: "flat" }, () => {});
  await settle();
  await rows().get("Work").button.onclick();
  changed = true;
  await undo();
  await settle();
  assert.deepEqual([fold().open, rows().get("Flat").button.disabled], [true, false]);
  assert.equal(document.activeElement, rows().get("Flat").button);
});

// Catches a move with consequences the person did not see, or a refusal that looks like changed access.
test("a move whose consequences changed waits for a new pick", async t => {
  let late = false, taken = false;
  const { boxes, sent, settle, rows, alert, choose } = await moving(t, (method, { preview }) => {
    if (method === "previewMove") return late ? { readers: ["Work", "Late"], unavailable: [], preview: "new" } : { readers: ["Work"], unavailable: [], preview: "old" };
    if (taken) refuse("This Space already has a file with this name. Rename one of them and try again.");
    if (late && preview === "old") refuse("Access changed. Review the move again.");
  });
  const item = { id: "plan", title: "Plan", spaceId: "app" };
  choose(item, () => {});
  await settle();
  // The opened Space comes first, and the item's own project is where it is now.
  assert.deepEqual([...rows()].map(([name, { button }]) => [name, button.disabled]), [["Personal", false], ["Work", false], ["Home", false]]);
  late = true;
  await rows().get("Work").button.onclick();
  assert.deepEqual([rows().get("Work").reach, alert()], [["New access: Late"], "Access has changed. Check it and choose again."]);
  assert.equal(document.activeElement, rows().get("Work").button);
  taken = true;
  await rows().get("Work").button.onclick();
  assert.match(alert(), /already has a file with this name/);
  taken = false;
  sent.length = 0;
  await rows().get("Work").button.onclick();
  assert.deepEqual(sent, [["moveSaved", { id: "plan", from: "app", spaceId: "work", preview: "new" }]]);
  assert.equal(boxes.at(-1).open, false);
});

// Catches a working thread that moves mid-turn, a wait that goes on after the window closed, or one the person cannot end.
test("a pick waits for a working thread and can stop it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let working = true;
  const { boxes, sent, settle, rows, note, choose, press } = await moving(t, method => {
    if (method === "stop") { working = false; return; }
    if (method === "previewMove") return { readers: [], unavailable: [], preview: "p", busy: working };
    if (working) refuse("Wait for the conversation to finish before moving it.");
  }, { steerRunId: "run" });
  const wait = () => boxes.at(-1).children[3];
  choose();
  await settle();
  const cancelled = rows().get("Work").button.onclick();
  await settle();
  assert.equal(wait().hidden, false);
  await press(boxes.at(-1), "Cancel");
  await cancelled;
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(sent.filter(([method]) => method === "move").length, 1);

  choose();
  await settle();
  const moved = rows().get("Work").button.onclick();
  await settle();
  await press(boxes.at(-1), "Stop it now");
  t.mock.timers.tick(3000);
  await moved;
  assert.deepEqual(sent.slice(-2), [["stop", { targetRunId: "run" }], ["move", { spaceId: "work", preview: "p" }]]);
  assert.equal(note(), "Moved to “Work”.");
});

// Catches two saves with one name that look the same in Files, or an undo sent to the opened Space.
test("Files names the Space of each item and undoes the one the person chose", async t => {
  const version = [{ id: "v", name: "Plan.md", createdAt: "2026-12-25T10:00:00Z" }];
  const item = (id, spaceId) => ({ id, spaceId, revisionId: id + "-1", title: "Plan.md", kind: "note", versions: version, createdAt: "2026-12-25T10:00:00Z" });
  let stale = false;
  const { main, state, view, boxes, sent, text, note, settle, press } = await moving(t, method => {
    if (method === "library") return [item("a", "personal"), item("b", "app")];
    if (stale) refuse("Revision changed. Compare or save a separate copy.");
  });
  view.update({ ...state, section: "files" });
  await settle();
  const places = () => main.querySelectorAll("small").map(text).filter(line => line.includes(" · "));
  assert.deepEqual(places().map(line => line.split(" · ")[0]), ["Personal", "Work › app"]);
  const filter = main.querySelector("input");
  filter.value = "work ›";
  filter.oninput();
  assert.equal(places().length, 1);
  await main.querySelectorAll("button").find(b => b.children.includes("Details")).onclick();
  for (const expected of [["undoSave", { id: "b", revisionId: "b-1", from: "app" }]]) {
    press(boxes.at(-1), "Undo save");
    stale = true;
    await press(boxes.at(-1), "Undo save");
    assert.deepEqual(sent.findLast(([method]) => method === "undoSave"), expected);
  }
  assert.match(note(), /newer version, so nothing was undone/);
});

// Catches a Space created for a move that is checked twice at once, moves past consequences or hides why it was refused.
test("a Space created in the chooser takes the thread once", async t => {
  let answer = () => ({ readers: ["Garage"], unavailable: [], preview: "p" });
  const { boxes, sent, settle, rows, note, choose, press } = await moving(t, (method, { spaceId, name }) => {
    if (method === "createSpace") return { id: "garage", name };
    if (method === "previewMove") return spaceId === "garage" ? answer() : { readers: [], unavailable: [], preview: "other" };
  });
  const create = async () => {
    choose();
    await settle();
    press(boxes.at(-1), "Create a Space");
    boxes.at(-1).querySelector("input").value = "Garage";
    sent.length = 0;
    await press(boxes.at(-1), "Create");
    await settle();
    return sent.filter(([, params]) => params.spaceId === "garage").map(([method]) => method);
  };
  assert.deepEqual(await create(), ["previewMove", "move"]);
  assert.deepEqual([note(), boxes.at(-1).open], ["Moved to “Garage”. Undo changes who can see it from now on, but not what has already been read.", false]);

  answer = () => ({ readers: ["Garage", "Work"], unavailable: [], preview: "p" });
  assert.deepEqual(await create(), ["previewMove"]);
  assert.deepEqual([rows().get("Garage").reach, boxes.at(-1).open], [["New access: Work"], true]);
  assert.equal(document.activeElement, rows().get("Garage").button);

  answer = () => refuse("Tet is offline.", 503);
  assert.deepEqual(await create(), ["previewMove"]);
  assert.deepEqual([rows().get("Garage").reach, rows().get("Garage").button.disabled, rows().get("Garage").more], [["Tet is offline."], true, "Try again"]);
});

// Catches a chooser or a move that outlives the access it began with, and one that its own redraw interrupts.
test("the view keeps a move only while the thread and its access stay the same", () => {
  const source = readFileSync(new URL("../client/view/app.js", import.meta.url), "utf8");
  const slice = source.slice(source.indexOf("function render(state) {"), source.indexOf("  document.title = "));
  const before = { mode: "thread", environmentId: "mac", threadId: "t", spaceId: "personal", accessRevision: 1, offline: false, readOnly: false };
  const kept = change => {
    const calls = [];
    runInNewContext(slice + "}\nrender(state);", { previous: before, state: { ...before, ...change }, main: {}, view: { currentDraft() {} }, clearAnswers() {}, clearFileTabs() {},
      conversation: () => ({}), replace: keep => calls.push(["replace", keep]), reset: () => calls.push(["reset"]), document: { querySelector: () => ({}) } });
    return calls;
  };
  assert.deepEqual(kept({ spaceId: "work" }), [["replace", true]]);
  assert.deepEqual(kept({}), []);
  for (const lost of [{ accessRevision: 2 }, { offline: true }, { readOnly: true }]) {
    assert.deepEqual(kept({ spaceId: "work", ...lost }), [["replace", false]]);
    assert.deepEqual(kept(lost), [["reset"]]);
  }
  assert.deepEqual(kept({ threadId: "other" }), [["replace", false]]);
});
