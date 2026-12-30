// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTasksBridge } from "../build/seszat/connect/tasks-bridge.mjs";
import { createAgentFilesBackend, handleAgentFilesHttp } from "../build/seszat/shared/agent-files.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { serveDocuments } from "../build/seszat/tet/documents.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { createTasksClient } from "../build/seszat/tet/tasks.mjs";

function makeTempDir(t, prefix = "nostreka-doc-id-") {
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
    await b.onbinary?.(id, Buffer.from(bytes));
  };
  b.sendBinary = async (id, bytes) => {
    if (!a.active || !b.active) throw new Error("Disconnected.");
    await a.onbinary?.(id, Buffer.from(bytes));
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

async function callMcp(origin, token, tool, input, threadId) {
  // Where a new document comes from has its own test in document-links.test.mjs.
  const args = tool === "write_document" && input.baseRevisionId === null ? { source: "none", ...input } : input;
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
  const body = (await res.json()).result;
  const text = body.content?.[0]?.text ?? "";
  return { isError: Boolean(body.isError), text, data: body.isError ? null : JSON.parse(text) };
}

// Catches regressions where document tools drop itemId, substitute name for missing itemId,
// follow an impostor file at an old path after rename, accept foreign revisions, or leak
// hidden/revoked Space metadata when resolving by itemId.
test("widened MCP resolves documents by stable itemId across renames, verifies source vs current revisions, and enforces access", { timeout: 30000 }, async t => {
  const root = makeTempDir(t);
  const tetDir = join(root, "tet");
  const remoteHome = join(root, "remote-home");
  const remoteRoot = join(root, "remote-root");
  const pairedHome = join(root, "paired-home");
  for (const d of [tetDir, remoteHome, remoteRoot, pairedHome]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  const remoteStore = createStorageStore({
    home: remoteHome,
    hostId: "remote-box",
    name: "RemoteBox",
    storageRoots: [{ id: "bulk", name: "Bulk", path: remoteRoot }],
  });
  t.after(() => remoteStore.close());

  const home = createHome(
    join(tetDir, "tet.sqlite"),
    {
      owner: "owner",
      homeEnvironmentId: "home-box",
      hosts: [{ environmentId: "home-box", name: "HomeBox", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
    },
    () => {},
  );
  t.after(() => home.close());

  const remoteSpace = await home.call("createSpace", "personal", { name: "Workshop" }, t.signal, true);
  home.db.prepare("UPDATE lib_spaces SET storageHostId=?, storageRootId=? WHERE id=?").run("remote-box", "bulk", remoteSpace.id);
  const remoteRef = { id: remoteSpace.id, name: "Workshop", folderName: remoteSpace.folderName, storageHostId: "remote-box", storageRootId: "bulk" };
  remoteStore.registerSpace(remoteRef, { throwOnError: true });
  remoteStore.spaceFiles.ensureSpaceFolder(remoteRef);

  const secretSpace = await home.call("createSpace", "personal", { name: "Vault" }, t.signal, true);
  await home.call("editSpace", secretSpace.id, { ...secretSpace, visibleToOthers: false }, t.signal, true);

  const bridge = createTasksBridge({ home: pairedHome });
  t.after(() => bridge.close());

  const handleGuidance = guidanceGrant(
    {
      homeEnvironmentId: "home-box",
      async guidance({ method, spaceId, params }, signal) {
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
      guidance: { access: "sync", homeEnvironmentId: "home-box", spaceId: "personal", environmentId: "paired-box" },
      current: () => true,
      signal: t.signal,
    },
  );
  await bridge.reconcileActiveRoutes(["route-home"]);
  await bridge.setSyncRoute("route-home", {
    guidance: { access: "sync", homeEnvironmentId: "home-box", spaceId: "personal", environmentId: "paired-box" },
    request: (req, sig) => handleGuidance(req, sig),
  });

  const { clientChannel, serverChannel } = makePairedChannels();
  serveStorage(serverChannel, remoteStore, { hostId: "remote-box", name: "RemoteBox" });
  const remoteClient = storageClient(clientChannel);
  t.after(() => clientChannel.close());
  const hello = await remoteClient.hello();
  bridge.setStorageChannel("route-remote", {
    hostId: hello.hostId,
    name: hello.name,
    roots: hello.roots,
    client: remoteClient,
    channel: clientChannel,
  });

  const desc = JSON.parse(fs.readFileSync(bridge.descriptorPath, "utf8"));
  const origin = desc.url.replace(/\/tasks$/, "");
  const token = desc.token;

  for (const spaceName of ["personal", "Workshop"]) {
    // 1. Write v1 and v2; itemId stays stable while revisionId changes.
    const v1 = await callMcp(origin, token, "write_document", {
      space: spaceName,
      name: "idea.md",
      text: "# Fictional Idea v1\n\nInitial draft.",
      baseRevisionId: null,
    }, "thread-personal");
    assert.equal(v1.isError, false, v1.text);
    assert.ok(typeof v1.data.itemId === "string" && v1.data.itemId.length > 0);
    assert.notEqual(v1.data.itemId, "idea.md");

    const v2 = await callMcp(origin, token, "write_document", {
      space: spaceName,
      name: "idea.md",
      text: "# Fictional Idea v2\n\nRefined scope.",
      baseRevisionId: v1.data.revisionId,
    }, "thread-personal");
    assert.equal(v2.isError, false, v2.text);
    assert.equal(v2.data.itemId, v1.data.itemId);
    assert.notEqual(v2.data.revisionId, v1.data.revisionId);

    // Older client optimistic concurrency check still rejects stale baseRevisionId.
    const staleWrite = await callMcp(origin, token, "write_document", {
      space: spaceName,
      name: "idea.md",
      text: "Stale overwrite",
      baseRevisionId: v1.data.revisionId,
    }, "thread-personal");
    assert.equal(staleWrite.isError, true);

    // Another unrelated document for foreign-revision tests.
    const other = await callMcp(origin, token, "write_document", {
      space: spaceName,
      name: "other.md",
      text: "Unrelated note.",
      baseRevisionId: null,
    }, "thread-personal");
    assert.equal(other.isError, false, other.text);
    assert.notEqual(other.data.itemId, v1.data.itemId);

    // 2. list_documents exposes itemId for indexed files and omits it for directories.
    await fetch(`${origin}/files/mkdir`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-seszat-thread-id": "thread-personal" },
      body: JSON.stringify({ space: spaceName, path: "archive" }),
    });
    const listed = await callMcp(origin, token, "list_documents", { space: spaceName }, "thread-personal");
    assert.equal(listed.isError, false, listed.text);
    const ideaEntry = listed.data.find(e => e.name === "idea.md");
    const dirEntry = listed.data.find(e => e.name === "archive");
    assert.equal(ideaEntry.itemId, v1.data.itemId);
    assert.equal(ideaEntry.revisionId, v2.data.revisionId);
    assert.deepEqual(ideaEntry.fileRef, { version: 1, spaceId: spaceName === "personal" ? "personal" : remoteSpace.id,
      origin: "file", delivery: "unknown", itemId: v1.data.itemId, revisionId: v2.data.revisionId, currentRevisionId: v2.data.revisionId });
    assert.equal("itemId" in dirEntry, false);

    // 3. Rename idea.md -> archive/idea-renamed.md and create a different file at the old path idea.md.
    const moveRes = await fetch(`${origin}/files/move`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-seszat-thread-id": "thread-personal" },
      body: JSON.stringify({ space: spaceName, from: "idea.md", to: "archive/idea-renamed.md", baseRevisionId: v2.data.revisionId }),
    });
    assert.equal(moveRes.status, 200);

    const impostor = await callMcp(origin, token, "write_document", {
      space: spaceName,
      name: "idea.md",
      text: "# Impostor\n\nDifferent document at the old path.",
      baseRevisionId: null,
    }, "thread-personal");
    assert.equal(impostor.isError, false, impostor.text);
    assert.notEqual(impostor.data.itemId, v1.data.itemId);

    // 4. Reading by itemId (alone or with stale old name) reaches the original renamed document.
    const byId = await callMcp(origin, token, "read_document", {
      space: spaceName,
      itemId: v1.data.itemId,
    }, "thread-personal");
    assert.equal(byId.isError, false, byId.text);
    assert.equal(byId.data.name, "archive/idea-renamed.md");
    assert.equal(byId.data.itemId, v1.data.itemId);
    assert.equal(byId.data.revisionId, v2.data.revisionId);
    assert.match(byId.data.text, /Fictional Idea v2/);

    const byIdWithStaleName = await callMcp(origin, token, "read_document", {
      space: spaceName,
      name: "idea.md",
      itemId: v1.data.itemId,
    }, "thread-personal");
    assert.equal(byIdWithStaleName.isError, false, byIdWithStaleName.text);
    assert.equal(byIdWithStaleName.data.name, "archive/idea-renamed.md");
    assert.equal(byIdWithStaleName.data.itemId, v1.data.itemId);
    assert.match(byIdWithStaleName.data.text, /Fictional Idea v2/);

    // Older client reading by path only reads the new file at idea.md.
    const byPathOnly = await callMcp(origin, token, "read_document", {
      space: spaceName,
      name: "idea.md",
    }, "thread-personal");
    assert.equal(byPathOnly.isError, false, byPathOnly.text);
    assert.equal(byPathOnly.data.name, "idea.md");
    assert.equal(byPathOnly.data.itemId, impostor.data.itemId);
    assert.match(byPathOnly.data.text, /Impostor/);

    // 5. Source revision vs current revision distinction.
    const sourceRev = await callMcp(origin, token, "read_document", {
      space: spaceName,
      itemId: v1.data.itemId,
      revisionId: v1.data.revisionId,
    }, "thread-personal");
    assert.equal(sourceRev.isError, false, sourceRev.text);
    assert.equal(sourceRev.data.name, "archive/idea-renamed.md");
    assert.equal(sourceRev.data.itemId, v1.data.itemId);
    assert.equal(sourceRev.data.revisionId, v1.data.revisionId);
    assert.equal(sourceRev.data.currentRevisionId, v2.data.revisionId);
    assert.equal(sourceRev.data.isCurrent, false);
    assert.deepEqual(sourceRev.data.fileRef, { ...ideaEntry.fileRef, revisionId: v1.data.revisionId });
    assert.match(sourceRev.data.text, /Fictional Idea v1/);

    const currentRev = await callMcp(origin, token, "read_document", {
      space: spaceName,
      itemId: v1.data.itemId,
      revisionId: v2.data.revisionId,
    }, "thread-personal");
    assert.equal(currentRev.isError, false, currentRev.text);
    assert.equal(currentRev.data.revisionId, v2.data.revisionId);
    assert.equal(currentRev.data.currentRevisionId, v2.data.revisionId);
    assert.equal(currentRev.data.isCurrent, true);
    assert.match(currentRev.data.text, /Fictional Idea v2/);

    // 6. Foreign and fabricated revisions are rejected.
    for (const badRev of [impostor.data.revisionId, other.data.revisionId, "00000000-0000-0000-0000-000000000000"]) {
      const bad = await callMcp(origin, token, "read_document", {
        space: spaceName,
        itemId: v1.data.itemId,
        revisionId: badRev,
      }, "thread-personal");
      assert.equal(bad.isError, true, `Expected foreign revision ${badRev} to fail`);
    }
    // Impostor file at old path cannot pass check for the original file's v1 revision.
    const impostorOldRev = await callMcp(origin, token, "read_document", {
      space: spaceName,
      name: "idea.md",
      revisionId: v1.data.revisionId,
    }, "thread-personal");
    assert.equal(impostorOldRev.isError, true);
  }

  // 7. Disk stamp change (same content) stays isCurrent:true; real disk edit yields stable UUID currentRevisionId.
  const personalSpace = home.getSpace("personal");
  const stampDoc = await callMcp(origin, token, "write_document", {
    space: "personal",
    name: "stamp-check.md",
    text: "# Stamp Check\n\nOriginal bytes.",
    baseRevisionId: null,
  }, "thread-personal");
  assert.equal(stampDoc.isError, false, stampDoc.text);
  const stampDiskPath = join(tetDir, "spaces", personalSpace.folderName, "stamp-check.md");
  fs.chmodSync(stampDiskPath, 0o644);
  const afterChmod = await callMcp(origin, token, "read_document", {
    space: "personal",
    itemId: stampDoc.data.itemId,
    revisionId: stampDoc.data.revisionId,
  }, "thread-personal");
  assert.equal(afterChmod.isError, false, afterChmod.text);
  assert.equal(afterChmod.data.isCurrent, true);
  assert.equal(afterChmod.data.currentRevisionId, stampDoc.data.revisionId);
  assert.doesNotMatch(afterChmod.data.currentRevisionId, /^ext:/);

  fs.writeFileSync(stampDiskPath, "# Stamp Check\n\nEdited externally on disk.");
  const afterDiskEdit = await callMcp(origin, token, "read_document", {
    space: "personal",
    itemId: stampDoc.data.itemId,
    revisionId: stampDoc.data.revisionId,
  }, "thread-personal");
  assert.equal(afterDiskEdit.isError, false, afterDiskEdit.text);
  assert.equal(afterDiskEdit.data.isCurrent, false);
  assert.doesNotMatch(afterDiskEdit.data.currentRevisionId, /^ext:/);
  const plainAfterEdit = await callMcp(origin, token, "read_document", {
    space: "personal",
    itemId: stampDoc.data.itemId,
  }, "thread-personal");
  assert.equal(plainAfterEdit.isError, false, plainAfterEdit.text);
  assert.equal(afterDiskEdit.data.currentRevisionId, plainAfterEdit.data.revisionId);

  // 8. MCP 4 MiB limit is enforced on remote storage even when revisionId is provided.
  const bigSaved = await remoteStore.spaceFiles.write(remoteRef, "big.md", {
    text: "x".repeat(5 * 1024 * 1024),
    baseRevisionId: null,
  });
  const bigPlain = await callMcp(origin, token, "read_document", {
    space: "Workshop",
    name: "big.md",
  }, "thread-personal");
  assert.equal(bigPlain.isError, true);
  assert.match(bigPlain.text, /4 MiB/);
  const bigWithRev = await callMcp(origin, token, "read_document", {
    space: "Workshop",
    itemId: bigSaved.itemId,
    revisionId: bigSaved.revisionId,
  }, "thread-personal");
  assert.equal(bigWithRev.isError, true);
  assert.match(bigWithRev.text, /4 MiB/);

  // 9. Access revocation & hidden Space non-leakage: neither title, path nor content leaks.
  const secretSaved = await home.spaceFiles.write(secretSpace, "top-secret-blueprint.md", {
    text: "# Confidential Blueprint\n\nCANARY-SECRET-PAYLOAD-991",
    baseRevisionId: null,
  });
  // Cross-space itemId lookup inside personal fails without leaking anything.
  const crossSpace = await callMcp(origin, token, "read_document", {
    space: "personal",
    itemId: secretSaved.itemId,
  }, "thread-personal");
  assert.equal(crossSpace.isError, true);
  assert.doesNotMatch(crossSpace.text, /top-secret-blueprint|Confidential Blueprint|CANARY-SECRET-PAYLOAD-991/);

  // Direct lookup in hidden Space from personal thread fails without leaking path, title or content.
  const hiddenAccess = await callMcp(origin, token, "read_document", {
    space: "Vault",
    itemId: secretSaved.itemId,
    revisionId: secretSaved.revisionId,
  }, "thread-personal");
  assert.equal(hiddenAccess.isError, true);
  assert.doesNotMatch(hiddenAccess.text, /top-secret-blueprint|Confidential Blueprint|CANARY-SECRET-PAYLOAD-991/);

  // Revoking storage access for Workshop blocks itemId read without leaking path, title or content.
  const workshopList = await callMcp(origin, token, "list_documents", { space: "Workshop", path: "archive" }, "thread-personal");
  const workshopItem = workshopList.data.find(e => e.name === "archive/idea-renamed.md");
  assert.ok(workshopItem?.itemId);
  bridge.removeStorageChannel("route-remote", { revoked: true });
  const afterRevoke = await callMcp(origin, token, "read_document", {
    space: "Workshop",
    itemId: workshopItem.itemId,
  }, "thread-personal");
  assert.equal(afterRevoke.isError, true);
  assert.doesNotMatch(afterRevoke.text, /idea-renamed|Fictional Idea|Refined scope/);
});

// Catches regressions where a backend talking to an older storage host synthesizes itemId from name
// or falls back to reading an impostor file by name when itemId is requested.
test("missing itemId from an older store is never replaced with name, and itemId lookup fails closed", async t => {
  const legacyFiles = new Map([
    ["notes.md", { path: "notes.md", name: "notes.md", kind: "file", size: 11, mime: "text/markdown", revisionId: "legacy-rev-1", text: "Legacy text" }],
  ]);
  const legacyClient = {
    list: async () => ({ entries: [...legacyFiles.values()] }),
    stat: async (_space, path) => {
      if (!path) throw Object.assign(new Error("File path is required."), { status: 400 });
      const entry = legacyFiles.get(path);
      if (!entry) throw Object.assign(new Error("File not found."), { status: 404 });
      return entry;
    },
    read: async (_space, path) => {
      if (!path) throw Object.assign(new Error("File path is required."), { status: 400 });
      const entry = legacyFiles.get(path);
      if (!entry) throw Object.assign(new Error("File not found."), { status: 404 });
      return entry;
    },
    write: async (_space, path, { text }) => {
      const next = { path, name: path, kind: "file", size: Buffer.byteLength(text), mime: "text/markdown", revisionId: "legacy-rev-2", text };
      legacyFiles.set(path, next);
      return next;
    },
  };

  const backend = createAgentFilesBackend({
    resolveSpace: async () => ({
      callerSpaceId: "personal",
      space: { id: "personal", name: "Personal", folderName: "Personal", storageHostId: "old-host", storageRootId: "spaces", isLocalHome: false },
    }),
    listSpaces: async () => ({ callerSpaceId: "personal", spaces: [] }),
    getRemoteStorage: () => ({ name: "OldHost", online: true, revoked: false, client: legacyClient }),
  });

  const server = createServer((req, res) => void handleAgentFilesHttp(req, res, backend));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;

  const listed = await callMcp(origin, "unused", "list_documents", { space: "personal" });
  assert.equal(listed.isError, false);
  assert.equal("itemId" in listed.data[0], false);

  const readPath = await callMcp(origin, "unused", "read_document", { space: "personal", name: "notes.md" });
  assert.equal(readPath.isError, false);
  assert.equal("itemId" in readPath.data, false);
  assert.equal(readPath.data.text, "Legacy text");

  const written = await callMcp(origin, "unused", "write_document", {
    space: "personal",
    name: "notes.md",
    text: "Updated legacy",
    baseRevisionId: "legacy-rev-1",
  });
  assert.equal(written.isError, false);
  assert.equal("itemId" in written.data, false);

  // Even when a stale name is also passed, requesting itemId against an older store must fail closed.
  const readById = await callMcp(origin, "unused", "read_document", {
    space: "personal",
    name: "notes.md",
    itemId: "00000000-0000-0000-0000-000000000001",
  });
  assert.equal(readById.isError, true);
});

// Catches regressions in the home-listener nostreka-documents v1 MCP server (serveDocuments)
// and projectDocumentOp for itemId exposure, rename survival, and revision verification.
test("nostreka-documents v1 MCP server exposes itemId, survives renames, and verifies source revisions", async t => {
  const root = makeTempDir(t);
  const tetDir = join(root, "tet");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });

  const project = { id: 1, uid: "01H00000000000000000000123", name: "demo" };
  const tasksServer = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify(url.pathname === "/api/v1/projects" ? { projects: [project] } : { issues: [] }),
    );
  });
  tasksServer.listen(0, "127.0.0.1");
  await once(tasksServer, "listening");
  t.after(() => tasksServer.close());

  const spaceId = "kata-" + project.uid.toLowerCase();
  const discovered = Promise.withResolvers();
  const tasks = createTasksClient(() => ({ baseUrl: `http://127.0.0.1:${tasksServer.address().port}`, token: "" }));
  const home = createHome(
    join(tetDir, "tet.sqlite"),
    {
      owner: "owner",
      homeEnvironmentId: "home-v1",
      hosts: [{ environmentId: "home-v1", name: "HomeV1", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
    },
    () => {
      if (home?.getSpace(spaceId)) discovered.resolve();
    },
    tasks,
  );
  t.after(() => home.close());
  home.start();
  await discovered.promise;
  const projectSpace = home.getSpace(spaceId);

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    await serveDocuments(req, res, body, home, t.signal);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;

  const v1 = await callMcp(origin, "unused", "write_document", {
    space: "demo",
    name: "plan.md",
    text: "# Plan v1",
    baseRevisionId: null,
  });
  assert.equal(v1.isError, false, v1.text);
  assert.ok(typeof v1.data.itemId === "string" && v1.data.itemId.length > 0);

  const v2 = await callMcp(origin, "unused", "write_document", {
    space: "demo",
    name: "plan.md",
    text: "# Plan v2",
    baseRevisionId: v1.data.revisionId,
  });
  assert.equal(v2.isError, false, v2.text);
  assert.equal(v2.data.itemId, v1.data.itemId);

  const listed = await callMcp(origin, "unused", "list_documents", { space: "demo" });
  assert.equal(listed.isError, false, listed.text);
  assert.equal(listed.data[0].itemId, v1.data.itemId);

  // Rename plan.md -> plan-final.md and put a new file at plan.md.
  const sp = home.getSpace(projectSpace.id);
  home.spaceFiles.move(sp, "plan.md", "plan-final.md", { baseRevisionId: v2.data.revisionId });
  const impostor = await callMcp(origin, "unused", "write_document", {
    space: "demo",
    name: "plan.md",
    text: "# Different Plan",
    baseRevisionId: null,
  });
  assert.equal(impostor.isError, false, impostor.text);
  assert.notEqual(impostor.data.itemId, v1.data.itemId);

  const readOldRev = await callMcp(origin, "unused", "read_document", {
    space: "demo",
    itemId: v1.data.itemId,
    revisionId: v1.data.revisionId,
  });
  assert.equal(readOldRev.isError, false, readOldRev.text);
  assert.equal(readOldRev.data.name, "plan-final.md");
  assert.equal(readOldRev.data.itemId, v1.data.itemId);
  assert.equal(readOldRev.data.revisionId, v1.data.revisionId);
  assert.equal(readOldRev.data.currentRevisionId, v2.data.revisionId);
  assert.equal(readOldRev.data.isCurrent, false);
  assert.equal(readOldRev.data.text, "# Plan v1");

  const foreignRev = await callMcp(origin, "unused", "read_document", {
    space: "demo",
    itemId: v1.data.itemId,
    revisionId: impostor.data.revisionId,
  });
  assert.equal(foreignRev.isError, true);

  // Older client reading by name only still works.
  const legacyRead = await callMcp(origin, "unused", "read_document", {
    space: "demo",
    name: "plan.md",
  });
  assert.equal(legacyRead.isError, false, legacyRead.text);
  assert.equal(legacyRead.data.text, "# Different Plan");
  assert.equal(legacyRead.data.itemId, impostor.data.itemId);
});
