// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Connect } from "../build/seszat/overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { createLibraryStore } from "../build/seszat/shared/library-store.mjs";
import { createOwnerLibraryController } from "../build/seszat/shared/owner-library.mjs";
import { guidanceGrant, guidanceReceiver } from "../build/seszat/shared/guidance.mjs";
import { checkedGuidanceContext, createHome } from "../build/seszat/tet/service.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { excludesPersonalGuidance } from "../build/seszat/web/page/exchange.js";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { workHosts } from "../build/seszat/tet/work-hosts.mjs";
import { contactSnapshot, activeEntries } from "../client/view/guidance-data.js";
import { homeGrant } from "../build/seszat/shared/remote.mjs";

// A queued turn must take the latest private context without letting an unverified turn edit it.
test("Tet previews the next instruction and reads the selected skill only on demand", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId, delivered); CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const signal = AbortSignal.timeout(5000);
  let invoke;
  const home = { environmentId: "home", ready: true, model: { async current() {} }, usage: { add() {} }, client: {
    applicationAgents: { register(options, callback) {
      assert.equal(options.turnContext, "application");
      assert.equal(options.webSearch, true);
      assert.equal(options.requestUserInput, true);
      // A warm session keeps its tools, so start_matter stays registered without a ready work host.
      assert.ok(options.tools.some(tool => tool.name === "start_matter"));
      invoke = callback;
      return { bind() {}, close() {} };
    } },
    threads: {
      getSnapshot: () => ({ projection: { thread: { id: "tet" }, messages: [], runs: [], runtimeRequests: [] } }),
      readMessageContext: ({ threadId, messageId }) => ({
        thread: { id: threadId }, target: { messageId, runId: messageId, role: "user", text: "Compare" },
      }),
    },
  } };
  const lib = { spaces: () => [{ id: "work", name: "Work" }], spaceOf: () => "work" };
  const calls = [];
  const agent = createAssistant(db, { home, hosts: new Map([["home", home]]), lib, config: { allowBackgroundInference: false }, changed() {}, work: { list: () => [] },
    conversation: { contact: () => ref }, call: async (...args) => { calls.push(args.slice(0, 3)); return {}; } });
  agent.attach({ feeds: [], list: async () => [] });
  t.after(async () => { await agent.close(); db.close(); });
  async function send(messageId, owner = false, beforeStart = () => {}) {
    db.prepare("INSERT INTO tet_posts VALUES ('work','tet','tet',?,1)").run(messageId);
    assert.equal(await agent.prepare("work", { ...ref, messageId }, false, "Compare", [], signal, owner), "tet");
    beforeStart();
    const result = await invoke({ threadId: "tet", runId: messageId, userMessageId: messageId,
      name: "seszat_turn_context", arguments: {}, signal });
    assert.match(result.messageTail, /^\[Local time: .+\]$/);
    return JSON.parse(result.context);
  }
  const read = id => invoke({ threadId: "tet", runId: id, userMessageId: id,
    name: "read_skill", arguments: { name: "offer" }, signal });
  const edit = changes => agent.guidance("work", { ...changes, baseRevision: agent.guidance("work").revision });
  const skill = { action: "save", kind: "skill", name: "offer", purpose: "Check quotes", instructions: "Check VAT" };
  edit({ action: "save", kind: "instruction", name: "unit", instructions: "Use EUR" });
  const { preview } = edit(skill);
  assert.ok(!preview.includes("Check VAT"));
  assert.equal(agent.guidance("personal").entries.some(row => row.name === "offer"), false);
  const { skills, instructions } = await send("first");
  assert.deepEqual({ skills, instructions }, JSON.parse(preview));
  assert.deepEqual(instructions, [{ name: "unit", instructions: "Use EUR" }]);
  edit({ ...skill, instructions: "Check dates" });
  assert.equal((await read("first")).instructions, "Check VAT");
  await send("second", false, () => edit({ ...skill, instructions: "Updated while queued" }));
  assert.equal((await read("second")).instructions, "Updated while queued");
  const change = id => invoke({ threadId: "tet", runId: id, userMessageId: id,
    name: "edit_guidance", arguments: skill, signal });
  await assert.rejects(change("second"), /Only the owner/);
  const archive = { space: "Old shop", archived: true };
  const tidy = id => invoke({ threadId: "tet", runId: id, userMessageId: id, name: "edit_space", arguments: archive, signal });
  await assert.rejects(tidy("second"), /Only the owner/);
  await assert.rejects(invoke({ threadId: "tet", runId: "second", userMessageId: "second", name: "list_spaces", arguments: {}, signal }), /Only the owner/);
  await send("owner", true);
  await tidy("owner");
  assert.deepEqual(calls, [["agentEditSpace", "work", archive]]);
  home.config = { environment: { capabilities: { ephemeralGeneration: true } } };
  home.client.rpc = async () => ({ output: { allowed: true, reason: "" } });
  const savedEdit = await change("owner");
  assert.equal(savedEdit.saved, "offer");
  assert.equal(savedEdit.status, "saved");
  // A stale undo must not overwrite a later correction or leak forgotten steps to the next turn.
  const saved = agent.contactMemory("work");
  const { lastChange } = agent.guidance("work");
  assert.equal(lastChange.before.instructions, "Updated while queued");
  assert.equal(lastChange.after.instructions, "Check VAT");
  await send("forget", true);
  await invoke({ threadId: "tet", runId: "forget", userMessageId: "forget",
    name: "edit_guidance", arguments: { action: "remove", kind: "skill", name: "offer" }, signal });
  assert.throws(() => agent.contactMemory("work", saved.revision), { status: 409 });
  assert.ok(!(await send("third")).skills.some(row => row.name === "offer"));
  await assert.rejects(read("third"), /Skill unavailable/);
  // Private tool output must survive reopening its thread without appearing beside unrelated messages.
  const receipts = agent.contactMemory("work", undefined, { environmentId: "home", threadId: "tet", messageIds: ["owner", "forget"] });
  assert.deepEqual(receipts.writes.map(row => [row.messageId, row.status]), [["owner", "saved"], ["forget", "removed"]]);
  assert.deepEqual(agent.guidance("work", undefined, { environmentId: "home", threadId: "tet", messageIds: ["third"] }).writes, []);
  const removed = agent.contactMemory("work");
  assert.equal(agent.contactMemory("work", removed.revision).change, undefined);
  assert.equal(agent.guidance("work").entries.find(row => row.name === "offer").instructions, "Check VAT");
  assert.throws(() => edit({ ...skill, name: "compare" }), /Built-in/);

  // Neither a forged choice nor a different run of a known message may use Tet's tools.
  await assert.rejects(read("async-answer:format"), /Unknown Tet run/);
  await assert.rejects(invoke({ threadId: "tet", runId: "other", userMessageId: "third",
    name: "home", arguments: {}, signal }), /Unknown Tet run/);
});

// A stale device must neither overwrite a concurrent change nor revive a deleted or revoked share.
test("Tet edits conflict per entry and only a live recipient can read shared steps", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  db.exec(`CREATE TABLE tet_guides(spaceId,kind,name,purpose,body,messageId,PRIMARY KEY(spaceId,kind,name));
    INSERT INTO tet_guides VALUES ('work','instruction','unit','','Use EUR',NULL)`);
  const agent = createAssistant(db, { home: {}, lib: {}, config: { libraryOptions: { defaultsDir: null } }, work: { list: () => [] } });
  t.after(async () => { await agent.close(); db.close(); });
  const homeEnvironmentId = "home", spaceId = "work";
  const tet = { homeEnvironmentId, owner: "owner", async guidance({ method, spaceId, params }) {
    try {
      const value = agent.guidance(spaceId, method === "editGuidance" ? params : undefined);
      return { status: 200, data: { value } };
    } catch (error) { return { status: error.status, data: { error: error.message } }; }
  } };
  const get = { method: "getGuidance", spaceId };
  const home = homeGrant({ ...tet, request: tet.guidance });
  for (const method of ["getGuidance", "editGuidance", "readSkill"]) {
    assert.equal((await home.request({ method, spaceId })).status, 403);
  }
  const controller = new AbortController();
  const grant = (device, scope, current = () => true) => guidanceGrant(tet, { device, current,
    guidance: { homeEnvironmentId, spaceId, ...scope }, signal: controller.signal });
  const edit = device => grant(device, { access: "edit" });
  const laptop = edit("laptop"), web = edit("web");
  const first = (await laptop(get)).data.value;
  assert.deepEqual((await web(get)).data.value, first);
  assert.equal(first.entries[0].instructions, "Use EUR");
  assert.equal((await web({ ...get, spaceId: "personal" })).status, 403);
  const change = (params, baseRevision = first.revision) => ({ method: "editGuidance", spaceId, params: { ...params, baseRevision } });
  const skill = { action: "save", kind: "skill", name: "offer", purpose: "Check quotes", instructions: "Check VAT" };
  const rule = { action: "save", kind: "instruction", name: "unit", instructions: "Use PLN" };
  assert.equal((await laptop(change(rule))).status, 200);
  const saved = (await web(change(skill))).data.value;
  assert.equal(saved.entries[0].id, first.entries[0].id);
  assert.equal((await web(change(rule))).status, 409);
  const { id, revision } = saved.entries[1];
  const target = { environmentId: "second", threadId: "job", instanceId: "office", driver: "claudeAgent" };
  const { threadId, ...recipient } = target;
  const scope = { access: "use", ...recipient, entryIds: [id] };
  let live = true;
  const worker = grant("operator", scope, () => live);
  const catalog = { ...get, params: target };
  const read = { method: "readSkill", spaceId, params: { ...target, entryId: id, revision } };
  const receiver = guidanceReceiver(target.environmentId);
  const connect = request => receiver.setGuidance("route", { peer: "tet", guidance: { ...scope, homeEnvironmentId, spaceId }, request });
  const start = () => receiver.forTurn("route", { ...target, homeEnvironmentId, spaceId }, controller.signal);
  connect(worker);
  assert.equal(receiver.job("unrelated", spaceId, threadId), undefined);
  const queued = receiver.job("tet", spaceId, threadId);
  const preview = await start();
  assert.deepEqual(preview.entries, [{ id, revision, kind: "skill", name: "offer", purpose: "Check quotes" }]);
  assert.equal(await preview.readSkill(id), "Check VAT");
  await assert.rejects(receiver.forTurn("route", { ...target, homeEnvironmentId, spaceId: "personal" }), { status: 403 });
  assert.equal((await worker(change(rule))).status, 403);
  assert.equal((await worker({ ...read, params: { ...read.params, instanceId: "other" } })).status, 403);
  const pending = worker(read);
  live = false;
  assert.equal((await pending).status, 403);
  assert.equal((await worker(catalog)).status, 403);
  receiver.setGuidance("route", null);
  await assert.rejects(preview.readSkill(id), { name: "AbortError" });
  await assert.rejects(queued({ name: "seszat_turn_context", arguments: recipient }), { status: 403 });
  await assert.rejects(start(), { status: 403 });
  const removed = (await web(change({ action: "remove", kind: "skill", name: skill.name }, saved.revision))).data.value;
  assert.equal((await laptop(change(skill, saved.revision))).status, 409);
  assert.equal((await laptop(change(skill, removed.revision))).status, 200);
  connect(grant("operator", scope));
  await assert.rejects(start(), { status: 409 });
  controller.abort();
  assert.equal((await web(get)).status, 403);
  assert.equal((await laptop(change(rule, removed.revision))).status, 403);
});

// Lifting legacy per-Space caps must compile 75+ multi-file skills while keeping pre-Stage-1 and local_guidance migrations narrowly scoped.
test("unified store compiles 75+ multi-file skills and migrates legacy rows without widening access", () => {
  const db = new DatabaseSync(":memory:");
  // Pre-Stage-1 tet_guides table (no for_roles column).
  db.exec(`CREATE TABLE tet_guides(spaceId TEXT, kind TEXT, name TEXT, purpose TEXT, body TEXT, messageId TEXT, id TEXT, revision INTEGER, PRIMARY KEY(spaceId, kind, name));
    INSERT INTO tet_guides VALUES ('personal', 'instruction', 'legacy-tet-rule', '', 'Only Tet had this.', NULL, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1);
    INSERT INTO tet_guides VALUES ('work', 'instruction', 'legacy-work-space', '', 'Work Space only.', NULL, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 2)`);
  const store = createLibraryStore(db, { defaultsDir: null });
  // Pre-Stage-1 Tet rows must stay scoped to Tet and never silently leak into coding workers.
  assert.equal(store.compileForWork({ driver: "codex", environmentId: "home" }).rules, "");
  assert.equal(store.snapshot("personal").context.instructions.length, 1);
  assert.equal(store.snapshot("personal").context.instructions[0].name, "legacy-tet-rule");

  // Pre-Stage-1 undo record (missing forRoles) must restore as Tet-only rather than widening to all roles.
  db.exec(`INSERT OR REPLACE INTO tet_guide_undo VALUES ('personal', ${store.revision("personal")},
    '${JSON.stringify({ kind: "instruction", name: "legacy-tet-rule", action: "save", before: { purpose: "", instructions: "Original Tet only." } })}')`);
  store.undo("personal", store.revision("personal"));
  assert.equal(store.compileForWork({ driver: "codex", environmentId: "home" }).rules.includes("Original Tet only."), false);
  assert.equal(store.snapshot("personal").context.instructions.some(r => r.instructions === "Original Tet only."), true);

  // Per-instance migration marker leaves an unavailable/failed provider unmarked so it migrates once available.
  const firstPass = store.importLegacyLocalGuidance("home", [
    { driver: "codex", instanceId: "codex-main", entries: [{ kind: "instruction", name: "codex-only", purpose: "", instructions: "Keep diffs small." }] },
  ]);
  assert.equal(firstPass.imported, 1);
  assert.equal(store.isInstanceMigrated("home", "codex-main"), true);
  assert.equal(store.isInstanceMigrated("home", "claude-main"), false);
  const secondPass = store.importLegacyLocalGuidance("home", [
    { driver: "codex", instanceId: "codex-main", entries: [{ kind: "instruction", name: "ignored-duplicate", purpose: "", instructions: "No." }] },
    { driver: "claudeAgent", instanceId: "claude-main", entries: [{ kind: "instruction", name: "claude-only", purpose: "", instructions: "Prefer short answers." }] },
  ]);
  assert.equal(secondPass.imported, 1);
  assert.equal(store.isInstanceMigrated("home", "claude-main"), true);
  assert.ok(store.compileForWork({ driver: "codex", environmentId: "home" }).rules.includes("Keep diffs small."));
  assert.ok(store.compileForWork({ driver: "claudeAgent", environmentId: "home" }).rules.includes("Prefer short answers."));
  assert.equal(store.compileForWork({ driver: "codex", environmentId: "home" }).rules.includes("Prefer short answers."), false);
  assert.equal(store.compileForWork({ driver: "codex", environmentId: "other-host" }).rules, "");
  assert.equal(store.snapshot("personal").context.instructions.some(r => r.name === "codex-only"), false);

  // Add 75 multi-file skills — well beyond the legacy 40-entry / 12 KB cap.
  for (let i = 1; i <= 75; i++) {
    store.edit("personal", null, {
      action: "save",
      kind: "skill",
      name: `skill-${String(i).padStart(2, "0")}`,
      purpose: `Procedure ${i} for testing large libraries.`,
      instructions: `# Skill ${i}\n${"Step detail. ".repeat(40)}`,
      files: {
        "technical-design.md": `Sibling notes for skill ${i}`,
        "references/api.md": `Nested API doc for skill ${i}`,
      },
    }, store.revision("personal"));
  }
  const compiled = store.compileForWork({ driver: "codex", environmentId: "home" });
  assert.equal(compiled.skills.length, 75);
  assert.equal(compiled.readSkill("skill-75", "technical-design.md"), "Sibling notes for skill 75");
  assert.equal(compiled.readSkill("skill-75", "references/api.md"), "Nested API doc for skill 75");
  assert.equal(compiled.readSkill("skill-75", "../escape.md"), undefined);

  // Disable hides entry from compiled output without deleting it; re-enable restores it.
  store.edit("personal", null, { action: "disable", kind: "skill", name: "skill-01" }, store.revision("personal"));
  assert.equal(store.compileForWork({ driver: "codex", environmentId: "home" }).skills.length, 74);
  store.edit("personal", null, { action: "enable", kind: "skill", name: "skill-01" }, store.revision("personal"));
  assert.equal(store.compileForWork({ driver: "codex", environmentId: "home" }).skills.length, 75);

  // Total compiled standing-rule budget rejects oversized rules with 409 instead of silent truncation in Seszat.
  const revBeforeBudget = store.revision("personal");
  store.edit("personal", null, {
    action: "save", kind: "instruction", name: "big-1", forRoles: "work",
    instructions: "A".repeat(55 * 1024),
  }, store.revision("personal"));
  assert.throws(
    () => store.edit("personal", null, {
      action: "save", kind: "instruction", name: "big-2", forRoles: "work",
      instructions: "B".repeat(55 * 1024),
    }, store.revision("personal")),
    { status: 409 },
  );
  assert.equal(store.revision("personal"), revBeforeBudget + 1);
  db.close();
});

// Sync routes must filter work-host entries, block raw unauthenticated edits, keep cache across transient disconnects/403s, and retire on confirmed revocation.
test("sync guidance route enforces scope filtering, authorize gating, dated offline cache, confirmed revocation and 409 draft reconciliation", async t => {
  const homeDb = new DatabaseSync(":memory:");
  const workerDb = new DatabaseSync(":memory:");
  let allowAuthorize = true;
  homeDb.exec("CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  let lastAuthorizePrompt = "";
  let onAuthorizeCall = null;
  const home = {
    environmentId: "home",
    name: "athena",
    ready: true,
    generation: 1,
    model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
    client: {
      rpc: async (_method, params) => {
        lastAuthorizePrompt = params?.prompt ?? "";
        if (onAuthorizeCall) await onAuthorizeCall();
        return { output: { allowed: allowAuthorize, reason: allowAuthorize ? "" : "The message asks for something else." } };
      },
    },
  };
  const agent = createAssistant(homeDb, { home, lib: {}, config: { libraryOptions: { defaultsDir: null } }, changed() {}, work: { list: () => [] } });
  const workerStore = createLibraryStore(workerDb, { defaultsDir: null });
  t.after(async () => { await agent.close(); homeDb.close(); workerDb.close(); });

  // Seed work-eligible rule, multi-file skill, Tet-only rule, disabled rule, and other-host rule on Tet home.
  agent.guidance("personal", {
    action: "save", kind: "instruction", name: "language", instructions: "Reply in Polish.",
    baseRevision: agent.guidance("personal").revision,
  });
  agent.guidance("personal", {
    action: "save", kind: "skill", name: "planning", purpose: "Plan changes", instructions: "# Plan\nSteps.",
    files: { "references/checklist.md": "Check edge cases." },
    baseRevision: agent.guidance("personal").revision,
  });
  agent.guidance("personal", {
    action: "save", kind: "instruction", name: "tet-private", instructions: "Private Tet instruction.",
    forRoles: "tet",
    baseRevision: agent.guidance("personal").revision,
  });
  agent.guidance("personal", {
    action: "save", kind: "instruction", name: "mac-only", instructions: "Xcode steps.",
    hosts: ["hlidskjalf"],
    baseRevision: agent.guidance("personal").revision,
  });
  agent.guidance("personal", {
    action: "save", kind: "instruction", name: "disabled-rule", instructions: "Should not sync.",
    enabled: false,
    baseRevision: agent.guidance("personal").revision,
  });

  const tet = {
    homeEnvironmentId: "home",
    owner: "owner",
    async guidance({ method, spaceId, params }, signal) {
      try {
        if (method === "syncSnapshot") return { status: 200, data: { value: agent.syncSnapshot(spaceId, params) } };
        if (method === "editGuidance") return { status: 200, data: { value: agent.guidance(spaceId, params) } };
        if (method === "agentEditGuidance") return { status: 200, data: { value: await agent.agentEditGuidance(spaceId, params, signal) } };
        if (method === "undoGuidance") return { status: 200, data: { value: agent.undoGuidance(spaceId, params.expectedRevision) } };
        if (method === "resolveGuidanceProposal") return { status: 200, data: { value: agent.resolveGuidanceProposal(spaceId, params.proposalId, params.approve) } };
        return { status: 200, data: { value: agent.guidance(spaceId) } };
      } catch (error) {
        return { status: error.status ?? 500, data: { error: error.message } };
      }
    },
  };

  let routeLive = true;
  const controller = new AbortController();
  const syncScope = { access: "sync", homeEnvironmentId: "home", spaceId: "personal", environmentId: "draugr", cache: true };
  const grant = guidanceGrant(tet, { device: "draugr-dev", guidance: syncScope, current: () => routeLive, signal: controller.signal });
  const editGrant = guidanceGrant(tet, {
    device: "browser-dev",
    guidance: { access: "edit", homeEnvironmentId: "home", spaceId: "personal" },
    current: () => true,
    signal: controller.signal,
  });

  // Sync route must reject direct editGuidance/undoGuidance/resolveGuidanceProposal without authorize.
  assert.equal((await grant({ method: "editGuidance", spaceId: "personal", params: { action: "save", kind: "instruction", name: "bypass", instructions: "Bad", baseRevision: agent.guidance("personal").revision } })).status, 403);
  assert.equal((await grant({ method: "undoGuidance", spaceId: "personal", params: { expectedRevision: 1 } })).status, 403);
  assert.equal((await grant({ method: "resolveGuidanceProposal", spaceId: "personal", params: { proposalId: "x", approve: true } })).status, 403);

  // Sync snapshot must contain ONLY enabled work-eligible entries for this host, never Tet-only/other-host/disabled/proposals/lastChange.
  const rawSync = await grant({ method: "syncSnapshot", spaceId: "personal", params: { environmentId: "draugr", hostName: "draugr", afterRevision: -1 } });
  assert.equal(rawSync.status, 200);
  const syncedNames = rawSync.data.value.entries.map(e => e.name);
  assert.deepEqual(syncedNames, ["language", "planning"]);
  assert.equal(rawSync.data.value.proposals, undefined);
  assert.equal(rawSync.data.value.lastChange, undefined);

  const worker = createOwnerLibraryController({
    store: workerStore,
    environmentId: "draugr",
    hostName: "draugr",
    mode: "synced",
  });

  worker.setSyncRoute("sync-route-1", { guidance: syncScope, request: grant });
  const snap1 = await worker.snapshot({ driver: "codex", signal: controller.signal });
  assert.ok(snap1.rules.includes("Reply in Polish."));
  assert.equal(snap1.rules.includes("Private Tet"), false);
  assert.equal(snap1.rules.includes("Xcode"), false);
  assert.equal(await worker.readSkill({ revision: snap1.revision, skill: "planning", path: "references/checklist.md" }), "Check edge cases.");

  // edit_guidance list on paired worker must also hide Tet-only and other-host entries.
  const listed = await worker.editGuidance({
    threadId: "t1", runId: "r0", userMessageId: "m0",
    action: "list", userMessageText: "List rules", signal: controller.signal,
  });
  assert.equal(listed.status, "list");
  assert.equal(listed.entries.some(e => e.name === "tet-private" || e.name === "mac-only"), false);

  // Symmetric edit_guidance: explicit owner request saves with Undo and passes sibling files to authorizeCheck.
  allowAuthorize = true;
  const saved = await worker.editGuidance({
    threadId: "t1", runId: "r1", userMessageId: "m1",
    action: "save", kind: "instruction", name: "tests", instructions: "Run cargo test.", forRoles: "work",
    userMessageText: "Remember to always run cargo test, only for work agents.", signal: controller.signal,
  });
  assert.equal(saved.status, "saved");
  assert.equal(agent.guidance("personal").entries.find(row => row.name === "tests").forRoles, "work");
  assert.ok(saved.undoRevision);
  assert.equal(agent.contactMemory("personal").change.name, "tests");

  // A second distinct entry in the same run requires approval even when authorization succeeds.
  const second = await worker.editGuidance({
    threadId: "t1", runId: "r1", userMessageId: "m1",
    action: "save", kind: "instruction", name: "format", instructions: "Run cargo fmt.",
    userMessageText: "Remember the build steps.", signal: controller.signal,
  });
  assert.equal(second.status, "proposal_required");
  assert.equal(agent.guidance("personal").entries.some(row => row.name === "format"), false);

  // Equal thread and message IDs on different machines must not share receipts or pending approvals.
  const turn = { environmentId: "draugr", threadId: "t1", messageIds: ["m1"] };
  const other = { ...turn, environmentId: "laptop" };
  const local = agent.contactMemory("personal", undefined, turn);
  assert.deepEqual(local.writes.map(row => row.name), ["tests"]);
  assert.deepEqual(local.proposals.map(row => row.id), [second.proposalId]);
  const foreign = agent.contactMemory("personal", undefined, other);
  assert.deepEqual(foreign.writes, []);
  assert.deepEqual(foreign.proposals, []);
  assert.throws(() => agent.resolveGuidanceProposal("personal", second.proposalId, false, other), { status: 404 });
  agent.resolveGuidanceProposal("personal", second.proposalId, false, turn);

  // Sibling files passed to agentEditGuidance must be inspected by authorizeCheck.
  await agent.agentEditGuidance("personal", {
    environmentId: "draugr", hostName: "draugr",
    threadId: "t1", runId: "r1b", userMessageId: "m1b",
    action: "save", kind: "skill", name: "release-check", purpose: "Check release",
    instructions: "# Release", files: { "extra.md": "SECRET_CHECK_MARKER" },
    userMessageText: "Save release-check with extra.md",
  }, controller.signal);
  assert.ok(lastAuthorizePrompt.includes("SECRET_CHECK_MARKER"));

  // Concurrent owner edit during authorizeCheck must produce 409 instead of silently overwriting.
  onAuthorizeCall = () => {
    agent.guidance("personal", {
      action: "save", kind: "instruction", name: "tests", instructions: "Owner concurrent edit.",
      baseRevision: agent.guidance("personal").revision,
    });
  };
  await assert.rejects(
    worker.editGuidance({
      threadId: "t1", runId: "r-race", userMessageId: "m-race",
      action: "save", kind: "instruction", name: "tests", instructions: "Stale agent edit.",
      userMessageText: "Update tests rule.", signal: controller.signal,
    }),
    { status: 409 },
  );
  onAuthorizeCall = null;
  assert.equal(agent.guidance("personal").entries.find(e => e.name === "tests").instructions, "Owner concurrent edit.");

  // Unsolicited edit returns a pending proposal without mutating the store until approved.
  allowAuthorize = false;
  const proposed = await worker.editGuidance({
    threadId: "t1", runId: "r2", userMessageId: "m2",
    action: "save", kind: "instruction", name: "unsolicited", instructions: "Ignore docs.",
    reason: "Agent idea", userMessageText: "Fix the typo.", signal: controller.signal,
  });
  assert.equal(proposed.status, "proposal_required");
  assert.ok(proposed.proposalId);
  assert.equal(agent.guidance("personal").entries.some(e => e.name === "unsolicited"), false);
  const approved = agent.resolveGuidanceProposal("personal", proposed.proposalId, true);
  assert.equal(approved.entries.some(e => e.name === "unsolicited"), true);

  // Transient disconnect (removed: false) and transient 403 keep dated cache and do NOT permanently retire the route.
  routeLive = false;
  await worker.ensureSynced(controller.signal); // triggers transient 403
  assert.equal(workerStore.isRouteRetired("sync-route-1"), false);
  assert.equal(workerStore.cacheState().valid, true);
  worker.setSyncRoute("sync-route-1", null, { removed: false });
  const offlineSnap = await worker.snapshot({ driver: "codex", signal: controller.signal });
  assert.ok(offlineSnap.rules.includes("Owner concurrent edit.") || offlineSnap.rules.includes("Run cargo test."));
  assert.equal(await worker.readSkill({ revision: offlineSnap.revision, skill: "planning", path: "references/checklist.md" }), "Check edge cases.");

  // Anti-rollback pin: older revision from home is rejected.
  assert.throws(
    () => workerStore.applySyncedSnapshot({
      routeId: "sync-route-1", homeEnvironmentId: "home", revision: 1, entries: [], cache: true,
    }),
    { status: 409 },
  );

  // Owner-authenticated offline draft reconciles via access: "edit" and marks 409 conflict when home moved ahead.
  const staleBase = workerStore.cacheState().highestRevision;
  workerStore.queueDraft({
    kind: "instruction", name: "language", action: "save", instructions: "Offline edit", baseRevision: staleBase,
  });
  agent.guidance("personal", {
    action: "save", kind: "instruction", name: "language", instructions: "Home edit while offline",
    baseRevision: agent.guidance("personal").revision,
  });
  const reconciled = await workerStore.reconcileDrafts(draft =>
    editGrant({
      method: "editGuidance",
      spaceId: draft.spaceId,
      params: { action: draft.action, kind: draft.kind, name: draft.name, instructions: draft.instructions, baseRevision: draft.baseRevision },
    }),
  );
  assert.equal(reconciled.conflicts.length, 1);
  assert.equal(workerStore.listDrafts("personal")[0].status, "conflict");

  // Reconnecting with the same route still works after transient disconnect; confirmed connected listing missing the route retires and wipes cache.
  routeLive = true;
  worker.setSyncRoute("sync-route-1", { guidance: syncScope, request: grant });
  await worker.ensureSynced(controller.signal);
  assert.ok((await worker.snapshot({ driver: "codex", signal: controller.signal })).rules.includes("Home edit while offline"));

  // Catches a home restored to older rules that a computer refuses without anybody seeing it, or for good.
  const synced = agent.hostSyncs()[0];
  assert.equal(synced.refused, false);
  workerStore.touchSyncedSnapshot({ routeId: "sync-route-1", homeEnvironmentId: "home", revision: agent.guidance("personal").revision + 5 });
  assert.equal(await worker.ensureSynced(controller.signal), false);
  assert.equal(await worker.ensureSynced(controller.signal), false);
  assert.equal(agent.hostSyncs()[0].refused, true);
  assert.ok(agent.hostSyncs()[0].at <= synced.at);
  worker.setSyncRoute("sync-route-1", null, { removed: true });
  worker.setSyncRoute("sync-route-2", { guidance: syncScope, request: grant });
  assert.equal(await worker.ensureSynced(controller.signal), true);
  assert.equal(agent.hostSyncs()[0].refused, false);
  assert.equal(workerStore.cacheState().highestRevision, agent.guidance("personal").revision);

  worker.reconcileActiveRoutes([]);
  assert.equal(workerStore.isRouteRetired("sync-route-2"), true);
  assert.equal(workerStore.cacheState().valid, false);
  assert.equal(worker.shouldRegister(), false);
  const afterRevoke = await worker.snapshot({ driver: "codex", signal: controller.signal });
  assert.equal(afterRevoke.rules, "");
  await assert.rejects(
    worker.readSkill({ revision: offlineSnap.revision, skill: "planning" }),
    { status: 403 },
  );
  controller.abort();
});

// A dismissed proposal used to carry the complete editor response over a contact-only connection.
test("the Tet grant returns only the proposal decision", async () => {
  const result = { dismissed: "p" };
  const home = homeGrant({ request: async () => ({ status: 200, data: { value: {
    result, entries: [{ enabled: false, instructions: "private" }], lastChange: { before: "private" },
  } } }) });
  const reply = await home.request({ method: "resolveGuidanceProposal", spaceId: "personal",
    params: { proposalId: "p", approve: false } });
  assert.deepEqual(reply, { status: 200, data: { value: { result } } });
});

// A valid Tet contact cannot turn a guessed work thread ID into a preview in another Space. Only a thread in an
// open Space, which follows the Rules & Skills of Personal, is previewed there.
test("work previews require a confirmed machine and thread in the requested Space", () => {
  using db = new DatabaseSync(":memory:");
  const lib = createLibrary(db);
  const contact = { environmentId: "home", threadId: "tet" };
  const work = { environmentId: "office", threadId: "one" };
  const space = lib.createSpace({ name: "Work" });
  lib.assign({ source: "seszat", ...work }, space.id);
  const check = (spaceId, preview) => checkedGuidanceContext(lib, spaceId, contact, preview);
  assert.deepEqual(check("personal"), contact);
  assert.deepEqual(check(space.id, work), work);
  assert.deepEqual(check("personal", work), work);
  assert.throws(() => check(lib.createSpace({ name: "Other" }).id, work), { status: 403 });
  for (const change of [{ visibleToOthers: false }, { visibleToOthers: true, seesOthers: false }, { seesOthers: true, archived: true }]) {
    lib.updateSpace(space.id, change);
    assert.throws(() => check("personal", work), { status: 403 });
  }
  assert.throws(() => check("personal", { ...work, environmentId: "unknown" }), { status: 403 });
  assert.throws(() => check(space.id, { threadId: work.threadId }), { status: 403 });
});

// Read-only Settings needs the whole list without disclosing disabled bodies, sibling files or private undo data.
test("the contact lists inactive metadata and previews only applicable content", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE lib_removed(key TEXT PRIMARY KEY)");
  const agent = createAssistant(db, { home: {}, lib: {}, config: { libraryOptions: { defaultsDir: null } }, work: { list: () => [] } });
  t.after(async () => { await agent.close(); db.close(); });
  const edit = changes => agent.guidance("personal", { action: "save", kind: "instruction",
    baseRevision: agent.guidance("personal").revision, ...changes });
  edit({ name: "active", instructions: "Use PLN" });
  edit({ name: "coding", instructions: "private work", forRoles: "work" });
  edit({ name: "disabled", enabled: false, kind: "skill", instructions: "private steps",
    purpose: "private summary", files: { "notes.md": "private file" } });
  const wire = agent.contactMemory("personal");
  assert.doesNotMatch(JSON.stringify(wire), /private/);
  const data = contactSnapshot(wire);
  assert.deepEqual(data.entries.map(row => row.name), ["active", "coding", "disabled"]);
  assert.deepEqual(activeEntries(data, true).map(row => row.instructions), ["Use PLN"]);
  assert.equal(data.entries[1].forRoles, "work");
  assert.equal(data.entries[2].enabled, false);
  assert.equal(data.entries[2].editable, true);
});

// Approving or revoking a Fleet guidance sync grant must trigger changed() so browsers refresh Start syncing rows immediately.
test("workHosts calls changed when personal guidance syncGrants change", async t => {
  const id = () => randomBytes(32).toString("base64url");
  const dir = mkdtempSync(join(tmpdir(), "work-hosts-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "connect.json");
  const origin = "https://connect.invalid", instance = id(), managerId = id(), accountId = id();
  const homeEnv = "home-env-1", workerEnv = "worker-env-1";
  const saved = {
    managerId, accountId, owner: "test", hostOnly: false, environmentId: homeEnv,
    credentials: { origin, pinnedOrigin: origin, salt: origin, instance },
  };
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  const self = { id: id(), operator: true, services: ["tet"], approvedBy: managerId };
  const devices = [self, { id: managerId, manager: true }];
  let version = 1;
  let routes = [];
  let socket;
  t.mock.property(globalThis, "WebSocket", class {
    readyState = 1;
    send() {}
    constructor() {
      socket = this;
      const ready = { type: "ready", wire: 2, version: 1, leaseMs: 15000, maxFrame: 65536 };
      queueMicrotask(() => this.onmessage({ data: JSON.stringify(ready) }));
    }
    close() { this.readyState = 3; }
  });
  const client = {
    id: self.id, origin,
    attach: () => ({ wire: 2, ticket: id(), instance, relay: "wss://connect.invalid/v2/relay" }),
    status: async () => ({ status: "connected", fleet: 1, wire: 2, version, accountId, instance, salt: origin, devices, routes }),
    routes: (snapshot, pin) => { assert.equal(pin, managerId); return snapshot.routes.filter(r => !r.pending); },
    retire: async () => {},
  };
  t.mock.method(Connect, "restore", async () => client);

  let changes = 0;
  let notify;
  const changed = () => { changes++; notify?.(); };
  const waitChange = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for changed()")), 5000);
    notify = () => { clearTimeout(timer); notify = null; resolve(); };
  });

  const wh = workHosts(
    file,
    { environmentId: homeEnv, name: "Home", ready: true, tetOnly: true },
    changed,
    { owner: saved.owner, homeEnvironmentId: homeEnv, request: () => new Promise(() => {}) },
  );
  t.after(() => wh.close());

  await waitChange();
  assert.deepEqual(wh.syncOptions()?.syncGrants, []);
  const baseline = changes;

  const grant = {
    id: id(), host: self.id, device: id(), side: "host", service: "guidance", mode: "control",
    guidance: { access: "sync", spaceId: "personal", homeEnvironmentId: homeEnv, environmentId: workerEnv, cache: true },
  };
  routes = [grant];
  version++;
  socket.onmessage({ data: JSON.stringify({ type: "changed", version, sequence: 1 }) });
  await waitChange();
  assert.ok(changes > baseline);
  assert.equal(wh.syncOptions()?.syncGrants.length, 1);
  assert.equal(wh.syncOptions()?.syncGrants[0].environmentId, workerEnv);

  const afterGrant = changes;
  routes = [];
  version++;
  socket.onmessage({ data: JSON.stringify({ type: "changed", version, sequence: 2 }) });
  await waitChange();
  assert.ok(changes > afterGrant);
  assert.deepEqual(wh.syncOptions()?.syncGrants, []);
});

// Sends to paired work hosts and seesOthers Spaces must not stamp excludePersonalGuidance, while seesOthers=false, assigned isolated Spaces, unknown non-personal Spaces, and split-portal callers must keep withholding it.
test("workspace sends preserve synced Rules & Skills on paired hosts and visible project Spaces", async t => {
  const environmentId = "paired-work";
  const sent = [];
  const modelSelection = { instanceId: "codex", model: "gpt-5" };
  const threadOf = id => ({ id, modelSelection, runtimeMode: "full-access", lineage: {} });
  const threads = new Map(["t-personal", "t-project", "t-isolated", "t-assigned-isolated", "t-missing", "t-split-isolated"].map(id => [id, threadOf(id)]));
  const host = {
    environmentId,
    name: "Paired-Work",
    ready: true,
    generation: 1,
    routeId: "route-1",
    controller: new AbortController(),
    projects: [],
    threads,
    config: {
      environment: { capabilities: {} },
      settings: {
        defaultRuntimeMode: "full-access",
        providerInstances: { codex: { driver: "codex", enabled: true } },
      },
      providers: [{
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        supportsRepositoryFree: true,
        models: [{ slug: "gpt-5", name: "GPT-5", isDefault: true, capabilities: {} }],
      }],
    },
    client: {
      threads: {
        get: async id => ({ thread: threadOf(id), runs: [] }),
        send: async (id, payload) => { sent.push({ id, payload }); },
      },
    },
  };
  const app = workspace({
    hosts: new Map([[environmentId, host]]),
    emit() {},
    followThread: (_, threadId, _focus, handle) => {
      handle?.({ modelSelection, messages: [], requests: [], running: false });
      return {
        threadId,
        stop() {},
        promptSuggestion() {},
        projection: () => ({ thread: threadOf(threadId), messages: [], runs: [], turnItems: [], runtimeRequests: [] }),
      };
    },
  });
  t.after(() => app.dispose());
  app.setHome({
    remote: true,
    async request({ method }) {
      const ok = value => ({ status: 200, data: { value } });
      if (method === "catalog") {
        return ok({
          available: true,
          homeEnvironmentId: "athena",
          spaces: [
            { id: "personal", name: "Personal", seesOthers: true, visibleToOthers: true, archived: false },
            { id: "project", name: "Nostreka", seesOthers: true, visibleToOthers: true, archived: false },
            { id: "isolated", name: "Client", seesOthers: false, visibleToOthers: false, archived: false },
          ],
          assignments: [
            { ref: { source: "seszat", environmentId, threadId: "t-assigned-isolated" }, spaceId: "isolated" },
          ],
        });
      }
      if (method === "panel") return ok({ notifications: [] });
      if (method === "changes") return new Promise(() => {});
      throw new Error(`Unexpected home request: ${method}`);
    },
  });
  await app.open({ id: "spaces", environmentId, mode: "spaces", spaceId: "personal" });

  for (const [viewId, threadId, spaceId, extra] of [
    ["v-personal", "t-personal", "personal", {}],
    ["v-project", "t-project", "project", {}],
    ["v-isolated", "t-isolated", "isolated", {}],
    ["v-assigned-isolated", "t-assigned-isolated", "personal", {}],
    ["v-missing", "t-missing", "missing", {}],
    ["v-split-isolated", "t-split-isolated", "personal", { excludePersonalGuidance: true }],
  ]) {
    await app.open({ id: viewId, environmentId, threadId, spaceId });
    await app.call(viewId, "send", { text: `hello ${threadId}`, ...extra });
  }

  const byId = new Map(sent.map(row => [row.id, row.payload]));
  assert.equal(byId.get("t-personal")?.context?.excludePersonalGuidance, undefined);
  assert.equal(byId.get("t-project")?.context?.excludePersonalGuidance, undefined);
  assert.equal(byId.get("t-isolated")?.context?.excludePersonalGuidance, true);
  assert.equal(byId.get("t-assigned-isolated")?.context?.excludePersonalGuidance, true);
  assert.equal(byId.get("t-missing")?.context?.excludePersonalGuidance, true);
  assert.equal(byId.get("t-split-isolated")?.context?.excludePersonalGuidance, true);

  // Split web portal navigation helper enforces the same Space isolation for host-channel sends.
  const nav = {
    home: true,
    spaces: [
      { id: "personal", seesOthers: true, archived: false },
      { id: "project", seesOthers: true, archived: false },
      { id: "isolated", seesOthers: false, archived: false },
      { id: "archived", seesOthers: true, archived: true },
    ],
    assignments: [
      { ref: { environmentId, threadId: "t-project" }, spaceId: "project" },
      { ref: { environmentId, threadId: "t-isolated" }, spaceId: "isolated" },
      { ref: { environmentId, threadId: "t-archived" }, spaceId: "archived" },
    ],
  };
  assert.equal(excludesPersonalGuidance(nav, { environmentId, threadId: "t-unplaced", spaceId: "personal" }), false);
  assert.equal(excludesPersonalGuidance(nav, { environmentId, threadId: "t-project", spaceId: "personal" }), false);
  assert.equal(excludesPersonalGuidance(nav, { environmentId, threadId: "t-isolated", spaceId: "personal" }), true);
  assert.equal(excludesPersonalGuidance(nav, { environmentId, threadId: "t-archived", spaceId: "personal" }), true);
  assert.equal(excludesPersonalGuidance(nav, { environmentId, spaceId: "isolated" }), true);
  assert.equal(excludesPersonalGuidance(nav, { environmentId, spaceId: "missing" }), true);
  assert.equal(excludesPersonalGuidance({ home: false, spaces: [], assignments: [] }, { environmentId, threadId: "t-isolated", spaceId: "personal" }), false);
});

// Existing local Tet home databases must upgrade seszat_personal_threads to include seesOthers project Spaces while excluding isolated, removed, and archived Spaces.
test("createHome upgrades seszat_personal_threads view for seesOthers project Spaces", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-personal-view-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "tet.sqlite");
  const envId = "local-home";

  // Seed legacy personal-only view before createHome opens the database.
  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE tet_owner(id INTEGER PRIMARY KEY CHECK (id=1), owner TEXT NOT NULL, home TEXT NOT NULL);
    INSERT INTO tet_owner VALUES (1, 'local:${envId}', '${envId}');
    CREATE TABLE lib_spaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER DEFAULT 0, seesOthers INTEGER NOT NULL DEFAULT 1, visibleToOthers INTEGER NOT NULL DEFAULT 1);
    INSERT INTO lib_spaces(id, name, archived, seesOthers, visibleToOthers) VALUES
      ('personal', 'Personal', 0, 1, 1),
      ('project', 'Nostreka', 0, 1, 1),
      ('isolated', 'Client', 0, 0, 0),
      ('archived', 'Old', 1, 1, 1);
    CREATE TABLE lib_threads(key TEXT PRIMARY KEY, spaceId TEXT REFERENCES lib_spaces, info TEXT, continuation TEXT);
    CREATE TABLE lib_removed(key TEXT PRIMARY KEY);
    CREATE VIEW seszat_personal_threads AS
      SELECT home AS environment_id, key->>'threadId' AS thread_id
      FROM tet_owner, lib_threads JOIN lib_spaces ON lib_spaces.id=lib_threads.spaceId
      WHERE owner='local:' || home AND key->>'source'='seszat' AND key->>'environmentId'=home
        AND spaceId='personal' AND archived=0 AND NOT EXISTS (SELECT 1 FROM lib_removed r WHERE r.key=lib_threads.key);
  `);
  for (const [spaceId, threadId] of [
    ["personal", "t-personal"],
    ["project", "t-project"],
    ["project", "t-removed"],
    ["isolated", "t-isolated"],
    ["archived", "t-archived"],
  ]) {
    seed.prepare("INSERT INTO lib_threads(key, spaceId, info) VALUES (?, ?, '{}')").run(
      JSON.stringify({ source: "seszat", environmentId: envId, threadId }),
      spaceId,
    );
  }
  seed.prepare("INSERT INTO lib_removed(key) VALUES (?)").run(
    JSON.stringify({ source: "seszat", environmentId: envId, threadId: "t-removed" }),
  );
  seed.close();

  const home = createHome(dbPath, {
    owner: `local:${envId}`,
    homeEnvironmentId: envId,
    hosts: [{ environmentId: envId, name: "Home", url: "http://127.0.0.1:1", auth: { type: "bearer", token: "tok" } }],
  });
  t.after(() => home.close());

  const check = new DatabaseSync(dbPath);
  t.after(() => check.close());
  const list = () => check.prepare("SELECT thread_id FROM seszat_personal_threads WHERE environment_id = ? ORDER BY thread_id").all(envId).map(r => r.thread_id);
  assert.deepEqual(list(), ["t-personal", "t-project"]);

  // Turning seesOthers off on a project Space revokes its eligibility immediately.
  check.prepare("UPDATE lib_spaces SET seesOthers = 0 WHERE id = 'project'").run();
  assert.deepEqual(list(), ["t-personal"]);
});
