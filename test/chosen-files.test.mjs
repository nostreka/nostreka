// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { chosenDraft, fromSelected, splitChosen } from "../client/chosen-files.mjs";
import { addChosen } from "../client/view/integration.js";

const file = (collection, spaceId, more) => chosenDraft({ name: "a.pdf", spaceId, collection, itemId: "item", revisionId: "older", version: 1, ...more });

// Catches a chosen file that is uploaded again as a copy, or that leaves without the agent learning its version.
test("only a delivered version from the Space of the thread travels, the rest goes as a reference", () => {
  const delivered = file("delivery", "home"), elsewhere = file("delivery", "shed"), folder = file("folder", "home", { path: "Umowy/a.pdf" }), photo = { id: "p", name: "photo.png" };
  const { files, selected } = splitChosen([photo, delivered, elsewhere, folder], { canAttachRevision: true, spaceId: "home" });
  assert.deepEqual(files, [photo, delivered]);
  assert.deepEqual(selected.map(row => [row.name, row.space, row.revisionId, row.attached]),
    [["a.pdf", "home", "older", true], ["a.pdf", "shed", "older", false], ["Umowy/a.pdf", "home", "older", false]]);
  assert.deepEqual(splitChosen([delivered], { canAttachRevision: false, spaceId: "home" }).files, []);
  // A message that comes back to the draft brings them again.
  const back = fromSelected(selected);
  assert.deepEqual(splitChosen(back, { spaceId: "home" }).selected, selected.slice(1));
  assert.deepEqual(back.map(row => row.name), ["a.pdf", "a.pdf"]);
});

test("a version is in the draft once, and two versions of a file are two", () => {
  const first = file("delivery", "home");
  assert.equal(addChosen([first], [file("delivery", "home"), file("delivery", "home", { revisionId: "newer" })]).length, 2);
});
