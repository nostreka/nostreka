// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { chosenDraft, fromSelected, splitChosen } from "../client/chosen-files.mjs";
import { addChosen, sees } from "../client/view/integration.js";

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

// Catches "All Spaces" that leaves some out and then says that nothing exists.
test("a search in all Spaces names those that the asking one cannot see, and only offers a retry that can help", async () => {
  const replies = { fileSearch: { items: [], nextOffset: null, gaps: [], incomplete: false }, messageFiles: { hits: [], partial: false, missed: [] } };
  const source = readFileSync(new URL("../client/view/file-finder.js", import.meta.url), "utf8").replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const { findFiles, gapText, unseenSpaces } = runInNewContext(source + "\n({ findFiles, gapText, unseenSpaces })",
    { sees, Intl, locale: "en", t: en => en, el() {}, request: async method => replies[method] });
  const space = (id, more) => ({ id, name: id, seesOthers: true, visibleToOthers: true, ...more });
  const spaces = [space("personal"), space("Hidden", { visibleToOthers: false }), space("Blind", { seesOthers: false }),
    space("Old", { visibleToOthers: false, archived: true }), space("Shed", { visibleToOthers: false, parentId: "Hidden" })];
  const text = async (from, scope = { kind: "all" }) => {
    const found = await findFiles({ query: "offer", scope }, { unseen: unseenSpaces(from, spaces) });
    return [found.incomplete, found.retry, gapText(found, id => id)];
  };
  const [incomplete, retry, said] = await text("personal");
  assert.deepEqual([incomplete, retry], [true, false]);
  assert.match(said, /can’t be seen from here: Hidden\. Open such a Space/);
  assert.match((await text("Blind"))[2], /from here: personal, Hidden\./);
  assert.deepEqual(await text("personal", { kind: "here" }), [false, false, ""]);
  replies.messageFiles = { hits: [], partial: true, missed: ["Draugr"] };
  const both = await text("personal");
  assert.equal(both[1], true);
  assert.match(both[2], /messages on Draugr.*from here: Hidden\./);
});
