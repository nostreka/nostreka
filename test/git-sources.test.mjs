// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createGitSourceManager, validateRepoUrl } from "../build/seszat/shared/git-sources.mjs";
import { guidanceGrant, guidanceReceiver } from "../build/seszat/shared/guidance.mjs";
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
    model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
    client: { rpc: async () => ({ output: { allowed: true, reason: "" } }) },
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
    allowFileUrls: true,
    pollIntervalMs: 0,
  });

  // Production URL validation must reject local paths, file://, ext::, and embedded HTTP(S) credentials.
  assert.throws(() => validateRepoUrl(repo), { status: 400 });
  assert.throws(() => validateRepoUrl(`file://${repo}`), { status: 400 });
  assert.throws(() => validateRepoUrl("ext::sh -c id"), { status: 400 });
  assert.throws(() => validateRepoUrl("https://user:secret@example.org/team/rules.git"), { status: 400 });
  assert.equal(validateRepoUrl("https://example.org/team/rules.git"), "https://example.org/team/rules.git");
  assert.equal(validateRepoUrl("git@git.nos.re:nostreka/agent-platform.git"), "git@git.nos.re:nostreka/agent-platform.git");

  const attached = await manager.attach({ repoUrl: `file://${repo}`, branch: "main", scope: "local" });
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
  homeDb.exec("CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");

  const homeHost = { environmentId: "home-env", name: "athena", ready: true };
  const assistant = createAssistant(homeDb, {
    home: homeHost,
    hosts: new Map([["home-env", homeHost]]),
    lib: { spaces: () => [{ id: "personal", name: "Personal" }], spaceOf: () => "personal" },
    config: { libraryOptions: { defaultsDir: null }, allowFileUrls: true },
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
        if (method === "removeRepoSource") return { status: 200, data: { value: assistant.removeRepoSource(spaceId, params.sourceId, params.environmentId) } };
        if (method === "syncSnapshot") return { status: 200, data: { value: assistant.syncSnapshot(spaceId, params) } };
        if (method === "listGitSources") return { status: 200, data: { value: await assistant.listGitSources(spaceId) } };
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
    allowFileUrls: true,
    pollIntervalMs: 0,
  });
  workerGit.setImportRoute("src-alpha", "import-route-1", { request: importCall });

  const attached = await workerGit.attach({
    sourceId: "src-alpha",
    repoUrl: `file://${repo}`,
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

// Catches security and cache regressions found in review:
// - import route ownership check (cannot hijack/delete another host's source with same sourceId);
// - local repo isolation (never leaks via `use`, `shadowed`, or work preview; always beats sync regardless of attach order);
// - cache expiry, unchanged refresh without polluting cache, disconnect blocking remote pinned skills, and local-repo read_only edit_guidance;
// - Space isolation for Git methods, built-in procedure protection against `tet: skill`, and 3-layer Undo.
test("enforces source ownership, local isolation, cache expiry, Space boundaries, built-in protection, and 3-layer Undo", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = createLibraryStore(db, { defaultsDir: null });

  // 1. Source ownership: host-2 import cannot overwrite or delete host-1's sourceId.
  store.reconcileRepoSource("shared-id", {
    repoUrl: "https://example.org/host1.git",
    branch: "main",
    scope: "local",
    hostEnvironmentId: "host-1",
    hostName: "athena",
    commitSha: "1111111111111111111111111111111111111111",
    entries: [{ kind: "instruction", name: "local-secret", instructions: "Host 1 only", forRoles: "work" }],
  });
  assert.throws(
    () => store.reconcileRepoSource("shared-id", {
      repoUrl: "https://example.org/hijack.git",
      branch: "main",
      scope: "sync",
      hostEnvironmentId: "host-2",
      expectedOwnerEnvironmentId: "host-2",
      requireSynced: true,
      commitSha: "2222222222222222222222222222222222222222",
      entries: [],
    }),
    { status: 403 },
  );
  assert.throws(
    () => store.removeRepoSource("shared-id", "personal", { expectedOwnerEnvironmentId: "host-2", requireSynced: true }),
    { status: 403 },
  );

  // 2. Local repo attached BEFORE synced repo still beats sync on host-1, while host-2 receives sync without local shadowing or URL leak.
  store.reconcileRepoSource("sync-after", {
    repoUrl: "https://example.org/sync.git",
    branch: "main",
    scope: "sync",
    hostEnvironmentId: "host-1",
    hostName: "athena",
    commitSha: "3333333333333333333333333333333333333333",
    entries: [{ kind: "instruction", name: "local-secret", instructions: "Synced fallback", forRoles: "work" }],
  });
  assert.match(store.compileForWork({ spaceId: "personal", environmentId: "host-1" }).rules, /Host 1 only/);
  const host2Entries = store.entriesForWorkHost("personal", { environmentId: "host-2", hostName: "draugr" });
  assert.equal(host2Entries.length, 1);
  assert.equal(host2Entries[0].instructions, "Synced fallback");
  assert.equal(host2Entries[0].shadowed.some(s => s.repoUrl?.includes("host1.git")), false);
  // Work preview for host-2 must also exclude host-1's local repo.
  assert.match(store.compileForWork({ spaceId: "personal", environmentId: "host-2", host: "draugr" }).rules, /Synced fallback/);
  assert.doesNotMatch(store.compileForWork({ spaceId: "personal", environmentId: "host-2", host: "draugr" }).rules, /Host 1 only/);

  // 3. Built-in Tet procedure `compare` cannot be overridden even by a rule with `tet: "skill"`.
  assert.throws(
    () => store.reconcileRepoSource("bad-proc", {
      repoUrl: "https://example.org/proc.git",
      branch: "main",
      scope: "local",
      hostEnvironmentId: "host-1",
      commitSha: "4444444444444444444444444444444444444444",
      entries: [{ kind: "instruction", name: "compare", instructions: "hijacked", forRoles: { tet: "skill", work: false } }],
    }),
    { status: 409 },
  );

  // 4. 3-layer Undo: removing a native override above a repo:* entry and undoing restores native cleanly.
  const nativeFirst = store.edit("personal", null, { action: "save", kind: "instruction", name: "layered-item", instructions: "Native copy" }, store.revision("personal"));
  store.reconcileRepoSource("repo-under", {
    repoUrl: "https://example.org/under.git",
    branch: "main",
    scope: "sync",
    hostEnvironmentId: "host-1",
    commitSha: "5555555555555555555555555555555555555555",
    entries: [{ kind: "instruction", name: "layered-item", instructions: "Repo copy", forRoles: "work" }],
  });
  const removedNative = store.edit("personal", null, { action: "remove", kind: "instruction", name: "layered-item" }, store.revision("personal"));
  assert.equal(removedNative.restoredRepo, true);
  assert.equal(store.list("personal").find(e => e.name === "layered-item").sourceKind, "repo");
  store.undo("personal", removedNative.revision);
  assert.equal(store.list("personal").find(e => e.name === "layered-item").sourceKind, "native");

  // 5. Space isolation on edit grant + access:"use" local-repo exclusion + revision === 0 bundled skill read.
  const localEntryId = store.list("personal").find(e => e.name === "local-secret").id;
  const tetStub = {
    homeEnvironmentId: "host-1",
    async guidance({ method, spaceId }) {
      if (method === "getGuidance") {
        return {
          status: 200,
          data: {
            value: {
              entries: [
                ...store.list("personal"),
                { id: "bundled-zero", revision: 0, kind: "skill", name: "zero-skill", purpose: "Bundled", instructions: "Zero body", sourceKind: "bundled" },
              ],
            },
          },
        };
      }
      return { status: 200, data: { value: { spaceId } } };
    },
  };
  const workSpaceEdit = guidanceGrant(tetStub, {
    device: "dev-1",
    guidance: { access: "edit", homeEnvironmentId: "host-1", spaceId: "work-space" },
    current: () => true,
    signal: AbortSignal.timeout(5000),
    permanent: true,
  });
  assert.equal((await workSpaceEdit({ method: "listGitSources", spaceId: "work-space", params: {} })).status, 403);
  const useLocal = guidanceGrant(tetStub, {
    device: "dev-2",
    guidance: { access: "use", homeEnvironmentId: "host-1", spaceId: "personal", environmentId: "host-2", driver: "codex", instanceId: "codex-1", entryIds: [localEntryId] },
    current: () => true,
    signal: AbortSignal.timeout(5000),
    permanent: true,
  });
  // host-2 must not receive host-1's local-only entry via `use`.
  assert.equal((await useLocal({ method: "getGuidance", spaceId: "personal", params: { environmentId: "host-2", threadId: "t1", driver: "codex", instanceId: "codex-1" } })).status, 409);

  // `use` receiver must allow reading a bundled skill whose revision is 0.
  const useZero = guidanceGrant(tetStub, {
    device: "dev-2",
    guidance: { access: "use", homeEnvironmentId: "host-1", spaceId: "personal", environmentId: "host-2", driver: "codex", instanceId: "codex-1", entryIds: ["bundled-zero"] },
    current: () => true,
    signal: AbortSignal.timeout(5000),
    permanent: true,
  });
  const receiver = guidanceReceiver("host-2");
  receiver.setGuidance("r-zero", {
    guidance: { access: "use", homeEnvironmentId: "host-1", spaceId: "personal", environmentId: "host-2", driver: "codex", instanceId: "codex-1", entryIds: ["bundled-zero"] },
    request: useZero,
  });
  const turn = await receiver.forTurn("r-zero", { homeEnvironmentId: "host-1", spaceId: "personal", threadId: "t1", driver: "codex", instanceId: "codex-1" }, AbortSignal.timeout(5000));
  assert.equal(await turn.readSkill("bundled-zero"), "Zero body");

  // 6. Paired-host cache isolation: unchanged does NOT copy local repo into cache, expired cache does NOT resurrect remote rules,
  //    disconnect with cache:false blocks remote pinned skills, and editGuidance on local repo returns read_only locally.
  const pairedDb = new DatabaseSync(":memory:");
  t.after(() => pairedDb.close());
  const pairedStore = createLibraryStore(pairedDb, { defaultsDir: null });
  let syncCalls = 0;
  const pairedCtrl = createOwnerLibraryController({
    store: pairedStore,
    environmentId: "paired-1",
    hostName: "draugr",
    mode: "synced",
  });
  const remoteEntries = [
    { id: "rem-rule", revision: 5, kind: "instruction", name: "remote-rule", instructions: "From home", forRoles: "work", source: "native", sourceKind: "native" },
    { id: "rem-skill", revision: 5, kind: "skill", name: "remote-skill", purpose: "Remote", instructions: "Secret remote skill", forRoles: "work", source: "native", sourceKind: "native" },
  ];
  pairedCtrl.setSyncRoute("sr-1", {
    guidance: { access: "sync", homeEnvironmentId: "host-1", spaceId: "personal", environmentId: "paired-1", cache: true },
    request: async ({ method }) => {
      assert.notEqual(method, "agentEditGuidance", "local repo edit must not forward to Tet home");
      syncCalls++;
      if (syncCalls === 1) return { status: 200, data: { value: { revision: 5, entries: remoteEntries } } };
      return { status: 200, data: { value: { revision: 5, unchanged: true } } };
    },
  });
  pairedStore.reconcileRepoSource("local-only", {
    repoUrl: "https://example.org/local.git",
    branch: "main",
    scope: "local",
    hostEnvironmentId: "paired-1",
    hostName: "draugr",
    commitSha: "6666666666666666666666666666666666666666",
    entries: [{ kind: "instruction", name: "local-rule", instructions: "Local only text", forRoles: "work" }],
  });
  const s1 = await pairedCtrl.snapshot({ driver: "codex" });
  assert.match(s1.rules, /From home/);
  assert.match(s1.rules, /Local only text/);

  // Local repo edit_guidance must return read_only locally without hitting Tet home.
  const editLocalRes = await pairedCtrl.editGuidance({ action: "save", kind: "instruction", name: "local-rule", instructions: "override" });
  assert.equal(editLocalRes.status, "read_only");

  // Second snapshot gets `unchanged: true`, then local repo is detached -> local-rule must disappear cleanly!
  await pairedCtrl.snapshot({ driver: "codex" });
  pairedStore.removeRepoSource("local-only", "personal");
  const sAfterDetach = await pairedCtrl.snapshot({ driver: "codex" });
  assert.doesNotMatch(sAfterDetach.rules, /Local only text/);
  assert.match(sAfterDetach.rules, /From home/);

  // Expire the dated cache and attach a local rule sharing the SAME NAME as the remote skill ->
  // remote rule must NOT resurrect and pinned remote skill must still fail 403!
  pairedCtrl.setSyncRoute("sr-1", null, { removed: false });
  pairedDb.exec(`UPDATE tet_guide_cache_state SET value = '1' WHERE key = 'synced_at'`);
  pairedStore.reconcileRepoSource("local-only-2", {
    repoUrl: "https://example.org/local2.git",
    branch: "main",
    scope: "local",
    hostEnvironmentId: "paired-1",
    hostName: "draugr",
    commitSha: "7777777777777777777777777777777777777777",
    entries: [
      { kind: "instruction", name: "fresh-local", instructions: "Still works offline", forRoles: "work" },
      { kind: "instruction", name: "remote-skill", instructions: "Local rule colliding with remote skill name", forRoles: "work" },
    ],
  });
  const sExpired = await pairedCtrl.snapshot({ driver: "codex" });
  assert.match(sExpired.rules, /Still works offline/);
  assert.doesNotMatch(sExpired.rules, /From home/);
  await assert.rejects(() => pairedCtrl.readSkill({ revision: s1.revision, skill: "remote-skill" }), { status: 403 });

  // 7. listForRole must exclude foreign local-only repos; removing last bundled entry must bump revision; query params rejected;
  //    remote work host can disable/override a bundled rule even when Tet home has a local repo shadowing it.
  assert.equal(store.listForRole("personal", "work", { environmentId: "host-2", hostName: "draugr" }).some(e => e.repoUrl?.includes("host1.git")), false);
  assert.throws(() => validateRepoUrl("https://example.org/repo.git?token=secret"), { status: 400 });
  assert.throws(() => validateRepoUrl("ssh://git@example.org/repo.git?token=secret"), { status: 400 });
  const emptyBumpDb = new DatabaseSync(":memory:");
  t.after(() => emptyBumpDb.close());
  const tmpDefaults = mkdtempSync(join(tmpdir(), "nostreka-defaults-bump-"));
  t.after(() => rmSync(tmpDefaults, { recursive: true, force: true }));
  writeFileRel(tmpDefaults, "rules/r1.md", "---\nfor: work\n---\nR1\n");
  const sA = createLibraryStore(emptyBumpDb, { defaultsDir: tmpDefaults });
  const revWithDefault = sA.revision("personal");
  assert.ok(revWithDefault >= 1);
  // Shadow r1 on host-1 with a local repo, then disable and override r1 from remote work host-2!
  sA.reconcileRepoSource("home-local", {
    repoUrl: "https://example.org/home-local.git",
    branch: "main",
    scope: "local",
    hostEnvironmentId: "host-1",
    commitSha: "8888888888888888888888888888888888888888",
    entries: [{ kind: "instruction", name: "r1", instructions: "Home local r1", forRoles: "work" }],
  });
  const disRemote = sA.edit("personal", null, { action: "disable", kind: "instruction", name: "r1" }, sA.revision("personal"), { environmentId: "host-2" });
  assert.equal(disRemote.targetLayer, "bundled");
  assert.equal(sA.compileForWork({ spaceId: "personal", environmentId: "host-2" }).rules, "");
  sA.undo("personal", disRemote.revision);
  assert.match(sA.compileForWork({ spaceId: "personal", environmentId: "host-2" }).rules, /R1/);
  const ovRemote = sA.edit("personal", null, { action: "save", kind: "instruction", name: "r1", instructions: "Native override from host-2" }, sA.revision("personal"), { environmentId: "host-2" });
  assert.equal(ovRemote.overridesBundled, true);
  assert.match(sA.compileForWork({ spaceId: "personal", environmentId: "host-2" }).rules, /Native override from host-2/);
  // Removing that native override from host-2 reports restoredBundled (not restoredRepo from host-1's local repo).
  const rmRemote = sA.edit("personal", null, { action: "remove", kind: "instruction", name: "r1" }, sA.revision("personal"), { environmentId: "host-2" });
  assert.equal(rmRemote.restoredBundled, true);
  assert.equal(rmRemote.restoredRepo, undefined);
  rmSync(join(tmpDefaults, "rules/r1.md"));
  const sB = createLibraryStore(emptyBumpDb, { defaultsDir: tmpDefaults });
  assert.ok(sB.revision("personal") > rmRemote.revision);
});
