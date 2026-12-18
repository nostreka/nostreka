// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from "node:crypto";
import { fail } from "./seszat.mjs";

export const DEFAULT_SPACE = "personal";
export const MAX_ENTRIES = 500;
export const MAX_NAME_CHARS = 160;
export const MAX_PURPOSE_CHARS = 1024;
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_FILES_PER_SKILL = 256;
export const MAX_TOTAL_RULES_BYTES = 96 * 1024;
export const MAX_TOTAL_CATALOG_BYTES = 28 * 1024;
export const MAX_TET_CONTEXT_BYTES = 60 * 1024;
export const DEFAULT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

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

export function isValidRelativeSkillPath(path) {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) return false;
  if (path === "SKILL.md" || path.includes("\0") || path.includes("\\") || path.startsWith("/")) {
    return false;
  }
  return path.split("/").every(seg => seg.length > 0 && seg !== "." && seg !== "..");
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
    if (Object.keys(out).length) return out;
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

function effectiveRoleMode(entry, role) {
  const f = entry.forRoles ?? "all";
  if (typeof f === "string") {
    if (f !== "all" && f !== role) return false;
    return entry.kind === "instruction" ? "always" : "skill";
  }
  return f[role] ?? false;
}

function matchesWorkFilters(entry, { driver, host, environmentId } = {}) {
  if (entry.harnesses?.length) {
    if (!driver || !entry.harnesses.includes(driver)) return false;
  }
  if (entry.hosts?.length) {
    const candidates = [host, environmentId]
      .filter(v => typeof v === "string" && v.trim())
      .map(v => v.trim().toLowerCase());
    if (!candidates.length) return false;
    const allowed = new Set(entry.hosts.map(h => h.trim().toLowerCase()));
    if (!candidates.some(c => allowed.has(c))) return false;
  }
  return true;
}

function formatEntry(row) {
  return {
    id: row.id,
    revision: row.revision,
    kind: row.kind,
    name: row.name,
    purpose: row.purpose ?? "",
    instructions: row.body,
    files: parseJsonOr(row.files_json, {}),
    enabled: row.enabled !== 0,
    source: row.source || "native",
    forRoles: parseForRoles(row.for_roles),
    hosts: parseJsonOr(row.hosts_json, null),
    harnesses: parseJsonOr(row.harnesses_json, null),
    invocation: row.invocation === "explicit" ? "explicit" : "auto",
    updatedAt: row.updated_at ?? null,
  };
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
}

export function createLibraryStore(db) {
  initLibraryTables(db);
  const sql = db.createTagStore();

  const revision = (s = DEFAULT_SPACE) =>
    s == null
      ? sql.get`SELECT coalesce(max(revision), 0) AS value FROM tet_guides`.value
      : sql.get`SELECT coalesce(max(revision), 0) AS value FROM tet_guides WHERE spaceId=${s}`.value;

  function rawRows(s) {
    return sql.all`SELECT id, revision, kind, name, purpose, body, files_json, enabled, source,
      for_roles, hosts_json, harnesses_json, invocation, updated_at
      FROM tet_guides WHERE spaceId=${s} AND body IS NOT NULL ORDER BY kind, name`;
  }

  function listEntries(s = DEFAULT_SPACE) {
    return rawRows(s).map(formatEntry);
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

  function snapshot(s = DEFAULT_SPACE) {
    const all = listEntries(s);
    const active = all.filter(e => e.enabled);
    const instructions = [];
    const personalSkills = [];
    for (const entry of active) {
      const mode = effectiveRoleMode(entry, "tet");
      if (mode === "always") {
        instructions.push(entry);
      } else if (mode === "skill") {
        personalSkills.push({
          ...entry,
          purpose: entry.purpose || entry.name,
        });
      }
    }
    const skills = BUILT_IN_PROCEDURES.map(p => ({ ...p, files: {} })).concat(personalSkills);
    const skillMap = new Map(skills.map(row => [row.name, row]));
    return {
      revision: revision(s),
      entries: all,
      activeIds: active.filter(row => effectiveRoleMode(row, "tet")).map(row => row.id),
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
    return listEntries(spaceId).filter(entry => {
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
    return listEntries(spaceId).filter(entry => {
      if (!effectiveRoleMode(entry, role)) return false;
      if (role === "work") {
        if (entry.hosts?.length) {
          const candidates = [hostName, environmentId]
            .filter(v => typeof v === "string" && v.trim())
            .map(v => v.trim().toLowerCase());
          if (!candidates.length) return false;
          const allowed = new Set(entry.hosts.map(h => h.trim().toLowerCase()));
          if (!candidates.some(c => allowed.has(c))) return false;
        }
        if (driver && entry.harnesses?.length && !entry.harnesses.includes(driver)) return false;
      }
      return true;
    });
  }

  function checkBudgets(spaceId) {
    const enabledEntries = listEntries(spaceId).filter(e => e.enabled);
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

  function compileForWork({ spaceId = DEFAULT_SPACE, driver, host, environmentId } = {}) {
    const rev = revision(spaceId);
    const all = listEntries(spaceId);
    const active = all.filter(e => e.enabled && matchesWorkFilters(e, { driver, host, environmentId }));
    const ruleSections = [];
    const skillSummaries = [];
    const pinnedFiles = new Map();
    const activeEntries = [];
    for (const entry of active) {
      const mode = effectiveRoleMode(entry, "work");
      if (!mode) continue;
      activeEntries.push(entry);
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

  function write(s, messageId, args, baseRevision, restoring) {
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
    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0 || baseRevision > now || old?.revision > baseRevision) {
      fail(409, "This entry changed. Reload it before applying your draft.");
    }
    if (old?.body != null && old.source && old.source !== "native") {
      fail(403, "This entry comes from an attached Git repository. Edit it there instead.");
    }
    const ts = Date.now();
    if (action === "remove") {
      if (!old?.body) fail(404, "Guidance entry unavailable.");
      // Keep a tombstone for offline drafts. Recreating the name cannot restore an old grant.
      sql.run`UPDATE tet_guides SET purpose=NULL, body=NULL, files_json=NULL, messageId=NULL,
        enabled=1, revision=${now + 1}, updated_at=${ts}
        WHERE spaceId=${s} AND kind=${kind} AND name=${name}`;
      return { removed: name, kind, name, revision: now + 1 };
    }
    if (action === "enable" || action === "disable") {
      if (!old?.body) fail(404, "Guidance entry unavailable.");
      const nextEnabled = action === "enable" ? 1 : 0;
      db.exec("SAVEPOINT write_toggle_guidance");
      try {
        sql.run`UPDATE tet_guides SET enabled=${nextEnabled}, revision=${now + 1}, updated_at=${ts}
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
        revision: now + 1,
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
    const files = kind === "skill"
      ? (rawFiles !== undefined ? normalizeFiles(rawFiles) : parseJsonOr(old?.files_json, {}))
      : {};
    const filesJson = Object.keys(files).length ? JSON.stringify(files) : null;
    if (!restoring && !old?.body) {
      const count = sql.get`SELECT count(*) AS value FROM tet_guides WHERE spaceId=${s} AND body IS NOT NULL`.value;
      if (count >= MAX_ENTRIES) fail(409, "Maximum Rules & Skills entry limit reached.");
    }
    const id = old?.body ? old.id : randomBytes(16).toString("hex");
    const forRoles = rawForRoles !== undefined
      ? serializeForRoles(normalizeForRoles(rawForRoles))
      : (old?.body ? old.for_roles : "all");
    const hosts = rawHosts !== undefined
      ? normalizeStringList(rawHosts)
      : (old?.body ? parseJsonOr(old.hosts_json, null) : null);
    const harnesses = rawHarnesses !== undefined
      ? normalizeStringList(rawHarnesses)
      : (old?.body ? parseJsonOr(old.harnesses_json, null) : null);
    const invocation = rawInvocation !== undefined
      ? normalizeInvocation(rawInvocation)
      : (old?.body ? (old.invocation || "auto") : "auto");
    if (rawEnabled !== undefined && typeof rawEnabled !== "boolean") {
      fail(400, "Invalid enabled flag.");
    }
    const enabled = rawEnabled !== undefined
      ? (rawEnabled ? 1 : 0)
      : (old?.body ? old.enabled : 1);
    db.exec("SAVEPOINT write_save_guidance");
    try {
      sql.run`INSERT INTO tet_guides(spaceId, kind, name, purpose, body, messageId, id, revision,
        files_json, enabled, source, for_roles, hosts_json, harnesses_json, invocation, updated_at)
        VALUES (${s}, ${kind}, ${name}, ${purpose}, ${instructions}, ${messageId}, ${id}, ${now + 1},
          ${filesJson}, ${enabled}, 'native', ${forRoles},
          ${hosts ? JSON.stringify(hosts) : null},
          ${harnesses ? JSON.stringify(harnesses) : null},
          ${invocation}, ${ts})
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
          updated_at=excluded.updated_at`;
      if (!restoring) checkBudgets(s);
      db.exec("RELEASE write_save_guidance");
    } catch (error) {
      db.exec("ROLLBACK TO write_save_guidance; RELEASE write_save_guidance");
      throw error;
    }
    return { saved: name, kind, name, revision: now + 1 };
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
    db.exec("SAVEPOINT edit_guidance");
    try {
      const beforeRow = sql.get`SELECT purpose, body, files_json, enabled, for_roles, hosts_json, harnesses_json, invocation
        FROM tet_guides WHERE spaceId=${s} AND kind=${kind} AND name=${name} AND body IS NOT NULL`;
      const before = beforeRow
        ? {
            purpose: beforeRow.purpose ?? "",
            instructions: beforeRow.body,
            files: parseJsonOr(beforeRow.files_json, {}),
            enabled: beforeRow.enabled !== 0,
            forRoles: parseForRoles(beforeRow.for_roles),
            hosts: parseJsonOr(beforeRow.hosts_json, null),
            harnesses: parseJsonOr(beforeRow.harnesses_json, null),
            invocation: beforeRow.invocation === "explicit" ? "explicit" : "auto",
          }
        : undefined;
      const result = write(s, messageId, args, baseRevision, restoring);
      const afterRow = sql.get`SELECT purpose, body, files_json, enabled, for_roles, hosts_json, harnesses_json, invocation
        FROM tet_guides WHERE spaceId=${s} AND kind=${kind} AND name=${name} AND body IS NOT NULL`;
      const after = afterRow
        ? {
            purpose: afterRow.purpose ?? "",
            instructions: afterRow.body,
            files: parseJsonOr(afterRow.files_json, {}),
            enabled: afterRow.enabled !== 0,
          }
        : undefined;
      sql.run`DELETE FROM tet_guide_undo WHERE spaceId=${s}`;
      if (!restoring) {
        const change = JSON.stringify({ kind, name, action, before, after });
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
    const { kind, name, before } = JSON.parse(row.change);
    return edit(
      s,
      null,
      before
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

  function createProposal({ spaceId = DEFAULT_SPACE, environmentId, threadId = null, runId = null, messageId, kind, name, action, purpose, instructions, files, reason, before, baseRevision }) {
    const id = randomBytes(16).toString("hex");
    const payload = {
      environmentId, messageId,
      purpose: purpose ?? "",
      instructions: instructions ?? "",
      ...(files ? { files } : {}),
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
          }
        : {}),
    };
    const result = edit(spaceId, payload.messageId || row.runId || proposalId, args, row.base_revision,
      { environmentId: payload.environmentId, threadId: row.threadId, runId: row.runId });
    sql.run`DELETE FROM tet_guide_proposals WHERE id=${proposalId}`;
    return result;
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
                const now = revision(DEFAULT_SPACE);
                sql.run`UPDATE tet_guides SET harnesses_json=${JSON.stringify(harnesses)}, revision=${now + 1}, updated_at=${Date.now()}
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
    const highest = Number(getCacheMeta("highest_revision") ?? 0);
    const prevHome = getCacheMeta("home_environment_id");
    if (prevHome && homeEnvironmentId && prevHome === homeEnvironmentId && remoteRevision < highest) {
      fail(409, "Rejected stale Rules & Skills snapshot.");
    }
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
          sql.run`INSERT INTO tet_guides(spaceId, kind, name, purpose, body, messageId, id, revision,
            files_json, enabled, source, for_roles, hosts_json, harnesses_json, invocation, updated_at)
            VALUES (${spaceId}, ${entry.kind}, ${entry.name}, ${entry.purpose ?? ""}, ${entry.instructions},
              NULL, ${entry.id}, ${entry.revision ?? remoteRevision}, ${filesJson},
              ${entry.enabled === false ? 0 : 1}, ${entry.source || "native"},
              ${serializeForRoles(normalizeForRoles(entry.forRoles, "all"))},
              ${entry.hosts ? JSON.stringify(entry.hosts) : null},
              ${entry.harnesses ? JSON.stringify(entry.harnesses) : null},
              ${entry.invocation === "explicit" ? "explicit" : "auto"},
              ${entry.updatedAt ?? syncedAt})`;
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
    listProposals, writes, wroteAnotherEntry,
    resolveProposal,
    isInstanceMigrated,
    importLegacyLocalGuidance,
    isRouteRetired,
    cacheState,
    retireRoute,
    reconcileActiveRoutes,
    applySyncedSnapshot,
    queueDraft,
    listDrafts,
    discardDraft,
    reconcileDrafts,
  };
}
