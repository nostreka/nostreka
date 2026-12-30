// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deliveryTargets } from "../build/seszat/shared/delivery-targets.mjs";
import { createDeliveryGrants } from "../build/seszat/tet/delivery-grants.mjs";
import { createKata } from "../build/seszat/tet/kata.mjs";
import { createPullHandovers } from "../build/seszat/tet/pull-handovers.mjs";
import { createTasksClient, startTasksDaemon } from "../build/seszat/tet/tasks.mjs";

const url = "https://github.com/studio/app/pull/7", head = "a".repeat(40), repository = "github.com/studio/app";
const refused = status => error => error.status === status;

// A real ledger and real handovers. Only the work computer is pretended.
async function open(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-grants-"));
  const daemon = await startTasksDaemon({ dir });
  const db = new DatabaseSync(join(dir, "home.sqlite"));
  t.after(async () => { db.close(); await daemon.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tasks = createTasksClient(daemon.endpoint), kata = createKata(tasks, () => true);
  const { project } = (await tasks.request("POST", "/api/v1/projects", { body: { name: "app", actor: "agent" } })).data;
  const issues = `/api/v1/projects/${project.id}/issues`;
  const { short_id: ref } = (await tasks.request("POST", issues, { body: { title: "Faster", actor: "agent" } })).data.issue;
  const app = { id: "kata-" + project.uid.toLowerCase(), name: "App", kataProject: "app", parentId: "work" };
  const work = { id: "work", name: "Work" }, home = { id: "home", name: "Home" };
  const clock = { now: Date.now() };
  const host = { environmentId: "host", name: "Desk", ready: true, actions: ["merge", "retry"] };
  const world = { account: "1", during: undefined, asked: [], answer: async () => ({ state: "done" }) };
  const handovers = createPullHandovers(db, { kata, getSpace: id => [app, work, home].find(row => row.id === id), findProject: () => app,
    now: () => clock.now, care: () => ({ reviews: true, work: [] }) });
  const grants = createDeliveryGrants(db, { handovers, now: () => clock.now, hosts: () => [host], active: () => !world.archived,
    perform: async (...args) => { world.asked.push(args.slice(0, 2)); return world.answer(args[1]); },
    targets: async (id, { repository }) => ({ repository, accountId: world.account, account: "ada", base: "main", branches: ["main", "next"] }),
    async task(link, signal) {
      const row = await kata.pullTask(app, link.ref, signal);
      await world.during?.();
      return row;
    } });
  return { app, clock, host, world, grants, work, home, tasks, issues, ref,
    allow: (more = {}, space = work) => grants.add(space, { repository, base: "main", environmentId: "host", accountId: "1", actions: ["merge"], ...more }, t.signal),
    hand(more) { clock.now += 1000; return handovers.handOverPull(work, { pull: url, head, task: "app#" + ref, environmentId: "host", threadId: "author", ...more }, t.signal); },
    may: async more => {
      const { allowed, reason } = await grants.permits({ pull: url, action: "merge", environmentId: "host", accountId: "1", base: "main", head, ...more }, t.signal);
      return allowed || reason;
    },
    run: more => grants.run({ commandId: "one", pull: url, action: "merge", base: "main", head, ...more }, t.signal),
    say: state => tasks.request("POST", `${issues}/${ref}/metadata`, { body: { actor: "agent", patch: state } }) };
}

// Catches a switch that adopts work handed over before the person agreed, and one action standing in for another.
test("a consent covers its own action, branch and only what is handed over after it", { timeout: 30000 }, async t => {
  const { hand, may, allow, clock, grants, work } = await open(t);
  await hand();
  assert.equal(await may(), "manual");
  clock.now += 1000;
  await allow();
  assert.equal(await may(), "manual");
  await hand();
  assert.equal(await may(), true);
  assert.equal(await may({ action: "retry" }), "manual");
  assert.equal(await may({ base: "next" }), "manual");
  assert.equal(await may({ head: "b".repeat(40) }), "changed");
  const [{ id }] = grants.read(work).grants;
  clock.now += 1000;
  grants.change(work, { id, action: "retry", on: true });
  assert.equal(await may({ action: "retry" }), "manual");
  assert.equal(await may(), true);
});

test("pausing a case holds its handed-over part until the case resumes", async t => {
  const { hand, may, allow, tasks, issues, ref, grants } = await open(t);
  const { issue } = (await tasks.request("POST", issues, { body: { title: "Plan", actor: "agent" } })).data;
  await tasks.request("POST", `${issues}/${ref}/links`, { body: { actor: "agent", type: "parent", to_ref: issue.short_id } });
  const pause = paused => tasks.request("POST", `${issues}/${issue.short_id}/metadata`,
    { body: { actor: "owner", patch: { "nostreka.paused": paused } } });
  await allow();
  await hand();
  assert.equal(await may(), true);
  await pause(true);
  assert.equal(await may(), "on-hold");
  assert.equal(await grants.holds({ tasks: [{ ref }] }, t.signal, true), "paused");
  await pause(false);
  assert.equal(await may(), true);
  assert.equal(await grants.holds({ tasks: [{ ref }] }, t.signal, true), undefined);
});

// Catches a delayed action that goes on after the person took the consent back, or put the task on hold.
test("a consent taken back or a task on hold stops what still waits", { timeout: 30000 }, async t => {
  const { hand, may, allow, grants, work, world, say, clock } = await open(t);
  await allow();
  await hand();
  const [{ id }] = grants.read(work).grants;
  await say({ "nostreka.paused": true });
  assert.equal(await may(), "on-hold");
  await say({ "nostreka.paused": null, "nostreka.now": { state: "decide", text: "Which one?" } });
  assert.equal(await may(), "on-hold");
  await say({ "nostreka.now": { state: "review" } });
  assert.equal(await may(), true);
  world.archived = true;
  assert.equal(await may(), "on-hold");
  world.archived = false;
  // Taken back while the task is being read.
  world.during = () => grants.change(work, { id, action: "merge", on: false });
  assert.equal(await may(), "manual");
  world.during = undefined;
  clock.now += 1000;
  grants.change(work, { id, action: "merge", on: true });
  assert.equal(await may(), "manual");
  await hand();
  assert.equal(await may(), true);
  world.during = () => { throw Object.assign(new Error("Offline"), { status: 503 }); };
  await assert.rejects(may(), refused(503));
  world.during = undefined;
  grants.remove(work, id);
  assert.equal(await may(), "manual");
});

// Catches an action under another account or on another computer, and a consent an older computer cannot carry out.
test("only the chosen computer and account may act", { timeout: 30000 }, async t => {
  const { hand, may, allow, host, world, grants, work, home } = await open(t);
  world.account = "2";
  await assert.rejects(allow(), refused(409));
  world.account = "1";
  await assert.rejects(allow({ actions: ["merge", "release"] }), refused(400));
  await assert.rejects(allow({ actions: [] }), refused(400));
  await assert.rejects(allow({ base: "gone" }), refused(400));
  assert.deepEqual(grants.read(work).grants, []);
  await allow();
  await assert.rejects(allow(), refused(409));
  await hand();
  assert.equal(await may({ accountId: "2" }), "other-account");
  assert.equal(await may({ environmentId: "laptop" }), "other-computer");
  const [{ id }] = grants.read(work).grants;
  assert.throws(() => grants.change(home, { id, action: "merge", on: false }), refused(404));
  grants.remove(home, id);
  // A contact may withdraw an existing consent on the merged engine, never switch it on.
  assert.deepEqual(grants.read(work, "host").hosts, []);
  assert.deepEqual(grants.read(work, "other").hosts.map(row => row.environmentId), ["host"]);
  assert.throws(() => grants.change(work, { id, action: "retry", on: true }, "host"), refused(403));
  host.actions = [];
  assert.equal(await may(), "unsupported");
  const { grants: [grant], hosts } = grants.read(work);
  assert.deepEqual([grant.actions, grant.supported, hosts], [["merge"], [], []]);
  // It can still be taken back.
  grants.change(work, { id, action: "merge", on: false }, "host");
  assert.deepEqual(grants.read(work, "host").grants[0].actions, []);
});

// Catches Nostreka taking over a pull request that another tool merges, or carrying a consent into another Space.
test("another tool's handover and a moved project stay manual", { timeout: 30000 }, async t => {
  const { hand, may, allow, say, app, clock, home } = await open(t);
  await allow();
  await allow({}, home);
  await hand();
  assert.equal(await may(), true);
  // Nothing else looks at the pull request between a change and the question.
  app.parentId = "home";
  assert.equal(await may(), "manual");
  app.parentId = "work";
  assert.equal(await may(), "manual");
  await hand();
  assert.equal(await may(), true);
  clock.now += 1000;
  await say({ "nostreka.pulls": { [url]: { head, at: new Date(clock.now).toISOString(), merges: "ship" } } });
  assert.equal(await may(), "manual");
});

// Catches an action without a consent, one sent again after a lost answer, and a lost answer nobody can ask about any more.
test("an action runs on the chosen computer only with a consent, and its outcome stays readable without one", { timeout: 30000 }, async t => {
  const { hand, run, allow, world, grants, work, say } = await open(t);
  await hand();
  assert.deepEqual(await run(), { allowed: false, reason: "manual" });
  await allow();
  await hand();
  assert.deepEqual(await run({ action: "retry", checkUrl: "https://github.com/studio/app/actions/runs/1/job/2" }), { allowed: false, reason: "manual" });
  assert.deepEqual(world.asked, []);
  world.answer = () => { throw Object.assign(new Error("Offline"), { status: 503 }); };
  await assert.rejects(run(), refused(503));
  const { confirm } = world.asked[0][1];
  assert.equal(await confirm(), true);
  delete world.asked[0][1].confirm;
  const request = { action: "merge", repository, number: 7, accountId: "1", base: "main", head };
  assert.deepEqual(world.asked.splice(0), [["host", { ...request, checkUrl: undefined, commandId: "one" }]]);
  grants.remove(work, grants.read(work).grants[0].id);
  world.answer = async () => ({ state: "done" });
  assert.deepEqual(await run(), { allowed: true, state: "done" });
  assert.deepEqual(world.asked.splice(0), [["host", { ...request, commandId: "one", lookup: true }]]);
  await assert.rejects(run({ base: "next" }), refused(409));
  // It never left, and the consent is gone by now.
  world.answer = async () => null;
  assert.deepEqual(await run(), { allowed: false, reason: "manual" });
  // Taken back, or put on hold, while the computer reads the pull request.
  await allow();
  await hand();
  const denied = async ({ confirm }) => { assert.equal(await confirm(), false); throw Object.assign(new Error("No."), { status: 403 }); };
  world.answer = async input => { await say({ "nostreka.paused": true }); return denied(input); };
  assert.deepEqual(await run({ commandId: "two" }), { allowed: false, reason: "on-hold" });
  await say({ "nostreka.paused": null });
  world.answer = async input => {
    if (input.lookup) return null;
    grants.remove(work, grants.read(work).grants[0].id);
    return denied(input);
  };
  assert.deepEqual(await run({ commandId: "two" }), { allowed: false, reason: "manual" });
});

// Catches a home on its own server that refuses its paired devices the setting, which they take for an older home and hide.
test("a paired device reaches the consents of a home that serves it directly", { timeout: 20000 }, async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-grants-"));
  const tet = new URL("../build/seszat/tet/", import.meta.url).href;
  // Asks the way a paired device does, as soon as the home listens.
  const asks = `import { workHosts as open } from "${tet}work-hosts.mjs?real";
    export function workHosts(file, home, changed, connect, ...rest) {
      const ask = async () => {
        const { status, data } = await connect.request({ method: "delivery", spaceId: "personal", params: {} }, AbortSignal.timeout(5000));
        const jobs = await connect.request({ method: "delivery", spaceId: "personal", params: { job: {} } }, AbortSignal.timeout(5000));
        console.log("ANSWER " + JSON.stringify([status, data.value ?? data.error, jobs.data.value ?? jobs.data.error]));
      };
      setTimeout(ask, 500);
      return open(file, home, changed, connect, ...rest);
    }`;
  const hooks = `import { registerHooks } from "node:module";
    registerHooks({ resolve: (name, context, next) => name === "./work-hosts.mjs" && context.parentURL.endsWith("/tet/service.mjs")
      ? { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(asks)}), shortCircuit: true } : next(name, context) });`;
  const config = join(dir, "config.json"), secret = () => randomBytes(32).toString("base64url");
  fs.writeFileSync(config, JSON.stringify({ owner: "local:home", homeEnvironmentId: "home", tetOnly: true, socket: join(dir, "tet.sock"), devices: [secret()],
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: secret() } }] }), { mode: 0o600 });
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(hooks), fileURLToPath(tet + "main.mjs"), config],
    { env: { PATH: process.env.PATH, HOME: dir, NOSTREKA_HOME: dir }, stdio: ["ignore", "pipe", "inherit"] });
  t.after(async () => {
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let answer;
  for await (const line of createInterface({ input: child.stdout })) if (line.startsWith("ANSWER ")) { answer = JSON.parse(line.slice(7)); break; }
  assert.deepEqual(answer, [200, { grants: [], hosts: [] }, { grants: [], hosts: [] }]);
});

test("a computer names its GitHub repositories, its account and the default branch", async () => {
  const project = (key, more) => ({ workspaceRoot: "/code/" + key, repositoryIdentity: key && { canonicalKey: key }, ...more });
  const asked = [];
  const client = { shell: { getSnapshot: async () => ({ projects: [project("github.com/Studio/App"), project("github.com/studio/app"), project("git.example/studio/app"),
    project("github.com/studio/old", { archivedAt: "2026-01-01T00:00:00Z" }), project(null)] }) },
  rpc: async (method, input) => {
    asked.push([method, input.repository ?? input.cwd]);
    // Like the engine, it leaves out a remote branch that is also checked out here unless asked for it.
    return method === "vcs.listRefs" ? { refs: [{ name: "origin/HEAD", remoteName: "origin" }, { name: "origin/next", remoteName: "origin", isDefault: false },
      ...input.includeMatchingRemoteRefs ? [{ name: "origin/main", remoteName: "origin", isDefault: true }] : []] } : { accountId: "1", viewer: "ada" };
  } };
  assert.deepEqual(await deliveryTargets(client), { repositories: [repository] });
  assert.deepEqual(await deliveryTargets(client, { repository }), { repository, accountId: "1", account: "ada", base: "main", branches: ["next", "main"] });
  assert.deepEqual(asked, [["pullRequests.routingIdentity", "studio/app"], ["vcs.listRefs", "/code/github.com/Studio/App"]]);
  await assert.rejects(deliveryTargets(client, { repository: "github.com/other/app" }), refused(404));
});
