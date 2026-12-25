// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { createAgentFilesBackend, handleAgentFilesHttp } from "../build/seszat/shared/agent-files.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";

const execFileAsync = promisify(execFile);
const CLI_SCRIPT = new URL("../build/seszat/storage/files-cli.mjs", import.meta.url).pathname;

function makeTempDir(t, prefix = "nostreka-agent-files-") {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePairedChannels() {
  const a = { active: true, binary: true, path: "direct", limitedUntil: 0, onmessage: null, onbinary: null, onclose: null };
  const b = { active: true, binary: true, path: "direct", limitedUntil: 0, onmessage: null, onbinary: null, onclose: null };
  a.send = async msg => {
    if (!a.active || !b.active) throw new Error("Disconnected.");
    const copy = JSON.parse(JSON.stringify(msg));
    setImmediate(() => b.onmessage?.(copy));
  };
  b.send = async msg => {
    if (!a.active || !b.active) throw new Error("Disconnected.");
    const copy = JSON.parse(JSON.stringify(msg));
    setImmediate(() => a.onmessage?.(copy));
  };
  a.sendBinary = async (id, bytes) => {
    if (!a.active || !b.active) throw new Error("Disconnected.");
    const copy = Buffer.from(bytes);
    await b.onbinary?.(id, copy);
  };
  b.sendBinary = async (id, bytes) => {
    if (!a.active || !b.active) throw new Error("Disconnected.");
    const copy = Buffer.from(bytes);
    await a.onbinary?.(id, copy);
  };
  a.close = code => {
    if (!a.active) return;
    a.active = false;
    b.active = false;
    a.onclose?.(code);
    b.onclose?.(code);
  };
  b.close = code => a.close(code);
  return { clientChannel: a, serverChannel: b };
}

function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(path);
    stream.on("data", c => hash.update(c));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function callMcp(origin, token, tool, args, threadId) {
  const res = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(threadId ? { "x-seszat-thread-id": threadId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).result;
}

// Catches regressions where paired-host agents bypass Space visibility switches, proxy remote >50 MiB transfers through Tet home, expose safeBackup/.partial files, overwrite stale revisions, or fail open on offline/revoked storage.
test("paired-host files CLI and widened MCP stream >50 MiB 1-hop to remote storage with Space switch and revocation enforcement", { timeout: 30000 }, async t => {
  const root = makeTempDir(t);
  const tetDir = join(root, "tet");
  const remoteHome = join(root, "demeter-home");
  const remoteRoot = join(root, "demeter-bulk");
  const pairedHome = join(root, "paired-host");
  const scratchDir = join(root, "scratch");
  for (const d of [tetDir, remoteHome, remoteRoot, pairedHome, scratchDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  // 1. Set up remote storage-only host ("demeter-storage") with approved root "bulk".
  const remoteStore = createStorageStore({
    home: remoteHome,
    hostId: "demeter-storage",
    name: "Demeter",
    storageRoots: [{ id: "bulk", name: "Bulk", path: remoteRoot }],
  });
  t.after(() => remoteStore.close());

  // 2. Set up Tet home with Personal (local), Media (remote on Demeter), and Secret (visibleToOthers: false, remote on Demeter).
  const homeConfig = {
    owner: "owner",
    homeEnvironmentId: "athena-home",
    hosts: [{ environmentId: "athena-home", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  };
  const home = createHome(join(tetDir, "tet.sqlite"), homeConfig, () => {});
  t.after(() => home.close());

  const mediaSpace = await home.call("createSpace", "personal", { name: "Media" }, t.signal, true);
  const secretSpace = await home.call("createSpace", "personal", { name: "Secret" }, t.signal, true);
  await home.call("editSpace", secretSpace.id, { ...secretSpace, visibleToOthers: false }, t.signal, true);

  // Bind Media and Secret to Demeter bulk root and ensure their folders on Demeter.
  home.db.prepare("UPDATE lib_spaces SET storageHostId=?, storageRootId=? WHERE id=?").run("demeter-storage", "bulk", mediaSpace.id);
  home.db.prepare("UPDATE lib_spaces SET storageHostId=?, storageRootId=? WHERE id=?").run("demeter-storage", "bulk", secretSpace.id);
  const mediaRef = { id: mediaSpace.id, name: "Media", folderName: mediaSpace.folderName, storageHostId: "demeter-storage", storageRootId: "bulk" };
  const secretRef = { id: secretSpace.id, name: "Secret", folderName: secretSpace.folderName, storageHostId: "demeter-storage", storageRootId: "bulk" };
  remoteStore.spaceFiles.ensureSpaceFolder(mediaRef);
  remoteStore.spaceFiles.ensureSpaceFolder(secretRef);
  // Seed a conflict file and .partial file on Demeter to verify exclusion from agent listings.
  fs.writeFileSync(join(remoteRoot, mediaSpace.folderName, "notes-safeBackup-0001.md"), "conflict");
  fs.writeFileSync(join(remoteRoot, mediaSpace.folderName, "upload.partial"), "temp");
  fs.writeFileSync(join(remoteRoot, secretSpace.folderName, "secret.md"), "top secret");

  // Assign a thread on paired-env to Secret Space so we can verify per-thread visibility.
  home.db.prepare("INSERT INTO lib_threads(key, spaceId) VALUES (?, ?)").run(
    JSON.stringify({ source: "seszat", environmentId: "paired-env", threadId: "thread-secret" }),
    secretSpace.id,
  );

  // Track every method sent to Tet home over guidance/sync to prove ZERO remote file bytes hit Tet home.
  const homeMethodsSeen = [];
  let syncActive = true;
  const syncStop = new AbortController();
  const handleGuidance = guidanceGrant(
    {
      homeEnvironmentId: "athena-home",
      async guidance({ method, spaceId, params }, signal) {
        homeMethodsSeen.push(method);
        try {
          const value = await home.call(method, spaceId, params, signal, true);
          return { status: 200, data: { value } };
        } catch (error) {
          return { status: error.status ?? 502, data: { error: error.message } };
        }
      },
    },
    {
      device: "paired-dev",
      guidance: { access: "sync", homeEnvironmentId: "athena-home", spaceId: "personal", environmentId: "paired-env" },
      current: () => syncActive,
      signal: syncStop.signal,
    },
  );

  // 3. Wire paired host bridge with sync route to Athena + 1-hop binary storage channel to Demeter.
  const bridge = createTasksBridge({ home: pairedHome });
  t.after(() => bridge.close());
  await bridge.reconcileActiveRoutes(["sync-1"]);
  await bridge.setSyncRoute("sync-1", {
    guidance: { access: "sync", homeEnvironmentId: "athena-home", spaceId: "personal", environmentId: "paired-env" },
    request: (call, signal) => handleGuidance(call, signal),
  });

  const { clientChannel, serverChannel } = makePairedChannels();
  serveStorage(serverChannel, remoteStore, { hostId: "demeter-storage", name: "Demeter" });
  const rClient = storageClient(clientChannel);
  const hello = await rClient.hello();
  assert.equal(hello.hostId, "demeter-storage");
  bridge.setStorageChannel("storage-route-1", {
    hostId: hello.hostId,
    name: hello.name,
    roots: hello.roots,
    client: rClient,
    channel: clientChannel,
  });

  const desc = JSON.parse(fs.readFileSync(bridge.descriptorPath, "utf8"));
  const origin = desc.url.slice(0, -"/tasks".length);
  const runCli = (args, threadId) => execFileAsync(process.execPath, [CLI_SCRIPT, ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      NOSTREKA_HOME: pairedHome,
      ...(threadId ? { SESZAT_THREAD_ID: threadId } : {}),
    },
  });

  // Personal thread cannot see Secret Space in spaces list, CLI list, or MCP.
  const { stdout: spacesOut } = await runCli(["spaces", "--json"], "thread-personal");
  const spacesList = JSON.parse(spacesOut).spaces.map(s => s.name);
  assert.ok(spacesList.includes("Personal"));
  assert.ok(spacesList.includes("Media"));
  assert.ok(!spacesList.includes("Secret"));

  await assert.rejects(runCli(["list", "Secret"], "thread-personal"));
  const hiddenMcp = await callMcp(origin, desc.token, "list_documents", { space: "Secret" }, "thread-personal");
  assert.equal(hiddenMcp.isError, true);

  // A thread inside Secret Space CAN read Secret.
  const { stdout: secretListOut } = await runCli(["list", "Secret", "--json"], "thread-secret");
  assert.deepEqual(JSON.parse(secretListOut).entries.map(e => e.name), ["secret.md"]);

  // Media listing excludes *-safeBackup-* and .partial (and omits conflicts array) by default.
  const { stdout: mediaListOut } = await runCli(["list", "Media", "--json"], "thread-personal");
  const mediaListJson = JSON.parse(mediaListOut);
  assert.deepEqual(mediaListJson.entries, []);
  assert.equal(mediaListJson.conflicts, undefined);

  // Storage host identity validation rejects homeEnvironmentId and duplicate hostIds across routes.
  assert.equal(bridge.setStorageChannel("rogue-home-route", {
    hostId: "athena-home", name: "Fake Athena", client: rClient, channel: clientChannel,
  }), false);
  assert.equal(bridge.setStorageChannel("rogue-dup-route", {
    hostId: "demeter-storage", name: "Fake Demeter", client: rClient, channel: clientChannel,
  }), false);

  // Stream a 52 MiB binary file directly 1-hop to Demeter and back without touching Tet home.
  const bigSrc = join(scratchDir, "big-52m.bin");
  const bigDst = join(scratchDir, "big-52m-out.bin");
  const pattern = randomBytes(1024 * 1024);
  const fd = fs.openSync(bigSrc, "w");
  for (let i = 0; i < 52; i++) {
    pattern.writeUInt32BE(i, 0);
    pattern.writeUInt32BE((i ^ 0x9e3779b9) >>> 0, pattern.length - 4);
    fs.writeSync(fd, pattern);
  }
  fs.closeSync(fd);
  const expectedSha = await sha256File(bigSrc);

  homeMethodsSeen.length = 0;
  const { stdout: putOut } = await runCli(["put", "Media", "archive/big.bin", bigSrc, "--create"], "thread-personal");
  const putJson = JSON.parse(putOut);
  assert.equal(putJson.sha256, expectedSha);
  assert.equal(putJson.size, 52 * 1024 * 1024);
  assert.ok(putJson.revisionId);
  // Tet home resolves the Space before the upload and again before it appears, and NEVER receives spaceFilesHomeOp or bytes.
  assert.deepEqual(homeMethodsSeen, ["spaceFilesResolve", "spaceFilesResolve"]);

  await runCli(["get", "Media", "archive/big.bin", "-o", bigDst], "thread-personal");
  assert.equal(await sha256File(bigDst), expectedSha);

  // Stale --base-revision returns exit code 2 (409 Conflict) without overwriting disk.
  const smallSrc = join(scratchDir, "small.txt");
  fs.writeFileSync(smallSrc, "stale overwrite attempt");
  await assert.rejects(
    runCli(["put", "Media", "archive/big.bin", smallSrc, "--base-revision", "wrong-rev"], "thread-personal"),
    err => err.code === 2 && /conflict|changed|revision/i.test(err.stderr),
  );
  assert.equal(await sha256File(join(remoteRoot, mediaSpace.folderName, "archive/big.bin")), expectedSha);

  // mkdir, mv, rm work over 1-hop remote storage; directory kind renders as "dir" and MCP rejects reading dirs.
  await runCli(["mkdir", "Media", "docs"], "thread-personal");
  const { stdout: mediaTextList } = await runCli(["list", "Media"], "thread-personal");
  assert.match(mediaTextList, /^dir\t[^\t]+\tdocs$/m);
  const readDirMcp = await callMcp(origin, desc.token, "read_document", { space: "Media", name: "docs" }, "thread-personal");
  assert.equal(readDirMcp.isError, true);
  assert.match(readDirMcp.content[0].text, /directory/i);
  await runCli(["mv", "Media", "archive/big.bin", "docs/big-moved.bin"], "thread-personal");
  const { stdout: statOut } = await runCli(["stat", "Media", "docs/big-moved.bin"], "thread-personal");
  assert.equal(JSON.parse(statOut).size, 52 * 1024 * 1024);
  await runCli(["rm", "Media", "docs/big-moved.bin"], "thread-personal");

  // Widened MCP works across BOTH local Personal and remote Media with 409 conflict checks.
  const createdPersonal = await callMcp(origin, desc.token, "write_document", {
    space: "personal", name: "notes.md", text: "Hello personal", baseRevisionId: null,
  }, "thread-personal");
  assert.equal(createdPersonal.isError, undefined);
  const createdRemote = await callMcp(origin, desc.token, "write_document", {
    space: "Media", name: "docs/readme.md", text: "Hello Demeter", baseRevisionId: null,
  }, "thread-personal");
  const remoteRev = JSON.parse(createdRemote.content[0].text).revisionId;
  const readRemote = await callMcp(origin, desc.token, "read_document", {
    space: "Media", name: "docs/readme.md",
  }, "thread-personal");
  assert.equal(JSON.parse(readRemote.content[0].text).text, "Hello Demeter");
  const createdStringNull = await callMcp(origin, desc.token, "write_document", {
    space: "Media", name: "docs/created-via-string-null.md", text: "Created", baseRevisionId: "null",
  }, "thread-personal");
  assert.equal(createdStringNull.isError, undefined);
  const duplicateStringNull = await callMcp(origin, desc.token, "write_document", {
    space: "Media", name: "docs/created-via-string-null.md", text: "Again", baseRevisionId: "null",
  }, "thread-personal");
  assert.equal(duplicateStringNull.isError, true);
  assert.match(duplicateStringNull.content[0].text, /already exists/i);
  const conflictRemote = await callMcp(origin, desc.token, "write_document", {
    space: "Media", name: "docs/readme.md", text: "Stale", baseRevisionId: "old-rev",
  }, "thread-personal");
  assert.equal(conflictRemote.isError, true);
  assert.ok(remoteRev);

  // Transient disconnect of Demeter returns 503; subsequent revocation without reconnect returns 401.
  bridge.removeStorageChannel("storage-route-1", { revoked: false });
  const offlineRes = await fetch(`${origin}/files/list?space=Media`, {
    headers: { authorization: `Bearer ${desc.token}` },
  });
  assert.equal(offlineRes.status, 503);

  bridge.removeStorageChannel("storage-route-1", { revoked: true });
  const revokedStorageRes = await fetch(`${origin}/files/list?space=Media`, {
    headers: { authorization: `Bearer ${desc.token}` },
  });
  assert.equal(revokedStorageRes.status, 401);

  // Revoking Tet home sync grant rejects with 401.
  syncActive = false;
  const revokedHomeRes = await fetch(`${origin}/files/spaces`, {
    headers: { authorization: `Bearer ${desc.token}` },
  });
  assert.equal(revokedHomeRes.status, 401);
});

// Catches regressions where single-computer local loopback /files/* and widened /mcp break local or remote-storage Spaces.
test("local home loopback files bridge streams local and remote-storage Spaces without tokens", { timeout: 15000 }, async t => {
  const root = makeTempDir(t);
  const tetDir = join(root, "tet");
  const remoteHome = join(root, "nas-home");
  const remoteRoot = join(root, "nas-bulk");
  for (const d of [tetDir, remoteHome, remoteRoot]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const home = createHome(join(tetDir, "tet.sqlite"), {
    owner: "owner",
    homeEnvironmentId: "local-home",
    hosts: [{ environmentId: "local-home", name: "Local", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  }, () => {});
  t.after(() => home.close());

  const remoteStore = createStorageStore({
    home: remoteHome,
    hostId: "nas-storage",
    name: "NAS",
    storageRoots: [{ id: "bulk", name: "Bulk", path: remoteRoot }],
  });
  t.after(() => remoteStore.close());
  const nasSpace = await home.call("createSpace", "personal", { name: "Archive" }, t.signal, true);
  home.db.prepare("UPDATE lib_spaces SET storageHostId=?, storageRootId=? WHERE id=?").run("nas-storage", "bulk", nasSpace.id);
  remoteStore.spaceFiles.ensureSpaceFolder({
    id: nasSpace.id, name: "Archive", folderName: nasSpace.folderName, storageHostId: "nas-storage", storageRootId: "bulk",
  });
  const { clientChannel, serverChannel } = makePairedChannels();
  serveStorage(serverChannel, remoteStore, { hostId: "nas-storage", name: "NAS" });
  const nasClient = storageClient(clientChannel);
  // Matches tet/work-hosts.mjs storage facade (list() has ready/transport, not online/revoked).
  const storageFacade = {
    name: hostId => (hostId === "nas-storage" ? "NAS" : hostId),
    list: () => [{ hostId: "nas-storage", name: "NAS", ready: true, transport: { mode: "direct" } }],
    call: (hostId, fn) => {
      if (hostId !== "nas-storage") throw Object.assign(new Error(`${hostId} is offline`), { status: 503 });
      return fn(nasClient);
    },
  };

  const token = randomBytes(32).toString("base64url");
  const backend = createAgentFilesBackend({
    resolveSpace: ({ space, threadId }) =>
      home.call("spaceFilesResolve", "personal", { environmentId: "local-home", threadId, space }, t.signal, true),
    listSpaces: ({ threadId }) => home.call("spaceFilesResolve", "personal", { environmentId: "local-home", threadId }, t.signal, true),
    getRemoteStorage: hostId => ({
      name: storageFacade.name(hostId),
      online: true,
      revoked: false,
      client: true,
      invoke: fn => storageFacade.call(hostId, fn),
    }),
    localSpaceFiles: home.spaceFiles,
  });
  const srv = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    void handleAgentFilesHttp(req, res, backend);
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => srv.close());

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const src = join(root, "draft.md");
  fs.writeFileSync(src, "# Local draft\n");
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", NTSK_SERVER: `${origin}/tasks`, NTSK_AUTH_TOKEN: token };
  const { stdout: putOut } = await execFileAsync(process.execPath, [CLI_SCRIPT, "put", "personal", "draft.md", src, "--create"], { env });
  const { revisionId } = JSON.parse(putOut);
  const { stdout: got } = await execFileAsync(process.execPath, [CLI_SCRIPT, "get", "personal", "draft.md"], { env });
  assert.equal(got, "# Local draft\n");

  // Single-computer local loopback also reaches remote-storage Spaces (and handles 0-byte files).
  const emptySrc = join(root, "empty.txt");
  fs.writeFileSync(emptySrc, "");
  await execFileAsync(process.execPath, [CLI_SCRIPT, "put", "Archive", "notes.md", src, "--create"], { env });
  await execFileAsync(process.execPath, [CLI_SCRIPT, "put", "Archive", "empty.txt", emptySrc, "--create"], { env });
  const { stdout: nasGot } = await execFileAsync(process.execPath, [CLI_SCRIPT, "get", "Archive", "notes.md"], { env });
  assert.equal(nasGot, "# Local draft\n");
  const { stdout: emptyGot } = await execFileAsync(process.execPath, [CLI_SCRIPT, "get", "Archive", "empty.txt"], { env });
  assert.equal(emptyGot, "");

  const mcpRead = await callMcp(origin, token, "read_document", { space: "personal", name: "draft.md" });
  const parsed = JSON.parse(mcpRead.content[0].text);
  assert.equal(parsed.revisionId, revisionId);
  assert.equal(parsed.text, "# Local draft\n");
});
