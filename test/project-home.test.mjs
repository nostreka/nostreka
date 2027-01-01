// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { spaceActivity } from "../client/view/integration.js";
import { groupProjects, nearSpaces } from "../client/view/project-list.js";

// Catches a project without tasks sinking among the quiet ones, and one of dozens that cannot be found by its Polish name.
test("projects are found by use, pin and name, with no tasks at all", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: "p" + i, name: "Sprawa " + i, activityAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
  const projects = [...many, { id: "shed", name: "Budowa wiaty", description: "Żółte deski", activityAt: "2025-06-01T00:00:00Z" },
    { id: "pin", name: "Dom", pinned: true }, { id: "old", name: "Stara łódź", archived: true }];
  const { pinned, recent, all, archived } = groupProjects(projects, { talked: { shed: Date.UTC(2026, 11, 1) } });
  assert.deepEqual([pinned.map(p => p.id), recent[0].id, recent.length, all.length, archived.map(p => p.id)], [["pin"], "shed", 5, 42, ["old"]]);
  assert.deepEqual(groupProjects(projects, { query: "zolte wiat" }).found.map(p => p.id), ["shed"]);
  assert.deepEqual(groupProjects(projects, { query: "LODZ" }).found.map(p => [p.id, p.archived]), [["old", true]]);
});

test("a long row of Spaces keeps the pinned ones and the one on screen", () => {
  const spaces = Array.from({ length: 12 }, (_, i) => ({ id: "s" + i }));
  assert.equal(nearSpaces(spaces.slice(0, 7), "s1").length, 7);
  assert.deepEqual(nearSpaces(spaces, "s11").map(s => s.id), ["s0", "s1", "s2", "s3", "s4", "s5", "s11"]);
  assert.deepEqual(nearSpaces(spaces.map(s => ({ ...s, pinned: s.id === "s9" })), "s2").map(s => s.id), ["s0", "s1", "s2", "s3", "s4", "s9"]);
});

test("a project lists its own open and closed threads and never those of its Space", () => {
  const spaces = [{ id: "personal" }, { id: "shed", parentId: "personal", name: "Wiata" }];
  const row = (threadId, more) => ({ environmentId: "pc", threadId, title: threadId, spaceId: "personal", date: "2026-06-01T10:00:00Z", ...more });
  const rows = [row("open", { projectId: "shed" }), row("done", { projectId: "shed", settled: true }), row("filed", { projectId: "shed", archived: true, date: "2026-07-01T10:00:00Z" }),
    row("other"), row("tet works", { projectId: "shed", hiddenHelper: true, running: true }), row("tet done", { projectId: "shed", hiddenHelper: true, settled: true, date: "2026-08-01T10:00:00Z" }),
    row("caretaker", { projectId: "shed", hiddenHelper: "caretaker", settled: true, date: "2026-09-01T10:00:00Z" }), { environmentId: "pc", originRef: { threadId: "chat" }, title: "chat", date: "2026-05-01T10:00:00Z", spaceId: "personal", projectId: "shed", archived: true }];
  const page = spaceActivity("shed", spaces, rows);
  assert.deepEqual([page.threads.map(t => t.threadId), page.closed.map(t => t.title)], [["open", "tet works"], ["tet done", "filed", "done", "chat"]]);
  const space = spaceActivity("personal", spaces, rows);
  assert.deepEqual(space.talked, { shed: Date.parse("2026-08-01T10:00:00Z") });
  // The Space itself leaves Tet's work to Tet, as before.
  assert.deepEqual(space.threads.map(t => t.threadId).sort(), ["open", "other"]);
});

test("the home keeps pins and the time of creation, and an older home's rows stay as they were", () => {
  const db = new DatabaseSync(":memory:");
  const plain = createLibrary(db);
  assert.equal("pinned" in plain.space("personal"), false);
  assert.throws(() => plain.updateSpace("personal", { pinned: true }), { status: 503 });
  const lib = createLibrary(db, ref => ref, { projects: true });
  const { id } = lib.createProject({ name: "Wiata" });
  assert.ok(Date.now() - Date.parse(lib.projectActivity().get(id)) < 5000);
  lib.updateSpace(id, { pinned: true, pinnedFiles: ["b", "a", "b"] });
  const again = createLibrary(db, ref => ref, { projects: true });
  assert.deepEqual([again.space(id).pinned, again.space(id).pinnedFiles], [true, ["b", "a"]]);
  again.updateSpace(id, { pinned: false, pinnedFiles: [] });
  assert.deepEqual(["pinned", "pinnedFiles", "pinnedAt", "createdAt"].filter(key => key in again.space(id)), []);
  assert.throws(() => again.updateSpace("personal", { pinnedFiles: ["a"] }), { status: 400 });
});

test("Tet creates a project in a Space, and an agent in it learns what the project is and which files matter", { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-project-home-"));
  const home = createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", storageDir: dir, projects: true, libraryOptions: { defaultsDir: null },
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "none" } }] }, () => {});
  t.after(async () => { await home.close(); rmSync(dir, { recursive: true, force: true }); });
  const own = (method, params) => home.call(method, "personal", params, t.signal, true);
  await own("agentEditSpace", { space: null, name: "Budowa wiaty", description: "Wiata na drewno", moveTo: "Personal" });
  await assert.rejects(own("agentEditSpace", { space: null, name: "budowa wiaty", moveTo: "Personal" }), { status: 409 });
  const project = (await own("catalog", {})).spaces.find(row => row.name === "Budowa wiaty");
  assert.deepEqual([project.parentId, typeof project.activityAt], ["personal", "string"]);
  await own("editSpace", { id: project.id, pinnedFiles: ["offer"] });
  const { threadId } = await own("reserve", { environmentId: "paired", projectId: project.id });
  const other = await own("reserve", { environmentId: "paired" });
  const ask = id => own("agentLookupContext", { environmentId: "paired", threadId: id });
  assert.deepEqual((await ask(threadId)).project, { id: project.id, name: "Budowa wiaty", description: "Wiata na drewno",
    statusDocument: { space: project.id, name: "status.md" }, importantFiles: [{ space: project.id, itemId: "offer" }] });
  assert.equal((await ask(other.threadId)).project, undefined);
});

// An imported chat has no message to resolve, so it opens as a conversation, and only from the Space that holds it.
test("the desktop opens an imported chat of a project", async () => {
  const ref = { source: "chatgpt", environmentId: "import", threadId: "chat" }, opened = [];
  const spaces = { personal: {}, shed: { parentId: "personal" }, other: {} };
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const handle = runInNewContext("(" + source.match(/^async function handle\([\s\S]*?^}/m)[0] + ")", {
    valid: () => true, panels: new Map(), ownerOf: () => ({}), spaceOf: view => view.spaceId, listedSpace: id => spaces[id], holder: id => spaces[id]?.parentId ?? id,
    catalog: { history: [{ ref, spaceId: "personal", projectId: "shed" }] }, openReference: async (_, target) => { opened.push(target); } });
  const ask = spaceId => handle({ win: {}, view: { mode: "space", spaceId } }, "openListedThread", { originRef: ref });
  await ask("shed");
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [{ ref, spaceId: "personal" }]);
  await assert.rejects(ask("other"), /Thread unavailable/);
});
