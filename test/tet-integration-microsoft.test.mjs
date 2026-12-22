// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../build/seszat/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { createServer, kind, settings } from "../build/seszat/tet/integration-microsoft.mjs";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";

const clientId = "11111111-2222-4333-8444-555555555555";
const issuer = "https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0";
const tokenUrl = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const api = "https://graph.microsoft.com/v1.0";
const start = Date.parse("2026-12-20T12:00:00Z");
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const idToken = sub =>
  ["e30", Buffer.from(JSON.stringify({ iss: issuer, aud: clientId, sub, exp: start / 1000 + 3600 })).toString("base64url"), "x"].join(".");
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const photo = (id, name, takenDateTime) => ({
  id, name, webUrl: `https://onedrive.live.com/?id=${id}`, file: { mimeType: name.endsWith(".heic") ? "image/heic" : "image/jpeg" },
  image: {}, ...(takenDateTime && { photo: { takenDateTime } }),
});

// A personal drive D1: root holds Photos (P), Docs (X) and a shortcut; Photos holds Trip (T).
const children = {
  root: [{ id: "P", name: "Photos", folder: {} }, { id: "X", name: "Docs", folder: {} },
    { id: "R", name: "Shared with me", folder: {}, remoteItem: { id: "Z" } }],
  P: [photo("A", "a.jpg", "2024-05-01T22:30:00Z"), photo("B", "b.heic", "2024-05-02T08:00:00Z"),
    photo("N", "no-date.jpg"), { id: "T", name: "Trip", folder: {} },
    { ...photo("S", "shortcut.jpg", "2024-05-02T09:00:00Z"), remoteItem: { id: "Y" } }],
  T: [photo("C", "c.jpg", "2024-05-02T10:00:00Z")],
  X: [photo("O", "outside.jpg", "2024-05-02T10:00:00Z")],
};
const items = Object.fromEntries(Object.entries(children).flatMap(([parent, list]) =>
  list.map(entry => [entry.id, { ...entry, parentReference: { driveId: "d1", id: parent === "root" ? "ROOT" : parent } }])));

function graph(url, overrides) {
  const path = url.pathname.replace(/^\/v1\.0/, "");
  if (overrides?.[path]) return overrides[path](url);
  if (path === "/me/drive") return json({ id: "D1", driveType: "personal" });
  let match = path.match(/^\/drives\/D1\/(?:root|items\/(\w+))\/children$/);
  if (match) return json({ value: children[match[1] ?? "root"] ?? [] });
  match = path.match(/^\/drives\/D1\/items\/(\w)\/thumbnails\/0\/medium\/content$/);
  if (match?.[1] === "A") return new Response(null, { status: 302, headers: { location: "https://thumbs.storage.live.com/a.jpg?tempauth=t" } });
  if (match?.[1] === "C") return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
  if (match) return json({ error: { code: "itemNotFound" } }, 404);
  match = path.match(/^\/drives\/D1\/items\/(\w)$/);
  if (match && items[match[1]]) return json(items[match[1]]);
  return json({ error: { code: "itemNotFound" } }, 404);
}

// Fake Microsoft: recorded requests, and a token endpoint that rotates strictly, so a spent refresh token fails.
function microsoft({ token, overrides } = {}) {
  const calls = [], spent = new Set();
  let issued = 0;
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const call = { url, init, authorization: new Headers(init.headers).get("authorization") };
    calls.push(call);
    if (url.href === tokenUrl) {
      call.form = Object.fromEntries(new URLSearchParams(init.body));
      if (token) return token(call.form);
      await new Promise(resolve => setTimeout(resolve, 5));
      if (spent.has(call.form.refresh_token)) return json({ error: "invalid_grant" }, 400);
      spent.add(call.form.refresh_token);
      issued++;
      return json({ access_token: `AT${issued}`, refresh_token: `RT${issued}`, id_token: idToken("SUB-K"), expires_in: 3600,
        scope: "https://graph.microsoft.com/Files.Read openid" });
    }
    if (url.origin === "https://graph.microsoft.com") return graph(url, overrides);
    if (url.hostname === "thumbs.storage.live.com") return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetch };
}

// Stub home: fake Microsoft, Map-backed state, a per-name lock and a fixed clock.
function home({ env = {}, state = new Map(), token, overrides, config = {} } = {}) {
  const { calls, fetch } = microsoft({ token, overrides });
  const locks = new Map(), hidden = new Set();
  const entry = settings({ clientId, clientSecretEnv: "MS_SECRET", ...config });
  const ctx = {
    secret: field => ({ MS_SECRET: "client-secret", ...env })[entry[field]],
    state: { get: key => state.get(key), set: (key, value) => (value === undefined ? state.delete(key) : state.set(key, value)) },
    lock(name, fn) {
      const run = (locks.get(name) ?? Promise.resolve()).then(fn);
      locks.set(name, run.catch(() => {}));
      return run;
    },
    hide: value => hidden.add(value),
    now: () => start,
    timeZone: "Europe/Warsaw",
    signal: new AbortController().signal,
    fetch,
  };
  return { ctx, entry, calls, state, hidden };
}

async function connect({ ctx, entry }) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createServer(entry, ctx).connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  return client;
}

const signedIn = () => new Map([["grant", { refreshToken: "RT0" }], ["subject", "SUB-K"]]);
const selected = () => new Map([...signedIn(), ["folder", { driveId: "D1", folderId: "P", name: "Photos" }]]);
const graphCalls = calls => calls.filter(call => call.url.origin === "https://graph.microsoft.com");

// Catches a refresh that keeps using the old refresh token, never persists Microsoft's rotated one or doesn't hide it.
test("refreshing an access token persists the rotated refresh token for the next operation", async () => {
  const stub = home({ state: signedIn() });
  const client = await connect(stub);
  assert.equal((await client.callTool({ name: "list_folders", arguments: {} })).isError, undefined);
  const [refresh] = stub.calls.filter(call => call.url.href === tokenUrl);
  assert.deepEqual([refresh.form.grant_type, refresh.form.refresh_token, refresh.form.client_secret], ["refresh_token", "RT0", "client-secret"]);
  assert.deepEqual(stub.state.get("grant"), { refreshToken: "RT1", accessToken: "AT1", expiresAt: start + 3600_000 });
  assert.ok(graphCalls(stub.calls).every(call => call.authorization === "Bearer AT1"));
  assert.ok(["RT0", "RT1", "AT1"].every(token => stub.hidden.has(token)));

  stub.state.set("grant", { ...stub.state.get("grant"), expiresAt: start });
  await (await connect(stub)).callTool({ name: "list_folders", arguments: {} });
  assert.equal(stub.calls.filter(call => call.url.href === tokenUrl).at(-1).form.refresh_token, "RT1");
  assert.equal(stub.state.get("grant").refreshToken, "RT2");
});

// Catches re-seeding from the still-set variable after the stored grant rotated or was revoked.
test("the initial grant seeds identity and folder exactly once", async () => {
  const old = JSON.stringify({ subject: "SUB-K", accessToken: "old", refreshToken: "RT-old", expiresAt: 0, scopes: [],
    folder: { driveId: "D1", id: "P", name: "Photos" } });
  const stub = home({ env: { MS_GRANT: old }, config: { initialGrantEnv: "MS_GRANT" } });
  assert.equal(stub.entry.tenant, "consumers");
  await (await connect(stub)).callTool({ name: "list_folders", arguments: {} });
  assert.equal(stub.calls.find(call => call.url.href === tokenUrl).form.refresh_token, "RT-old");
  assert.equal(stub.state.get("subject"), "SUB-K");
  assert.deepEqual(stub.state.get("folder"), { driveId: "D1", folderId: "P", name: "Photos" });
  assert.equal(stub.state.get("grant").refreshToken, "RT1");

  stub.state.delete("grant"); // as after a revocation
  stub.calls.length = 0;
  const again = await (await connect(stub)).callTool({ name: "list_folders", arguments: {} });
  assert.equal(again._meta?.["nostreka/status"], "needs_sign_in");
  assert.equal(stub.calls.length, 0);
});

// Catches shortcut folders leaking into the listing or a wrong class on the tools.
test("folders list the personal drive without shortcuts, and tools declare their classes", async () => {
  const client = await connect(home({ state: signedIn() }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => [tool.name, tool.annotations?.readOnlyHint, tool._meta?.["nostreka/class"]]), [
    ["list_folders", true, undefined], ["select_photo_folder", false, "act"], ["find_photos", true, undefined],
    ["search_files", true, undefined], ["list_files", true, undefined], ["file_details", true, undefined], ["read_file", true, undefined],
    ["create_folder", false, "act"], ["copy_item", false, "act"], ["copy_status", true, undefined], ["move_item", false, "act"],
    ["delete_item", false, undefined], ["download_file", true, undefined], ["upload_file", false, "act"]]);
  const listed = await client.callTool({ name: "list_folders", arguments: {} });
  assert.deepEqual(listed.structuredContent, { folders: [{ folderId: "P", name: "Photos" }, { folderId: "X", name: "Docs" }] });
  assert.deepEqual(JSON.parse(listed.content[0].text), listed.structuredContent);
});

// Catches selecting a shortcut or forgetting the drive the folder belongs to.
test("selecting a folder stores its drive and folder ID", async () => {
  const stub = home({ state: signedIn() });
  const client = await connect(stub);
  const chosen = await client.callTool({ name: "select_photo_folder", arguments: { folderId: "P" } });
  assert.deepEqual(chosen.structuredContent, { folder: "Photos", folderId: "P" });
  assert.deepEqual(stub.state.get("folder"), { driveId: "D1", folderId: "P", name: "Photos" });
  const shortcut = await client.callTool({ name: "select_photo_folder", arguments: { folderId: "R" } });
  assert.equal(shortcut.isError, true);
});

// Catches dates compared in UTC instead of the home's zone, and a scan escaping the selected subtree.
test("photo search matches capture dates in the home time zone inside the selected subtree", async () => {
  const stub = home({ state: selected() });
  const found = await (await connect(stub)).callTool({ name: "find_photos", arguments: { from: "2024-05-02", through: "2024-05-02" } });
  const { photos, partial } = found.structuredContent;
  assert.deepEqual(photos.map(p => p.name), ["a.jpg", "b.heic", "c.jpg"]);
  assert.equal(partial, false);
  assert.equal(photos[0].url, "https://onedrive.live.com/?id=A");
  assert.ok(!graphCalls(stub.calls).some(call => /items\/(X|R|Z|Y)\b/.test(call.url.pathname)));
});

// Catches a missing preview, Graph's credential sent to the redirect host, or a preview of an item moved out.
test("previews arrive as image blocks without forwarding the Graph credential", async () => {
  const stub = home({ state: selected() });
  const found = await (await connect(stub)).callTool({ name: "find_photos", arguments: { from: "2024-05-02", through: "2024-05-02" } });
  const images = found.content.filter(block => block.type === "image");
  assert.equal(images.length, 2);
  assert.deepEqual(images[0], { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" });
  assert.deepEqual(found.structuredContent.photos.map(p => p.preview), [1, undefined, 2]);
  const redirected = stub.calls.find(call => call.url.hostname === "thumbs.storage.live.com");
  assert.equal(redirected.authorization, null);
  assert.equal(redirected.init.redirect, "error");

  const moved = home({ state: selected(), overrides: { "/drives/D1/items/C": () => json({ id: "C", parentReference: { driveId: "D1", id: "X" } }) } });
  const again = await (await connect(moved)).callTool({ name: "find_photos", arguments: { query: "c.jpg" } });
  assert.equal(again.content.some(block => block.type === "image"), false);
  assert.ok(!moved.calls.some(call => call.url.pathname.endsWith("/items/C/thumbnails/0/medium/content")));
});

// Catches a revoked grant reported as an outage, or kept and retried on every call.
test("a revoked grant asks for sign-in and cuts access on the next call", async () => {
  const stub = home({ state: selected(), token: () => json({ error: "invalid_grant", error_description: "secret detail" }, 400) });
  const client = await connect(stub);
  const revoked = await client.callTool({ name: "find_photos", arguments: { query: "a" } });
  assert.equal(revoked.isError, true);
  assert.equal(revoked._meta["nostreka/status"], "needs_sign_in");
  assert.doesNotMatch(revoked.content[0].text, /secret detail|RT0/);
  assert.equal(stub.state.has("grant"), false);
  stub.calls.length = 0;
  assert.equal((await client.callTool({ name: "list_folders", arguments: {} }))._meta["nostreka/status"], "needs_sign_in");
  assert.equal(stub.calls.length, 0);
});

// Catches a grant for another Microsoft account silently replacing the bound one.
test("a grant for a different account is refused", async () => {
  const stub = home({ state: signedIn(), token: () => json({ access_token: "AT", refresh_token: "RT-other", id_token: idToken("SUB-OTHER"), expires_in: 3600 }) });
  const refused = await (await connect(stub)).callTool({ name: "list_folders", arguments: {} });
  assert.equal(refused._meta["nostreka/status"], "needs_sign_in");
  assert.equal(stub.state.get("subject"), "SUB-K");
  assert.equal(stub.state.has("grant"), false);
  assert.equal(graphCalls(stub.calls).length, 0);
});

// Catches throttling turning into an error or into a result that claims to be complete.
test("throttling mid-scan returns the photos found so far marked partial", async () => {
  const stub = home({ state: selected(), overrides: { "/drives/D1/items/T/children": () => json({}, 429, { "retry-after": "5" }) } });
  const found = await (await connect(stub)).callTool({ name: "find_photos", arguments: { query: ".jpg" } });
  assert.deepEqual(found.structuredContent.photos.map(p => p.name), ["a.jpg", "no-date.jpg"]);
  assert.deepEqual([found.structuredContent.partial, found.structuredContent.stoppedBy], [true, "throttled"]);
  assert.equal(kind, "microsoft");
});

// Catches two operations with an expired access token both spending the same rotating refresh token.
test("concurrent searches with an expired access token refresh once and both succeed", async () => {
  const stub = home({ state: new Map([...selected(), ["grant", { refreshToken: "RT0", accessToken: "AT0", expiresAt: start }]]) });
  const results = await Promise.all([1, 2].map(async () =>
    (await connect(stub)).callTool({ name: "find_photos", arguments: { query: "c.jpg" } })));
  assert.deepEqual(results.map(result => [result.isError, result.structuredContent?.photos.length]), [[undefined, 1], [undefined, 1]]);
  assert.equal(stub.calls.filter(call => call.url.href === tokenUrl).length, 1);
  assert.equal(stub.state.get("grant").refreshToken, "RT1");
});

// Catches the provider missing from the home's registry, wrong classes at the home, or previews lost on the way to the person.
test("the home serves the registered Microsoft built-in with its classes and previews", async t => {
  const fake = microsoft(), realFetch = globalThis.fetch, db = new DatabaseSync(":memory:");
  globalThis.fetch = fake.fetch;
  process.env.NOSTREKA_TEST_MS_GRANT = JSON.stringify({ refreshToken: "RT0", subject: "SUB-K", folder: { driveId: "D1", id: "P", name: "Photos" } });
  t.after(() => {
    globalThis.fetch = realFetch;
    delete process.env.NOSTREKA_TEST_MS_GRANT;
    db.close();
  });
  const integrations = createIntegrations([{ id: "onedrive", name: "OneDrive",
    builtin: { kind: "microsoft", clientId, initialGrantEnv: "NOSTREKA_TEST_MS_GRANT" } }], { db, now: () => start, timeZone: "Europe/Warsaw" });
  assert.deepEqual(integrations.list("personal").map(row => row.id), ["onedrive"]);
  const { status, tools } = await integrations.inspect("personal", "onedrive");
  assert.equal(status, "available");
  assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.name, tool.class])),
    { list_folders: "read", select_photo_folder: "act", find_photos: "read", search_files: "read", list_files: "read",
      file_details: "read", read_file: "read", create_folder: "act", copy_item: "act", copy_status: "read", move_item: "act",
      delete_item: "confirm", download_file: "read", upload_file: "act" });

  const args = { from: "2024-05-02", through: "2024-05-02" };
  const show = async images => images.map((image, index) => ({ name: `photo-${index + 1}.jpg`, mime: image.mime, messageId: "integration/x" }));
  const shown = await integrations.read("personal", "onedrive", "find_photos", args, undefined, show);
  assert.deepEqual(shown.images, [{ name: "photo-1.jpg", mime: "image/jpeg", messageId: "integration/x" },
    { name: "photo-2.jpg", mime: "image/jpeg", messageId: "integration/x" }]);
  assert.deepEqual(shown.structuredContent.photos.map(photo => photo.name), ["a.jpg", "b.heic", "c.jpg"]);
  assert.ok(!JSON.stringify(shown).includes(jpeg.toString("base64")));
  const background = await integrations.read("personal", "onedrive", "find_photos", args);
  assert.match(background.content[0].text, /2 images omitted because only a conversation can show them/);
  assert.equal(fake.calls.find(call => call.url.hostname === "thumbs.storage.live.com").authorization, null);
});
