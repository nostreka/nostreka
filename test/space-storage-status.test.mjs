// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { createHome } from "../build/seszat/tet/service.mjs";
import { homeGrant } from "../build/seszat/shared/remote.mjs";
import { connect } from "../build/seszat/web/host.mjs";

function makeTempDir(t, prefix = "nostreka-storage-status-") {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Catches regressions in Storage status capacity reporting, lstat-only placeholder measurement, conflict flags, and Connect transport/relay-limit metadata.
test("storage status reports statfs capacity, lstat-only Space sizes, dataless/conflict flags and Connect transport state", async t => {
  const rootTmp = makeTempDir(t);
  const tetDir = join(rootTmp, "tet");
  const bulkRoot = join(rootTmp, "bulk");
  const unmountedRoot = join(rootTmp, "unmounted", "spaces");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(bulkRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(unmountedRoot, { recursive: true, mode: 0o700 });

  const opened = [];
  const spyFs = new Proxy(fs, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "openSync" || prop === "readFileSync" || prop === "createReadStream") {
        return function (filePath, ...rest) {
          opened.push(String(filePath));
          return value.call(target, filePath, ...rest);
        };
      }
      return value;
    },
  });

  using db = new DatabaseSync(join(tetDir, "tet.sqlite"));
  const lib = createLibrary(db, ref => ref, {
    storage: {
      tetDir,
      localHostId: "athena",
      fs: spyFs,
      isDataless: p => p.endsWith("cloud.mov"),
      roots: [
        { id: "bulk", label: "Bulk Volume", path: bulkRoot },
        { id: "offlinevol", label: "Offline Volume", path: unmountedRoot, mountPath: join(rootTmp, "unmounted") },
      ],
    },
  });
  t.after(() => lib.spaceFiles.close());

  const personal = lib.space("personal");
  const hidden = lib.createSpace({ name: "Private", visibleToOthers: false });
  const personalDir = join(tetDir, "spaces", personal.folderName);
  fs.writeFileSync(join(personalDir, "local.md"), "hello world");
  fs.writeFileSync(join(personalDir, "cloud.mov"), "placeholder-bytes-never-open");
  fs.writeFileSync(join(personalDir, "local-demeter-safeBackup-0001.md"), "conflict-copy");

  opened.length = 0;
  const ownerStatus = lib.storageStatus("personal", { all: true });
  assert.equal(opened.some(p => p.includes("cloud.mov")), false, "Must never open dataless placeholders during status");

  assert.equal(ownerStatus.hostId, "athena");
  assert.deepEqual(ownerStatus.defaults, { storageHostId: "athena", storageRootId: "spaces" });

  const spacesRoot = ownerStatus.roots.find(r => r.id === "spaces");
  const bulk = ownerStatus.roots.find(r => r.id === "bulk");
  const offline = ownerStatus.roots.find(r => r.id === "offlinevol");
  assert.equal(spacesRoot?.online, true);
  assert.ok(spacesRoot.totalBytes > 0 && spacesRoot.freeBytes >= 0 && spacesRoot.availableBytes >= 0);
  assert.equal(bulk?.online, true);
  assert.equal(bulk.label, "Bulk Volume");
  assert.ok(bulk.totalBytes > 0);
  assert.equal(offline?.online, false);
  assert.match(offline.error, /not mounted/i);

  const personalSummary = ownerStatus.spaces.find(s => s.spaceId === "personal");
  assert.equal(personalSummary.online, true);
  assert.equal(personalSummary.storageHostId, "athena");
  assert.equal(personalSummary.storageRootId, "spaces");
  assert.equal(personalSummary.folderName, "Personal");
  assert.equal(personalSummary.isOverride, false);
  assert.equal(personalSummary.fileCount, 2);
  assert.equal(personalSummary.hasDataless, true);
  assert.equal(personalSummary.datalessCount, 1);
  assert.equal(personalSummary.hasConflicts, true);
  assert.equal(personalSummary.conflictCount, 1);
  assert.equal(personalSummary.logicalBytes,
    Buffer.byteLength("hello world") + Buffer.byteLength("placeholder-bytes-never-open") + Buffer.byteLength("conflict-copy"));
  assert.ok(ownerStatus.limits.maxTextBytes > 0 && ownerStatus.limits.maxFilenameBytes === 255);

  // Scoped non-owner status respects visibleToOthers.
  const scoped = lib.storageStatus("personal", { all: false });
  assert.equal(scoped.spaces.some(s => s.spaceId === hidden.id), false);

  // Connect transport state (Relay + relay_limited + retryAt) flows through web/host -> workspace.
  const retryAt = Date.now() + 60_000;
  const home = createHome(join(rootTmp, "web-tet.sqlite"), {
    owner: "owner",
    homeEnvironmentId: "athena",
    storageDir: join(rootTmp, "web-home"),
    storageRoots: [{ id: "bulk", label: "Bulk Volume", path: bulkRoot }],
    hosts: [{ environmentId: "athena", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  });
  t.after(() => home.close());

  const tet = {
    ...homeGrant({
      owner: "owner",
      homeEnvironmentId: "athena",
      async request({ method, spaceId, params }, signal) {
        if (method === "changes") return new Promise(() => {});
        return { status: 200, data: { value: await home.call(method, spaceId, params, signal, true) } };
      },
    }),
    transport: () => ({ mode: "relay", relayLimited: true, retryAt }),
  };
  const web = connect({ hosts: [], tet }, () => true);
  t.after(() => web.dispose());
  const client = { id: "browser" };
  const { id } = await web.open(client, { mode: "tet", spaceId: "personal" });
  const viewStatus = await web.request(client, "call", { id, method: "spaceStorageStatus", params: {} }, t.signal);
  assert.deepEqual(viewStatus.transport, { mode: "relay", relayLimited: true, retryAt });

  // Catch owner controls accidentally gated on a Tet conversation rather than the Spaces view.
  const settings = await web.open(client, { mode: "spaces", spaceId: "personal", section: "storage" });
  assert.equal(settings.state.canManageStorage, true);
  const call = (method, params = {}) => web.request(client, "call", { id: settings.id, method, params }, t.signal);
  const changed = await call("setSpaceStorage", { scope: "default", storageHostId: "athena", storageRootId: "bulk" });
  assert.equal(changed.defaults.storageRootId, "bulk");
  assert.deepEqual(changed.transport, viewStatus.transport);

  // A stale Default confirmation must not move files to a different root or host.
  for (const [expectedHostId, expectedRootId] of [["athena", "spaces"], ["other", "bulk"]]) {
    await assert.rejects(call("setSpaceStorage", {
      spaceId: "personal", storageHostId: null, storageRootId: null, expectedHostId, expectedRootId,
    }), { status: 409, message: /default storage location changed/i });
  }

  // Reads and non-owner calls must leave a missing folder alone, and recreation must be exclusive.
  const folder = join(rootTmp, "web-home", "spaces", "Personal");
  fs.renameSync(folder, folder + "-saved");
  assert.match((await call("spaceStorageStatus")).spaces[0].error, /folder not found/i);
  await assert.rejects(home.call("recreateSpaceFolder", "personal", {}, t.signal, false), { status: 403 });
  assert.equal(fs.existsSync(folder), false);
  assert.equal((await call("recreateSpaceFolder")).spaces[0].online, true);
  await assert.rejects(call("recreateSpaceFolder"), { status: 409 });
});

// Catches regressions where unapproved storage roots are accepted, default/per-Space root changes fail to persist across restarts, or changing defaults orphans existing Space files.
test("default and per-Space root changes reject unapproved roots, preserve files and persist across restarts", async t => {
  const rootTmp = makeTempDir(t);
  const tetDir = join(rootTmp, "tet");
  const bulkRoot = join(rootTmp, "bulk");
  fs.mkdirSync(tetDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(bulkRoot, { recursive: true, mode: 0o700 });
  const dbPath = join(tetDir, "tet.sqlite");

  const config = {
    owner: "owner",
    homeEnvironmentId: "athena",
    storageDir: tetDir,
    storageRoots: [{ id: "bulk", label: "Bulk", path: bulkRoot }],
    hosts: [{ environmentId: "athena", name: "Athena", url: "http://127.0.0.1:1", auth: { type: "bearer", token: randomUUID() } }],
  };

  const home1 = createHome(dbPath, config);
  try {
    // Non-owner calls cannot mutate storage bindings.
    await assert.rejects(
      home1.call("setSpaceStorage", "personal", { scope: "default", storageRootId: "bulk" }, t.signal, false),
      { status: 403 },
    );
    // Unapproved root IDs and raw paths are rejected.
    await assert.rejects(
      home1.call("setSpaceStorage", "personal", { scope: "default", storageRootId: "unapproved" }, t.signal, true),
      { status: 404 },
    );
    await assert.rejects(
      home1.call("setSpaceStorage", "personal", { scope: "default", storageRootId: "/tmp/arbitrary" }, t.signal, true),
      { status: 400 },
    );
    await assert.rejects(
      home1.call("setSpaceStorage", "personal", { spaceId: "personal", storageRootId: "nope" }, t.signal, true),
      { status: 404 },
    );

    // Write a file in Personal on the original default root ('spaces'), plus a partially-pinned Space ({ storageHostId: 'athena', storageRootId: null }).
    await home1.call("spaceFilesWrite", "personal", { path: "notes.md", text: "Keep me safe", baseRevisionId: null }, t.signal, true);
    const partialSpace = await home1.call("createSpace", "personal", { name: "PartialBind", storageHostId: "athena", storageRootId: null }, t.signal, true);
    await home1.call("spaceFilesWrite", partialSpace.id, { path: "keep.md", text: "Still here", baseRevisionId: null }, t.signal, true);

    // Remote storageHostId is rejected cleanly until remote storage hosts are connected.
    await assert.rejects(
      home1.call("setSpaceStorage", "personal", { scope: "default", storageHostId: "zeus", storageRootId: "bulk" }, t.signal, true),
      { status: 400 },
    );
    await assert.rejects(
      home1.call("setSpaceStorage", "personal", { spaceId: "personal", storageHostId: "zeus", storageRootId: "bulk" }, t.signal, true),
      { status: 400 },
    );
    await assert.rejects(
      home1.call("createSpace", "personal", { name: "RemoteBad", storageHostId: "zeus", storageRootId: "bulk" }, t.signal, true),
      { status: 400 },
    );

    // Switch global default root to 'bulk': Personal and PartialBind stay online on 'spaces', new Spaces inherit 'bulk'.
    const afterDefault = await home1.call("setSpaceStorage", "personal", { scope: "default", storageRootId: "bulk" }, t.signal, true);
    assert.equal(afterDefault.defaults.storageRootId, "bulk");
    assert.equal(afterDefault.spaces.find(s => s.spaceId === "personal").online, true);
    assert.equal(afterDefault.spaces.find(s => s.spaceId === "personal").storageRootId, "spaces");
    assert.equal(afterDefault.spaces.find(s => s.spaceId === "personal").isOverride, true);
    assert.equal(afterDefault.spaces.find(s => s.spaceId === partialSpace.id).storageRootId, "spaces");
    assert.equal((await home1.call("spaceFilesRead", "personal", { path: "notes.md" }, t.signal, true)).text, "Keep me safe");
    assert.equal((await home1.call("spaceFilesRead", partialSpace.id, { path: "keep.md" }, t.signal, true)).text, "Still here");

    // Moving a Space with an active open upload is rejected cleanly with 409.
    const openUpload = await home1.call("spaceFilesUploadStart", "personal", { path: "pending.bin", size: 10 }, t.signal, true);
    await assert.rejects(
      home1.call("setSpaceStorage", "personal", { spaceId: "personal", storageRootId: null }, t.signal, true),
      { status: 409 },
    );
    await home1.call("spaceFilesUploadAbort", "personal", { uploadId: openUpload.uploadId }, t.signal, true);

    const photos = await home1.call("createSpace", "personal", { name: "Photos" }, t.signal, true);
    assert.ok(fs.existsSync(join(bulkRoot, photos.folderName)));

    // Explicitly move Personal to inherit default ('bulk') -> folder & file move cleanly to bulkRoot.
    const moved = await home1.call("setSpaceStorage", "personal", { spaceId: "personal", storageRootId: null }, t.signal, true);
    assert.equal(moved.status.spaces.find(s => s.spaceId === "personal").storageRootId, "bulk");
    assert.equal(moved.status.spaces.find(s => s.spaceId === "personal").isOverride, false);
    assert.equal(fs.readFileSync(join(bulkRoot, "Personal", "notes.md"), "utf8"), "Keep me safe");
    assert.equal(fs.existsSync(join(tetDir, "spaces", "Personal")), false);

    // Cross-volume copy (forced via EXDEV) preserves 409 conflict detection for external edits made right before the move.
    const exdevRoot = join(rootTmp, "exdev-root");
    fs.mkdirSync(exdevRoot, { recursive: true, mode: 0o700 });
    const exdevFs = new Proxy(fs, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === "renameSync") {
          return function (from, to) {
            if (String(from).includes("ExdevSpace") && String(to).startsWith(exdevRoot)) {
              const err = new Error("EXDEV: cross-device link not permitted");
              err.code = "EXDEV";
              throw err;
            }
            return value.call(target, from, to);
          };
        }
        return value;
      },
    });
    using exdevDb = new DatabaseSync(":memory:");
    const exdevLib = createLibrary(exdevDb, ref => ref, {
      storage: {
        tetDir: join(rootTmp, "exdev-tet"),
        localHostId: "athena",
        fs: exdevFs,
        roots: [{ id: "exdev", label: "Exdev", path: exdevRoot }],
      },
    });
    try {
      const exSp = exdevLib.createSpace({ name: "ExdevSpace" });
      const initBin = await exdevLib.spaceFiles.write(exSp, "photo.bin", { bytes: Buffer.from([1, 2, 3]), baseRevisionId: null });
      const origPath = join(rootTmp, "exdev-tet", "spaces", exSp.folderName, "photo.bin");
      fs.writeFileSync(origPath, Buffer.from([9, 8, 7, 6]));
      await exdevLib.setSpaceStorage(exSp.id, { storageRootId: "exdev" });
      const movedSpace = exdevLib.space(exSp.id);
      await assert.rejects(
        exdevLib.spaceFiles.write(movedSpace, "photo.bin", { bytes: Buffer.from([4, 5]), baseRevisionId: initBin.revisionId }),
        { status: 409 },
      );
      assert.deepEqual(fs.readFileSync(join(exdevRoot, exSp.folderName, "photo.bin")), Buffer.from([9, 8, 7, 6]));
    } finally {
      exdevLib.spaceFiles.close();
    }

    // Unplugged/missing source root refuses move without tombstoning live index rows.
    const missingSrcDir = join(rootTmp, "unplugged-root");
    fs.mkdirSync(missingSrcDir, { recursive: true, mode: 0o700 });
    const home3 = createHome(join(rootTmp, "unplugged.sqlite"), {
      ...config,
      storageRoots: [
        { id: "bulk", label: "Bulk", path: bulkRoot },
        { id: "ext", label: "Ext", path: missingSrcDir },
      ],
    });
    try {
      const extSpace = await home3.call("createSpace", "personal", { name: "OnExt", storageRootId: "ext" }, t.signal, true);
      await home3.call("spaceFilesWrite", extSpace.id, { path: "doc.md", text: "On unplugged drive", baseRevisionId: null }, t.signal, true);
      fs.renameSync(missingSrcDir, `${missingSrcDir}-unplugged`);
      const offline = await home3.call("spaceStorageStatus", extSpace.id, {}, t.signal, true);
      assert.equal(offline.spaces.find(s => s.spaceId === extSpace.id).error, "Storage root not found.");
      await assert.rejects(home3.call("recreateSpaceFolder", extSpace.id, {}, t.signal, true), { status: 404 });
      assert.equal(fs.existsSync(missingSrcDir), false);
      await assert.rejects(
        home3.call("setSpaceStorage", "personal", { spaceId: extSpace.id, storageRootId: "bulk" }, t.signal, true),
        { status: 404 },
      );
      fs.renameSync(`${missingSrcDir}-unplugged`, missingSrcDir);
      assert.equal((await home3.call("spaceFilesRead", extSpace.id, { path: "doc.md" }, t.signal, true)).text, "On unplugged drive");
    } finally {
      await home3.close();
    }
  } finally {
    await home1.close();
  }

  // Restart home and verify default + per-Space bindings persisted cleanly.
  const home2 = createHome(dbPath, config);
  t.after(() => home2.close());
  const persisted = await home2.call("spaceStorageStatus", "personal", {}, t.signal, true);
  assert.equal(persisted.defaults.storageRootId, "bulk");
  assert.equal(persisted.spaces.find(s => s.spaceId === "personal").storageRootId, "bulk");
  assert.equal(persisted.spaces.find(s => s.spaceId === "personal").online, true);
  assert.equal((await home2.call("spaceFilesRead", "personal", { path: "notes.md" }, t.signal, true)).text, "Keep me safe");
});
