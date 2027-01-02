// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { connectHost, fail, granted, liveRef, online } from "../shared/seszat.mjs";
import { reconcileHandoffs, storageRoute } from "../shared/transport.mjs";
import { deliveredFileMethods } from "../client/home.mjs";
import { chunkSize } from "../client/space-download.mjs";
import { addonState } from "./addon-state.mjs";
import { available, createCatalog } from "./catalog.mjs";
import { awaitsPerson, caseWrite } from "./task-board.mjs";
import { taskOrigin } from "./task-origin.mjs";
import { spaceReport } from "./space-report.mjs";
import { createPullDelivery } from "./pull-delivery.mjs";
import { createPullHandovers } from "./pull-handovers.mjs";
import { createSeszatPreferences } from "./seszat-preferences.mjs";
import { casesOf, spaceStatus } from "./space-status.mjs";
import { createSpaceTopics, listAssignableTopicDocuments } from "./space-topics.mjs";
import { lookupContext } from "./context-lookup.mjs";
import { createSpaceDecisions } from "./decisions.mjs";
import { createCaretaker, threadActivity } from "./caretaker.mjs";
import { createDocumentText, removeDocumentText } from "./document-text.mjs";
import { createFileSearch } from "./file-search.mjs";
import { readFolderFile } from "./file-search-folders.mjs";
import { fileText } from "./file-text.mjs";
import { createDeliveries } from "./deliveries.mjs";
import { eventTimes } from "./backup-read.mjs";
import { createHistoryBackfill } from "./history-backfill.mjs";
import { createDeliveryGrants } from "./delivery-grants.mjs";
import { createReleaseJobGrants } from "./release-jobs.mjs";
import { polish } from "./pull-reviews.mjs";
import { covers } from "../shared/delivery-patterns.mjs";
import { createReleaseTimetable } from "./release-timetable.mjs";
import { createBackup } from "./backup.mjs";
import { createAssistant } from "./assistant.mjs";
import { createDynamicHelpers } from "./dynamic-helpers.mjs";
import { createContactReader } from "./contact.mjs";
import { createConversations, memoryContext } from "./conversations.mjs";
import { watchRepositories } from "../connect/thread-repositories.mjs";
import { canRetryJob, retryJobDelivery } from "./retry-delivery.mjs";
import { presentJobResult } from "./jobs.mjs";
import { catalogRef, fileRefVersion, legacyRef, retryable } from "../shared/file-ref.mjs";
import { parallel } from "../shared/parallel.mjs";
import { changedParts } from "../shared/parts.mjs";
import { heldProjects } from "../shared/spaces.mjs";
import { createLibrary, documentType, MAX_DESCRIPTION, OWNER, projectDocument, sees } from "./library.mjs";
import { forkedFrom, historyRoot, loadHistoryRoot, listed, listThreads, loadThreads, ownsThread, sourceThread } from "./lineage.mjs";
import { createEmbeddings } from "./embeddings.mjs";
import { createMemory } from "./memory.mjs";
import { createFollowUps } from "./schedules.mjs";
import { createFrictionReports } from "./friction-reports.mjs";
import { tetNotifier } from "./notifier.mjs";
import { followPresence } from "./presence.mjs";
import { createDailyReport } from "./daily-report.mjs";
import { createTetModel, toolFree } from "./model.mjs";
import { createProjectCollections } from "./project-collections.mjs";
import { createQuietHours } from "./quiet-hours.mjs";
import { createDocumentLinks } from "./document-links.mjs";
import { proxyTasksRpc } from "./tasks.mjs";
import { filterAgentEntries } from "../shared/agent-files.mjs";
import { parseCall } from "./tools.mjs";
import { createUsage } from "./usage.mjs";
import { createUpdateMonitor } from "./updates.mjs";
import { isQuietTime } from "./watch-guidance.mjs";
import { workHosts } from "./work-hosts.mjs";

// What the owner's own devices may do through Connect as the owner. The home refuses the rest of its owner-only methods there.
export const connectOwnerMethods = new Set(["catalog", "reserve", "finishHandoff", "sendTet", "respondTet", "searchSettings", "memoryPages", "contactMemory",
  "backgroundSettings", "autonomySettings", "tetModel", "integrations", "resolveIntegrationAction", "collection", "panel", "helper", "search", "similarThreads", "delivery", "frictionReports", "conversationLookup",
  "fileSearch", ...deliveredFileMethods, "threadFiles", "deleteThreadFiles",
  "routingSettings", "updateModelRouting", "resetModelRouting", "resolveGuidanceProposal", "spaceStorageStatus", "libraryBackfillStatus", "setSpaceStorage", "recreateSpaceFolder"]);

const imported = ref => ["chatgpt", "backup"].includes(ref?.source);
// What the home does on a pull request by itself once the person agrees (pull-delivery.mjs). The settings offer only these.
const automated = ["merge", "update", "retry", "release"];

// A home serves one person. The database, SDK credentials and schedules never
// change owners when another browser signs in.
function openHomeDatabase(path, { owner, homeEnvironmentId, mergedEngineId, tetOnly }) {
  if (!owner || !homeEnvironmentId) fail(400, "Configure one owner and a home host.");
  const db = new DatabaseSync(path);
  const merged = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tet_merged_engine'").get();
  if (merged || mergedEngineId !== undefined) {
    try {
      if (!merged || !mergedEngineId || tetOnly !== false || owner !== `local:${homeEnvironmentId}` ||
          !db.prepare(`SELECT 1 FROM tet_owner o JOIN tet_merged_engine m ON m.id=o.id
            WHERE o.id=1 AND o.owner=? AND o.home=? AND m.environmentId=?`).get(owner, homeEnvironmentId, mergedEngineId)) {
        fail(403, "This database belongs to another engine.");
      }
    } catch (error) { db.close(); throw error; }
  }
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA temp_store=MEMORY;
    PRAGMA cache_size=-16000;
    CREATE TABLE IF NOT EXISTS tet_owner (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, home TEXT);
  `);
  db.prepare("INSERT OR IGNORE INTO tet_owner VALUES (1,?,?)").run(owner, homeEnvironmentId);
  if (!db.prepare("SELECT 1 FROM tet_owner WHERE owner=? AND home=?").get(owner, homeEnvironmentId)) {
    db.close();
    fail(403, "This database belongs to another home.");
  }
  return db;
}

// The contact authenticates the reader. A work preview additionally needs a saved
// assignment for the exact machine and thread, even in Personal. A thread in any
// Space follows the Rules & Skills of Personal.
export function checkedGuidanceContext(lib, spaceId, contact, work) {
  if (!work) {
    if (!contact) fail(403, "Conversation unavailable.");
    return { environmentId: contact.environmentId, threadId: contact.threadId };
  }
  const { environmentId, threadId } = work;
  const assigned = environmentId && threadId && lib.spaceOf(liveRef(environmentId, threadId), { requireAssignment: true });
  if (!assigned || (assigned !== spaceId && spaceId !== "personal"))
    fail(403, "Work unavailable here.");
  return { environmentId, threadId };
}

export function createHome(path, config, announce = () => {}, tasks = null) {
  // The contact keeps the identity clients paired. Thread references and SDK
  // descriptors use the surviving work engine, including on a merged home.
  const { owner, homeEnvironmentId: contactId, feeds } = config;
  const homeEnvironmentId = config.mergedEngineId ?? contactId;
  if (!config.hosts?.some(h => h.environmentId === homeEnvironmentId) ||
      new Set(config.hosts.map(h => h.environmentId)).size !== config.hosts.length) {
    fail(400, "Configure one owner and a unique home host.");
  }
  const db = openHomeDatabase(path, config);
  const quietHours = createQuietHours(db, config.quietHours, config.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  function setQuietHours(next) {
    quietHours.set(next);
    void watches.updateWake().catch(() => {});
    changed();
    return quietHours;
  }
  let watches, assistant, updates, notifier, presence, caretaker, addons;
  const onChanged = () => {
    announce();
    addons?.wake();
  };
  const changed = () => {
    notifier?.sync();
    presence?.sync();
    onChanged();
  };
  const hostChanged = host => {
    if (host.environmentId === homeEnvironmentId) {
      assistant?.sync();
      if (host.ready) {
        void work.syncRouting();
        void updates?.flush();
      }
      watches?.sync();
    }
    if (host.ready) void historyBackfill?.wake();
    changed();
  };
  const hosts = new Map(config.hosts.map(spec => {
    // The local dispatch session keeps its existing scopes. Verify its owner on every reconnect.
    if (config.mergedEngineId === spec.environmentId && config.mergedOwnerSubject) {
      const person = { subject: config.mergedOwnerSubject, expiresAt: config.expiresAt, soleOwner: true };
      return [spec.environmentId, connectHost({ ...spec, person }, hostChanged)];
    }
    return [spec.environmentId, connectHost(spec, hostChanged)];
  }));
  const home = hosts.get(homeEnvironmentId);
  home.tetOnly = config.tetOnly === true;
  home.model = createTetModel(db, home);
  const seszatPreferences = createSeszatPreferences(db);
  home.usage = createUsage(db, home, { timeZone: quietHours.timeZone, now: config.now });
  // History also comes from the person's own threads on work hosts reached through Connect.
  const readers = new Map(hosts);
  const pendingMoves = new Set();
  // Reuse the home’s regular history reads, even when the initiating client never reconnects.
  function observeHandoffs(host, threads) {
    if (readers.get(host.environmentId) !== host || !db.isOpen) return;
    reconcileHandoffs(lib.handoffs(), ({ environmentId, threadId }) => {
      if (environmentId !== host.environmentId) return;
      const row = threads.find(t => t.id === threadId);
      // Old Connect readers omitted handoff even from a moved thread.
      if (!row || (host.connect && row.handoff === undefined)) return;
      return { handoff: row.handoff, arrived: row.arrived || (!!row.linkOrigin && row.id.startsWith("thread:import:")) };
    }, async params => { if (lib.finishHandoff(params)) changed(); }, pendingMoves);
    // A move in Personal needs no reservation, so an imported chat follows the thread itself.
    let moved = false;
    for (const { id, handoff } of threads) {
      if (handoff?.state !== "departed" || !handoff.environmentId || !handoff.threadId) continue;
      if (lib.moveContinuation({ environmentId: host.environmentId, threadId: id }, handoff)) moved = true;
    }
    if (moved) changed();
  }
  for (const host of hosts.values()) host.observeHandoffs = observeHandoffs;
  let lib, embeddings, backup, historyBackfill, documentText;
  const syncStorageQueue = new Map();
  const syncStorageDirty = new Set();
  const syncStorageReconcile = new Set();
  function scheduleStorageSync(hostId, { reconcile = false } = {}) {
    if (!lib?.spaceFiles?.enabled) return;
    if (syncStorageQueue.has(hostId)) {
      syncStorageDirty.add(hostId);
      if (reconcile) syncStorageReconcile.add(hostId);
      return;
    }
    const shouldReconcile = reconcile === true;
    const task = (async () => {
      try {
        const boundSpaces = lib.allSpaces().filter(sp => {
          const b = lib.spaceFiles.effectiveBinding(sp);
          return b.storageHostId === hostId;
        }).map(sp => {
          const b = lib.spaceFiles.effectiveBinding(sp);
          return { id: sp.id, name: sp.name, folderName: sp.folderName, storageRootId: b.storageRootId };
        });
        if (!boundSpaces.length) return;
        const allowedSpaceIds = new Set(boundSpaces.map(sp => sp.id));
        let since = lib.spaceFiles.getRemoteCursor(hostId);
        let changedAny = false;
        let moreLeft = false;
        for (let page = 0; page < 20; page++) {
          const feed = await work.storage.call(hostId, client => client.changes({
            since,
            limit: 200,
            includeText: true,
            reconcile: shouldReconcile && page === 0,
            spaces: boundSpaces,
          }));
          if (!feed) break;
          const applied = lib.spaceFiles.applyRemoteChanges(hostId, feed, { allowedSpaceIds });
          if (applied > 0) changedAny = true;
          if (Number.isSafeInteger(feed.cursor) && feed.cursor >= 0) since = feed.cursor;
          if (!feed.hasMore) {
            moreLeft = false;
            break;
          }
          moreLeft = true;
        }
        if (moreLeft) syncStorageDirty.add(hostId);
        // The next pass of the index, at most 30 seconds away, reads the new files.
        if (changedAny) changed();
        // The feed leaves PDF and Word files out, but the host announces their changes too.
        documentText?.wake();
      } catch { /* host may have gone offline; next reconnect/hint retries from saved cursor */ }
    })().finally(() => {
      syncStorageQueue.delete(hostId);
      const needsReconcile = syncStorageReconcile.delete(hostId);
      if (syncStorageDirty.delete(hostId) && work.storage.has(hostId)) {
        queueMicrotask(() => scheduleStorageSync(hostId, { reconcile: needsReconcile }));
      }
    });
    syncStorageQueue.set(hostId, task);
  }
  async function ensurePendingRemoteFolders(targetHostId = null) {
    if (!lib?.spaceFiles?.enabled) return;
    const syncedHosts = new Set();
    for (const sp of lib.uncreatedSpaces()) {
      const binding = lib.spaceFiles.effectiveBinding(sp);
      if (lib.spaceFiles.isLocalHost(binding.storageHostId)) continue;
      if (targetHostId && binding.storageHostId !== targetHostId) continue;
      if (!work.storage.has(binding.storageHostId)) continue;
      try {
        const restore = lib.spaceFiles.pendingRestore(sp.id);
        const result = await work.storage.ensureSpace(binding.storageHostId, {
          id: sp.id, name: sp.name, folderName: sp.folderName, storageRootId: binding.storageRootId,
        }, { exclusive: false, restore });
        if (restore && !result.restored) continue;
        if (restore) lib.spaceFiles.finishRestore(sp.id);
        lib.markSpaceFolderCreated(sp.id);
        syncedHosts.add(binding.storageHostId);
      } catch { /* host may be offline or root unmounted; next reconnect/discovery retries */ }
    }
    for (const hostId of syncedHosts) scheduleStorageSync(hostId);
  }
  const work = workHosts(
    config.connectFile,
    home,
    changed,
    config.connectTet,
    (...args) => assistant?.people.sync(...args),
    importGrants => assistant?.reconcileRemoteImportSources(importGrants.map(g => g.sourceId)),
    event => {
      if (event.type === "connected") {
        void ensurePendingRemoteFolders(event.hostId).finally(() => scheduleStorageSync(event.hostId, { reconcile: true }));
        if (event.hostId === config.backup?.storageHostId) void backup?.start();
        void historyBackfill?.wake();
      } else if (event.type === "offline" || event.type === "revoked") {
        if (event.hostId === config.backup?.storageHostId) backup?.interrupt();
      } else if (event.type === "hint") {
        scheduleStorageSync(event.hostId, { reconcile: false });
      }
    },
    undefined,
    {
      readers, db, observeHandoffs, contactOnly: !!config.mergedEngineId, links: () => lib.spaceFiles?.links,
      jobSettled(space, ref) {
        assistant.background.jobSettled(space, ref);
        void caretaker?.check();
      },
      onStatus: status => updates?.observe(status),
      notifications: {
        register(device, key) {
          if (!notifier) fail(503, "Notifications are unavailable.");
          notifier.register(device, key);
        },
        retain: devices => notifier?.retain(devices),
      },
    },
  );
  const projectsEnabled = config.projects === true;
  const storageDir = config.storageDir ?? (path !== ":memory:" ? dirname(path) : null);
  lib = createLibrary(db, sourceThread.bind(null, readers), {
    ...(projectsEnabled && { projects: true }),
    ...(storageDir && {
      storage: {
        tetDir: storageDir,
        localHostId: homeEnvironmentId,
        roots: config.storageRoots,
        backupRoots: config.backupRoots,
        libraryRoots: config.libraryRoots,
        remoteHosts: work.storage,
        onChange() { changed(); documentText?.wake(); },
      },
    }),
  });
  // The local host checks this view on demand, so a move counts at once. The switches between Spaces limit what
  // agents find. The owner's Rules & Skills reach their work in every Space, also an archived one.
  const engine = config.mergedEngineId === undefined ? "home" : "(SELECT environmentId FROM tet_merged_engine WHERE id=1)";
  const personalThreadsView = `CREATE VIEW seszat_personal_threads AS
      SELECT ${engine} AS environment_id, key->>'threadId' AS thread_id
      FROM tet_owner, lib_threads JOIN lib_spaces ON lib_spaces.id=lib_threads.spaceId
      WHERE owner='local:' || home AND key->>'source'='seszat' AND key->>'environmentId'=${engine}
        AND NOT EXISTS (SELECT 1 FROM lib_removed r WHERE r.key=lib_threads.key)`;
  const currentView = db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='seszat_personal_threads'").get()?.sql;
  if (currentView !== personalThreadsView) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`DROP VIEW IF EXISTS seszat_personal_threads; ${personalThreadsView};`);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }
  // Off until the configuration names a library root. Before that nothing here touches the database.
  const deliveries = config.library?.rootId && lib.spaceFiles ? createDeliveries(db, { rootId: config.library.rootId, lib, storage: work.storage, changed() { changed(); documentText?.wake(); },
    resolve(caller, space) {
      const { environmentId, threadId, parentThreadId, messageId, op } = caller;
      const reading = op === "read" || op === "readChunk";
      // Tet's single contact thread spans Spaces. Require its reserved post or event so hidden-Space posts never widen to Personal.
      if (!reading && threadId && (caller.historyId || messageId) && conversation.isContact(liveRef(environmentId, threadId))) {
        if (caller.historyId && messageId && !lib.spaceOf({ ...liveRef(environmentId, threadId), messageId, fileId: caller.historyId })) return null;
        const own = contactPostSpace(threadId, messageId);
        if (!own || (space && space !== own.id)) return null;
        return own;
      }
      // A historical upload has no interactive choice of destination. Resolve the
      // current source again inside commit, including any removed ancestor.
      if (!reading && caller.historyId) {
        const ref = liveRef(environmentId, threadId);
        if (!historyRoot(readers, ref)) return null;
        const id = lib.spaceOf(messageId ? { ...ref, messageId, fileId: caller.historyId } : ref);
        return id && (!space || space === id) ? lib.spaces().find(row => row.id === id) : null;
      }
      const from = reading && threadId != null ? fileReaderSpace(caller) : deliverySpace(caller);
      if (!from) return null;
      const { callerSpaceId, space: chosen } = resolveAgentSpaces(environmentId, threadId, space ?? null, { parentThreadId, from });
      if (chosen) return chosen;
      const own = resolveAgentSpaces(environmentId, threadId, callerSpaceId, { parentThreadId, from }).space;
      return own.id === callerSpaceId ? own : null;
    },
    rootOf({ environmentId, threadId }) {
      const root = threadId && sourceThread(readers, liveRef(environmentId, threadId));
      return root ? JSON.stringify(liveRef(root.environmentId, root.threadId)) : null;
    },
    gone }) : null;
  const catalog = createCatalog(lib, hosts, readers, ref => assistant.background.spaceOfThread(ref), deliveries?.bytes);
  // Off until the configuration turns it on. Turned off again, the home keeps no text of the documents.
  const documentTextPath = path === ":memory:" ? path : join(dirname(path), "document-text.sqlite");
  if (config.documentSearch === true) {
    documentText = createDocumentText(documentTextPath, db, { lib, storage: work.storage,
      openItem: ({ spaceId, id, revisionId }) => catalog.document(spaceId, id, revisionId) });
  } else if (path !== ":memory:") removeDocumentText(documentTextPath);
  const searchFiles = createFileSearch(db, { lib, storage: work.storage, readers, deliveries, documentText, contact: ref => conversation.isContact(ref) });
  const spaceTopics = createSpaceTopics(db, lib);
  embeddings = createEmbeddings(db, { lib, hosts: readers, home, config, directory: dirname(path),
    contact: () => conversation.contact(), owner,
    readDecision: (space, relPath, opts) => spaceDecisions.readTextFile(space, relPath, opts) });
  const memory = createMemory({ db, contact: () => conversation.contact(), lib, hosts: readers, home, embeddings });
  const conversation = createConversations(db, { lib, catalog, hosts, home, memory, changed });
  const collections = projectsEnabled ? createProjectCollections(db, { lib, readers, storage: work.storage, changed, createProject,
    contact: ref => conversation.isContact(ref), openTasks: async (id, signal) =>
      id.startsWith("kata-") ? (await assistant.kata.overview(new Set([id]), signal)).get(id)?.openTasks ?? 1 : 0 }) : null;
  const helpers = createDynamicHelpers(db, { home, lib, projectDocumentOp, changed });
  assistant = createAssistant(db, { mailFiles: projectsEnabled ? deliveries?.mailFiles : undefined, home, hosts, readers, lib, helpers, catalog, conversation, memory, work, config, quietHours, setQuietHours, changed, call, control, tasks, questionReasons, homeDir: config.homeDir ?? dirname(path) });
  updates = createUpdateMonitor(db, {
    home,
    work,
    deliver: (eventId, text, signal) => assistant.deliver("personal", eventId, text, signal),
    changed,
  });
  watches = createFollowUps(db, { host: home, feeds, quietHours, backgroundWork: assistant.backgroundWork, changed, background: assistant.background,
    allowed: async ({ spaceId, ref }) => {
      if (!lib.spaces().some(space => space.id === spaceId)) return false;
      const isContact = ref.source === "seszat" && conversation.isContact(ref);
      if (home.tetOnly && ref.source === "seszat" && ref.environmentId === homeEnvironmentId && !isContact) return false;
      if (isContact) {
        await catalog.message("personal", ref);
        return true;
      }
      await catalog.message(spaceId, ref);
      return lib.canRead(spaceId, ref);
    },
  });
  assistant.attach(watches);
  const eventRun = db.prepare("SELECT 1 FROM tet_runs WHERE runId=? AND kind='event'");
  presence = followPresence({ home, contact: () => conversation.contact(), onChange: () => onChanged() });
  const seenFromPersonal = spaceId => {
    if (spaceId === "personal") return true;
    const spaces = lib.spaces();
    const personal = spaces.find(row => row.id === "personal"), source = spaces.find(row => row.id === spaceId);
    return !!personal && !!source && sees(personal, source);
  };
  notifier = tetNotifier({
    file: config.notificationsFile ?? (path !== ":memory:" ? join(dirname(path), "notifications.sqlite") : ":memory:"),
    home,
    contact: () => conversation.contact(),
    cards: since => assistant.background.cardStates(since),
    actions: () => assistant.integrations.actions(),
    visible: seenFromPersonal,
    isEventRun: runId => !!eventRun.get(runId),
    quiet: () => isQuietTime(quietHours, (config.now ?? Date.now)()),
    send: message => work.notify(message),
    changed: () => onChanged(),
    ...(config.now && { now: config.now }),
  });
  // Lists a folder in OneDrive through the person's own connection, to see what really arrived there.
  const { oneDrive } = config.backup ?? {};
  const cloud = oneDrive && (async (folder, { signal, touch }) => {
    const read = async (tool, args) => {
      touch();
      const { structuredContent, content } = await assistant.integrations.read(oneDrive.spaceId ?? "personal", oneDrive.integration, tool, args, signal);
      return structuredContent ?? JSON.parse(content[0].text);
    };
    const { id } = await read("file_details", { path: oneDrive.folder });
    const inside = await read("file_details", { id, path: folder }).catch(error => { if (error.status !== 404) throw error; });
    const found = [];
    for (let page = inside && { more: true }; page?.more;) {
      page = await read("list_files", { folderId: inside.id, ...(page.nextCursor && { cursor: page.nextCursor }) });
      found.push(...page.items.map(({ name, size, quickXorHash }) => ({ name, size, hash: quickXorHash })));
    }
    return found;
  });
  backup = config.backup && createBackup(dirname(path), config.backup, { cloud, hosts, work, lib, conversation, changed });
  historyBackfill = deliveries ? createHistoryBackfill(db, {
    homeEnvironmentId,
    lib,
    deliveries,
    storage: work.storage,
    changed: () => onChanged(),
    eventTimes: async (threadId, signal) => home.ready ? eventTimes(home, threadId, signal) : null,
    ...(config.now && { now: config.now }),
  }) : null;
  let projectTimer, projectDiscovery, projectRefreshQueued = false, projectEdits = 0, decisions, links;
  const projectSync = new AbortController();
  // A new project joins the Space of its neighbours: the projects with repositories from the same owner.
  async function withNeighbours(rows, signal) {
    const known = new Map(lib.allSpaces().map(row => [row.id, row.parentId]));
    if (rows.every(row => known.has(row.id)) || ![...known.values()].some(id => id && id !== "personal")) return rows;
    const overview = await assistant.kata.overview(new Set(rows.map(row => row.id)), signal).catch(() => new Map());
    const owners = id => (overview.get(id)?.repositories ?? []).map(key => key.split("/").slice(0, 2).join("/"));
    return rows.map(row => {
      if (known.has(row.id)) return row;
      const mine = new Set(owners(row.id));
      const shared = new Set(rows.filter(({ id }) => known.get(id) && owners(id).some(owner => mine.has(owner))).map(({ id }) => known.get(id)));
      return shared.size === 1 ? { ...row, parentId: [...shared][0] } : row;
    });
  }
  let projectsRead = false;
  async function discoverProjects() {
    if (projectDiscovery) {
      projectRefreshQueued = true;
      return projectDiscovery;
    }
    clearTimeout(projectTimer);
    projectTimer = null;
    projectDiscovery = (async () => {
      const { signal } = projectSync;
      const edits = projectEdits;
      const result = await assistant.kata.projects(signal).catch(() => ({ rows: [], decisions: { tasks: [], partial: true } }));
      const rows = await withNeighbours(result.rows, signal);
      if (signal.aborted) return;
      // These rows may predate a rename or an answer that finished meanwhile. Read them again.
      if (edits !== projectEdits) {
        projectRefreshQueued = true;
        return;
      }
      const updated = JSON.stringify(decisions) !== JSON.stringify(result.decisions) ||
        JSON.stringify(links) !== JSON.stringify(result.links);
      links = result.links;
      decisions = result.decisions;
      if (lib.linkProjects(rows) || updated) changed();
      projectsRead = true;
      await ensurePendingRemoteFolders();
      if (signal.aborted) return;
      await assistant.taskReviews.refresh(signal).catch(() => {});
      if (signal.aborted) return;
      projectTimer = setTimeout(discoverProjects, 60_000).unref();
    })().finally(() => {
      projectDiscovery = null;
      if (projectRefreshQueued && !projectSync.signal.aborted) {
        projectRefreshQueued = false;
        void discoverProjects();
      }
    });
    return projectDiscovery;
  }
  const readContact = createContactReader({ home, lib, conversation, assistant });
  function requireWorker(contactOnly = home.tetOnly) {
    if (contactOnly) fail(403, "This computer serves Tet only. Choose a work host.");
  }
  const modified = result => { changed(); return result; };
  function requireSpaceFiles() {
    if (!lib.spaceFiles?.enabled) fail(503, "Space folder storage is not configured.");
    return lib.spaceFiles;
  }

  // The documents at the top of a Space's or a project's folder, on whichever host keeps it.
  async function documentFiles(sp, signal) {
    const { storageHostId, storageRootId } = lib.spaceFiles.effectiveBinding(sp);
    const { entries = [] } = lib.spaceFiles.isLocalHost(storageHostId) ? lib.spaceFiles.list(sp, "") :
      await work.storage.call(storageHostId, client =>
        client.list({ id: sp.id, name: sp.name, folderName: sp.folderName, storageRootId }, { path: "" }, signal));
    return entries.filter(entry => entry.kind === "file" && !entry.conflict && documentType(entry.name));
  }

  const projectsIn = (s, archived) => heldProjects(lib.spaces(), s, archived);
  const spaceDecisions = createSpaceDecisions({
    lib,
    storage: work.storage,
    projectsIn,
    spaceById: id => lib.spaces().find(row => row.id === id),
  });

  // All assignable documents in a Space and its projects, including subfolders, without reading contents.
  async function spaceTopicDocuments(space, signal) {
    return listAssignableTopicDocuments({
      space,
      projects: projectsIn(space.id, space.archived),
      spaceFiles: lib.spaceFiles,
      listRemote: (storageHostId, target, path, scope) =>
        work.storage.call(storageHostId, client => client.list(target, { path }, scope)),
      documentType,
      projectDocument,
      items: id => lib.items(id),
      signal,
    });
  }

  // The latest documents of a Space and its projects. A folder that cannot be read makes the answer partial.
  async function spaceDocuments(space, signal) {
    const sources = [space, ...projectsIn(space.id)];
    const documents = [];
    let partial = false;
    if (lib.spaceFiles?.enabled) {
      // A sleeping host must not hold back the documents of the others.
      const scope = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
      await parallel(sources, 4, async source => {
        try {
          for (const { name, revisionId, mtimeMs } of await documentFiles(source, scope))
            documents.push({ spaceId: source.id, name, revisionId, updatedAt: new Date(mtimeMs).toISOString() });
        } catch (error) {
          signal.throwIfAborted();
          // A new project has no folder until something is saved there.
          partial ||= error.status !== 404;
        }
      });
    } else for (const { id } of sources) {
      for (const item of lib.items(id)) {
        if (item.spaceId === id && projectDocument(item))
          documents.push({ spaceId: id, name: item.name, revisionId: item.revisionId, updatedAt: item.createdAt });
      }
    }
    return { partial, documents: documents
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name)).slice(0, 20) };
  }

  async function projectDocumentOp(sp, op, args = {}, signal, recheck) {
    const result = await projectDocumentData(sp, op, args, signal, recheck);
    const withRef = row => ({ ...row, ...legacyRef(sp.id, "file", row.itemId, row.revisionId, row.currentRevisionId) });
    if (op === "list") return result.map(withRef);
    return op === "read" ? withRef(result) : result;
  }

  async function projectDocumentData(sp, op, args, signal, recheck) {
    if (!sp?.kataProject) fail(404, "Library entry unavailable");
    if (lib.spaceFiles?.enabled) {
      const binding = lib.spaceFiles.effectiveBinding(sp);
      if (!lib.spaceFiles.isLocalHost(binding.storageHostId)) {
        const spaceRef = {
          id: sp.id,
          name: sp.name,
          folderName: sp.folderName,
          storageRootId: binding.storageRootId,
        };
        if (op === "list") {
          return (await documentFiles(sp, signal))
            .map(({ name, revisionId, itemId }) => ({ name, ...(itemId ? { itemId } : {}), revisionId }))
            .sort((a, b) => Number(b.name === "decisions.md") - Number(a.name === "decisions.md")
              || a.name.localeCompare(b.name));
        }
        if (op === "read") {
          const cleanItemId = typeof args.itemId === "string" && args.itemId.trim() ? args.itemId.trim() : null;
          if (cleanItemId) {
            if (cleanItemId.length > 128 || cleanItemId.includes("\0")) fail(400, "Invalid library input");
            const result = await work.storage.call(
              binding.storageHostId,
              client => {
                recheck?.();
                return client.read(spaceRef, undefined, {
                  itemId: cleanItemId,
                  revisionId: args.revisionId ?? null,
                  allowHydrate: false,
                }, signal);
              },
            );
            if (result.itemId !== cleanItemId) fail(404, "Library entry unavailable");
            if (args.revisionId && result.revisionId !== args.revisionId) fail(404, "Revision not found.");
            const docName = result.path ?? result.name;
            const mime = typeof result.name === "string" ? documentType(result.name) : null;
            if (!mime) fail(404, "Library entry unavailable");
            const binary = !mime.startsWith("text/");
            const versionMeta = result.currentRevisionId !== undefined
              ? { currentRevisionId: result.currentRevisionId, isCurrent: result.isCurrent ?? (result.revisionId === result.currentRevisionId) }
              : {};
            if (binary) {
              const base64 = typeof result.base64 === "string" ? result.base64 : Buffer.from(result.text ?? "", "utf8").toString("base64");
              return { name: docName, itemId: result.itemId, revisionId: result.revisionId, ...versionMeta, mime, base64 };
            }
            const text = result.text ?? (typeof result.base64 === "string" ? Buffer.from(result.base64, "base64").toString("utf8") : "");
            return { name: docName, itemId: result.itemId, revisionId: result.revisionId, ...versionMeta, text };
          }
          const name = args.name;
          const mime = typeof name === "string" && name.trim() && !name.includes("\0") ? documentType(name) : null;
          if (!mime) fail(400, "Invalid library input");
          const binary = !mime.startsWith("text/");
          const result = await work.storage.call(
            binding.storageHostId,
            client => {
              recheck?.(); // Acquiring a remote storage connection can outlive a helper grant.
              return client.read(spaceRef, name, {
                revisionId: args.revisionId ?? null,
                allowHydrate: false,
                asBase64: binary,
              }, signal);
            },
          );
          if (args.revisionId && result.revisionId !== args.revisionId) fail(404, "Revision not found.");
          const identity = typeof result.itemId === "string" && result.itemId ? { itemId: result.itemId } : {};
          const versionMeta = result.currentRevisionId !== undefined
            ? { currentRevisionId: result.currentRevisionId, isCurrent: result.isCurrent ?? (result.revisionId === result.currentRevisionId) }
            : {};
          if (binary) return { name, ...identity, revisionId: result.revisionId, ...versionMeta, mime, base64: result.base64 };
          const text = result.text ?? (typeof result.base64 === "string" ? Buffer.from(result.base64, "base64").toString("utf8") : "");
          return { name, ...identity, revisionId: result.revisionId, ...versionMeta, text };
        }
        const name = args.name;
        const mime = typeof name === "string" && name.trim() && !name.includes("\0") ? documentType(name) : null;
        if (!mime) fail(400, "Invalid library input");
        const binary = !mime.startsWith("text/");
        if (op === "write") {
          const { text, base64, baseRevisionId } = args;
          if (binary ? typeof base64 !== "string" || text !== undefined : typeof text !== "string" || base64 !== undefined) {
            fail(400, binary ? "Provide base64 only for this file." : "Provide text only for this document.");
          }
          if (baseRevisionId !== null && (typeof baseRevisionId !== "string" || !baseRevisionId.trim() || baseRevisionId.includes("\0"))) {
            fail(400, "Invalid library input");
          }
          const written = await work.storage.call(
            binding.storageHostId,
            client => {
              recheck?.();
              return client.write(spaceRef, name, { text, base64, baseRevisionId }, signal);
            },
          );
          scheduleStorageSync(binding.storageHostId);
          return modified({ name, ...(written.itemId ? { itemId: written.itemId } : {}), revisionId: written.revisionId });
        }
        fail(400, "Unknown document tool.");
      }
    }
    const documents = lib.documents(sp.id);
    if (op === "list") return documents.list();
    if (op === "read") return documents.read(args.name, args.revisionId, { itemId: args.itemId });
    if (op === "write") return modified(documents.write(args));
    fail(400, "Unknown document tool.");
  }
  // Stop a matter's current run, or write to it by command ID (lookup only reads).
  async function control(s, action, p, signal) {
    if (p.ref?.environmentId === homeEnvironmentId) {
      requireWorker();
      return conversation.control(s, action, p, signal);
    }
    if (p.ref?.source !== "seszat" || !lib.canRead(s, p.ref)) fail(403, "Work unavailable in this Space.");
    const { text, files, runId, commandId, lookup, report, known, settled, discard, expected } = p;
    return modified(await work.call(p.ref.environmentId, action,
      { space: s, threadId: p.ref.threadId, text, files, runId, commandId, lookup, report, known, settled, discard, expected }, signal));
  }

  const handovers = assistant.kata && createPullHandovers(db, {
    kata: assistant.kata, getSpace: lib.space, now: config.now, discoverProjects,
    care: space => caretaker.read(space), checkNewTask: from => checkNewTask(from), findProject: (caller, name) => findAgentSpace(caller, name, row => row.kataProject),
    reported: project => reported(project), automatic: op => grants.automatic(op), enrolled: (...args) => grants.enrolled(...args), tool: op => grants.tool(op),
  });
  const documentLinks = createDocumentLinks(db, {
    lib, storage: work.storage, kata: assistant.kata, now: config.now, findSpace: (caller, query) => findAgentSpace(caller, query),
    callerOf: (environmentId, threadId, parentThreadId) =>
      agentSpace(environmentId ?? lib.environmentOf(threadId) ?? homeEnvironmentId, threadId, parentThreadId),
  });
  const frictionReports = createFrictionReports(db, {
    lib,
    sourceThread: ref => sourceThread(readers, ref),
    kata: assistant.kata,
    findSpace: (caller, query, wanted) => findAgentSpace(caller, query, wanted),
    contact: () => conversation.contact(),
    now: config.now,
    projectsReady: () => projectsRead ? undefined : discoverProjects(),
  });
  const grants = handovers && createDeliveryGrants(db, {
    handovers, now: config.now, hosts: () => work.deliveryHosts().map(host => ({ ...host, actions: host.actions.filter(action => automated.includes(action)) })),
    releases: (...args) => work.releaseState(...args),
    perform: (...args) => work.pullAction(...args), targets: (...args) => work.deliveryTargets(...args),
    task: (link, signal) => assistant.kata.pullTask(lib.space(link.project), link.ref, signal),
    active: id => granted(home) && lib.spaces().some(row => row.id === id && !row.archived),
  });
  const jobs = createReleaseJobGrants(db, {
    now: config.now, hosts: () => work.deliveryHosts(), perform: (...args) => work.releaseJob(...args), scheduled: (...args) => !!grants?.scheduled(...args),
    active: id => granted(home) && lib.spaces().some(row => row.id === id && !row.archived),
  });
  const runJob = (spaceId, order, signal) => jobs.run(lib.space(spaceId), order, signal);
  const timetable = grants && createReleaseTimetable(db, {
    computers: () => grants.timetables(), now: config.now, run: runJob, outcome: (spaceId, id, signal) => jobs.outcome({ id: spaceId }, id, signal),
    // The first line of the reason names the problem, so the same one makes one task until somebody has closed it.
    async trouble({ spaceId, project }, { job, reason }, signal) {
      const owner = lib.spaces().filter(row => row.kataProject && row.parentId === spaceId).sort((a, b) => (b.kataProject === project) - (a.kataProject === project))[0];
      if (!owner) fail(404, "This Space has no project.");
      const { tasks } = await assistant.kata.board([owner], signal), pl = polish(...tasks.slice(0, 50).map(task => task.title));
      const first = reason.split("\n")[0] || (pl ? "bez podanej przyczyny" : "no reason given");
      const title = `${pl ? "Wydanie stanęło" : "A release stopped"} (${job}): ${first}`.slice(0, 200);
      if (tasks.some(task => task.stage !== "done" && task.title === title)) return;
      const again = `nostreka-ai pulls release ${job} --reason "…"`;
      await assistant.kata.create(owner, { title, priority: 0, metadata: { "nostreka.involve": "trust", "nostreka.go": true }, body: reason + "\n\n" + (pl ?
        `Napraw przyczynę i oddaj poprawkę jak każdą zmianę. Następne wydanie ruszy samo o swojej godzinie, a od razu uruchamia je \`${again}\`.` :
        `Repair the cause and hand the repair over like any change. The next release starts by itself at its hour, and \`${again}\` starts it now.`) }, signal);
    },
  });
  const delivery = grants && createPullDelivery(db, {
    handovers, grants, now: config.now, woke: () => void caretaker.check(), promote: runJob, releaseNow: (...args) => timetable.ask(...args),
    look: (op, { environmentId, accountId }, more, signal) => {
      const at = op.id.lastIndexOf("#");
      return work.pullState(environmentId, { repository: op.id.slice(0, at), number: Number(op.id.slice(at + 1)), accountId, ...more }, signal);
    },
    task: (link, signal) => assistant.kata.pullTask(lib.space(link.project), link.ref, signal),
  });
  // What agents see on the command line, with the tasks they may read.
  const seenBy = caller => id => lib.spaces().some(row => row.id === id && sees(caller, row));
  const listPulls = caller => ({
    pulls: (delivery?.list(op => seenBy(caller)(op.tasks[0]?.project)) ?? [])
      .map(({ tasks, ...row }) => ({ ...row, tasks: tasks.map(link => `${lib.space(link.project).kataProject}#${link.ref}`) })),
    ...timetable?.read(seenBy(caller)),
  });
  // Whether the person hears of a project in the daily report, so that work which keeps stopping is no question.
  const reported = project => assistant.backgroundWork.enabled && !!dailyReport?.covers(project);
  caretaker = assistant.kata && createCaretaker(db, {
    handovers, problems: signal => delivery.problems(signal), heard: id => delivery.heard(id),
    callbacks: signal => delivery.callbacks(signal), acknowledge: id => delivery.acknowledge(id),
    reports: (space, signal) => frictionReports.nextBatch(space, signal),
    repairs: (space, signal) => frictionReports.repairAlone(space, signal),
    kata: assistant.kata, readers, projectsIn, spaceOf: lib.spaceOf, changed, result: (s, job, signal) => assistant.jobResult(s, job, signal, { inputsOnly: true }), taskHost: () => work.taskHost(), now: config.now,
    spaces: () => granted(home) ? lib.spaces().filter(row => !row.archived && !row.kataProject) : [],
    autonomy: assistant.autonomy.inSpace, reported,
    start: (s, { environmentId, title, text, commandId, onReserved }, signal) =>
      call("startWork", s, { targetEnvironmentId: environmentId, title, text, files: [], commandId, onReserved }, signal),
    write: (s, p, signal) => control(s, "write", p, signal),
    settle: (s, p, signal) => control(s, "settle", p, signal),
    async adopt(s, { ref, commandId }, signal) {
      if (lib.spaceOf(ref) !== s) fail(403, "Work unavailable in this Space.");
      await (ref.environmentId === homeEnvironmentId ? conversation.adopt(s, ref, commandId, signal) :
        work.call(ref.environmentId, "adopt", { space: s, threadId: ref.threadId, commandId }, signal));
    },
  });

  const origin = taskOrigin(db, {
    tasks, assigned: (environmentId, threadId) => caretaker.assigned(environmentId, threadId),
    snapshot(environmentId, threadId) {
      const host = readers.get(environmentId);
      if (listed(host, threadId)) return host.client.threads.getSnapshot(threadId, { bounded: true });
    },
  });
  // Tet tells news in its one conversation in Personal, so it has to see the project from there.
  const { news } = assistant.background;
  async function openThread({ environmentId, threadId }, signal) {
    const ref = liveRef(environmentId, threadId), space = lib.spaceOf(ref);
    if (!space) fail(404, "Conversation unavailable.");
    const commandId = randomUUID();
    await (environmentId === homeEnvironmentId ? conversation.adopt(space, ref, commandId, signal) :
      work.call(environmentId, "adopt", { space, threadId, commandId }, signal));
    return { space, ref };
  }
  // A thread that worked out of sight comes onto the person's list.
  async function showThread(from, signal) {
    caretaker?.show(from.threadId);
    const { space, ref } = await openThread(from, signal);
    await control(space, "settle", { ref, settled: false }, signal);
  }
  async function leads(lead) {
    const host = readers.get(lead.environmentId);
    const rows = host?.ready && granted(host) ? await listThreads(host).catch(() => null) : null;
    const row = rows?.find(row => row.id === lead.threadId);
    return !!row && !row.settledAt && !row.archivedAt && !row.deletedAt;
  }
  async function writeTo(target, text, commandId, signal) {
    const { space, ref } = await openThread(target, signal);
    await control(space, "write", { ref, text, files: [], commandId }, signal);
  }
  const uuid = id => `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-a${id.slice(17, 20)}-${id.slice(20, 32)}`;
  news.attach({
    arrived: () => assistant.background.events.newsArrived(),
    // Before the first conversation with Tet there is nowhere to tell it.
    reachable: project => assistant.backgroundWork.enabled && !!conversation.contact() && seenFromPersonal(project),
    deliver: (eventId, text, signal) => assistant.deliver("personal", eventId, text, signal),
    show: showThread,
    async task(caller, from, name, signal) {
      const [, title, ref] = typeof name === "string" && /^([^#\s]+)#([0-9a-z]{4,26})$/i.exec(name.trim()) || [];
      if (!title) fail(400, "Name the task as project#ref.");
      const project = findAgentSpace(caller, title, row => row.kataProject);
      const { lead, parts, ...task } = await assistant.kata.newsTask(project, ref.toLowerCase(), signal);
      // Whoever finished the task can tell that it works, and whoever closed the last part that the whole does.
      const own = new Set([...origin.tasksOf(from.environmentId, from.threadId).all, ...origin.closed(from.environmentId, from.threadId)]);
      const works = [task.uid, ...parts].some(uid => own.has(uid));
      return { ...task, name: `${project.kataProject}#${task.ref}`, projectId: project.id, works, ...(lead && { lead: { ...lead, open: await leads(lead) } }) };
    },
    async sendBack(row, text, signal) {
      await showThread(row.from, signal).catch(error => { if (error.status !== 503) throw error; });
      await writeTo(row.from, text, uuid(row.id), signal);
    },
    async relay(row, text, commandId, signal) {
      const target = row.lead && await leads(row.lead) ? row.lead : row.from;
      await writeTo(target, text, commandId, signal);
      return { environmentId: target.environmentId, threadId: target.threadId };
    },
  });
  const { features } = assistant.background;
  const taskHostOf = threadId => lib.environmentOf(threadId) ?? homeEnvironmentId;
  const dailyReport = caretaker && createDailyReport(db, {
    spaces: () => lib.spaces(), care: space => caretaker.read(space), settings: assistant.autonomy.settings,
    enabled: () => granted(home) && home.ready && assistant.backgroundWork.enabled, quietHours, now: config.now,
    news, features, events: assistant.kata.events, pausedPlans: assistant.kata.pausedPlans,
    reports: async (holders, options, signal) => {
      const results = await Promise.all(holders.map(space => frictionReports.serious(space, options, signal)));
      return { reports: results.flatMap(row => row.reports), partial: results.some(row => row.partial) };
    },
    write: (prompt, schema, signal) => toolFree(home, "helper", prompt, schema, signal),
    deliver: (...args) => assistant.deliver("personal", ...args),
  });

  if (dailyReport) assistant.background.events.attachReport(dailyReport);
  const switchable = {
    projects: () => projectsEnabled, "document-search": () => !!documentText, library: () => !!deliveries, backup: () => !!config.backup,
    tasks: () => !!assistant.kata, caretaker: () => !!caretaker && lib.spaces().some(space => !space.archived && !space.kataProject && caretaker.read(space).mode !== "off"),
    "daily-report": () => !!dailyReport?.on(),
  };
  features.attach({ has: part => !!switchable[part]?.(), reachable: () => assistant.backgroundWork.enabled && !!conversation.contact() });

  addons = addonState({ home, readers, lib,
    label(rows) {
      assistant.background.labelHelpers(rows, () => true);
      caretaker?.hide(rows);
    },
    tet: () => ({ ...presence.value, job: assistant.background.workingTopic(seenFromPersonal), unread: watches.unreadEvents().length + conversation.unreadMessages().length,
      // A helper's question and an action to approve wait on Tet's own cards, not in a thread of the list.
      waiting: presence.value?.waiting || assistant.background.waitingJobs().length > 0 ||
        assistant.integrationActions(() => true).some(row => row.status === "pending") }),
    quiet: () => isQuietTime(quietHours, (config.now ?? Date.now)()) });

  // Why agents may ask the person about a task of this project. Nothing where no caretaker looks after it.
  function questionReasons(projectUid) {
    const rows = lib.spaces(), project = rows.find(row => row.id === "kata-" + projectUid.toLowerCase());
    const space = project && !project.archived && rows.find(row => row.id === project.parentId);
    if (caretaker && space && !space.archived && caretaker.read(space).mode !== "off") return assistant.autonomy.inSpace(space.id).reasons;
  }

  // A repair that comes from a report leads to no further tasks. A subagent works on the task of its main thread. Once the
  // person writes in that thread, they lead what comes of it.
  function checkNewTask({ environmentId, threadId, parentThreadId }) {
    if (!threadId) return;
    const main = sourceThread(readers, liveRef(environmentId, threadId)) ?? { environmentId, threadId: parentThreadId || threadId };
    if (caretaker?.owns(main.threadId) && frictionReports.endsHere([...origin.tasksOf(main.environmentId, main.threadId).all]))
      fail(409, "Nothing was saved. This repair comes from a report and leads to no further tasks. Note what you found with `report_friction` and finish the task you have. Name that task when you hand over a pull request.");
  }

  async function checkTaskWrite(write, signal) {
    const threadId = write.headers["x-seszat-thread-id"];
    const { environmentId } = write;
    await meetThread({ environmentId, threadId });
    if (write.method === "POST" && /^\/api\/v1\/projects\/\d+\/issues$/.test(write.pathname)) checkNewTask({ environmentId, threadId });
    const body = await documentLinks.taskWrite(write, signal);
    // Resolve the parent first so a new part inherits the conversation of its case.
    const grouped = await origin.apply({ ...write, body: body ?? write.body }, signal);
    const changed = await caseWrite(tasks, { ...write, body: grouped ?? body ?? write.body }, signal, questionReasons, async (id, metadata) => {
      if (grouped && metadata?.["nostreka.involve"] === "trust") return;
      const host = readers.get(environmentId);
      if (!host?.ready) return;
      const row = (await listThreads(host).catch(() => [])).find(row => row.id === id);
      if (!row?.latestUserAuthoredMessageAt || row.applicationAgent || row.settledAt || row.archivedAt ||
          row.delegatedFrom || row.lineage?.relationshipToParent === "subagent" || row.lineage?.workflowStep || row.lineage?.sideChat ||
          caretaker.owns(id)) return;
      return { environmentId, threadId: id };
    });
    return changed ?? grouped ?? body;
  }

  // The Space of the calling conversation, or of its parent for a subagent. Archiving it changes nothing here.
  function agentSpace(environmentId, threadId, parentThreadId) {
    const assigned = id => typeof environmentId === "string" && environmentId && typeof id === "string" && id
      ? lib.spaceOf(liveRef(environmentId, id), { requireAssignment: true }) : null;
    const id = assigned(threadId) ?? (threadId ? assigned(parentThreadId) : null) ?? "personal";
    return lib.spaces().find(row => row.id === id) ?? { id, seesOthers: false, visibleToOthers: false };
  }
  function agentProject(environmentId, threadId, parentThreadId) {
    const assigned = id => typeof environmentId === "string" && environmentId && typeof id === "string" && id
      ? lib.projectOf(liveRef(environmentId, id)) : null;
    const id = assigned(threadId) ?? (threadId ? assigned(parentThreadId) : null);
    return id ? lib.spaces().find(row => row.id === id && row.parentId) ?? null : null;
  }
  // A subagent asks within seconds of its start. Until its parent is known it would pass for a conversation in Personal.
  async function meetThread({ environmentId, threadId }) {
    if (typeof environmentId !== "string" || !environmentId || typeof threadId !== "string" || !threadId) return;
    const ref = liveRef(environmentId, threadId);
    if (!lib.spaceOf(ref, { requireAssignment: true })) await loadThreads(readers, [ref]).catch(() => {});
  }
  // meetThread may have raced the first listing of a subagent. Only a known thread
  // or a saved assignment establishes a reader. Resolve it again after every wait.
  function fileReaderSpace({ environmentId, threadId }) {
    const id = environmentId && threadId && lib.spaceOf(liveRef(environmentId, threadId));
    if (!id) fail(503, "Thread origin temporarily unavailable.");
    return lib.spaces().find(row => row.id === id);
  }
  function contactPostSpace(threadId, messageId) {
    if (typeof messageId !== "string" || !messageId) return null;
    const post = db.prepare("SELECT spaceId FROM tet_posts WHERE kind IN ('tet','notice') AND threadId=? AND messageId=?").get(threadId, messageId)
      ?? db.prepare("SELECT spaceId FROM tet_events WHERE threadId=? AND eventId=?").get(threadId, messageId);
    return post ? lib.spaces().find(row => row.id === post.spaceId) ?? null : null;
  }
  // The Space a file handed over in a conversation belongs to. A deleted conversation keeps the Space the person last
  // gave it, or the one it had when the file was handed over. One that nobody ever moved is in Personal, but for a
  // subagent whose main conversation is unknown nothing says who may see the file.
  function deliverySpace({ environmentId, threadId, parentThreadId, spaceId, messageId }) {
    if (threadId && messageId && conversation.isContact(liveRef(environmentId, threadId))) {
      return contactPostSpace(threadId, messageId);
    }
    const own = id => id && sourceThread(readers, liveRef(environmentId, id)) ? agentSpace(environmentId, id) : null;
    const live = own(threadId) ?? own(parentThreadId);
    if (live || !threadId) return live ?? agentSpace(environmentId, threadId, parentThreadId);
    const savedAt = (at, id) => at ? lib.savedSpaceOf(liveRef(at, id)) : null;
    const saved = id => id ? savedAt(environmentId, id) ?? savedAt(lib.environmentOf(id), id) : null;
    const kept = saved(threadId) ?? saved(parentThreadId) ?? spaceId;
    if (kept) return lib.spaces().find(row => row.id === kept) ?? null;
    return parentThreadId && gone({ environmentId, threadId }) ? null : agentSpace(environmentId, threadId, parentThreadId);
  }
  // The computer's own list of conversations no longer has this one.
  function gone({ environmentId, threadId }) {
    const host = readers.get(environmentId);
    return !!threadId && !!host?.ready && host.lineage?.config === host.config && !listed(host, threadId);
  }
  const agentSees = caller => row => sees(caller, row);

  function findAgentSpace(caller, spaceQuery, wanted = () => true) {
    if (typeof spaceQuery !== "string" || !spaceQuery.trim()) fail(400, "Invalid Space.");
    const q = spaceQuery.trim();
    const ql = q.toLowerCase();
    const only = rows => {
      if (rows.length > 1) fail(409, "Ambiguous Space name; use Space ID or project name: " +
        rows.map(({ id, kataProject }) => id + (kataProject ? " (project)" : "")).join(", "));
      return rows[0];
    };
    const named = rows => rows.find(row => row.kataProject === q) ?? only(rows.filter(row => row.name === q)) ??
      only(rows.filter(row => row.kataProject?.toLowerCase() === ql || row.name.toLowerCase() === ql));
    const all = lib.spaces();
    const visible = all.filter(row => agentSees(caller)(row) && wanted(row));
    // Neither an archived nor a hidden Space takes a name from one the conversation can use.
    const match = visible.find(row => row.id === q) ?? named(visible.filter(row => !row.archived)) ??
      named(visible.filter(row => row.archived));
    if (match) return match;
    if (all.some(row => (row.id === q || row.name.toLowerCase() === ql) && !agentSees(caller)(row))) fail(403, "Space is not visible from this conversation.");
    fail(404, "Space not found.");
  }

  function resolveAgentSpaces(environmentId, threadId, spaceQuery, { parentThreadId = null, from } = {}) {
    const caller = from ?? agentSpace(environmentId, threadId, parentThreadId);
    const callerProject = agentProject(environmentId, threadId, parentThreadId);
    const projectContext = callerProject && callerProject.parentId === caller.id
      ? { callerProjectId: callerProject.id, callerProjectName: callerProject.name } : {};
    const bindingOf = row => {
      const eff = lib.spaceFiles?.enabled
        ? lib.spaceFiles.effectiveBinding(row)
        : { storageHostId: homeEnvironmentId, storageRootId: "spaces" };
      return {
        id: row.id,
        name: row.name,
        kataProject: row.kataProject ?? null,
        ...(row.archived && { archived: true }),
        folderName: row.folderName ?? null,
        storageHostId: eff.storageHostId,
        storageRootId: eff.storageRootId,
        isLocalHome: lib.spaceFiles?.enabled ? lib.spaceFiles.isLocalHost(eff.storageHostId) : true,
      };
    };
    if (spaceQuery === undefined || spaceQuery === null || spaceQuery === "") {
      return {
        callerSpaceId: caller.id,
        ...projectContext,
        spaces: lib.spaces().filter(row => (!row.archived || row.id === caller.id) && agentSees(caller)(row)).map(bindingOf),
      };
    }
    const match = findAgentSpace(caller, spaceQuery);
    return { callerSpaceId: caller.id, ...projectContext, space: bindingOf(match), spaceRow: match };
  }

  // Resolve names within the caller's grant, including when a search has to wait for another computer.
  function fileScope(caller, args, visible = () => true) {
    return () => {
      if (!granted(home)) fail(403, "Access to your home ended.");
      const from = available(caller());
      const selected = args.space ? findAgentSpace(from, args.space) : args.everywhere ? null : from;
      const spaces = lib.spaces().filter(sp => sees(from, sp) &&
        (selected ? sp.id === selected.id || (sp.parentId === selected.id && !sp.archived) : !sp.archived) &&
        (args.projectId === undefined || ((sp.kataProject || sp.parentId) && (sp.id === args.projectId || sp.kataProject === args.projectId))));
      return { reader: from.id, spaces, visible };
    };
  }

  async function collectedDocument(scope, { space, itemId, revisionId }) {
    if (!space || !itemId || !revisionId) fail(400, "Choose a file and its version.");
    const check = () => {
      available(scope().spaces.some(row => row.id === space));
      const item = available(lib.version(space, itemId, revisionId));
      available(item.spaceId === space && !item.stored && (item.fileRef || item.kind === "note"));
    };
    check();
    const result = await catalog.document(space, itemId, revisionId);
    check();
    return result;
  }

  // The text of one exact version found by a search, for Tet itself.
  async function documentPart(scope, { space, collection, itemId, revisionId, name, from }, signal) {
    if (!revisionId || (collection !== "folder" && !itemId)) fail(400, "Pass the item as search_documents returned it.");
    // The Space named here must hold the version itself. One it merely can see may be hidden from the caller.
    const check = () => {
      const row = available(scope().spaces.find(row => row.id === space));
      if (collection !== "folder") available(lib.version(space, itemId, revisionId)?.spaceId === space);
      return row;
    };
    const row = check();
    const file = collection === "folder"
      ? await readFolderFile(lib, work.storage, row, { path: name, itemId, revisionId, allowHydrate: true }, signal)
      : await catalog.document(space, itemId, revisionId);
    const part = await fileText({ ...file, name: file.name ?? name }, { from, signal });
    check();
    return part;
  }

  // A project names the Space that holds it.
  const describeSpace = ({ id, name, description, kataProject, archived, parentId }) =>
    ({ id, name, description, archived, ...(kataProject && { project: kataProject }), ...(parentId && { space: lib.space(parentId).name }),
      ...(caretaker && !kataProject && !parentId && !archived && (({ mode, threads, reviews }) => ({ caretaker: mode, caretakerThreads: threads, reviewPullRequests: reviews }))(caretaker.read({ id }))) });

  // Where an agent in a project starts: what it is about, its folder and the files the person marked as important.
  function describeProject({ id, name, description, parentId, pinnedFiles = [] }) {
    const kept = new Map(lib.items(parentId).filter(row => row.spaceId === parentId).map(row => [row.id, row]));
    return { id, name, ...(description && { description }), statusDocument: { space: id, name: "status.md" },
      ...(pinnedFiles.length && { importantFiles: pinnedFiles.map(itemId => {
        const row = kept.get(itemId);
        return row ? { space: parentId, itemId, name: row.name, revisionId: row.revisionId } : { space: id, itemId };
      }) }) };
  }

  async function listAgentSpaces(caller, { includeArchived = false }, signal, atWork, callerProject = null) {
    const rows = lib.spaces().filter(row => (includeArchived || !row.archived || row.id === caller.id) && agentSees(caller)(row));
    const projects = new Set(rows.filter(row => row.kataProject).map(row => row.id));
    const overview = projects.size ? await assistant.kata.overview(projects, signal).catch(() => null) : new Map();
    signal.throwIfAborted();
    // Tet asks without a computer. What agents at work may decide is not its business.
    const autonomy = atWork ? assistant.autonomy.exception(caller) : undefined;
    return { currentSpaceId: caller.id, ...(callerProject && { currentProjectId: callerProject.id, currentProjectName: callerProject.name }),
      ...(autonomy && { autonomy }), ...(!overview && { tasksUnavailable: true }),
      spaces: rows.map(row => ({ ...describeSpace(row), ...overview?.get(row.id) })) };
  }

  // Without a name it is the Space of the conversation that asks. A project answers for itself.
  async function agentSpaceStatus(caller, { space: query, offset = 0, everywhere = false }, signal, callerProject = null) {
    if (!Number.isSafeInteger(offset) || offset < 0) fail(400, "Invalid task offset.");
    const partsOf = board => assistant.kata ? assistant.kata.parts(casesOf(board).map(task => task.uid), signal) : undefined;
    if (everywhere) {
      if (query !== undefined) fail(400, "Leave out space to ask about every Space.");
      const visible = lib.spaces().filter(row => !row.archived && agentSees(caller)(row)), ids = new Set(visible.map(row => row.id));
      const projects = visible.filter(row => row.kataProject && (!row.parentId || ids.has(row.parentId)));
      const board = projects.length && assistant.kata ? await assistant.kata.board(projects, signal) : { tasks: [], partial: false };
      const { cases = [], waitsForPerson, incomplete } = spaceStatus({ projects, board, parts: await partsOf(board), threads: [], now: (config.now ?? Date.now)(), offset });
      return { cases, waitsForPerson, ...(incomplete && { incomplete }) };
    }
    const row = query === undefined ? caller : findAgentSpace(caller, query);
    const holder = row.parentId ?? row.id;
    const projects = row.kataProject ? [row] : projectsIn(row.id).filter(agentSees(caller));
    const hosts = [...readers.values()], away = [];
    const [board, rows] = await Promise.all([
      projects.length && assistant.kata ? assistant.kata.board(projects, signal) : { tasks: [], partial: false },
      Promise.all(hosts.map(async host => {
        const found = host.ready && await listThreads(host).catch(() => null);
        if (!found) away.push(host.name ?? host.environmentId);
        return (found || []).map(thread => ({ ref: liveRef(host.environmentId, thread.id), thread }));
      })),
    ]);
    const parts = await partsOf(board);
    signal.throwIfAborted();
    const assignments = rows.flat().filter(({ ref, thread }) => !thread.settledAt && !thread.archivedAt && sourceThread(readers, ref) === ref && lib.spaceOf(ref) === holder);
    assistant.background.labelHelpers(assignments, id => id === holder);
    caretaker?.hide(assignments);
    // Tet's helpers are its own business, and what the caretaker's threads achieved is on the tasks.
    const now = (config.now ?? Date.now)();
    const threads = assignments.flatMap(({ thread, hiddenHelper }) => {
      const { active, quiet, at } = threadActivity(thread, now);
      if (hiddenHelper && !(hiddenHelper === "caretaker" && active)) return [];
      return [{ threadId: thread.id, title: thread.title, at, ...(quiet && { quietSince: new Date(at).toISOString() }),
        status: thread.pendingRuntimeRequest ? "asks the person" : active ? "running" : "ended its turn", ...(hiddenHelper && { caretaker: true }) }];
    }).sort((a, b) => b.at - a.at);
    const setting = caretaker && !row.kataProject && !row.archived ? caretaker.read(row) : undefined;
    return { space: row.name, ...(query === undefined && callerProject && { project: { id: callerProject.id, name: callerProject.name } }),
      ...spaceStatus({ projects, board, parts, threads, away, offset, now,
      caretaker: setting && { mode: setting.mode, threads: setting.threads, rest: setting.rest, ...(setting.host === false && { cannotStart: true }),
        reviewsPullRequests: setting.reviews, work: setting.work.map(({ reason, tasks }) => ({ reason, tasks: tasks.map(task => task.title) })) } }) };
  }

  // How much the work in a period brought and took. It reads every event of the ledger and the turns of every thread of the Space.
  async function agentSpaceReport(caller, { space: query, since, until }, signal) {
    const now = (config.now ?? Date.now)(), day = 86400_000;
    const to = until === undefined ? now : Date.parse(until), from = since === undefined ? to - 7 * day : Date.parse(since);
    if (!(from < to) || from >= now || to - from > 31 * day) fail(400, "Give a period of up to 31 days that has begun, as ISO dates.");
    const row = query === undefined ? caller : findAgentSpace(caller, query);
    const holder = row.parentId ?? row.id;
    // A subagent can be on a task of another project, so a report on one project still needs the tasks of its neighbours.
    const projects = projectsIn(holder).filter(project => project.id === row.id || agentSees(caller)(project));
    if (!projects.length || !assistant.kata) fail(400, "This Space has no projects with tasks.");
    const hosts = [...readers.values()], away = [];
    // A computer that does not answer must not hold the others up.
    const within = (ms, read) => {
      const late = Promise.withResolvers(), timer = setTimeout(late.reject, ms, new Error("Too slow."));
      const stop = () => late.reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      return Promise.race([late.promise, read()]).finally(() => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      });
    };
    const [ledger, rows] = await Promise.all([assistant.kata.events(projects, signal), Promise.all(hosts.map(async host => {
      const found = host.ready && await within(8000, () => listThreads(host)).catch(() => null);
      if (!found) away.push(host.name ?? host.environmentId);
      return (found || []).map(thread => ({ host, ref: liveRef(host.environmentId, thread.id), thread }));
    }))]);
    signal.throwIfAborted();
    // The SDK gives an object for a time.
    const instant = at => Date.parse(at?.toJSON?.() ?? at);
    const past = caretaker?.past(holder, from, to) ?? { limits: [], visits: new Set(), reviews: new Set(), resumed: [] };
    const all = rows.flat().flatMap(({ host, ref, thread }) => {
      const source = sourceThread(readers, ref);
      if (!source || lib.spaceOf(source) !== holder) return [];
      return [{ host, active: instant(thread.createdAt) < to && instant(thread.updatedAt) >= from, threadId: thread.id, visit: past.visits.has(thread.id), reviews: past.reviews.has(thread.id), pullRequests: thread.pullRequests,
        parentId: source === ref ? undefined : thread.delegatedFrom?.threadId ?? thread.lineage?.parentThreadId ?? source.threadId }];
    });
    // A quiet parent still tells whose task its subagent works on.
    const byId = new Map(all.map(thread => [thread.threadId, thread]));
    for (const thread of all.filter(thread => thread.active)) {
      for (let parent = byId.get(thread.parentId); parent && !parent.active; parent = byId.get(parent.parentId)) parent.active = true;
    }
    const threads = all.filter(thread => thread.active);
    // A busy computer can take long over a month of threads. What it did not manage is counted as unread, and is quicker the next time.
    const end = Date.now() + 20_000;
    await Promise.all(hosts.map(async host => {
      const mine = threads.filter(thread => thread.host === host);
      for (let i = 0; i < mine.length && Date.now() < end && !signal.aborted; i += 100) {
        const batch = mine.slice(i, i + 100);
        const usage = await within(end - Date.now(), async () => host.client.threads.getTurnUsage({ threadIds: batch.map(thread => thread.threadId),
          since: new Date(from).toISOString(), until: new Date(to).toISOString() })).catch(() => null);
        // An older computer cannot tell.
        if (!usage) return;
        for (const thread of batch) thread.usage = usage[thread.threadId] ?? { turns: [] };
      }
    }));
    signal.throwIfAborted();
    const report = spaceReport({ projects, events: ledger.events, threads, limits: past.limits, resumed: past.resumed, caretakerSince: past.since,
      only: row.kataProject ? row.id : undefined, since: from, until: to, now });
    return { space: row.name, ...report, ...((ledger.partial || away.length) &&
      { incomplete: { ...(ledger.partial && { projects: true }), ...(away.length && { computersAway: away }) } }) };
  }

  async function editAgentSpace(caller, { space: query, name, description, archived, moveTo, caretaker: mode, caretakerThreads: threads, reviewPullRequests: reviews }, signal) {
    if (name !== undefined && (typeof name !== "string" || !name.trim())) fail(400, "Enter a Space name.");
    if (description !== undefined && (typeof description !== "string" || description.trim().length > MAX_DESCRIPTION)) {
      fail(400, `Keep the description under ${MAX_DESCRIPTION} characters.`);
    }
    if (archived !== undefined && typeof archived !== "boolean") fail(400, "Set archived to true or false.");
    name = name?.trim();
    const row = query === null ? null : findAgentSpace(caller, query);
    const isProject = !!(row?.kataProject || row?.parentId);
    if (row && moveTo !== undefined && !isProject) fail(400, "Only a project can move into a Space.");
    if (!row && moveTo !== undefined) {
      const parent = findAgentSpace(caller, moveTo, other => !other.kataProject && !other.parentId);
      if (parent.archived) fail(409, "Restore that Space first.");
      if (!name || archived || mode || threads || reviews) fail(400, "A new project needs a name and the Space that holds it.");
      return describeSpace(await createProject(parent.id, { name, description }, signal));
    }
    const parentId = moveTo === undefined ? undefined : findAgentSpace(caller, moveTo, other => !other.kataProject && !other.parentId).id;
    // A project may share its name with a Space, such as the project nostreka in the Space Nostreka.
    if (name && lib.spaces().some(other => other.id !== row?.id && !!(other.kataProject || other.parentId) === isProject && agentSees(caller)(other) &&
        other.name.toLowerCase() === name.toLowerCase())) {
      fail(409, "A Space with this name already exists. It may be archived.");
    }
    if (!row) {
      if (!name || archived || mode || threads || reviews) fail(400, "A new Space needs a name and starts active, without a caretaker.");
      return describeSpace(await createSpace({ name, description }));
    }
    if ([name, description, archived, moveTo, mode, threads, reviews].every(value => value === undefined)) fail(400, "Nothing to change.");
    if (mode !== undefined || threads !== undefined || reviews !== undefined) {
      if (!caretaker || isProject || archived || (row.archived && archived !== false)) fail(400, "Only an active Space has a caretaker.");
      caretaker.set(row, { mode, threads, reviews });
    }
    if (row.id === "personal" && archived) fail(400, "Personal always stays available.");
    const renamed = name !== undefined && name !== row.name;
    if (renamed && row.kataProject) {
      await assistant.kata.rename(row, name, signal);
      lib.renameProject(row.id, name);
      projectEdits++;
      void discoverProjects();
    }
    return describeSpace(lib.updateSpace(row.id, { description, archived, parentId, ...(renamed && { name }) }));
  }

  async function moveThread(s, p, commit, options) {
    if (conversation.isContact(lib.continuation(p.ref) ?? p.ref) || p.ref.source === "tet") {
      fail(409, "A Tet conversation cannot be moved between Spaces.");
    }
    const plan = await catalog.move(s, p, commit, options);
    if (!commit) return plan;
    assistant.invalidateSession();
    return modified(plan);
  }

  function moveSaved(s, p, commit, options) {
    const plan = catalog.moveSaved(s, p, commit, options);
    if (!commit) return plan;
    assistant.invalidateSession();
    return modified(plan);
  }

  // One thread or saved item that the person asked an agent to move. The caller must see both Spaces.
  async function agentMove(caller, { environmentId, threadId, ...p }, signal) {
    const { to: query, thread, item, preview, plan } = parseCall("move_to_space",
      { to: p.to, thread: p.thread, item: p.item, preview: p.preview, plan: p.plan }).args;
    // A thread belongs to a Space, never to a project in it.
    const to = findAgentSpace(caller, query, row => !!item || (!row.kataProject && !row.parentId));
    // The person learns that Spaces hidden from this conversation gain access too, and the agent does not learn which.
    const visible = id => agentSees(caller)(lib.space(id));
    let from, title, move;
    if (item) {
      from = findAgentSpace(caller, item.space);
      const rows = lib.items(from.id, from.id).filter(row => item.id ? row.id === item.id : row.name === item.name);
      if (rows.length > 1) fail(409, "Several saved items have this name. Ask which one and pass its id: " +
        rows.map(row => `${row.id} (${row.createdAt})`).join(", "));
      const { id, name } = available(rows[0]);
      title = name;
      move = (preview, commit) => moveSaved(from.id, { id, to: to.id, preview }, commit, { visible });
    } else {
      const ref = liveRef(thread?.environmentId ?? environmentId, thread?.threadId ?? threadId);
      if (!ref.environmentId || !ref.threadId) fail(400, "Choose a thread or a saved item.");
      const host = readers.get(ref.environmentId);
      const row = host?.ready && (await listThreads(host)).find(row => row.id === ref.threadId);
      signal.throwIfAborted();
      // The home moves a thread whose computer is away, but never one that it has not heard of.
      if (!row && !lib.spaceOf(ref, { requireAssignment: true })) fail(404, "Thread not found.");
      if (!lib.canRead(caller.id, ref)) fail(403, "Thread is not visible from this conversation.");
      from = lib.space(lib.spaceOf(ref));
      title = row?.title;
      const own = ref.environmentId === environmentId && ref.threadId === threadId;
      move = (preview, commit) => moveThread(from.id, { ref, to: to.id, preview }, commit, { own, visible });
    }
    const place = { title, from: from.name, to: to.name, ...(to.archived && { toArchived: true }) };
    if (from.id === to.id) return { moved: false, ...place };
    const { preview: current, ...reach } = await move(undefined, false);
    signal.throwIfAborted();
    if (preview) return { moved: false, ...place, ...reach, plan: current };
    const { preview: _, undo: __, ...moved } = await move(plan ?? current, true);
    return { moved: true, ...place, ...moved };
  }

  async function createProject(parentSpaceId, p, signal) {
    if (!projectsEnabled) fail(503, "Projects are not enabled here yet.");
    const name = typeof p?.name === "string" ? p.name.trim() : "";
    if (!name) fail(400, "Project name is required.");
    const parent = lib.space(p?.parentId ?? parentSpaceId);
    if (parent.parentId || parent.kataProject) fail(400, "Choose a Space for this project.");
    const existing = lib.spaces().find(row => row.parentId === parent.id && !row.archived && row.name.toLowerCase() === name.toLowerCase());
    if (existing) fail(409, "A project with this name already exists in this Space.");
    let created;
    if (assistant.kata) {
      const { id, kataProject } = await assistant.kata.createNamedProject(name, signal);
      created = lib.createProject({ id, name, kataProject, parentId: parent.id, description: p?.description ?? "" });
      projectEdits++;
      void discoverProjects();
    } else {
      created = lib.createProject({ name, parentId: parent.id, description: p?.description ?? "" });
    }
    if (lib.spaceFiles?.enabled) {
      const binding = lib.spaceFiles.effectiveBinding(created);
      if (!lib.spaceFiles.isLocalHost(binding.storageHostId)) {
        try {
          await work.storage.ensureSpace(binding.storageHostId, {
            id: created.id, name: created.name, folderName: created.folderName, storageRootId: binding.storageRootId,
          }, { exclusive: true });
          lib.markSpaceFolderCreated(created.id);
        } catch { /* leave folderCreated=0 if remote storage is unavailable */ }
        scheduleStorageSync(binding.storageHostId);
      }
    }
    return created;
  }

  async function setThreadProject(s, p, signal) {
    if (!projectsEnabled) fail(503, "Projects are not enabled here yet.");
    const ref = p?.ref;
    if (!ref?.source || !ref.environmentId || !ref.threadId) fail(400, "Choose a conversation.");
    if (conversation.isContact(lib.continuation(ref) ?? ref) || ref.source === "tet") {
      fail(409, "A Tet conversation cannot be assigned to a project.");
    }
    if (ref.source === "seszat") await loadThreads(readers, [ref]).catch(() => {});
    signal?.throwIfAborted();
    if (lib.spaceOf(ref) !== s) fail(409, "The conversation belongs to another Space.");
    const projectId = p.projectId ?? null;
    if (projectId !== null && typeof projectId !== "string") fail(400, "Choose a project.");
    const result = lib.setThreadProject(ref, projectId);
    return modified(result);
  }

  async function createSpace(p) {
    const created = lib.createSpace(p);
    if (lib.spaceFiles?.enabled) {
      const binding = lib.spaceFiles.effectiveBinding(created);
      if (!lib.spaceFiles.isLocalHost(binding.storageHostId)) {
        try {
          await work.storage.ensureSpace(binding.storageHostId, {
            id: created.id, name: created.name, folderName: created.folderName, storageRootId: binding.storageRootId,
          }, { exclusive: true });
          lib.markSpaceFolderCreated(created.id);
        } catch (err) {
          // Roll back the Space row if the remote storage host failed so no half-created Space remains.
          try { lib.deleteSpace(created.id); } catch { /* ignore */ }
          throw err;
        }
        scheduleStorageSync(binding.storageHostId);
      }
    }
    return created;
  }

  async function runAgentHomeSpaceOp(p) {
    const resolved = resolveAgentSpaces(p.environmentId, p.threadId, p.space, { parentThreadId: p.parentThreadId });
    const sf = requireSpaceFiles();
    if (!resolved.space.isLocalHome) fail(400, "Use the Space's storage host directly.");
    const row = resolved.spaceRow;
    const op = p.op;
    if (op === "list") {
      const res = sf.list(row, p.path ?? "");
      const { conflicts, ...rest } = res;
      return {
        ...rest,
        ...(p.includeConflicts === true && Array.isArray(conflicts) ? { conflicts } : {}),
        entries: filterAgentEntries(res.entries, { includeConflicts: p.includeConflicts === true }),
      };
    }
    if (op === "stat") return sf.stat(row, p.path, { itemId: p.itemId ?? null });
    if (op === "links") return sf.links.list(row);
    if (op === "createLink") return sf.links.create(row, p);
    if (op === "withdrawLink") return sf.links.withdraw(row, p.link);
    if (op === "read") {
      return sf.read(row, p.path, {
        itemId: p.itemId ?? null,
        revisionId: p.revisionId ?? null,
        allowHydrate: true,
        asBase64: p.asBase64 === true,
        maxBytes: 10 * 1024 * 1024,
      });
    }
    if (op === "write") {
      if (typeof p.base64 === "string" && Buffer.byteLength(p.base64, "base64") > 10 * 1024 * 1024) {
        fail(413, "Files larger than 10 MiB on a remote Tet home require a dedicated storage host.");
      }
      if (typeof p.text === "string" && Buffer.byteLength(p.text, "utf8") > 10 * 1024 * 1024) {
        fail(413, "Files larger than 10 MiB on a remote Tet home require a dedicated storage host.");
      }
      return modified(await sf.write(row, p.path, {
        text: p.text,
        base64: p.base64,
        baseRevisionId: p.baseRevisionId ?? null,
      }));
    }
    if (op === "mkdir") return modified(sf.mkdir(row, p.path));
    if (op === "move") return modified(sf.move(row, p.from, p.to, { baseRevisionId: p.baseRevisionId }));
    if (op === "remove") {
      return modified(sf.remove(row, p.path, { baseRevisionId: p.baseRevisionId, recursive: p.recursive === true }));
    }
    fail(400, "Unknown Space file operation.");
  }

  // The computer running a thread reports the repositories an agent works in there. True once it needs no more reports.
  async function placeThread({ environmentId, threadId, repositories }, signal) {
    const short = value => typeof value === "string" && !!value.trim() && value.length <= 512;
    if (!short(environmentId) || !short(threadId) || !Array.isArray(repositories) || repositories.length > 32 ||
        !repositories.every(short)) fail(400, "Invalid thread.");
    const ref = liveRef(environmentId, threadId);
    // Tet's own conversation and the matters it runs stay in the Space where they were agreed.
    const kept = () => {
      if (assistant.background.adopts(ref)) fail(503, "Tet is taking this thread over.");
      return conversation.isContact(ref) || assistant.background.holds(ref);
    };
    if (!assistant.kata || kept()) return true;
    await loadThreads(readers, [ref]);
    if (!listed(readers.get(environmentId), threadId)) fail(503, "Reconnect to the work host.");
    for (const repository of lib.unplaced(ref) ? repositories : []) {
      const project = await assistant.kata.projectOf(repository, signal);
      signal.throwIfAborted();
      if (!project) continue;
      if (!lib.spaces().some(row => row.id === project)) {
        void discoverProjects();
        fail(503, "Projects are still loading.");
      }
      if (kept()) return true;
      const to = lib.place(ref, project);
      if (to) {
        if (!to.visibleToOthers) assistant.invalidateSession();
        changed();
      }
      break;
    }
    return !lib.unplaced(ref);
  }

  // A thread's own requests. From a project's page they belong to the Space that holds it.
  const THREAD_METHODS = new Set(["reserve", "preparePost", "postOutcome", "sendTet", "continueArchive", "startWork"]);

  async function call(method, s, p, signal, ownerRequest = false, contactOnly = home.tetOnly) {
    signal.throwIfAborted();
    if (!granted(home)) fail(403, "Access to your home ended.");
    const spaces = lib.spaces();
    let space = available(spaces.find(row => row.id === s));
    let requestedProjectId = projectsEnabled && typeof p?.projectId === "string" && p.projectId ? p.projectId : null;
    if (space.parentId && THREAD_METHODS.has(method)) {
      if (projectsEnabled && !requestedProjectId) requestedProjectId = space.id;
      s = space.parentId;
      space = available(spaces.find(row => row.id === s));
    }
    const visibleMatter = id => {
      const source = spaces.find(row => row.id === id);
      return id === s || (!!source && sees(space, source));
    };
    if (method === "routingSettings" || method === "updateModelRouting" || method === "resetModelRouting") {
      if (!ownerRequest || s !== "personal") fail(403, "Use your own Tet home.");
      if (!home.ready) fail(503, "Tet is offline.");
      if (method === "routingSettings") return assistant.inspectModelRouting(signal, true);
      if (method === "resetModelRouting") return modified(await work.resetRouting(p, signal));
      return assistant.updateModelRouting(p, signal);
    }
    if ([
      "getGuidance", "editGuidance", "syncSnapshot", "agentEditGuidance", "tasksProxy", "spaceFilesResolve", "spaceFilesHomeOp", "spaceFilesDelivery",
      "integrationsFind", "integrationsCall", "integrationsTransfer", "agentContextAccess", "agentLookupContext", "agentListSpaces", "agentSpaceStatus", "agentSpaceReport", "agentEditSpace", "agentMoveToSpace", "agentHandOverPull", "agentClaimPull", "agentPullStatus", "agentRecordReview", "agentCancelPull", "agentListPull", "agentReleasePull", "agentReadModelPolicy", "agentEditModelPolicy", "recordFrictionReport", "agentShareNews", "agentNextReports", "agentAssessReport", "agentDocumentSource", "placeThread", "addonState", "seszatPreferences", "undoGuidance", "resolveGuidanceProposal",
      "importRepoSource", "removeRepoSource", "listGitSources", "attachGitSource", "updateGitSourceScope", "refreshGitSource", "detachGitSource",
    ].includes(method)) {
      if (!ownerRequest) fail(403, "Guidance access unavailable.");
      if (/^(integrations|spaceFiles|agent\w+Space|agent\w+(Pull|Review)$|recordFrictionReport$|agentShareNews$)/.test(method)) {
        await meetThread(p);
        signal.throwIfAborted();
      }
      if (p?.work && lib.spaceOf(p.work, { requireAssignment: true }) !== s) fail(403, "Work unavailable here.");
      if (method === "syncSnapshot") return assistant.syncSnapshot(s, p);
      if (method === "tasksProxy") {
        if (s !== "personal") fail(403, "Tasks bridge requires the Personal sync scope.");
        return proxyTasksRpc(p, tasks, {
          signal,
          reasonsIn: questionReasons,
          onProjectMutation: () => {
            if (assistant.kata && !projectSync.signal.aborted) void discoverProjects();
          },
          beforeWrite: write => checkTaskWrite({ ...write, environmentId: p.environmentId }, signal),
          onOwnership: (uid, threadId, closedBy) => origin.record(p.environmentId, uid, threadId, closedBy),
        });
      }
      if (method === "agentLookupContext" || method === "agentContextAccess") {
        const fromTet = p.environmentId === undefined;
        if (!fromTet && (s !== "personal" || typeof p.environmentId !== "string" || !p.environmentId ||
            typeof p.threadId !== "string" || !p.threadId)) fail(403, "Conversation unavailable.");
        let originUnavailable = false, denied = false;
        const chain = [];
        if (!fromTet) {
          // A fresh cross-host delegate can be listed before the parent host has been read.
          let ref = liveRef(p.environmentId, p.threadId);
          const seen = new Set();
          while (ref && !seen.has(ref)) {
            seen.add(ref);
            chain.push(ref);
            await loadThreads(readers, [ref]).catch(() => { originUnavailable = true; });
            signal.throwIfAborted();
            const host = readers.get(ref.environmentId);
            if (host && !granted(host)) { denied = true; break; }
            if (!host?.ready || !host.lineage || host.lineage.config !== host.config) {
              originUnavailable = true;
              break;
            }
            ref = host.lineage.parents.get(ref.threadId);
          }
        }
        const access = () => {
          if (denied || !granted(home)) return null;
          // Discovery can temporarily omit empty projects. Their stored access rules still apply.
          const rows = method === "agentContextAccess" ? lib.allSpaces() : lib.spaces();
          let id = s, helper = fromTet, serves = fromTet;
          if (!fromTet) {
            const ref = liveRef(p.environmentId, p.threadId);
            const root = sourceThread(readers, ref);
            // Only the owner's verified main thread is in Personal by default. A delegation needs the saved
            // assignment of its verified root, and an unlisted thread its own. A parent in arguments grants nothing.
            if (root === null) return null;
            id = lib.spaceOf(ref, { requireAssignment: root !== ref });
            const source = root ?? ref;
            helper = assistant.background.holds(source) || conversation.isContact(source);
            serves = assistant.background.serves(source) || conversation.isContact(source);
            const matter = assistant.background.spaceOfThread(source);
            if (matter && !lib.canRead(matter, ref)) return null;
          }
          const caller = rows.find(row => row.id === id);
          // The switch of a conversation covers whoever works for it. A parent that cannot be read now may have it off.
          const off = chain.some(lib.lookupOff) || (serves && lib.lookupOff(null));
          if (!off && originUnavailable && method === "agentLookupContext" && lib.lookupsOff().threads.length) return null;
          if (!caller || !helper) return { rows, caller, off };
          const personal = rows.find(row => row.id === "personal");
          if (!personal || !sees(personal, caller)) return null;
          return { caller, off, rows: rows.filter(row => sees(personal, row)) };
        };
        if (method === "agentContextAccess") {
          // The engine compares these at turn start, so do not fetch any documents here.
          const state = fromTet ? null : access();
          // A saved assignment can stand on its own. Otherwise an unreachable host anywhere
          // in the parent chain tells us nothing about a change of access.
          if (originUnavailable && !denied && !state?.caller) fail(503, "Thread origin temporarily unavailable.");
          return {
            owner: createHash("sha256").update(JSON.stringify([owner, contactId])).digest("hex"),
            spaces: state?.caller ? state.rows.filter(row => sees(state.caller, row)).map(row => row.id).sort() : [],
          };
        }
        const { scope, query, ids, cursor } = p;
        const { args } = parseCall("lookup_context", { scope, query, ids, cursor });
        const result = await lookupContext({ access, topics: spaceTopics, read: spaceDecisions.readTextFile,
          kata: assistant.kata, owner, embeddings }, args, signal);
        const project = fromTet ? null : agentProject(p.environmentId, p.threadId, p.parentThreadId), state = project && access();
        return state?.caller?.id === project?.parentId && project && !state.off ? { ...result, project: describeProject(project) } : result;
      }
      if (method === "agentDocumentSource") {
        if (s !== "personal") fail(403, "Space files bridge requires the Personal sync scope.");
        await meetThread(p);
        return documentLinks.agent(p, signal);
      }
      if (method === "spaceFilesResolve") {
        if (s !== "personal") fail(403, "Space files bridge requires the Personal sync scope.");
        const res = resolveAgentSpaces(p.environmentId, p.threadId, p.space, { parentThreadId: p.parentThreadId });
        return res.space ? { callerSpaceId: res.callerSpaceId, ...(res.callerProjectId && { callerProjectId: res.callerProjectId, callerProjectName: res.callerProjectName }), space: res.space } : res;
      }
      if (method === "spaceFilesHomeOp") {
        if (s !== "personal") fail(403, "Space files bridge requires the Personal sync scope.");
        return runAgentHomeSpaceOp(p);
      }
      if (method === "spaceFilesDelivery") {
        if (s !== "personal") fail(403, "Space files bridge requires the Personal sync scope.");
        if (p.op === "search" || p.op === "openSaved") {
          const scope = fileScope(() => fileReaderSpace(p), p);
          if (p.op === "openSaved") return collectedDocument(scope, p);
          return searchFiles(scope, { ...p, thread: p.thread && { environmentId: p.environmentId, ...p.thread } }, signal);
        }
        if (p.op === "removed") return { attachmentIds: lib.hiddenFiles().filter(file => file.environmentId === p.environmentId).map(file => file.fileId) };
        if (p.op === "support" && p.history === true) return { enabled: !!deliveries, history: true, describes: true };
        if (deliveries && ["support", "begin", "reuse", "read"].includes(p.op)) await meetThread(p);
        if (p.op === "support") return { enabled: !!deliveries, ...(deliveries && p.threadId && { spaceId: deliverySpace(p)?.id }) };
        if (!deliveries) fail(503, "Files from conversations are not kept here yet.");
        if (p.historyId && ["begin", "commit", "describe", "reuse"].includes(p.op)) {
          const ref = liveRef(p.environmentId, p.threadId);
          if (!conversation.isContact(ref)) await loadHistoryRoot(readers, ref);
        }
        return deliveries.call(p);
      }
      if (method === "placeThread") {
        if (s !== "personal") fail(403, "Thread placement requires the Personal sync scope.");
        return placeThread(p, signal);
      }
      if (method === "addonState") {
        if (s !== "personal") fail(403, "Add-ons require the Personal sync scope.");
        const state = await addons.read(p.after, signal);
        if (!granted(home)) fail(403, "Access to your home ended.");
        return state;
      }
      if (method === "seszatPreferences") {
        if (s !== "personal") fail(403, "Preferences require the Personal sync scope.");
        return seszatPreferences(p);
      }
      if (method === "agentReadModelPolicy" || method === "agentEditModelPolicy") {
        if (s !== "personal") fail(403, "Model policy requires the Personal sync scope.");
        if (!home.ready) fail(503, "Tet is offline.");
        return method === "agentReadModelPolicy" ? assistant.modelPolicy(signal) : assistant.updateModelRouting(p, signal);
      }
      if (["agentHandOverPull", "agentClaimPull", "agentPullStatus", "agentRecordReview", "agentCancelPull", "agentListPull", "agentReleasePull"].includes(method)) {
        if (s !== "personal") fail(403, "Reviews require the Personal sync scope.");
        if (!handovers) fail(404, "This home has no tasks.");
        await meetThread(p);
        const caller = agentSpace(p.environmentId, p.threadId, p.parentThreadId);
        if (method === "agentPullStatus") return handovers.pullStatus(caller, p, signal);
        if (method === "agentListPull") return listPulls(caller);
        if (method === "agentReleasePull") {
          if (!timetable) fail(404, "This home has no tasks.");
          timetable.release(p.job, p.reason, seenBy(caller));
          return { asked: true };
        }
        if (method === "agentCancelPull") {
          const cancelled = await delivery.cancel(caller, p, signal);
          void delivery.check();
          return modified(cancelled);
        }
        const result = method === "agentRecordReview" ? await handovers.recordReview(caller, p, signal) :
          await handovers.handOverPull(caller, { ...p, merges: method === "agentClaimPull" ? p.merges ?? "" : undefined }, signal);
        if (result.recorded || result.review) void caretaker.check();
        if (result.recorded || result.task) void delivery.check();
        return modified(result);
      }
      if (method === "recordFrictionReport") {
        let caller, context;
        if (p.environmentId !== undefined) {
          if (s !== "personal") fail(403, "Reports bridge requires the Personal sync scope.");
          if (typeof p.threadId !== "string" || !p.threadId) fail(400, "Reports need the calling conversation.");
          caller = agentSpace(p.environmentId, p.threadId, p.parentThreadId);
          context = { kind: "thread", environmentId: p.environmentId, threadId: p.threadId, parentThreadId: p.parentThreadId };
        } else {
          caller = space;
          context = { kind: "tet" };
        }
        const result = await frictionReports.record(caller, p, context, signal);
        onChanged();
        return result;
      }
      if (method === "agentShareNews") {
        if (s !== "personal") fail(403, "News bridge requires the Personal sync scope.");
        if (!assistant.kata) fail(404, "This home has no tasks.");
        if (typeof p.threadId !== "string" || !p.threadId) fail(400, "News needs the calling conversation.");
        // A subagent works for its main thread.
        const main = sourceThread(readers, liveRef(p.environmentId, p.threadId)) ?? liveRef(p.environmentId, p.parentThreadId || p.threadId);
        return modified(await news.share(agentSpace(p.environmentId, p.threadId, p.parentThreadId),
          { environmentId: main.environmentId, threadId: main.threadId }, p, signal));
      }
      if (method === "agentNextReports" || method === "agentAssessReport") {
        if (s !== "personal") fail(403, "Reports bridge requires the Personal sync scope.");
        await meetThread(p);
        if (typeof p.threadId !== "string" || !p.threadId || !lib.spaceOf(liveRef(p.environmentId, p.threadId))) fail(403, "Conversation unavailable.");
        const caller = agentSpace(p.environmentId, p.threadId, p.parentThreadId);
        if (method === "agentNextReports") return frictionReports.nextBatch(caller, signal);
        const result = await frictionReports.assess(caller, p, signal);
        onChanged();
        return result;
      }
      // Tet asks from its own Space. A host's request names the calling conversation, resolved as for its files.
      if (["agentListSpaces", "agentSpaceStatus", "agentSpaceReport", "agentEditSpace", "agentMoveToSpace"].includes(method)) {
        if (p.environmentId !== undefined) {
          if (s !== "personal") fail(403, "Spaces bridge requires the Personal sync scope.");
          if (typeof p.threadId !== "string" || !p.threadId) fail(400, "Spaces need the calling conversation.");
        }
        const caller = p.environmentId === undefined ? space : agentSpace(p.environmentId, p.threadId, p.parentThreadId);
        const callerProject = p.environmentId === undefined ? null : agentProject(p.environmentId, p.threadId, p.parentThreadId);
        if (method === "agentSpaceStatus") return agentSpaceStatus(caller, p, signal, callerProject);
        if (method === "agentSpaceReport") return agentSpaceReport(caller, p, signal);
        if (method === "agentMoveToSpace") return agentMove(caller, p, signal);
        return method === "agentListSpaces" ? listAgentSpaces(caller, p, signal, p.environmentId !== undefined, callerProject) : modified(await editAgentSpace(caller, p, signal));
      }
      // An owner conversation on a host uses the integrations enabled in its own Space, resolved as for its files.
      // A confirm tool becomes a pending action linked to that conversation.
      if (["integrationsFind", "integrationsCall", "integrationsTransfer"].includes(method)) {
        if (s !== "personal") fail(403, "Integrations bridge requires the Personal sync scope.");
        if (typeof p.threadId !== "string" || !p.threadId) fail(400, "Integrations need the calling conversation.");
        const { callerSpaceId } = resolveAgentSpaces(p.environmentId, p.threadId, null, { parentThreadId: p.parentThreadId });
        if (!lib.spaces().some(row => row.id === callerSpaceId)) fail(403, "This conversation's Space is unavailable.");
        if (method === "integrationsFind") {
          return assistant.integrations.findTools(callerSpaceId, { query: p.query, integration: p.integration }, signal);
        }
        if (method === "integrationsTransfer") {
          return assistant.integrations.transfer(callerSpaceId, p.integration, p.tool, p.args, signal);
        }
        const result = await assistant.integrations.call(callerSpaceId, p.integration, p.tool, p.args,
          { environmentId: p.environmentId, threadId: p.threadId }, signal, undefined, { standing: true });
        return result.actionId ? modified(result) : result;
      }
      if ([
        "importRepoSource", "removeRepoSource", "listGitSources",
        "attachGitSource", "refreshGitSource", "updateGitSourceScope", "detachGitSource",
      ].includes(method) && s !== "personal") {
        fail(403, "Git repository sources are only available in Personal.");
      }
      if (method === "importRepoSource") return modified(assistant.importRepoSource(s, p));
      if (method === "removeRepoSource") return modified(assistant.removeRepoSource(s, p?.sourceId, p?.environmentId));
      if (method === "listGitSources") return assistant.listGitSources(s, signal);
      if (method === "attachGitSource") return modified(await assistant.attachGitSource(s, p, signal));
      if (method === "refreshGitSource") return modified(await assistant.refreshGitSource(s, p, signal));
      if (method === "updateGitSourceScope") return modified(await assistant.updateGitSourceScope(s, p, signal));
      if (method === "detachGitSource") return modified(await assistant.detachGitSource(s, p, signal));
      if (method === "agentEditGuidance") {
        const check = () => {
          signal.throwIfAborted();
          if (!granted(home) || !lib.spaces().some(row => row.id === s))
            fail(403, "Guidance access unavailable.");
          checkedGuidanceContext(lib, s, null, p);
        };
        check();
        return modified(await assistant.agentEditGuidance(s, p, signal, check));
      }
      if (method === "undoGuidance") return modified(assistant.undoGuidance(s, p?.expectedRevision, { guidanceFormat: p?.guidanceFormat }));
      if (method === "resolveGuidanceProposal") {
        const context = checkedGuidanceContext(lib, s, conversation.contact(), p?.workPreview);
        return modified(assistant.resolveGuidanceProposal(s, p?.proposalId, p?.approve === true, context, { guidanceFormat: p?.guidanceFormat }));
      }
      if (p?.context?.threadId) {
        const contact = conversation.contact();
        const isTet = contact?.threadId === p.context.threadId && contact.environmentId === p.context.environmentId;
        if (!isTet) checkedGuidanceContext(lib, s, contact, p.context);
      }
      if (method === "getGuidance" && p?.sharing === true) {
        const sharing = await work.sharing(s);
        signal.throwIfAborted();
        if (!sharing || !granted(home) || !lib.spaces().some(row => row.id === s))
          fail(503, "Reconnect to Fleet to share entries.");
        return { ...assistant.guidance(s, undefined, p?.context, { guidanceFormat: p?.guidanceFormat }), sharing };
      }
      return method === "getGuidance"
        ? assistant.guidance(s, undefined, p?.context, { guidanceFormat: p?.guidanceFormat })
        : modified(assistant.guidance(s, p, p?.context, { guidanceFormat: p?.guidanceFormat }));
    }
    if (method === "agentCollect" || method === "collection") {
      if (!ownerRequest) fail(403, "Use your own Tet home.");
      if (!collections) fail(503, "Projects are not enabled here yet.");
      const { id, action, keys } = p;
      if (method === "agentCollect") {
        if (action === "offer") return collections.offer(p.topic);
        if (action === "read" && id === undefined) return { collections: collections.recent(s) };
        if (action === "propose") return collections.propose(space, p, p.messageId, signal);
        if (action === "apply" && collections.messageOf(id) === p.messageId) fail(409, "The person has not seen this review yet. End your turn and wait for their answer.");
      }
      if (action === "apply" || action === "undo") return collections[action](id, keys, signal);
      if (action === "dismiss") return collections.dismiss(id);
      if (action === undefined || action === "read") return collections.read(id);
      fail(400, "Unknown action.");
    }
    if (method === "agentSearchDocuments") {
      if (!ownerRequest) fail(403, "Use your own Tet home.");
      const scope = fileScope(() => lib.spaces().find(row => row.id === s), p);
      return searchFiles(scope, { ...p, thread: p.thread && { environmentId: homeEnvironmentId, ...p.thread } }, signal);
    }
    if (method === "agentReadFoundDocument") {
      if (!ownerRequest) fail(403, "Use your own Tet home.");
      return documentPart(fileScope(() => lib.spaces().find(row => row.id === s), p), p, signal);
    }
    if (method === "contactReference") return readContact(method, space, p, signal);
    if (method === "reference" && p.ref?.source === "seszat" && !conversation.isContact(p.ref)) {
      // Old links retain the original environment even after a contact is archived.
      const { environmentId, threadId } = p.ref;
      if (lib.spaceOf({ source: "tet", environmentId, threadId }) === "personal") {
        const host = hosts.get(environmentId);
        if (!host || (contactOnly && host === home) ||
            !(await listThreads(online(hosts, environmentId))).some(t => t.id === threadId && !t.deletedAt)) {
          return readContact("contactReference", space, p, signal);
        }
      }
    }
    const current = contactOnly ? conversation.contact() : null;
    const visibleToContact = ref => !contactOnly || ref?.environmentId !== homeEnvironmentId ||
      (current && ref.threadId === current.threadId);
    if (contactOnly) {
      // A matter ID would take precedence over the supplied work host in the dispatcher.
      if ((method === "stopWork" || method === "steerWork") &&
          (p.id || p.ref?.source !== "seszat" || p.ref.environmentId === homeEnvironmentId)) {
        fail(403, "Choose a remote work thread.");
      }
      // Space placement still belongs to the contact. A move returns a plan, never the thread snapshot.
      const moving = config.mergedEngineId && (method === "move" || method === "previewMove");
      if (home.tetOnly && (p.handoffFrom?.environmentId === homeEnvironmentId ||
          (method === "finishHandoff" && p.environmentId === homeEnvironmentId))) requireWorker();
      for (const ref of [moving || method === "conversationLookup" ? null : p.ref, p.thread, p.statement, p.origin]) {
        if (ref && (ref.source === "seszat" || !ref.source) && !visibleToContact(ref)) fail(403, "Only Tet is available on this home.");
      }
      // A dedicated home can contribute the Tet conversation, never worker threads.
      p = { ...p, visibleThreads: current ? [current] : [] };
    }
    const reminders = () => assistant.background.reminders(s);
    const monitors = () => assistant.background.monitors(s);
    const entrusted = () => assistant.background.entrusted(s);
    switch (method) {
      case "memoryPages": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        await assistant.pages.prune();
        signal.throwIfAborted();
        if (!granted(home) || !lib.spaces().some(row => row.id === s)) fail(403, "Access changed.");
        // Removing an entry and undoing that need no model and send nothing to the conversation.
        if (p.restore !== undefined) await assistant.pages.restore(s, p.restore);
        const visible = () => assistant.pages.view(s, { forOwner: true });
        // Older clients ask for a removal as a correction without replacement text.
        const removal = p.remove ?? (p.replacement === null ? p.id : undefined);
        if (removal !== undefined) {
          if (!visible().claims.some(c => c.id === removal)) fail(409, "Memory changed.");
          assistant.pages.withdraw(removal);
        }
        const { claims, revision } = visible();
        const canCorrect = assistant.pages.canCorrect(s);
        if (p.id !== undefined && removal === undefined) {
          if (!canCorrect) fail(403, "Memory updates unavailable.");
          const claim = claims.find(c => c.id === p.id);
          if (!claim) fail(409, "Memory changed.");
          if (typeof p.replacement !== "string" || !p.replacement.trim()) fail(400, "Enter a correction.");
          const text = p.language === "pl" ? `Poprawka do „${claim.text}”: ${p.replacement.trim()}` :
            `Correction to “${claim.text}”: ${p.replacement.trim()}`;
          return conversation.submit(s, "tet", { text, commandId: p.commandId, visibleThreads: [] },
            signal, assistant, true, { correction: claim.id });
        }
        return { claims, revision, canCorrect, enabled: assistant.pages.enabled, previous: assistant.pages.visit(s, claims) };
      }
      case "integrations":
        if (!ownerRequest || s !== "personal") fail(403, "Use your own Tet home.");
        return assistant.integrations.rpc(p, signal);
      case "searchSettings":
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        return embeddings.settings(p, signal);
      case "backgroundSettings":
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        return assistant.backgroundSettings(p);
      case "autonomySettings":
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        return Object.keys(p ?? {}).length ? modified(assistant.autonomy.settings(p)) : assistant.autonomy.settings();
      case "tetModel": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        const settings = await home.model.settings(p);
        return p.usageDays === undefined ? settings :
          { ...settings, usage: await home.usage.view(p.usageDays, conversation.contact()?.threadId) };
      }
      case "identity": return { owner, homeEnvironmentId: contactId };
      case "projectDocuments": {
        return projectDocumentOp(space, p.name === undefined && p.itemId === undefined ? "list" : "read", p, signal);
      }
      case "spaceStorageBindings": return lib.storageBindings(s);
      case "recreateSpaceFolder": {
        if (!ownerRequest) fail(403, "Manage storage on your own Tet home.");
        const targetId = p.spaceId ?? s;
        if (lib.spaceFiles?.enabled) {
          const sp = lib.space(targetId);
          const binding = lib.spaceFiles.effectiveBinding(sp);
          if (!lib.spaceFiles.isLocalHost(binding.storageHostId)) {
            await work.storage.ensureSpace(binding.storageHostId, {
              id: sp.id, name: sp.name, folderName: sp.folderName, storageRootId: binding.storageRootId,
            }, { exclusive: true });
            lib.markSpaceFolderCreated(sp.id);
            scheduleStorageSync(binding.storageHostId);
            return modified(lib.storageStatus(sp.id, { all: true }));
          }
        }
        return modified(lib.recreateSpaceFolder(targetId));
      }
      case "spaceStorageStatus": {
        const snapshot = lib.storageStatus(s, { all: ownerRequest });
        snapshot.hostName = home.name;
        if (ownerRequest && backup) snapshot.backup = backup.status();
        if (ownerRequest && historyBackfill) snapshot.backfill = historyBackfill.status("*");
        const remotes = work.storage.list();
        if (!remotes.length) return snapshot;
        snapshot.remoteHosts = await Promise.all(remotes.map(async ({ hostId, name, roots, transport }) => {
          try {
            return await work.storage.call(hostId, client => storageRoute(snapshot, hostId, name, client, signal));
          } catch {
            const error = `${name} is offline`;
            return { hostId, name, online: false, error, transport,
              roots: (roots ?? []).map(root => ({ ...root, online: false, error })) };
          }
        }));
        return snapshot;
      }
      case "libraryBackfillStatus": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        return historyBackfill ? historyBackfill.status("*") : { enabled: false };
      }
      case "setSpaceStorage": {
        if (!ownerRequest) fail(403, "Manage storage on your own Tet home.");
        if (p.scope === "default") {
          return modified(lib.setDefaultStorage({
            storageHostId: p.storageHostId,
            storageRootId: p.storageRootId,
          }));
        }
        const moved = await lib.setSpaceStorage(p.spaceId ?? s, {
          storageHostId: p.storageHostId ?? null,
          storageRootId: p.storageRootId ?? null,
          expectedHostId: p.expectedHostId, expectedRootId: p.expectedRootId,
        });
        if (lib.spaceFiles?.enabled) {
          const binding = lib.spaceFiles.effectiveBinding(moved.space);
          if (!lib.spaceFiles.isLocalHost(binding.storageHostId)) {
            scheduleStorageSync(binding.storageHostId);
          }
        }
        return modified(moved);
      }
      case "spaceFilesList": return requireSpaceFiles().list(space, p.path, { recursive: p.recursive === true });
      case "localSpaceFile":
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        return requireSpaceFiles().localFile(space, p.path);
      case "spaceFilesStat": return requireSpaceFiles().stat(space, p.path);
      // A paired standalone Tet serves Connect in-process, without an HTTP hop.
      case "spaceFilesDownloadChunk": {
        const { offset, length } = p;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > chunkSize)
          fail(400, "Invalid file range.");
        const { stream, revisionId } = requireSpaceFiles().openRange(space, p.path, {
          rangeHeader: `bytes=${offset}-${offset + length - 1}`,
        });
        const bytes = Buffer.concat(await stream.toArray({ signal }));
        if (bytes.length !== length) fail(409, "File size changed.");
        return { bytes, size: length, etag: `"${revisionId}"` };
      }
      case "spaceFilesRead":
        return requireSpaceFiles().read(space, p.path, {
          revisionId: p.revisionId ?? null,
          allowHydrate: p.allowHydrate === true,
          asBase64: p.asBase64 === true,
        });
      case "spaceFilesLinks": return requireSpaceFiles().links.list(space);
      case "spaceFilesWithdrawLink": return requireSpaceFiles().links.withdraw(space, p.link);
      case "spaceFilesUndoList": return requireSpaceFiles().listUndo(space, p.path);
      case "spaceFilesUndoRead": return requireSpaceFiles().readUndo(space, p.path, p.revisionId);
      case "spaceFilesDeletionStatus":
        return requireSpaceFiles().deletionStatus(space, { operationId: p.operationId ?? null, path: p.path });
      case "spaceFilesDeletedTexts":
        return requireSpaceFiles().listDeletedTexts(space, { cursor: p.cursor ?? null, limit: p.limit });
      case "spaceFilesChanges": {
        const sf = requireSpaceFiles();
        lib.reconcileSpaceFiles(s);
        const visible = new Map(spaces.filter(row => sees(space, row))
          .map(row => [row.id, row]));
        return sf.changesFeed(visible, {
          since: p.since ?? 0,
          limit: p.limit ?? 200,
          includeText: p.includeText === true,
        });
      }
      case "resolveTask": {
        const kata = available(assistant.kata);
        const find = async () => {
          const resolved = await kata.resolveIssue(p.uid, signal);
          signal.throwIfAborted();
          if (!granted(home)) fail(403, "Access to your home ended.");
          const project = lib.spaces().find(row => row.id === resolved.spaceId && row.kataProject);
          if (!project) fail(404, "Task unavailable.");
          return { resolved, project };
        };
        let { resolved, project } = await find();
        const visible = sees(space, project) || project.visibleToOthers;
        // From a link in a message the person can put a task on hold and take it up again.
        if (p.paused !== undefined) {
          available(visible);
          const { failed } = await kata.change([project], [{ project: project.id, ref: resolved.issue, set: { paused: p.paused } }], signal);
          if (failed.length) fail(502, "Unconfirmed task change.");
          ({ resolved, project } = await find());
          void discoverProjects();
          void caretaker.check();
        }
        const { stage, paused, go, inheritedPause, consulting } = resolved.state;
        return {
          spaceId: project.id,
          issue: resolved.issue,
          title: visible ? resolved.title : undefined,
          ...(visible && { stage, ...(paused && { paused }), ...(go && { go }), ...(inheritedPause && { inheritedPause }), ...(consulting && { consulting }) }),
        };
      }
      case "spaceTopics": {
        available(!space.kataProject);
        const projects = projectsIn(s, space.archived);
        const allowedSpaces = [space, ...projects];
        const result = spaceTopics.read(space, { allowedSpaces, projects });
        if (p.includeDocuments) {
          const listedDocs = await spaceTopicDocuments(space, signal);
          signal.throwIfAborted();
          available(granted(home) && lib.spaces().some(row => row.id === s));
          const currentProjects = projectsIn(s, space.archived);
          const currentAllowed = new Set([s, ...currentProjects.map(row => row.id)]);
          return {
            ...spaceTopics.read(space, { allowedSpaces: [space, ...currentProjects], projects: currentProjects }),
            decisions: true,
            documents: listedDocs.documents.filter(doc => currentAllowed.has(doc.spaceId)),
            documentsPartial: listedDocs.partial,
          };
        }
        return { ...result, decisions: true };
      }
      case "spaceDecisions": {
        const result = await spaceDecisions.spaceDecisions(space, signal);
        signal.throwIfAborted();
        available(granted(home) && lib.spaces().some(row => row.id === s));
        return result;
      }
      case "documentDecisions": {
        const result = await spaceDecisions.documentDecisions(space, p, signal);
        signal.throwIfAborted();
        available(granted(home) && lib.spaces().some(row => row.id === s));
        return result;
      }
      case "editSpaceTopics": {
        available(!space.kataProject);
        const projects = projectsIn(s, space.archived);
        const allowedSpaces = [space, ...projects];
        const result = spaceTopics.edit(space, p, { allowedSpaces, projects });
        changed();
        return result;
      }
      // What goes on in a whole Space. A project answers with projectTasks and projectDocuments.
      case "spaceTasks": case "spaceDocuments": {
        available(!space.kataProject);
        const inside = projectsIn(s);
        const result = method === "spaceDocuments" ? await spaceDocuments(space, signal) :
          inside.length ? await available(assistant.kata).spaceTasks(inside, signal) : { projects: [], partial: false };
        signal.throwIfAborted();
        available(granted(home) && lib.spaces().some(row => row.id === s));
        // A project may have moved to another Space meanwhile.
        const current = new Set([s, ...projectsIn(s).map(row => row.id)]);
        return method === "spaceDocuments" ? { ...result, documents: result.documents.filter(row => current.has(row.spaceId)) } :
          { ...result, projects: result.projects.filter(row => current.has(row.id)) };
      }
      // The board of a Space or of one project. The person's changes and answers go to the ledger as theirs.
      case "createTask": {
        const project = available(!space.archived && (space.kataProject ? [space] : projectsIn(s)).find(row => row.id === p.project && !row.archived));
        const { title, body = "", priority, once, report, assessment } = p;
        if (typeof title !== "string" || !title.trim() || title.length > 240 || typeof body !== "string" || body.length > 50_000 ||
            (priority !== undefined && (!Number.isInteger(priority) || priority < 0 || priority > 4)) ||
            typeof once !== "string" || !/^[A-Za-z0-9_-]{12,80}$/.test(once)) fail(400, "Invalid task.");
        // From a report it can already have a task, also in another project.
        const { project: into, ref } = report === undefined ? { project: project.id, ref: await available(assistant.kata).create(project, { actor: "owner",
          title: title.trim(), body, priority, once: "owner:" + project.id + ":" + once }, signal) } :
          await frictionReports.repair(space, { report, assessment, project: project.id, title: title.trim(), body, priority }, signal);
        signal.throwIfAborted();
        available(granted(home) && lib.spaces().some(row => row.id === into && (report !== undefined || row.id === s || row.parentId === s)));
        projectEdits++;
        changed();
        void discoverProjects();
        return { project: into, ref };
      }
      case "taskBoard": case "changeTasks": case "answerTask": {
        const kata = available(assistant.kata);
        // The board leaves archived projects out, but a decision that waits in one can be answered from its Space.
        const reach = () => method === "taskBoard" && !space.kataProject ? projectsIn(s) :
          lib.spaces().filter(row => row.kataProject && (row.id === s || row.parentId === s));
        const inside = reach();
        let result;
        if (method === "taskBoard") result = inside.length ? await kata.board(inside, signal) : { projects: [], tasks: [], partial: false };
        else if (method === "changeTasks") result = await kata.change(inside, p.changes, signal);
        else result = await kata.answer(available(inside.find(row => row.id === p.project)), p, signal);
        signal.throwIfAborted();
        available(granted(home) && lib.spaces().some(row => row.id === s));
        // Your turn shows what waits, so an answer has to leave it at once. Reading every project again takes a while.
        if (method !== "taskBoard") {
          const settled = [result.tasks ?? result].flat().filter(row => !awaitsPerson(row.stage));
          if (decisions) decisions = { ...decisions,
            tasks: decisions.tasks.filter(task => !settled.some(row => row.project === task.spaceId && row.ref === task.ref)) };
          projectEdits++;
          changed();
          void discoverProjects();
          void caretaker.check();
        }
        if (method === "answerTask") return result;
        // A project may have moved to another Space meanwhile.
        const current = new Set(reach().map(row => row.id));
        return { ...result, ...(result.projects && { canCreate: !space.archived, canTrust: true, projects: result.projects.filter(row => current.has(row.id)) }),
          tasks: result.tasks.filter(row => current.has(row.project)) };
      }
      // Who sees to the tasks of a Space when nobody asks: nobody, or the caretaker, which can also choose what comes next.
      case "caretaker": {
        available(caretaker && !space.kataProject && !space.archived);
        if (p.mode !== undefined || p.threads !== undefined || p.reviews !== undefined) caretaker.set(space, p);
        return caretaker.read(space);
      }
      case "frictionReports": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        const reader = p.space === undefined || p.space === null || p.space === ""
          ? space
          : findAgentSpace(space, p.space);
        if (p.remove !== undefined) {
          const removed = frictionReports.remove(reader, p.remove);
          onChanged();
          return { ...removed, ...await frictionReports.list(reader, signal) };
        }
        if (p.undo !== undefined) {
          const undone = await frictionReports.undo(reader, p.undo, p.task, signal);
          projectEdits++;
          changed();
          void discoverProjects();
          void caretaker?.check();
          return { undone, ...await frictionReports.list(reader, signal) };
        }
        return frictionReports.list(reader, signal);
      }
      // Where Nostreka may act on pull requests for the person. Only they decide it, so agents have no tool for it.
      case "delivery": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        available(grants && !space.kataProject && !space.archived);
        const excludedHost = contactOnly ? homeEnvironmentId : undefined;
        const asked = p.look ?? p.add;
        if (contactOnly && asked?.environmentId === homeEnvironmentId) {
          const listed = grants.toolRepositories(homeEnvironmentId);
          if (p.look && asked.repository === undefined && listed.length) return { repositories: listed };
          if (!covers(listed, String(asked.repository ?? ""))) fail(403, "Choose a remote work host.");
        }
        if (p.look) {
          const found = await work.deliveryTargets(p.look.environmentId, { repository: p.look.repository }, signal);
          return found.tool ? { ...found, actions: grants.toolActions(p.look.environmentId) } : found;
        }
        if (p.job) {
          const { allow, revoke, run, outcome } = p.job;
          if (excludedHost && [allow, run].some(row => row?.environmentId === excludedHost)) fail(403, "Choose a remote work host.");
          if (run) return jobs.run(space, run, signal);
          if (outcome) return jobs.outcome(space, outcome, signal);
          if (allow) jobs.allow(space, allow);
          else if (revoke) jobs.revoke(space, revoke);
          return jobs.read(space, excludedHost);
        }
        if (p.examples) return grants.examples(space, p.examples, excludedHost, signal);
        if (p.publication) await grants.configure(space, p.publication, excludedHost, signal);
        else if (p.add) await grants.add(space, p.add, signal);
        else if (p.change) grants.change(space, p.change, excludedHost);
        else if (p.remove) grants.remove(space, p.remove);
        if (p.publication || p.add || p.change || p.remove) void delivery.check(), void timetable.check();
        return grants.read(space, excludedHost);
      }
      case "projectTasks":
      case "resolveTaskProposal": {
        available(assistant.taskReviews && space.kataProject);
        const request = method === "projectTasks" ? assistant.taskReviews.tasks(space, p.issue, signal)
          : assistant.taskReviews.resolve(space, p, signal);
        const tasksResult = await request.catch(error => {
          // A rejected tasks credential must not revoke the browser's Tet grant.
          if (error.status === 401) fail(502, "Tasks ledger is unavailable.");
          throw error;
        });
        signal.throwIfAborted();
        available(granted(home) && lib.spaces().some(row => row.id === s && row.kataProject === space.kataProject));
        return tasksResult?.source ? { ...tasksResult, source: await documentLinks.describe(space, tasksResult.source, signal) } : tasksResult;
      }
      case "citedSource": {
        const result = await documentLinks.cited(space, p, signal);
        available(granted(home));
        return result;
      }
      case "conversationLookup": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        const { ref, off } = p;
        if (typeof off !== "boolean") fail(400, "Choose on or off.");
        // A subagent follows its thread, so the choice belongs to the thread that started the work.
        const live = ref && liveRef(ref.environmentId, ref.threadId);
        if (live) await loadThreads(readers, [live]).catch(() => {});
        const root = live && sourceThread(readers, live);
        if (root === null) fail(404, "Thread unavailable.");
        lib.setLookupOff(root ?? live ?? null, off);
        return modified({ off });
      }
      case "documentLinks": {
        const result = await documentLinks.of(space, p, signal);
        available(granted(home) && lib.spaces().some(row => row.id === s));
        return result;
      }
      case "preparePost": case "postOutcome": {
        const { kind, commandId, targetEnvironmentId } = p;
        if (!["tet", "archive", "work"].includes(kind) || typeof commandId !== "string" ||
            !/^[\da-f-]{36}$/i.test(commandId)) fail(400, "Invalid send operation.");
        const prepare = method === "preparePost";
        if (kind === "work" && targetEnvironmentId != null && targetEnvironmentId !== homeEnvironmentId) {
          // Reserve the host's IDs before dispatch. Only a matching run can
          // resolve a lost acknowledgement, never the reservation alone.
          if (prepare) return work.call(targetEnvironmentId, "prepare", { space: s, commandId, requireResult: true });
          const [job] = await work.call(targetEnvironmentId, "jobs", { space: s, commandId, requireResult: true });
          if (job?.ref?.source !== "seszat" || job.ref.environmentId !== targetEnvironmentId ||
              !job.ref.threadId || !job.messageId) return null;
          signal.throwIfAborted();
          const result = await work.call(targetEnvironmentId, "result", {
            space: s, threadId: job.ref.threadId, messageId: job.messageId,
          });
          signal.throwIfAborted();
          if (!granted(home) || !result.runId || result.status === "unknown") return null;
          return { ref: job.ref, messageId: job.messageId };
        }
        if (kind !== "tet") requireWorker(contactOnly);
        return prepare ? conversation.prepare(s, { ...p, ...(requestedProjectId && { projectId: requestedProjectId }) }) : conversation.outcome(s, p, signal);
      }
      case "retryFileDelivery": {
        const { ref } = p;
        available(home.ready && ref?.source === "seszat" && conversation.isContact(ref) &&
          typeof ref.messageId === "string" && !!ref.messageId && typeof ref.fileId === "string" && !!ref.fileId);
        try {
          if (!ref.fileId.startsWith("job-")) return await readContact(method, space, p, signal);
          const { matters } = assistant.background.contactWork(visibleMatter);
          const result = available(await retryJobDelivery({ home, work, conversation, deliveries }, matters, p, signal));
          if (result.ok !== true) fail(502, "The work host did not confirm the retry.");
          return { ok: true };
        } finally { changed(); }
      }
      case "contactWork": {
        const { targetThreadId, eventIds } = p;
        const ref = available(conversation.contact());
        available(home.ready && ref.threadId === targetThreadId && Array.isArray(eventIds));
        const cards = assistant.background.contactWork(visibleMatter);
        // Resolve files only for results the home made visible, never for a client-supplied matter ID.
        const legacy = eventIds.filter(id => typeof id === "string" && !id.startsWith("matter/"));
        const results = cards.matters.flatMap(m => [m, ...(m.replies ?? [])]).filter(item => item.result);
        const files = Map.groupBy(conversation.jobFiles(targetThreadId, results.map(item => item.result)), f => f.eventId);
        for (const matter of cards.matters) {
          for (const item of [matter, ...(matter.replies ?? [])]) {
            if (!item.result) continue;
            presentJobResult(item, matter, files.get(item.result) ?? [], deliveries);
            for (const file of item.files) {
              if (!retryable(file) || !canRetryJob(home, work, matter.thread)) continue;
              file.canRetryDelivery = true;
              file.ref = { ...ref, messageId: item.result, fileId: file.id, spaceId: matter.spaceId };
            }
          }
        }
        return { ...cards, files: conversation.jobFiles(targetThreadId, legacy, s) };
      }
      case "contact": case "contactFile": case "contactSearch": case "stopTet": return readContact(method, space, p, signal);
      case "finishHandoff": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        return lib.finishHandoff(p) ? modified(true) : false;
      }
      case "catalog": {
        if (p.client && features.seen(p.client)) void watches.updateWake().catch(() => {});
        const handoffs = ownerRequest ? lib.handoffs() : undefined;
        const refs = contactOnly ? [] : p.threads ?? [];
        const assignments = refs.length ? [] : lib.assignments();
        await loadThreads(hosts, refs);
        for (const { environmentId, threadId } of refs) {
          const ref = liveRef(environmentId, threadId);
          const projectId = lib.projectOf(ref);
          if (!hosts.has(environmentId)) {
            // A computer reached through Connect. Without an assignment its thread is in Personal.
            const spaceId = lib.spaceOf(ref, { requireAssignment: true });
            if (spaceId) assignments.push({ ref, spaceId, ...(projectId && { projectId }) });
            continue;
          }
          // Older local conversations were implicitly personal. Bind only roots seen by the home itself.
          const spaceId = lib.spaceOf(ref, { bindPersonal: environmentId === homeEnvironmentId &&
            owner === `local:${contactId}` && listed(home, threadId) });
          if (spaceId !== "personal" || lib.spaceOf(ref, { requireAssignment: true }) === "personal" || projectId)
            assignments.push({ ref, spaceId, ...(projectId && { projectId }) });
        }
        assistant.background.labelHelpers(assignments, visibleMatter);
        caretaker?.hide(assignments);
        const history = lib.threads(ownerRequest ? OWNER : s), active = lib.projectActivity();
        const files = lib.items(ownerRequest ? OWNER : s).map(row => {
          const { id, spaceId, name, createdAt, kind, revisionId } = row;
          return { id, spaceId, name, createdAt, kind, revisionId, ...catalogRef(row) };
        });
        let contact = conversation.contact();
        let contactLastMessageAt, contactWaiting;
        if (contact && home.ready && (contactOnly || config.connectTet || !conversation.hasPost(contact.threadId))) {
          const threads = await listThreads(home);
          if (!granted(home) || !home.ready) fail(503, "Reconnect to Tet.");
          const thread = threads.find(row => row.id === contact.threadId);
          if (!thread && !conversation.hasPost(contact.threadId)) contact = null;
          contactWaiting = !!thread?.pendingRuntimeRequest;
          contactLastMessageAt = thread?.latestVisibleMessage?.updatedAt ?? thread?.latestUserAuthoredMessageAt;
        }
        const memoryRevisions = ownerRequest
          ? Object.fromEntries(spaces.map(row => [row.id, assistant.memoryRevision(row.id)]))
          : undefined;
        // The owner's own lists name what waits in every Space that still exists.
        const named = id => {
          const source = spaces.find(row => row.id === id);
          return !!source && (ownerRequest || source.visibleToOthers);
        };
        const waitingJobs = assistant.background.waitingJobs();
        for (const job of waitingJobs) {
          if (named(job.spaceId)) continue;
          delete job.title;
          delete job.page;
          delete job.requestId;
        }
        const waiting = [...(decisions?.tasks ?? [])];
        for (const task of assistant.taskReviews?.waiting() ?? []) {
          if (!waiting.some(row => row.spaceId === task.spaceId && row.ref === task.ref)) waiting.push(task);
        }
        const projectTask = shown => ({ spaceId, title, ref, threadIds, closed, accept }) => {
          const project = spaces.find(row => row.id === spaceId && row.kataProject);
          if (!project) return [];
          return [{ spaceId, issue: ref, title: shown(spaceId) ? title : undefined, ...(threadIds && { threadIds }),
            ...(closed && { closed }), ...(accept && { accept }) }];
        };
        return changedParts({ owner, homeEnvironmentId: contactId, tetOnly: contactOnly, postCheckpoints: true, tetQuestions: true, continuationsFollow: true, fileRefVersion, fileSearchVersion: 1,
          ...(deliveries && { fileDeliveryVersion: 1, savedChunkVersion: 1, fileCopiesVersion: 1 }), ...(projectsEnabled && { projectsVersion: 1, projectHomeVersion: 1 }),
          spaces: spaces.map(row => row.parentId && active.has(row.id) ? { ...row, activityAt: active.get(row.id) } : row), handoffs, assignments, history, files,
          defaultStorageHostId: lib.spaceFiles?.getDefaultBinding().storageHostId,
          canManageStorage: ownerRequest, guidanceSync: ownerRequest && work.syncOptions()
            ? { ...work.syncOptions(), synced: assistant.hostSyncs() } : undefined,
          routingHostVersion: ownerRequest ? work.routingHostVersion : undefined,
          waitingJobs, taskLinks: links?.flatMap(projectTask(id => spaces.find(row => row.id === id).visibleToOthers)),
          decisions: waiting.flatMap(projectTask(named)),
          // Tells a client that taskBoard, changeTasks and answerTask are here, without reading a whole board to find out.
          taskBoard: !!assistant.kata,
          caretaker: !!caretaker,
          lookupOff: ownerRequest ? lib.lookupsOff() : undefined,
          decisionsPartial: decisions?.partial, integrationActions: assistant.integrationActions(ownerRequest ? named : visibleMatter),
          collections: ownerRequest ? collections?.revisions() : undefined,
          entrusted: assistant.background.allEntrusted(ownerRequest ? named : visibleMatter),
          integrationSignIns: ownerRequest ? assistant.integrationSignIns(named) : undefined,
          contact, contactLastMessageAt, contactWaiting,
          notices: p.notices === true ? notifier.notices() : undefined,
          contactPresence: { ...presence.value, job: assistant.background.workingTopic(visibleMatter) },
          pageRevision: ownerRequest ? assistant.pages.update : undefined,
          unreadEvents: [...watches.unreadEvents(), ...conversation.unreadMessages()], memoryRevisions, feeds: watches.feeds, available: home.ready }, p.have);
      }
      // Installed phones list every row of this as a reminder, so watches have a request of their own.
      case "reminders": return reminders();
      case "watches": {
        const releases = (await watches.list(s)).filter(row => row.status === "active" || row.status === "paused");
        return { monitors: monitors(), entrusted: entrusted(), releases: releases.map(row =>
          ({ ...row, source: watches.feeds.find(feed => feed.id === row.feedId)?.name })) };
      }
      case "quietHours": return p.start === undefined && p.end === undefined ? quietHours : setQuietHours(p);
      case "panel": {
        const [panel, local, releaseHelpers, remote] = await Promise.all([
          watches.panel(s), home.tetOnly ? { jobs: [] } : conversation.jobs(s, signal), watches.helpers.status(s), work.jobs(s, signal),
        ]);
        return { ...panel, reminders: reminders(), monitors: monitors(), entrusted: entrusted(), jobs: local.jobs.concat(remote.jobs).filter(job => lib.canRead(s, job.ref)), jobsPartial: local.partial || remote.partial,
          helpers: ownerRequest ? releaseHelpers.concat(helpers.list(s)) : releaseHelpers, workHosts: work.list().filter(row => !contactOnly || row.environmentId !== homeEnvironmentId) };
      }
      case "history": {
        const page = conversation.history(s, p);
        if (!p.before && imported(p.ref) && !page.isDocument) {
          page.contextFiles = [];
          page.context = conversation.prior(s, p.ref, page.contextFiles);
        }
        return page;
      }
      case "reference": {
        const { ref } = p;
        if (ref.source === "library") {
          const item = available(lib.version(s, ref.threadId, ref.messageId));
          const project = spaces.find(row => row.id === item.spaceId && row.kataProject);
          const document = project && projectDocument(item) ? { name: item.name, revisionId: item.revisionId } : undefined;
          return { spaceId: item.spaceId, ref, ...(document && { document }) };
        }
        if (ref.source === "seszat" && conversation.isContact(ref)) {
          return readContact("contactReference", space, p, signal);
        }
        if (ref.source === "seszat") {
          await catalog.checkSource(s, ref);
          await online(hosts, ref.environmentId).client.threads.getSnapshot(ref.threadId, { bounded: true });
        } else available(lib.page(s, ref, { limit: 1 }));
        catalog.requireAccess(s, ref);
        return { spaceId: lib.spaceOf(ref), ref, contact: ref.source === "tet" };
      }
      // A search that the owner starts in the app covers every Space. Its results go to the list, never to a model.
      case "search": return memory.search(ownerRequest && p.everywhere === true ? OWNER : s, p.query, { thread: p.thread, visibleThreads: p.visibleThreads,
        meaning: p.meaning === true, signal });
      case "similarThreads": {
        const refs = await memory.similar(ownerRequest && p.everywhere === true ? OWNER : s, p.query, signal);
        // As with assignments, Connect returns IDs. Opening a match still needs the host grant.
        return { refs: ownerRequest && config.mergedEngineId ? refs : refs.filter(visibleToContact) };
      }
      case "askMemory": return memoryContext(await memory.ask(s, p.question, { thread: p.thread, visibleThreads: p.visibleThreads, signal }));
      case "fileSearch": {
        // A device lists the threads it can open. Tet's own conversation comes with the home.
        const visible = ref => ref.source !== "seszat" || (ownerRequest && (!p.visibleThreads || conversation.isContact(ref) ||
          p.visibleThreads.some(row => row.environmentId === ref.environmentId && row.threadId === ref.threadId)));
        const scope = fileScope(() => lib.spaces().find(row => row.id === s), p, visible);
        return searchFiles(scope, { ...p, thread: p.thread && { environmentId: homeEnvironmentId, ...p.thread } }, signal);
      }
      case "fileHistory": case "separateFile": case "mergeFiles": case "chooseFileVersion":
      case "restoreFileVersion": case "undoFileCorrection": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        if (!deliveries) fail(503, "Files from conversations are not kept here yet.");
        if (method === "fileHistory") return deliveries.history.list(s, p);
        const op = { separateFile: "separate", mergeFiles: "merge", chooseFileVersion: "choose",
          restoreFileVersion: "restore", undoFileCorrection: "undo" }[method];
        return modified(deliveries.history[op](s, p));
      }
      case "copyFile": case "fileCopies": case "useFileCopy": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        if (!deliveries) fail(503, "Files from conversations are not kept here yet.");
        if (method === "fileCopies") return deliveries.copies.list(s);
        return modified(await deliveries.copies[method === "copyFile" ? "copy" : "use"](s, p));
      }
      case "library": return catalog.library(s);
      case "openFile": return catalog.file(s, p.ref);
      case "savedChunk": return available(deliveries).savedChunk(s, p);
      case "openSaved": return catalog.document(s, p.id, p.versionId);
      case "createSpace": return modified(await createSpace(p));
      case "createProject": return modified(await createProject(s, p, signal));
      case "setThreadProject": return await setThreadProject(s, p, signal);
      case "previewProjectMove": return catalog.previewProjectMove(p.id, p.parentId);
      case "editSpace": {
        if (p.parentId !== undefined && p.preview !== undefined) {
          const current = catalog.previewProjectMove(p.id, p.parentId);
          if (current.preview !== p.preview) fail(409, "Access changed. Review the move again.");
        }
        return modified(lib.updateSpace(p.id, p));
      }
      case "spaceDeletePreview": {
        const sp = lib.space(p.id);
        let remoteStats = null;
        let remoteAvailable = true;
        let remoteComputer = null;
        if (lib.spaceFiles?.enabled) {
          const binding = lib.spaceFiles.effectiveBinding(sp);
          if (!lib.spaceFiles.isLocalHost(binding.storageHostId)) {
            remoteComputer = { id: binding.storageHostId, name: work.storage.name?.(binding.storageHostId) ?? binding.storageHostId };
            try {
              remoteStats = await work.storage.call(binding.storageHostId, client => client.spaceStats({
                id: sp.id, name: sp.name, folderName: sp.folderName, storageRootId: binding.storageRootId,
              }));
            } catch {
              remoteAvailable = false;
            }
          }
        }
        return lib.spaceDeletePreview(p.id, { remoteStats, remoteAvailable, remoteComputer });
      }
      case "deleteSpace": {
        const sp = lib.space(p.id);
        let remoteStats = null;
        let remoteAvailable = true;
        let remoteComputer = null;
        let remoteBinding = null;
        if (lib.spaceFiles?.enabled) {
          const binding = lib.spaceFiles.effectiveBinding(sp);
          if (!lib.spaceFiles.isLocalHost(binding.storageHostId)) {
            remoteBinding = binding;
            remoteComputer = { id: binding.storageHostId, name: work.storage.name?.(binding.storageHostId) ?? binding.storageHostId };
            try {
              remoteStats = await work.storage.call(binding.storageHostId, client => client.spaceStats({
                id: sp.id, name: sp.name, folderName: sp.folderName, storageRootId: binding.storageRootId,
              }));
            } catch {
              remoteAvailable = false;
            }
          }
        }
        const out = lib.deleteSpace(p.id, {
          ...(p.versions !== undefined ? { versions: p.versions } : {}),
          remoteStats,
          remoteAvailable,
          remoteComputer,
        });
        if (out === true || out?.outcome === "deleted") {
          frictionReports.purgeSpace(p.id);
        }
        if (remoteBinding && (out === true || out?.outcome === "deleted")) {
          void work.storage.call(remoteBinding.storageHostId, client => client.cleanupSpace({
            id: sp.id, name: sp.name, folderName: sp.folderName, storageRootId: remoteBinding.storageRootId,
          })).catch(() => {});
        }
        return out?.outcome === "changed" ? out : modified(out);
      }
      case "readNotification":
        if (s === "personal" && typeof p.id === "string" && p.id.startsWith("message:"))
          return conversation.readMessage(p.id.slice("message:".length));
        return watches.readNotification(p.id, s);
      case "pause": case "resume": case "cancel": return watches[method](p.id, s);
      case "changeReminder": {
        const { args } = parseCall("change_matter", { id: p.id, action: p.action, reminder: p.reminder });
        const find = () => [...reminders(), ...monitors(), ...entrusted()].find(row => row.id === args.id);
        available(find());
        const updated = await assistant.background.manage(s, args.id, args.action, args.reminder, p.revision);
        const current = find();
        return current ? { ...current, ...(updated?.waiting && { waiting: true }) } : updated;
      }
      case "stopWork": return assistant.background.stop(s, p, undefined, signal);
    }
    switch (method) {
      case "reserve": {
        // A browser may reserve a brand-new ID, never reassign an existing conversation.
        if (typeof p.environmentId !== "string" || !p.environmentId || p.environmentId.length > 256)
          fail(400, "Invalid destination.");
        // The paired owner still reserves placement through Tet and opens the thread over the host channel.
        if (contactOnly && p.environmentId === homeEnvironmentId) {
          if (home.tetOnly || !ownerRequest) fail(403, "Choose a remote work host.");
        } else if (!ownerRequest || hosts.has(p.environmentId)) online(hosts, p.environmentId);
        if (p.handoffFrom) {
          if (!ownerRequest || p.archive) fail(403, "Use your own Tet home.");
          return modified(lib.reserveHandoff(s, p.handoffFrom, p.environmentId));
        }
        const ref = liveRef(p.environmentId, randomUUID());
        if (p.archive) {
          available(imported(p.archive) && lib.spaceOf(p.archive) === s);
          const live = lib.linkContinuation(p.archive, ref, p.replaces);
          if (live.environmentId !== p.environmentId) fail(409, "Open the continuation on its work host.");
          return modified(live);
        }
        lib.assign(ref, s, requestedProjectId);
        return modified(ref);
      }
      case "saveFile": return modified(await catalog.saveFile(s, p));
      case "saveNote": return modified(await catalog.saveNote(s, p));
      case "threadFiles": case "deleteThreadFiles": {
        documentText?.wake();
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        const { environmentId, threadId } = p.ref ?? {};
        if (typeof environmentId !== "string" || typeof threadId !== "string" || !environmentId || !threadId) fail(400, "Choose a conversation.");
        if (!deliveries) return method === "threadFiles" ? { files: [], pending: [], kept: 0 } : { deleted: 0, kept: 0 };
        const ref = liveRef(environmentId, threadId);
        const rows = await listThreads(online(readers, environmentId));
        const thread = rows.find(row => row.id === threadId);
        // The conversation goes first. If that fails, its files are still there.
        if (method === "deleteThreadFiles" && thread) fail(409, "Delete the conversation first.");
        if (method === "threadFiles" && (!thread || sourceThread(readers, ref) !== ref)) fail(404, "Conversation unavailable.");
        const shared = forkedFrom(rows, threadId, thread?.lineage?.rootThreadId ?? threadId);
        return method === "threadFiles" ? deliveries.trash.threadFiles(ref, lib.spaceOf(ref), shared)
          : modified(deliveries.trash.deleteThreadFiles(ref, lib.savedSpaceOf(ref) ?? "personal", p, shared));
      }
      case "deletedFiles": case "deleteFile": case "restoreFile": case "purgeFile": {
        documentText?.wake();
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        if (!deliveries) fail(503, "Files from conversations are not kept here yet.");
        if (method === "deletedFiles") return deliveries.trash.list(s);
        return modified(deliveries.trash[{ deleteFile: "remove", restoreFile: "restore", purgeFile: "purge" }[method]](s, p));
      }
      case "undoSave": return modified(lib.undo(s, p.id, p.revisionId));
      case "spaceFilesWrite":
        return modified(await requireSpaceFiles().write(space, p.path, {
          text: p.text,
          base64: p.base64,
          baseRevisionId: p.baseRevisionId ?? null,
        }));
      case "spaceFilesCreateLink": return requireSpaceFiles().links.create(space, p);
      case "spaceFilesMkdir": return modified(requireSpaceFiles().mkdir(space, p.path));
      case "spaceFilesMove":
        return modified(requireSpaceFiles().move(space, p.from, p.to, {
          baseRevisionId: p.baseRevisionId,
          expectedKind: p.expectedKind,
        }));
      case "spaceFilesRemove":
        return modified(requireSpaceFiles().remove(space, p.path, {
          baseRevisionId: p.baseRevisionId,
          expectedKind: p.expectedKind,
          recursive: p.recursive === true,
        }));
      case "spaceFilesTrash":
        return modified(await requireSpaceFiles().trash(space, p.path, {
          baseRevisionId: p.baseRevisionId,
          expectedKind: p.expectedKind,
          operationId: p.operationId ?? null,
        }));
      case "spaceFilesDeletePreview":
        return requireSpaceFiles().deletePreview(space, p.path, {
          expectedKind: p.expectedKind,
        });
      case "spaceFilesDeletePermanently":
        return modified(await requireSpaceFiles().deletePermanently(space, p.path, {
          confirmToken: p.confirmToken,
          operationId: p.operationId ?? null,
        }));
      case "spaceFilesUndoRestore":
        return modified(await requireSpaceFiles().restoreUndo(space, p.path, p.revisionId, {
          baseRevisionId: p.baseRevisionId ?? null,
          ...(p.toPath !== undefined ? { toPath: p.toPath } : {}),
        }));
      case "spaceFilesUploadChunk": {
        const file = p.files?.[0];
        if (p.files?.length !== 1 || !(file?.stream instanceof ReadableStream)) fail(400, "Invalid upload chunk.");
        return requireSpaceFiles().appendUploadChunk(space, p.uploadId, p.offset, file.stream,
          { signal, maxChunkBytes: chunkSize });
      }
      case "spaceFilesUploadStart": return requireSpaceFiles().startUpload(space, p);
      case "spaceFilesUploadStatus": return requireSpaceFiles().uploadStatus(space, p.uploadId);
      case "spaceFilesUploadCommit":
        return modified(await requireSpaceFiles().commitUpload(space, p.uploadId, {
          sha256: p.sha256,
          baseRevisionId: p.baseRevisionId,
        }));
      case "spaceFilesUploadAbort": return requireSpaceFiles().abortUpload(space, p.uploadId);
      case "moveSaved": return moveSaved(s, p, true);
      case "move": return moveThread(s, p, true);
      case "previewMove": return p.id === undefined ? moveThread(s, p, false) : moveSaved(s, p, false);
      case "watch": return watches.create({ spaceId: s, ref: p.ref, feedId: p.feedId,
        agreement: p.agreement, confirmed: p.confirmed });
      case "helper":
        if (p.action === undefined) return watches.helpers.enable(s, p.enabled);
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        return helpers.manage(s, p, signal);
      case "cancelQueuedTet": return readContact(method, space, p, signal);
      case "writeMatter": {
        const ref = available(conversation.contact());
        available(home.ready && ref.threadId === p.targetThreadId);
        return modified(await assistant.background.onCard(p, id => {
          const spaces = lib.spaces();
          return granted(home) && home.ready && conversation.contact()?.threadId === ref.threadId &&
            spaces.some(space => space.id === s && spaces.some(other => other.id === id && sees(space, other)));
        }, signal));
      }
      case "respondTet": return modified(await readContact(method, space, p, signal, ownerRequest));
      case "resolveIntegrationAction":
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        if (typeof p.id !== "string" || typeof p.approve !== "boolean" ||
            !["undefined", "string", "boolean"].includes(typeof p.choice) ||
            !["undefined", "string"].includes(typeof p.always)) fail(400, "Choose an action to approve or decline.");
        return assistant.resolveIntegrationAction(s, p.id, p.approve, signal, p.choice, p.always);
      case "contactMemory": {
        let ref = conversation.contact();
        if (ref && home.ready && granted(home) && !conversation.hasPost(ref.threadId) &&
            !(await listThreads(home)).some(row => row.id === ref.threadId)) {
          ref = null;
        }
        if (!ownerRequest || ref?.threadId !== p.targetThreadId) fail(403, "Use your own Tet conversation.");
        if (!ref) {
          if (p.undoRevision !== undefined) fail(403, "Use your own Tet conversation.");
          const context = p.workPreview && checkedGuidanceContext(lib, s, null, p.workPreview);
          const { entries, preview, revision, writes, proposals, managed, hostName } = assistant.contactMemory(s, undefined, {
            ...context, messageIds: p.messageIds, workPreview: p.workPreview,
          }, { guidanceFormat: p.guidanceFormat });
          return { entries, preview, revision, ...(managed ? { managed } : {}), hostName, ...(context && { writes, proposals }) };
        }
        const generation = home.generation;
        const { projection: { thread } } = await home.client.threads.getSnapshot(ref.threadId, { bounded: true });
        signal.throwIfAborted();
        if (!granted(home) || !home.ready || home.generation !== generation || thread.id !== ref.threadId || !ownsThread(home, thread) ||
            thread.archivedAt || thread.deletedAt || conversation.contact()?.threadId !== ref.threadId ||
            !lib.spaces().some(row => row.id === s)) fail(403, "Conversation unavailable.");
        return assistant.contactMemory(s, p.undoRevision, {
          ...checkedGuidanceContext(lib, s, ref, p.workPreview), messageIds: p.messageIds, workPreview: p.workPreview,
        }, { guidanceFormat: p.guidanceFormat });
      }
      case "sendTet":
        return conversation.submit(s, "tet", p, signal, assistant, ownerRequest);
      case "continueArchive":
        requireWorker(contactOnly);
        return conversation.submit(s, "archive", p, signal);
      case "startWork": {
        if (p.targetEnvironmentId == null || p.targetEnvironmentId === homeEnvironmentId) {
          requireWorker(contactOnly);
          return conversation.submit(s, "work", { ...p, ...(requestedProjectId && { projectId: requestedProjectId }) }, signal);
        }
        // Bind the worker's reserved ID before its first turn can ask for private context.
        const reserved = await work.call(p.targetEnvironmentId, "prepare", { space: s, commandId: p.commandId });
        signal.throwIfAborted();
        lib.assign(reserved.ref, s, requestedProjectId);
        p.onReserved?.(reserved.ref);
        const result = await work.call(p.targetEnvironmentId, "start", {
          space: s, text: p.text, files: p.files, commandId: p.commandId, requireResult: p.requireResult === true,
          ...(p.consultation && { consultation: true }), ...(p.title && { title: p.title }), ...(p.model && { model: p.model }),
        });
        if (result.ref.threadId !== reserved.ref.threadId || result.messageId !== reserved.messageId) fail(409, "Work changed.");
        return modified(result);
      }
      case "steerWork": return assistant.background.write(s, p, undefined, signal);
      default: fail(400, "Unknown home request.");
    }
  }

  return {
    db,
    managedGuidance: assistant.managedGuidance,
    // A native contact can make owner requests without holding a host grant. Only
    // Tet and its caretaker use the internal dispatcher to run work on this engine.
    call: (method, space, params, signal, ownerRequest) =>
      call(method, space, params, signal, ownerRequest, home.tetOnly || !!config.mergedEngineId),
    spaceFiles: lib.spaceFiles,
    workHosts: work,
    homeEnvironmentId,
    syncStorageHost: scheduleStorageSync,
    isGranted: () => granted(home),
    getSpace(id) {
      return lib.spaces().find(row => row.id === id) ?? null;
    },
    async documentTool(tool, args, signal) {
      const { space } = args;
      // The token was issued for active projects. Agents reach an archived one through the checks of their own thread.
      const project = available(lib.spaces().find(row => row.kataProject === space && !row.archived));
      if (tool === "list_documents") return projectDocumentOp(project, "list", args, signal);
      if (tool === "read_document") return projectDocumentOp(project, "read", args, signal);
      if (tool === "write_document") {
        const { source, sourceRevisionId, ...document } = args;
        const write = () => projectDocumentOp(project, "write", document, signal);
        if (source === undefined) return write();
        // This token names no conversation, so it sees what Personal sees.
        return documentLinks.write({ space: project.id, name: args.name, source, sourceRevisionId, create: args.baseRevisionId === null }, write, signal);
      }
      fail(400, "Unknown document tool.");
    },
    questionReasons,
    checkTaskWrite: (write, signal) => checkTaskWrite({ ...write, environmentId: taskHostOf(write.headers["x-seszat-thread-id"]) }, signal),
    onOwnership: (uid, threadId, closedBy) => origin.record(taskHostOf(threadId ?? closedBy), uid, threadId, closedBy),
    refreshProjects() {
      if (assistant.kata && !projectSync.signal.aborted) void discoverProjects();
    },
    start() {
      lib.spaceFiles?.startWatching(lib.allSpaces());
      void backup?.start();
      void deliveries?.sweep();
      void historyBackfill?.start();
      void embeddings.sync();
      documentText?.wake();
      assistant.sync();
      void updates.flush();
      dailyReport?.start();
      watches.start();
      notifier.start();
      presence.sync();
      if (assistant.kata) void discoverProjects();
      void caretaker?.check();
      void delivery?.check();
      void timetable?.check();
      // A home on the same computer as the work sees the repositories itself.
      if (assistant.kata && !home.tetOnly) void watchRepositories(home, (threadId, repositories) =>
        placeThread({ environmentId: homeEnvironmentId, threadId, repositories }, projectSync.signal), { signal: projectSync.signal }).catch(() => {});
    },
    async close() {
      notifier?.close();
      presence.close();
      addons.stop();
      await historyBackfill?.close();
      await backup?.close();
      await documentText?.close();
      lib.spaceFiles?.close();
      await embeddings.close();
      projectSync.abort();
      clearTimeout(projectTimer);
      await dailyReport?.close();
      caretaker?.close();
      delivery?.close();
      timetable?.close();
      work.close();
      await updates.close();
      await watches.close();
      await assistant.close();
      await Promise.all([...hosts.values()].map(host => host.close()));
      db.close();
    },
  };
}
