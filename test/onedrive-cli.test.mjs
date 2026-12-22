// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "./fixtures/microsoft-fetch.mjs";
import { fakeMicrosoft } from "./fixtures/microsoft.mjs";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { signIn } from "../build/seszat/tet/integration-microsoft.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";

const script = new URL("../build/seszat/storage/onedrive-cli.mjs", import.meta.url).pathname;
const redirect = new URL("./fixtures/microsoft-fetch.mjs", import.meta.url).href;
const mb = 1024 * 1024;

// A home with a signed-in OneDrive, the encrypted sync route's handler, a paired host's bridge and the command itself.
async function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-onedrive-cli-"));
  for (const name of ["drive", "home", "host", "work"]) fs.mkdirSync(join(dir, name));
  const fake = await fakeMicrosoft(join(dir, "drive"), { clientId: signIn.clientId });
  process.env.FAKE_MICROSOFT = fake.url;
  const home = createHome(join(dir, "home", "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home",
    hosts: [{ environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "x".repeat(32) } }] }, () => {});
  const integrations = params => home.call("integrations", "personal", params, t.signal, true);
  const { id } = await integrations({ op: "add", source: "builtin", kind: "microsoft" });
  const { authorizationUrl } = await integrations({ op: "signIn", id, redirectUri: "https://nostreka.com/oauth/callback" });
  await integrations({ op: "completeSignIn", ...await fake.accept(authorizationUrl) });

  const state = { offline: false, refused: 0 };
  const sync = { access: "sync", homeEnvironmentId: "home", spaceId: "personal", environmentId: "paired" };
  const handle = guidanceGrant({ homeEnvironmentId: "home", async guidance({ method, spaceId, params }, signal) {
    try {
      return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } };
    } catch (error) {
      return { status: error.status ?? 502, data: { error: error.message } };
    }
  } }, { device: "paired-dev", guidance: sync, current: () => true, signal: new AbortController().signal });
  const bridge = createTasksBridge({ home: join(dir, "host") });
  await bridge.reconcileActiveRoutes(["sync"]);
  await bridge.setSyncRoute("sync", { guidance: sync, request: async (call, signal) => {
    if (!state.offline) return handle(call, signal);
    state.refused++;
    throw new Error("offline");
  } });
  const { url, token } = JSON.parse(fs.readFileSync(bridge.descriptorPath, "utf8"));
  t.after(async () => {
    await bridge.close();
    home.close();
    fake.close();
    fs.rmSync(dir, { recursive: true });
  });

  const output = [];
  function start(...args) {
    const child = spawn(process.execPath, ["--import", redirect, script, ...args], { cwd: join(dir, "work"),
      env: { PATH: process.env.PATH, FAKE_MICROSOFT: fake.url, NTSK_SERVER: url, NTSK_AUTH_TOKEN: token, SESZAT_THREAD_ID: "thread", ...(state.fullDisk && { FAKE_FULL_DISK: "1" }) } });
    const text = { out: "", err: "" };
    child.stdout.on("data", data => { text.out += data; });
    child.stderr.on("data", data => { text.err += data; });
    const done = once(child, "close").then(([code]) => {
      output.push(text.out, text.err);
      return { code, err: text.err, value: text.out && JSON.parse(text.out) };
    });
    return { child, done };
  }
  return { dir: join(dir, "work"), fake, state, start, run: (...args) => start(...args).done,
    noLeaks() {
      const seen = output.join("\n");
      assert.ok(seen.length);
      for (const secret of fake.secrets) assert.ok(!seen.includes(secret));
    } };
}

const until = async check => {
  for (const end = Date.now() + 20_000; !check(); await new Promise(resolve => setTimeout(resolve, 5))) {
    assert.ok(Date.now() < end, `never happened: ${check}`);
  }
};

// Catches a large upload that starts over after a break, needs the home for every part, duplicates or corrupts bytes,
// reports a finished file as failed, or prints an address.
test("a large upload survives a lost connection, an offline home, a killed command and a lost answer", { timeout: 60_000 }, async t => {
  const { dir, fake, state, start, run, noLeaks } = await setup(t);
  const bytes = randomBytes(42 * mb + 123), name = "Kopia żółta.bin";
  fs.writeFileSync(join(dir, name), bytes);
  const parts = () => fake.requests.filter(({ method, url }) => method === "PUT" && url.pathname.startsWith("/up/")).length;

  const first = start("put", name, "--folder", "root");
  await until(() => parts() === 2);
  first.child.kill("SIGKILL");
  await first.done;
  fake.cutUpload = 3 * mb;
  fake.loseLast = true;
  // The home is away for all but the last look at the finished file.
  const second = start("put", name, "--folder", "root");
  await until(() => parts() >= 3);
  state.offline = true;
  await until(() => state.refused);
  state.offline = false;
  const { code, value, err } = await second.done;
  assert.equal(code, 0, err);
  assert.deepEqual([value.name, value.size], [name, bytes.length]);
  assert.ok(fake.content(value.id).equals(bytes));
  assert.equal(fake.requests.filter(({ url }) => url.pathname.endsWith("/createUploadSession")).length, 1);
  assert.ok(parts() <= 8, `${parts()} parts`);
  assert.ok(fake.requests.every(({ url, authorization }) => !authorization || url.hostname === "graph.microsoft.com"));
  noLeaks();
});

// Catches a save over somebody else's edit, before the upload or while it runs, and a download that mixes two versions,
// restarts from nothing or replaces edited local work.
test("a changed file is refused on the way up and never mixed on the way down", { timeout: 60_000 }, async t => {
  const { dir, fake, run, noLeaks } = await setup(t);
  const folder = fake.add({ name: "Praca" });
  const original = randomBytes(12 * mb), item = fake.add({ name: "zeszyt.xlsx", parent: folder.id, content: original });
  fake.cutDownload = 5 * mb;
  const got = await run("get", item.id);
  assert.equal(got.code, 0, got.err);
  assert.ok(fs.readFileSync(join(dir, "zeszyt.xlsx")).equals(original));
  const sent = fake.requests.filter(({ url }) => url.pathname.startsWith("/dl/"));
  assert.equal(sent.length, 2);

  const edited = randomBytes(12 * mb);
  fs.writeFileSync(join(dir, "zeszyt.xlsx"), edited);
  assert.equal((await run("get", item.id)).code, 2);
  assert.ok(fs.readFileSync(join(dir, "zeszyt.xlsx")).equals(edited));

  fake.edit(item.id, original);
  const put = version => run("put", "zeszyt.xlsx", "--replace", item.id, "--version", version);
  const early = await put(got.value.version);
  assert.equal(early.code, 2);
  assert.match(early.err, /changed in OneDrive/);
  const [{ version }] = [(await run("get", item.id, "-o", "nowy.xlsx")).value];
  const replacing = put(version);
  await until(() => fake.uploads.size && [...fake.uploads.values()][0].received);
  fake.edit(item.id, original);
  const late = await replacing;
  assert.equal(late.code, 2);
  assert.ok(fake.content(item.id).equals(original));
  assert.equal(fake.uploads.size, 0);

  const current = (await run("get", item.id, "-o", "nowy.xlsx", "--force")).value;
  assert.equal((await put(current.version)).code, 0);
  assert.ok(fake.content(item.id).equals(edited));

  fake.add({ name: "pusty.txt", parent: fake.add({ name: "Głęboko", parent: folder.id }).id, content: "" });
  fake.add({ name: "../ucieczka.txt", parent: folder.id, content: "x" });
  const all = await run("get", folder.id, "-o", "folder");
  assert.deepEqual([all.code, all.value.files, all.value.failed], [1, 2, 1]);
  assert.ok(fs.existsSync(join(dir, "folder/Głęboko/pusty.txt")) && !fs.existsSync(join(dir, "ucieczka.txt")));
  const addresses = () => fake.requests.filter(({ url }) => url.search.includes("downloadUrl")).length, before = addresses();
  assert.equal((await run("get", folder.id, "-o", "folder")).value.unchanged, 2);
  assert.equal(addresses(), before);
  noLeaks();
});

// Catches a download that ignores --force, writes through a link that leads elsewhere, replaces one unasked, lets a name
// reach the terminal raw, or goes on asking for files after the disk is full.
test("a folder download respects links, names and a full disk", { timeout: 60_000 }, async t => {
  const { dir, fake, state, run } = await setup(t);
  const folder = fake.add({ name: "Zdjęcia" }), inner = fake.add({ name: "Rok", parent: folder.id });
  const plan = fake.add({ name: "plan.txt", parent: folder.id, content: "nowy" });
  fake.add({ name: "lato.jpg", parent: inner.id, content: "x" });
  fake.add({ name: "\u001b[31mzły\u009b.txt", parent: folder.id, content: "x" });
  for (const name of ["elsewhere", "real"]) fs.mkdirSync(join(dir, name));
  fs.symlinkSync("real", join(dir, "named"));
  fs.symlinkSync("../elsewhere", join(dir, "real/Rok"));
  fs.symlinkSync("nowhere", join(dir, "real/plan.txt"));
  const first = await run("get", folder.id, "-o", "named");
  assert.deepEqual([first.code, first.value.files, first.value.failed], [1, 0, 3]);
  assert.deepEqual(fs.readdirSync(join(dir, "elsewhere")), []);
  assert.ok(fs.lstatSync(join(dir, "real/plan.txt")).isSymbolicLink());
  assert.ok(!/[\u001b\u009b]/.test(JSON.stringify(first.value.problems).replaceAll("\\u001b", "")) && !first.err.includes("\u001b"));

  const get = (...more) => run("get", plan.id, "-o", "plan.txt", ...more);
  await get();
  const { mtime } = fs.statSync(join(dir, "plan.txt"));
  fs.writeFileSync(join(dir, "plan.txt"), "inny");
  fs.utimesSync(join(dir, "plan.txt"), mtime, mtime);
  assert.equal((await get()).value.unchanged, true);
  assert.equal((await get("--force")).code, 0);
  assert.equal(fs.readFileSync(join(dir, "plan.txt"), "utf8"), "nowy");

  const many = fake.add({ name: "Dużo" });
  for (let n = 0; n < 40; n++) fake.add({ name: `${n}.txt`, parent: many.id, content: "treść" });
  const before = fake.requests.length;
  state.fullDisk = true;
  const full = await run("get", many.id);
  assert.equal(full.code, 1);
  assert.match(full.err, /ENOSPC.*stopped/);
  assert.ok(fake.requests.length - before < 20);
});

// Catches a save by someone else during the final megabytes being overwritten, or replaced without a word when it falls
// into the very last part.
test("a save by someone else near the end of an upload is never lost silently", { timeout: 60_000 }, async t => {
  const { dir, fake, state, run, noLeaks } = await setup(t);
  fake.sameSecond = "2026-12-22T12:00:00Z";
  const item = fake.add({ name: "zeszyt.xlsx", content: "stary" }), theirs = randomBytes(1000), mine = randomBytes(12 * mb);
  fs.writeFileSync(join(dir, "zeszyt.xlsx"), mine);
  const version = async () => (await run("get", item.id, "-o", `v${Math.random()}`)).value.version;
  const put = async () => run("put", "zeszyt.xlsx", "--replace", item.id, "--version", await version());
  fake.onPart = from => { if (from === 10 * mb) fake.edit(item.id, theirs); };
  const refused = await put();
  assert.equal(refused.code, 2);
  assert.match(refused.err, /changed in OneDrive.*untouched/);
  assert.ok(fake.content(item.id).equals(theirs) && fs.readFileSync(join(dir, "zeszyt.xlsx")).equals(mine));
  assert.equal(fake.uploads.size, 0);

  fake.onPart = undefined;
  fake.beforeLast = () => fake.edit(item.id, theirs);
  const overtaken = await put();
  assert.deepEqual([overtaken.code, overtaken.value.overtaken], [2, true]);
  assert.match(overtaken.value.note, /version history/);
  // The home is offline just when the upload ends. The last check waits for it.
  fake.beforeLast = () => { state.offline = true; };
  const waited = put();
  await until(() => state.offline && state.refused);
  state.offline = false;
  const quiet = await waited;
  assert.deepEqual([quiet.code, quiet.value.note], [0, undefined]);
  noLeaks();
});

// Catches an upload that continues with another file of the same size and date, or with one that changes on the way.
test("a resumed upload never joins two different local files", { timeout: 60_000 }, async t => {
  const { dir, fake, start, run } = await setup(t);
  const path = join(dir, "film.bin"), size = 32 * mb, date = new Date("2026-12-01T10:00:00Z");
  const write = bytes => { fs.writeFileSync(path, bytes); fs.utimesSync(path, date, date); };
  const parts = () => fake.requests.filter(({ method, url }) => method === "PUT" && url.pathname.startsWith("/up/")).length;
  write(randomBytes(size));
  const first = start("put", "film.bin", "--folder", "root");
  await until(() => parts() === 2);
  first.child.kill("SIGKILL");
  await first.done;
  const second = randomBytes(size);
  write(second);
  const { code, value, err } = await run("put", "film.bin", "--folder", "root");
  assert.equal(code, 0, err);
  assert.ok(fake.content(value.id).equals(second));

  fake.onPart = from => { if (from === 10 * mb) write(randomBytes(size)); };
  const mixed = await run("put", "film.bin", "--folder", "root", "--name", "inny.bin");
  assert.equal(mixed.code, 2);
  assert.match(mixed.err, /changed during the upload, so nothing was saved/);
  assert.ok(![...fake.items.values()].some(item => item.name === "inny.bin"));
});
