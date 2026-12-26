// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHome } from "../build/seszat/tet/service.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const release = /^release=(.+)$/m.exec(readFileSync(join(root, "build-seszat.sh"), "utf8"))[1];
const inputs = execFileSync("python3", ["seszat/cache.py", "path", process.env.SESZAT_INPUTS ?? "upstream", "seszat/SHA256SUMS"],
  { cwd: root, encoding: "utf8" }).trim();
const archive = join(inputs, `seszat-${release}-source.tar.gz`);

// The rules by which the engine we ship decides whose turn it is: the pinned source with our patch.
async function engineRules(dir) {
  const guidance = "apps/server/src/orchestration-v2/LocalGuidance.ts", maintenance = "packages/shared/src/maintenanceThread.ts";
  execFileSync("tar", ["-xzf", archive, "-C", dir, "--strip-components=1", ...[guidance, maintenance].map(path => `seszat-${release}/${path}`)]);
  const patch = readFileSync(join(root, "seszat/standalone.patch"), "utf8").split(/^(?=diff --git )/m).find(part => part.startsWith(`diff --git a/${guidance} `));
  execFileSync("patch", ["-d", dir, "-p1", "-F", "0", "-s"], { input: patch });
  const source = pathToFileURL(join(dir, guidance)).href, runtime = new URL("../build/seszat/tet/service.mjs", import.meta.url).href;
  registerHooks({ resolve: (name, context, next) => context.parentURL !== source ? next(name, context) :
    name === "@seszat/shared/maintenanceThread" ? { url: pathToFileURL(join(dir, maintenance)).href, shortCircuit: true } :
    next(name, { ...context, parentURL: runtime }) });
  const { runPromise, succeed } = await import(new URL("../build/seszat/node_modules/effect/dist/Effect.js", import.meta.url));
  return { rules: await import(source), runPromise, succeed };
}

// Catches switches between Spaces that take Rules & Skills, Tasks or the nostreka tools from the owner's own work, and a
// linked sender whose subagent gets them.
test("an isolated Space keeps the owner's turns and subagents, and nobody else's",
  { skip: !existsSync(archive) && "Run ./build-seszat.sh --upstream first." }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "nostreka-owner-turns-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { rules, runPromise, succeed } = await engineRules(dir);
    const path = join(dir, "tet.sqlite"), environmentId = "home";
    const home = createHome(path, { owner: "local:home", homeEnvironmentId: environmentId,
      hosts: [{ environmentId, name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "fixture" } }] });
    t.after(() => home.close());
    const space = await home.call("createSpace", "personal", { name: "Client", seesOthers: false, visibleToOthers: false }, t.signal, true);
    home.db.prepare("INSERT INTO lib_threads(key,spaceId) VALUES (?,?)")
      .run(JSON.stringify({ source: "seszat", environmentId, threadId: "main" }), space.id);

    const thread = (id, lineage = {}) => ({ id, ownerSubject: null, delegatedFrom: null, deletedAt: null, archivedAt: null, lineage });
    const main = thread("main"), helper = thread("helper", { relationshipToParent: "subagent", parentThreadId: "main" });
    const getThread = id => succeed([main, helper].find(row => row.id === id));
    const sender = { getThread, targetThread: helper, senderThreadId: "main" };
    // Personal Rules & Skills ask the home's database. Tasks and the nostreka tools do not.
    const library = () => runPromise(rules.eligibleSenderThread({ ...sender, environmentId, path }))
      .then(allowed => [rules.eligibleOwnerThread(main, environmentId, undefined, path), allowed && rules.eligibleOwnerThread(helper, environmentId, main, path)]);
    assert.deepEqual(await library(), [true, true]);
    for (const row of [main, helper]) assert.equal(await runPromise(rules.eligibleNostrekaThread(row, getThread)), true);
    assert.equal(await runPromise(rules.eligibleTasksSenderThread(sender)), true);

    // Who started the turn decides about its subagent too. This check stands before all three.
    const excluded = message => [rules.messageExcludesOwnerLibrary(main, message), rules.messageExcludesOwnerLibrary(helper,
      { createdBy: "agent", senderThreadId: "main", context: { sourceSender: rules.turnSender(main, message) } })];
    assert.deepEqual(excluded({ createdBy: "user", ownerGuidance: true }), [false, false]);
    assert.deepEqual(excluded({ createdBy: "agent", linkedSender: { environmentId: "other", threadId: "theirs" }, context: { senderLinkId: "link" } }), [true, true]);
    assert.deepEqual(excluded({ createdBy: "user", context: { guest: { guestMessageId: "guest" } } }), [true, true]);

    // Filing the Space away takes nothing from the work that goes on there.
    await home.call("editSpace", "personal", { id: space.id, archived: true }, t.signal, true);
    assert.deepEqual(await library(), [true, true]);
  });

// Catches a turn resumed by a host restart that starts before the bridge and so loses the owner's tools.
test("right after a restart an owner's turn waits for the bridge, once and only briefly",
  { skip: !existsSync(archive) && "Run ./build-seszat.sh --upstream first." }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "nostreka-owner-bridge-")), file = join(dir, "tasks-bridge.json");
    process.env.NOSTREKA_LOCAL_TASKS_FILE = file;
    t.after(() => { delete process.env.NOSTREKA_LOCAL_TASKS_FILE; rmSync(dir, { recursive: true, force: true }); });
    const { rules, runPromise, succeed } = await engineRules(dir);
    const wait = wanted => runPromise(rules.localTasksStarting(succeed(wanted)));

    assert.equal(await wait(false), false);
    const late = wait(true);
    writeFileSync(file, JSON.stringify({ url: "http://127.0.0.1:4000/tasks", token: "t".repeat(40), author: "seszat", pid: process.pid }), { mode: 0o600 });
    assert.equal(await late, true);
    assert.equal(rules.readLocalTasksEnv().NTSK_SERVER, "http://127.0.0.1:4000/tasks");

    rmSync(file);
    assert.equal(await wait(true), true);
    assert.equal(rules.localTasksStarting(succeed(true)), undefined);
  });
