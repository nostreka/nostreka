// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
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
