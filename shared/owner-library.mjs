// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_SPACE } from "./library-store.mjs";
import { fail } from "./seszat.mjs";

const MAX_PINNED_REVISIONS = 64;
const TURN_SYNC_TIMEOUT_MS = 3_000;

function rememberPinned(map, revision, compiled) {
  if (map.has(revision)) map.delete(revision);
  map.set(revision, compiled);
  while (map.size > MAX_PINNED_REVISIONS) {
    map.delete(map.keys().next().value);
  }
}

function mergeMemoryAndLocalEntries(syncedEntries, localRepoEntries) {
  if (!localRepoEntries.length) return syncedEntries;
  const stacks = new Map();
  const push = entry => {
    const key = `${entry.kind}\0${entry.name}`;
    let list = stacks.get(key);
    if (!list) {
      list = [];
      stacks.set(key, list);
    }
    list.push(entry);
  };
  const syncedBundled = [];
  const syncedRepos = [];
  const syncedNative = [];
  for (const entry of syncedEntries) {
    const kind = entry.sourceKind ?? (entry.source === "bundled" ? "bundled" : entry.source?.startsWith("repo:") ? "repo" : "native");
    if (kind === "bundled") syncedBundled.push(entry);
    else if (kind === "repo") syncedRepos.push(entry);
    else syncedNative.push(entry);
  }
  for (const e of syncedBundled) push(e);
  for (const e of syncedRepos) push(e);
  for (const e of localRepoEntries) push(e);
  for (const e of syncedNative) push(e);
  return [...stacks.values()].map(list => list[list.length - 1]);
}

function compileFromEntries(entries, revision, { driver, host, environmentId }) {
  const candidates = [host, environmentId]
    .filter(v => typeof v === "string" && v.trim())
    .map(v => v.trim().toLowerCase());
  const ruleSections = [];
  const skills = [];
  const filesBySkill = new Map();
  for (const entry of entries) {
    if (entry.enabled === false) continue;
    if (entry.harnesses?.length && (!driver || !entry.harnesses.includes(driver))) continue;
    if (entry.hosts?.length) {
      const allowed = new Set(entry.hosts.map(h => h.trim().toLowerCase()));
      if (!candidates.some(c => allowed.has(c))) continue;
    }
    const f = entry.forRoles ?? "all";
    let mode = false;
    if (typeof f === "string") {
      if (f === "all" || f === "work") mode = entry.kind === "instruction" ? "always" : "skill";
    } else if (f && typeof f === "object") {
      mode = f.work ?? false;
    }
    if (!mode) continue;
    if (mode === "always") {
      ruleSections.push(`## ${entry.name}\n${entry.instructions}`);
    } else if (mode === "skill") {
      skills.push({
        name: entry.name,
        purpose: entry.purpose || entry.name,
        ...(entry.invocation === "explicit" ? { invocation: "explicit" } : {}),
      });
      filesBySkill.set(entry.name, {
        main: entry.instructions,
        files: Object.freeze({ ...(entry.files ?? {}) }),
        localOnly: entry.sourceKind === "bundled" ||
          (entry.sourceKind === "repo" && entry.repoScope === "local" && entry.sourceHostEnvironmentId === environmentId),
      });
    }
  }
  return {
    revision: String(revision),
    rules: ruleSections.join("\n\n"),
    skills,
    isSkillLocalOnly(skillName) {
      return filesBySkill.get(skillName)?.localOnly === true;
    },
    readSkill(skillName, path) {
      const pinned = filesBySkill.get(skillName);
      if (!pinned) return undefined;
      if (path === undefined || path === "SKILL.md") return pinned.main;
      const content = pinned.files[path];
      return typeof content === "string" ? content : undefined;
    },
  };
}

/**
 * One-time best-effort migration of legacy per-instance Seszat `local_guidance` rows into the
 * unified store. Tracks completion per `(environmentId, instanceId)` so unavailable providers or
 * transient errors never skip migrating that instance later, and preserves host/driver scope.
 */
export async function migrateLegacyLocalGuidance({
  client,
  store,
  environmentId,
  personalThreadId,
  personalThreadIds,
  signal,
}) {
  if (!client || !store || !environmentId) return { imported: 0, skipped: true };
  let config;
  try {
    config = await client.getConfig();
  } catch {
    return { imported: 0, skipped: true };
  }
  const providers = (config?.providers ?? []).filter(
    p =>
      p.enabled &&
      p.installed &&
      !p.applicationOnly &&
      p.availability !== "unavailable" &&
      (p.driver === "codex" || p.driver === "claudeAgent") &&
      !store.isInstanceMigrated?.(environmentId, p.instanceId),
  );
  if (!providers.length) {
    return { imported: 0, skipped: true };
  }
  const scoped = config?.environment?.capabilities?.scopedGuidance === true;
  let threadId;
  if (scoped) {
    const candidates = [
      ...(Array.isArray(personalThreadIds) ? personalThreadIds : []),
      ...(personalThreadId ? [personalThreadId] : []),
    ].filter(Boolean);
    if (!candidates.length) return { imported: 0, skipped: true };
    const candidateSet = new Set(candidates);
    try {
      const threads = await client.threads.list({ includeOlderSettled: true });
      const eligible = threads.find(
        t =>
          candidateSet.has(t.id) &&
          !t.applicationAgent &&
          !t.deletedAt &&
          !t.archivedAt &&
          !t.guestShare &&
          !t.sharedWith?.length &&
          !t.linkOrigin &&
          t.delegatedFrom == null &&
          !t.workflowRun &&
          !t.lineage?.sideChat &&
          !t.lineage?.workflowStep,
      );
      threadId = eligible?.id;
    } catch {
      return { imported: 0, skipped: true };
    }
    if (!threadId) return { imported: 0, skipped: true };
  }
  const groups = [];
  for (const provider of providers) {
    try {
      const res = await client.rpc(
        "guidance.get",
        {
          instanceId: provider.instanceId,
          ...(threadId ? { threadId } : {}),
        },
        signal,
      );
      groups.push({
        driver: provider.driver,
        instanceId: provider.instanceId,
        entries: Array.isArray(res?.entries) ? res.entries : [],
      });
    } catch {
      // Leave this provider instance unmarked so a future sync retries once available.
    }
  }
  if (!groups.length) return { imported: 0, skipped: true };
  return store.importLegacyLocalGuidance(environmentId, groups);
}

/**
 * Registers the unified Rules & Skills owner library with a local Seszat SDK client.
 * Supports both local authoritative mode (Tet home / standalone host) and synced paired-host mode
 * (over an existing encrypted Connect `guidance` route with opt-in dated local cache).
 */
export function createOwnerLibraryController({
  store,
  environmentId,
  hostName = "",
  mode = "local",
  onLocalEditGuidance,
  onChanged = () => {},
}) {
  const pinnedSnapshots = new Map();
  let activeSync = null;
  let memorySnapshot = null; // Used when paired sync runs with cache: false.
  let registration = null;
  let syncedBeforeTurn = false;
  let syncingPromise = null;
  let refused = false; // Whether the last rules from the home were older than the ones here.

  async function pullFromHome(signal) {
    const sync = activeSync;
    if (!sync) return false;
    if (store.isRouteRetired(sync.routeId)) {
      activeSync = null;
      memorySnapshot = null;
      pinnedSnapshots.clear();
      return false;
    }
    const { guidance, request, routeId } = sync;
    const state = store.cacheState();
    const afterRevision = guidance.cache
      ? (state.routeId === routeId && state.valid ? state.highestRevision : -1)
      : (memorySnapshot?.routeId === routeId ? memorySnapshot.revision : -1);
    const ask = afterRevision => request(
      {
        method: "syncSnapshot",
        spaceId: guidance.spaceId ?? DEFAULT_SPACE,
        params: {
          environmentId,
          hostName,
          afterRevision,
          refused,
        },
      },
      signal,
    );
    const response = await ask(afterRevision);
    if (activeSync !== sync) return false;
    if (response.status === 403) {
      // Keep activeSync parked rather than dropping it so a transient 403 (e.g. home
      // temporarily re-authenticating) retries on the next turn; confirmed connected
      // directory listings handle permanent revocation.
      memorySnapshot = null;
      syncedBeforeTurn = false;
      onChanged();
      return false;
    }
    if (response.status !== 200) return false;
    const value = response.data?.value;
    if (!value || !Number.isSafeInteger(value.revision)) return false;
    const before = refused;
    try {
      accept(sync, state, value);
      refused = false;
    } catch (error) {
      if (error.status !== 409) throw error;
      refused = true;
    }
    // Tell the home, so its owner sees whether this computer keeps its previous rules.
    if (refused !== before) await ask(value.revision);
    if (refused) return false;
    onChanged();
    return true;
  }

  function accept({ guidance, routeId }, state, value) {
    if (value.unchanged === true) {
      if (guidance.cache && state.highestRevision > value.revision) {
        fail(409, "Rejected stale Rules & Skills snapshot.");
      }
      if (guidance.cache) {
        // Refresh cache timestamp on confirmed verification with Tet home WITHOUT rewriting
        // cached entries (so local-only Git repos are never copied into the remote cache table).
        store.touchSyncedSnapshot({
          routeId,
          homeEnvironmentId: guidance.homeEnvironmentId,
          revision: value.revision,
          syncedAt: Date.now(),
        });
      }
      syncedBeforeTurn = true;
    } else {
      const entries = Array.isArray(value.entries) ? value.entries : [];
      store.applySyncedSnapshot({
        routeId,
        homeEnvironmentId: guidance.homeEnvironmentId,
        spaceId: guidance.spaceId ?? DEFAULT_SPACE,
        revision: value.revision,
        entries,
        cache: guidance.cache === true,
        syncedAt: Date.now(),
      });
      memorySnapshot = guidance.cache === true
        ? null
        : { routeId, revision: value.revision, entries };
      syncedBeforeTurn = true;
    }
  }

  function ensureSynced(signal, { timeoutMs } = {}) {
    if (!activeSync) return Promise.resolve(false);
    if (!syncingPromise) {
      syncingPromise = pullFromHome(signal)
        .catch(() => false)
        .finally(() => {
          syncingPromise = null;
        });
    }
    if (!timeoutMs) return syncingPromise;
    return Promise.race([
      syncingPromise,
      new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
        signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(false); }, { once: true });
      }),
    ]);
  }

  function reconcileActiveRoutes(activeRouteIds) {
    const activeSet = new Set(Array.isArray(activeRouteIds) ? activeRouteIds : []);
    const { retired } = store.reconcileActiveRoutes(activeRouteIds);
    let changed = retired.length > 0;
    if (activeSync && !activeSet.has(activeSync.routeId)) {
      store.retireRoute(activeSync.routeId, activeSync.guidance?.spaceId ?? DEFAULT_SPACE);
      activeSync = null;
      memorySnapshot = null;
      pinnedSnapshots.clear();
      syncedBeforeTurn = false;
      changed = true;
    }
    if (memorySnapshot && !activeSet.has(memorySnapshot.routeId)) {
      memorySnapshot = null;
      pinnedSnapshots.clear();
      changed = true;
    }
    if (retired.length) {
      pinnedSnapshots.clear();
      syncedBeforeTurn = false;
    }
    if (changed) onChanged();
    return { retired };
  }

  function setSyncRoute(routeId, grant, { removed = false } = {}) {
    if (!grant) {
      if (removed) {
        store.retireRoute(routeId);
        if (activeSync?.routeId === routeId) activeSync = null;
        if (memorySnapshot?.routeId === routeId) memorySnapshot = null;
        pinnedSnapshots.clear();
        syncedBeforeTurn = false;
        onChanged();
      } else if (activeSync?.routeId === routeId) {
        activeSync = null;
        if (memorySnapshot?.routeId === routeId) memorySnapshot = null;
        syncedBeforeTurn = false;
        onChanged();
      }
      return;
    }
    if (store.isRouteRetired(routeId)) return;
    activeSync = { routeId, ...grant };
    syncedBeforeTurn = false;
    void ensureSynced();
  }

  async function snapshot({ driver, signal }) {
    if (mode === "local") {
      const compiled = store.compileForWork({
        spaceId: DEFAULT_SPACE,
        driver,
        host: hostName,
        environmentId,
      });
      const pinKey = `${compiled.revision}:${driver}:${hostName}`;
      rememberPinned(pinnedSnapshots, pinKey, compiled);
      return {
        revision: pinKey,
        rules: compiled.rules,
        skills: compiled.skills,
      };
    }
    // Synced paired-host mode: bound the turn-start pull so a slow home falls back to a valid
    // dated cache rather than tripping Seszat's snapshot timeout and dropping rules.
    if (activeSync) {
      const hasFallback = (!activeSync.guidance.cache && !!memorySnapshot) || store.cacheState().valid;
      await ensureSynced(signal, hasFallback ? { timeoutMs: TURN_SYNC_TIMEOUT_MS } : { timeoutMs: 8_000 });
    }
    if (activeSync && !activeSync.guidance.cache && memorySnapshot) {
      const localRepos = store.list(DEFAULT_SPACE, { environmentId, excludeForeignLocal: true, includeSynced: false })
        .filter(e => e.sourceKind === "repo");
      const merged = mergeMemoryAndLocalEntries(memorySnapshot.entries, localRepos);
      const rev = localRepos.length ? `${memorySnapshot.revision}+local:${store.revision(DEFAULT_SPACE)}` : memorySnapshot.revision;
      const compiled = compileFromEntries(merged, rev, {
        driver,
        host: hostName,
        environmentId,
      });
      const pinKey = `${compiled.revision}:${driver}:${hostName}`;
      rememberPinned(pinnedSnapshots, pinKey, compiled);
      return { revision: pinKey, rules: compiled.rules, skills: compiled.skills };
    }
    const state = store.cacheState();
    const hasLocalRepos = store.hasLocalRepoEntries?.(DEFAULT_SPACE) === true;
    if (state.valid || hasLocalRepos) {
      // Never resurrect expired remote cache rows when serving local-only Git repos offline.
      const includeSynced = state.valid;
      const compiled = store.compileForWork({
        spaceId: DEFAULT_SPACE,
        driver,
        host: hostName,
        environmentId,
        includeSynced,
      });
      const pinKey = `${compiled.revision}:${includeSynced ? "synced" : "local-only"}:${driver}:${hostName}`;
      rememberPinned(pinnedSnapshots, pinKey, compiled);
      return { revision: pinKey, rules: compiled.rules, skills: compiled.skills };
    }
    // If offline and the dated cache expired (with no local-only Git repos), detach so Seszat stops suppressing legacy instructions.
    if (!activeSync) {
      void detach();
      onChanged();
    }
    return { revision: "empty", rules: "", skills: [] };
  }

  async function readSkill({ revision, skill, path }) {
    let remoteAllowed = true;
    if (mode === "synced") {
      const state = store.cacheState();
      const hasLocalRepos = store.hasLocalRepoEntries?.(DEFAULT_SPACE) === true;
      const syncLive = !!activeSync && !store.isRouteRetired(activeSync.routeId);
      remoteAllowed = syncLive || state.valid;
      if (!remoteAllowed && !hasLocalRepos) {
        void detach();
        onChanged();
        fail(403, "Skill unavailable.");
      }
    }
    const pinned = pinnedSnapshots.get(revision);
    if (!pinned) fail(403, "Skill unavailable.");
    if (!remoteAllowed && pinned.isSkillLocalOnly?.(skill) !== true) {
      fail(403, "Skill unavailable.");
    }
    const content = pinned.readSkill(skill, path);
    if (typeof content !== "string") fail(404, "Skill unavailable.");
    return content;
  }

  async function editGuidance(input) {
    if (mode === "local") {
      if (!onLocalEditGuidance) fail(403, "Guidance editing is unavailable on this computer.");
      return onLocalEditGuidance(input);
    }
    // If the targeted entry is provided by a local-only Git repository on this host (and not
    // shadowed by a native override), report read_only locally without forwarding to Tet home.
    const kind = input?.kind;
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    if (kind && name) {
      const localOnly = store.list(DEFAULT_SPACE, { environmentId, excludeForeignLocal: true, includeSynced: false })
        .find(e => e.sourceKind === "repo" && e.kind === kind && e.name === name);
      if (localOnly) {
        const remoteNative = memorySnapshot?.entries?.some(e => e.kind === kind && e.name === name && (!e.sourceKind || e.sourceKind === "native"))
          || (store.cacheState().valid && store.list(DEFAULT_SPACE).some(e => e.kind === kind && e.name === name && e.sourceKind === "native"));
        if (!remoteNative) {
          return {
            status: "read_only",
            kind,
            name,
            message: "This entry comes from an attached Git repository on this computer. Edit it in Git instead.",
          };
        }
      }
    }
    const sync = activeSync;
    if (!sync || store.isRouteRetired(sync.routeId)) {
      return {
        status: "proposal_required",
        offline: true,
        action: input.action,
        kind: input.kind,
        name: input.name,
        purpose: input.purpose,
        instructions: input.instructions,
        forRoles: input.forRoles,
        reason: input.reason,
        message: "Tet home is offline. Review and queue this edit as a local draft in Rules & Skills.",
      };
    }
    const response = await sync.request(
      {
        method: "agentEditGuidance",
        spaceId: sync.guidance.spaceId ?? DEFAULT_SPACE,
        params: {
          environmentId,
          hostName,
          threadId: input.threadId,
          runId: input.runId,
          userMessageId: input.userMessageId,
          action: input.action,
          kind: input.kind,
          name: input.name,
          purpose: input.purpose,
          instructions: input.instructions,
          forRoles: input.forRoles,
          reason: input.reason,
          userMessageText: input.userMessageText,
        },
      },
      input.signal,
    );
    if (response.status === 403) {
      fail(403, response.data?.error ?? "Guidance editing is unavailable.");
    }
    if (response.status !== 200) {
      fail(response.status ?? 503, response.data?.error ?? "Could not update Rules & Skills.");
    }
    // Pull fresh snapshot after a saved or removed change so the next turn sees it immediately.
    if (response.data?.value?.status === "saved" || response.data?.value?.status === "removed") {
      await ensureSynced(input.signal);
    }
    return response.data.value;
  }

  async function attach(client) {
    if (!client?.ownerLibrary) return null;
    await detach();
    registration = await client.ownerLibrary.register({
      snapshot,
      readSkill,
      editGuidance,
    });
    return registration;
  }

  async function detach() {
    const current = registration;
    registration = null;
    if (current) {
      try { await current.close(); } catch { /* ignore */ }
    }
  }

  return {
    attach,
    detach,
    setSyncRoute,
    reconcileActiveRoutes,
    ensureSynced,
    snapshot,
    readSkill,
    editGuidance,
    isSynced: () => !!activeSync && syncedBeforeTurn,
    hasActiveSync: () => !!activeSync,
    hasValidCache: () => store.cacheState().valid,
    shouldRegister: () => mode === "local" || !!activeSync || store.cacheState().valid || store.hasLocalRepoEntries?.(DEFAULT_SPACE) === true,
    status: () => ({
      mode,
      online: mode === "local" || !!activeSync,
      cache: store.cacheState(),
      drafts: store.listDrafts(DEFAULT_SPACE),
    }),
  };
}
