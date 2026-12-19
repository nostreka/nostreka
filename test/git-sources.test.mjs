// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createGitSourceManager } from "../build/seszat/shared/git-sources.mjs";
import { guidanceGrant } from "../build/seszat/shared/guidance.mjs";
import { loadBundledLibrary } from "../build/seszat/shared/library-parser.mjs";
import { createLibraryStore } from "../build/seszat/shared/library-store.mjs";
import { createOwnerLibraryController } from "../build/seszat/shared/owner-library.mjs";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { evaluateAgentGuidanceEdit } from "../build/seszat/tet/skills.mjs";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  }).trim();
}

function makeRepo(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  return dir;
}

function commitAll(dir, message) {
  git(dir, "add", "-A");
  git(dir, "commit", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

function writeFileRel(root, rel, content, mode = 0o644) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
  chmodSync(abs, mode);
}

// Catches regressions in bundled < repo:* < native layering, per-source bundled disable isolation,
// edit_guidance bundled override/disable with Undo, and lossless restore on native removal or repo detach.
test("layered resolution preserves bundled defaults, isolates bundled disable, and restores cleanly on override removal", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "nostreka-layered-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const defaultsDir = join(tmp, "defaults");
  writeFileRel(defaultsDir, "rules/craft-standards.md", `---
name: craft-standards
for: work
---
Keep designs simple.
`);
  writeFileRel(defaultsDir, "skills/planning/SKILL.md", `---
name: planning
description: Plan before implementing
for: work
---
Read the code first.
`);
  writeFileRel(defaultsDir, "skills/planning/technical-design.md", "Check boundaries.");

  const bundled = loadBundledLibrary(defaultsDir);
  assert.equal(bundled.length, 2);

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = createLibraryStore(db, { defaultsDir });

  // Bundled defaults apply to work automatically while keeping Tet clean.
  assert.deepEqual(store.snapshot("personal").context.instructions, []);
  const initialWork = store.compileForWork({ spaceId: "personal", driver: "codex", host: "devbox" });
  assert.match(initialWork.rules, /Keep designs simple/);
  assert.equal(initialWork.readSkill("planning", "technical-design.md"), "Check boundaries.");
  assert.equal(initialWork.whyById[bundled[0].id].sourceKind, "bundled");

  // Disabling a bundled entry applies only to `bundled`, never disabling a later repo:* or native entry.
  const disabledRes = store.edit("personal", null, { action: "disable", kind: "instruction", name: "craft-standards" }, store.revision("personal"));
  assert.equal(disabledRes.targetLayer, "bundled");
  assert.equal(store.compileForWork({ spaceId: "personal" }).rules, "");

  // Undo re-enables the bundled default.
  store.undo("personal", disabledRes.revision);
  assert.match(store.compileForWork({ spaceId: "personal" }).rules, /Keep designs simple/);

  // Disable bundled again, then layer a repo:* override with the same name — repo:* stays enabled!
  store.edit("personal", null, { action: "disable", kind: "instruction", name: "craft-standards" }, store.revision("personal"));
  store.reconcileRepoSource("repo-a", {
    repoUrl: "https://example.org/a.git",
    branch: "main",
    scope: "local",
    hostEnvironmentId: "dev-1",
    hostName: "devbox",
    commitSha: "1111111111111111111111111111111111111111",
    entries: [{
      kind: "instruction",
      name: "craft-standards",
      instructions: "Repo A rule",
      forRoles: "work",
    }],
  });
  assert.match(store.compileForWork({ spaceId: "personal" }).rules, /Repo A rule/);

  // Deterministic repo-vs-repo collision: later-attached repo-b wins and records repo-a in shadowed/why.
  store.reconcileRepoSource("repo-b", {
    repoUrl: "https://example.org/b.git",
    branch: "main",
    scope: "local",
    hostEnvironmentId: "dev-1",
    hostName: "devbox",
    commitSha: "2222222222222222222222222222222222222222",
    entries: [{
      kind: "instruction",
      name: "craft-standards",
      instructions: "Repo B rule",
      forRoles: "work",
    }],
  });
  const collisionCompiled = store.compileForWork({ spaceId: "personal" });
  assert.match(collisionCompiled.rules, /Repo B rule/);
  const winner = collisionCompiled.entries.find(e => e.name === "craft-standards");
  assert.equal(winner.repoCollision, true);
  assert.equal(winner.why.shadowed[0].sourceId, "repo-a");

  // Mutating a repo-sourced entry is rejected.
  assert.throws(
    () => store.edit("personal", null, { action: "save", kind: "instruction", name: "craft-standards", instructions: "hack" }, store.revision("personal")),
    { status: 403 },
  );

  // Detaching repo-b restores repo-a; detaching repo-a restores bundled (still disabled as user left it).
  store.removeRepoSource("repo-b");
  assert.match(store.compileForWork({ spaceId: "personal" }).rules, /Repo A rule/);
  store.removeRepoSource("repo-a");
  assert.equal(store.compileForWork({ spaceId: "personal" }).rules, "");

  // Re-enable bundled, then override via edit_guidance -> creates native override with overridesBundled=true.
  store.edit("personal", null, { action: "enable", kind: "instruction", name: "craft-standards" }, store.revision("personal"));
  const fakeHome = {
    environmentId: "dev-1",
    ready: true,
    generation: 1,
    config: { environment: { capabilities: { ephemeralGeneration: true } } },
    client: { rpc: async () => ({ output: { allowed: true } }) },
  };
  const agentEdit = await evaluateAgentGuidanceEdit(fakeHome, store, {
    spaceId: "personal",
    role: "work",
    filter: { environmentId: "dev-1", hostName: "devbox" },
    threadId: "t1",
    runId: "r1",
    messageId: "m1",
    userMessageText: "Override craft-standards to say Always keep code tiny.",
    args: { action: "save", kind: "instruction", name: "craft-standards", instructions: "Always keep code tiny." },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(agentEdit.status, "saved");
  assert.equal(agentEdit.overridesBundled, true);
  const overridden = store.list("personal").find(e => e.name === "craft-standards");
  assert.equal(overridden.sourceKind, "native");
  assert.equal(overridden.overridesBundled, true);
  assert.match(store.compileForWork({ spaceId: "personal" }).rules, /Always keep code tiny/);

  // Removing the native override ("Przywróć domyślne") restores the underlying bundled entry.
  const restored = store.edit("personal", null, { action: "remove", kind: "instruction", name: "craft-standards" }, store.revision("personal"));
  assert.equal(restored.restoredBundled, true);
  const afterRestore = store.list("personal").find(e => e.name === "craft-standards");
  assert.equal(afterRestore.sourceKind, "bundled");
  assert.match(store.compileForWork({ spaceId: "personal" }).rules, /Keep designs simple/);

  // Undo of bundled override creation also restores bundled cleanly.
  const secondOverride = store.edit("personal", null, { action: "save", kind: "instruction", name: "craft-standards", instructions: "Temp override" }, store.revision("personal"));
  store.undo("personal", secondOverride.revision);
  assert.equal(store.list("personal").find(e => e.name === "craft-standards").sourceKind, "bundled");
});

// Catches regressions in Git source discovery (ignoring bin/src/docs), mode-644 reference .sh allowance,
// rejection of 100755 executables, symlinks, submodules, binary files and bad frontmatter while preserving last-good entries.
test("Git source manager ignores unrelated repo files, validates modes/frontmatter, and keeps last good commit live on error", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "nostreka-git-src-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const repo = makeRepo(tmp, "upstream-repo");
  // Unrelated tooling/binaries outside rules/ and skills/ must be ignored.
  writeFileRel(repo, "bin/helper.sh", "#!/bin/sh\necho hi\n", 0o755);
  writeFileRel(repo, "src/app.bin", Buffer.from([0, 1, 2, 3, 255]));
  writeFileRel(repo, "README.md", "# Unrelated docs\n");
  writeFileRel(repo, "AGENTS.md", "# Repo instructions\n");

  // Valid rules + skills (including dual-role, hosts, harnesses, invocation: explicit, and mode-644 .sh reference).
  writeFileRel(repo, "rules/household.md", `---
name: household
tet: always
work: skill
description: Household context
---
Home rules text.
`);
  writeFileRel(repo, "rules/codex-only.md", `---
name: codex-only
for: work
harnesses: [codex]
---
Codex guidance.
`);
  writeFileRel(repo, "skills/unity-tools/SKILL.md", `---
name: unity-tools
description: Unity helper skill
hosts: [hlidskjalf]
invocation: explicit
---
Use Unity carefully.
`);
  writeFileRel(repo, "skills/unity-tools/resources/toktx-examples.sh", "#!/bin/sh\n# reference example only\necho toktx\n", 0o644);
  const goodSha = commitAll(repo, "initial valid rules and skills");

  const homeDir = join(tmp, "host-home");
  mkdirSync(homeDir, { recursive: true });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = createLibraryStore(db, { defaultsDir: null });
  const manager = createGitSourceManager({
    home: homeDir,
    store,
    environmentId: "host-1",
    hostName: "hlidskjalf",
    isHome: true,
    pollIntervalMs: 0,
  });

  const attached = await manager.attach({ repoUrl: repo, branch: "main", scope: "local" });
  assert.equal(attached.commitSha, goodSha);
  assert.equal(attached.entryCount, 3);

  // Verify frontmatter filters: dual-role household, harnesses, hosts, invocation: explicit, and mode-644 .sh sibling.
  assert.equal(store.snapshot("personal").context.instructions.some(r => r.name === "household"), true);
  const macCodex = store.compileForWork({ spaceId: "personal", driver: "codex", host: "hlidskjalf" });
  assert.match(macCodex.rules, /Codex guidance/);
  assert.equal(macCodex.skills.find(s => s.name === "unity-tools")?.invocation, "explicit");
  assert.match(macCodex.readSkill("unity-tools", "resources/toktx-examples.sh"), /reference example only/);
  assert.equal(macCodex.skills.some(s => s.name === "household"), true);

  const linuxClaude = store.compileForWork({ spaceId: "personal", driver: "claudeAgent", host: "hephaistos" });
  assert.equal(linuxClaude.rules, "");
  assert.equal(linuxClaude.skills.some(s => s.name === "unity-tools"), false);

  // Local-only source on Tet home must never leak to another paired host in entriesForWorkHost.
  assert.equal(store.entriesForWorkHost("personal", { environmentId: "other-host", hostName: "hlidskjalf" }).length, 0);
  assert.equal(store.entriesForWorkHost("personal", { environmentId: "host-1", hostName: "hlidskjalf" }).length, 3);

  // Commit 100755 executable inside skills/ -> validation fails naming commit SHA & file, last good stays live!
  writeFileRel(repo, "skills/unity-tools/run.sh", "#!/bin/sh\nexit 0\n", 0o755);
  const execSha = commitAll(repo, "add forbidden executable");
  await assert.rejects(() => manager.refresh(attached.source.sourceId), /100755/);
  let srcState = store.getRepoSource(attached.source.sourceId);
  assert.equal(srcState.commitSha, goodSha);
  assert.equal(srcState.lastErrorSha, execSha);
  assert.equal(srcState.lastErrorFile, "skills/unity-tools/run.sh");
  assert.equal(store.compileForWork({ spaceId: "personal", driver: "codex", host: "hlidskjalf" }).skills.some(s => s.name === "unity-tools"), true);

  // Replace with symlink inside skills/ -> fails naming file & keeps last good live.
  rmSync(join(repo, "skills/unity-tools/run.sh"));
  symlinkSync("../../README.md", join(repo, "skills/unity-tools/link.md"));
  const symSha = commitAll(repo, "add forbidden symlink");
  await assert.rejects(() => manager.refresh(attached.source.sourceId), /Symlink/);
  srcState = store.getRepoSource(attached.source.sourceId);
  assert.equal(srcState.lastErrorSha, symSha);
  assert.equal(srcState.lastErrorFile, "skills/unity-tools/link.md");

  // Replace with binary file inside skills/ -> fails naming file.
  rmSync(join(repo, "skills/unity-tools/link.md"));
  writeFileRel(repo, "skills/unity-tools/blob.dat", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
  const binSha = commitAll(repo, "add forbidden binary");
  await assert.rejects(() => manager.refresh(attached.source.sourceId), /binary/i);
  srcState = store.getRepoSource(attached.source.sourceId);
  assert.equal(srcState.lastErrorSha, binSha);
  assert.equal(srcState.lastErrorFile, "skills/unity-tools/blob.dat");

  // Replace with invalid frontmatter -> fails naming file.
  rmSync(join(repo, "skills/unity-tools/blob.dat"));
  writeFileRel(repo, "rules/bad.md", "---\nfor: bogus\n---\nInvalid rule\n");
  const fmSha = commitAll(repo, "add invalid frontmatter");
  await assert.rejects(() => manager.refresh(attached.source.sourceId), /Invalid 'for'/);
  srcState = store.getRepoSource(attached.source.sourceId);
  assert.equal(srcState.lastErrorSha, fmSha);
  assert.equal(srcState.lastErrorFile, "rules/bad.md");

  // Replace with Git submodule (160000) inside skills/ -> fails naming file.
  rmSync(join(repo, "rules/bad.md"));
  const subRepo = makeRepo(tmp, "sub-repo");
  writeFileRel(subRepo, "README.md", "sub\n");
  const subSha = commitAll(subRepo, "sub init");
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${subSha},skills/submod`);
  git(repo, "commit", "-m", "add forbidden submodule");
  const subCommitSha = git(repo, "rev-parse", "HEAD");
  await assert.rejects(() => manager.refresh(attached.source.sourceId), /submodule/i);
  srcState = store.getRepoSource(attached.source.sourceId);
  assert.equal(srcState.lastErrorSha, subCommitSha);
  assert.equal(srcState.lastErrorFile, "skills/submod");

  // Fixing the repo clears lastError and reconciles the new commit atomically.
  git(repo, "rm", "--cached", "skills/submod");
  writeFileRel(repo, "rules/new-rule.md", "---\nfor: work\n---\nFresh rule.\n");
  const fixedSha = commitAll(repo, "fix repo");
  const refreshed = await manager.refresh(attached.source.sourceId);
  assert.equal(refreshed.commitSha, fixedSha);
  assert.equal(store.getRepoSource(attached.source.sourceId).lastError, null);
  assert.match(store.compileForWork({ spaceId: "personal" }).rules, /Fresh rule/);
});

// Catches regressions in scoped `import` grant isolation: an import route must only import/remove
// its pinned (sourceId, environmentId) and must reject native edits, other repos, and reads.
test("scoped import grant isolates repository namespace and propagates downgrade/detach cleanly", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "nostreka-import-grant-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const homeDb = new DatabaseSync(":memory:");
  const workerDb = new DatabaseSync(":memory:");
  t.after(() => { homeDb.close(); workerDb.close(); });

  const homeHost = { environmentId: "home-env", name: "athena", ready: true };
  const assistant = createAssistant(homeDb, {
    home: homeHost,
    hosts: new Map([["home-env", homeHost]]),
    lib: { spaces: () => [{ id: "personal", name: "Personal" }], spaceOf: () => "personal" },
    config: { libraryOptions: { defaultsDir: null } },
    changed() {},
    work: { list: () => [] },
    conversation: { contact: () => null },
  });
  t.after(async () => { await assistant.close(); });

  // Seed one native rule on Tet home to verify import route cannot read or overwrite it.
  const baseRev = assistant.guidance("personal").revision;
  assistant.guidance("personal", { action: "save", kind: "instruction", name: "native-only", instructions: "Keep private", baseRevision: baseRev });

  const tet = {
    homeEnvironmentId: "home-env",
    async guidance({ method, spaceId, params }) {
      try {
        if (method === "importRepoSource") return { status: 200, data: { value: assistant.importRepoSource(spaceId, params) } };
        if (method === "removeRepoSource") return { status: 200, data: { value: assistant.removeRepoSource(spaceId, params.sourceId) } };
        if (method === "syncSnapshot") return { status: 200, data: { value: assistant.syncSnapshot(spaceId, params) } };
        return { status: 200, data: { value: assistant.guidance(spaceId, method === "editGuidance" ? params : undefined) } };
      } catch (error) {
        return { status: error.status || 500, data: { error: error.message } };
      }
    },
  };

  const importCall = guidanceGrant(tet, {
    device: "worker-dev",
    guidance: {
      access: "import",
      homeEnvironmentId: "home-env",
      spaceId: "personal",
      environmentId: "worker-env",
      sourceId: "src-alpha",
    },
    current: () => true,
    signal: AbortSignal.timeout(10_000),
    permanent: true,
  });

  // Forbidden methods over import route must return 403.
  assert.equal((await importCall({ method: "getGuidance", spaceId: "personal", params: { sourceId: "src-alpha" } })).status, 403);
  assert.equal((await importCall({ method: "editGuidance", spaceId: "personal", params: { sourceId: "src-alpha", action: "remove", kind: "instruction", name: "native-only", baseRevision: 1 } })).status, 403);
  assert.equal((await importCall({ method: "syncSnapshot", spaceId: "personal", params: { sourceId: "src-alpha", environmentId: "worker-env" } })).status, 403);

  // Wrong sourceId or wrong environmentId must return 403.
  assert.equal((await importCall({
    method: "importRepoSource",
    spaceId: "personal",
    params: { sourceId: "src-other", environmentId: "worker-env", repoUrl: "https://example.org/x.git", branch: "main", commitSha: "aaaaaaa", entries: [] },
  })).status, 403);
  assert.equal((await importCall({
    method: "importRepoSource",
    spaceId: "personal",
    params: { sourceId: "src-alpha", environmentId: "other-env", repoUrl: "https://example.org/x.git", branch: "main", commitSha: "aaaaaaa", entries: [] },
  })).status, 403);

  // End-to-end paired host: attach synced repo on worker -> pushes via scoped import route -> syncs to paired host -> downgrade removes from home.
  const repo = makeRepo(tmp, "synced-repo");
  writeFileRel(repo, "rules/team-rule.md", "---\nfor: work\n---\nSynced team rule.\n");
  commitAll(repo, "team rule");

  const workerStore = createLibraryStore(workerDb, { defaultsDir: null });
  const workerHome = join(tmp, "worker-home");
  mkdirSync(workerHome, { recursive: true });
  const workerGit = createGitSourceManager({
    home: workerHome,
    store: workerStore,
    environmentId: "worker-env",
    hostName: "hephaistos",
    isHome: false,
    pollIntervalMs: 0,
  });
  workerGit.setImportRoute("src-alpha", "import-route-1", { request: importCall });

  const attached = await workerGit.attach({
    sourceId: "src-alpha",
    repoUrl: repo,
    branch: "main",
    scope: "sync",
  });
  assert.equal(attached.deferred, false);

  // Tet home now holds src-alpha alongside untouched native-only rule.
  const homeEntries = assistant.guidance("personal").entries;
  assert.equal(homeEntries.some(e => e.name === "native-only" && e.sourceKind === "native"), true);
  assert.equal(homeEntries.some(e => e.name === "team-rule" && e.sourceKind === "repo" && e.sourceHostName === "hephaistos"), true);

  // Paired host sync receives team-rule without needing Git credentials.
  const syncCall = guidanceGrant(tet, {
    device: "other-dev",
    guidance: {
      access: "sync",
      homeEnvironmentId: "home-env",
      spaceId: "personal",
      environmentId: "other-env",
      cache: true,
    },
    current: () => true,
    signal: AbortSignal.timeout(10_000),
    permanent: true,
  });
  const otherDb = new DatabaseSync(":memory:");
  t.after(() => otherDb.close());
  const otherStore = createLibraryStore(otherDb, { defaultsDir: null });
  const otherCtrl = createOwnerLibraryController({
    store: otherStore,
    environmentId: "other-env",
    hostName: "draugr",
    mode: "synced",
  });
  otherCtrl.setSyncRoute("sync-route-1", {
    guidance: { access: "sync", homeEnvironmentId: "home-env", spaceId: "personal", environmentId: "other-env", cache: true },
    request: syncCall,
  });
  const snap1 = await otherCtrl.snapshot({ driver: "codex" });
  assert.match(snap1.rules, /Synced team rule/);

  // Downgrading scope from sync -> local removes src-alpha from Tet home and paired cache on next sync,
  // while keeping it active locally on worker-env.
  await workerGit.setScope("src-alpha", "local");
  assert.equal(assistant.guidance("personal").entries.some(e => e.name === "team-rule"), false);
  assert.match(workerStore.compileForWork({ spaceId: "personal" }).rules, /Synced team rule/);
  const snap2 = await otherCtrl.snapshot({ driver: "codex" });
  assert.doesNotMatch(snap2.rules, /Synced team rule/);
});
