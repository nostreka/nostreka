// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { collection, match, selection, series, sorted } from "../client/view/file-collection.js";

const entry = (path, itemId = path) => ({ kind: "file", name: path.split("/").at(-1), path, itemId, revisionId: "1", mtimeMs: 1, size: 1 });
const item = (id, spaceId, fileRef, more) => ({ id, spaceId, title: id, kind: "file", revisionId: "1", createdAt: "2026-12-30T10:00:00Z", versions: [], fileRef, ...more });

// Three sources can name the same file, and the library also reaches Spaces that this page is not about.
test("a file listed by several sources appears once and other Spaces stay out", () => {
  const files = collection({ space: { id: "home" }, projects: [{ id: "shed", name: "Shed" }],
    listing: { entries: [entry("plan.md"), { kind: "directory", name: "docs", path: "docs" }], nested: [entry("docs/lease.md")] },
    library: [item("plan.md", "home", { origin: "file", delivery: "unknown" }), item("gone.md", "home", { origin: "file", delivery: "unknown" }),
      item("offer", "home", { origin: "file", delivery: "confirmed" }), item("old proof", "home", { origin: "saved", delivery: "unknown" }),
      item("cost.md", "shed", { origin: "file", delivery: "unknown" }, { kind: "note" }), item("secret", "other"), item("note", "home", undefined, { kind: "note" })],
    documents: [{ spaceId: "shed", name: "cost.md", revisionId: "2", updatedAt: "2026-12-30T11:00:00Z" }, { spaceId: "home", name: "plan.md" }] });
  assert.deepEqual(files.map(file => [file.kind, file.path ?? file.name, file.project]), [["folder", "plan.md", undefined], ["folder", "docs/lease.md", undefined],
    ["saved", "offer", undefined], ["saved", "old proof", undefined], ["project", "cost.md", "Shed"]]);
  assert.equal(files.at(-1).revisionId, "2");
});

test("search covers paths, projects, earlier names and Polish letters typed without marks", () => {
  const file = { name: "Regały.md", path: "Budowa/Regały.md", versions: [{ name: "Spis farb.md" }] };
  assert.deepEqual(match(file, "REGALY budowa"), {});
  assert.deepEqual(match(file, "spis"), { before: "Spis farb.md" });
  assert.equal(match(file, "regały ogród"), undefined);
});

test("only a series of pictures from one day and folder folds", () => {
  const at = new Date(2026, 4, 12, 10).getTime();
  const shot = (n, folder = "site") => ({ key: folder + n, kind: "folder", spaceId: "s", name: n + ".jpg", path: folder + "/" + n + ".jpg", at });
  const files = [shot(1), shot(2), shot(3), shot(4, "other"), shot(5, "other")];
  const [group, ...rest] = series(files);
  assert.equal(group.files.length, 3);
  assert.equal(rest.length, 2);
  assert.equal(series(files, new Set([group.series])).length, 6);
});

test("sorting by date falls back to the name and a choice keeps its version", () => {
  const rows = [{ key: "b", name: "b", at: 1 }, { key: "a", name: "a", at: 1 }, { key: "c", name: "c", at: 2 }];
  assert.deepEqual(sorted(rows, "at", -1, (a, b) => a.localeCompare(b)).map(row => row.key), ["c", "b", "a"]);
  const chosen = selection(() => {});
  chosen.toggle({ key: "a", revisionId: "first" });
  chosen.keep(new Set(["a"]));
  assert.equal(chosen.files()[0].revisionId, "first");
  chosen.keep(new Set());
  assert.equal(chosen.size, 0);
});
