// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Columns that hold nothing but the ID of a computer.
const IDS = new Set([
  "lib_spaces.storageHostId", "lib_storage_defaults.hostId", "tet_care_threads.environmentId",
  "tet_guide_repo_sources.host_environment_id", "tet_guide_writes.environmentId",
  "tet_integration_actions.environmentId", "tet_known_models.environmentId", "tet_work.environmentId",
]);

// Columns with JSON that can refer to a thread or a computer. Some are keys that Tet compares as text.
const REFERENCES = new Set([
  "lib_removed.key", "lib_revisions.data", "lib_revisions.saveKey", "lib_threads.continuation", "lib_threads.key",
  "tet_care_work.data", "tet_delegations.parent", "tet_delegations.thread", "tet_events.data",
  "tet_guide_drafts.conflict_json", "tet_guide_drafts.payload_json", "tet_guide_proposals.payload_json",
  "tet_guide_undo.change", "tet_guide_writes.result",
  "tet_guides.source_meta_json", "tet_ideas.data", "tet_indexed.stamp", "tet_indexed.thread", "tet_matters.checkpoint", "tet_matters.data", "tet_matters.origin",
  "tet_memory.claims", "tet_memory_withdrawn.claim", "tet_pull_handovers.data", "tet_session.state",
  "tet_vectors.thread", "tet_watches.delivery", "tet_watches.ref",
]);

// Never changed: who owns the home and what it granted, imported history, and words of people, models and services.
// Limits of guidance to certain computers never move to another one, see checkGuidance.
// The marks in tet_guide_meta tell which computer's old guidance was imported, and stay true.
const KEPT = new Set([
  "lib_messages", "lib_search", "tet_devices", "tet_guide_cache_state", "tet_guide_meta", "tet_helpers", "tet_installation",
  "tet_integration_clients", "tet_integration_rules", "tet_integration_secrets", "tet_integration_signins",
  "tet_integration_state", "tet_integrations", "tet_owner", "tet_people", "tet_people_sent", "tet_receipts",
  "tet_task_reviews", "tet_update_events", "tet_update_holders", "tet_update_state",
  "lib_file_migrations.relPath", "lib_revisions.words", "lib_space_archive.relPath", "lib_space_files.relPath", "lib_space_previous_names.relPath",
  "lib_space_files.words", "lib_space_undo.relPath", "lib_space_uploads.relPath", "lib_space_uploads.tempPath",
  "lib_spaces.description", "lib_spaces.folderName", "lib_spaces.name", "lib_storage_roots.realPath", "lib_threads.info",
  "tet_events.reason", "tet_events.speech", "tet_guide_drafts.name", "tet_guide_proposals.name", "tet_guide_proposals.reason",
  "tet_guide_repo_entries.body", "tet_guide_repo_entries.files_json", "tet_guide_repo_entries.hosts_json", "tet_guide_repo_entries.name",
  "tet_guide_repo_entries.purpose", "tet_guide_repo_sources.last_error", "tet_guides.body", "tet_guides.files_json",
  "tet_guides.hosts_json", "tet_guides.name", "tet_guides.purpose", "tet_integration_actions.args", "tet_integration_actions.input",
  "tet_integration_actions.outcome", "tet_integration_actions.summary", "tet_job_files.name", "tet_matters.risk",
  "tet_watches.agreement", "tet_watches.release", "tet_watches.risk",
]);

const ENVIRONMENT = new Set(["environmentId", "sourceHostEnvironmentId", "targetEnvironmentId"]);
const quote = name => `"${name.replaceAll('"', '""')}"`;

/**
 * Moves the threads of Tet's own engine to the engine that took them over, in an offline copy of
 * tet.sqlite. The home keeps its owner, its ID and every grant. Only structured references of its
 * live threads change. Throws and leaves the database as it was when one of them is ambiguous.
 * Returns the rows changed per table.
 */
export function migrateTetDatabase(path, oldId, engineId) {
  for (const id of [oldId, engineId]) {
    if (typeof id !== "string" || !id || id !== id.trim()) throw new Error("Expected two environment IDs.");
  }
  if (oldId === engineId) throw new Error("The two engines have the same environment ID.");
  requireCopy(path, "tet.sqlite");
  // Keys change before the rows that refer to them, so references are checked at the end instead.
  using db = new DatabaseSync(path, { enableForeignKeyConstraints: false, timeout: 0 });
  // Tet turns WAL on again when it opens the database.
  db.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
  return commit(db, () => migrate(db, oldId, engineId));
}

function requireCopy(path, name) {
  if (typeof path !== "string" || !isAbsolute(path) || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Expected an absolute path to a copy of ${name}.`);
  }
  for (const suffix of ["-wal", "-journal"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })?.size) {
      throw new Error(`The copy of ${name} has changes outside the database. Make a consistent copy first.`);
    }
  }
}

function commit(db, action) {
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function migrate(db, oldId, engineId) {
  const tables = new Map(db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table'").all()
    .filter(({ name }) => !name.startsWith("sqlite_"))
    .map(({ name }) => [name, db.prepare("SELECT name FROM pragma_table_info(?)").all(name).map(column => column.name)]));
  const has = (table, column) => !!tables.get(table)?.includes(column);
  const owner = tables.has("tet_owner") && db.prepare("SELECT owner, home FROM tet_owner WHERE id=1").get();
  if (owner?.home !== oldId || owner.owner !== `local:${oldId}`) throw new Error("The database belongs to another home.");
  if (tables.has("tet_merged_engine")) throw new Error("The database was already moved to another engine.");
  checkMoves(db, has, oldId, engineId);
  checkGuidance(db, has, oldId);

  // Only the destination installation can supply managed guidance.
  if (tables.has("tet_guide_meta")) db.exec(`
    UPDATE tet_guide_meta SET value=CAST(value AS INTEGER)+1
      WHERE key='rev:personal' AND EXISTS (SELECT 1 FROM tet_guide_meta WHERE key='managed_snapshot');
    DELETE FROM tet_guide_meta WHERE key='managed_snapshot'`);
  const changed = {};
  const count = (table, rows) => { if (rows) changed[table] = (changed[table] ?? 0) + rows; };
  // The engine is no longer a remote computer.
  if (tables.has("tet_work_hosts")) {
    count("tet_work_hosts", db.prepare("DELETE FROM tet_work_hosts WHERE environmentId=?").run(engineId).changes);
  }
  // Both engines can know the same model. That is one fact.
  if (tables.has("tet_known_models")) {
    count("tet_known_models", db.prepare(`DELETE FROM tet_known_models AS old WHERE environmentId=? AND EXISTS (
      SELECT 1 FROM tet_known_models WHERE environmentId=? AND harness=old.harness AND slug=old.slug)`).run(oldId, engineId).changes);
  }

  const before = matterVersions(db, has);
  // As a word of its own, not as a part of another ID.
  const escaped = oldId.replace(/[^\w]/g, "\\$&");
  const mentions = new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`);
  for (const [table, columns] of tables) {
    if (KEPT.has(table)) continue;
    for (const column of columns) {
      const name = `${table}.${column}`;
      if (KEPT.has(name)) continue;
      const rows = db.prepare(`SELECT rowid AS id, ${quote(column)} AS value FROM ${quote(table)}
        WHERE typeof(${quote(column)})='text' AND instr(${quote(column)}, ?)`).all(oldId).filter(row => mentions.test(row.value));
      if (!rows.length) continue;
      if (!IDS.has(name) && !REFERENCES.has(name)) throw new Error(`Unexpected reference to the old engine in ${name}.`);
      const update = db.prepare(`UPDATE ${quote(table)} SET ${quote(column)}=? WHERE rowid=?`);
      for (const { id, value } of rows) {
        const next = IDS.has(name) ? value === oldId ? engineId : value : rewrite(value, name, mentions, oldId, engineId);
        if (next === value) continue;
        try {
          count(table, update.run(next, id).changes);
        } catch (cause) {
          throw new Error(`Both engines have the same entry in ${name}.`, { cause });
        }
      }
    }
  }
  moveMatterVersions(db, has, before, matterVersions(db, has));

  db.exec("CREATE TABLE tet_merged_engine(id INTEGER PRIMARY KEY CHECK(id=1), environmentId TEXT NOT NULL)");
  db.prepare("INSERT INTO tet_merged_engine VALUES (1,?)").run(engineId);
  const [orphan] = db.prepare("PRAGMA foreign_key_check").all();
  if (orphan) throw new Error(`The database has broken references in ${orphan.table}.`);
  if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw new Error("The database is damaged.");
  return changed;
}

/** States whose meaning would change with the engine, and that no key of the schema would catch. */
function checkMoves(db, has, oldId, engineId) {
  // The other computer reports the end of a move with the source it knew at the start.
  if (has("lib_handoffs", "source") && db.prepare(`SELECT 1 FROM lib_handoffs
      WHERE ? IN (source->>'environmentId', target->>'environmentId')`).get(oldId)) {
    throw new Error("A thread is still moving to or from Tet's engine. Finish or cancel the move first.");
  }
  // Files kept on the other computer would turn into a folder of the same name in Tet's home.
  if ((has("lib_spaces", "storageHostId") && db.prepare("SELECT 1 FROM lib_spaces WHERE storageHostId=?").get(engineId)) ||
      (has("lib_storage_defaults", "hostId") && db.prepare("SELECT 1 FROM lib_storage_defaults WHERE hostId=?").get(engineId))) {
    throw new Error("A Space keeps its files on the other engine's computer. Move them to Tet's home first.");
  }
}

/**
 * Guidance can be limited to Tet's engine. Moved along, it would reach every thread of the merged engine, and left
 * behind it would silently stop. Only the person can say which. What is off or only for Tet itself reaches no thread.
 */
function checkGuidance(db, has, oldId) {
  const found = [];
  const reachesWork = roles => {
    if (!roles || ["all", "work"].includes(roles)) return true;
    if (roles === "tet") return false;
    try { return !!JSON.parse(roles).work; } catch { return true; }
  };
  for (const table of ["tet_guides", "tet_guide_repo_entries"]) {
    if (!has(table, "hosts_json")) continue;
    for (const row of db.prepare(`SELECT * FROM ${table} WHERE hosts_json IS NOT NULL AND body IS NOT NULL ORDER BY rowid`).all()) {
      let hosts;
      try { hosts = JSON.parse(row.hosts_json); } catch { throw new Error(`Invalid JSON in ${table}.hosts_json.`); }
      // Compared as in shared/library-store.mjs.
      if (row.enabled !== 0 && reachesWork(row.for_roles) &&
          hosts?.some(host => host.trim().toLowerCase() === oldId.toLowerCase())) found.push(`${row.kind} "${row.name}"`);
    }
  }
  if (has("tet_guide_repo_sources", "host_environment_id")) {
    const local = has("tet_guide_repo_sources", "scope") ? "AND scope<>'sync'" : "";
    for (const { source_id } of db.prepare(`SELECT source_id FROM tet_guide_repo_sources
        WHERE host_environment_id=? ${local} ORDER BY rowid`).all(oldId)) found.push(`Git source "${source_id}"`);
  }
  if (found.length) {
    throw new Error(`Rules & Skills limited to Tet's engine would reach every thread of the merged engine: ${found.join(", ")}. `
      + "In the running home, choose other computers for them, turn them off or detach the Git source. Then make a new copy.");
  }
}

function rewrite(text, name, mentions, oldId, engineId) {
  // The error of the parser would quote private data.
  const parse = json => { try { return JSON.parse(json); } catch { throw new Error(`Invalid JSON in ${name}.`); } };
  const ambiguous = () => { throw new Error(`Unexpected reference to the old engine in ${name}.`); };
  const link = `t3-thread://v2/${oldId}/`;
  let touched = false;
  function visit(value, key, owner) {
    if (value === oldId) {
      // An undo must not bring a limit back for another computer.
      if (key === "hosts") return value;
      if (!ENVIRONMENT.has(key)) ambiguous();
      // The same ID also names the origin of imported conversations.
      if (owner.source !== undefined && owner.source !== "seszat") return value;
      touched = true;
      return engineId;
    }
    if (typeof value === "string") {
      if (key === "link" && value.startsWith(link)) {
        touched = true;
        return `t3-thread://v2/${engineId}/${value.slice(link.length)}`;
      }
      // Evidence from the history of other threads names its message with a reference in this form.
      if (key === "id" && owner.source === "@history" && mentions.test(value)) return JSON.stringify(visit(parse(value)));
      return value;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => { value[i] = visit(item, key, value); });
    } else if (value && typeof value === "object") {
      for (const name of Object.keys(value)) {
        // What a tool was asked belongs to the service it calls.
        if (name === "args") continue;
        value[name] = visit(value[name], name, value);
        if (name !== oldId) continue;
        // The session lists the threads it has read by computer.
        if (key !== "readThreads" || !Array.isArray(value[name])) ambiguous();
        value[engineId] = [...new Set([...value[engineId] ?? [], ...value[name]])];
        delete value[name];
        touched = true;
      }
    }
    return value;
  }
  const root = visit(parse(text), undefined, {});
  return touched ? JSON.stringify(root) : text;
}

// Tet's memory names the version of a matter it learned from, and forgets what no longer matches. The version
// covers the origin of the matter. Keep this in step with `matter` in tet/pages.mjs.
function matterVersions(db, has) {
  if (!has("tet_matters", "origin") || !has("tet_memory_seen", "version")) return new Map();
  return new Map(db.prepare(`SELECT id AS matter,spaceId,origin,kind,status,data->>'at' at,data->>'state' state FROM tet_matters
    WHERE kind IN ('reminder','job','monitor')`).all().map(({ matter, ...row }) =>
    [matter, createHash("sha256").update(JSON.stringify([matter, row])).digest("hex")]));
}

function moveMatterVersions(db, has, before, after) {
  const moved = new Map([...before].filter(([id, version]) => after.get(id) !== version).map(([id, version]) => [version, after.get(id)]));
  if (!moved.size) return;
  const seen = db.prepare("UPDATE tet_memory_seen SET version=? WHERE version=?");
  for (const [version, next] of moved) seen.run(next, version);
  for (const [table, column] of [["tet_memory", "claims"], ["tet_memory_withdrawn", "claim"]]) {
    if (!has(table, column)) continue;
    for (const { id, value } of db.prepare(`SELECT rowid AS id, ${column} AS value FROM ${table}`).all()) {
      const root = JSON.parse(value);
      let touched = false;
      for (const source of [root].flat().flatMap(claim => claim.sources ?? [])) {
        if (source.ref?.source !== "matter" || !moved.has(source.version)) continue;
        source.version = moved.get(source.version);
        touched = true;
      }
      if (touched) db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`).run(JSON.stringify(root), id);
    }
  }
}

/**
 * Gives a merged home the jobs that this Tet had started or adopted on the agent's computer. The agent kept them in
 * work.sqlite under the Connect route that allowed them, and a home keeps the jobs of its own engine itself.
 *
 * A route is one grant between two devices, so the job alone does not say whose it is. Both devices record the routes
 * they still honour in a ledger beside their pairing file. Only a job whose route is live in both is taken over: in
 * connect.json.fleet.sqlite beside tet.sqlite for `tetDeviceId`, and in the agent's ledger beside work.sqlite. Jobs of
 * other devices and of withdrawn grants stay out. Takes offline copies and only reads those of the agent.
 */
export function migrateWorkDatabase(tetDbPath, workDbPath, engineId, tetDeviceId, agentDeviceId) {
  if (typeof engineId !== "string" || !engineId) throw new Error("Expected the environment ID of the merged engine.");
  if (typeof tetDeviceId !== "string" || !/^[\w-]{43}$/.test(tetDeviceId)) throw new Error("Expected the Connect device ID of Tet.");
  if (typeof agentDeviceId !== "string" || !/^[\w-]{43}$/.test(agentDeviceId) || agentDeviceId === tetDeviceId) {
    throw new Error("Expected the Connect device ID of the agent.");
  }
  requireCopy(tetDbPath, "tet.sqlite");
  requireCopy(workDbPath, "work.sqlite");
  const { jobs, left } = grantedJobs(tetDbPath, workDbPath, tetDeviceId, agentDeviceId);
  using db = new DatabaseSync(tetDbPath, { timeout: 0 });
  db.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
  return commit(db, () => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tet_merged_engine'").get() ||
        !db.prepare("SELECT 1 FROM tet_merged_engine WHERE id=1 AND environmentId=?").get(engineId)) {
      throw new Error("Merge the Tet database into this engine first.");
    }
    const report = { imported: 0, present: 0, removed: 0, left };
    for (const job of jobs) report[importJob(db, engineId, job)]++;
    return report;
  });
}

function grantedJobs(tetDbPath, workDbPath, tetDeviceId, agentDeviceId) {
  using work = new DatabaseSync(workDbPath, { readOnly: true });
  if (!work.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='jobs'").get()) return { jobs: [], left: 0 };
  const all = work.prepare("SELECT grantId, commandId, space, threadId, messageId FROM jobs ORDER BY rowid").all();
  if (!all.length) return { jobs: [], left: 0 };

  const own = join(dirname(tetDbPath), "connect.json.fleet.sqlite");
  requireCopy(own, "Tet's Connect ledger, connect.json.fleet.sqlite,");
  const ledgers = ["seszat.json", "connect.json"].map(name => join(dirname(workDbPath), `${name}.fleet.sqlite`))
    .filter(path => path !== own && lstatSync(path, { throwIfNoEntry: false }));
  if (!ledgers.length) throw new Error("The agent's Connect ledger is missing beside work.sqlite. Copy its .fleet.sqlite file too.");
  const tet = readLedger(own);
  const agents = ledgers.map(path => { requireCopy(path, "the agent's Connect ledger"); return readLedger(path); });
  if (![...tet.routes.values()].some(route => route.operator === tetDeviceId)) {
    throw new Error("Tet's Connect ledger belongs to another device. Pass the device ID of Tet's own pairing.");
  }
  if ([tet, ...agents].some(ledger => ledger.blocked.has(tetDeviceId) || ledger.blocked.has(agentDeviceId))) throw new Error("This Tet device was blocked. Its jobs cannot be taken over.");

  const live = id => tet.routes.get(id)?.retired === 0 && tet.routes.get(id).operator === tetDeviceId &&
    agents.some(({ routes }) => routes.has(id)) && agents.every(({ routes }) => {
      const route = routes.get(id);
      return !route || (route.retired === 0 && route.operator === agentDeviceId);
    });
  const jobs = all.filter(job => live(job.grantId));
  // Tet keeps one grant to run work per computer. With two, one of them is not what it seems.
  if (new Set(jobs.map(job => job.grantId)).size > 1) {
    throw new Error("Two live grants of this Tet have jobs on the agent. Remove the unused one in Fleet and make new copies.");
  }
  return { jobs, left: all.length - jobs.length };
}

function readLedger(path) {
  using db = new DatabaseSync(path, { readOnly: true });
  return {
    routes: new Map(db.prepare("SELECT id, operator, retired FROM routes").all().map(({ id, ...route }) => [id, route])),
    blocked: new Set(db.prepare("SELECT id FROM blocked").all().map(row => row.id)),
  };
}

// The rows that `adopt` and `post` in tet/conversations.mjs write for a job of the home's own engine.
function importJob(db, engineId, { commandId, space, threadId, messageId }) {
  if (![commandId, space, threadId].every(value => typeof value === "string" && value) ||
      (messageId !== null && (typeof messageId !== "string" || !messageId))) throw new Error("work.sqlite has an invalid job.");
  const conflict = reason => { throw new Error(`Cannot take over the job in thread ${threadId}: ${reason}`); };
  const key = JSON.stringify({ source: "seszat", environmentId: engineId, threadId });
  // The person removed this thread from Tet. The job must not bring it back.
  if (db.prepare("SELECT 1 FROM lib_removed WHERE key=?").get(key)) return "removed";
  // Like THREAD_METHODS in the home, project work belongs to its parent Space.
  const holder = db.prepare("SELECT coalesce(parentId,id) AS id FROM lib_spaces WHERE id=?");
  const target = holder.get(space)?.id;
  if (!target || holder.get(target)?.id !== target) conflict("its Space no longer exists.");
  const assigned = db.prepare("SELECT spaceId FROM lib_threads WHERE key=?").get(key);
  if (assigned && holder.get(assigned.spaceId)?.id !== target) conflict("the thread moved outside the grant's Space.");
  space = target;
  if (db.prepare("SELECT 1 FROM tet_contact WHERE threadId=?").get(threadId)) conflict("it is Tet's own conversation.");
  const matter = db.prepare(`SELECT 1 FROM tet_matters WHERE kind='job' AND data->>'$.work.ref.environmentId'=?
    AND data->>'$.work.ref.threadId'=? AND data->>'$.work.messageId' IS NOT ?`).get(engineId, threadId, messageId);
  if (matter) conflict("Tet's matter names another first message.");

  const posts = db.prepare("SELECT * FROM tet_posts WHERE commandId=? OR threadId=?").all(commandId, threadId);
  const same = post => post.commandId === commandId && post.spaceId === space && post.kind === "work" &&
    post.threadId === threadId && post.messageId === messageId;
  if (posts.some(post => !same(post))) conflict("Tet already uses its thread or command for something else.");
  const known = posts.length > 0 && !!db.prepare("SELECT 1 FROM tet_work WHERE environmentId=? AND threadId=?").get(engineId, threadId);
  if (assigned && assigned.spaceId !== space) {
    db.prepare("UPDATE lib_threads SET spaceId=? WHERE key=?").run(space, key);
  } else if (!assigned && space !== "personal") {
    db.prepare("INSERT INTO lib_threads(key,spaceId,placedBy) VALUES (?,?,'person')").run(key, space);
  }
  if (known) return "present";
  db.prepare("INSERT OR IGNORE INTO tet_posts(commandId,spaceId,kind,threadId,messageId,delivered) VALUES (?,?,'work',?,?,1)")
    .run(commandId, space, threadId, messageId);
  // Seszat still knows the current run. The home looks it up when it needs it.
  db.prepare("INSERT OR IGNORE INTO tet_work(environmentId,threadId,runId) VALUES (?,?,NULL)").run(engineId, threadId);
  return "imported";
}
