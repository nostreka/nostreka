// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { againHelps, eachFile, moveFiles, reversed } from "../client/file-batch.mjs";
import { embeddedPreview } from "../client/photo-preview.mjs";

const failure = (status, message = "") => Object.assign(new Error(message), { status });
const row = name => ({ from: name, to: "Umowy/" + name, revisionId: "1" });
const states = results => results.map(({ from, state }) => from + " " + state);

// A folder on another computer. `faults` maps a path to what its next moves throw. A lost answer comes after the move.
function disk(names, faults = {}) {
  const files = new Map(names.map(name => [name, "1"])), moves = [];
  return { files, moves,
    async stat(path) {
      if (faults.offline) throw failure(503);
      if (!files.has(path)) throw failure(404);
      return { path, revisionId: files.get(path) };
    },
    async move(from, to, revisionId) {
      moves.push(from);
      const fault = faults[from]?.shift();
      if (fault && !fault.after) throw fault;
      if (!files.has(from)) throw failure(404);
      if (files.has(to)) throw failure(409, "Destination already exists.");
      if (revisionId !== undefined && files.get(from) !== revisionId) throw failure(409, "File changed on disk.");
      files.set(to, files.get(from));
      files.delete(from);
      if (fault) { faults.offline = fault.offline; throw fault; }
    } };
}

test("each file of a move ends with its own outcome and only the rest is tried again", async () => {
  const names = ["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg"];
  const home = disk([...names, "Umowy/b.jpg"], { "c.jpg": [failure(403)], "d.jpg": [failure(502)] });
  const first = await moveFiles(names.map(row), home);
  assert.deepEqual(states(first), ["a.jpg done", "b.jpg taken", "c.jpg refused", "d.jpg failed", "e.jpg done"]);
  home.moves.length = 0;
  const second = await moveFiles(first.filter(({ state }) => againHelps(state)), home);
  assert.deepEqual(states(second), ["c.jpg done", "d.jpg done"]);
  assert.deepEqual(home.moves, ["c.jpg", "d.jpg"]);
  assert.equal(home.files.has("b.jpg"), true);
});

test("a taken name gets a number only when asked", async () => {
  const home = disk(["Skan.v1.pdf", "Umowy/Skan.v1.pdf", "Umowy/Skan.v1 (2).pdf"]);
  const [result] = await moveFiles([row("Skan.v1.pdf")], { ...home, rename: true });
  assert.equal(result.to, "Umowy/Skan.v1 (3).pdf");
});

test("a move whose answer was lost is checked, and a broken connection leaves the rest alone", async () => {
  const lost = Object.assign(failure(502), { after: true });
  assert.deepEqual(states(await moveFiles([row("a"), row("b")], disk(["a", "b"], { a: [lost] }))), ["a done", "b done"]);
  const faults = { a: [Object.assign(failure(503), { after: true, offline: true })] }, home = disk(["a", "b"], faults);
  const first = await moveFiles([row("a"), row("b")], home);
  assert.deepEqual(states(first), ["a unsure", "b waiting"]);
  faults.offline = false;
  assert.deepEqual(states(await moveFiles(first, home)), ["a done", "b done"]);
});

test("a numbered name whose answer was lost is not mistaken for the file that has the plain one", async () => {
  const faults = {}, home = disk(["a.pdf", "Umowy/a.pdf"], faults), { move } = home;
  home.move = async (from, to, revisionId) => {
    await move(from, to, revisionId);
    if (faults.offline === undefined) { faults.offline = true; throw failure(503); }
  };
  const first = await moveFiles([row("a.pdf")], { ...home, rename: true });
  assert.deepEqual(first.map(({ state, to }) => [state, to]), [["unsure", "Umowy/a (2).pdf"]]);
  faults.offline = false;
  const [again] = await moveFiles(first, home);
  assert.deepEqual([again.state, again.to], ["done", "Umowy/a (2).pdf"]);
});

test("undo leaves a file that took the place of a moved one and brings the others back", async () => {
  const home = disk(["a", "b", "c"]), moved = await moveFiles([row("a"), row("b"), row("c")], home);
  home.files.set("Umowy/b", "somebody else's");
  assert.deepEqual(states(await moveFiles(reversed(moved), home)), ["Umowy/a done", "Umowy/b changed", "Umowy/c done"]);
  assert.deepEqual(Object.fromEntries(home.files), { a: "1", c: "1", "Umowy/b": "somebody else's" });
});

test("a lost answer does not take a different file at the destination for the moved one", async () => {
  // The answer is lost, and until somebody asks, another file takes the name.
  const home = disk(["a", "b"]), { move } = home;
  home.move = async (from, to, revisionId) => {
    await move(from, to, revisionId);
    if (from === "a") { home.files.set(to, "2"); throw failure(502); }
  };
  assert.deepEqual(states(await moveFiles([row("a"), row("b")], home)), ["a other", "b done"]);
  const [again] = await moveFiles([{ ...row("a"), state: "unsure" }], home);
  assert.equal(again.state, "other");
  assert.equal(againHelps(again.state), false);
});

test("stopping keeps what is done and a closed page ends the work", async () => {
  const stop = new AbortController();
  const results = await eachFile([{ from: "a" }, { from: "b" }], async () => { stop.abort(); }, { signal: stop.signal });
  assert.deepEqual(states(results), ["a done", "b waiting"]);
  await assert.rejects(eachFile([{}], async () => { throw new DOMException("", "AbortError"); }), { name: "AbortError" });
});

test("a photo gives its own small picture, turned like the photo", () => {
  const small = [0xff, 0xd8, 0xff, 0xdb, 1, 2, 3, 0xff, 0xd9];
  const photo = orientation => {
    const tiff = new DataView(new ArrayBuffer(56 + small.length));
    tiff.setUint16(0, 0x4949);
    for (const [at, value] of [[2, 42], [8, 1], [10, 0x0112], [12, 3], [18, orientation], [26, 2], [28, 0x0201], [30, 4], [40, 0x0202], [42, 4]]) tiff.setUint16(at, value, true);
    for (const [at, value] of [[4, 8], [14, 1], [22, 26], [32, 1], [36, 56], [44, 1], [48, small.length]]) tiff.setUint32(at, value, true);
    small.forEach((byte, i) => tiff.setUint8(56 + i, byte));
    const exif = [...Buffer.from("Exif\0\0"), ...new Uint8Array(tiff.buffer)];
    return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xe1, 0, exif.length + 2, ...exif, 0xff, 0xda, 0, 2]);
  };
  assert.deepEqual([...embeddedPreview(photo(1))], small);
  const turned = embeddedPreview(photo(6));
  assert.deepEqual([...turned.subarray(-7)], small.slice(2));
  assert.equal(turned[31], 6);
  assert.equal(embeddedPreview(photo(1).subarray(0, 60)), undefined);
  assert.equal(embeddedPreview(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), undefined);
});
