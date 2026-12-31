// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { createFrictionReports } from "../build/seszat/tet/friction-reports.mjs";

const main = new URL("../build/seszat/tet/main.mjs", import.meta.url).pathname;

function engine() {
  return `import { registerHooks } from "node:module";
    const source = ${JSON.stringify(`
      import { readFileSync, appendFileSync } from "node:fs";
      export function createSeszatClient({ expectedEnvironmentId: environmentId }) {
        const state = { phase: "connected", environmentId, generation: 1,
          serverConfig: { environment: { capabilities: {} }, providers: [], settings: {} } };
        return { async connect() {}, async reconnect() {}, async close() {}, async getState() { return state; },
          async *subscribeState(signal) { yield state; await new Promise(resolve => signal.addEventListener("abort", resolve)); },
          async rpc(method, params) {
            if (process.env.TEST_RPC_LOG) appendFileSync(process.env.TEST_RPC_LOG, JSON.stringify({ environmentId, method, params }) + "\\n");
            throw new Error("Unexpected Seszat RPC in friction-reports test: " + method);
          },
          threads: {
            async list() {
              const time = at => at && { toJSON: () => at };
              const rows = JSON.parse(readFileSync(process.env.TEST_THREADS, "utf8"))[environmentId];
              if (rows === null) throw new Error("Thread list temporarily unavailable");
              return rows.map(row => ({ ...row, createdAt: time(row.createdAt), updatedAt: time(row.updatedAt) }));
            },
            async getSnapshot(id) {
              const row = JSON.parse(readFileSync(process.env.TEST_THREADS, "utf8"))[environmentId].find(t => t.id === id) ?? { id };
              return { projection: { thread: row, messages: [], runs: [], turnItems: [] } };
            },
            async *subscribeList() {},
            async *subscribe() {}
          }
        };
      }`)};
    registerHooks({ resolve: (name, context, next) => name === "@seszat/sdk" && context.parentURL.endsWith("/shared/seszat.mjs")
      ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true } : next(name, context) });`;
}

async function startHome(t, existing = null) {
  const root = existing?.root ?? mkdtempSync(join(tmpdir(), "nostreka-friction-"));
  const dir = join(root, "tet");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const threads = existing?.threads ?? { home: [], laptop: [] };
  const threadsFile = join(root, "threads.json");
  const rpcLog = join(root, "rpc.log");
  const list = () => writeFileSync(threadsFile, JSON.stringify(threads));
  list();
  const key = existing?.key ?? randomBytes(32).toString("base64url");
  const socket = join(dir, "tet.sock");
  if (!existing) {
    const host = environmentId => ({
      environmentId,
      name: environmentId,
      url: "http://127.0.0.1:1",
      auth: { type: "bearer", token: randomBytes(32).toString("base64url") },
    });
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      owner: "local:home",
      homeEnvironmentId: "home",
      socket,
      devices: [key],
      hosts: [host("home"), host("laptop")],
    }), { mode: 0o600 });
  }
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(engine()), main, join(dir, "config.json")], {
    env: { PATH: process.env.PATH, HOME: root, NOSTREKA_HOME: root, TEST_THREADS: threadsFile, TEST_RPC_LOG: rpcLog },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", data => { errors += data; });
  const stopChild = async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("exit", resolve));
    }
  };
  t.after(async () => {
    await stopChild();
    if (!existing) rmSync(root, { recursive: true, force: true });
  });
  const descriptor = join(dir, "tasks-local.json");
  while (!existsSync(descriptor)) {
    assert.equal(child.exitCode, null, errors);
    await delay(20);
  }
  const call = (method, params = {}, spaceId = "personal") => new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath: socket,
      path: "/call",
      method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    }, async res => {
      const { value, error } = JSON.parse(Buffer.concat(await res.toArray()));
      if (error) reject(Object.assign(new Error(`${method}: ${error}`), { status: res.statusCode }));
      else resolve(value);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ method, spaceId, params }));
  });
  const { url: tasksUrl, token: tasksToken } = JSON.parse(readFileSync(descriptor, "utf8"));
  const tasksApi = async (method, path, body, threadId) => {
    const res = await fetch(tasksUrl + path, {
      method,
      headers: {
        ...(threadId && { "x-seszat-thread-id": threadId }),
        authorization: "Bearer " + tasksToken,
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, data: await res.json() };
  };
  return { root, dir, key, threads, list, call, tasksApi, stopChild, rpcLog };
}

test("context follows the verified parent across hosts, never an unknown or foreign thread", { timeout: 30000 }, async t => {
  const home = await startHome(t);
  const space = await home.call("createSpace", { name: "Garden" });
  const { threadId } = await home.call("reserve", { environmentId: "home" }, space.id);
  const parent = { environmentId: "home", threadId };
  home.threads.home.push({ id: threadId, title: "Parent" });
  home.threads.laptop.push({ id: "child", delegatedFrom: parent },
    { id: "unknown", delegatedFrom: { ...parent, threadId: "missing" } },
    { id: "foreign", ownerSubject: "someone-else", delegatedFrom: parent });
  home.list();
  await home.call("spaceFilesWrite", { path: "decisions.md", text: "**Garden rule.** Open at noon.", baseRevisionId: null }, space.id);
  const read = id => home.call("agentLookupContext", { environmentId: "laptop", threadId: id, parentThreadId: threadId });
  const result = await read("child");
  assert.equal(result.index.sources[0].space, space.id);
  assert.equal(result.index.sources[0].entries[0].title, "Garden rule");
  for (const id of ["foreign", "unknown"]) assert.deepEqual(await read(id), { status: "unavailable", partial: true });
});

test("only the owner's verified main thread gets Personal without an assignment", { timeout: 30000 }, async t => {
  const home = await startHome(t);
  const garden = await home.call("createSpace", { name: "Garden", visibleToOthers: true });
  const hidden = await home.call("createSpace", { name: "Case", visibleToOthers: false });
  const assigned = await home.call("reserve", { environmentId: "laptop" }, garden.id);
  const plain = { environmentId: "laptop", threadId: "plain" };
  home.threads.laptop.push({ id: "plain" }, { id: assigned.threadId },
    { id: "delegate", delegatedFrom: plain },
    { id: "assigned-delegate", delegatedFrom: { environmentId: "laptop", threadId: assigned.threadId } },
    { id: "foreign", ownerSubject: "someone-else" });
  home.list();
  await home.call("spaceFilesWrite", { path: "decisions.md", text: "**Garden rule.** Open at noon.", baseRevisionId: null }, garden.id);
  await home.call("spaceFilesWrite", { path: "decisions.md", text: "**Case rule.** Keep quiet.", baseRevisionId: null }, hidden.id);
  const params = threadId => ({ environmentId: "laptop", threadId, parentThreadId: assigned.threadId });
  const access = threadId => home.call("agentContextAccess", params(threadId));
  const lookup = (threadId, scope) => home.call("agentLookupContext", { ...params(threadId), scope });
  const unavailable = { status: "unavailable", partial: true };

  const first = await access("plain");
  assert.deepEqual(Object.keys(first).sort(), ["owner", "spaces"]);
  assert.match(first.owner, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.spaces, ["personal", garden.id].sort());
  assert.deepEqual(await access("plain"), first);
  assert.equal((await lookup("plain", { space: garden.id })).index.sources[0].entries[0].title, "Garden rule");
  assert.deepEqual(await lookup("plain", { space: hidden.id }), unavailable);

  for (const id of [assigned.threadId, "assigned-delegate"]) {
    const { owner, spaces } = await access(id);
    assert.equal(owner, first.owner);
    assert.ok(spaces.includes(garden.id) && !spaces.includes(hidden.id));
    assert.equal((await lookup(id)).index.sources[0].space, garden.id);
  }
  for (const id of ["delegate", "foreign", "unknown"]) {
    assert.deepEqual(await access(id), { owner: first.owner, spaces: [] });
    assert.deepEqual(await lookup(id), unavailable);
  }
});

test("an unavailable thread list defers the access comparison for both a root and a remote delegate", { timeout: 30000 }, async t => {
  let home = await startHome(t);
  const garden = await home.call("createSpace", { name: "Garden" });
  const { threadId } = await home.call("reserve", { environmentId: "laptop" });
  const plain = { environmentId: "laptop", threadId: "plain" };
  const child = { environmentId: "home", threadId: "child" };
  const laptop = [{ id: plain.threadId }, { id: threadId }, { id: "removed", deletedAt: "2026-01-01T00:00:00Z" }];
  home.threads.laptop = laptop;
  home.threads.home.push({ id: child.threadId, delegatedFrom: { environmentId: "laptop", threadId } });
  home.list();
  const access = ref => home.call("agentContextAccess", ref);
  const before = await access(plain);
  assert.ok(before.spaces.includes(garden.id));
  assert.deepEqual(await access(child), before);
  // Restart without the cached lists. The laptop reader fails while the home remains reachable.
  await home.stopChild();
  home.threads.laptop = null;
  home = await startHome(t, home);
  for (const ref of [plain, child]) {
    await assert.rejects(access(ref), { status: 503 });
    assert.deepEqual(await home.call("agentLookupContext", ref), { status: "unavailable", partial: true });
  }
  home.threads.laptop = laptop;
  home.list();
  for (const ref of [plain, child]) assert.deepEqual(await access(ref), before);
  assert.deepEqual((await access({ environmentId: "laptop", threadId: "removed" })).spaces, []);
  await home.call("editSpace", { id: garden.id, visibleToOthers: false });
  for (const ref of [plain, child]) assert.deepEqual((await access(ref)).spaces, ["personal"]);
});

// Catches a switch that a delegate, a restart, a move to another computer or an unreachable parent gets around.
test("a conversation without lookup keeps it off for its delegates, across a restart and on another computer", { timeout: 30000 }, async t => {
  let home = await startHome(t);
  const garden = await home.call("createSpace", { name: "Garden" });
  const { threadId } = await home.call("reserve", { environmentId: "home" }, garden.id);
  const { threadId: other } = await home.call("reserve", { environmentId: "home" }, garden.id);
  const main = { environmentId: "home", threadId }, child = { environmentId: "laptop", threadId: "child" };
  home.threads.home.push({ id: threadId }, { id: other });
  home.threads.laptop.push({ id: child.threadId, delegatedFrom: main });
  home.list();
  await home.call("spaceFilesWrite", { path: "decisions.md", text: "**Garden rule.** Open at noon.", baseRevisionId: null }, garden.id);
  await home.call("spaceFilesWrite", { path: "gate.md", text: "# Gate\n\nUse the north entrance.", baseRevisionId: null }, garden.id);
  const read = (ref, args = {}) => home.call("agentLookupContext", { ...ref, query: "garden", ...args });
  const states = async () => Promise.all([main, child, { environmentId: "home", threadId: other }].map(async ref => (await read(ref)).status));
  assert.deepEqual(await states(), ["ok", "ok", "ok"]);
  const access = await home.call("agentContextAccess", child);

  // Asking for a subagent switches the thread that it works for.
  await home.call("conversationLookup", { ref: child, off: true });
  assert.deepEqual((await home.call("catalog", {})).lookupOff, { tet: false, threads: [main] });
  assert.deepEqual(await states(), ["off", "off", "ok"]);
  assert.deepEqual(await home.call("agentContextAccess", child), access);
  for (const args of [{ query: undefined }, { query: undefined, ids: ["any"] }, { scope: { documents: [{ space: garden.id, name: "gate.md" }] } }])
    assert.equal((await read(main, args)).status, "off");
  // A document that the person names is still there, without anything beside it.
  const named = await read(child, { query: undefined, scope: { documents: [{ space: garden.id, name: "gate.md" }] } });
  assert.equal(named.status, "ok");
  assert.equal(named.index.sources, undefined);
  assert.deepEqual([named.decisions, named.descriptions.map(row => row.text)], [[], ["# Gate\n\nUse the north entrance."]]);

  await home.stopChild();
  const list = home.threads.home;
  home.threads.home = null;
  home = await startHome(t, home);
  // The parent may have it off, and nobody can tell now.
  assert.notEqual((await read(child)).status, "ok");
  home.threads.home = list;
  home.list();
  assert.deepEqual(await states(), ["off", "off", "ok"]);

  const moved = await home.call("reserve", { environmentId: "laptop", handoffFrom: main }, garden.id);
  home.threads.laptop.push({ id: moved.threadId });
  home.list();
  assert.equal((await read({ environmentId: "laptop", threadId: moved.threadId })).status, "off");
  await home.call("conversationLookup", { ref: main, off: false });
  assert.equal((await read({ environmentId: "laptop", threadId: moved.threadId })).status, "ok");
  assert.deepEqual(await states(), ["ok", "ok", "ok"]);
});

test("persists friction reports without Tasks/caretaker, survives restart, distinguishes retry/resumption/independent, and deletes cleanly", { timeout: 60_000 }, async t => {
  let home = await startHome(t);
  const ops = await home.call("createSpace", { name: "Ops" });
  const { threadId: t1 } = await home.call("reserve", { environmentId: "home" }, ops.id);
  const { threadId: t2 } = await home.call("reserve", { environmentId: "home" }, ops.id);
  const sub1 = "sub-" + t1;
  const remoteSub1 = "remote-sub-" + t1;
  home.threads.home.push(
    { id: t1, title: "Thread 1" },
    { id: sub1, title: "Subagent 1", lineage: { relationshipToParent: "subagent", parentThreadId: t1 } },
    { id: t2, title: "Thread 2" },
  );
  home.threads.laptop.push(
    { id: remoteSub1, title: "Remote subagent 1", delegatedFrom: { environmentId: "home", threadId: t1 } },
  );
  home.list();

  // Reject oversized text and unexpected conversation/transcript blobs.
  await assert.rejects(
    home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: t1,
      symptom: "x".repeat(301),
      impact: "Krótki skutek",
    }, "personal"),
    err => err.status === 400,
  );
  await assert.rejects(
    home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: t1,
      symptom: "Krótki objaw",
      impact: "Krótki skutek",
      messages: ["full conversation must not be accepted"],
    }, "personal"),
    err => err.status === 400,
  );

  // 1. Record without any Tasks project or caretaker enabled.
  const first = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t1,
    requestId: "req-lost-reply-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Agent musiał ręcznie szukać aktualnego pliku",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(first.deduplication, "new");
  assert.equal(first.spaceId, ops.id);
  assert.equal(first.seenCount, 1);
  assert.equal(first.task, null);

  // 2. Retry after a lost response (exact same requestId + payload) -> retry, no new row or count increment.
  const retry = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t1,
    requestId: "req-lost-reply-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Agent musiał ręcznie szukać aktualnego pliku",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(retry.deduplication, "retry");
  assert.equal(retry.id, first.id);
  assert.equal(retry.seenCount, 1);

  // Reusing the same requestId for a different payload fails with 409.
  await assert.rejects(
    home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: t1,
      requestId: "req-lost-reply-1",
      symptom: "Inny problem",
      impact: "Inny skutek",
    }, "personal"),
    err => err.status === 409,
  );

  // 3. Resumption of the same work (subagent of t1 with a new requestId) -> resumed, group count stays 1.
  const resumed = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: sub1,
    parentThreadId: t1,
    requestId: "req-resumed-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Subagent też trafił na stary link",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(resumed.deduplication, "resumed");
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.seenCount, 2);

  // Retry of the resumption stays idempotent (seenCount stays 2).
  const resumedRetry = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: sub1,
    parentThreadId: t1,
    requestId: "req-resumed-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Subagent też trafił na stary link",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(resumedRetry.deduplication, "retry");
  assert.equal(resumedRetry.seenCount, 2);

  // 3b. Cross-host delegation (laptop thread delegatedFrom home thread t1, no task) counts as resumed work.
  const crossHostResumed = await home.call("recordFrictionReport", {
    environmentId: "laptop",
    threadId: remoteSub1,
    requestId: "req-remote-resumed-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Zdalny subagent też trafił na stary link",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(crossHostResumed.deduplication, "resumed");
  assert.equal(crossHostResumed.id, first.id);
  assert.equal(crossHostResumed.seenCount, 3);

  // 4. Independent observation from another thread (same obvious repeat modulo case/diacritics/punctuation).
  const second = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    requestId: "req-independent-2",
    symptom: "  stary odsylacz do procedury odtwarzania! ",
    impact: "Stracony czas na szukanie procedury",
    location: "/Runbooks/Backup.md/",
  }, "personal");
  assert.equal(second.deduplication, "new");
  assert.notEqual(second.id, first.id);
  assert.equal(second.groupId, first.groupId);

  // 5. Different problem in the SAME file stays distinguishable (separate group).
  const different = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    symptom: "Brak kroku weryfikacji sumy kontrolnej",
    impact: "Nie wiadomo czy kopia jest kompletna",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(different.deduplication, "new");
  assert.notEqual(different.groupId, first.groupId);

  // 5b. Meaningful operators (< vs >) in the same file & same thread stay distinct (never merged by resumed).
  const opLt = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    symptom: "Błąd dla x < 0",
    impact: "Zwraca NaN dla ujemnych",
    location: "math.mjs",
  }, "personal");
  const opGt = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    symptom: "Błąd dla x > 0",
    impact: "Przepełnienie dla dodatnich",
    location: "math.mjs",
  }, "personal");
  assert.equal(opLt.deduplication, "new");
  assert.equal(opGt.deduplication, "new");
  assert.notEqual(opLt.id, opGt.id);
  assert.notEqual(opLt.groupId, opGt.groupId);

  // Prefix negation !enabled vs enabled in the same file & same thread must also stay distinct.
  const negEnabled = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    symptom: "Błąd dla !enabled",
    impact: "Pomija inicjalizację gdy wyłączone",
    location: "flags.mjs",
  }, "personal");
  const posEnabled = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t2,
    symptom: "Błąd dla enabled",
    impact: "Pętla gdy włączone",
    location: "flags.mjs",
  }, "personal");
  assert.equal(negEnabled.deduplication, "new");
  assert.equal(posEnabled.deduplication, "new");
  assert.notEqual(negEnabled.id, posEnabled.id);
  assert.notEqual(negEnabled.groupId, posEnabled.groupId);

  // 6. Full process restart preserves all reports and groups.
  await home.stopChild();
  home = await startHome(t, home);
  const afterRestart = await home.call("frictionReports", {}, ops.id);
  assert.equal(afterRestart.totalReports, 7);
  assert.equal(afterRestart.groups.length, 6);
  const repeatedGroup = afterRestart.groups.find(g => g.id === first.groupId);
  assert.equal(repeatedGroup.count, 2);
  assert.equal(repeatedGroup.totalSeen, 4);
  const distinctGroup = afterRestart.groups.find(g => g.id === different.groupId);
  assert.equal(distinctGroup.count, 1);

  // 7. Owner deletion removes only that entry, purges its content and work keys from SQLite, and keeps the rest of the group intact.
  const afterDelete = await home.call("frictionReports", { remove: first.id }, ops.id);
  assert.equal(afterDelete.removed, first.id);
  assert.equal(afterDelete.totalReports, 6);
  const remainingGroup = afterDelete.groups.find(g => g.id === first.groupId);
  assert.equal(remainingGroup.count, 1);
  assert.deepEqual(remainingGroup.entries.map(e => e.id), [second.id]);

  // Verify deleted report content and work keys are purged from SQLite (only minimal tombstone remains in tet_friction_requests).
  const inspectDb = new DatabaseSync(join(home.dir, "tet.sqlite"), { readOnly: true });
  try {
    assert.equal(inspectDb.prepare("SELECT * FROM tet_friction_reports WHERE id = ?").get(first.id), undefined);
    assert.deepEqual(inspectDb.prepare("SELECT * FROM tet_friction_work_keys WHERE reportId = ?").all(first.id), []);
    const reqRow = inspectDb.prepare("SELECT reportId, deleted FROM tet_friction_requests WHERE requestId = ?").get("req-lost-reply-1");
    assert.equal(reqRow?.reportId, first.id);
    assert.equal(reqRow?.deleted, 1);
  } finally {
    inspectDb.close();
  }

  // Late retry of the deleted report's requestId does not resurrect it.
  const lateRetry = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: t1,
    requestId: "req-lost-reply-1",
    symptom: "Stary odsyłacz do procedury odtwarzania",
    impact: "Agent musiał ręcznie szukać aktualnego pliku",
    location: "runbooks/backup.md",
  }, "personal");
  assert.equal(lateRetry.deduplication, "retry");
  assert.equal(lateRetry.deleted, true);
  assert.equal((await home.call("frictionReports", {}, ops.id)).totalReports, 6);
});

test("handles concurrent retries, resumptions, and independent writes safely", { timeout: 60_000 }, async t => {
  const home = await startHome(t);
  const work = await home.call("createSpace", { name: "Concurrent" });
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const { threadId } = await home.call("reserve", { environmentId: "home" }, work.id);
    ids.push(threadId);
    home.threads.home.push({ id: threadId, title: "Worker " + i });
  }
  home.list();

  // 3 concurrent identical retries from thread 0
  const retryBatch = await Promise.all([0, 1, 2].map(() => home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: ids[0],
    requestId: "concurrent-retry-key",
    symptom: "Polecenie builda zawiesza się na cache",
    impact: "Trzeba powtarzać uruchomienie",
    location: "build-seszat.sh",
  }, "personal")));
  assert.equal(new Set(retryBatch.map(r => r.id)).size, 1);
  assert.equal(retryBatch.filter(r => r.deduplication === "new").length, 1);
  assert.equal(retryBatch.filter(r => r.deduplication === "retry").length, 2);

  // 3 concurrent independent observations from threads 1, 2, 3
  const indepBatch = await Promise.all([ids[1], ids[2], ids[3]].map((threadId, idx) => home.call("recordFrictionReport", {
    environmentId: "home",
    threadId,
    requestId: `concurrent-indep-${idx}`,
    symptom: "Polecenie builda zawiesza się na cache",
    impact: "Opóźnienie w testach",
    location: "build-seszat.sh",
  }, "personal")));
  assert.equal(new Set(indepBatch.map(r => r.id)).size, 3);
  assert.ok(indepBatch.every(r => r.groupId === retryBatch[0].groupId));

  const listed = await home.call("frictionReports", {}, work.id);
  assert.equal(listed.totalReports, 4);
  assert.equal(listed.groups.length, 1);
  assert.equal(listed.groups[0].count, 4);
});

test("links existing tasks read-only without title matching, exposes pause and inherited together, and enforces live visibility", { timeout: 60_000 }, async t => {
  const home = await startHome(t);
  const open = await home.call("createSpace", { name: "Open" });
  const secret = await home.call("createSpace", { name: "Secret", visibleToOthers: false });

  // Create Tasks project "studio" and wait for discovery to register it in the home library.
  const { data: { project } } = await home.tasksApi("POST", "/api/v1/projects", { name: "studio", actor: "agent" });
  const projectSpaceId = "kata-" + project.uid.toLowerCase();
  let discovered = null;
  for (let i = 0; i < 40; i++) {
    const spaces = await home.call("agentListSpaces", {}, "personal");
    discovered = spaces.spaces.find(s => s.id === projectSpaceId);
    if (discovered) break;
    await delay(50);
  }
  assert.ok(discovered, "project space should be discovered");
  await home.call("editSpace", { id: projectSpaceId, parentId: open.id });

  const { data: { issue: task1 } } = await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues`, {
    title: "Stary odsyłacz w backup.md",
    actor: "agent",
  });
  const { data: { issue: plan } } = await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues`, {
    title: "Plan prywatny",
    actor: "agent",
    metadata: { "nostreka.involve": "together" },
  });
  const { data: { issue: child } } = await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues`, {
    title: "Podzadanie planu",
    actor: "agent",
  });
  const parentLink = await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues/${child.short_id}/links`, {
    type: "parent",
    to_ref: plan.short_id,
    actor: "agent",
  });
  assert.ok(parentLink.status >= 200 && parentLink.status < 300, JSON.stringify(parentLink));

  const { threadId: tUnlinked } = await home.call("reserve", { environmentId: "home" }, open.id);
  const { threadId: tLinked } = await home.call("reserve", { environmentId: "home" }, open.id);
  const { threadId: tResumedTask } = await home.call("reserve", { environmentId: "home" }, open.id);
  const { threadId: tSecret } = await home.call("reserve", { environmentId: "home" }, secret.id);
  home.threads.home.push(
    { id: tUnlinked, title: "Unlinked" },
    { id: tLinked, title: "Linked" },
    { id: tResumedTask, title: "Resumed task" },
    { id: tSecret, title: "Secret thread" },
  );
  home.list();

  // Attach tLinked and tResumedTask to task1 via seszat.threads, and pause task1.
  await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues/${task1.short_id}/metadata`, {
    actor: "agent",
    patch: { "seszat.threads": [tLinked, tResumedTask], "nostreka.paused": true },
  });
  const beforeIssue = (await home.tasksApi("GET", `/api/v1/projects/${project.id}/issues/${task1.short_id}`)).data;

  // 1. Thread NOT linked to task1 must NOT auto-link by similar title!
  const unlinkedReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    symptom: "Stary odsyłacz w backup.md",
    impact: "Nie udało się otworzyć procedury",
    location: "backup.md",
  }, "personal");
  assert.equal(unlinkedReport.task, null);

  // 2. Thread linked to task1 auto-links read-only and shows paused: true.
  const linkedReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tLinked,
    symptom: "Stary odsyłacz w backup.md",
    impact: "Trzeba było szukać pliku",
    location: "backup.md",
  }, "personal");
  assert.equal(linkedReport.deduplication, "new");
  assert.equal(linkedReport.groupId, unlinkedReport.groupId);
  assert.equal(linkedReport.task.uid, task1.uid);
  assert.equal(linkedReport.task.link, "nostreka://task/" + task1.uid);
  assert.equal(linkedReport.task.paused, true);

  // Resuming the SAME task in another thread counts as resumed work, not a third independent observation.
  const resumedTaskReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tResumedTask,
    requestId: "req-resumed-task-1",
    symptom: "Stary odsyłacz w backup.md",
    impact: "Ponowne trafienie podczas wznowienia",
    location: "backup.md",
  }, "personal");
  assert.equal(resumedTaskReport.deduplication, "resumed");
  assert.equal(resumedTaskReport.id, linkedReport.id);

  // Even after unlinking tResumedTask from task1, tResumedTask's own workKey is remembered on linkedReport
  // (while linkedReport is still visible) so a new call from tResumedTask collapses as resumed.
  await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues/${task1.short_id}/metadata`, {
    actor: "agent",
    patch: { "seszat.threads": [tLinked] },
  });
  const resumedByRememberedKey = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tResumedTask,
    requestId: "req-resumed-remembered-1",
    symptom: "Stary odsyłacz w backup.md",
    impact: "Ponowne trafienie po odłączeniu od zadania",
    location: "backup.md",
  }, "personal");
  assert.equal(resumedByRememberedKey.deduplication, "resumed");
  assert.equal(resumedByRememberedKey.id, linkedReport.id);
  assert.equal(resumedByRememberedKey.task.uid, task1.uid);

  // 2b. Retry after auto-linked task is unlinked from thread must NOT 409, and a new requestId
  // from the same thread must still collapse via thread root workKey.
  const autoRetryFirst = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tLinked,
    requestId: "req-auto-unlink-1",
    symptom: "Brak zmiennej środowiskowej",
    impact: "Test wymaga dodatkowej konfiguracji",
    location: "env.mjs",
  }, "personal");
  assert.equal(autoRetryFirst.deduplication, "new");
  assert.equal(autoRetryFirst.task.uid, task1.uid);

  await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues/${task1.short_id}/metadata`, {
    actor: "agent",
    patch: { "seszat.threads": [tResumedTask] },
  });
  const autoRetrySecond = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tLinked,
    requestId: "req-auto-unlink-1",
    symptom: "Brak zmiennej środowiskowej",
    impact: "Test wymaga dodatkowej konfiguracji",
    location: "env.mjs",
  }, "personal");
  assert.equal(autoRetrySecond.deduplication, "retry");
  assert.equal(autoRetrySecond.id, autoRetryFirst.id);
  assert.equal(autoRetrySecond.task.uid, task1.uid);

  const sameThreadAfterUnlink = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tLinked,
    requestId: "req-auto-unlink-2",
    symptom: "Brak zmiennej środowiskowej",
    impact: "Test wymaga dodatkowej konfiguracji",
    location: "env.mjs",
  }, "personal");
  assert.equal(sameThreadAfterUnlink.deduplication, "resumed");
  assert.equal(sameThreadAfterUnlink.id, autoRetryFirst.id);
  assert.equal(sameThreadAfterUnlink.seenCount, 2);

  // Restore seszat.threads for subsequent visibility checks.
  await home.tasksApi("POST", `/api/v1/projects/${project.id}/issues/${task1.short_id}/metadata`, {
    actor: "agent",
    patch: { "seszat.threads": [tLinked, tResumedTask] },
  });

  // Verify task1 comments and paused flag were never touched by friction reports.
  const afterIssue = (await home.tasksApi("GET", `/api/v1/projects/${project.id}/issues/${task1.short_id}`)).data;
  assert.deepEqual(afterIssue.comments ?? [], beforeIssue.comments ?? []);
  assert.equal(afterIssue.issue.metadata["nostreka.paused"], true);

  // 3. Explicit link to child task under "together" plan exposes inherited onlyWithPerson: true.
  const childReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    requestId: "req-explicit-child-1",
    symptom: "Brak opisu uprawnień",
    impact: "Nie wiadomo co sprawdzić",
    task: `studio#${child.short_id}`,
  }, "personal");
  assert.equal(childReport.task.uid, child.uid);
  assert.equal(childReport.task.onlyWithPerson, true);

  // 3b. Same thread + same symptom explicitly linked to two DIFFERENT tasks (child vs task1) must stay distinct!
  const sameSymptomOtherTask = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    requestId: "req-explicit-task1-1",
    symptom: "Brak opisu uprawnień",
    impact: "Inne zadanie z tym samym objawem",
    task: `studio#${task1.short_id}`,
  }, "personal");
  assert.equal(sameSymptomOtherTask.deduplication, "new");
  assert.notEqual(sameSymptomOtherTask.id, childReport.id);
  assert.equal(sameSymptomOtherTask.task.uid, task1.uid);
  // Retrying both returns each one's own stored task.
  const retryChildTask = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    requestId: "req-explicit-child-1",
    symptom: "Brak opisu uprawnień",
    impact: "Nie wiadomo co sprawdzić",
    task: `studio#${child.short_id}`,
  }, "personal");
  assert.equal(retryChildTask.deduplication, "retry");
  assert.equal(retryChildTask.id, childReport.id);
  assert.equal(retryChildTask.task.uid, child.uid);
  const retryTask1 = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    requestId: "req-explicit-task1-1",
    symptom: "Brak opisu uprawnień",
    impact: "Inne zadanie z tym samym objawem",
    task: `studio#${task1.short_id}`,
  }, "personal");
  assert.equal(retryTask1.deduplication, "retry");
  assert.equal(retryTask1.id, sameSymptomOtherTask.id);
  assert.equal(retryTask1.task.uid, task1.uid);
  const listBothTasks = await home.call("frictionReports", {}, open.id);
  const entriesById = new Map(listBothTasks.groups.flatMap(g => g.entries).map(e => [e.id, e]));
  assert.equal(entriesById.get(childReport.id).task.uid, child.uid);
  assert.equal(entriesById.get(sameSymptomOtherTask.id).task.uid, task1.uid);

  // 4. Thread moved to hidden Space disappears completely from Open (title, link, AND group count!).
  const openBeforeMove = await home.call("frictionReports", {}, open.id);
  const groupBeforeMove = openBeforeMove.groups.find(g => g.id === unlinkedReport.groupId);
  assert.equal(groupBeforeMove.count, 2);

  const moveTarget = { ref: { source: "seszat", environmentId: "home", threadId: tLinked }, to: secret.id };
  const movePlan = await home.call("previewMove", moveTarget, open.id);
  await home.call("move", { ...moveTarget, preview: movePlan.preview }, open.id);
  const openAfterThreadMove = await home.call("frictionReports", {}, open.id);
  const groupAfterThreadMove = openAfterThreadMove.groups.find(g => g.id === unlinkedReport.groupId);
  assert.equal(groupAfterThreadMove.count, 1);
  assert.deepEqual(groupAfterThreadMove.entries.map(e => e.id), [unlinkedReport.id]);
  // Cannot delete the now-invisible report from Open.
  await assert.rejects(
    home.call("frictionReports", { remove: linkedReport.id }, open.id),
    err => err.status === 404,
  );

  // Retrying the old requestId from tResumedTask (which previously resumed linkedReport) must NOT leak hidden id/groupId/seenCount/task.
  const hiddenRetry = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tResumedTask,
    requestId: "req-resumed-task-1",
    symptom: "Stary odsyłacz w backup.md",
    impact: "Ponowne trafienie podczas wznowienia",
    location: "backup.md",
  }, "personal");
  assert.equal(hiddenRetry.deduplication, "retry");
  assert.equal(hiddenRetry.unavailable, true);
  assert.equal(hiddenRetry.id, undefined);
  assert.equal(hiddenRetry.groupId, undefined);
  assert.equal(hiddenRetry.seenCount, undefined);
  assert.equal(hiddenRetry.task, undefined);

  // A fresh observation from tResumedTask (still in Open) must NOT merge into the now-hidden linkedReport;
  // it must be stored as a new visible report in Open!
  const freshAfterHide = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tResumedTask,
    requestId: "req-resumed-task-2",
    symptom: "Stary odsyłacz w backup.md",
    impact: "Świeża obserwacja po ukryciu poprzedniego wątku",
    location: "backup.md",
  }, "personal");
  assert.equal(freshAfterHide.deduplication, "new");
  assert.notEqual(freshAfterHide.id, linkedReport.id);
  assert.equal(freshAfterHide.seenCount, 1);
  const openAfterFresh = await home.call("frictionReports", {}, open.id);
  const groupAfterFresh = openAfterFresh.groups.find(g => g.id === unlinkedReport.groupId);
  assert.equal(groupAfterFresh.count, 2);
  assert.ok(groupAfterFresh.entries.some(e => e.id === freshAfterHide.id));
  assert.ok(!groupAfterFresh.entries.some(e => e.id === linkedReport.id));

  // 5. Hidden Space / Excluded from Tet rules.
  const secretReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tSecret,
    symptom: "Prywatny problem w ukrytym Space",
    impact: "Blokuje pracę w Secret",
  }, "personal");
  assert.equal(secretReport.spaceId, secret.id);

  // Hidden Space thread cannot write into Open.
  await assert.rejects(
    home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: tSecret,
      space: open.id,
      symptom: "Próba wycieku",
      impact: "Nie powinno przejść",
    }, "personal"),
    err => err.status === 403,
  );
  // Tet (personal) cannot read or write Secret (excluded from Tet).
  await assert.rejects(
    home.call("frictionReports", { space: secret.id }, "personal"),
    err => err.status === 403,
  );
  await assert.rejects(
    home.call("recordFrictionReport", { space: secret.id, symptom: "Z Teta", impact: "Odmowa" }, "personal"),
    err => err.status === 403,
  );
  // Owner viewing Secret directly sees and can delete Secret's report.
  const secretView = await home.call("frictionReports", {}, secret.id);
  assert.equal(secretView.totalReports, 1);
  assert.equal(secretView.groups[0].entries[0].id, secretReport.id);

  // 6. Moving project studio to Secret strips task link/title/ref from Open's remaining reports!
  // Also test project move between two open Spaces before moving to Secret: retry identity and purgeSpace survival.
  const openTwo = await home.call("createSpace", { name: "OpenTwo" });
  const projScoped = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    space: "studio",
    requestId: "req-proj-scoped-1",
    symptom: "Problem projektowy przenoszony ze studio",
    impact: "Powinien podążać za projektem",
  }, "personal");
  assert.equal(projScoped.deduplication, "new");
  assert.equal(projScoped.projectId, projectSpaceId);

  // Move studio from Open to OpenTwo -> retry with same requestId must still match (no duplicate!).
  await home.call("editSpace", { id: projectSpaceId, parentId: openTwo.id });
  const projScopedRetry = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    space: "studio",
    requestId: "req-proj-scoped-1",
    symptom: "Problem projektowy przenoszony ze studio",
    impact: "Powinien podążać za projektem",
  }, "personal");
  assert.equal(projScopedRetry.deduplication, "retry");
  assert.equal(projScopedRetry.id, projScoped.id);
  assert.equal(projScopedRetry.spaceId, openTwo.id);

  // Create a throwaway open Space, move studio into it, record a report, move studio out, and delete the old Space.
  const throwaway = await home.call("createSpace", { name: "Throwaway" });
  await home.call("editSpace", { id: projectSpaceId, parentId: throwaway.id });
  const movedProjReport = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    space: "studio",
    requestId: "req-proj-survive-delete",
    symptom: "Wpis projektu po usunięciu starego Space",
    impact: "Nie może zniknąć po skasowaniu Throwaway",
  }, "personal");
  await home.call("editSpace", { id: projectSpaceId, parentId: openTwo.id });
  await home.call("deleteSpace", { id: throwaway.id }, "personal");
  const openTwoList = await home.call("frictionReports", {}, openTwo.id);
  assert.ok(openTwoList.groups.flatMap(g => g.entries).some(e => e.id === movedProjReport.id));

  // Now move studio to Secret -> Open loses access to studio tasks.
  await home.call("editSpace", { id: projectSpaceId, parentId: secret.id });
  const openAfterProjectMove = await home.call("frictionReports", {}, open.id);
  const childEntryAfterMove = openAfterProjectMove.groups.flatMap(g => g.entries).find(e => e.id === childReport.id);
  assert.ok(childEntryAfterMove);
  assert.equal(childEntryAfterMove.task, null);
  assert.doesNotMatch(JSON.stringify(openAfterProjectMove), new RegExp(child.title));
  assert.doesNotMatch(JSON.stringify(openAfterProjectMove), new RegExp(child.uid));

  // Retrying childReport with its explicit task AFTER studio moved to Secret must return retry with task: null (NOT 403!).
  const retryExplicitAfterHide = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    requestId: "req-explicit-child-1",
    symptom: "Brak opisu uprawnień",
    impact: "Nie wiadomo co sprawdzić",
    task: `studio#${child.short_id}`,
  }, "personal");
  assert.equal(retryExplicitAfterHide.deduplication, "retry");
  assert.equal(retryExplicitAfterHide.id, childReport.id);
  assert.equal(retryExplicitAfterHide.task, null);

  // Deleting a report that was linked to a task leaves the task completely intact,
  // and retrying its explicit-task requestId returns deleted: true (NOT 403!).
  const childBeforeDelete = (await home.tasksApi("GET", `/api/v1/projects/${project.id}/issues/${child.short_id}`)).data;
  await home.call("frictionReports", { remove: childReport.id }, open.id);
  const childAfterDelete = (await home.tasksApi("GET", `/api/v1/projects/${project.id}/issues/${child.short_id}`)).data;
  assert.equal(childAfterDelete.issue.status, "open");
  assert.equal(childAfterDelete.issue.revision, childBeforeDelete.issue.revision);

  const retryExplicitAfterDelete = await home.call("recordFrictionReport", {
    environmentId: "home",
    threadId: tUnlinked,
    requestId: "req-explicit-child-1",
    symptom: "Brak opisu uprawnień",
    impact: "Nie wiadomo co sprawdzić",
    task: `studio#${child.short_id}`,
  }, "personal");
  assert.equal(retryExplicitAfterDelete.deduplication, "retry");
  assert.equal(retryExplicitAfterDelete.deleted, true);

  // 7. Caretaker modes ("off", "care", "act") produce zero side effects (no threads started, no RPCs, no task edits).
  for (const mode of ["off", "care", "act"]) {
    await home.call("caretaker", { mode }, open.id);
    await home.call("recordFrictionReport", {
      environmentId: "home",
      threadId: tUnlinked,
      symptom: `Sygnał w trybie ${mode}`,
      impact: "Brak efektów ubocznych",
    }, "personal");
  }
  await delay(150);
  const rpcLogText = existsSync(home.rpcLog) ? readFileSync(home.rpcLog, "utf8") : "";
  assert.equal(rpcLogText, "", "friction reports must never invoke Seszat RPCs or models");

  // 8. Paired work host sync grant allows recordFrictionReport for its own environmentId only.
  const stop = new AbortController();
  t.after(() => stop.abort());
  const syncCall = guidanceGrant(
    {
      homeEnvironmentId: "home",
      async guidance({ method, spaceId, params }) {
        try { return { status: 200, data: { value: await home.call(method, params, spaceId) } }; }
        catch (error) { return { status: error.status, data: { error: error.message } }; }
      },
    },
    {
      device: "laptop",
      guidance: { access: "sync", homeEnvironmentId: "home", spaceId: "personal", environmentId: "laptop" },
      current: () => true,
      signal: stop.signal,
    },
  );
  const { threadId: laptopThread } = await home.call("reserve", { environmentId: "laptop" }, open.id);
  home.threads.laptop.push({ id: laptopThread, title: "Laptop work" });
  home.list();
  const synced = await syncCall({
    method: "recordFrictionReport",
    spaceId: "personal",
    params: {
      environmentId: "laptop",
      threadId: laptopThread,
      symptom: "Zdalne zgłoszenie z laptopa",
      impact: "Działa przez sync grant",
    },
  });
  assert.equal(synced.status, 200);
  assert.equal(synced.data.value.spaceId, open.id);
  const spoofed = await syncCall({
    method: "recordFrictionReport",
    spaceId: "personal",
    params: {
      environmentId: "home",
      threadId: tUnlinked,
      symptom: "Podszycie pod inny host",
      impact: "Powinno zostać odrzucone",
    },
  });
  assert.equal(spoofed.status, 403);
});

// Catches a batch that skips old reports or mixes scopes, a result lost or doubled by a restart, one that opens again without
// new evidence, one that outlives what it rests on, work on a matter the person paused, and any change of a task.
test("an agent assesses reports in batches and each keeps one result while what it rests on stays visible", { timeout: 60_000 }, async t => {
  let home = await startHome(t);
  const open = await home.call("createSpace", { name: "Open" });
  const secret = await home.call("createSpace", { name: "Secret", visibleToOthers: false });
  const { data: { project } } = await home.tasksApi("POST", "/api/v1/projects", { name: "studio", actor: "agent" });
  const projectId = "kata-" + project.uid.toLowerCase();
  while (!(await home.call("agentListSpaces")).spaces.some(row => row.id === projectId)) await delay(50);
  await home.call("editSpace", { id: projectId, parentId: open.id });
  const issues = `/api/v1/projects/${project.id}/issues`;
  const create = async (title, metadata) => (await home.tasksApi("POST", issues, { title, actor: "agent", metadata })).data.issue;
  const source = await create("Zmiana paska bocznego"), closed = await create("Porządki w skryptach"), repair = await create("Naprawa przypisania wątku");
  const plan = await create("Plan prywatny", { "nostreka.involve": "together" }), child = await create("Krok planu");
  await home.tasksApi("POST", `${issues}/${child.short_id}/links`, { type: "parent", to_ref: plan.short_id, actor: "agent" });
  const finish = await home.tasksApi("POST", `${issues}/${closed.short_id}/actions/close`, { actor: "agent", reason: "done", message: "Skrypty uporządkowane, sprawdzone i opisane w README projektu.",
    evidence: [{ type: "test", command: "node --test" }] });
  assert.equal(finish.status, 200, JSON.stringify(finish.data));
  const pause = value => home.tasksApi("POST", `${issues}/${source.short_id}/metadata`, { actor: "agent", patch: { "nostreka.paused": value } });
  await pause(true);

  const thread = async (space = open.id) => {
    const { threadId } = await home.call("reserve", { environmentId: "home" }, space);
    home.threads.home.push({ id: threadId, title: "Wątek" });
    home.list();
    return threadId;
  };
  const report = async (symptom, extra = {}, threadId) => {
    await delay(3);
    const own = threadId ?? await thread();
    const { id } = await home.call("recordFrictionReport", { environmentId: "home", threadId: own, symptom, impact: "Dłuższa praca", ...extra });
    return { id, threadId: own };
  };
  const reviewer = await thread();
  const ask = (method, params = {}, threadId = reviewer) => home.call(method, { environmentId: "home", threadId, ...params });
  const next = threadId => ask("agentNextReports", {}, threadId);
  const ids = rows => rows.map(row => row.id);
  const assess = (row, params) => ask("agentAssessReport", { report: row.id, conclusion: "Wniosek " + row.id, ...params });
  const confirmed = { verdict: "confirmed", evidence: "Powtórzone na bieżącej wersji", proposal: "Popraw i powtórz tę samą próbę" };
  const entries = async () => new Map((await home.call("frictionReports", {}, open.id)).groups.flatMap(group => group.entries).map(entry => [entry.id, entry]));
  const refused = status => error => error.status === status;

  const paused = await report("Pasek boczny gubi szerokość", { task: "studio#" + source.short_id });
  const together = await report("Krok planu nie ma opisu", { task: "studio#" + child.short_id });
  const claim = await report("Polecenie claim nie przypisuje wątku do zadania", { location: "ntsk" });
  const large = await report("Lista zadań przekracza limit odpowiedzi", { location: "ntsk" });
  const copy = await report("Kopiowanie wymaga katalogu", { task: "studio#" + closed.short_id });
  const exception = await report("Kontrola kopii wymaga równych rewizji");
  const moving = await report("Otwarcie pliku pokazuje pusty ekran");
  const last = await report("Nazwy zakładek pękają w środku słowa");
  const inProject = await report("Test zależy od kolejności plików", { space: "studio" });

  // The oldest five of one scope. The paused matter, the plan kept to the person and the project stay out.
  let batch = await next();
  assert.deepEqual(ids(batch.reports), ids([claim, large, copy, exception, moving]));
  assert.deepEqual([batch.project, batch.earlier], [undefined, []]);
  // Closing the task it was noticed in proves nothing, and a closed task is no repair in progress.
  assert.equal(batch.reports[2].task.stage, "done");
  for (const row of [paused, together]) await assert.rejects(assess(row, confirmed), refused(409));
  await assert.rejects(assess(copy, { verdict: "handled", task: "studio#" + closed.short_id }), refused(409));
  await assert.rejects(assess(copy, { ...confirmed, proposal: undefined }), refused(400));
  await assert.rejects(assess(copy, { verdict: "unproven" }), refused(400));

  // Two of five are saved before the interruption. The same place does not join two problems.
  await assess(claim, { verdict: "handled", task: "studio#" + repair.short_id });
  await assess(large, { verdict: "unproven", missing: "Rozmiar odpowiedzi", serious: true });
  await home.stopChild();
  home = await startHome(t, home);
  batch = await next();
  assert.deepEqual(ids(batch.reports), ids([copy, exception, moving, last]));
  assert.deepEqual(ids(batch.earlier).sort(), ids([claim, large]).sort());
  await assess(large, { verdict: "unproven", missing: "Rozmiar odpowiedzi", serious: true });
  await assert.rejects(assess(large, { verdict: "gone", evidence: "Inny wynik" }), refused(409));

  // The thread of a report moves to a hidden Space during the assessment, and another report is deleted.
  const move = async (threadId, from, to) => {
    const target = { ref: { source: "seszat", environmentId: "home", threadId }, to };
    await home.call("move", { ...target, preview: (await home.call("previewMove", target, from)).preview }, from);
  };
  await move(moving.threadId, open.id, secret.id);
  await assert.rejects(assess(moving, confirmed), refused(404));
  await assert.rejects(assess(copy, { ...confirmed, same: [moving.id] }), refused(409));
  await home.call("frictionReports", { remove: last.id }, open.id);
  await assert.rejects(assess(last, confirmed), refused(404));
  await assess(copy, confirmed);
  await assess(exception, { verdict: "expected", evidence: "Kopie muszą mieć tę samą rewizję" });
  assert.deepEqual(ids((await next()).reports), [inProject.id]);
  assert.equal((await next()).project, "studio");
  // Another Space gets none of it.
  assert.deepEqual((await next(await thread(secret.id))).reports, []);

  let seen = await entries();
  assert.deepEqual([claim, large, copy, exception].map(({ id }) => seen.get(id).assessment.verdict), ["handled", "unproven", "confirmed", "expected"]);
  assert.equal(seen.get(claim.id).assessment.task.uid, repair.uid);
  assert.equal(seen.get(claim.id).task, null);
  assert.equal(seen.get(large.id).assessment.serious, true);
  assert.equal(seen.get(inProject.id).assessment, undefined);

  // The same work again only changes the date. A paraphrase from another thread is new evidence and answers both.
  await report("Lista zadań przekracza limit odpowiedzi", { location: "ntsk" }, large.threadId);
  assert.deepEqual(ids((await next()).reports), [inProject.id]);
  await assess(inProject, confirmed);
  const paraphrase = await report("Zapytanie o zadania urywa się, bo wynik jest za duży");
  batch = await next();
  assert.deepEqual(ids(batch.reports), [paraphrase.id]);
  assert.ok(ids(batch.earlier).includes(large.id) && !ids(batch.earlier).includes(inProject.id));
  await assess(paraphrase, { ...confirmed, same: [large.id] });
  seen = await entries();
  assert.deepEqual([seen.get(large.id).assessment.verdict, seen.get(large.id).assessment.from], ["confirmed", paraphrase.id]);
  await home.call("frictionReports", { remove: paraphrase.id }, open.id);
  assert.deepEqual([(await entries()).get(large.id).assessment.verdict, (await next()).reports], ["unproven", []]);

  // A result that names a report is withdrawn with it. A result that names a task is withdrawn when the task is hidden.
  const repeat = await report("Katalog docelowy musi istnieć przed kopiowaniem");
  await assess(repeat, { ...confirmed, same: [copy.id] });
  await home.call("frictionReports", { remove: copy.id }, open.id);
  assert.equal((await entries()).get(repeat.id).assessment, undefined);
  assert.deepEqual(ids((await next()).reports), [repeat.id]);
  const noticed = await report("Skrypt pomija ukryte pliki", { task: "studio#" + closed.short_id });
  await assess(noticed, confirmed);
  assert.equal((await entries()).get(noticed.id).assessment.verdict, "confirmed");
  await home.call("editSpace", { id: projectId, parentId: secret.id });
  seen = await entries();
  for (const { id } of [claim, noticed]) assert.equal(seen.get(id).assessment, undefined);
  assert.doesNotMatch(JSON.stringify([...seen.values()]), new RegExp(repair.uid));
  await home.call("editSpace", { id: projectId, parentId: open.id });
  assert.equal((await entries()).get(claim.id).assessment.task.uid, repair.uid);

  // Resumed, the matter comes up first. Nothing here started a thread or changed a task.
  await pause(null);
  assert.equal((await next()).reports[0].id, paused.id);
  assert.equal((await home.tasksApi("GET", `${issues}/${repair.short_id}`)).data.issue.revision, repair.revision);
  assert.equal((await home.tasksApi("GET", "/api/v1/issues")).data.issues.length, 5);
  assert.equal(existsSync(home.rpcLog) ? readFileSync(home.rpcLog, "utf8") : "", "");
});

test("the person hands a confirmed problem over once, only to a project that sees all it rests on", { timeout: 60_000 }, async t => {
  const home = await startHome(t);
  const open = await home.call("createSpace", { name: "Open" });
  const secret = await home.call("createSpace", { name: "Secret", visibleToOthers: false });
  const projects = {};
  for (const name of ["studio", "tools"]) {
    const { data: { project } } = await home.tasksApi("POST", "/api/v1/projects", { name, actor: "agent" });
    const id = "kata-" + project.uid.toLowerCase();
    while (!(await home.call("agentListSpaces")).spaces.some(row => row.id === id)) await delay(50);
    await home.call("editSpace", { id, parentId: open.id });
    projects[name] = { id, issues: `/api/v1/projects/${project.id}/issues` };
  }
  const { studio, tools } = projects;
  const count = async () => (await home.tasksApi("GET", "/api/v1/issues")).data.issues.length;
  const thread = async () => {
    const { threadId } = await home.call("reserve", { environmentId: "home" }, open.id);
    home.threads.home.push({ id: threadId, title: "Wątek" });
    home.list();
    return threadId;
  };
  const report = async (symptom, extra = {}) => {
    await delay(3);
    const threadId = await thread();
    return { threadId, id: (await home.call("recordFrictionReport", { environmentId: "home", threadId, symptom, impact: "Dłuższa praca", ...extra })).id };
  };
  const reviewer = await thread();
  const assess = (row, params) => home.call("agentAssessReport", { environmentId: "home", threadId: reviewer, report: row.id, conclusion: "Wniosek", ...params });
  const confirmed = { verdict: "confirmed", evidence: "Powtórzone", proposal: "Popraw i powtórz próbę" };
  const result = async (row, space = open.id) => (await home.call("frictionReports", {}, space)).groups.flatMap(group => group.entries).find(entry => entry.id === row.id)?.assessment;
  const make = async (row, project = studio, more = {}, space = open.id) => home.call("createTask", { report: row.id, assessment: (await result(row, space))?.id, project: project.id, title: "Napraw", body: "Opis", once: randomUUID(), ...more }, space);
  const refused = status => error => error.status === status;

  const first = await report("Kopiowanie wymaga katalogu"), doubtful = await report("Strona czasem miga"), local = await report("Test zależy od kolejności", { space: "studio" });
  await assert.rejects(make(first), refused(409));
  await assess(first, confirmed);
  await assess(doubtful, { verdict: "unproven", missing: "Nagranie" });
  await assess(local, confirmed);
  assert.deepEqual((await result(first)).repairIn.toSorted(), [studio.id, tools.id].sort());
  assert.equal((await result(doubtful)).repairIn, undefined);
  assert.deepEqual((await result(local, studio.id)).repairIn, [studio.id]);
  await assert.rejects(make(doubtful), refused(409));
  await assert.rejects(make(first, { id: secret.id }), refused(404));
  assert.equal(await count(), 0);

  // Two clients at once, and later another try with other words and another project, get the same task.
  const [made, twin] = await Promise.all([make(first), make(first)]);
  assert.deepEqual(twin, made);
  assert.deepEqual(await make(first, tools, { title: "Inny tytuł" }), made);
  assert.equal(await count(), 1);
  const { issue } = (await home.tasksApi("GET", `${studio.issues}/${made.ref}`)).data;
  assert.equal(issue.metadata["nostreka.involve"], "trust");
  assert.deepEqual([issue.title, issue.body, issue.priority ?? null, issue.metadata?.["nostreka.go"]], ["Napraw", "Opis", null, undefined]);
  let seen = await result(first);
  assert.deepEqual([seen.verdict, seen.task.ref, seen.repairIn], ["confirmed", made.ref, undefined]);

  // A newer report of the same problem finds that task. Once it is closed, new evidence can become another one.
  const again = await report("Skrypt kopii nie tworzy folderu");
  await assess(again, { ...confirmed, same: [first.id] });
  assert.deepEqual([(await result(again)).task.ref, await make(again), await count()], [made.ref, made, 1]);
  await home.tasksApi("POST", `${studio.issues}/${made.ref}/actions/close`, { actor: "agent", reason: "done", message: "Katalog powstaje przed kopiowaniem, sprawdzone na czystym koncie.",
    evidence: [{ type: "test", command: "node --test" }] });
  assert.equal((await result(again)).task.stage, "done");
  await delay(3);
  const back = await report("Kopia znowu nie znajduje folderu");
  await assess(back, { ...confirmed, same: [again.id] });
  assert.equal((await result(back)).task, undefined);
  assert.notEqual((await make(back)).ref, made.ref);
  assert.equal(await count(), 2);

  // Tasks made the task, but its answer never reached the home. A retry from the project's own view, which offers only that
  // project, finds the task in the other one. Two views at once share one try as well.
  using db = new DatabaseSync(join(home.dir, "tet.sqlite"), { timeout: 5000 });
  const unsettle = (row, attempt, minutes = 0) => db.prepare("UPDATE tet_friction_repairs SET taskUid=NULL, draft='{\"title\":\"Stara treść\",\"body\":\"\"}', attempt=coalesce(?,attempt), at=? WHERE reportId=?")
    .run(attempt ?? null, new Date(Date.now() - minutes * 60_000).toISOString(), row.id);
  const elsewhere = await make(local, tools);
  assert.equal(elsewhere.project, tools.id);
  unsettle(local);
  assert.deepEqual(await make(local, studio, { title: "Inny tytuł" }, studio.id), elsewhere);
  assert.equal(await count(), 3);
  const both = await report("Skrypt gubi argumenty", { space: "studio" });
  await assess(both, confirmed);
  const [fromSpace, fromProject] = await Promise.all([make(both, tools), make(both, studio, {}, studio.id)]);
  assert.deepEqual(fromProject, fromSpace);
  assert.equal(await count(), 4);

  // The words of a result that no longer holds reach no task, neither from an open form nor from an unsettled try.
  const move = async (threadId, from, to) => {
    const target = { ref: { source: "seszat", environmentId: "home", threadId }, to };
    await home.call("move", { ...target, preview: (await home.call("previewMove", target, from)).preview }, from);
  };
  const older = await report("Okno nie zapamiętuje rozmiaru"), newer = await report("Rozmiar okna wraca do domyślnego");
  await assess(older, confirmed);
  await assess(newer, { ...confirmed, evidence: "Tylko w drugim wątku", same: [older.id] });
  const read = (await result(older)).id;
  await make(older);
  assert.equal(await count(), 5);
  unsettle(older, "never-arrived");
  await move(newer.threadId, open.id, secret.id);
  assert.notEqual((await result(older)).id, read);
  assert.equal((await result(older)).evidence, confirmed.evidence);
  await assert.rejects(make(older, studio, { assessment: read }), refused(409));
  await assert.rejects(make(older, studio, { assessment: undefined }), refused(409));
  await assert.rejects(make(older), refused(503));
  unsettle(older, "never-arrived", 5);
  const fresh = await make(older);
  assert.equal((await home.tasksApi("GET", `${studio.issues}/${fresh.ref}`)).data.issue.title, "Napraw");
  assert.equal(await count(), 6);

  // Out of sight, the repair is neither shown nor made again. A report whose thread has left cannot be handed over.
  await home.call("editSpace", { id: studio.id, parentId: secret.id });
  seen = await result(back);
  assert.deepEqual([seen?.task, seen?.repairIn], [undefined, undefined]);
  const moving = await report("Pusty ekran po otwarciu pliku");
  await assess(moving, confirmed);
  await move(moving.threadId, open.id, secret.id);
  await assert.rejects(make(moving, tools), refused(404));
  assert.equal(await count(), 6);
});

test("a home repairs a small confirmed problem by itself, keeps that repair from making tasks and lets the person undo it", { timeout: 60_000 }, async t => {
  const home = await startHome(t);
  const open = await home.call("createSpace", { name: "Open" });
  const { data: { project } } = await home.tasksApi("POST", "/api/v1/projects", { name: "studio", actor: "agent" });
  const studio = "kata-" + project.uid.toLowerCase(), issues = `/api/v1/projects/${project.id}/issues`;
  while (!(await home.call("agentListSpaces")).spaces.some(row => row.id === studio)) await delay(50);
  await home.call("editSpace", { id: studio, parentId: open.id });
  const thread = async () => {
    const { threadId } = await home.call("reserve", { environmentId: "home" }, open.id);
    home.threads.home.push({ id: threadId, title: "Wątek" });
    home.list();
    return threadId;
  };
  const caller = async () => ({ environmentId: "home", threadId: await thread() });
  const { id: report } = await home.call("recordFrictionReport", { ...await caller(), symptom: "Stary odsyłacz", impact: "Agent błądzi" });
  await home.call("agentAssessReport", { ...await caller(), report, verdict: "confirmed", conclusion: "Nie działa", evidence: "404", proposal: "Popraw", repair: "link", project: "studio" });
  const result = async () => (await home.call("frictionReports", {}, open.id)).groups[0].entries[0].assessment;
  assert.equal((await result()).task, undefined);
  await home.call("caretaker", { mode: "act" }, open.id);
  while (!(await result()).task) await delay(50);
  const { task } = await result();

  // The caretaker's thread that took it up can close it, but starts nothing else.
  const worker = await thread(), other = await thread();
  using db = new DatabaseSync(join(home.dir, "tet.sqlite"), { timeout: 5000 });
  db.prepare("INSERT INTO tet_care_threads (environmentId,threadId,wrote) VALUES ('home',?,?)").run(worker, Date.now());
  db.prepare("INSERT INTO tet_task_claims VALUES (?,'home',?)").run(task.uid, worker);
  const create = threadId => home.tasksApi("POST", issues, { title: "Kolejne", actor: "agent", metadata: { "nostreka.source": "none" } }, threadId);
  const refused = await create(worker);
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(refused.data), /report_friction/);
  assert.equal((await create(other)).status, 200);
  // Handing over a pull request makes no other task either, from the thread or its subagent, but the repair itself can take it.
  const child = "child-" + randomUUID();
  home.threads.home.push({ id: child, title: "Podagent", lineage: { parentThreadId: worker, relationshipToParent: "subagent" } });
  home.list();
  const count = async () => (await home.tasksApi("GET", "/api/v1/issues")).data.issues.length, before = await count();
  await home.call("caretaker", { reviews: true }, open.id);
  const hand = (threadId, more) => home.call("agentHandOverPull", { environmentId: "home", threadId, pull: "https://github.com/acme/app/pull/1", head: "a".repeat(40), ...more });
  for (const threadId of [worker, child]) await assert.rejects(hand(threadId, { title: "Inna zmiana", ...(threadId === child && { parentThreadId: worker }) }), error => error.status === 409 && /report_friction/.test(error.message));
  assert.equal(await count(), before);
  assert.equal((await hand(worker, { task: "studio#" + task.ref })).task, "studio#" + task.ref);
  await home.tasksApi("POST", `${issues}/${task.ref}/actions/close`, { actor: "agent", reason: "done", message: "Odsyłacz prowadzi do właściwej procedury, sprawdzone.",
    evidence: [{ type: "test", command: "curl" }] }, worker);

  assert.equal((await result()).undo, true);
  const { undone, groups } = await home.call("frictionReports", { undo: report, task: task.uid }, open.id);
  assert.equal(groups[0].entries[0].assessment.undone.ref, undone.ref);
  const { issue } = (await home.tasksApi("GET", `${issues}/${undone.ref}`)).data;
  assert.deepEqual([issue.title, issue.author, issue.metadata["nostreka.go"], issue.metadata["nostreka.involve"]], ["Cofnięcie naprawy: Stary odsyłacz", "owner", true, "trust"]);
});

test("serious friction reports for the daily report deduplicate matters, filter by window and enforce viewer visibility", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const spaces = [
    { id: "personal", name: "Personal", seesOthers: true, visibleToOthers: true },
    { id: "solo", name: "Solo", seesOthers: true, visibleToOthers: true },
    { id: "secret", name: "Secret", seesOthers: false, visibleToOthers: false },
  ];
  const spaceMap = new Map(spaces.map(row => [row.id, row]));
  const threadSpace = new Map([
    ["env:th-visible-1", "solo"],
    ["env:th-visible-2", "solo"],
    ["env:th-moved", "solo"],
  ]);
  const lib = {
    spaces: () => spaces,
    spaceOf: ref => threadSpace.get(`${ref.environmentId}:${ref.threadId}`) ?? null,
  };
  let clock = Date.parse("2026-03-28T10:00:00Z");
  const reports = createFrictionReports(db, {
    lib,
    now: () => clock,
    findSpace: (_caller, query) => spaceMap.get(query),
    sourceThread: ({ environmentId, threadId }) => ({ environmentId, threadId }),
  });

  const r1 = await reports.record(spaceMap.get("solo"), {
    symptom: "Brak kopii", impact: "Utrata danych", space: "solo", requestId: "req-visible-1",
  }, { kind: "thread", environmentId: "env", threadId: "th-visible-1" });
  const r2 = await reports.record(spaceMap.get("solo"), {
    symptom: "Kopia nie powstała", impact: "Brak odtworzenia", space: "solo", requestId: "req-visible-2",
  }, { kind: "thread", environmentId: "env", threadId: "th-visible-2" });
  const rMinor = await reports.record(spaceMap.get("solo"), {
    symptom: "Literówka w opisie", impact: "Drobne", space: "solo", requestId: "req-minor-1",
  }, { kind: "thread", environmentId: "env", threadId: "th-visible-1" });
  const rMoved = await reports.record(spaceMap.get("solo"), {
    symptom: "Tajny błąd", impact: "Prywatne", space: "solo", requestId: "req-moved-1",
  }, { kind: "thread", environmentId: "env", threadId: "th-moved" });

  clock = Date.parse("2026-03-28T12:00:00Z");
  await reports.assess(spaceMap.get("solo"), {
    report: r1.id, verdict: "confirmed", conclusion: "Brak uprawnień do kopii.",
    evidence: "Błąd 403 w logu.", proposal: "Nadaj uprawnienia.", serious: true,
  });
  clock = Date.parse("2026-03-28T13:00:00Z");
  await reports.assess(spaceMap.get("solo"), {
    report: r2.id, verdict: "confirmed", conclusion: "Ta sama przyczyna: brak uprawnień do kopii.",
    evidence: "Ten sam błąd 403.", proposal: "Nadaj uprawnienia.", serious: true, same: [r1.id],
  });
  await reports.assess(spaceMap.get("solo"), {
    report: rMinor.id, verdict: "confirmed", conclusion: "Literówka.",
    evidence: "Widać w tekście.", proposal: "Popraw.", serious: false,
  });
  await reports.assess(spaceMap.get("solo"), {
    report: rMoved.id, verdict: "confirmed", conclusion: "Tajne ryzyko.",
    evidence: "Dowód.", proposal: "Napraw.", serious: true,
  });
  // Moving the source thread to a hidden Space hides the report from the daily report.
  threadSpace.set("env:th-moved", "secret");

  const { reports: found, partial } = await reports.serious(spaceMap.get("solo"), {
    viewer: spaceMap.get("personal"),
    since: Date.parse("2026-03-28T06:00:00Z"),
    until: Date.parse("2026-03-29T06:00:00Z"),
  });
  assert.equal(partial, false);
  assert.equal(found.length, 1);
  assert.equal(found[0].conclusion, "Ta sama przyczyna: brak uprawnień do kopii.");
  assert.equal(found[0].link, "t3-thread://v1/th-visible-2");
  assert.equal(found[0].serious, true);

  // Outside the time window returns nothing.
  const older = await reports.serious(spaceMap.get("solo"), {
    viewer: spaceMap.get("personal"),
    since: Date.parse("2026-03-29T06:00:00Z"),
    until: Date.parse("2026-03-30T06:00:00Z"),
  });
  assert.deepEqual(older.reports, []);

  // Tet-originated serious reports without a task link to the Tet conversation when available,
  // or fall back to the Space's reports section when contact() is absent; a visible task still takes precedence.
  const tetDb = new DatabaseSync(":memory:");
  t.after(() => tetDb.close());
  let currentContact = { environmentId: "env", threadId: "th-tet" };
  const tetThreads = new Map([["env:th-tet", "solo"]]);
  const taskUid = "01MB3NZ02F25KFP7M9Q22TASK1";
  const tetSpaces = [
    ...spaces,
    { id: "solo-proj", parentId: "solo", name: "solo", kataProject: "solo", seesOthers: true, visibleToOthers: true },
  ];
  const tetSpaceMap = new Map(tetSpaces.map(row => [row.id, row]));
  const tetReports = createFrictionReports(tetDb, {
    lib: { spaces: () => tetSpaces, spaceOf: ref => tetThreads.get(`${ref.environmentId}:${ref.threadId}`) ?? null },
    now: () => clock,
    contact: () => currentContact,
    findSpace: (_caller, query) => tetSpaceMap.get(query),
    sourceThread: ({ environmentId, threadId }) => ({ environmentId, threadId }),
    kata: {
      async inspectIssue(uid) {
        if (uid !== taskUid) return null;
        return { uid, spaceId: "solo-proj", ref: "tk01", title: "Naprawa kopii", stage: "working" };
      },
    },
  });

  const withContact = await tetReports.record(tetSpaceMap.get("solo"), {
    symptom: "Brak alertu kopii", impact: "Nikt nie widzi awarii", space: "solo", requestId: "req-tet-contact",
  });
  const withTask = await tetReports.record(tetSpaceMap.get("solo"), {
    symptom: "Certyfikat wygasa", impact: "Przerwa w dostępie", space: "solo", task: taskUid, requestId: "req-tet-task",
  });
  currentContact = null;
  const withoutContact = await tetReports.record(tetSpaceMap.get("solo"), {
    symptom: "Dysk prawie pełny", impact: "Zatrzymanie zapisu", space: "solo", requestId: "req-tet-nocontact",
  });

  clock = Date.parse("2026-03-28T15:00:00Z");
  await tetReports.assess(tetSpaceMap.get("solo"), {
    report: withContact.id, verdict: "confirmed", conclusion: "Alert kopii nie działa.",
    evidence: "Brak zdarzenia.", proposal: "Napraw.", serious: true,
  });
  await tetReports.assess(tetSpaceMap.get("solo"), {
    report: withTask.id, verdict: "handled", conclusion: "Naprawa w toku.",
    task: taskUid, serious: true,
  });
  await tetReports.assess(tetSpaceMap.get("solo"), {
    report: withoutContact.id, verdict: "confirmed", conclusion: "Wolne miejsce poniżej 5%.",
    evidence: "df -h.", proposal: "Oczyść dysk.", serious: true,
  });

  const tetSerious = await tetReports.serious(tetSpaceMap.get("solo"), {
    viewer: tetSpaceMap.get("personal"),
    since: Date.parse("2026-03-28T06:00:00Z"),
    until: Date.parse("2026-03-29T06:00:00Z"),
  });
  assert.equal(tetSerious.partial, false);
  const byConclusion = new Map(tetSerious.reports.map(row => [row.conclusion, row.link]));
  assert.equal(byConclusion.get("Alert kopii nie działa."), "t3-thread://v1/th-tet");
  assert.equal(byConclusion.get("Naprawa w toku."), "nostreka://task/" + taskUid);
  assert.equal(byConclusion.get("Wolne miejsce poniżej 5%."), "nostreka://space/solo/reports");
});
