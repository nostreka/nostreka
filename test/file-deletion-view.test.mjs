// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { deleteThread } from "../build/seszat/client/thread-delete.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { threadMenuCommand } from "../build/seszat/web/host.mjs";

globalThis.window = new EventTarget();
globalThis.document = { documentElement: { dataset: {} } };
const { corrections, mergeTargets } = await import("../client/view/file-versions.js");

const target = { environmentId: "laptop", threadId: "talk" };
function computers({ refuse, away } = {}) {
  const calls = [];
  return { calls, pool: { async dispatch({ command }) { calls.push(command); if (refuse) throw new Error("Busy."); } },
    app: { async deleteThreadFiles(params) { calls.push(params); if (away) throw new Error("Offline."); return { deleted: 1, kept: 1 }; } } };
}
const chosen = { files: [{ id: "f", revisionId: "r", spaceId: "personal" }], pending: [{ delivery: "d" }] };

test("deleting a thread keeps its files unless the person chose the reviewed ones", async () => {
  const kept = computers();
  assert.deepEqual(await deleteThread(kept.pool, kept.app, target), { deleted: 0, kept: 0 });
  assert.equal(kept.calls.length, 1);
  assert.equal("deleteFiles" in kept.calls[0], false);

  const both = computers();
  assert.deepEqual(await deleteThread(both.pool, both.app, { ...target, ...chosen }), { deleted: 1, kept: 1 });
  assert.equal(both.calls[0].deleteFiles, true);
  assert.deepEqual(both.calls[1], { ...target, ...chosen });
});

test("files stay when their thread could not be deleted, and the thread stays deleted when they could not", async () => {
  const busy = computers({ refuse: true });
  await assert.rejects(deleteThread(busy.pool, busy.app, { ...target, ...chosen }));
  assert.equal(busy.calls.length, 1);
  const away = computers({ away: true });
  assert.deepEqual(await deleteThread(away.pool, away.app, { ...target, ...chosen }), { failed: true });
});

test("the files are confirmed when the computer reports the thread as gone before the home answers", async t => {
  const host = { environmentId: "laptop", name: "Laptop", ready: true, generation: 1, projects: [], controller: new AbortController(),
    threads: new Map([["talk", { id: "talk", title: "Talk" }]]), config: { environment: { capabilities: {} }, providers: [], settings: {} } };
  const asked = Promise.withResolvers(), answer = Promise.withResolvers();
  const app = workspace({ hosts: new Map([["laptop", host]]), emit() {} });
  t.after(() => app.dispose());
  app.setHome({ remote: true, request({ method }, signal) {
    return new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
      if (method !== "deleteThreadFiles") return;
      asked.resolve();
      void answer.promise.then(resolve);
    });
  } });
  const result = deleteThread({ async dispatch() {} }, app, { ...target, ...chosen });
  await asked.promise;
  host.threads.delete("talk");
  app.changed(host, [], ["talk"]);
  answer.resolve({ status: 200, data: { value: { deleted: 2, kept: 0 } } });
  assert.deepEqual(await result, { deleted: 2, kept: 0 });
});

test("the web deletes only an idle thread of the owner, also from the archive", () => {
  const row = { id: "talk" };
  const host = { environmentId: "laptop", ready: true, threads: new Map([["talk", row]]), threadMenu: { operate: true } };
  const command = state => threadMenuCommand(host, { mode: "thread", ...target, ...state }, { action: "delete" });
  assert.equal(command().type, "thread.delete");
  row.archivedAt = "now";
  assert.equal(command().type, "thread.delete");
  assert.throws(() => command({ readOnly: true }));
  delete row.archivedAt;
  row.activeRunId = "run";
  assert.throws(() => command());
  delete row.activeRunId;
  row.recipient = true;
  assert.throws(() => command());
});

test("a correction asked again after a lost answer keeps its ID, a new decision gets another", async () => {
  const ids = [];
  let status = 502;
  const correct = corrections(async (_, { operationId }) => { ids.push(operationId); if (status) throw Object.assign(new Error("No."), { status }); });
  const ask = () => correct("separateFile", { id: "f", revisionId: "r" }).catch(() => {});
  await ask();
  status = 409;
  await ask();
  status = 0;
  await ask();
  await ask();
  assert.equal(ids[0], ids[1]);
  assert.equal(new Set(ids).size, 3);
});

test("only delivered files with the same readers can be combined", () => {
  const file = (id, spaceId, delivery = "confirmed") => ({ key: "saved:" + id, kind: "saved", spaceId, item: { id, fileRef: { delivery } } });
  const own = file("a", "personal");
  const files = [own, file("b", "personal"), file("c", "secret"), file("d", "personal", "unknown"), { key: "folder:x", kind: "folder", spaceId: "personal" }];
  assert.deepEqual(mergeTargets(own, files).map(row => row.key), ["saved:b"]);
});

test("the desktop checks the thread again before deleting and never claims to know about files it cannot confirm", async () => {
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/Nostreka.sys.mjs", import.meta.url), "utf8");
  const thread = { id: "talk", title: "Shelves" }, view = { threadId: "talk" }, log = [];
  const owner = { ready: true, environmentId: "laptop", threads: new Map([["talk", thread]]), threadMenu: { operate: true } };
  let answer = { deleted: 1, kept: 0 };
  const run = runInNewContext(source.match(/^function tiedToChat\([\s\S]*?^}/m)[0] + source.match(/^async function deleteThread\([\s\S]*?^}/m)[0] + "\ndeleteThread", {
    catalog: { continuationsFollow: true }, ownerOf: () => owner, isContactThread: () => false, busy: row => !!row.activeRunId, closing: new Set(), t: en => en,
    broker: async (method, params) => { log.push([method, params.files.length]); return answer; }, closeSettled: () => log.push("closed"),
    Services: { prompt: { alert: (_, title, text) => log.push(text) } } });
  const remove = () => run({ win: {}, view }, { files: [{}], pending: [] });
  thread.activeRunId = "run";
  await assert.rejects(remove());
  assert.deepEqual(log, []);
  delete thread.activeRunId;
  await remove();
  assert.deepEqual(log.splice(0), [["deleteThread", 1], "closed"]);
  answer = { failed: true };
  await remove();
  assert.match(log[2], /Couldn’t confirm/);
});
