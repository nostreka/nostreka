// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { threadEvent, threadNotices } from "../build/seszat/client/notices.mjs";
import { freshNotices, noticeText, spaceActivity } from "../build/seszat/client/view/integration.js";
import { hostNotifier } from "../build/seszat/connect/notifier.mjs";
import { notificationPlaintext, notificationWindow, notifyMessage, openBox, sealBox } from "../build/seszat/shared/notify.mjs";
import { serveRemote } from "../build/seszat/shared/remote.mjs";
import { createMatters } from "../build/seszat/tet/matters.mjs";
import { contactEvents, matterCardEvent, tetNotifier } from "../build/seszat/tet/notifier.mjs";
import { threadNavigation } from "../build/seszat/web/host.mjs";

const vector = JSON.parse(readFileSync(new URL("./fixtures/notify-box-v1.json", import.meta.url), "utf8"));
const host = { name: "Test", environmentId: "environment-1", url: "https://host.invalid", auth: { type: "bearer", token: "test" } };

function phone() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { publicKey: ecdh.getPublicKey().toString("base64url"), privateKey: ecdh.getPrivateKey().toString("base64url") };
}

async function until(check) {
  for (const end = Date.now() + 3000; !check();) {
    if (Date.now() > end) throw new Error("Timed out.");
    await delay(10);
  }
}

// Catches any drift from the box format the phone's Notification Service Extension decrypts,
// and a box too large for Connect's 3,584-character limit.
test("the notification box matches the published reference vector", () => {
  const { device, ephemeralPrivateKey, eventId, plaintext, box, boxJson } = vector;
  assert.equal(sealBox(device.publicKey, eventId, plaintext,
    { ephemeral: ephemeralPrivateKey, iv: Buffer.from(boxJson.iv, "base64url") }), box);
  assert.deepEqual(openBox(device.privateKey, eventId, box), plaintext);
  // The event ID is bound, so Connect cannot move a box to another event.
  assert.throws(() => openBox(device.privateKey, eventId.slice(1), box));
  const fresh = sealBox(device.publicKey, eventId, plaintext);
  assert.notEqual(fresh, box);
  assert.deepEqual(openBox(device.privateKey, eventId, fresh), plaintext);
  const long = notificationPlaintext({ ...plaintext, title: "ż".repeat(500), body: "\"Zażółć\"\n\u0007🚀".repeat(2000) });
  assert.match(long.body, /…$/);
  assert.ok(sealBox(device.publicKey, eventId, long).length <= 3584);
  // Seszat does not bound its IDs: the text and then the request ID give way, and IDs that
  // cannot fit at all skip the event rather than reach Connect.
  const tight = notificationPlaintext({ ...plaintext, threadId: "t".repeat(1750) });
  assert.deepEqual([tight.title, tight.body, tight.requestId], ["", "", undefined]);
  assert.ok(sealBox(device.publicKey, eventId, tight).length <= 3584);
  assert.equal(notificationPlaintext({ ...plaintext, threadId: "t".repeat(2400) }), null);
  assert.equal(notifyMessage({ eventId, kind: "question", conversation: "c", plaintext: { ...plaintext, threadId: "t".repeat(2400) },
    keys: [{ device: "phone", publicKey: device.publicKey, kinds: ["question"] }] }), null);
});

// Catches a host storing a malformed key, accepting one where it cannot notify, or keeping kinds it never raises.
test("a phone registers its notification key only where the host route offers it", async () => {
  function serve(options) {
    const waiting = new Map();
    const channel = { active: true, async send(reply) { waiting.get(reply.id)?.(reply); } };
    serveRemote(channel, { current: () => true, ...options });
    let id = 0;
    return message => new Promise(resolve => {
      waiting.set(++id, resolve);
      channel.onmessage({ id, ...message });
    });
  }
  const stored = [];
  const call = serve({ host, notifications: async key => { stored.push(key); } });
  const { publicKey } = phone();
  assert.equal((await call({ hello: true })).host.notifications, true);
  assert.equal((await call({ notificationKey: { publicKey, kinds: ["question", "finished", "tet-message"] } })).ok, true);
  assert.deepEqual(stored, [{ publicKey, kinds: ["question", "finished"] }]);
  const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
  const compressed = Buffer.concat([Buffer.from([2]), Buffer.from(publicKey, "base64url").subarray(1, 33)]).toString("base64url");
  for (const notificationKey of [
    { publicKey: offCurve, kinds: ["question"] },
    { publicKey: compressed, kinds: ["question"] },
    { publicKey: publicKey + "=", kinds: ["question"] },
    { publicKey, kinds: ["everything"] },
    { publicKey, kinds: ["question", "question"] },
    { publicKey, kinds: "question" },
    { publicKey, kinds: ["question"], device: "another-phone" },
    publicKey,
  ]) assert.equal((await call({ notificationKey })).error, true, JSON.stringify(notificationKey));
  assert.equal(stored.length, 1);

  const plain = serve({ host });
  assert.equal((await plain({ hello: true })).host.notifications, undefined);
  assert.equal((await plain({ notificationKey: { publicKey, kinds: ["question"] } })).error, true);

  const tetOptions = { tet: { owner: "owner", homeEnvironmentId: "home", request: async () => ({}) } };
  const tetStored = [];
  const tet = serve({ ...tetOptions, notifications: async key => { tetStored.push(key); } });
  assert.equal((await tet({ hello: true })).tet.notifications, true);
  assert.equal((await tet({ notificationKey: { publicKey, kinds: ["question", "tet-message", "tet-card", "tet-reminder"] } })).ok, true);
  assert.deepEqual(tetStored, [{ publicKey, kinds: ["tet-message", "tet-card", "tet-reminder"] }]);

  const plainTet = serve(tetOptions);
  assert.equal((await plainTet({ hello: true })).tet.notifications, undefined);
  assert.equal((await plainTet({ notificationKey: { publicKey, kinds: ["tet-message"] } })).error, true);
  assert.equal(tetStored.length, 1);
});

const at = "2026-12-20T12:00:00.000Z";
const shell = fields => ({ id: "thread", title: "Thread", lineage: {}, status: "completed", latestRunId: "run-1",
  latestRunCompletedAt: at, updatedAt: at, pendingRuntimeRequest: null, pendingBackgroundTasks: [], settledOverride: null, ...fields });

// Catches a phone hearing about work Seszat does not show as waiting or done, or missing a wait it does show.
test("thread events follow the awareness phases and skip delegated work", () => {
  const event = fields => {
    const result = threadEvent(shell(fields));
    return result && [result.kind, result.key];
  };
  const question = { id: "r1", kind: "user_input", createdAt: at };
  assert.deepEqual(event({ status: "running", pendingRuntimeRequest: question }), ["question", "r1"]);
  assert.deepEqual(event({ status: "running", pendingRuntimeRequest: { id: "r2", kind: "command", createdAt: at } }), ["approval", "r2"]);
  assert.equal(event({ status: "running", pendingRuntimeRequest: { id: "r3", kind: "auth_refresh", createdAt: at } }), null);
  assert.deepEqual(event({ status: "running", pendingBackgroundTasks: [
    { taskId: "a", kind: "command", needsUserAction: true, needsUserActionAt: "2026-12-20T11:00:00.000Z" },
    { taskId: "b", kind: "command", needsUserAction: true, needsUserActionAt: at },
  ] }), ["question", `background:b@${at}`]);
  assert.deepEqual(event({}), ["finished", "run-1"]);
  assert.deepEqual(event({ status: "failed" }), ["failed", "run-1"]);
  for (const fields of [
    { status: "running" }, { status: "idle" }, { status: "cancelled" }, { status: "interrupted" },
    { activityRunStatus: "running" },
    { latestRunStopRequested: true },
    { latestRunQuiet: true },
    { background: true }, { background: true, status: "failed" },
    { settledOverride: "settled" },
    { status: "failed", settledOverride: "settled" },
    { pendingBackgroundTasks: [{ taskId: "s", kind: "subagent" }] },
    { pendingBackgroundTasks: [{ taskId: "c", kind: "command", awaited: true }] },
    { latestRunBackgroundWake: true, pendingBackgroundTasks: [{ taskId: "m", kind: "monitor" }] },
    { lineage: { relationshipToParent: "subagent" } },
    { lineage: { sideChat: true } },
    { lineage: { workflowStep: true } },
    { id: "maintenance-work:1" },
    // Tet's own threads and delegated work reach the phone through their source, even a question.
    { pendingRuntimeRequest: question, delegatedFrom: { environmentId: "e", threadId: "t", title: "Parent" } },
    { pendingRuntimeRequest: question, applicationAgent: { agentId: "tet", sessionId: "s" } },
  ]) assert.equal(event(fields), null, JSON.stringify(fields));
  // A pull-request watch does not hold a monitor's progress wake.
  assert.deepEqual(event({ latestRunBackgroundWake: true,
    pendingBackgroundTasks: [{ taskId: "pull-request-watch:1", kind: "monitor" }] }), ["finished", "run-1"]);
});

// Catches a subagent waiting for an approval nobody hears about, a notification the phone cannot open because the
// request is not in the parent, or one for what the parent agent handles itself.
test("a subagent's approval is announced once for the thread that started it", async t => {
  const { notifier } = scratch(t);
  const a = phone();
  const sent = [];
  const createdAt = new Date(Date.now() + 60_000).toISOString();
  const child = (id, kind, parentThreadId = "parent", fields) => shell({ id, title: "Clean build", status: "running",
    lineage: { relationshipToParent: "subagent", parentThreadId }, pendingRuntimeRequest: { id: "r-" + id, kind, createdAt }, ...fields });
  const client = fakeClient({ child: { thread: { id: "child" },
    runtimeRequests: [{ id: "r-child", kind: "command", status: "pending", responseCapability: { type: "live" } }],
    turnItems: [{ threadId: "child", type: "approval_request", requestId: "r-child", requestKind: "command", prompt: "rm -rf build" }] } });
  const current = notifier({ send: async message => { sent.push(message); return true; }, createClient: () => client });
  current.register("phone-a", { publicKey: a.publicKey, kinds: ["question", "approval", "failed", "finished"] });
  current.setHost(local);
  const parent = shell({ id: "parent", title: "Ship release", status: "running" });
  const threads = [child("child", "command"), child("asks", "user_input"), child("orphan", "command", "gone"),
    child("nested", "command", "child"), child("tets", "command", "tet"),
    child("ended", "command", "parent", { status: "completed", pendingRuntimeRequest: null, latestRunCompletedAt: createdAt }),
    shell({ id: "tet", status: "running", applicationAgent: { agentId: "tet" } }), parent];
  // A background parent silences its children. Only its shell changes when the approval brings it back.
  client.push(threads.map(thread => thread === parent ? { ...parent, background: true } : thread));
  await delay(100);
  assert.equal(sent.length, 0);
  client.push(threads);
  await until(() => sent.length === 1);
  client.push(threads.map(thread => ({ ...thread, title: thread.title + "!" })));
  await delay(150);
  assert.equal(sent.length, 1);
  const { sentAt, ...message } = openBox(a.privateKey, sent[0].eventId, sent[0].recipients[0].box);
  assert.deepEqual(message, { kind: "approval", title: "Ship release", body: "Clean build\nrm -rf build",
    environmentId: "environment-1", threadId: "parent" });
});

function fakeClient(projections) {
  const queue = [];
  let wake;
  const client = {
    async connect() {},
    async close() {},
    async rpc() { return { people: [], environmentOwnerSubject: null, selfSubject: null }; },
    reads: 0,
    threads: { list: async () => [], getSnapshot: async id => { client.reads++; return { projection: await projections[id] }; } },
    shell: {
      async *subscribe({ signal }) {
        while (!signal.aborted) {
          if (queue.length) yield { item: { kind: "snapshot" }, state: { snapshot: { threads: queue.shift() } } };
          else await new Promise(resolve => { wake = resolve; signal.addEventListener("abort", resolve, { once: true }); });
        }
      },
    },
    push(threads) { queue.push(threads); wake?.(); },
  };
  return client;
}

const local = { url: "http://127.0.0.1:1", auth: { type: "bearer", token: "local" }, personal: true };
const asking = (threadId, requestId) => ({ thread: { id: threadId },
  runtimeRequests: [{ id: requestId, kind: "user_input", status: "pending", responseCapability: { type: "live" } }],
  turnItems: [{ threadId, type: "user_input_request", requestId, title: "Question",
    questions: [{ id: "q", question: "Which branch should I use?" }] }] });

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-notify-"));
  const notifiers = [];
  t.after(() => {
    for (const notifier of notifiers) notifier.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const options = { file: join(dir, "notifications.sqlite"), work: join(dir, "work.sqlite"), environmentId: "environment-1" };
  return { dir, notifier: more => { const notifier = hostNotifier({ ...options, ...more }); notifiers.push(notifier); return notifier; } };
}

// Catches a second send of the same event when the session changes, or the worker restarts,
// before Connect has taken the first.
test("an event in flight is never sent again by a new session or a restarted worker", async t => {
  const { notifier } = scratch(t);
  const a = phone();
  const sends = [], pending = Promise.withResolvers();
  const send = message => { sends.push(message); return pending.promise; };
  const done = shell({ id: "done", latestRunCompletedAt: new Date(Date.now() + 60_000).toISOString(),
    latestVisibleMessage: { role: "assistant", text: "All green." } });
  const clients = [fakeClient({}), fakeClient({}), fakeClient({})];
  const first = notifier({ send, createClient: () => clients.shift() });
  first.register("phone-a", { publicKey: a.publicKey, kinds: ["finished"] });
  const [one, two, three] = clients;
  first.setHost(local);
  one.push([done]);
  await until(() => sends.length === 1);
  first.setHost({ ...local, auth: { type: "bearer", token: "renewed" } });
  two.push([done]);
  const restarted = notifier({ send, createClient: () => three });
  restarted.setHost(local);
  three.push([done]);
  await delay(200);
  pending.resolve(true);
  await delay(100);
  assert.equal(sends.length, 1);
});

// Catches a failed hand-off that the ended session released but no session tried again,
// and retries beyond the bound or under a new event ID.
test("the current session retries an event an earlier session released, within the bound", async t => {
  const { notifier } = scratch(t);
  const a = phone();
  const sends = [], first = Promise.withResolvers();
  const send = message => { sends.push(message); return sends.length === 1 ? first.promise : Promise.resolve(false); };
  const done = shell({ id: "done", latestRunCompletedAt: new Date(Date.now() + 60_000).toISOString(),
    latestVisibleMessage: { role: "assistant", text: "All green." } });
  const clients = [fakeClient({}), fakeClient({})];
  const [one, two] = clients;
  const current = notifier({ send, createClient: () => clients.shift(), retryEvery: 20 });
  current.register("phone-a", { publicKey: a.publicKey, kinds: ["finished"] });
  current.setHost(local);
  one.push([done]);
  await until(() => sends.length === 1);
  current.setHost({ ...local, auth: { type: "bearer", token: "renewed" } });
  two.push([done]);
  await delay(100);
  first.resolve(false);
  await until(() => sends.length === 5);
  await delay(200);
  assert.equal(sends.length, 5);
  assert.equal(new Set(sends.map(m => m.eventId)).size, 1);
});

// Catches a retry that sends a newer event of the same thread, one whose reservation failed,
// instead of waiting for the thread to change.
test("a retry sends only the released event, never a newer one whose reservation failed", async t => {
  const { dir, notifier } = scratch(t);
  const a = phone();
  const sends = [], logged = [];
  const send = async message => { sends.push(message); return sends.length > 1; };
  const client = fakeClient({});
  const current = notifier({ send, log: line => logged.push(line), createClient: () => client, retryEvery: 300 });
  current.register("phone-a", { publicKey: a.publicKey, kinds: ["finished"] });
  current.setHost(local);
  const at = Date.now() + 60_000;
  const done = shell({ id: "done", latestRunCompletedAt: new Date(at).toISOString() });
  client.push([done]);
  await until(() => sends.length === 1);
  // The hand-off of the first run failed. Recording the next run fails once too.
  const db = new DatabaseSync(join(dir, "notifications.sqlite"));
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON notification_sent WHEN NEW.eventId != '${sends[0].eventId}'
    BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
  const next = { ...done, latestRunId: "run-2", latestRunCompletedAt: new Date(at + 1000).toISOString() };
  client.push([next]);
  await until(() => logged.length === 1);
  db.exec("DROP TRIGGER fail");
  db.close();
  await delay(1000);
  assert.equal(sends.length, 1);
  // A change of the thread tries the new run again.
  client.push([{ ...next, title: "Renamed" }]);
  await until(() => sends.length === 2);
  assert.notEqual(sends[1].eventId, sends[0].eventId);
});

// Catches a record from the earlier layout failing every reservation, its events going out again,
// or a rebuild that fails halfway and leaves an empty record behind an old cursor.
test("a record in the earlier layout is rebuilt and announces only new events", async t => {
  const { dir, notifier } = scratch(t);
  const a = phone();
  const since = Date.now() - 3_600_000;
  const old = new DatabaseSync(join(dir, "notifications.sqlite"));
  old.exec(`CREATE TABLE notification_keys (device TEXT PRIMARY KEY, publicKey TEXT NOT NULL, kinds TEXT NOT NULL);
    CREATE TABLE notification_sent (eventId TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE notification_state (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);
  old.prepare("INSERT INTO notification_keys VALUES ('phone-a', ?, '[\"finished\"]')").run(a.publicKey);
  old.prepare("INSERT INTO notification_state VALUES ('since', ?)").run(since);
  old.prepare("INSERT INTO notification_sent VALUES ('earlier', ?)").run(Date.now());
  // The cursor update fails between dropping and recreating the record.
  old.exec("CREATE TRIGGER fail BEFORE UPDATE ON notification_state BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  const sent = [];
  const client = fakeClient({});
  const options = { send: async message => { sent.push(message); return true; }, createClient: () => client };
  assert.throws(() => notifier(options), /disk I\/O error/);
  assert.deepEqual(old.prepare("SELECT eventId FROM notification_sent").all().map(({ eventId }) => eventId), ["earlier"]);
  assert.equal(old.prepare("SELECT value FROM notification_state WHERE name='since'").get().value, since);
  old.exec("DROP TRIGGER fail");
  old.close();
  const current = notifier(options);
  current.setHost(local);
  const done = shell({ id: "done", latestRunCompletedAt: new Date(Date.now() - 60_000).toISOString() });
  client.push([done]);
  await delay(100);
  assert.equal(sent.length, 0);
  client.push([{ ...done, latestRunId: "run-2", latestRunCompletedAt: new Date(Date.now() + 60_000).toISOString() }]);
  await until(() => sent.length === 1);
});

// Catches content sealed for a key that was replaced or removed while the question text loaded.
test("the keys are read again after the text loads", async t => {
  const { notifier } = scratch(t);
  const a = phone(), rotated = phone(), b = phone();
  const sent = [];
  const loaded = Promise.withResolvers();
  const client = fakeClient({ asks: loaded.promise });
  const current = notifier({ send: async message => { sent.push(message); return true; }, createClient: () => client });
  current.register("phone-a", { publicKey: a.publicKey, kinds: ["question"] });
  current.register("phone-b", { publicKey: b.publicKey, kinds: ["question"] });
  current.setHost(local);
  client.push([shell({ id: "asks", status: "running",
    pendingRuntimeRequest: { id: "r1", kind: "user_input", createdAt: new Date(Date.now() + 60_000).toISOString() } })]);
  await until(() => client.reads === 1);
  current.register("phone-a", { publicKey: rotated.publicKey, kinds: ["question"] });
  current.retain(["phone-a"]);
  loaded.resolve(asking("asks", "r1"));
  await until(() => sent.length === 1);
  const [{ eventId, recipients }] = sent;
  assert.deepEqual(recipients.map(r => r.device), ["phone-a"]);
  assert.equal(openBox(rotated.privateKey, eventId, recipients[0].box).body, "Which branch should I use?");
  assert.throws(() => openBox(a.privateKey, eventId, recipients[0].box));
});

// Catches a repeated notification after a restart, a box for a phone that did not ask for the kind,
// a notification for Tet's job or another person's thread, and raw IDs or titles reaching Connect.
test("each event reaches the phones that want its kind once, across restarts", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-notify-"));
  const notifiers = [];
  t.after(() => {
    for (const notifier of notifiers) notifier.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, "notifications.sqlite"), work = join(dir, "work.sqlite");
  const jobs = new DatabaseSync(work);
  jobs.exec("CREATE TABLE jobs (grantId TEXT, commandId TEXT, space TEXT, threadId TEXT UNIQUE, messageId TEXT)");
  jobs.prepare("INSERT INTO jobs VALUES ('grant', 'command', 'personal', 'tet-job', 'message')").run();
  jobs.close();
  const sent = [];
  const send = async message => { sent.push(message); return true; };
  const a = phone(), b = phone();
  const later = new Date(Date.now() + 60_000).toISOString(), earlier = new Date(Date.now() - 60_000).toISOString();
  const projections = {
    asks: asking("asks", "r1"),
    "tet-job": asking("tet-job", "r3"),
    approves: { thread: { id: "approves" }, runtimeRequests: [{ id: "r2", kind: "command", status: "pending", responseCapability: { type: "live" } }],
      turnItems: [{ threadId: "approves", type: "approval_request", requestId: "r2", requestKind: "command", prompt: "Run rm -rf build?" }] },
  };
  const threads = [
    shell({ id: "asks", title: "Fix login", status: "running", pendingRuntimeRequest: { id: "r1", kind: "user_input", createdAt: later } }),
    shell({ id: "approves", title: "Clean build", status: "running", pendingRuntimeRequest: { id: "r2", kind: "command", createdAt: later } }),
    shell({ id: "done", title: "Ship release", latestRunCompletedAt: later, latestVisibleMessage: { role: "assistant", text: "All green." } }),
    shell({ id: "fails", status: "failed", latestRunCompletedAt: later, lastError: "Out of memory." }),
    shell({ id: "old", latestRunCompletedAt: earlier }),
    shell({ id: "tet-job", status: "running", pendingRuntimeRequest: { id: "r3", kind: "user_input", createdAt: later } }),
    shell({ id: "shared", ownerSubject: "someone-else", latestRunCompletedAt: later }),
  ];

  const firstClient = fakeClient(projections);
  const first = hostNotifier({ file, work, environmentId: "environment-1", send, createClient: () => firstClient });
  notifiers.push(first);
  first.register("phone-a", { publicKey: a.publicKey, kinds: ["question", "finished"] });
  first.register("phone-b", { publicKey: b.publicKey, kinds: ["approval"] });
  first.setHost(local);
  firstClient.push(threads);
  await until(() => sent.length === 3);
  await delay(100);
  first.close();
  notifiers.length = 0;
  assert.deepEqual(sent.map(m => m.kind).sort(), ["approval", "finished", "question"]);
  const of = kind => sent.find(m => m.kind === kind);
  assert.deepEqual(of("question").recipients.map(r => r.device), ["phone-a"]);
  assert.deepEqual(of("finished").recipients.map(r => r.device), ["phone-a"]);
  assert.deepEqual(of("approval").recipients.map(r => r.device), ["phone-b"]);
  const open = (key, kind) => openBox(key.privateKey, of(kind).eventId, of(kind).recipients[0].box);
  assert.deepEqual({ ...open(a, "question"), sentAt: null }, { kind: "question", title: "Fix login", body: "Which branch should I use?",
    environmentId: "environment-1", threadId: "asks", requestId: "r1", sentAt: null });
  assert.equal(open(b, "approval").body, "Run rm -rf build?");
  assert.equal(open(a, "finished").body, "All green.");
  assert.throws(() => openBox(b.privateKey, of("question").eventId, of("question").recipients[0].box));
  // Connect sees opaque IDs only.
  assert.doesNotMatch(JSON.stringify(sent.map(({ recipients, ...rest }) => rest)), /environment-1|asks|approves|done|Fix login/);
  // Both travel in APNs headers and the payload: short and URL-safe.
  for (const { eventId, conversation } of sent) assert.match(eventId + conversation, /^[\w-]{86}$/);

  // After a restart, the same events stay sent. The next run is a new event.
  const secondClient = fakeClient(projections);
  const second = hostNotifier({ file, work, environmentId: "environment-1", send, createClient: () => secondClient });
  notifiers.push(second);
  second.setHost(local);
  secondClient.push(threads);
  await delay(200);
  assert.equal(sent.length, 3);
  secondClient.push(threads.map(t => t.id === "done" ? { ...t, latestRunId: "run-2" } : t));
  await until(() => sent.length === 4);
  assert.equal(sent[3].kind, "finished");
  assert.notEqual(sent[3].eventId, of("finished").eventId);
  // A phone without a route loses its key.
  second.retain(["phone-b"]);
  secondClient.push(threads.map(t => t.id === "done" ? { ...t, latestRunId: "run-3" } : t));
  await delay(200);
  assert.equal(sent.length, 4);
});

// Catches wake messages, private event turns, interim/active replies or internal notices
// reaching the phone, or a real Tet reply, say, reminder, question or matter card state being missed.
test("Tet contact and matter card events filter wake, internal and interim turns and emit each kind", () => {
  const threadId = "tet-thread";
  const projection = {
    thread: { id: threadId },
    runs: [
      { id: "run-person", threadId, userMessageId: "u1", status: "completed", completedAt: at },
      { id: "run-active", threadId, userMessageId: "u2", status: "running" },
      { id: "run-phased", threadId, userMessageId: "u3", status: "completed", completedAt: at },
      { id: "run-unphased", threadId, userMessageId: "u4", status: "completed", completedAt: at },
      { id: "run-event", threadId, status: "running", applicationEvent: { agentId: "tet", eventId: "matter/1", kind: "matter" } },
      { id: "run-wake", threadId, userMessageId: "tet-event:check-1", status: "completed", completedAt: at },
      { id: "run-db-event", threadId, status: "completed", completedAt: at },
    ],
    messages: [
      { id: "u1", threadId, role: "user", text: "Hi Tet", createdAt: at },
      { id: "tet-event:check-1", threadId, role: "user", text: "[Matter check]", createdAt: at },
      { id: "tet-event:assistant", threadId, role: "assistant", text: "Should never notify", createdAt: at },
      { id: "m-reply", threadId, runId: "run-person", role: "assistant", text: "Cześć, już sprawdzam.", createdAt: at },
      { id: "m-active-progress", threadId, runId: "run-active", role: "assistant", text: "Sprawdzam kalendarz…", createdAt: at },
      { id: "m-streaming", threadId, runId: "run-active", role: "assistant", text: "Partial...", streaming: true, createdAt: at },
      { id: "m-commentary", threadId, runId: "run-phased", role: "assistant", text: "Checking...", createdAt: at },
      { id: "m-partial", threadId, runId: "run-phased", role: "assistant", text: "Still working...", createdAt: at },
      { id: "m-phased-final", threadId, runId: "run-phased", role: "assistant", text: "Gotowe po fazach.", createdAt: at },
      { id: "m-unphased-interim", threadId, runId: "run-unphased", role: "assistant", text: "Sprawdzam kalendarz…", createdAt: at },
      { id: "m-unphased-final", threadId, runId: "run-unphased", role: "assistant", text: "Masz spotkanie o 15:00.", createdAt: at },
      { id: "m-private", threadId, runId: "run-event", role: "assistant", text: "Private thought", createdAt: at },
      { id: "m-wake-reply", threadId, runId: "run-wake", role: "assistant", text: "Internal wake output", createdAt: at },
      { id: "m-db-event", threadId, runId: "run-db-event", role: "assistant", text: "DB-marked event turn", createdAt: at },
      { id: "m-hidden", threadId, runId: "run-person", role: "assistant", text: "Hidden turn item", createdAt: at },
      { id: "m-say", threadId, runId: "run-event", role: "assistant", text: "Pomocnik skończył raport.",
        applicationEvent: { agentId: "tet", eventId: "matter/1" }, createdAt: at },
      { id: "m-reminder", threadId, role: "system", createdBy: "system", creationSource: "sdk",
        applicationEvent: { agentId: "tet", eventId: "reminder/r1/2026-12-20T12:00:00.000Z" },
        text: "Wyłącz piekarnik", createdAt: at },
      { id: "m-integration", threadId, role: "system", createdBy: "system", creationSource: "sdk",
        applicationEvent: { agentId: "tet", eventId: "integration/img-1" }, text: "Weather · radar", createdAt: at },
      { id: "m-sent-ask", threadId, role: "system", createdBy: "system", creationSource: "sdk",
        applicationEvent: { agentId: "tet", eventId: "sent-ask:1" }, text: "Ala\nKiedy?", createdAt: at },
      { id: "m-notif", threadId, role: "assistant", notification: { kind: "system" }, text: "Internal", createdAt: at },
    ],
    turnItems: [
      { threadId, type: "assistant_message", messageId: "m-reply", runId: "run-person", status: "completed", text: "Cześć, już sprawdzam.", completedAt: at },
      { threadId, type: "assistant_message", messageId: "m-active-progress", runId: "run-active", status: "completed", text: "Sprawdzam kalendarz…", completedAt: at },
      { threadId, type: "assistant_message", messageId: "m-commentary", runId: "run-phased", status: "completed", phase: "commentary", text: "Checking...", completedAt: at },
      { threadId, type: "assistant_message", messageId: "m-partial", runId: "run-phased", status: "completed", phase: "partial_answer", text: "Still working...", completedAt: at },
      { threadId, type: "assistant_message", messageId: "m-phased-final", runId: "run-phased", status: "completed", phase: "final_answer", text: "Gotowe po fazach.", completedAt: at },
      { threadId, type: "assistant_message", messageId: "m-unphased-interim", runId: "run-unphased", status: "completed", text: "Sprawdzam kalendarz…", completedAt: at },
      { threadId, type: "assistant_message", messageId: "m-unphased-final", runId: "run-unphased", status: "completed", text: "Masz spotkanie o 15:00.", completedAt: at },
      { threadId, type: "assistant_message", messageId: "m-hidden", runId: "run-person", status: "completed", text: "Hidden turn item", completedAt: at },
      { threadId, type: "user_input_request", requestId: "q-1", title: "Wybór", questions: [{ id: "q", question: "Który termin?" }] },
    ],
    visibleTurnItems: [
      { sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "m-reply", runId: "run-person", status: "completed", text: "Cześć, już sprawdzam.", completedAt: at } },
      { sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "m-active-progress", runId: "run-active", status: "completed", text: "Sprawdzam kalendarz…", completedAt: at } },
      { sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "m-commentary", runId: "run-phased", status: "completed", phase: "commentary", text: "Checking...", completedAt: at } },
      { sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "m-partial", runId: "run-phased", status: "completed", phase: "partial_answer", text: "Still working...", completedAt: at } },
      { sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "m-phased-final", runId: "run-phased", status: "completed", phase: "final_answer", text: "Gotowe po fazach.", completedAt: at } },
      { sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "m-unphased-interim", runId: "run-unphased", status: "completed", text: "Sprawdzam kalendarz…", completedAt: at } },
      { sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "m-unphased-final", runId: "run-unphased", status: "completed", text: "Masz spotkanie o 15:00.", completedAt: at } },
    ],
    runtimeRequests: [
      { id: "q-1", kind: "user_input", status: "pending", createdAt: at, responseCapability: { type: "live" } },
    ],
  };

  const events = contactEvents(projection, { isEventRun: id => id === "run-db-event" });
  assert.deepEqual(
    events.map(({ kind, key, body, requestId }) => ({ kind, key, body, ...(requestId && { requestId }) })),
    [
      { kind: "tet-message", key: "reply:run-person", body: "Cześć, już sprawdzam." },
      { kind: "tet-message", key: "reply:run-phased", body: "Gotowe po fazach." },
      { kind: "tet-message", key: "reply:run-unphased", body: "Masz spotkanie o 15:00." },
      { kind: "tet-message", key: "event:matter/1", body: "Pomocnik skończył raport." },
      { kind: "tet-reminder", key: "reminder:reminder/r1/2026-12-20T12:00:00.000Z", body: "Wyłącz piekarnik" },
      { kind: "tet-message", key: "question:q-1", body: "Który termin?", requestId: "q-1" },
    ],
  );

  // Also without turn items (messages-only): an interim message before the final one yields only the final text,
  // ordered by createdAt then ordinal rather than loop order.
  const earlierAt = "2026-12-20T11:59:00.000Z";
  const messagesOnly = {
    thread: { id: threadId },
    runs: [{ id: "r-only", threadId, userMessageId: "u", status: "completed", completedAt: at }],
    messages: [
      { id: "i2", threadId, runId: "r-only", role: "assistant", text: "Odpowiedź końcowa.", createdAt: at },
      { id: "i1", threadId, runId: "r-only", role: "assistant", text: "Sprawdzam…", createdAt: earlierAt },
    ],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
  };
  assert.deepEqual(
    contactEvents(messagesOnly).map(({ kind, key, body }) => ({ kind, key, body })),
    [{ kind: "tet-message", key: "reply:r-only", body: "Odpowiedź końcowa." }],
  );

  // An un-itemized partial_answer alongside an itemized final in one completed run must announce only the final,
  // and viewing the same run through a bounded snapshot (items pruned) vs full snapshot yields the same key.
  const fullRun = {
    thread: { id: threadId },
    runs: [{ id: "r-mixed", threadId, userMessageId: "u-mixed", status: "completed", completedAt: at }],
    messages: [
      { id: "a-1", threadId, runId: "r-mixed", role: "assistant", text: "Checking your calendar first.", createdAt: earlierAt },
      { id: "a-2", threadId, runId: "r-mixed", role: "assistant", text: "You are free at 15:00.", createdAt: at },
    ],
    turnItems: [
      { threadId, type: "assistant_message", messageId: "a-2", runId: "r-mixed", status: "completed", phase: "final_answer",
        text: "You are free at 15:00.", completedAt: at },
    ],
    visibleTurnItems: [
      { sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "a-2", runId: "r-mixed",
        status: "completed", phase: "final_answer", text: "You are free at 15:00.", completedAt: at } },
    ],
    runtimeRequests: [],
  };
  const boundedRun = { ...fullRun, turnItems: [], visibleTurnItems: [] };
  assert.deepEqual(
    contactEvents(fullRun).map(({ kind, key, body }) => ({ kind, key, body })),
    [{ kind: "tet-message", key: "reply:r-mixed", body: "You are free at 15:00." }],
  );
  assert.deepEqual(
    contactEvents(boundedRun).map(({ kind, key, body }) => ({ kind, key, body })),
    [{ kind: "tet-message", key: "reply:r-mixed", body: "You are free at 15:00." }],
  );
  // Without phases, an itemized interim line never beats a newer final message whose item has not landed yet.
  const lateItem = {
    ...fullRun,
    turnItems: [{ threadId, type: "assistant_message", messageId: "a-1", runId: "r-mixed", status: "completed",
      text: "Checking your calendar first.", completedAt: earlierAt }],
    visibleTurnItems: [{ sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "a-1",
      runId: "r-mixed", status: "completed", text: "Checking your calendar first.", completedAt: earlierAt } }],
  };
  assert.deepEqual(
    contactEvents(lateItem).map(({ kind, key, body }) => ({ kind, key, body })),
    [{ kind: "tet-message", key: "reply:r-mixed", body: "You are free at 15:00." }],
  );

  const cardAt = Date.parse(at);
  assert.deepEqual(
    matterCardEvent({ id: "m1", title: "Zakupy", state: "approval", stopping: false, cardAt,
      request: { id: "req-1", kind: "approval", prompt: "Wysłać zamówienie?" } }),
    { kind: "tet-card", subject: "card:m1", key: "m1:request:req-1", at: cardAt, title: "Zakupy",
      body: "Zakupy\nWysłać zamówienie?", requestId: "req-1" },
  );
  assert.deepEqual(
    matterCardEvent({ id: "m1", title: "Zakupy", state: "question", stopping: false, cardAt,
      request: { id: "req-2", kind: "question", questions: [{ question: "Jaki sklep?" }] } }),
    { kind: "tet-card", subject: "card:m1", key: "m1:request:req-2", at: cardAt, title: "Zakupy",
      body: "Zakupy\nJaki sklep?", requestId: "req-2" },
  );
  assert.deepEqual(
    matterCardEvent({ id: "m1", title: "Zakupy", state: "done", stopping: false, cardAt,
      run: { runId: "r1", status: "completed", delivered: true, report: { summary: "Lista gotowa." } } }),
    { kind: "tet-card", subject: "card:m1", key: "m1:result:r1", at: cardAt, title: "Zakupy",
      body: "Zakupy\nLista gotowa." },
  );
  assert.deepEqual(
    matterCardEvent({ id: "m1", title: "Zakupy", state: "failed", stopping: false, cardAt,
      run: { runId: "r2", status: "failed", delivered: true, reportRequired: true } }),
    { kind: "tet-card", subject: "card:m1", key: "m1:result:r2", at: cardAt, title: "Zakupy",
      body: "Zakupy\nThe helper run failed." },
  );
  // A hidden Space never leaks its title, prompt, failure detail or request ID.
  assert.deepEqual(
    matterCardEvent({ id: "m2", title: "Tajne", state: "approval", stopping: false, cardAt,
      request: { id: "req-secret", kind: "approval", prompt: "Sekret?" } }, false),
    { kind: "tet-card", subject: "card:m2", key: "m2:request:req-secret", at: cardAt, title: "Tet", body: "Approval needed." },
  );
  assert.deepEqual(
    matterCardEvent({ id: "m2", title: "Tajne", state: "failed", stopping: false, cardAt,
      run: { runId: "r3", status: "failed", delivered: true, report: { summary: "Tajny błąd" } } }, false),
    { kind: "tet-card", subject: "card:m2", key: "m2:result:r3", at: cardAt, title: "Tet", body: "The helper run failed." },
  );
  // Working, stopping and undelivered runs stay silent.
  assert.equal(matterCardEvent({ id: "m1", title: "Zakupy", state: "working", stopping: false, cardAt }), null);
  assert.equal(matterCardEvent({ id: "m1", title: "Zakupy", state: "approval", stopping: true, cardAt,
    request: { id: "req-1", kind: "approval", prompt: "Wysłać?" } }), null);
  assert.equal(matterCardEvent({ id: "m1", title: "Zakupy", state: "done", stopping: false, cardAt,
    run: { runId: "r1", status: "completed", delivered: false, report: { summary: "Pending" } } }), null);
  assert.equal(matterCardEvent({ id: "m1", title: "Zakupy", state: "failed", stopping: false, cardAt,
    run: { runId: "r2", status: "failed", delivered: false } }), null);
});

function fakeTetHome() {
  const queue = [];
  let wake;
  const home = {
    environmentId: "home-env",
    ready: true,
    generation: 1,
    client: {
      threads: {
        async *subscribe(_threadId, { signal }) {
          while (!signal.aborted) {
            if (queue.length) yield { state: { projection: queue.shift() } };
            else await new Promise(resolve => { wake = resolve; signal.addEventListener("abort", resolve, { once: true }); });
          }
        },
      },
    },
    push(projection) { queue.push(projection); wake?.(); },
  };
  return home;
}

test("a long daily report reaches the paired phone as a Tet message for the contact", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-report-"));
  const home = fakeTetHome(), device = phone(), threadId = "tet-contact";
  const sent = [];
  const notifier = tetNotifier({ file: join(dir, "notifications.sqlite"), home, contact: () => ({ threadId }),
    send: async message => { sent.push(message); return true; } });
  t.after(() => { notifier.close(); rmSync(dir, { recursive: true, force: true }); });
  notifier.register("phone", { publicKey: device.publicKey, kinds: ["tet-message"] });
  notifier.start();
  home.push({ thread: { id: threadId }, messages: [{
    id: "report", threadId, role: "system", createdBy: "system", creationSource: "sdk",
    applicationEvent: { agentId: "tet", eventId: "daily-report/2027-01-01" },
    text: "Raport dzienny " + "Pozycja. ".repeat(1000), createdAt: new Date(Date.now() + 1000).toISOString(),
  }] });
  await until(() => sent.length === 1);
  const [message] = sent;
  const payload = openBox(device.privateKey, message.eventId, message.recipients[0].box);
  assert.equal(payload.kind, "tet-message");
  assert.equal(payload.threadId, threadId);
  assert.match(payload.body, /^Raport dzienny/);
});

// Catches missing Tet kinds, wrong sender/routing fields, duplicate notifications after a restart,
// or failed hand-offs retrying beyond the bound or after revocation.
test("Tet notifies paired phones for messages, cards and reminders once across restarts", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-tet-notify-"));
  const file = join(dir, "notifications.sqlite");
  const notifiers = [];
  t.after(() => {
    for (const notifier of notifiers) notifier.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const a = phone();
  const threadId = "tet-contact-1";
  const sent = [];
  const send = async message => { sent.push(message); return true; };
  const later = Date.now() + 60_000;
  const laterIso = new Date(later).toISOString();
  const earlierIso = new Date(Date.now() - 60_000).toISOString();

  let currentCards = [
    { id: "m1", spaceId: "personal", title: "Rachunek", state: "approval", stopping: false, cardAt: later,
      request: { id: "card-req-1", kind: "approval", prompt: "Zapłacić fakturę?" } },
  ];
  const projection = {
    thread: { id: threadId },
    runs: [
      { id: "r-old", threadId, userMessageId: "u0", status: "completed", completedAt: earlierIso },
      { id: "r-person", threadId, userMessageId: "u1", status: "completed", completedAt: laterIso },
      { id: "r-wake", threadId, userMessageId: "tet-event:w1", status: "completed", completedAt: laterIso },
      { id: "r-event", threadId, status: "completed", applicationEvent: { agentId: "tet", eventId: "matter/m1", kind: "matter" } },
    ],
    messages: [
      { id: "old-msg", threadId, runId: "r-old", role: "assistant", text: "Old message", createdAt: earlierIso },
      { id: "tet-event:w1", threadId, role: "user", text: "[Wake]", createdAt: laterIso },
      { id: "wake-reply", threadId, runId: "r-wake", role: "assistant", text: "Should stay silent", createdAt: laterIso },
      { id: "private-event", threadId, runId: "r-event", role: "assistant", text: "Private check", createdAt: laterIso },
      { id: "msg-1", threadId, runId: "r-person", role: "assistant", text: "Cześć Kacper, wszystko gotowe.", createdAt: laterIso },
      { id: "rem-1", threadId, role: "system", createdBy: "system", creationSource: "sdk",
        applicationEvent: { agentId: "tet", eventId: `reminder/r1/${laterIso}` },
        text: "Odebrać paczkę", createdAt: laterIso },
    ],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
  };

  const seenCutoffs = [];
  const firstHome = fakeTetHome();
  const first = tetNotifier({ file, home: firstHome, contact: () => ({ environmentId: "home-env", threadId }),
    cards: since => { seenCutoffs.push(since); return currentCards; }, send, retryEvery: 20 });
  notifiers.push(first);
  first.register("phone-a", { publicKey: a.publicKey, kinds: ["tet-message", "tet-card", "tet-reminder"] });
  first.start();
  firstHome.push(projection);

  await until(() => sent.length === 3);
  await delay(100);
  assert.ok(seenCutoffs.length >= 1 && seenCutoffs.every(value => value >= Date.now() - notificationWindow - 5000));
  assert.deepEqual(sent.map(m => m.kind).sort(), ["tet-card", "tet-message", "tet-reminder"]);
  const of = kind => sent.find(m => m.kind === kind);
  const open = kind => openBox(a.privateKey, of(kind).eventId, of(kind).recipients[0].box);

  assert.deepEqual({ ...open("tet-message"), sentAt: null }, {
    kind: "tet-message", title: "Tet", body: "Cześć Kacper, wszystko gotowe.", sender: "tet",
    environmentId: "home-env", threadId, sentAt: null,
  });
  assert.deepEqual({ ...open("tet-card"), sentAt: null }, {
    kind: "tet-card", title: "Rachunek", body: "Rachunek\nZapłacić fakturę?", sender: "tet",
    environmentId: "home-env", threadId, requestId: "card-req-1", sentAt: null,
  });
  assert.deepEqual({ ...open("tet-reminder"), sentAt: null }, {
    kind: "tet-reminder", title: "Reminder", body: "Odebrać paczkę", sender: "tet",
    environmentId: "home-env", threadId, sentAt: null,
  });
  // All three share the same opaque conversation ID and leak no raw IDs or text to Connect.
  assert.equal(new Set(sent.map(m => m.conversation)).size, 1);
  assert.doesNotMatch(JSON.stringify(sent.map(({ recipients, ...rest }) => rest)),
    /home-env|tet-contact-1|Rachunek|Odebrać|Kacper/);
  for (const { eventId, conversation } of sent) assert.match(eventId + conversation, /^[\w-]{86}$/);

  // Restart with the same SQLite store, projection (now with itemized visibleTurnItems too) and card: zero duplicates.
  first.close();
  notifiers.length = 0;
  const fullProjection = {
    ...projection,
    messages: [
      ...projection.messages.slice(0, 4),
      { id: "msg-1-partial", threadId, runId: "r-person", role: "assistant", text: "Checking your calendar first.",
        createdAt: new Date(later - 1000).toISOString() },
      ...projection.messages.slice(4),
    ],
    turnItems: [
      { threadId, type: "assistant_message", messageId: "msg-1", runId: "r-person", status: "completed", phase: "final_answer",
        text: "Cześć Kacper, wszystko gotowe.", completedAt: laterIso },
    ],
    visibleTurnItems: [
      { sourceThreadId: threadId, item: { threadId, type: "assistant_message", messageId: "msg-1", runId: "r-person",
        status: "completed", phase: "final_answer", text: "Cześć Kacper, wszystko gotowe.", completedAt: laterIso } },
    ],
  };
  const secondHome = fakeTetHome();
  const second = tetNotifier({ file, home: secondHome, contact: () => ({ environmentId: "home-env", threadId }),
    cards: () => currentCards, send, retryEvery: 20 });
  notifiers.push(second);
  second.start();
  secondHome.push(fullProjection);
  await delay(200);
  assert.equal(sent.length, 3);

  // Moving the card to a delivered result notifies once, without a requestId.
  currentCards = [
    { id: "m1", spaceId: "personal", title: "Rachunek", state: "done", stopping: false, cardAt: later + 5000,
      run: { runId: "run-done", status: "completed", delivered: true, report: { summary: "Faktura opłacona." } } },
  ];
  second.sync();
  await until(() => sent.length === 4);
  assert.equal(sent[3].kind, "tet-card");
  assert.deepEqual({ ...openBox(a.privateKey, sent[3].eventId, sent[3].recipients[0].box), sentAt: null }, {
    kind: "tet-card", title: "Rachunek", body: "Rachunek\nFaktura opłacona.", sender: "tet",
    environmentId: "home-env", threadId, sentAt: null,
  });

  // A long Tet message is truncated so the sealed box still fits Connect's limit,
  // and a failed hand-off retries the exact same event ID at most five times.
  let failSends = true;
  const retried = [];
  const flakySend = async message => {
    sent.push(message);
    if (failSends) { retried.push(message); return false; }
    return true;
  };
  const thirdHome = fakeTetHome();
  const third = tetNotifier({ file, home: thirdHome, contact: () => ({ environmentId: "home-env", threadId }),
    cards: () => currentCards, send: flakySend, retryEvery: 20 });
  notifiers.push(third);
  second.close();
  notifiers.splice(notifiers.indexOf(second), 1);
  third.start();
  const huge = "Zażółć gęślą jaźń. ".repeat(300);
  thirdHome.push({
    ...projection,
    runs: [...projection.runs, { id: "r-long", threadId, userMessageId: "u-long", status: "completed",
      completedAt: new Date(later + 8000).toISOString() }],
    messages: [...projection.messages, { id: "msg-long", threadId, runId: "r-long", role: "assistant",
      text: huge, createdAt: new Date(later + 8000).toISOString() }],
  });
  await until(() => retried.length === 5);
  await delay(100);
  assert.equal(retried.length, 5);
  assert.equal(new Set(retried.map(m => m.eventId)).size, 1);
  assert.ok(retried[0].recipients[0].box.length <= 3584);
  assert.match(openBox(a.privateKey, retried[0].eventId, retried[0].recipients[0].box).body, /…$/);

  // Revoking the phone's route removes its key so later messages stay silent.
  failSends = false;
  third.retain([]);
  thirdHome.push({
    ...projection,
    runs: [...projection.runs, { id: "r-after", threadId, userMessageId: "u-after", status: "completed",
      completedAt: new Date(later + 10_000).toISOString() }],
    messages: [...projection.messages, { id: "msg-2", threadId, runId: "r-after", role: "assistant",
      text: "After revoke", createdAt: new Date(later + 10_000).toISOString() }],
  });
  await delay(150);
  assert.equal(sent.length, 9);

  // cardStates(since) restricts the SQL query to matters updated at or after `since`.
  using mattersDb = new DatabaseSync(":memory:");
  const matters = createMatters(mattersDb, {
    home: { ready: true }, changed() {}, integrations: { list: () => [] },
    jobInSpace: () => true, updateWake: async () => new Date(later).toISOString(),
  });
  const ref = { source: "seszat", environmentId: "home-env", threadId: "job-1" };
  mattersDb.prepare("INSERT INTO tet_matters(id,spaceId,kind,origin,data,status,nextCheck,checkpoint) VALUES (?,?,?,?,?,?,?,?)")
    .run("old-card", "personal", "job", "{}", JSON.stringify({ work: { ref }, title: "Old", state: "done", cardAt: later - notificationWindow - 1000 }), "delivered", null, "null");
  mattersDb.prepare("INSERT INTO tet_matters(id,spaceId,kind,origin,data,status,nextCheck,checkpoint) VALUES (?,?,?,?,?,?,?,?)")
    .run("fresh-card", "personal", "job", "{}", JSON.stringify({ work: { ref }, title: "Fresh", state: "done", cardAt: later }), "delivered", null, "null");
  assert.deepEqual(matters.cardStates(later - notificationWindow).map(card => card.id), ["fresh-card"]);
});

// Quiet hours held back Tet's messages but not the phone: a helper that finished at night still woke the person.
test("quiet hours hold phone notifications except reminders and what the person is waiting for", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-tet-quiet-"));
  let notifier;
  t.after(() => { notifier.close(); rmSync(dir, { recursive: true, force: true }); });
  const threadId = "tet-contact-1", sent = [], home = fakeTetHome();
  const at = ms => new Date(Date.now() + ms).toISOString();
  let quiet = true;
  const card = { id: "m1", spaceId: "personal", title: "Pismo", state: "done", cardAt: Date.now() + 1000,
    run: { runId: "run", status: "completed", delivered: true, report: { summary: "Gotowe." } } };
  const system = (id, eventId) => ({ id, threadId, role: "system", createdBy: "system", creationSource: "sdk", text: id, createdAt: at(1000),
    applicationEvent: { agentId: "tet", eventId } });
  const projection = asked => ({ thread: { id: threadId }, turnItems: [], visibleTurnItems: [], runtimeRequests: [],
    runs: [{ id: "r", threadId, userMessageId: "ask", status: "completed", completedAt: at(1000) }],
    messages: [{ id: "ask", threadId, runId: "r", role: "user", createdBy: "user", text: "Hej", createdAt: asked },
      { id: "reply", threadId, runId: "r", role: "assistant", text: "Cześć.", createdAt: at(1000) },
      system("rem", "reminder/r1/x"), system("upd", "update/1")] });
  notifier = tetNotifier({ file: join(dir, "n.sqlite"), home, contact: () => ({ environmentId: "home-env", threadId }),
    cards: () => [card], send: async message => { sent.push(message.kind); return true; }, retryEvery: 20, quiet: () => quiet });
  notifier.register("phone", { publicKey: phone().publicKey, kinds: ["tet-message", "tet-card", "tet-reminder"] });
  notifier.start();
  home.push(projection(at(-2 * 3600_000)));
  await until(() => sent.length === 2);
  await delay(100);
  assert.deepEqual(sent.sort(), ["tet-message", "tet-reminder"], "the reply and the reminder only");
  const waiting = () => notifier.notices().filter(row => row.later).map(row => row.kind).sort();
  assert.deepEqual(waiting(), ["tet-card", "tet-message"], "the computer waits for the morning too");
  quiet = false;
  await until(() => sent.length === 4);
  await delay(60);
  assert.deepEqual(sent.slice(2).sort(), ["tet-card", "tet-message"]);
  assert.deepEqual(waiting(), []);
});

// Catches a computer that repeats an event, shows one from before it started, or keeps one settled on another device.
test("a computer announces each current event once and drops what was handled elsewhere", async t => {
  const controller = new AbortController(), seen = new Set(), started = Date.now();
  t.after(() => controller.abort());
  const later = new Date(started + 1000).toISOString(), earlier = new Date(started - 600_000).toISOString();
  const client = fakeClient({ asks: { thread: { id: "asks" }, runtimeRequests: [{ id: "r1", kind: "user_input", status: "pending" }], turnItems: [] } });
  const host = { client, controller, threads: new Map() };
  let published = 0;
  const notices = threadNotices(host, () => { published++; });
  const show = threads => {
    for (const { id, unread = true } of threads) host.threads.set(id, { id, unread });
    notices.refresh(threads, []);
    return fresh();
  };
  const fresh = () => freshNotices([...host.threads.values()].flatMap(row => row.notices ?? []), seen, started)
    .map(row => row.kind + ": " + row.body);
  const asks = shell({ id: "asks", status: "running", pendingRuntimeRequest: { id: "r1", kind: "user_input", createdAt: later } });
  const failed = shell({ id: "failed", status: "failed", lastError: "Out of disk.", latestRunCompletedAt: later });
  const old = shell({ id: "old", status: "failed", lastError: "Old.", latestRunCompletedAt: earlier });
  const guest = shell({ id: "guest", ownerSubject: "someone", status: "failed", latestRunCompletedAt: later });
  show([asks, failed, old, guest]);
  await until(() => published === 2);
  assert.deepEqual(fresh().sort(), ["failed: Out of disk.", "question: Waiting for your answer."]);
  // The same snapshot after a reconnect adds nothing.
  assert.deepEqual(show([asks, failed, old]), []);
  assert.equal(client.reads, 1);
  // Answered on the phone and opened on the phone.
  show([{ ...asks, pendingRuntimeRequest: null }, { ...failed, unread: false }, old]);
  assert.equal(host.threads.get("asks").notices, undefined);
  assert.equal(host.threads.get("failed").notices, undefined);
});

// A mail waiting an hour for approval was silent, and one held overnight must not be announced once it expired.
test("a pending integration action is announced once, privately, and never after it ends", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-tet-action-"));
  let notifier;
  t.after(() => { notifier.close(); rmSync(dir, { recursive: true, force: true }); });
  const threadId = "tet-contact-1", sent = [], a = phone();
  const later = ms => new Date(Date.now() + ms).toISOString();
  const action = (id, spaceId, rest) => ({ id, spaceId, status: "pending", createdAt: later(1000), expiresAt: later(3600_000),
    summary: 'Poczta · Send mail {"id":"d1"}', args: { id: "d1", subject: "Faktura" }, ...rest });
  let quiet = false;
  let actions = [action("mail", "personal"), action("secret", "hidden"), action("done", "personal", { status: "done" })];
  notifier = tetNotifier({ file: join(dir, "n.sqlite"), home: fakeTetHome(), contact: () => ({ environmentId: "home-env", threadId }),
    actions: () => actions, visible: id => id === "personal", quiet: () => quiet, retryEvery: 20,
    send: async message => { sent.push(openBox(a.privateKey, message.eventId, message.recipients[0].box)); return true; } });
  notifier.register("phone", { publicKey: a.publicKey, kinds: ["tet-card"] });
  notifier.start();
  notifier.sync();
  await until(() => sent.length === 2);
  assert.deepEqual(sent.map(({ kind, title, body, requestId }) => [kind, title, body, requestId]),
    [["tet-card", "Poczta", "Send mail\nFaktura", "mail"], ["tet-card", "Tet", "Approval needed.", undefined]]);
  quiet = true;
  actions = [action("night", "personal", { expiresAt: later(150) })];
  notifier.sync();
  assert.deepEqual(notifier.notices().map(row => [row.requestId, row.later]), [["night", true]]);
  await delay(250);
  assert.deepEqual(notifier.notices(), [], "the computer drops it too");
  quiet = false;
  await delay(100);
  assert.equal(sent.length, 2);
});

// A lock screen must never show the agent's words, an address or a page title, and one tab must not pile up requests.
const pageAt = (tabId, step = "code", origin = "https://www.shop.example") => ({ tabId, origin, step, private: true,
  remoteBrowser: { browser: "b", worker: "w", peer: "p", thread: "t", tab: tabId } });
const secrets = /token|Pay|checkout|Secret/;
const pageRequest = (threadId, requestId, page) => ({ thread: { id: threadId, title: "Secret title" },
  runtimeRequests: [{ id: requestId, kind: "user_input", status: "pending", userOnly: true, responseCapability: { type: "message" } }],
  turnItems: [{ threadId, type: "user_input_request", requestId, title: "Secret", page,
    questions: [{ id: "takeover", header: "Takeover", question: "Pay at https://shop.example/checkout?token=1" }] }] });

test("the phone hears of a page request by its site and step, and a newer one for the same tab replaces it", async t => {
  const { notifier } = scratch(t), a = phone(), sent = [], projections = {
    first: pageRequest("first", "r1", pageAt("one")), again: pageRequest("again", "r2", pageAt("one", "password")),
    other: pageRequest("other", "r3", pageAt("two", "page")), child: pageRequest("child", "r4", pageAt("three", "card")) };
  const client = fakeClient(projections);
  const current = notifier({ send: async message => { sent.push(message); return true; }, createClient: () => client });
  current.register("phone-a", { publicKey: a.publicKey, kinds: ["question"] });
  current.setHost(local);
  const later = new Date(Date.now() + 60_000).toISOString();
  const waits = (id, requestId, more) => shell({ id, title: "Secret thread", status: "running",
    pendingRuntimeRequest: { id: requestId, kind: "user_input", userOnly: true, createdAt: later }, ...more });
  const parent = shell({ id: "parent", title: "Parent", status: "running", activeRunId: "run" });
  const rows = [parent];
  for (const row of [waits("first", "r1"), waits("again", "r2"), waits("other", "r3"),
    waits("child", "r4", { lineage: { relationshipToParent: "subagent", parentThreadId: "parent" } })]) {
    client.push(rows.concat(row));
    rows.push(row);
    await until(() => sent.length === rows.length - 1);
  }
  const read = sent.map(({ eventId, recipients: [{ box }] }) => openBox(a.privateKey, eventId, box));
  assert.deepEqual(read.map(({ title, body, threadId, requestId }) => [title, body, threadId, requestId]), [
    ["shop.example", "Enter a code", "first", "r1"], ["shop.example", "Finish signing in", "again", "r2"],
    ["shop.example", "An agent needs you on this page", "other", "r3"], ["shop.example", "Enter card details", "parent", undefined]]);
  assert.doesNotMatch(JSON.stringify(read), secrets);
  const [first, again, other] = sent.map(message => message.eventId);
  assert.equal(first, again);
  assert.notEqual(first, other);
});

// The shell names only the newest question of a thread.
test("a subagent's page request stays announced while a question for its parent stands before it", async t => {
  const { notifier } = scratch(t), a = phone(), sent = [], controller = new AbortController();
  t.after(() => controller.abort());
  const time = minutes => new Date(Date.now() + minutes * 60_000).toISOString(), createdAt = time(1);
  const projection = pageRequest("child", "r1", pageAt("one"));
  Object.assign(projection.runtimeRequests[0], { createdAt });
  projection.runtimeRequests.push({ id: "tone", kind: "user_input", status: "pending", responseCapability: { type: "message" }, createdAt: time(2) });
  projection.turnItems.push({ threadId: "child", type: "user_input_request", requestId: "tone", questions: [{ id: "q", question: "Which tone?" }] });
  const parent = shell({ id: "parent", title: "Order", status: "running" });
  const child = (id, minutes, more) => shell({ id: "child", title: "Buyer", status: "running", updatedAt: time(minutes),
    lineage: { relationshipToParent: "subagent", parentThreadId: "parent" }, pendingRuntimeRequest: id && { id, kind: "user_input", createdAt: time(minutes), ...more } });

  // The phone hears of it although no shell ever named it, and only once.
  const phoneClient = fakeClient({ child: projection }), current = notifier({ send: async message => { sent.push(message); return true; }, createClient: () => phoneClient });
  current.register("phone-a", { publicKey: a.publicKey, kinds: ["question"] });
  current.setHost(local);
  phoneClient.push([child("tone", 2), parent]);
  await until(() => sent.length);
  phoneClient.push([child("r1", 3, { userOnly: true }), parent]);
  await delay(100);
  assert.deepEqual(sent.map(m => openBox(a.privateKey, m.eventId, m.recipients[0].box)).map(m => [m.title, m.body, m.threadId]), [["shop.example", "Enter a code", "parent"]]);

  const client = fakeClient({ child: projection }), host = { client, controller, environmentId: "e", ready: true, projects: [],
    threads: new Map([["parent", { id: "parent" }], ["child", { id: "child", nested: true }]]) };
  const notices = threadNotices(host, () => {}), row = host.threads.get("parent"), told = () => row.notices?.map(n => [n.requestId, n.page?.step]);
  notices.refresh([child("r1", 1, { userOnly: true }), parent], []);
  await until(() => row.notices);
  notices.refresh([child("tone", 2), parent], []);
  assert.deepEqual(told(), [["r1", "code"]]);
  await delay(20);
  assert.deepEqual(told(), [["r1", "code"]]);
  // Nor does a shell end it that names nothing, because it can be behind.
  notices.refresh([child(null, 3), parent], []);
  await delay(20);
  assert.deepEqual(told(), [["r1", "code"]]);
  // Only an ordinary question is left, which the parent answers.
  projection.runtimeRequests[0].status = "resolved";
  notices.refresh([child("tone", 4), parent], []);
  await until(() => !row.notices);
  // A reading that fails just when the request ends is repeated by itself, and not with every other news.
  projection.runtimeRequests[0].status = "pending";
  notices.refresh([child("r1", 5, { userOnly: true }), parent], []);
  await until(() => row.notices);
  projection.runtimeRequests[0].status = "resolved";
  const { getSnapshot } = client.threads;
  const silent = child(null, 5);
  let failed = 0;
  client.threads.getSnapshot = async () => { failed++; throw new Error("Offline"); };
  for (let i = 0; i < 5; i++) {
    notices.refresh([silent, parent], []);
    await delay(5);
  }
  assert.deepEqual([failed, row.notices.length], [1, 1]);
  client.threads.getSnapshot = getSnapshot;
  await delay(5100);
  assert.equal(row.notices, undefined);
  // With nothing announced, nobody reads it any more.
  const { reads } = client;
  notices.refresh([child(null, 5), parent], []);
  notices.refresh([child(null, 6), parent], []);
  assert.equal(client.reads, reads);
});

test("computers show the same words, and only a system notification hides the site and the step of a hidden Space", async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const old = new Date(Date.now() - 3_600_000).toISOString();
  const client = fakeClient({ asks: pageRequest("asks", "r1", pageAt("one", "field")) });
  const host = { client, controller, environmentId: "e", ready: true, projects: [], threads: new Map([["asks", { id: "asks", title: "Secret thread" }]]) };
  const notices = threadNotices(host, () => {});
  notices.refresh([shell({ id: "asks", status: "running",
    pendingRuntimeRequest: { id: "r1", kind: "user_input", userOnly: true, createdAt: old } })], []);
  // The list needs it also for a request from before this start.
  const row = host.threads.get("asks");
  await until(() => row.notices);
  const [notice] = row.notices;
  assert.deepEqual([notice.title, notice.body, notice.requestId, notice.page], ["shop.example", "Fill in a field", "r1", { step: "field", site: "shop.example" }]);
  assert.equal(noticeText(notice.body, (_, polish) => polish), "Wypełnij pole");
  row.workState = "waiting";
  const listed = visibleToOthers => threadNavigation(new Map([["e", host]]), "e", { history: [], threadSpaces: { '["e","asks"]': "s" },
    spaces: [{ id: "s", name: "S", visibleToOthers }] }, true).threads;
  const [open] = listed(true), [hidden] = listed(false);
  assert.deepEqual(open.notices[0].page, notice.page);
  // The owner's list says what a thread of a hidden Space waits for. What feeds a system notification does not.
  assert.deepEqual([hidden.title, hidden.page], ["Secret thread", notice.page]);
  assert.deepEqual([hidden.notices[0].title, hidden.notices[0].body], ["Nostreka", "Waiting for your answer."]);
  assert.doesNotMatch(JSON.stringify(hidden.notices), /Secret|shop|field|Fill/);
  const activity = row => spaceActivity("s", [{ id: "s", visibleToOthers: row !== hidden }], [row]).threads[0];
  for (const row of [open, hidden]) {
    const { title, page, requestId } = activity(row);
    assert.deepEqual([title, page, requestId], ["Secret thread", notice.page, "r1"]);
  }
});

test("Tet's card for a page request names the site only where its Space is visible", () => {
  const card = { id: "m", title: "Secret order", state: "takeover", stopping: false, cardAt: 1, thread: { environmentId: "work", threadId: "job" },
    request: { id: "r", kind: "question", page: pageAt("one"), questions: [{ question: "Pay at https://shop.example/checkout?token=1" }] } };
  const shown = matterCardEvent(card);
  assert.deepEqual([shown.title, shown.body, shown.requestId, shown.page], ["shop.example", "Enter a code", "r", { step: "code", site: "shop.example" }]);
  assert.doesNotMatch(JSON.stringify(shown), secrets);
  const hidden = matterCardEvent(card, false);
  assert.deepEqual([hidden.title, hidden.body, hidden.page, hidden.tag, hidden.requestId], ["Tet", "Waiting for your answer.", undefined, undefined, undefined]);
  // This home is older than the helper's Seszat, which asked for a page.
  const lost = matterCardEvent({ ...card, request: { ...card.request, page: undefined,
    questions: [{ id: "takeover", question: "Pay at https://shop.example/checkout?token=1", options: [{ label: "The page is yours again" }] }] } });
  assert.deepEqual([lost.title, lost.body, lost.tag], ["Tet", "Waiting for your answer.", undefined]);
  // A host from before page requests.
  const older = matterCardEvent({ ...card, request: { ...card.request, page: undefined, questions: [{ question: "Sign in." }] } });
  assert.deepEqual([older.title, older.body, older.tag], ["Secret order", "Secret order\nSign in.", undefined]);
});

// While nobody knows which page a request is about, a subagent's or thread's own title could already say too much.
test("a page request whose page is unknown names nothing, and is described once it can be read", async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const later = new Date(Date.now() + 1000).toISOString(), at = Date.now();
  const projections = { child: Promise.reject(new Error("Offline")), lost: pageRequest("lost", "r2", undefined), late: pageRequest("late", "r3", pageAt("two")) };
  // The snapshot can lack the question for a moment.
  const [question] = projections.late.turnItems.splice(0);
  projections.child.catch(() => {});
  projections.lost.turnItems[0].questions[0].options = [{ label: "The page is yours again" }];
  const host = { client: fakeClient(projections), controller, environmentId: "e", ready: true, projects: [],
    threads: new Map(["parent", "child", "lost", "late"].map(id => [id, { id, title: "Secret " + id }])) };
  const asks = (id, requestId, more) => shell({ id, title: "Secret " + id, status: "running",
    pendingRuntimeRequest: { id: requestId, kind: "user_input", userOnly: true, createdAt: later }, ...more });
  const notices = threadNotices(host, () => {});
  notices.refresh([shell({ id: "parent", title: "Secret parent", status: "running", activeRunId: "run" }), asks("lost", "r2"), asks("late", "r3"),
    asks("child", "r1", { lineage: { relationshipToParent: "subagent", parentThreadId: "parent" } })], []);
  const of = id => host.threads.get(id).notices?.[0];
  await until(() => of("parent") && of("lost") && of("late"));
  for (const id of ["parent", "lost", "late"]) assert.deepEqual([of(id).title, of(id).body, of(id).tag], ["Nostreka", "Waiting for your answer.", undefined]);
  assert.doesNotMatch(JSON.stringify([of("parent"), of("lost"), of("late")]), /Secret|Pay|token/);
  projections.late.turnItems.push(question);
  projections.child = pageRequest("child", "r1", pageAt("one"));
  t.mock.method(Date, "now", () => at + 40_000);
  notices.refresh();
  await until(() => of("parent")?.tag && of("late")?.tag);
  assert.deepEqual([of("parent").title, of("parent").body], ["shop.example", "Enter a code"]);
});

// A question about a page is not a message to read. Once somebody has dealt with it, its notification only misleads.
test("a page request's notification goes away with it, while Tet's messages stay", async () => {
  const soon = Date.now() + 1000, notice = (id, more) => ({ id, kind: "tet-message", at: soon, title: id, body: "Enter a code", ...more });
  const page = notice("page", { tag: "tab", requestId: "r" }), message = notice("message");
  const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
  const open = [], base = { freshNotices, noticeText, noticeDefault: () => true, t: en => en, Date, Map, Set, JSON };

  const alerted = [], alerts = { showAlert(alert) { alerted.push(alert); open.push(alert.name); }, closeAlert: name => open.splice(open.indexOf(name), 1) };
  const desktop = runInNewContext(read("overlay/src/zen/urlbar/NostrekaNotifications.sys.mjs").replace(/^import .*$/gm, "").replaceAll("export ", "") + "\nupdateNotifications", {
    ...base, noticeKinds: () => [], console, Ci: {}, Cc: { "@mozilla.org/alerts-service;1": { getService: () => alerts } },
    Components: { Constructor: () => function (alert) { return alert; } }, Services: { prefs: { getBoolPref: () => true } } });
  const show = rows => desktop(rows, { onScreen: () => false, open() {} });
  show([page, message]);
  assert.deepEqual(open, ["nostreka:tab", "nostreka:message"]);
  show([message]);
  show([]);
  assert.deepEqual(open, ["nostreka:message"]);
  // Its Space gets hidden while it is on screen.
  const site = { ...notice("space", { tag: "other" }), title: "bank.example" }, hidden = { ...site, title: "Nostreka", body: "Waiting for your answer." };
  show([message, site]);
  assert.deepEqual(open, ["nostreka:message", "nostreka:other"]);
  assert.deepEqual([alerted.at(-1).title, alerted.at(-1).silent], ["bank.example", false]);
  show([message, { ...hidden, later: true }]);
  assert.equal(alerted.at(-1).title, "bank.example");
  show([message, hidden]);
  assert.deepEqual([open.length, alerted.at(-1).title, alerted.at(-1).text, alerted.at(-1).silent], [2, "Nostreka", hidden.body, true]);

  open.length = 0;
  const led = [], opened = [], source = read("web/page/web.js");
  class Notification {
    static permission = "granted";
    constructor(title, { body }) { Object.assign(this, { title, body }); open.push(this); }
    close() { open.splice(open.indexOf(this), 1); this.onclose?.(); }
  }
  const context = { ...base, Notification, BroadcastChannel: class { postMessage() {} }, setTimeout: (run, ms) => setTimeout(run, ms / 10),
    window: { Notification, focus() {}, localStorage: { getItem: () => '{"on":true}' } }, document: { hasFocus: () => false }, slot: "s", location: { hash: "#space/personal", pathname: "/", search: "" },
    history: { replaceState(_, __, url) { opened.push(url); } }, view: {}, alone: false, report() {},
    portal: { lead(route) { led.push({ ...route }); } }, resetView() { context.view = null; },
    async open(route) { opened.push({ ...route }); if (away) throw Object.assign(new Error("Offline"), { status: 503 }); } };
  let away = false;
  const announce = runInNewContext(source.slice(source.indexOf("const noticeSlot ="), source.indexOf("function openNotifications()")) + "\nannounce", context);
  // Answered before it was even shown.
  announce({ notices: [notice("early", { tag: "tab" })], threads: [] });
  announce({ notices: [page, message], threads: [] });
  await until(() => open.length === 2);
  announce({ notices: [message], threads: [] });
  announce({ notices: [], threads: [] });
  assert.deepEqual(open.map(({ title }) => title), ["message"]);
  // The Space gets hidden within the half second before it shows, and again while one is on screen.
  announce({ notices: [message, site], threads: [] });
  announce({ notices: [message, hidden], threads: [] });
  await until(() => open.length === 2);
  assert.deepEqual([open[1].title, open[1].body], ["Nostreka", hidden.body]);
  announce({ notices: [message, site], threads: [] });
  announce({ notices: [message, hidden], threads: [] });
  assert.deepEqual([open.length, open[1].title], [2, "Nostreka"]);
  announce({ notices: [message], threads: [] });
  // Clicked while nothing is open or its computer is away, it leads there once that is back.
  announce({ notices: [notice("locked", { tag: "tab", requestId: "r" })], threads: [] });
  await until(() => open.length === 2);
  context.view = null;
  open.at(-1).onclick();
  const route = { mode: "tet", spaceId: "personal", follow: "r" };
  assert.deepEqual([led.splice(0), opened.splice(0)], [[route], ["/"]]);
  context.view = {};
  away = true;
  announce({ notices: [notice("away", { tag: "tab", requestId: "r" })], threads: [] });
  await until(() => open.at(-1).title === "away");
  await open.at(-1).onclick();
  assert.deepEqual([led, opened, context.view], [[route], [route], null]);
});
