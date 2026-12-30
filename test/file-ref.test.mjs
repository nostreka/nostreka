// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { attachmentRef, readFileRef } from "../build/seszat/shared/file-ref.mjs";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createMemory } from "../build/seszat/tet/memory.mjs";

import examples from "./fixtures/file-ref-v1.json" with { type: "json" };

const example = examples[0];

test("v1 is optional and cannot smuggle a title or a different Space into an attachment", () => {
  for (const ref of examples) assert.deepEqual(readFileRef(ref), ref);
  const file = { id: "old", name: "template.pdf" };
  const legacy = attachmentRef("s1", file);
  assert.equal(legacy.fileRef.delivery, "unknown");
  for (const state of ["pending", "failed"]) {
    const waiting = attachmentRef("s1", { ...file, delivery: { state }, fileId: file.id, version: 1 });
    assert.equal(waiting.fileRef.delivery, state);
    assert.equal(waiting.fileRef.origin, "attachment");
  }
  assert.equal(legacy.fileRef.itemId, 'legacy:["s1","attachment","old"]');
  assert.notEqual(attachmentRef("s1", { ...file, id: "copy" }).fileRef.itemId, legacy.fileRef.itemId);
  for (const change of [{ version: 2 }, { projectId: "" }, { revisionId: "" }, { delivery: "saved" }, { spaceId: "private" }])
    assert.deepEqual(attachmentRef("s1", { ...file, fileRef: { ...example, ...change } }), legacy);
  assert.deepEqual(readFileRef({ ...example, title: "hidden" }), example);
  assert.equal(readFileRef({ ...example, projectId: "p" }).projectId, "p");
});

test("the packaged Seszat decoder accepts newer attachments without depending on the new fields", async () => {
  const resolve = createRequire(new URL("../build/seszat/package.json", import.meta.url)).resolve;
  const { ChatAttachment } = await import(resolve("@seszat/contracts"));
  const Schema = await import(resolve("effect/Schema"));
  const decode = Schema.decodeUnknownSync(ChatAttachment);
  const old = { type: "file", id: "original", name: "template.pdf", mimeType: "application/pdf", sizeBytes: 9 };
  assert.deepEqual(decode(old), old);
  const { fileRef, ...locator } = decode({ ...old, fileRef: example });
  assert.deepEqual(locator, old);
  if (fileRef) assert.deepEqual(fileRef, example);
});

test("old and new publications keep the old byte locator and the message revision", () => {
  const thread = { id: "local", modelSelection: { model: "test" } };
  const id = () => "local-" + crypto.randomUUID();
  const first = id() + "-html", last = id() + "-html", pdf = id() + "-pdf";
  const page = (attachmentId, title, version) => ({ htmlRender: { attachmentId, title, height: 100, version, fileId: first } });
  const outputs = [page(first, "Draft", 1), { publishedFile: { id: pdf, name: "A.pdf", mimeType: "application/pdf",
    sizeBytes: 9, fileRef: example } }, page(last, "Renamed", 2)];
  const turnItems = outputs.map((output, i) => ({ id: "m" + i, threadId: thread.id, type: "dynamic_tool",
    status: "completed", toolName: output.htmlRender ? "html_render" : "seszat_attachment_publish",
    updatedAt: "2026-01-01T00:00:00Z", output }));
  const { messages } = transcript({ thread, runs: [], runtimeRequests: [], messages: [], turnItems,
    visibleTurnItems: turnItems.map(item => ({ sourceThreadId: thread.id, sourceItemId: item.id, item })) }, "host");
  const [draft, file, renamed] = messages.map(message => message.files[0]);
  assert.equal(file.ref.fileId, pdf);
  assert.deepEqual(file.fileRef, example);
  assert.deepEqual(attachmentRef("s1", draft).fileRef,
    { ...example, itemId: "legacy:" + JSON.stringify(["s1", "html", first]), revisionId: first, currentRevisionId: last, origin: "html", delivery: "unknown" });
  assert.equal(renamed.fileId, draft.fileId);
  assert.equal(draft.ref.fileId, first);
});

test("only a confirmed source in this answer replaces a local link with its label", () => {
  const thread = { id: "local", modelSelection: { model: "test" } };
  const id = "local-" + crypto.randomUUID() + "-pdf";
  const code = "`[Code](/tmp/A.pdf)` and ``a ` [Code](/tmp/A.pdf)``\n```md\n[Example](/tmp/A.pdf)\n```\n";
  const text = code + "[Here](/tmp/A.pdf) [Other](/other/A.pdf) [Web](https://example.org/A.pdf)";
  const answer = (runId, state) => {
    const turnItems = [{ id: "tool", type: "dynamic_tool", status: "completed", toolName: "seszat_attachment_publish",
      runId: "one", output: { publishedFile: { id, fileId: id, version: 1, name: "A.pdf", mimeType: "application/pdf",
        sizeBytes: 9, fileRef: { ...example, delivery: "confirmed" }, sourcePath: "/tmp/A.pdf",
        delivery: { state, operationId: "operation-1" } } } },
      { id: "item", type: "assistant_message", status: "completed", messageId: "answer", text, runId }]
      .map(row => ({ ...row, threadId: thread.id, updatedAt: "2026-01-01T00:00:00Z" }));
    return transcript({ thread, runs: [], runtimeRequests: [], messages: [], turnItems,
      visibleTurnItems: turnItems.map(item => ({ sourceThreadId: thread.id, sourceItemId: item.id, item })) }, "host").messages;
  };
  const [file, response] = answer("one", "confirmed");
  assert.equal(file.files[0].version, 1);
  assert.equal(response.text, code + "Here [Other](/other/A.pdf) [Web](https://example.org/A.pdf)");
  assert.equal(answer("two", "confirmed")[1].text, text);
  assert.equal(answer("one", "pending")[1].text, text);
});

test("saved proof and search agree on the exact revision and hide inaccessible titles", async () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db), catalog = createCatalog(lib, new Map());
  const memory = createMemory({ lib, hosts: new Map() });
  const { id: space } = lib.createSpace({ name: "Private", visibleToOthers: false });
  const ref = { source: "chatgpt", environmentId: "home", threadId: "t1" };
  lib.importConversation({ ...ref, title: "Source", messages: ["receipt", "renamed"].map((name, i) => ({
    id: "m" + i, role: "user", author: "You", text: "Evidence", createdAt: new Date().toISOString(),
    files: [{ id: "f" + i, name: name + ".pdf", mime: "application/pdf", base64: "YQ==" }],
  })) }, { spaceId: space });
  const file = i => ({ ...ref, messageId: "m" + i, fileId: "f" + i });
  const first = lib.save(space, { fileRef: file(0) });
  const head = lib.save(space, { fileRef: file(1), id: first.id, baseRevisionId: first.revisionId });
  const old = await catalog.document(space, first.id, first.revisionId);
  assert.deepEqual(old.fileRef, { version: 1, itemId: first.id, spaceId: space, origin: "saved",
    revisionId: first.revisionId, currentRevisionId: head.revisionId, delivery: "unknown" });
  assert.deepEqual(lib.item(space, first.id, first.revisionId).fileRef, file(0));
  const search = reader => memory.search(reader, "receipt", { visibleThreads: [] });
  const hit = (await search(space)).hits.find(row => row.ref.source === "library");
  assert.deepEqual(hit.files[0].fileRef, old.fileRef);
  assert.equal(catalog.library(space).find(row => row.id === first.id).fileRef.revisionId, head.revisionId);
  await assert.rejects(catalog.document("personal", first.id, first.revisionId), { status: 404 });
  assert.deepEqual((await search("personal")).hits, []);
});

test("the last delivery of an item decides which message has an older version", async () => {
  const { canSave, currentVersion, olderVersion, withCurrentVersions } = await import("../client/view/file-links.js");
  const sent = (itemId, revisionId, currentRevisionId = revisionId, delivery = "confirmed") =>
    ({ id: revisionId, files: [{ id: revisionId, fileRef: { ...example, itemId, revisionId, currentRevisionId, delivery } }] });
  const plain = { id: "text" }, old = { id: "old", files: [{ id: "f", missing: true }] };
  const messages = withCurrentVersions([sent("a", "r1"), sent("b", "x1"), plain, old, sent("a", "r2"), sent("a", "r1", "r2")]);
  const files = messages.flatMap(message => message.files ?? []);
  assert.deepEqual(files.map(olderVersion), [true, false, false, false, true]);
  assert.equal(currentVersion(files[0], files).id, "r2");
  assert.equal(currentVersion(files[1], files), undefined);
  assert.equal(messages[2], plain);
  assert.equal(messages[3], old);
  // The newer version can be in a message that isn't loaded.
  const [far] = sent("a", "r1", "r9").files;
  assert.ok(olderVersion(far));
  assert.equal(currentVersion(far, [far]), undefined);
  assert.deepEqual(["unknown", "confirmed", "pending", "failed"].map(state => canSave(sent("a", "r", "r", state).files[0])),
    [true, true, false, false]);
});
