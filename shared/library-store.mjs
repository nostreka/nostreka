// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  isValidRelativeSkillPath,
  loadBundledLibrary,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_FILES_PER_SKILL,
  MAX_NAME_CHARS,
  MAX_PURPOSE_CHARS,
  normalizeSubpath,
} from "./library-parser.mjs";
import { fail } from "./seszat.mjs";

export {
  isValidRelativeSkillPath,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_FILES_PER_SKILL,
  MAX_NAME_CHARS,
  MAX_PURPOSE_CHARS,
};

export const DEFAULT_SPACE = "personal";
export const MAX_TOTAL_RULES_BYTES = 96 * 1024;
export const MAX_TOTAL_CATALOG_BYTES = 28 * 1024;
export const MAX_TET_CONTEXT_BYTES = 60 * 1024;
export const DEFAULT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_DEFAULTS_DIR = fileURLToPath(new URL("../defaults", import.meta.url));

export const BUILT_IN_PROCEDURES = [
  {
    name: "compare",
    purpose: "Compare options against the person's stated requirements.",
    instructions:
      "Discard options that fail a requirement. Compare like periods and units. Treat missing values as unknown. Recommend one option only if the evidence supports it.",
  },
  {
    name: "check_evidence",
    purpose: "Trace a claim or apparent conflict to the strongest original evidence.",
    instructions:
      "Check dates, authorship, scope, later corrections and exceptions. Repeated reports of one source count once. Distinguish a proposal, a decision and verified execution.",
  },
];

export function classifySource(source) {
  if (source === "bundled") return "bundled";
  if (typeof source === "string" && source.startsWith("repo:")) return "repo";
  return "native";
}

export function normalizeFiles(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) fail(400, "Invalid skill files.");
  const entries = Object.entries(raw);
  if (entries.length > MAX_FILES_PER_SKILL) fail(400, "Too many files in one skill.");
  const clean = {};
  for (const [path, content] of entries) {
    if (!isValidRelativeSkillPath(path)) fail(400, `Invalid skill file path: ${path}`);
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
      fail(400, `Skill file ${path} exceeds the 64 KiB text limit.`);
    }
    clean[path] = content;
  }
  return clean;
}

function parseJsonOr(value, fallback) {
  if (typeof value !== "string" || !value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function normalizeForRoles(value, fallback = "all") {
  if (value === undefined || value === null) return fallback;
  if (value === "all" || value === "tet" || value === "work") return value;
  if (typeof value === "object" && !Array.isArray(value)) {
    const out = {};
    for (const role of ["tet", "work"]) {
      const mode = value[role];
      if (mode === "always" || mode === "skill" || mode === false) out[role] = mode;
    }
    if (Object.values(out).some(Boolean)) return out;
  }
  fail(400, "Invalid role filter.");
}

function serializeForRoles(value) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function parseForRoles(raw) {
  if (!raw || raw === "all" || raw === "tet" || raw === "work") return raw || "all";
  return parseJsonOr(raw, "all");
}

function normalizeStringList(value, maxItems = 64) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > maxItems) fail(400, "Invalid filter list.");
  const items = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string") fail(400, "Invalid filter item.");
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 160) fail(400, "Invalid filter item.");
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      items.push(trimmed);
    }
  }
  return items.length ? items : null;
}

function normalizeInvocation(value) {
  if (value === undefined || value === null) return "auto";
  if (value === "auto" || value === "explicit") return value;
  fail(400, "Invalid skill invocation mode.");
}

export function effectiveRoleMode(entry, role) {
  const f = entry.forRoles ?? "all";
  if (typeof f === "string") {
    if (f !== "all" && f !== role) return false;
    return entry.kind === "instruction" ? "always" : "skill";
  }
  return f[role] ?? false;
}

function findMatchedHost(entry, { host, environmentId } = {}) {
  if (!entry.hosts?.length) return null;
  const candidates = [host, environmentId]
    .filter(v => typeof v === "string" && v.trim())
    .map(v => v.trim());
  if (!candidates.length) return undefined;
  const allowed = new Map(entry.hosts.map(h => [h.trim().toLowerCase(), h.trim()]));
  for (const c of candidates) {
    const match = allowed.get(c.toLowerCase());
    if (match) return match;
  }
  return undefined;
}

function matchesWorkFilters(entry, { driver, host, environmentId } = {}) {
  if (entry.harnesses?.length) {
    if (!driver || !entry.harnesses.includes(driver)) return false;
  }
  if (entry.hosts?.length) {
    if (findMatchedHost(entry, { host, environmentId }) === undefined) return false;
  }
  return true;
}

export function describeWhy(entry, { role = "work", driver = null, host = null, environmentId = null } = {}) {
  const deliveryMode = effectiveRoleMode(entry, role) || null;
  const matchedHost = role === "work" && entry.hosts?.length
    ? (findMatchedHost(entry, { host, environmentId }) ?? null)
    : null;
  const matchedHarness = role === "work" && entry.harnesses?.length && driver && entry.harnesses.includes(driver)
    ? driver
    : null;
  return {
    sourceKind: entry.sourceKind ?? classifySource(entry.source),
    source: entry.source || "native",
    ...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
    ...(entry.repoUrl ? { repoUrl: entry.repoUrl } : {}),
    ...(entry.branch ? { branch: entry.branch } : {}),
    ...(entry.subpath ? { subpath: entry.subpath } : {}),
    ...(entry.commitSha ? { commitSha: entry.commitSha } : {}),
    ...(entry.repoScope ? { repoScope: entry.repoScope } : {}),
    ...(entry.sourceHostName ? { sourceHostName: entry.sourceHostName } : {}),
    role,
    deliveryMode,
    invocation: entry.invocation === "explicit" ? "explicit" : "auto",
    hosts: entry.hosts ?? null,
    matchedHost,
    harnesses: entry.harnesses ?? null,
    matchedHarness,
    overridesBundled: entry.overridesBundled === true,
    repoCollision: entry.repoCollision === true,
    shadowed: Array.isArray(entry.shadowed) ? entry.shadowed : [],
  };
}

function formatNativeOrCachedRow(row) {
  const source = row.source || "native";
  const sourceKind = classifySource(source);
  const meta = parseJsonOr(row.source_meta_json, null);
  return {
    id: row.id,
    revision: row.revision,
    kind: row.kind,
    name: row.name,
    purpose: row.purpose ?? "",
    instructions: row.body,
    files: parseJsonOr(row.files_json, {}),
    enabled: row.enabled !== 0,
    source,
    sourceKind,
    sourceId: meta?.sourceId ?? (sourceKind === "bundled" ? "bundled" : null),
    ...(meta?.repoUrl ? { repoUrl: meta.repoUrl } : {}),
    ...(meta?.branch ? { branch: meta.branch } : {}),
    ...(meta?.subpath ? { subpath: meta.subpath } : {}),
    ...(meta?.commitSha ? { commitSha: meta.commitSha } : {}),
    ...(meta?.repoScope ? { repoScope: meta.repoScope } : {}),
    ...(meta?.sourceHostEnvironmentId ? { sourceHostEnvironmentId: meta.sourceHostEnvironmentId } : {}),
    ...(meta?.sourceHostName ? { sourceHostName: meta.sourceHostName } : {}),
    ...(meta?.overridesBundled ? { overridesBundled: true } : {}),
    ...(meta?.repoCollision ? { repoCollision: true } : {}),
    ...(Array.isArray(meta?.shadowed) ? { shadowed: meta.shadowed } : {}),
    forRoles: parseForRoles(row.for_roles),
    hosts: parseJsonOr(row.hosts_json, null),
    harnesses: parseJsonOr(row.harnesses_json, null),
    invocation: row.invocation === "explicit" ? "explicit" : "auto",
    updatedAt: row.updated_at ?? null,
  };
}

function formatRepoSourceRow(row, entryCount = 0) {
  return {
    sourceId: row.source_id,
    spaceId: row.spaceId,
    repoUrl: row.repo_url,
    branch: row.branch,
    subpath: row.subpath || "",
    scope: row.scope === "sync" ? "sync" : "local",
    hostEnvironmentId: row.host_environment_id ?? null,
    hostName: row.host_name ?? null,
    commitSha: row.commit_sha ?? null,
    lastFetchedAt: row.last_fetched_at ?? null,
    lastError: row.last_error ?? null,
    lastErrorSha: row.last_error_sha ?? null,
    lastErrorFile: row.last_error_file ?? null,
    attachOrder: row.attach_order,
    entryCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateSourceId(sourceId) {
  if (typeof sourceId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(sourceId)) {
    fail(400, "Invalid repository source ID.");
  }
  return sourceId;
}

export function initLibraryTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_guides (
    spaceId TEXT, kind TEXT, name TEXT, purpose TEXT, body TEXT, messageId TEXT,
    id TEXT, revision INTEGER,
    files_json TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'native',
    for_roles TEXT NOT NULL DEFAULT 'all',
    hosts_json TEXT,
    harnesses_json TEXT,
    invocation TEXT NOT NULL DEFAULT 'auto',
    updated_at INTEGER,
    source_meta_json TEXT,
    PRIMARY KEY(spaceId, kind, name)
  );
  CREATE TABLE IF NOT EXISTS tet_guide_undo (spaceId TEXT PRIMARY KEY, revision INTEGER, change TEXT);
  CREATE TABLE IF NOT EXISTS tet_guide_writes (
    spaceId TEXT, environmentId TEXT, threadId TEXT, runId TEXT, messageId TEXT, revision INTEGER, result TEXT,
    PRIMARY KEY(spaceId, environmentId, threadId, revision)
  );
  CREATE TABLE IF NOT EXISTS tet_guide_proposals (
    id TEXT PRIMARY KEY,
    spaceId TEXT NOT NULL,
    threadId TEXT,
    runId TEXT,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    action TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    reason TEXT,
    base_revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tet_guide_meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS tet_guide_cache_state (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS tet_guide_retired_routes (route_id TEXT PRIMARY KEY, retired_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS tet_guide_drafts (
    id TEXT PRIMARY KEY,
    spaceId TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    action TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    base_revision INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    conflict_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tet_guide_disabled_sources (
    spaceId TEXT NOT NULL,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER,
    PRIMARY KEY(spaceId, source, kind, name)
  );
  CREATE TABLE IF NOT EXISTS tet_guide_repo_sources (
    source_id TEXT PRIMARY KEY,
    spaceId TEXT NOT NULL DEFAULT 'personal',
    repo_url TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT 'main',
    subpath TEXT NOT NULL DEFAULT '',
    scope TEXT NOT NULL DEFAULT 'local',
    host_environment_id TEXT,
    host_name TEXT,
    commit_sha TEXT,
    last_fetched_at INTEGER,
    last_error TEXT,
    last_error_sha TEXT,
    last_error_file TEXT,
    attach_order INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tet_guide_repo_entries (
    source_id TEXT NOT NULL,
    spaceId TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    purpose TEXT,
    body TEXT NOT NULL,
    files_json TEXT,
    for_roles TEXT NOT NULL DEFAULT 'work',
    hosts_json TEXT,
    harnesses_json TEXT,
    invocation TEXT NOT NULL DEFAULT 'auto',
    commit_sha TEXT,
    updated_at INTEGER,
    PRIMARY KEY(source_id, spaceId, kind, name)
  )`);

  const cols = new Set(
    db.prepare("SELECT name FROM pragma_table_info('tet_guides')").all().map(r => r.name),
  );
  if (!cols.has("revision")) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE tet_guides ADD COLUMN id TEXT;
      ALTER TABLE tet_guides ADD COLUMN revision INTEGER;
      UPDATE tet_guides SET revision=1, id=lower(hex(randomblob(16)));
      COMMIT`);
  }
  if (!cols.has("for_roles")) {
    // Existing pre-Stage-1 rows belong to Tet in their Space; keep them scoped to Tet
    // so migration never silently widens access to coding workers or other Spaces.
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE tet_guides ADD COLUMN files_json TEXT;
      ALTER TABLE tet_guides ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE tet_guides ADD COLUMN source TEXT NOT NULL DEFAULT 'native';
      ALTER TABLE tet_guides ADD COLUMN for_roles TEXT NOT NULL DEFAULT 'tet';
      ALTER TABLE tet_guides ADD COLUMN hosts_json TEXT;
      ALTER TABLE tet_guides ADD COLUMN harnesses_json TEXT;
      ALTER TABLE tet_guides ADD COLUMN invocation TEXT NOT NULL DEFAULT 'auto';
      ALTER TABLE tet_guides ADD COLUMN updated_at INTEGER;
      COMMIT`);
  }
  if (!cols.has("source_meta_json")) {
    db.exec("ALTER TABLE tet_guides ADD COLUMN source_meta_json TEXT");
  }
}

function loadInitialBundled({ bundledEntries, defaultsDir }) {
  if (Array.isArray(bundledEntries)) {
    return bundledEntries.map(entry => ({
      ...entry,
      files: { ...(entry.files ?? {}) },
      enabled: true,
      source: "bundled",
      sourceKind: "bundled",
      sourceId: "bundled",
      revision: 0,
    }));
  }
  if (defaultsDir === null) return [];
  return loadBundledLibrary(defaultsDir ?? DEFAULT_DEFAULTS_DIR).map(entry => ({
    ...entry,
    source: "bundled",
    sourceKind: "bundled",
    sourceId: "bundled",
    revision: 0,
  }));
}

export function createLibraryStore(db, options = {}) {
  initLibraryTables(db);
  const sql = db.createTagStore();
  const bundledList = loadInitialBundled(options);
  const bundledByKey = new Map(bundledList.map(entry => [`${entry.kind}\0${entry.name}`, entry]));
  const bundledDigest = bundledList.length
    ? createHash("sha256").update(JSON.stringify(bundledList)).digest("hex")
    : "";

  function getMeta(key) {
    return sql.get`SELECT value FROM tet_guide_meta WHERE key=${key}`?.value;
  }

  function setMeta(key, value) {
    sql.run`INSERT INTO tet_guide_meta(key, value) VALUES (${key}, ${String(value)})
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  }

  function getCacheMeta(key) {
    return sql.get`SELECT value FROM tet_guide_cache_state WHERE key=${key}`?.value;
  }

  function setCacheMeta(key, value) {
    if (value === undefined || value === null) {
      sql.run`DELETE FROM tet_guide_cache_state WHERE key=${key}`;
    } else {
      sql.run`INSERT INTO tet_guide_cache_state(key, value) VALUES (${key}, ${String(value)})
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
    }
  }

  function revision(s = DEFAULT_SPACE) {
    if (s == null) {
      const a = sql.get`SELECT coalesce(max(revision), 0) AS value FROM tet_guides`.value;
      const b = sql.get`SELECT coalesce(max(revision), 0) AS value FROM tet_guide_disabled_sources`.value;
      const c = sql.get`SELECT coalesce(max(revision), 0) AS value FROM tet_guide_repo_entries`.value;
      const metaRows = sql.all`SELECT value FROM tet_guide_meta WHERE key LIKE 'rev:%'`;
      const m = metaRows.reduce((max, r) => Math.max(max, Number(r.value) || 0), 0);
      return Math.max(a, b, c, m);
    }
    const a = sql.get`SELECT coalesce(max(revision), 0) AS value FROM tet_guides WHERE spaceId=${s}`.value;
    const b = sql.get`SELECT coalesce(max(revision), 0) AS value FROM tet_guide_disabled_sources WHERE spaceId=${s}`.value;
    const c = sql.get`SELECT coalesce(max(revision), 0) AS value FROM tet_guide_repo_entries WHERE spaceId=${s}`.value;
    const m = Number(getMeta(`rev:${s}`) ?? 0);
    return Math.max(a, b, c, m);
  }

  function bumpRevision(s = DEFAULT_SPACE) {
    const next = revision(s) + 1;
    setMeta(`rev:${s}`, next);
    return next;
  }

  // Whenever bundled defaults change across an upgrade (including removing the last bundled entry),
  // bump the monotonic revision so synced hosts pull the updated pack instead of getting `unchanged`.
  const prevBundledDigest = getMeta("bundled_digest") ?? "";
  if (bundledDigest !== prevBundledDigest) {
    setMeta("bundled_digest", bundledDigest);
    bumpRevision(DEFAULT_SPACE);
  }

  function conflictsWithBuiltInProcedure(kind, name, forRoles) {
    if (!BUILT_IN_PROCEDURES.some(p => p.name === name)) return false;
    if (kind === "skill") return true;
    return effectiveRoleMode({ kind, forRoles }, "tet") === "skill";
  }

  function rawNativeOrCachedRows(s) {
    return sql.all`SELECT id, revision, kind, name, purpose, body, files_json, enabled, source,
      for_roles, hosts_json, harnesses_json, invocation, updated_at, source_meta_json
      FROM tet_guides WHERE spaceId=${s} AND body IS NOT NULL ORDER BY kind, name`;
  }

  function rawDisabledBundledMap(s) {
    const rows = sql.all`SELECT kind, name, revision, updated_at FROM tet_guide_disabled_sources
      WHERE spaceId=${s} AND source='bundled'`;
    return new Map(rows.map(r => [`${r.kind}\0${r.name}`, r]));
  }

  function rawRepoLayers(s) {
    const sources = sql.all`SELECT * FROM tet_guide_repo_sources WHERE spaceId=${s}
      ORDER BY attach_order ASC, source_id ASC`;
    if (!sources.length) return [];
    const sourceMap = new Map(sources.map(src => [src.source_id, src]));
    const rows = sql.all`SELECT e.source_id, e.id, e.revision, e.kind, e.name, e.purpose, e.body,
      e.files_json, e.for_roles, e.hosts_json, e.harnesses_json, e.invocation, e.commit_sha, e.updated_at
      FROM tet_guide_repo_entries e
      JOIN tet_guide_repo_sources s ON s.source_id = e.source_id
      WHERE e.spaceId=${s}
      ORDER BY s.attach_order ASC, e.source_id ASC, e.kind ASC, e.name ASC`;
    return rows.map(row => {
      const src = sourceMap.get(row.source_id);
      const sha = row.commit_sha || src?.commit_sha || null;
      const sourceLabel = sha ? `repo:${row.source_id}@${sha.slice(0, 7)}` : `repo:${row.source_id}`;
      return {
        id: row.id,
        revision: row.revision,
        kind: row.kind,
        name: row.name,
        purpose: row.purpose ?? "",
        instructions: row.body,
        files: parseJsonOr(row.files_json, {}),
        enabled: true,
        source: sourceLabel,
        sourceKind: "repo",
        sourceId: row.source_id,
        repoUrl: src?.repo_url ?? null,
        branch: src?.branch ?? "main",
        subpath: src?.subpath ?? "",
        commitSha: sha,
        repoScope: src?.scope === "sync" ? "sync" : "local",
        sourceHostEnvironmentId: src?.host_environment_id ?? null,
        sourceHostName: src?.host_name ?? null,
        forRoles: parseForRoles(row.for_roles),
        hosts: parseJsonOr(row.hosts_json, null),
        harnesses: parseJsonOr(row.harnesses_json, null),
        invocation: row.invocation === "explicit" ? "explicit" : "auto",
        updatedAt: row.updated_at ?? null,
      };
    });
  }

  /**
   * Resolve effective entries with strict precedence:
   *   bundled < synced repo:* < local repo:* < native
   * Disabling a bundled entry applies strictly to the `bundled` layer so it
   * never disables a later `repo:*` or `native` entry of the same `(kind, name)`.
   *
   * When `excludeForeignLocal` is true, `repoScope === "local"` rows owned by another
   * host are filtered out BEFORE collision resolution so they never shadow synced entries
   * or leak repo URLs in `shadowed` metadata.
   */
  function listEntries(s = DEFAULT_SPACE, { environmentId = null, excludeForeignLocal = false, includeSynced = true } = {}) {
    const stacks = new Map();
    const pushLayer = entry => {
      const key = `${entry.kind}\0${entry.name}`;
      let list = stacks.get(key);
      if (!list) {
        list = [];
        stacks.set(key, list);
      }
      list.push(entry);
    };

    // 1. Disk bundled defaults (personal Space only)
    if (s === DEFAULT_SPACE && bundledList.length) {
      const disabledBundled = rawDisabledBundledMap(s);
      for (const item of bundledList) {
        const disabled = disabledBundled.get(`${item.kind}\0${item.name}`);
        pushLayer({
          ...item,
          files: { ...item.files },
          enabled: !disabled,
          revision: disabled?.revision ?? 0,
          updatedAt: disabled?.updated_at ?? null,
        });
      }
    }

    // Partition `tet_guides` rows: on authoritative/local stores these are all `native`;
    // on paired-host synced caches (`applySyncedSnapshot`), synced bundled & synced repo:* rows
    // also live here and must sit below local-only repo:* and below synced native rows.
    const guideRows = includeSynced ? rawNativeOrCachedRows(s).map(formatNativeOrCachedRow) : [];
    const syncedBundled = [];
    const syncedCachedRepos = [];
    const nativeRows = [];
    for (const row of guideRows) {
      if (row.sourceKind === "bundled") syncedBundled.push(row);
      else if (row.sourceKind === "repo") syncedCachedRepos.push(row);
      else nativeRows.push(row);
    }

    for (const row of syncedBundled) pushLayer(row);
    for (const row of syncedCachedRepos) pushLayer(row);

    // 2. Attached Git repository layers strictly ordered: synced repo:* < local repo:*
    // Within each tier, deterministic attach_order ASC (later attached overrides earlier).
    const repoRows = rawRepoLayers(s);
    const syncedRepoRows = [];
    const localRepoRows = [];
    for (const row of repoRows) {
      if (row.repoScope === "sync") {
        syncedRepoRows.push(row);
      } else {
        if (excludeForeignLocal && (!row.sourceHostEnvironmentId || row.sourceHostEnvironmentId !== environmentId)) {
          continue;
        }
        localRepoRows.push(row);
      }
    }
    for (const row of syncedRepoRows) pushLayer(row);
    for (const row of localRepoRows) pushLayer(row);

    // 3. Native layer (highest precedence)
    for (const row of nativeRows) pushLayer(row);

    const resolved = [];
    for (const layers of stacks.values()) {
      const winner = layers[layers.length - 1];
      const lower = layers.slice(0, -1);
      const lowerSummary = lower
        .slice()
        .reverse()
        .map(item => ({
          source: item.source,
          sourceKind: item.sourceKind,
          ...(item.sourceId ? { sourceId: item.sourceId } : {}),
          ...(item.repoUrl ? { repoUrl: item.repoUrl } : {}),
          ...(item.sourceHostName ? { sourceHostName: item.sourceHostName } : {}),
        }));
      const mergedShadowed = lowerSummary.length
        ? lowerSummary
        : (Array.isArray(winner.shadowed) ? winner.shadowed : []);
      const underneathSourceKind = lower.length
        ? lower[lower.length - 1].sourceKind
        : (mergedShadowed[0]?.sourceKind ?? null);
      const overridesBundled = winner.sourceKind === "native" &&
        (lower.some(item => item.sourceKind === "bundled") || winner.overridesBundled === true);
      const overridesRepo = winner.sourceKind === "native" &&
        (lower.some(item => item.sourceKind === "repo") || winner.overridesRepo === true);
      const repoCollision = winner.sourceKind === "repo" &&
        (lower.some(item => item.sourceKind === "repo") || winner.repoCollision === true);
      resolved.push({
        ...winner,
        overridesBundled,
        overridesRepo,
        underneathSourceKind,
        repoCollision,
        shadowed: mergedShadowed,
      });
    }

    resolved.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    return resolved;
  }

  function listProposals(s = DEFAULT_SPACE, context) {
    if (!context?.environmentId || !context.threadId) return [];
    return sql.all`SELECT id, spaceId, threadId, runId, kind, name, action, payload_json, reason, base_revision, created_at
      FROM tet_guide_proposals WHERE spaceId=${s} AND threadId=${context.threadId}
        AND payload_json->>'environmentId'=${context.environmentId} ORDER BY created_at DESC`.map(row => ({
      id: row.id,
      spaceId: row.spaceId,
      threadId: row.threadId,
      runId: row.runId,
      kind: row.kind,
      name: row.name,
      action: row.action,
      ...parseJsonOr(row.payload_json, {}),
      reason: row.reason ?? undefined,
      baseRevision: row.base_revision,
      createdAt: row.created_at,
    }));
  }

  function snapshot(s = DEFAULT_SPACE) {
    const all = listEntries(s);
    const active = all.filter(e => e.enabled);
    const instructions = [];
    const personalSkills = [];
    const whyById = {};
    for (const entry of active) {
      const mode = effectiveRoleMode(entry, "tet");
      if (mode === "always") {
        instructions.push(entry);
        whyById[entry.id] = describeWhy(entry, { role: "tet" });
      } else if (mode === "skill") {
        personalSkills.push({
          ...entry,
          purpose: entry.purpose || entry.name,
        });
        whyById[entry.id] = describeWhy(entry, { role: "tet" });
      }
    }
    const builtInSkills = BUILT_IN_PROCEDURES.map(p => ({ ...p, files: {} }));
    const builtInNames = new Set(builtInSkills.map(p => p.name));
    const safePersonalSkills = personalSkills.filter(row => !builtInNames.has(row.name));
    const skills = builtInSkills.concat(safePersonalSkills);
    // Built-in procedures are registered last so they can never be overridden in lookup().
    const skillMap = new Map([...safePersonalSkills, ...builtInSkills].map(row => [row.name, row]));
    return {
      revision: revision(s),
      entries: all,
      activeIds: active.filter(row => effectiveRoleMode(row, "tet")).map(row => row.id),
      whyById,
      context: {
        skills: skills.map(({ name, purpose }) => ({ name, purpose })),
        instructions: instructions.map(({ name, instructions }) => ({ name, instructions })),
      },
      lookup(name, path) {
        const skill = skillMap.get(name);
        if (!skill) fail(404, "Skill unavailable in this Space.");
        if (path !== undefined && path !== "SKILL.md") {
          if (!isValidRelativeSkillPath(path)) fail(400, "Invalid skill file path.");
          const fileContent = skill.files?.[path];
          if (typeof fileContent !== "string") fail(404, "Skill file unavailable.");
          return { name: skill.name, purpose: skill.purpose, path, instructions: fileContent };
        }
        return { name: skill.name, purpose: skill.purpose, instructions: skill.instructions };
      },
    };
  }

  function entriesForWorkHost(spaceId = DEFAULT_SPACE, { environmentId, hostName } = {}) {
    const candidates = [hostName, environmentId]
      .filter(v => typeof v === "string" && v.trim())
      .map(v => v.trim().toLowerCase());
    // Exclude foreign local-only repos BEFORE collision resolution so they never shadow
    // synced entries or leak repo URLs in `shadowed` metadata.
    return listEntries(spaceId, { environmentId, excludeForeignLocal: true }).filter(entry => {
      if (!entry.enabled) return false;
      if (!effectiveRoleMode(entry, "work")) return false;
      if (entry.hosts?.length) {
        if (!candidates.length) return false;
        const allowed = new Set(entry.hosts.map(h => h.trim().toLowerCase()));
        if (!candidates.some(c => allowed.has(c))) return false;
      }
      return true;
    });
  }

  function listForRole(spaceId = DEFAULT_SPACE, role = "tet", { environmentId, hostName, driver } = {}) {
    return listEntries(spaceId, {
      environmentId,
      excludeForeignLocal: role === "work" && Boolean(environmentId),
    }).filter(entry => {
      if (!effectiveRoleMode(entry, role)) return false;
      if (role === "work") {
        if (entry.hosts?.length) {
          if (findMatchedHost(entry, { host: hostName, environmentId }) === undefined) return false;
        }
        if (driver && entry.harnesses?.length && !entry.harnesses.includes(driver)) return false;
      }
      return true;
    });
  }

  function checkBudgets(spaceId) {
    const all = listEntries(spaceId);
    if (all.length > MAX_ENTRIES) {
      fail(409, "Maximum Rules & Skills entry limit reached.");
    }
    const enabledEntries = all.filter(e => e.enabled);
    let workRulesBytes = 0;
    let workCatalogBytes = 0;
    const tetInstructions = [];
    const tetSkills = BUILT_IN_PROCEDURES.map(({ name, purpose }) => ({ name, purpose }));
    for (const entry of enabledEntries) {
      const workMode = effectiveRoleMode(entry, "work");
      if (workMode === "always") {
        workRulesBytes += Buffer.byteLength(`## ${entry.name}\n${entry.instructions}\n\n`, "utf8");
      } else if (workMode === "skill") {
        const tag = entry.invocation === "explicit" ? " [explicit]" : "";
        workCatalogBytes += Buffer.byteLength(`- \`${entry.name}\`${tag} — ${entry.purpose || entry.name}\n`, "utf8");
      }
      const tetMode = effectiveRoleMode(entry, "tet");
      if (tetMode === "always") {
        tetInstructions.push({ name: entry.name, instructions: entry.instructions });
      } else if (tetMode === "skill") {
        tetSkills.push({ name: entry.name, purpose: entry.purpose || entry.name });
      }
    }
    if (workRulesBytes > MAX_TOTAL_RULES_BYTES) {
      fail(409, "Standing Rules exceed the 96 KiB budget. Move longer procedures into Skills or disable unused rules.");
    }
    if (workCatalogBytes > MAX_TOTAL_CATALOG_BYTES) {
      fail(409, "Skill catalog exceeds the 28 KiB budget. Shorten skill purposes or disable unused skills.");
    }
    const tetContextBytes = Buffer.byteLength(JSON.stringify({ skills: tetSkills, instructions: tetInstructions }), "utf8");
    if (tetContextBytes > MAX_TET_CONTEXT_BYTES) {
      fail(409, "Tet Rules & Skills context exceeds the 60 KiB budget. Move longer instructions into Skills or disable unused rules.");
    }
  }

  function compileForWork({ spaceId = DEFAULT_SPACE, driver, host, environmentId, includeSynced = true } = {}) {
    const rev = revision(spaceId);
    const all = listEntries(spaceId, {
      environmentId,
      excludeForeignLocal: Boolean(environmentId),
      includeSynced,
    });
    const active = all.filter(e => e.enabled && matchesWorkFilters(e, { driver, host, environmentId }));
    const ruleSections = [];
    const skillSummaries = [];
    const pinnedFiles = new Map();
    const activeEntries = [];
    const whyById = {};
    for (const entry of active) {
      const mode = effectiveRoleMode(entry, "work");
      if (!mode) continue;
      const why = describeWhy(entry, { role: "work", driver, host, environmentId });
      whyById[entry.id] = why;
      activeEntries.push({ ...entry, why });
      if (mode === "always") {
        ruleSections.push(`## ${entry.name}\n${entry.instructions}`);
      } else if (mode === "skill") {
        skillSummaries.push({
          name: entry.name,
          purpose: entry.purpose || entry.name,
          ...(entry.invocation === "explicit" ? { invocation: "explicit" } : {}),
        });
        pinnedFiles.set(entry.name, {
          main: entry.instructions,
          files: Object.freeze({ ...entry.files }),
          localOnly: entry.sourceKind === "bundled" ||
            (entry.sourceKind === "repo" && entry.repoScope === "local" && entry.sourceHostEnvironmentId === environmentId),
        });
      }
    }
    const rules = ruleSections.join("\n\n");
    return {
      revision: String(rev),
      numericRevision: rev,
      rules,
      instructions: activeEntries.filter(row => effectiveRoleMode(row, "work") === "always")
        .map(({ name, instructions }) => ({ name, instructions })),
      skills: skillSummaries,
      entries: activeEntries,
      whyById,
      isSkillLocalOnly(skillName) {
        return pinnedFiles.get(skillName)?.localOnly === true;
      },
      readSkill(skillName, path) {
        const pinned = pinnedFiles.get(skillName);
        if (!pinned) return undefined;
        if (path === undefined || path === "SKILL.md") return pinned.main;
        if (!isValidRelativeSkillPath(path)) return undefined;
        const content = pinned.files[path];
        return typeof content === "string" ? content : undefined;
      },
    };
  }

  function lastChange(s = DEFAULT_SPACE) {
    const row = sql.get`SELECT revision, change FROM tet_guide_undo WHERE spaceId=${s}`;
    if (!row) return undefined;
    return { ...JSON.parse(row.change), revision: row.revision };
  }

  function write(s, messageId, args, baseRevision, restoring, environmentId = null) {
    const {
      action,
      kind,
      name: rawName,
      purpose: rawPurpose,
      instructions: rawInstructions,
      files: rawFiles,
      forRoles: rawForRoles,
      hosts: rawHosts,
      harnesses: rawHarnesses,
      invocation: rawInvocation,
      enabled: rawEnabled,
    } = args ?? {};
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!["instruction", "skill"].includes(kind) || !name || name.length > MAX_NAME_CHARS) {
      fail(400, "Enter a valid rule or skill name.");
    }
    if (!["save", "remove", "enable", "disable"].includes(action)) {
      fail(400, "Unsupported guidance action.");
    }
    if (kind === "skill" && BUILT_IN_PROCEDURES.some(row => row.name === name)) {
      fail(409, "Built-in skill.");
    }
    const now = revision(s);
    const old = sql.get`SELECT id, revision, purpose, body, files_json, enabled, source,
      for_roles, hosts_json, harnesses_json, invocation
      FROM tet_guides WHERE spaceId=${s} AND kind=${kind} AND name=${name}`;
    const disabledBundled = s === DEFAULT_SPACE
      ? sql.get`SELECT revision FROM tet_guide_disabled_sources
          WHERE spaceId=${s} AND source='bundled' AND kind=${kind} AND name=${name}`
      : null;
    const listOpts = environmentId ? { environmentId, excludeForeignLocal: true } : {};
    const effective = listEntries(s, listOpts).find(row => row.kind === kind && row.name === name);
    const bundledItem = s === DEFAULT_SPACE ? bundledByKey.get(`${kind}\0${name}`) : null;
    const ts = Date.now();

    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0 || baseRevision > now ||
        (old?.revision ?? 0) > baseRevision || (disabledBundled?.revision ?? 0) > baseRevision ||
        (!restoring && (effective?.revision ?? 0) > baseRevision)) {
      fail(409, "This entry changed. Reload it before applying your draft.");
    }
    if (old?.body != null && old.source && old.source !== "native") {
      fail(403, "This entry comes from an attached Git repository. Edit it there instead.");
    }

    if (!restoring && !old?.body && effective?.sourceKind === "repo") {
      fail(403, "This entry comes from an attached Git repository. Edit it there instead.");
    }

    // Operations targeting a bundled entry (no active native override exists).
    const targetingBundled = !old?.body && (effective?.sourceKind === "bundled" || (restoring && (action === "enable" || action === "disable") && !!bundledItem));
    if (targetingBundled) {
      if (action === "remove") {
        fail(403, "Bundled defaults cannot be removed. Disable it or override it instead.");
      }
      if (action === "disable" || action === "enable") {
        const nextEnabled = action === "enable";
        const nextRev = bumpRevision(s);
        db.exec("SAVEPOINT write_toggle_bundled");
        try {
          if (nextEnabled) {
            sql.run`DELETE FROM tet_guide_disabled_sources
              WHERE spaceId=${s} AND source='bundled' AND kind=${kind} AND name=${name}`;
            if (!restoring) checkBudgets(s);
          } else {
            sql.run`INSERT INTO tet_guide_disabled_sources(spaceId, source, kind, name, revision, updated_at)
              VALUES (${s}, 'bundled', ${kind}, ${name}, ${nextRev}, ${ts})
              ON CONFLICT(spaceId, source, kind, name) DO UPDATE SET
                revision=excluded.revision, updated_at=excluded.updated_at`;
          }
          db.exec("RELEASE write_toggle_bundled");
        } catch (error) {
          db.exec("ROLLBACK TO write_toggle_bundled; RELEASE write_toggle_bundled");
          throw error;
        }
        return {
          [nextEnabled ? "enabled" : "disabled"]: name,
          kind,
          name,
          enabled: nextEnabled,
          source: "bundled",
          sourceKind: "bundled",
          targetLayer: "bundled",
          revision: nextRev,
        };
      }
      // action === "save" on a bundled entry creates a native override inheriting bundled filters.
    }

    if (action === "remove") {
      if (!old?.body) fail(404, "Guidance entry unavailable.");
      const nextRev = bumpRevision(s);
      // Keep a tombstone for offline drafts. Recreating the name cannot restore an old grant.
      sql.run`UPDATE tet_guides SET purpose=NULL, body=NULL, files_json=NULL, messageId=NULL,
        enabled=1, revision=${nextRev}, updated_at=${ts}
        WHERE spaceId=${s} AND kind=${kind} AND name=${name}`;
      const revealed = listEntries(s, listOpts).find(row => row.kind === kind && row.name === name);
      return {
        removed: name,
        kind,
        name,
        revision: nextRev,
        ...(revealed?.sourceKind === "bundled" ? { restoredBundled: true } : {}),
        ...(revealed?.sourceKind === "repo" ? { restoredRepo: true } : {}),
      };
    }

    if (action === "enable" || action === "disable") {
      if (!old?.body) fail(404, "Guidance entry unavailable.");
      const nextEnabled = action === "enable" ? 1 : 0;
      const nextRev = bumpRevision(s);
      db.exec("SAVEPOINT write_toggle_guidance");
      try {
        sql.run`UPDATE tet_guides SET enabled=${nextEnabled}, revision=${nextRev}, updated_at=${ts}
          WHERE spaceId=${s} AND kind=${kind} AND name=${name}`;
        if (!restoring && nextEnabled === 1) checkBudgets(s);
        db.exec("RELEASE write_toggle_guidance");
      } catch (error) {
        db.exec("ROLLBACK TO write_toggle_guidance; RELEASE write_toggle_guidance");
        throw error;
      }
      return {
        [action === "enable" ? "enabled" : "disabled"]: name,
        kind,
        name,
        enabled: nextEnabled === 1,
        revision: nextRev,
      };
    }

    const instructions = typeof rawInstructions === "string" ? rawInstructions.trim() : "";
    const purpose = typeof rawPurpose === "string" ? rawPurpose.trim() : "";
    if (!instructions || Buffer.byteLength(instructions, "utf8") > MAX_FILE_BYTES) {
      fail(400, "Provide instructions within the 64 KiB limit.");
    }
    if (kind === "skill" && (!purpose || purpose.length > MAX_PURPOSE_CHARS)) {
      fail(400, "Provide a purpose for each skill (up to 1,024 characters).");
    }
    if (purpose.length > MAX_PURPOSE_CHARS) {
      fail(400, "Purpose exceeds 1,024 characters.");
    }
    const seededFromBundled = !old?.body && effective?.sourceKind === "bundled" ? bundledItem : null;
    const files = kind === "skill"
      ? (rawFiles !== undefined
          ? normalizeFiles(rawFiles)
          : old?.body
            ? parseJsonOr(old.files_json, {})
            : seededFromBundled
              ? { ...seededFromBundled.files }
              : {})
      : {};
    const filesJson = Object.keys(files).length ? JSON.stringify(files) : null;
    const id = old?.body ? old.id : randomBytes(16).toString("hex");
    const forRoles = rawForRoles !== undefined
      ? serializeForRoles(normalizeForRoles(rawForRoles))
      : old?.body
        ? old.for_roles
        : seededFromBundled
          ? serializeForRoles(seededFromBundled.forRoles)
          : "all";
    if (conflictsWithBuiltInProcedure(kind, name, parseForRoles(forRoles))) {
      fail(409, "Built-in skill.");
    }
    const hosts = rawHosts !== undefined
      ? normalizeStringList(rawHosts)
      : old?.body
        ? parseJsonOr(old.hosts_json, null)
        : seededFromBundled
          ? seededFromBundled.hosts
          : null;
    const harnesses = rawHarnesses !== undefined
      ? normalizeStringList(rawHarnesses)
      : old?.body
        ? parseJsonOr(old.harnesses_json, null)
        : seededFromBundled
          ? seededFromBundled.harnesses
          : null;
    const invocation = rawInvocation !== undefined
      ? normalizeInvocation(rawInvocation)
      : old?.body
        ? (old.invocation || "auto")
        : seededFromBundled
          ? (seededFromBundled.invocation || "auto")
          : "auto";
    if (rawEnabled !== undefined && typeof rawEnabled !== "boolean") {
      fail(400, "Invalid enabled flag.");
    }
    const enabled = rawEnabled !== undefined
      ? (rawEnabled ? 1 : 0)
      : (old?.body ? old.enabled : 1);
    const nextRev = bumpRevision(s);
    db.exec("SAVEPOINT write_save_guidance");
    try {
      sql.run`INSERT INTO tet_guides(spaceId, kind, name, purpose, body, messageId, id, revision,
        files_json, enabled, source, for_roles, hosts_json, harnesses_json, invocation, updated_at, source_meta_json)
        VALUES (${s}, ${kind}, ${name}, ${purpose}, ${instructions}, ${messageId}, ${id}, ${nextRev},
          ${filesJson}, ${enabled}, 'native', ${forRoles},
          ${hosts ? JSON.stringify(hosts) : null},
          ${harnesses ? JSON.stringify(harnesses) : null},
          ${invocation}, ${ts}, NULL)
        ON CONFLICT(spaceId, kind, name) DO UPDATE SET
          purpose=excluded.purpose,
          body=excluded.body,
          messageId=excluded.messageId,
          id=excluded.id,
          revision=excluded.revision,
          files_json=excluded.files_json,
          enabled=excluded.enabled,
          source='native',
          for_roles=excluded.for_roles,
          hosts_json=excluded.hosts_json,
          harnesses_json=excluded.harnesses_json,
          invocation=excluded.invocation,
          updated_at=excluded.updated_at,
          source_meta_json=NULL`;
      if (!restoring) checkBudgets(s);
      db.exec("RELEASE write_save_guidance");
    } catch (error) {
      db.exec("ROLLBACK TO write_save_guidance; RELEASE write_save_guidance");
      throw error;
    }
    return {
      saved: name,
      kind,
      name,
      revision: nextRev,
      ...(seededFromBundled ? { overridesBundled: true } : {}),
    };
  }

  // Private Tet tools deliberately omit output in SDK history. Keep confirmed writes
  // with their owner message, separately from the single replaceable Undo record.
  function writes(s, { environmentId, threadId, messageIds } = {}) {
    if (!environmentId || !threadId || !Array.isArray(messageIds) || !messageIds.length) return [];
    return sql.all`SELECT messageId, result FROM tet_guide_writes
      WHERE spaceId=${s} AND environmentId=${environmentId} AND threadId=${threadId}
        AND messageId IN (SELECT value FROM json_each(${JSON.stringify(messageIds)}))
      ORDER BY revision`.map(row => ({ messageId: row.messageId, ...JSON.parse(row.result) }));
  }

  function wroteAnotherEntry(s, { environmentId, threadId, runId }, kind, name) {
    if (!environmentId || !threadId || !runId) return false;
    return !!sql.get`SELECT 1 FROM tet_guide_writes WHERE spaceId=${s} AND environmentId=${environmentId}
      AND threadId=${threadId} AND runId=${runId} AND (result->>'kind'!=${kind} OR result->>'name'!=${name}) LIMIT 1`;
  }

  function edit(s = DEFAULT_SPACE, messageId, args, baseRevision, { restoring = false, environmentId, threadId, runId } = {}) {
    const { kind, name, action } = args ?? {};
    const listOpts = environmentId ? { environmentId, excludeForeignLocal: true } : {};
    db.exec("SAVEPOINT edit_guidance");
    try {
      const beforeNative = sql.get`SELECT purpose, body, files_json, enabled, for_roles, hosts_json, harnesses_json, invocation
        FROM tet_guides WHERE spaceId=${s} AND kind=${kind} AND name=${name} AND body IS NOT NULL`;
      const beforeEffective = listEntries(s, listOpts).find(row => row.kind === kind && row.name === name);
      const before = beforeNative
        ? {
            purpose: beforeNative.purpose ?? "",
            instructions: beforeNative.body,
            files: parseJsonOr(beforeNative.files_json, {}),
            enabled: beforeNative.enabled !== 0,
            forRoles: parseForRoles(beforeNative.for_roles),
            hosts: parseJsonOr(beforeNative.hosts_json, null),
            harnesses: parseJsonOr(beforeNative.harnesses_json, null),
            invocation: beforeNative.invocation === "explicit" ? "explicit" : "auto",
          }
        : beforeEffective?.sourceKind === "bundled"
          ? {
              purpose: beforeEffective.purpose ?? "",
              instructions: beforeEffective.instructions,
              files: beforeEffective.files ?? {},
              enabled: beforeEffective.enabled !== false,
              forRoles: beforeEffective.forRoles,
            }
          : undefined;
      const restoreToBundled = !beforeNative && beforeEffective?.sourceKind === "bundled" && action === "save";
      const result = write(s, messageId, args, baseRevision, restoring, environmentId);
      const afterNative = sql.get`SELECT purpose, body, files_json, enabled, for_roles, hosts_json, harnesses_json, invocation
        FROM tet_guides WHERE spaceId=${s} AND kind=${kind} AND name=${name} AND body IS NOT NULL`;
      const afterEffective = listEntries(s, listOpts).find(row => row.kind === kind && row.name === name);
      const after = afterNative
        ? {
            purpose: afterNative.purpose ?? "",
            instructions: afterNative.body,
            files: parseJsonOr(afterNative.files_json, {}),
            enabled: afterNative.enabled !== 0,
            forRoles: parseForRoles(afterNative.for_roles),
          }
        : afterEffective?.sourceKind === "bundled" && (action === "enable" || action === "disable")
          ? {
              purpose: afterEffective.purpose ?? "",
              instructions: afterEffective.instructions,
              files: afterEffective.files ?? {},
              enabled: afterEffective.enabled !== false,
              forRoles: afterEffective.forRoles,
            }
          : undefined;
      sql.run`DELETE FROM tet_guide_undo WHERE spaceId=${s}`;
      if (!restoring) {
        const change = JSON.stringify({
          kind,
          name,
          action,
          before,
          after,
          ...(result.targetLayer === "bundled"
            ? { targetLayer: "bundled", beforeEnabled: beforeEffective?.enabled !== false }
            : {}),
          ...(restoreToBundled ? { restoreToBundled: true } : {}),
        });
        sql.run`INSERT INTO tet_guide_undo VALUES (${s}, ${revision(s)}, ${change})`;
      }
      const status = { save: "saved", remove: "removed", enable: "enabled", disable: "disabled" }[action];
      const confirmed = { ...result, before, after, status, undoRevision: restoring ? undefined : result.revision };
      if (environmentId && threadId && messageId) {
        const receipt = JSON.stringify(confirmed);
        sql.run`INSERT INTO tet_guide_writes VALUES (${s},${environmentId},${threadId},${runId ?? null},
          ${messageId},${result.revision},${receipt})`;
      }
      db.exec("RELEASE edit_guidance");
      return confirmed;
    } catch (error) {
      db.exec("ROLLBACK TO edit_guidance; RELEASE edit_guidance");
      throw error;
    }
  }

  function undo(s = DEFAULT_SPACE, expected) {
    const row = sql.get`SELECT * FROM tet_guide_undo WHERE spaceId=${s}`;
    if (!row || row.revision !== expected || expected !== revision(s)) {
      fail(409, "Rules & Skills changed. Check it again.");
    }
    const { kind, name, before, targetLayer, beforeEnabled, restoreToBundled } = JSON.parse(row.change);
    if (targetLayer === "bundled") {
      return edit(
        s,
        null,
        { kind, name, action: beforeEnabled ? "enable" : "disable" },
        expected,
        { restoring: true },
      );
    }
    return edit(
      s,
      null,
      before && !restoreToBundled
        ? {
            kind,
            name,
            action: "save",
            purpose: before.purpose,
            instructions: before.instructions,
            files: before.files,
            enabled: before.enabled,
            forRoles: before.forRoles ?? "tet",
            hosts: before.hosts,
            harnesses: before.harnesses,
            invocation: before.invocation,
          }
        : { kind, name, action: "remove" },
      expected,
      { restoring: true },
    );
  }

  function createProposal({ spaceId = DEFAULT_SPACE, environmentId, threadId = null, runId = null, messageId, kind, name, action, purpose, instructions, files, forRoles, reason, before, baseRevision }) {
    const id = randomBytes(16).toString("hex");
    const payload = {
      environmentId, messageId,
      purpose: purpose ?? "",
      instructions: instructions ?? "",
      ...(files ? { files } : {}),
      ...(forRoles !== undefined ? { forRoles } : {}),
      ...(before ? { before } : {}),
    };
    sql.run`INSERT INTO tet_guide_proposals(id, spaceId, threadId, runId, kind, name, action, payload_json, reason, base_revision, created_at)
      VALUES (${id}, ${spaceId}, ${threadId}, ${runId}, ${kind}, ${name}, ${action},
        ${JSON.stringify(payload)}, ${reason ?? null}, ${baseRevision}, ${Date.now()})`;
    // Keep pending proposals bounded.
    sql.run`DELETE FROM tet_guide_proposals WHERE spaceId=${spaceId} AND id NOT IN (
      SELECT id FROM tet_guide_proposals WHERE spaceId=${spaceId} ORDER BY created_at DESC LIMIT 32
    )`;
    return id;
  }

  function resolveProposal(spaceId = DEFAULT_SPACE, proposalId, approve, context) {
    const row = sql.get`SELECT * FROM tet_guide_proposals WHERE spaceId=${spaceId} AND id=${proposalId}`;
    if (!row) fail(404, "Proposal is no longer available.");
    const payload = parseJsonOr(row.payload_json, {});
    if (context && (context.threadId !== row.threadId || context.environmentId !== payload.environmentId))
      fail(404, "Proposal is no longer available.");
    if (!approve) {
      sql.run`DELETE FROM tet_guide_proposals WHERE id=${proposalId}`;
      return { dismissed: proposalId };
    }
    const args = {
      action: row.action,
      kind: row.kind,
      name: row.name,
      ...(row.action === "save"
        ? {
            purpose: payload.purpose,
            instructions: payload.instructions,
            ...(payload.files ? { files: payload.files } : {}),
            ...(payload.forRoles !== undefined ? { forRoles: payload.forRoles } : {}),
          }
        : {}),
    };
    const result = edit(spaceId, payload.messageId || row.runId || proposalId, args, row.base_revision,
      { environmentId: payload.environmentId, threadId: row.threadId, runId: row.runId });
    sql.run`DELETE FROM tet_guide_proposals WHERE id=${proposalId}`;
    return result;
  }

  // ---- Git repository source management (isolated per source_id namespace) ----

  function listRepoSources(spaceId = DEFAULT_SPACE) {
    const rows = sql.all`SELECT s.*, (SELECT count(*) FROM tet_guide_repo_entries e
      WHERE e.source_id = s.source_id AND e.spaceId = s.spaceId) AS entry_count
      FROM tet_guide_repo_sources s WHERE s.spaceId=${spaceId}
      ORDER BY s.attach_order ASC, s.source_id ASC`;
    return rows.map(row => formatRepoSourceRow(row, row.entry_count ?? 0));
  }

  function getRepoSource(sourceId) {
    validateSourceId(sourceId);
    const row = sql.get`SELECT s.*, (SELECT count(*) FROM tet_guide_repo_entries e
      WHERE e.source_id = s.source_id AND e.spaceId = s.spaceId) AS entry_count
      FROM tet_guide_repo_sources s WHERE s.source_id=${sourceId}`;
    return row ? formatRepoSourceRow(row, row.entry_count ?? 0) : null;
  }

  function upsertRepoSource({
    sourceId,
    spaceId = DEFAULT_SPACE,
    repoUrl,
    branch = "main",
    subpath = "",
    scope = "local",
    hostEnvironmentId = null,
    hostName = null,
    expectedOwnerEnvironmentId = null,
    requireSynced = false,
  }) {
    validateSourceId(sourceId);
    if (typeof repoUrl !== "string" || !repoUrl.trim() || repoUrl.length > 1024) {
      fail(400, "Enter a valid Git repository URL.");
    }
    if (typeof branch !== "string" || !branch.trim() || branch.length > 256) {
      fail(400, "Enter a valid Git branch name.");
    }
    if (!["local", "sync"].includes(scope)) fail(400, "Invalid Git source scope.");
    const cleanSubpath = normalizeSubpath(subpath);
    const ts = Date.now();
    const existing = sql.get`SELECT attach_order, scope, host_environment_id FROM tet_guide_repo_sources WHERE source_id=${sourceId}`;
    if (expectedOwnerEnvironmentId) {
      if (existing && existing.host_environment_id !== expectedOwnerEnvironmentId) {
        fail(403, "This Git source belongs to another computer.");
      }
      if (requireSynced && existing && existing.scope !== "sync") {
        fail(403, "Cannot modify a local-only Git source through an import route.");
      }
    }
    const nextOrder = existing
      ? existing.attach_order
      : (sql.get`SELECT coalesce(max(attach_order), 0) AS value FROM tet_guide_repo_sources`.value + 1);
    sql.run`INSERT INTO tet_guide_repo_sources(source_id, spaceId, repo_url, branch, subpath, scope,
      host_environment_id, host_name, attach_order, created_at, updated_at)
      VALUES (${sourceId}, ${spaceId}, ${repoUrl.trim()}, ${branch.trim()}, ${cleanSubpath}, ${scope},
        ${hostEnvironmentId}, ${hostName}, ${nextOrder}, ${ts}, ${ts})
      ON CONFLICT(source_id) DO UPDATE SET
        repo_url=excluded.repo_url,
        branch=excluded.branch,
        subpath=excluded.subpath,
        scope=excluded.scope,
        host_environment_id=coalesce(excluded.host_environment_id, tet_guide_repo_sources.host_environment_id),
        host_name=coalesce(excluded.host_name, tet_guide_repo_sources.host_name),
        updated_at=excluded.updated_at`;
    if (existing && existing.scope !== scope) {
      bumpRevision(spaceId);
    }
    return getRepoSource(sourceId);
  }

  function reconcileRepoSource(
    sourceId,
    {
      spaceId = DEFAULT_SPACE,
      repoUrl,
      branch = "main",
      subpath = "",
      scope = "local",
      hostEnvironmentId = null,
      hostName = null,
      expectedOwnerEnvironmentId = null,
      requireSynced = false,
      commitSha,
      entries = [],
      fetchedAt = Date.now(),
    },
  ) {
    validateSourceId(sourceId);
    if (typeof commitSha !== "string" || !/^[0-9a-f]{7,64}$/i.test(commitSha)) {
      fail(400, "Invalid commit SHA.");
    }
    if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) {
      fail(400, "Invalid repository entries payload.");
    }
    db.exec("SAVEPOINT reconcile_repo_source");
    try {
      upsertRepoSource({
        sourceId,
        spaceId,
        repoUrl,
        branch,
        subpath,
        scope,
        hostEnvironmentId,
        hostName,
        expectedOwnerEnvironmentId,
        requireSynced,
      });
      const nextRev = bumpRevision(spaceId);
      sql.run`DELETE FROM tet_guide_repo_entries WHERE source_id=${sourceId} AND spaceId=${spaceId}`;
      const seen = new Set();
      for (const entry of entries) {
        const kind = entry?.kind;
        const name = typeof entry?.name === "string" ? entry.name.trim() : "";
        const instructions = typeof entry?.instructions === "string" ? entry.instructions.trim() : "";
        const purpose = typeof entry?.purpose === "string" ? entry.purpose.trim() : "";
        if (!["instruction", "skill"].includes(kind) || !name || name.length > MAX_NAME_CHARS) {
          fail(400, `Invalid entry name in repository ${sourceId}.`);
        }
        const normalizedRoles = normalizeForRoles(entry.forRoles, kind === "skill" ? "work" : "all");
        if (conflictsWithBuiltInProcedure(kind, name, normalizedRoles)) {
          fail(409, `Repository entry '${name}' conflicts with a built-in Tet procedure.`);
        }
        if (!instructions || Buffer.byteLength(instructions, "utf8") > MAX_FILE_BYTES) {
          fail(400, `Entry '${name}' exceeds the 64 KiB text limit.`);
        }
        if (kind === "skill" && (!purpose || purpose.length > MAX_PURPOSE_CHARS)) {
          fail(400, `Skill '${name}' requires a purpose within ${MAX_PURPOSE_CHARS} characters.`);
        }
        const key = `${kind}\0${name}`;
        if (seen.has(key)) fail(400, `Duplicate entry '${name}' in repository ${sourceId}.`);
        seen.add(key);
        const files = kind === "skill" ? normalizeFiles(entry.files) : {};
        const filesJson = Object.keys(files).length ? JSON.stringify(files) : null;
        const forRoles = serializeForRoles(normalizedRoles);
        const hosts = normalizeStringList(entry.hosts);
        const harnesses = normalizeStringList(entry.harnesses);
        const invocation = kind === "skill" ? normalizeInvocation(entry.invocation) : "auto";
        const id = typeof entry.id === "string" && /^[a-f0-9]{32}$/.test(entry.id)
          ? entry.id
          : randomBytes(16).toString("hex");
        sql.run`INSERT INTO tet_guide_repo_entries(source_id, spaceId, kind, name, id, revision,
          purpose, body, files_json, for_roles, hosts_json, harnesses_json, invocation, commit_sha, updated_at)
          VALUES (${sourceId}, ${spaceId}, ${kind}, ${name}, ${id}, ${nextRev}, ${purpose}, ${instructions},
            ${filesJson}, ${forRoles}, ${hosts ? JSON.stringify(hosts) : null},
            ${harnesses ? JSON.stringify(harnesses) : null}, ${invocation}, ${commitSha}, ${fetchedAt})`;
      }
      sql.run`UPDATE tet_guide_repo_sources SET commit_sha=${commitSha}, last_fetched_at=${fetchedAt},
        last_error=NULL, last_error_sha=NULL, last_error_file=NULL, updated_at=${fetchedAt}
        WHERE source_id=${sourceId}`;
      checkBudgets(spaceId);
      db.exec("RELEASE reconcile_repo_source");
      return {
        source: getRepoSource(sourceId),
        entryCount: entries.length,
        revision: revision(spaceId),
      };
    } catch (error) {
      db.exec("ROLLBACK TO reconcile_repo_source; RELEASE reconcile_repo_source");
      throw error;
    }
  }

  function recordRepoSourceError(sourceId, { error, commitSha = null, filePath = null, fetchedAt = Date.now() }) {
    validateSourceId(sourceId);
    const message = String(error?.message ?? error ?? "Repository validation failed.").slice(0, 1024);
    sql.run`UPDATE tet_guide_repo_sources SET last_error=${message},
      last_error_sha=${commitSha}, last_error_file=${filePath},
      last_fetched_at=${fetchedAt}, updated_at=${fetchedAt}
      WHERE source_id=${sourceId}`;
    return getRepoSource(sourceId);
  }

  function removeRepoSource(sourceId, spaceId = DEFAULT_SPACE, { expectedOwnerEnvironmentId = null, requireSynced = false } = {}) {
    validateSourceId(sourceId);
    db.exec("SAVEPOINT remove_repo_source");
    try {
      const existing = sql.get`SELECT host_environment_id, scope FROM tet_guide_repo_sources WHERE source_id=${sourceId}`;
      if (expectedOwnerEnvironmentId && existing) {
        if (existing.host_environment_id !== expectedOwnerEnvironmentId) {
          fail(403, "This Git source belongs to another computer.");
        }
        if (requireSynced && existing.scope !== "sync") {
          fail(403, "Cannot remove a local-only Git source through an import route.");
        }
      }
      const existed = !!existing;
      const hadEntries = !!sql.get`SELECT 1 FROM tet_guide_repo_entries WHERE source_id=${sourceId} LIMIT 1`;
      sql.run`DELETE FROM tet_guide_repo_entries WHERE source_id=${sourceId}`;
      sql.run`DELETE FROM tet_guide_repo_sources WHERE source_id=${sourceId}`;
      const rev = existed || hadEntries ? bumpRevision(spaceId) : revision(spaceId);
      db.exec("RELEASE remove_repo_source");
      return { removed: sourceId, existed: existed || hadEntries, revision: rev };
    } catch (error) {
      db.exec("ROLLBACK TO remove_repo_source; RELEASE remove_repo_source");
      throw error;
    }
  }

  function removeRemoteSyncedSourcesNotIn(activeSourceIds, { localHostEnvironmentId = null, spaceId = DEFAULT_SPACE } = {}) {
    const keep = new Set(Array.isArray(activeSourceIds) ? activeSourceIds : []);
    const rows = sql.all`SELECT source_id, host_environment_id FROM tet_guide_repo_sources
      WHERE spaceId=${spaceId} AND scope='sync'`;
    const removed = [];
    for (const row of rows) {
      if (localHostEnvironmentId && row.host_environment_id === localHostEnvironmentId) continue;
      if (!keep.has(row.source_id)) {
        removeRepoSource(row.source_id, spaceId);
        removed.push(row.source_id);
      }
    }
    return { removed };
  }

  function hasLocalRepoEntries(spaceId = DEFAULT_SPACE) {
    return !!sql.get`SELECT 1 FROM tet_guide_repo_entries WHERE spaceId=${spaceId} LIMIT 1`;
  }

  function isInstanceMigrated(environmentId, instanceId) {
    return getMeta(`migrated_local_guidance:${environmentId}:${instanceId}`) === "1";
  }

  // One-time safe migration of legacy per-instance Seszat local_guidance rows.
  // Tracks completion per (environmentId, instanceId) so an unavailable provider or transient
  // error never skips migrating that instance later, and preserves driver & host scope so
  // migration never silently widens access.
  function importLegacyLocalGuidance(environmentId, groups) {
    let imported = 0;
    let marked = 0;
    db.exec("SAVEPOINT migrate_local_guidance");
    try {
      for (const group of groups ?? []) {
        const { driver, instanceId, entries = [] } = group ?? {};
        if (!driver) continue;
        const markerKey = instanceId
          ? `migrated_local_guidance:${environmentId}:${instanceId}`
          : `migrated_local_guidance:${environmentId}`;
        if (getMeta(markerKey) === "1") continue;
        for (const entry of entries) {
          const kind = entry.kind === "skill" ? "skill" : "instruction";
          const baseName = String(entry.name ?? "").trim();
          const instructions = String(entry.instructions ?? "").trim();
          const purpose = String(entry.purpose ?? "").trim();
          if (!baseName || !instructions || (kind === "skill" && !purpose)) continue;
          const existing = sql.get`SELECT body, purpose, harnesses_json, hosts_json, for_roles
            FROM tet_guides WHERE spaceId=${DEFAULT_SPACE} AND kind=${kind} AND name=${baseName} AND body IS NOT NULL`;
          if (existing) {
            const harnesses = parseJsonOr(existing.harnesses_json, null);
            const hosts = parseJsonOr(existing.hosts_json, null);
            if (
              existing.body === instructions &&
              (existing.purpose ?? "") === purpose &&
              existing.for_roles === "work" &&
              Array.isArray(harnesses) &&
              Array.isArray(hosts) &&
              hosts.includes(environmentId)
            ) {
              if (!harnesses.includes(driver)) {
                harnesses.push(driver);
                const nextRev = bumpRevision(DEFAULT_SPACE);
                sql.run`UPDATE tet_guides SET harnesses_json=${JSON.stringify(harnesses)}, revision=${nextRev}, updated_at=${Date.now()}
                  WHERE spaceId=${DEFAULT_SPACE} AND kind=${kind} AND name=${baseName}`;
              }
              continue;
            }
            const disambiguated = `${baseName} (${driver})`.slice(0, MAX_NAME_CHARS);
            const collision = sql.get`SELECT 1 FROM tet_guides WHERE spaceId=${DEFAULT_SPACE} AND kind=${kind} AND name=${disambiguated} AND body IS NOT NULL`;
            if (collision) continue;
            write(
              DEFAULT_SPACE,
              null,
              {
                action: "save",
                kind,
                name: disambiguated,
                purpose,
                instructions,
                forRoles: "work",
                hosts: [environmentId],
                harnesses: [driver],
              },
              revision(DEFAULT_SPACE),
              true,
            );
            imported++;
            continue;
          }
          write(
            DEFAULT_SPACE,
            null,
            {
              action: "save",
              kind,
              name: baseName,
              purpose,
              instructions,
              forRoles: "work",
              hosts: [environmentId],
              harnesses: [driver],
            },
            revision(DEFAULT_SPACE),
            true,
          );
          imported++;
        }
        setMeta(markerKey, "1");
        marked++;
      }
      db.exec("RELEASE migrate_local_guidance");
      return { imported, skipped: marked === 0 };
    } catch (error) {
      db.exec("ROLLBACK TO migrate_local_guidance; RELEASE migrate_local_guidance");
      throw error;
    }
  }

  // ---- Paired-host dated local cache, rollback & revocation pins, offline drafts ----

  function isRouteRetired(routeId) {
    return !!sql.get`SELECT 1 FROM tet_guide_retired_routes WHERE route_id=${routeId}`;
  }

  function cacheState(now = Date.now()) {
    const enabled = getCacheMeta("cache_enabled") === "1";
    const highestRevision = Number(getCacheMeta("highest_revision") ?? 0);
    const syncedAt = Number(getCacheMeta("synced_at") ?? 0);
    const maxAgeMs = Number(getCacheMeta("max_age_ms") ?? DEFAULT_CACHE_MAX_AGE_MS);
    const homeEnvironmentId = getCacheMeta("home_environment_id") ?? null;
    const routeId = getCacheMeta("route_id") ?? null;
    const retired = routeId ? isRouteRetired(routeId) : false;
    const ageMs = syncedAt > 0 ? Math.max(0, now - syncedAt) : Infinity;
    const valid = enabled && !retired && syncedAt > 0 && ageMs <= maxAgeMs;
    return {
      enabled,
      homeEnvironmentId,
      routeId,
      highestRevision,
      syncedAt: syncedAt || null,
      maxAgeMs,
      expired: enabled && syncedAt > 0 && ageMs > maxAgeMs,
      valid,
    };
  }

  function retireRoute(routeId, spaceId = DEFAULT_SPACE) {
    if (!routeId) return;
    db.exec("SAVEPOINT retire_route");
    try {
      sql.run`INSERT OR REPLACE INTO tet_guide_retired_routes(route_id, retired_at) VALUES (${routeId}, ${Date.now()})`;
      if (getCacheMeta("route_id") === routeId) {
        sql.run`DELETE FROM tet_guides WHERE spaceId=${spaceId}`;
        sql.run`DELETE FROM tet_guide_undo WHERE spaceId=${spaceId}`;
        setCacheMeta("cache_enabled", "0");
        setCacheMeta("synced_at", null);
        setCacheMeta("route_id", null);
      }
      db.exec("RELEASE retire_route");
    } catch (error) {
      db.exec("ROLLBACK TO retire_route; RELEASE retire_route");
      throw error;
    }
  }

  function reconcileActiveRoutes(activeRouteIds, spaceId = DEFAULT_SPACE) {
    const activeSet = new Set(Array.isArray(activeRouteIds) ? activeRouteIds : []);
    const cachedRouteId = getCacheMeta("route_id");
    if (cachedRouteId && !activeSet.has(cachedRouteId)) {
      retireRoute(cachedRouteId, spaceId);
      return { retired: [cachedRouteId] };
    }
    return { retired: [] };
  }

  // A home never goes back on the same grant. When the owner starts sync again, whatever the home has now counts.
  function knownRevision(routeId, homeEnvironmentId) {
    const known = getCacheMeta("route_id") === routeId &&
      (!homeEnvironmentId || getCacheMeta("home_environment_id") === homeEnvironmentId);
    return known ? Number(getCacheMeta("highest_revision") ?? 0) : 0;
  }

  function touchSyncedSnapshot({
    routeId,
    homeEnvironmentId,
    revision: remoteRevision,
    syncedAt = Date.now(),
  }) {
    if (!routeId || isRouteRetired(routeId)) fail(403, "Sync access was revoked.");
    if (!Number.isSafeInteger(remoteRevision) || remoteRevision < 0) {
      fail(400, "Invalid synced snapshot revision.");
    }
    const highest = knownRevision(routeId, homeEnvironmentId);
    if (remoteRevision < highest) fail(409, "Rejected stale Rules & Skills snapshot.");
    setCacheMeta("route_id", routeId);
    if (homeEnvironmentId) setCacheMeta("home_environment_id", homeEnvironmentId);
    setCacheMeta("highest_revision", Math.max(highest, remoteRevision));
    setCacheMeta("synced_at", syncedAt);
    return cacheState(syncedAt);
  }

  function applySyncedSnapshot({
    routeId,
    homeEnvironmentId,
    spaceId = DEFAULT_SPACE,
    revision: remoteRevision,
    entries = [],
    cache = false,
    maxAgeMs = DEFAULT_CACHE_MAX_AGE_MS,
    syncedAt = Date.now(),
  }) {
    if (!routeId || isRouteRetired(routeId)) fail(403, "Sync access was revoked.");
    if (!Number.isSafeInteger(remoteRevision) || remoteRevision < 0) {
      fail(400, "Invalid synced snapshot revision.");
    }
    const highest = knownRevision(routeId, homeEnvironmentId);
    if (remoteRevision < highest) fail(409, "Rejected stale Rules & Skills snapshot.");
    db.exec("SAVEPOINT apply_sync_snapshot");
    try {
      setCacheMeta("route_id", routeId);
      if (homeEnvironmentId) setCacheMeta("home_environment_id", homeEnvironmentId);
      setCacheMeta("highest_revision", Math.max(highest, remoteRevision));
      setCacheMeta("max_age_ms", maxAgeMs);
      setCacheMeta("cache_enabled", cache ? "1" : "0");
      setCacheMeta("synced_at", cache ? syncedAt : null);
      sql.run`DELETE FROM tet_guides WHERE spaceId=${spaceId}`;
      if (cache) {
        for (const entry of entries) {
          const filesJson = entry.files && Object.keys(entry.files).length
            ? JSON.stringify(normalizeFiles(entry.files))
            : null;
          const sourceMeta = {
            ...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
            ...(entry.repoUrl ? { repoUrl: entry.repoUrl } : {}),
            ...(entry.branch ? { branch: entry.branch } : {}),
            ...(entry.subpath ? { subpath: entry.subpath } : {}),
            ...(entry.commitSha ? { commitSha: entry.commitSha } : {}),
            ...(entry.repoScope ? { repoScope: entry.repoScope } : {}),
            ...(entry.sourceHostEnvironmentId ? { sourceHostEnvironmentId: entry.sourceHostEnvironmentId } : {}),
            ...(entry.sourceHostName ? { sourceHostName: entry.sourceHostName } : {}),
            ...(entry.overridesBundled ? { overridesBundled: true } : {}),
            ...(entry.repoCollision ? { repoCollision: true } : {}),
            ...(Array.isArray(entry.shadowed) && entry.shadowed.length ? { shadowed: entry.shadowed } : {}),
          };
          const sourceMetaJson = Object.keys(sourceMeta).length ? JSON.stringify(sourceMeta) : null;
          sql.run`INSERT INTO tet_guides(spaceId, kind, name, purpose, body, messageId, id, revision,
            files_json, enabled, source, for_roles, hosts_json, harnesses_json, invocation, updated_at, source_meta_json)
            VALUES (${spaceId}, ${entry.kind}, ${entry.name}, ${entry.purpose ?? ""}, ${entry.instructions},
              NULL, ${entry.id}, ${entry.revision ?? remoteRevision}, ${filesJson},
              ${entry.enabled === false ? 0 : 1}, ${entry.source || "native"},
              ${serializeForRoles(normalizeForRoles(entry.forRoles, "all"))},
              ${entry.hosts ? JSON.stringify(entry.hosts) : null},
              ${entry.harnesses ? JSON.stringify(entry.harnesses) : null},
              ${entry.invocation === "explicit" ? "explicit" : "auto"},
              ${entry.updatedAt ?? syncedAt}, ${sourceMetaJson})`;
        }
      }
      db.exec("RELEASE apply_sync_snapshot");
    } catch (error) {
      db.exec("ROLLBACK TO apply_sync_snapshot; RELEASE apply_sync_snapshot");
      throw error;
    }
    return cacheState(syncedAt);
  }

  function queueDraft({ spaceId = DEFAULT_SPACE, kind, name, action, purpose, instructions, files, baseRevision }) {
    if (!["instruction", "skill"].includes(kind) || typeof name !== "string" || !name.trim()) {
      fail(400, "Invalid draft entry.");
    }
    if (!["save", "remove", "enable", "disable"].includes(action)) {
      fail(400, "Invalid draft action.");
    }
    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) {
      fail(400, "Offline draft requires a base revision.");
    }
    const id = randomBytes(16).toString("hex");
    const payload = {
      ...(purpose !== undefined ? { purpose } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(files !== undefined ? { files: normalizeFiles(files) } : {}),
    };
    sql.run`INSERT INTO tet_guide_drafts(id, spaceId, kind, name, action, payload_json, base_revision, status, conflict_json, created_at)
      VALUES (${id}, ${spaceId}, ${kind}, ${name.trim()}, ${action}, ${JSON.stringify(payload)},
        ${baseRevision}, 'queued', NULL, ${Date.now()})`;
    return { id, spaceId, kind, name: name.trim(), action, ...payload, baseRevision, status: "queued" };
  }

  function listDrafts(spaceId = DEFAULT_SPACE) {
    return sql.all`SELECT * FROM tet_guide_drafts WHERE spaceId=${spaceId} ORDER BY created_at ASC`.map(row => ({
      id: row.id,
      spaceId: row.spaceId,
      kind: row.kind,
      name: row.name,
      action: row.action,
      ...parseJsonOr(row.payload_json, {}),
      baseRevision: row.base_revision,
      status: row.status,
      conflict: parseJsonOr(row.conflict_json, null),
      createdAt: row.created_at,
    }));
  }

  function discardDraft(id) {
    sql.run`DELETE FROM tet_guide_drafts WHERE id=${id}`;
  }

  async function reconcileDrafts(submit, spaceId = DEFAULT_SPACE) {
    const queued = listDrafts(spaceId).filter(d => d.status === "queued");
    const applied = [];
    const conflicts = [];
    for (const draft of queued) {
      const response = await submit(draft);
      if (response.status === 200) {
        discardDraft(draft.id);
        applied.push(draft.id);
      } else if (response.status === 409) {
        const conflict = { error: response.data?.error ?? "This entry changed.", latest: response.data?.latest ?? null };
        sql.run`UPDATE tet_guide_drafts SET status='conflict', conflict_json=${JSON.stringify(conflict)} WHERE id=${draft.id}`;
        conflicts.push({ ...draft, status: "conflict", conflict });
      } else {
        // Leave queued on transient errors (503) or fail on 403.
        if (response.status === 403) {
          sql.run`UPDATE tet_guide_drafts SET status='denied', conflict_json=${JSON.stringify({ error: response.data?.error ?? "Access unavailable." })} WHERE id=${draft.id}`;
        }
        break;
      }
    }
    return { applied, conflicts };
  }

  return {
    revision,
    list: listEntries,
    entriesForWorkHost,
    listForRole,
    snapshot,
    compileForWork,
    lastChange,
    edit,
    undo,
    createProposal,
    listProposals,
    writes,
    wroteAnotherEntry,
    resolveProposal,
    listRepoSources,
    getRepoSource,
    upsertRepoSource,
    reconcileRepoSource,
    recordRepoSourceError,
    removeRepoSource,
    removeRemoteSyncedSourcesNotIn,
    hasLocalRepoEntries,
    isInstanceMigrated,
    importLegacyLocalGuidance,
    isRouteRetired,
    cacheState,
    retireRoute,
    reconcileActiveRoutes,
    touchSyncedSnapshot,
    applySyncedSnapshot,
    queueDraft,
    listDrafts,
    discardDraft,
    reconcileDrafts,
  };
}
