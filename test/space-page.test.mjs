// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHome } from "../build/seszat/tet/service.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";

const uid = n => "01H" + String(n).padStart(23, "0");
const kata = n => "kata-" + uid(n).toLowerCase();

// A home whose ledger answers from memory, asked the way a paired phone asks it.
async function openHome(t, count) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-space-page-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = { broken: 0, running: 0, most: 0, requests: 0,
    projects: Array.from({ length: count }, (_, i) => ({ id: i + 1, uid: uid(i + 1), name: "p" + (i + 1), stats: { open: i } })) };
  const tasks = { async request(_, path) {
    ledger.most = Math.max(ledger.most, ++ledger.running);
    ledger.requests++;
    await new Promise(resolve => setTimeout(resolve, 2));
    ledger.running--;
    const { pathname, searchParams } = new URL(path, "http://ledger");
    if (pathname === "/api/v1/projects") return { status: 200, data: { projects: ledger.projects } };
    const n = Number(pathname.match(/projects\/(\d+)\//)?.[1]);
    if (n && n === ledger.broken) throw Object.assign(new Error("Tasks ledger request failed."), { status: 502 });
    const issue = (ref, more) => ({ uid: uid(n * 100), project_id: n, short_id: ref + n, title: ref + " " + n, status: "open", ...more });
    if (pathname.endsWith("/ready")) return { status: 200, data: { issues: [issue("next")] } };
    if (pathname.endsWith("/issues") && n) {
      assert.equal(searchParams.get("status"), "open");
      return { status: 200, data: { issues: [issue("now", { owner: "agent", metadata: { "seszat.threads": ["t" + n] } }), issue("next")] } };
    }
    return { status: 200, data: { issues: [], rows: [] } };
  } };
  const found = Promise.withResolvers();
  const home = createHome(join(dir, "tet.sqlite"), { owner: "owner", homeEnvironmentId: "home", storageDir: dir, hosts: [
    { environmentId: "home", name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } },
  ] }, () => { if (home?.getSpace(kata(count))) found.resolve(); }, tasks);
  t.after(() => home.close());
  home.start();
  await found.promise;
  const own = (method, spaceId, params = {}) => home.call(method, spaceId, params, t.signal, true);
  const grant = homeGrant({ homeEnvironmentId: "home", async request({ method, spaceId, params }, signal) {
    return { status: 200, data: { value: await home.call(method, spaceId, params, signal) } };
  } });
  const ask = async (method, spaceId) => (await grant.request({ method, spaceId }, t.signal)).data.value;
  return { dir, home, ledger, own, ask };
}

// Catches a page that asks the ledger project by project, floods it, loses every task to one broken project,
// or shows tasks from an archived project or another Space.
test("one request returns the tasks of a Space's projects", { timeout: 10000 }, async t => {
  const { ledger, own, ask } = await openHome(t, 18);
  const hidden = await own("createSpace", "personal", { name: "Case", visibleToOthers: false });
  await own("editSpace", "personal", { id: kata(2), parentId: hidden.id });
  await own("editSpace", "personal", { id: kata(3), archived: true });
  ledger.most = ledger.requests = 0;
  const all = await ask("spaceTasks", "personal");
  assert.equal(all.partial, false);
  assert.deepEqual(all.projects.map(p => p.name).sort(), ledger.projects.map(p => p.name).filter(name => !["p2", "p3"].includes(name)).sort());
  assert.deepEqual(all.projects.find(p => p.id === kata(5)), { id: kata(5), name: "p5", open: 4,
    inProgress: [{ ref: "now5", title: "now 5", owner: "agent", threadIds: ["t5"] }],
    ready: [{ ref: "next5", title: "next 5", owner: undefined }], closed: [], truncated: false });
  assert.ok(ledger.most > 3 && ledger.most <= 20, `${ledger.most} at once`);
  assert.equal(ledger.requests, 1 + 16 * 3);
  // A project and the Space that holds it always reach each other, also when others cannot see them.
  assert.deepEqual((await ask("spaceTasks", hidden.id)).projects.map(p => p.name), ["p2"]);
  ledger.broken = 5;
  const partial = await ask("spaceTasks", "personal");
  assert.equal(partial.partial, true);
  assert.equal(partial.projects.length, 15);
  await assert.rejects(ask("spaceTasks", kata(1)), { status: 404 });
});

// Catches old documents pushed to the top, a new project without a folder reported as a failure,
// and names from a hidden Space or an archived project shown on another Space's page.
test("one request returns the latest documents of a Space and its projects", { timeout: 10000 }, async t => {
  const { dir, home, own, ask } = await openHome(t, 4);
  const hidden = await own("createSpace", "personal", { name: "Case", visibleToOthers: false });
  await own("editSpace", "personal", { id: kata(2), parentId: hidden.id });
  const folder = id => join(dir, "spaces", home.getSpace(id).folderName);
  const write = (id, name, minute) => {
    fs.mkdirSync(folder(id), { recursive: true });
    fs.writeFileSync(join(folder(id), name), name);
    fs.utimesSync(join(folder(id), name), minute * 60, minute * 60);
  };
  write("personal", "lease.pdf", 3);
  write("personal", "notes.tmp", 99);
  write(kata(1), "decisions.md", 5);
  write(kata(2), "secret.md", 9);
  write(kata(3), "old.md", 9);
  await own("editSpace", "personal", { id: kata(3), archived: true });
  fs.rmSync(folder(kata(4)), { recursive: true, force: true });
  const { documents, partial } = await ask("spaceDocuments", "personal");
  assert.equal(partial, false);
  assert.deepEqual(documents.map(({ revisionId, ...row }) => (assert.equal(typeof revisionId, "string"), row)), [
    { spaceId: kata(1), name: "decisions.md", updatedAt: "1970-01-01T00:05:00.000Z" },
    { spaceId: "personal", name: "lease.pdf", updatedAt: "1970-01-01T00:03:00.000Z" },
  ]);
  assert.deepEqual((await ask("spaceDocuments", hidden.id)).documents.map(row => row.name), ["secret.md"]);
  for (let i = 0; i < 25; i++) write(kata(1), `d${i}.md`, 10 + i);
  assert.deepEqual((await ask("spaceDocuments", "personal")).documents.map(row => row.name),
    Array.from({ length: 20 }, (_, i) => `d${24 - i}.md`));
});
