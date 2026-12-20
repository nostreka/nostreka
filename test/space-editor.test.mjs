// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { forgetFileDrafts, readDraft, saveShortcut, warnBeforeLeaving, writeDraft } from "../client/view/space-edit-session.js";

// Holding Save through a 409 or pressing it again in Compare must never authorize an overwrite.
test("the save shortcut consumes repeats and requires explicit conflict resolution", () => {
  for (const modifier of ["ctrlKey", "metaKey"]) {
    let consumed = 0;
    const key = { [modifier]: true, key: "s", preventDefault() { consumed++; } };
    assert.equal(saveShortcut(key, false), true);
    assert.equal(saveShortcut({ ...key, repeat: true }, false), false);
    assert.equal(saveShortcut({ ...key, repeat: true }, true), false);
    assert.equal(saveShortcut(key, true), false);
    assert.equal(consumed, 4);
  }
});

// Remounting a tab with unavailable draft storage must retain its latest edits until discard, save or revocation.
test("temporary file drafts survive remounts and stay scoped to the open grant", async t => {
  t.after(() => forgetFileDrafts());
  const unavailable = async () => { throw new Error("Temporary device"); };
  const value = { text: "latest", baseRevisionId: "original", updatedAt: 1 };
  const first = Promise.withResolvers();
  const pending = writeDraft("a", "one", { ...value, text: "first" }, () => first.promise);
  await assert.rejects(writeDraft("a", "one", value, unavailable));
  first.resolve();
  await pending;
  assert.deepEqual(await readDraft("a", unavailable), { value, temporary: true });
  assert.equal((await readDraft("b", unavailable)).value, undefined);
  let warned = false;
  warnBeforeLeaving({ preventDefault() { warned = true; } });
  assert.ok(warned);
  await assert.rejects(writeDraft("b", "two", value, unavailable));
  forgetFileDrafts("one");
  assert.equal((await readDraft("a", unavailable)).value, undefined);
  assert.equal((await readDraft("b", unavailable)).value, value);
  await assert.rejects(writeDraft("b", "two", null, unavailable));
  assert.equal((await readDraft("b", () => value)).value, null);
  warnBeforeLeaving({ preventDefault() { assert.fail("Discarded draft still prompts"); } });
  await writeDraft("b", "two", null, async () => {});
  assert.deepEqual(await readDraft("b", () => null), { value: null, temporary: false });
});

async function draftStore() {
  const source = readFileSync(new URL("../web/page/profile.js", import.meta.url), "utf8");
  const records = new Map(), committedSizes = [];
  const fileDraft = runInNewContext(source.replaceAll("export ", "") + "\naccess = transaction; fileDraft",
    { crypto, navigator, TextEncoder, TextDecoder, transaction(action) {
      const result = action({
        get: key => records.get(key), put: (row, key) => records.set(key, row), delete: key => records.delete(key),
      });
      committedSizes.push(records.size);
      return result;
    } });
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const draft = (tab, value) => fileDraft(key, "scope", "same.txt", value, { tab });
  return { draft, fileDraft, key, records, committedSizes };
}

// Concurrent opens used to restore the same legacy edits into both tabs.
test("only one tab claims a shared legacy draft without committing a duplicate or expiring it", async () => {
  const { draft, records, committedSizes } = await draftStore();
  await draft(undefined, { text: "legacy" });
  const claims = await Promise.all([draft("A"), draft("B")]);
  assert.deepEqual(claims.map(row => row?.text).sort(), ["legacy", undefined]);
  // A crash between separate commits could leave both the old and new copies claimable.
  assert.ok(committedSizes.every(size => size === 1));
  const [record] = records.values();
  assert.equal(record.expires, undefined);
});

// Saving in one tab must not discard the other tab's text or its original conflict base on reload.
test("file drafts remain independent across tabs", async () => {
  const { draft, fileDraft, key } = await draftStore();
  const resume = await draft("A", { text: "mine", baseRevisionId: "v1" });
  await draft("B", { text: "theirs", baseRevisionId: "v1" });
  await draft("B", null);
  assert.equal(await draft("B"), null);
  assert.equal((await fileDraft(key, "scope", null, undefined, { resume })).path, "same.txt");
  const restored = await draft("A");
  assert.equal(restored.text, "mine");
  assert.equal(restored.baseRevisionId, "v1");
});
