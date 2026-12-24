// SPDX-License-Identifier: MPL-2.0
// Nothing here talks to 1Password. A stand-in replaces its library and sends its
// requests to a server in this process, which counts what really arrives.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { browserBroker } from "../build/seszat/browser/broker.mjs";
import { onePassword } from "../build/seszat/browser/onepassword.mjs";
import { browserClient } from "../build/seszat/shared/browser-protocol.mjs";

const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const secret = "correct horse", user = "ada@example.org", code = "123456";
// Like the real one, it can retry and its errors can name anything.
const library = `export async function createClient({ auth }) {
  if (!auth.startsWith("http:")) throw new Error("Bad token " + auth);
  async function get(path) {
    let error;
    for (let tries = 0; tries < 5; tries++) {
      try {
        const response = await fetch(new Request(auth + path, path === "/start" ? { method: "POST", body: "{}" } : {}));
        if (response.ok) return await response.json();
        error = new Error("${secret} " + response.status);
        if (response.status === 401) break;
      } catch (e) { error = e; }
    }
    throw error;
  }
  await get("/start");
  return { vaults: { list: () => get("/vaults") },
    items: { list: vault => get("/vaults/" + vault), get: (vault, id) => get("/vaults/" + vault + "/" + id) } };
}`;

// Works with mocked clocks too.
async function until(check) {
  for (const deadline = performance.now() + 5000; !check();) {
    assert.ok(performance.now() < deadline, "Timed out.");
    await setImmediate();
  }
}
const settle = async () => { for (let i = 0; i < 20; i++) await setImmediate(); };
const website = (url, autofillBehavior = "AnywhereOnWebsite") => ({ url, label: "website", autofillBehavior });
const login = (id, ...websites) => ({ id, title: `Login ${id}`, category: "Login", state: "active", websites });

async function account(t, items = [login("shop", website("https://shop.example/account?name=ada"))]) {
  const home = mkdtempSync(join(tmpdir(), "onepassword-"));
  const secrets = join(home, "userdata/secrets"), log = join(secrets, "onepassword-requests.json");
  const file = join(secrets, "onepassword.json"), sdk = join(home, "library.mjs");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(sdk, library);
  const world = { home, file, log, items, seen: [], answer: null, otp: code,
    sdk: pathToFileURL(sdk).href,
    recorded: () => existsSync(log) ? JSON.parse(readFileSync(log, "utf8")).times.length : 0,
    fill(count) { writeFileSync(log, JSON.stringify({ times: Array(count).fill(Date.now() - hour), pausedUntil: 0 })); } };
  const server = createServer(async (request, response) => {
    world.seen.push({ path: request.url, recorded: world.recorded() });
    const [status, headers] = await world.answer?.(request.url) ?? [200, {}];
    const [, , vault, id] = request.url.split("/");
    response.writeHead(status, headers).end(JSON.stringify(request.url === "/vaults" ? [{ id: "v", title: "For Tet" }] :
      id ? { fields: [{ id: "username", fieldType: "Text", value: user }, { id: "password", fieldType: "Concealed", value: secret },
        ...(world.otp ? [{ id: "x", fieldType: "Totp", value: "otpauth://seed", details: { type: "Otp", content: { code: world.otp } } }] : [])] } :
        vault ? world.items : {}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  world.key = `http://127.0.0.1:${server.address().port}`;
  world.open = () => onePassword(home, world.sdk);
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(home, { recursive: true, force: true }); });
  return world;
}

const form = (origin, fields = ["username", "password"], target = origin) => {
  const site = url => new URL(url).hostname.split(".").slice(-2).join(".");
  return { origin, target, site: site(origin), targetSite: site(target), fields };
};

// The real broker with a page that answers `fill` from a script: the next form, null for none, or a refusal.
function browser(vault, steps = {}) {
  const tabs = new Map(["one", "two", "three"].map(tab => [tab, { tab, environment: "work", thread: "thread", peer: "agent", version: 1,
    generation: 1, partition: "shared", controller: "executor", owner: null, private: false, form: null }]));
  const calls = [], worker = { id: "boot", hello: { settings: { scope: "shared", revision: 0 }, fill: true }, close() {}, async call(q) {
    calls.push(q);
    if (q.op === "run") return { meta: { generation: 3 } };
    const page = tabs.get(q.tab), record = () => { const { form, ...row } = page; return row; };
    if (q.op === "control") {
      Object.assign(page, { controller: q.controller, owner: q.as.peer, generation: page.generation + 1 });
      return { meta: { record: record() } };
    }
    if (q.op === "close") return { meta: { closed: tabs.delete(q.tab), tab: q.tab } };
    if (q.op !== "fill" && q.op !== "command") return { meta: {} };
    if (!page) return { meta: { refused: "expired" } };
    if (q.generation !== page.generation) return { meta: { refused: "controller" } };
    if (q.op === "fill") {
      const next = await steps.fill?.(q, page) ?? null;
      if (next?.refused) return { meta: next };
      page.form = next;
      return { meta: { filled: true, ...(next && { signIn: next }) } };
    }
    await steps.command?.(q);
    const read = ["inspect", "snapshot"].includes(q.command.op);
    return { meta: { record: record(), url: page.url, ...(read && q.as.role === "executor" && page.form && { signIn: page.form }) },
      bytes: q.command.op === "snapshot" ? Buffer.from("png") : undefined };
  } };
  const connect = browserBroker(worker, undefined, vault);
  const replies = [];
  async function attach(t, scope, device = randomUUID()) {
    const route = { id: randomUUID(), side: "host", service: "browser", host: "browser", device,
      browser: { host: "browser", device, scope, placement: "open", generation: 1 } };
    route.browser.route = route.id;
    const pair = [{}, {}];
    const close = () => { for (const end of pair) if (end.active) { end.active = false; end.onclose?.(1000); } };
    pair.forEach((end, i) => Object.assign(end, { active: true, close,
      async send(message) { replies.push(JSON.stringify(message)); queueMicrotask(() => pair[1 - i].onmessage(structuredClone(message))); },
      async sendBinary(id, bytes) { replies.push(Buffer.from(bytes).toString("latin1")); queueMicrotask(() => pair[1 - i].onbinary(id, bytes)); } }));
    connect(route, pair[0], () => true);
    const client = browserClient(pair[1]), info = await client.hello({ ...route, side: "device" });
    t.after(close);
    const call = async body => (await client.call(body)).meta;
    const own = scope === "owner" ? {} : { environment: "work", thread: "thread", run: "active" };
    const execution = scope === "owner" ? undefined : (await call({ op: "run", ...own })).generation;
    return { call, info, close,
      command: (op, tab = "one", generation = tabs.get(tab).generation, more = {}) =>
        call({ op: "command", ...own, execution, worker: "boot", tab, generation, command: { op, ...more } }),
      vault: (action, key) => call({ op: "onepassword", action, key }) };
  }
  return { attach, calls, tabs, replies, fills: () => calls.filter(q => q.op === "fill") };
}
const said = meta => meta.errors?.map(entry => entry.text) ?? [];

test("the owner connects a vault and sees sites, never a key, a user name or an address", async t => {
  const world = await account(t, [login("shop", website("https://ada:pw@shop.example/account?name=ada"), website("pay.example:8443/x")),
    login("plain", website("http://old.example")), login("never", website("https://never.example", "Never")),
    { ...login("card", website("https://card.example")), category: "CreditCard" }, { ...login("old", website("https://a.example")), state: "archived" }]);
  const { attach, replies } = browser(world.open());
  const owner = await attach(t, "owner"), agent = await attach(t, "executor");
  assert.equal(owner.info.onePassword, true);
  assert.equal(agent.info.onePassword, undefined);
  const none = { connected: false, vaults: [], sites: [], readAt: null, requests: { used: 0, limit: 500 }, pausedUntil: null, problem: null };
  assert.deepEqual((await owner.vault("status")).onePassword, none);
  assert.equal((await agent.call({ op: "onepassword", action: "status", environment: "work", thread: "thread" })).refused, "request");
  for (const [action, key] of [["connect"], ["connect", " "], ["values"]]) assert.equal((await owner.vault(action, key)).refused, "request");
  assert.equal(world.seen.length, 0);

  const sent = replies.length;
  const { onePassword: state } = await owner.vault("connect", world.key + "\n");
  assert.deepEqual([state.connected, state.vaults, state.problem, state.requests.used], [true, ["For Tet"], null, 3]);
  assert.deepEqual(state.sites, [{ site: "shop.example", title: "Login shop" }, { site: "pay.example", title: "Login shop" }]);
  assert.deepEqual(world.seen, ["/start", "/vaults", "/vaults/v"].map((path, i) => ({ path, recorded: i + 1 })));
  // The first message is the owner's own request with the key.
  assert.doesNotMatch(replies.slice(sent + 1).join(), /127\.0\.0\.1|ada|account/);
  assert.doesNotMatch(readFileSync(world.file, "utf8"), /ada|account/);
  for (const path of [world.file, world.log]) assert.equal(statSync(path).mode & 0o777, 0o600);

  // Neither a restart nor any screen reads from 1Password again. The count outlives the key.
  const later = await browser(world.open()).attach(t, "owner");
  assert.deepEqual((await later.vault("status")).onePassword, state);
  const gone = (await later.vault("disconnect")).onePassword;
  assert.deepEqual(gone, { ...none, requests: { used: 3, limit: 500 } });
  assert.equal(existsSync(world.file), false);
  assert.equal(world.recorded(), 3);
  assert.equal(world.seen.length, 3);

  const old = browserBroker({ id: "boot", hello: {}, call() {} }, undefined, world.open());
  assert.equal(typeof old, "function");
});

test("a key that fails leaves the working one in place and explains itself without the library's words", async t => {
  const world = await account(t), vault = world.open();
  assert.equal((await vault.manage({ action: "connect", key: "ops_nonsense" })).problem, "key");
  assert.equal(world.recorded(), 0);
  const good = await vault.manage({ action: "connect", key: world.key });
  assert.equal(good.problem, null);
  for (const [status, problem] of [[401, "key"], [503, "offline"]]) {
    world.answer = () => [status, {}];
    const failed = await vault.manage({ action: "connect", key: world.key });
    assert.deepEqual([failed.connected, failed.sites, failed.problem], [true, good.sites, problem]);
    assert.doesNotMatch(JSON.stringify(failed), new RegExp(secret));
    assert.equal((await vault.manage({ action: "status" })).problem, null);
  }
  assert.equal((await vault.manage({ action: "refresh" })).problem, "offline");
  world.answer = null;
  world.items = [];
  assert.equal((await vault.manage({ action: "refresh" })).problem, "empty");
  // Disconnecting while a key is being checked must not bring it back.
  const gate = Promise.withResolvers();
  world.answer = () => gate.promise;
  const count = world.seen.length, connecting = vault.manage({ action: "connect", key: world.key });
  await until(() => world.seen.length > count);
  vault.manage({ action: "disconnect" });
  gate.resolve();
  assert.equal((await connecting).connected, false);
  assert.equal(existsSync(world.file), false);
});

test("nothing gets past 500 requests in 24 hours: not a loop, a restart, several tabs or a retry", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const world = await account(t, ["a", "b", "c", "d"].map(id => login(id, website(`https://${id}.example`))));
  await world.open().manage({ action: "connect", key: world.key });
  world.fill(497);
  world.seen.length = 0;
  // Four sites at once want four reads of two requests each.
  const vault = world.open();
  const kinds = await Promise.all(["a", "b", "c", "d"].map(id => vault.signIn(form(`https://${id}.example`),
    { signal: new AbortController().signal, started() {}, fill: async () => ({ filled: true }) })));
  assert.equal(world.seen.length, 3);
  assert.ok(kinds.includes("limit"), kinds.join());
  assert.deepEqual(world.seen.map(({ recorded }) => recorded >= 498), [true, true, true]);
  for (let i = 0; i < 20; i++) {
    const state = await world.open().manage({ action: i % 2 ? "refresh" : "connect", key: world.key });
    assert.deepEqual([state.connected, state.problem, state.requests.used], [true, "limit", 500]);
    assert.equal(Date.parse(state.pausedUntil), Date.now() - hour + day);
  }
  assert.equal(world.seen.length, 3);
  t.mock.timers.setTime(Date.now() + 23 * hour + 1);
  assert.equal((await world.open().manage({ action: "refresh" })).problem, null);
  assert.equal(world.seen.length, 6);
  // An unreadable count is no reason to start from zero.
  writeFileSync(world.log, "{");
  assert.equal((await world.open().manage({ action: "refresh" })).problem, "limit");
  assert.equal(world.seen.length, 6);
});

test("a 429 stops the library's own retries and every later request until the named time", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / 1000) * 1000 });
  for (const [headers, wait] of [[{ "Retry-After": "7200" }, 2 * hour], [{ "RateLimit-Reset": "90" }, 90_000], [{}, day],
    [{ "Retry-After": new Date(Date.now() + 3 * hour).toUTCString() }, 3 * hour], [{ "Retry-After": "0" }, day],
    [{ "Retry-After": "7200.5" }, 7_200_500], [{ "Retry-After": "+7200" }, 2 * hour], [{ "Retry-After": "9999999" }, day]]) {
    const world = await account(t);
    await world.open().manage({ action: "connect", key: world.key });
    world.answer = path => path === "/vaults" ? [429, headers] : [200, {}];
    for (let i = 0; i < 3; i++) {
      const state = await world.open().manage({ action: "refresh" });
      assert.deepEqual([state.problem, Date.parse(state.pausedUntil) - Date.now()], ["limit", wait]);
    }
    assert.equal(world.seen.length, 5);
    assert.equal(world.recorded(), 5);
  }
});

test("a request that fetch repeats by itself after a 421 counts twice and ends the read", async t => {
  // The first request has a body and the second one doesn't. fetch reports them differently.
  for (const [path, sent] of [["/start", 2], ["/vaults", 3]]) {
    const world = await account(t);
    world.answer = asked => [asked === path ? 421 : 200, {}];
    assert.equal((await world.open().manage({ action: "connect", key: world.key })).problem, "offline");
    assert.deepEqual([world.seen.length, world.recorded()], [sent, sent]);
  }
});

test("a request that was under way when the process died still counts", async t => {
  const world = await account(t);
  const module = new URL("../build/seszat/browser/onepassword.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `import { onePassword } from ${JSON.stringify(module)}; process.stdin.once("data", key =>
      onePassword(${JSON.stringify(world.home)}, ${JSON.stringify(world.sdk)}).manage({ action: "connect", key: String(key) }));`],
  { stdio: ["pipe", "ignore", "inherit"] });
  world.answer = () => { child.kill("SIGKILL"); return new Promise(() => {}); };
  child.stdin.on("error", () => {}).write(world.key);
  await once(child, "exit");
  assert.deepEqual(world.seen, [{ path: "/start", recorded: 1 }]);
  assert.equal((await world.open().manage({ action: "status" })).requests.used, 1);
});

test("a redirect is refused and a full disk stops requests", async t => {
  const world = await account(t), vault = world.open();
  world.answer = path => path === "/start" ? [307, { Location: "/elsewhere" }] : [200, {}];
  assert.equal((await vault.manage({ action: "connect", key: world.key })).problem, "offline");
  assert.ok(world.seen.every(({ path }) => path === "/start"));
  assert.equal(world.seen.length, world.recorded());
  const count = world.seen.length;
  mkdirSync(world.log + ".tmp");
  world.answer = null;
  assert.equal((await vault.manage({ action: "connect", key: world.key })).connected, false);
  assert.equal(world.seen.length, count);
});

test("the real library loads in the thread and sends everything through the counted fetch", async t => {
  const world = await account(t), vault = onePassword(world.home);
  assert.equal((await vault.manage({ action: "connect", key: "ops_nonsense" })).problem, "key");
  assert.equal(world.recorded(), 0);
  // A made-up token for an address on this computer that fetch never opens.
  const bytes = size => Buffer.alloc(size, 7).toString("base64url");
  const token = "ops_" + Buffer.from(JSON.stringify({ email: "x@example.invalid", signInAddress: "127.0.0.1:9",
    muk: { alg: "A256GCM", ext: true, k: bytes(32), key_ops: ["encrypt", "decrypt"], kty: "oct", kid: "mp" },
    secretKey: "A3-ABCDEF-ABCDEF-ABCDE-ABCDE-ABCDE-ABCDE", srpX: "ab".repeat(32), deviceUuid: "abcdefghijklmnopqrstuvwxyz",
    userAuth: { method: "SRPg-4096", alg: "PBES2g-HS256", iterations: 650000, salt: bytes(16) } })).toString("base64url");
  assert.equal((await vault.manage({ action: "connect", key: token })).problem, "offline");
  assert.equal(world.recorded(), 1);
});

test("only the one login whose addresses fit both the page and the form's target is used", async t => {
  const cases = [
    [form("https://login.shop.example"), "ab", "done"], // the domain, for any host on it
    [form("https://shop.example"), "ab", "done"],
    [form("https://exact.other.example"), "exact", "done"],
    [{ ...form("https://www.exact.other.example"), site: "other.example", targetSite: "other.example" }, null],
    [form("https://shop.example:8443"), null],
    [form("https://shop.example", undefined, "https://evil.example"), null],
    [form("https://evilshop.example"), null],
    [{ ...form("https://10.0.0.1"), site: null, targetSite: null }, null],
    [form("https://two.example"), "exact2", "done"], // an exact host wins over the domain
    [form("https://www.two.example"), null, "several"],
    [form("https://plain.example"), null],
  ];
  const items = [login("ab", website("https://www.shop.example/login")), login("exact", website("exact.other.example", "ExactDomain")),
    login("exact2", website("https://two.example")), login("domain", website("https://my.two.example")), login("http", website("http://plain.example"))];
  const world = await account(t, items), vault = world.open();
  await vault.manage({ action: "connect", key: world.key });
  for (const [page, id, kind] of cases) {
    const from = world.seen.length;
    const result = await vault.signIn(page, { signal: new AbortController().signal, started() {}, fill: async () => ({ filled: true }) });
    assert.equal(result, kind, page.origin);
    if (id) assert.ok(world.seen.slice(from).some(({ path }) => path === `/vaults/v/${id}`), page.origin);
  }
  assert.equal(world.seen.filter(({ path }) => path.split("/").length === 4).length, 4);
});

test("an agent's read signs the page in over several steps and never shows how", async t => {
  const world = await account(t), vault = world.open();
  await vault.manage({ action: "connect", key: world.key });
  const next = form("https://login.shop.example", ["username", "password"]), otp = form("https://login.shop.example", ["otp"]);
  const { attach, tabs, fills, replies, calls } = browser(vault, { fill: q => q.values.otp ? null : q.values.password ? otp : next });
  const agent = await attach(t, "executor"), owner = await attach(t, "owner");
  const page = tabs.get("one");
  assert.deepEqual(said(await agent.command("snapshot")), []);
  page.form = form("https://www.shop.example", ["username"]);
  assert.equal((await owner.command("inspect")).errors, undefined);
  assert.equal(fills().length, 0);
  const meta = await agent.command("snapshot");
  assert.deepEqual(said(meta), ["Signed in to www.shop.example with the login from 1Password."]);
  assert.deepEqual(Object.keys(meta.errors[0]), ["level", "text", "timestamp"]);
  assert.equal(meta.signIn, undefined);
  assert.deepEqual(fills().map(({ values, origin, generation, as }) => [values, origin, generation, as.role]), [
    [{ username: user }, "https://www.shop.example", 1, "executor"],
    [{ username: user, password: secret }, "https://login.shop.example", 1, "executor"],
    [{ otp: code }, "https://login.shop.example", 1, "executor"]]);
  const refs = calls.map(q => q.ref).filter(Boolean);
  assert.equal(new Set(refs).size, refs.length);
  assert.doesNotMatch(replies.join(), new RegExp([secret, user, code, "signIn\""].join("|")));
  assert.doesNotMatch(readFileSync(world.file, "utf8"), new RegExp([secret, user, code].join("|")));
  // Seszat shows the entry only in some reads, so all of them carry it for a minute.
  assert.deepEqual(said(await agent.command("inspect")), said(meta));
  // But never beside a form that is back.
  page.form = form("https://www.shop.example", ["username"]);
  assert.match(said(await agent.command("inspect")).join(), /a moment ago\. Reload the page/);
  page.form = null;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + minute });
  assert.deepEqual(said(await agent.command("inspect")), []);
});

test("a site gets one attempt: across tabs, restarts and a refusal", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const world = await account(t), page = form("https://shop.example");
  await world.open().manage({ action: "connect", key: world.key });
  world.seen.length = 0;
  // The mark must be on disk before the login is read.
  world.answer = () => { assert.ok(JSON.parse(readFileSync(world.file, "utf8")).marks[page.origin]); return [200, {}]; };
  const start = async () => {
    const vault = world.open(), side = browser(vault, { fill: () => page });
    for (const tab of side.tabs.values()) tab.form = page;
    return { ...side, vault, agent: await side.attach(t, "executor") };
  };
  let { agent, fills, vault } = await start();
  const both = await Promise.all([agent.command("snapshot", "one"), agent.command("inspect", "two")]);
  assert.match(said(both[0]).join(), /^The login from 1Password for shop\.example was refused\. Ask the owner/);
  assert.match(said(both[1]).join(), /a moment ago\. Reload the page/);
  assert.equal(fills().length, 1);
  assert.equal(world.seen.length, 2);
  // The same tab still hears the reason, not that there was an attempt.
  assert.deepEqual(said(await agent.command("inspect")), said(both[0]));

  ({ agent, fills, vault } = await start());
  t.mock.timers.setTime(Date.now() + 23 * hour);
  assert.match(said(await agent.command("snapshot")).join(), /was refused/);
  assert.equal(fills().length, 0);
  await vault.manage({ action: "refresh" });
  world.answer = null;
  await agent.command("snapshot");
  assert.equal(fills().length, 1);
  t.mock.timers.setTime(Date.now() + day);
  await agent.command("snapshot");
  assert.equal(fills().length, 2);

  // An attempt that the site did not refuse blocks the next one for half an hour.
  await vault.manage({ action: "refresh" });
  const attempt = () => vault.signIn(page, { signal: new AbortController().signal, started() {}, fill: async () => ({ refused: "changed" }) });
  assert.equal(await attempt(), "unsure");
  t.mock.timers.setTime(Date.now() + 30 * minute - 1);
  assert.equal(await attempt(), "earlier");
  t.mock.timers.setTime(Date.now() + 1);
  assert.equal(await attempt(), "unsure");
});

test("a refused password goes out once, not once per subdomain", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const world = await account(t);
  await world.open().manage({ action: "connect", key: world.key });
  const vault = world.open(), { attach, tabs, fills } = browser(vault, { fill: (q, page) => page.form });
  const agent = await attach(t, "executor");
  const visit = (host, tab = "one") => { tabs.get(tab).form = form(`https://${host}.example`); return agent.command("inspect", tab); };
  const both = await Promise.all([visit("shop"), visit("www.shop", "two")]);
  assert.match(said(both[1]).join(), /a moment ago/);
  assert.match(said(await visit("login.shop")).join(), /^The login from 1Password for login\.shop\.example was refused\./);
  t.mock.timers.setTime(Date.now() + day - 1);
  await visit("m.shop");
  assert.equal(fills().length, 1);
  t.mock.timers.setTime(Date.now() + 1);
  await visit("m.shop");
  assert.equal(fills().length, 2);
  await vault.manage({ action: "refresh" });
  await visit("m.shop");
  assert.equal(fills().length, 3);
});

// Seszat sends `inspect` for these as well, but the agent sees `errors` only in a snapshot.
test("a status, scroll or wait can start the one attempt, and the next snapshot says how it ended", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const world = await account(t), vault = world.open(), page = form("https://shop.example");
  await vault.manage({ action: "connect", key: world.key });
  world.seen.length = 0;
  const { attach, tabs, fills } = browser(vault, { fill: () => ({ refused: "disabled" }) });
  const agent = await attach(t, "executor");
  for (const tab of tabs.values()) tab.form = page;
  const reads = [{ includeDownloads: true }, {}, { wanted: "Welcome" }];
  const poll = async tab => { for (const more of reads) assert.equal((await agent.command("inspect", tab, 1, more)).signIn, undefined); };
  await poll("one");
  assert.match(said(await agent.command("snapshot")).join(), /^The browser couldn't finish signing in to shop\.example.* Ask the owner to take over/);
  for (const passed of [0, minute, 28 * minute]) {
    t.mock.timers.setTime(Date.now() + passed);
    await poll("one");
    await poll("two");
  }
  assert.match(said(await agent.command("snapshot")).join(), /a moment ago\. Reload the page/);
  assert.deepEqual([fills().length, world.seen.length], [1, 2]);
  t.mock.timers.setTime(Date.now() + minute);
  await poll("two");
  assert.deepEqual([fills().length, world.seen.length], [2, 4]);
});

test("the list is read again for a missing site at most once an hour", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const world = await account(t);
  await world.open().manage({ action: "connect", key: world.key });
  world.seen.length = 0;
  const vault = world.open();
  const visit = origin => vault.signIn(form(origin), { signal: new AbortController().signal, started() {}, fill: async () => ({ filled: true }) });
  await visit("https://new.example");
  assert.equal(world.seen.length, 0);
  t.mock.timers.setTime(Date.now() + hour);
  world.answer = () => [503, {}];
  await Promise.all([visit("https://new.example"), visit("https://other.example")]);
  // One read, which the library itself tried five times.
  assert.equal(world.seen.length, 5);
  world.answer = null;
  world.items = [login("new", website("new.example"))];
  await visit("https://new.example");
  assert.equal(world.seen.length, 5);
  t.mock.timers.setTime(Date.now() + hour);
  assert.equal(await visit("https://new.example"), "done");
  assert.equal(world.seen.length, 10);
});

test("a password that didn't get in rests on every site of its login, however the attempt ended", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const world = await account(t), hosts = ["shop", "www.shop", "login.shop", "m.shop"];
  let vault = world.open(), sent = 0, stop;
  const go = (host, end) => {
    stop = new AbortController();
    return vault.signIn(form(`https://${host}.example`), { signal: stop.signal, started() {}, fill: async () => { sent++; return end(); } });
  };
  const wrong = () => ({ refused: "dialog" });
  world.otp = null;
  // A dialog, a code that the login doesn't have, an error, a takeover, and a process that dies meanwhile.
  for (const end of [wrong, () => ({ filled: true, signIn: form("https://shop.example", ["otp"]) }), () => { throw new Error("gone"); },
    () => { stop.abort(); return {}; }, () => new Promise(() => {})]) {
    await vault.manage({ action: "connect", key: world.key });
    const before = sent, first = go("shop", end).catch(() => {});
    await until(() => sent > before);
    if (end.toString().includes("Promise")) vault = world.open();
    else await first;
    for (const host of hosts) assert.equal(await go(host, wrong), "earlier");
    assert.equal(sent, before + 1);
  }
  // Three such endings in 24 hours, and the next one when the first of them is a day old.
  await vault.manage({ action: "refresh" });
  const start = Date.now(), before = sent;
  for (let i = 0; i < 48; i++) {
    t.mock.timers.setTime(start + i * 30 * minute);
    for (const host of hosts) await go(host, wrong);
  }
  assert.equal(sent, before + 3);
  t.mock.timers.setTime(start + day);
  assert.equal(await go("shop", wrong), "unsure");
  assert.equal(await go("m.shop", wrong), "earlier");
  // Read again lifts it, and a success leaves nothing behind.
  await vault.manage({ action: "refresh" });
  for (const host of hosts) assert.equal(await go(host, () => ({ filled: true })), "done");
});

test("a code field beside the password is no refusal, and neither is a fill that the worker refused", async t => {
  const world = await account(t), vault = world.open(), origin = "https://shop.example";
  const both = ["username", "password"], all = [...both, "otp"];
  const run = async (...replies) => {
    await vault.manage({ action: "connect", key: world.key });
    const values = [];
    const kind = await vault.signIn(form(origin), { signal: new AbortController().signal, started() {},
      fill: async q => { values.push(Object.keys(q.values)); return replies.shift(); } });
    return [kind, values, Object.values(JSON.parse(readFileSync(world.file, "utf8")).tries ?? {}).filter(({ refused }) => refused).length];
  };
  const shows = fields => ({ filled: true, signIn: form(origin, fields) });
  assert.deepEqual(await run(shows(all), { filled: true }), ["done", [both, all], 0]);
  // Whatever the page shows next, the password never goes out a third time.
  assert.deepEqual(await run(shows(all), shows(all)), ["refused", [both, all], 1]);
  assert.deepEqual(await run(shows(all), shows(both)), ["refused", [both, all], 1]);
  for (const reason of ["unsent", "unfinished"]) {
    assert.deepEqual(await run({ refused: reason }), ["unsure", [both], 0]);
    assert.deepEqual(await run(shows(all), { refused: reason }), ["unsure", [both, all], 0]);
  }
  world.otp = null;
  assert.deepEqual(await run(shows(all)), ["check", [both], 0]);
});

test("a page that asks for more than the login has ends with a reason", async t => {
  const world = await account(t), vault = world.open();
  world.otp = null;
  world.items = ["a", "b", "c", "d", "e"].map(id => login(id, website(`https://${id}.example`)));
  await vault.manage({ action: "connect", key: world.key });
  const run = async (id, fields, ...steps) => {
    const values = [];
    const kind = await vault.signIn(form(`https://${id}.example`, fields), { signal: new AbortController().signal, started() {},
      fill: async q => { values.push(Object.keys(q.values)); const signIn = steps.shift(); return { filled: true, ...(signIn && { signIn }) }; } });
    return [kind, values];
  };
  assert.deepEqual(await run("a", undefined, form("https://a.example", ["otp"])), ["check", [["username", "password"]]]);
  world.otp = code;
  const otp = form("https://b.example", ["otp"]);
  assert.deepEqual(await run("b", undefined, otp, otp), ["check", [["username", "password"], ["otp"]]]);
  assert.deepEqual(await run("c", ["username"]), ["check", [["username"]]]);
  // The next step belongs to a site that the login doesn't name.
  assert.deepEqual(await run("d", ["username"], form("https://evil.example", ["password"])), ["check", [["username"]]]);
  world.answer = () => [500, {}];
  assert.deepEqual(await run("e"), ["silent", []]);
  assert.equal((await vault.manage({ action: "status" })).problem, "offline");
});

// A stand-in for onePassword whose attempt lasts as long as the test wants.
function slow() {
  const attempts = [];
  return { attempts, manage: () => ({}), signIn(form, { signal, started, fill }) {
    const attempt = { signal, fill, ...Promise.withResolvers() };
    attempts.push(attempt);
    started();
    return attempt.promise;
  } };
}

test("no command of an agent waits longer than 12 seconds, and the owner never waits", async t => {
  const vault = slow(), { attach, tabs, calls } = browser(vault);
  const agent = await attach(t, "executor"), owner = await attach(t, "owner");
  tabs.get("one").form = form("https://shop.example");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = agent.command("snapshot");
  await until(() => vault.attempts.length);
  const others = ["inspect", "snapshot", "point"].map(op => agent.command(op));
  // Another tab of the agent and every device of the owner go on.
  assert.equal((await agent.command("inspect", "two")).refused, undefined);
  assert.equal((await owner.command("point")).refused, undefined);
  await settle();
  t.mock.timers.tick(12000);
  const running = "The browser is signing in to shop.example with the login from 1Password. Read the page again in a moment.";
  assert.deepEqual(said(await first), [running]);
  const [inspect, snapshot, point] = await Promise.all(others);
  assert.deepEqual([said(inspect), said(snapshot), point.refused], [[running], [running], "busy"]);
  assert.equal(calls.filter(q => q.as?.role === "executor" && q.tab === "one").length, 1);
  assert.equal(inspect.signIn, undefined);
  // The attempt went on. The next read waits for it and gets the new page.
  const next = agent.command("snapshot");
  await vault.attempts[0].fill({ origin: "https://shop.example", target: "https://shop.example", values: { password: secret } });
  vault.attempts[0].resolve("done");
  assert.deepEqual(said(await next), ["Signed in to shop.example with the login from 1Password."]);
  // One that never ends stops after 40 seconds.
  tabs.get("two").form = form("https://shop.example");
  const stuck = agent.command("inspect", "two");
  await until(() => vault.attempts.length === 2);
  await settle();
  t.mock.timers.tick(40000);
  await stuck;
  assert.equal(vault.attempts[1].signal.aborted, true);
  tabs.get("two").form = null;
  assert.match(said(await agent.command("inspect", "two")).join(), /^The browser couldn't finish signing in to shop\.example/);
});

test("a command that waited still answers in time or is never sent", async t => {
  const gate = Promise.withResolvers(), vault = slow();
  let held = false;
  const { attach, tabs, calls } = browser(vault, { command: () => held && gate.promise });
  const agent = await attach(t, "executor");
  tabs.get("one").form = form("https://shop.example");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = agent.command("inspect");
  await until(() => vault.attempts.length);
  const second = agent.command("inspect");
  const point = agent.command("point");
  await settle();
  // Seszat would have given up before a click this late came back.
  t.mock.timers.tick(9000);
  await settle();
  held = true;
  vault.attempts[0].resolve("silent");
  await settle();
  assert.equal(calls.some(q => q.command?.op === "point"), false);
  assert.equal((await point).refused, "busy");
  t.mock.timers.tick(12000);
  await settle();
  assert.match(said(await first).join(), /^The browser couldn't get the login/);
  assert.deepEqual(said(await second),
    ["The browser is signing in to shop.example with the login from 1Password. Read the page again in a moment."]);
});

test("a takeover, a closed tab, another run and a lost connection end the attempt", async t => {
  const vault = slow(), { attach, tabs } = browser(vault);
  const owner = await attach(t, "owner");
  for (const page of tabs.values()) page.form = form("https://shop.example");
  let agent = await attach(t, "executor");
  const taken = agent.command("snapshot");
  await until(() => vault.attempts.length === 1);
  await owner.call({ op: "control", worker: "boot", tab: "one", generation: 1, controller: "owner", private: true });
  assert.deepEqual(await taken, { refused: "revoked" });
  // Without a sign-in the worker itself answers a stale command, as before.
  assert.deepEqual(await agent.command("point", "one", 1), { refused: "controller" });
  assert.equal(vault.attempts[0].signal.aborted, true);
  const closed = agent.command("inspect", "three");
  await until(() => vault.attempts.length === 2);
  await owner.call({ op: "close", worker: "boot", tab: "three", generation: 1 });
  assert.equal(vault.attempts[1].signal.aborted, true);
  assert.deepEqual(await closed, { refused: "expired" });
  const replaced = agent.command("inspect", "two");
  await until(() => vault.attempts.length === 3);
  await agent.call({ op: "run", environment: "work", thread: "thread", run: "next" });
  assert.equal(vault.attempts[2].signal.aborted, true);
  assert.deepEqual(await replaced, { refused: "revoked" });
  agent = await attach(t, "executor");
  const lost = assert.rejects(agent.command("inspect", "two"));
  await until(() => vault.attempts.length === 4);
  agent.close();
  assert.equal(vault.attempts[3].signal.aborted, true);
  await lost;
});

test("an agent gets its page whatever goes wrong with 1Password", async t => {
  const vault = slow(), { attach, tabs } = browser(vault);
  const agent = await attach(t, "executor");
  tabs.get("one").form = form("https://shop.example");
  const read = agent.command("snapshot");
  await until(() => vault.attempts.length);
  vault.attempts[0].reject(new Error(secret));
  const meta = await read;
  assert.equal(meta.record.tab, "one");
  assert.match(said(meta).join(), /^The browser couldn't finish signing in to shop\.example/);
  tabs.get("two").form = { ...form("https://shop.example"), origin: "nonsense" };
  assert.equal((await agent.command("inspect", "two")).record.tab, "two");
});
