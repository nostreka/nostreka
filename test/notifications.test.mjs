// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hostNotifier, threadEvent } from "../build/seszat/connect/notifier.mjs";
import { notificationPlaintext, notifyMessage, openBox, sealBox } from "../build/seszat/shared/notify.mjs";
import { serveRemote } from "../build/seszat/shared/remote.mjs";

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
  const tet = serve({ tet: { owner: "owner", homeEnvironmentId: "home", request: async () => ({}) },
    notifications: async key => { stored.push(key); } });
  assert.equal((await tet({ notificationKey: { publicKey, kinds: ["question"] } })).error, true);
  assert.equal(stored.length, 1);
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
