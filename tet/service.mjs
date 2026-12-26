// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { busy, connectHost, fail, granted, liveRef, online } from "../shared/seszat.mjs";
import { reconcileHandoffs, storageRoute } from "../shared/transport.mjs";
import { chunkSize } from "../client/space-download.mjs";
import { addonState } from "./addon-state.mjs";
import { available, createCatalog } from "./catalog.mjs";
import { awaitsPerson } from "./task-board.mjs";
import { spaceStatus } from "./space-status.mjs";
import { createCaretaker } from "./caretaker.mjs";
import { createBackup } from "./backup.mjs";
import { createAssistant } from "./assistant.mjs";
import { createDynamicHelpers } from "./dynamic-helpers.mjs";
import { createContactReader } from "./contact.mjs";
import { createConversations, memoryContext } from "./conversations.mjs";
import { watchRepositories } from "../connect/thread-repositories.mjs";
import { parallel } from "../shared/parallel.mjs";
import { heldProjects } from "../shared/spaces.mjs";
import { createLibrary, documentType, MAX_DESCRIPTION, OWNER, projectDocument, sees } from "./library.mjs";
import { listed, listThreads, loadThreads, ownsThread, sourceThread } from "./lineage.mjs";
import { createEmbeddings } from "./embeddings.mjs";
import { createMemory } from "./memory.mjs";
import { createFollowUps } from "./schedules.mjs";
import { tetNotifier } from "./notifier.mjs";
import { followPresence } from "./presence.mjs";
import { createTetModel } from "./model.mjs";
import { createQuietHours } from "./quiet-hours.mjs";
import { proxyTasksRpc } from "./tasks.mjs";
import { filterAgentEntries } from "../shared/agent-files.mjs";
import { parseCall } from "./tools.mjs";
import { createUsage } from "./usage.mjs";
import { createUpdateMonitor } from "./updates.mjs";
import { isQuietTime } from "./watch-guidance.mjs";
import { workHosts } from "./work-hosts.mjs";

const imported = ref => ["chatgpt", "backup"].includes(ref?.source);

// A home serves one person. The database, SDK credentials and schedules never
// change owners when another browser signs in.
function openHomeDatabase(path, { owner, homeEnvironmentId }) {
  if (!owner || !homeEnvironmentId) fail(400, "Configure one owner and a home host.");
  const db = new DatabaseSync(path);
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
  const { owner, homeEnvironmentId, feeds } = config;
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
    changed();
  };
  const hosts = new Map(config.hosts.map(spec => [spec.environmentId, connectHost(spec, hostChanged)]));
  const home = hosts.get(homeEnvironmentId);
  home.tetOnly = config.tetOnly === true;
  home.model = createTetModel(db, home);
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
  let lib, embeddings, backup;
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
        if (changedAny) {
          changed();
          void embeddings?.sync?.();
        }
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
        await work.storage.ensureSpace(binding.storageHostId, {
          id: sp.id, name: sp.name, folderName: sp.folderName, storageRootId: binding.storageRootId,
        }, { exclusive: false });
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
      } else if (event.type === "offline" || event.type === "revoked") {
        if (event.hostId === config.backup?.storageHostId) backup?.interrupt();
      } else if (event.type === "hint") {
        scheduleStorageSync(event.hostId, { reconcile: false });
      }
    },
    undefined,
    {
      readers, db, observeHandoffs,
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
  const storageDir = config.storageDir ?? (path !== ":memory:" ? dirname(path) : null);
  lib = createLibrary(db, sourceThread.bind(null, readers), storageDir ? {
    storage: {
      tetDir: storageDir,
      localHostId: homeEnvironmentId,
      roots: config.storageRoots,
      backupRoots: config.backupRoots,
      remoteHosts: work.storage,
      onChange: changed,
    },
  } : undefined);
  // The local host checks this view on demand, so a move counts at once. The switches between Spaces limit what
  // agents find. The owner's Rules & Skills reach their work in every Space, also an archived one.
  const personalThreadsView = `CREATE VIEW seszat_personal_threads AS
      SELECT home AS environment_id, key->>'threadId' AS thread_id
      FROM tet_owner, lib_threads JOIN lib_spaces ON lib_spaces.id=lib_threads.spaceId
      WHERE owner='local:' || home AND key->>'source'='seszat' AND key->>'environmentId'=home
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
  const catalog = createCatalog(lib, hosts, readers, ref => assistant.background.spaceOfThread(ref));
  embeddings = createEmbeddings(db, { lib, hosts: readers, home, config, directory: dirname(path),
    contact: () => conversation.contact() });
  const memory = createMemory({ db, contact: () => conversation.contact(), lib, hosts: readers, home, embeddings });
  const conversation = createConversations(db, { lib, catalog, hosts, home, memory, changed });
  const helpers = createDynamicHelpers(db, { home, lib, projectDocumentOp, changed });
  assistant = createAssistant(db, { home, hosts, readers, lib, helpers, catalog, conversation, memory, work, config, quietHours, setQuietHours, changed, call, control, tasks, homeDir: config.homeDir ?? dirname(path) });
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
  backup = config.backup && createBackup(dirname(path), config.backup, { hosts, work, lib, conversation, changed });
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
  function requireWorker() {
    if (home.tetOnly) fail(403, "This computer serves Tet only. Choose a work host.");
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

  const projectsIn = s => heldProjects(lib.spaces(), s);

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
            .map(({ name, revisionId }) => ({ name, revisionId }))
            .sort((a, b) => Number(b.name === "decisions.md") - Number(a.name === "decisions.md")
              || a.name.localeCompare(b.name));
        }
        const name = args.name;
        const mime = typeof name === "string" && name.trim() && !name.includes("\0") ? documentType(name) : null;
        if (!mime) fail(400, "Invalid library input");
        const binary = !mime.startsWith("text/");
        if (op === "read") {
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
          if (binary) return { name, revisionId: result.revisionId, mime, base64: result.base64 };
          const text = result.text ?? (typeof result.base64 === "string" ? Buffer.from(result.base64, "base64").toString("utf8") : "");
          return { name, revisionId: result.revisionId, text };
        }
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
          return modified({ name, revisionId: written.revisionId });
        }
        fail(400, "Unknown document tool.");
      }
    }
    const documents = lib.documents(sp.id);
    if (op === "list") return documents.list();
    if (op === "read") return documents.read(args.name, args.revisionId);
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
    const { text, files, runId, commandId, lookup, report, known, settled } = p;
    return modified(await work.call(p.ref.environmentId, action,
      { space: s, threadId: p.ref.threadId, text, files, runId, commandId, lookup, report, known, settled }, signal));
  }

  caretaker = assistant.kata && createCaretaker(db, {
    kata: assistant.kata, readers, projectsIn, changed, result: (s, job, signal) => assistant.jobResult(s, job, signal, { inputsOnly: true }), taskHost: () => work.taskHost(), now: config.now,
    spaces: () => granted(home) ? lib.spaces().filter(row => !row.archived && !row.kataProject) : [],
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

  addons = addonState({ home, readers, lib,
    label(rows) {
      assistant.background.labelHelpers(rows, () => true);
      caretaker?.hide(rows);
    },
    tet: () => ({ ...presence.value, job: assistant.background.workingTopic(seenFromPersonal), unread: watches.unreadEvents().length,
      // A helper's question and an action to approve wait on Tet's own cards, not in a thread of the list.
      waiting: presence.value?.waiting || assistant.background.waitingJobs().length > 0 ||
        assistant.integrationActions(() => true).some(row => row.status === "pending") }),
    quiet: () => isQuietTime(quietHours, (config.now ?? Date.now)()) });

  // The Space of the calling conversation, or of its parent for a subagent. Archiving it changes nothing here.
  function agentSpace(environmentId, threadId, parentThreadId) {
    const assigned = id => typeof environmentId === "string" && environmentId && typeof id === "string" && id
      ? lib.spaceOf(liveRef(environmentId, id), { requireAssignment: true }) : null;
    const id = assigned(threadId) ?? (threadId ? assigned(parentThreadId) : null) ?? "personal";
    return lib.spaces().find(row => row.id === id) ?? { id, seesOthers: false, visibleToOthers: false };
  }
  // A subagent asks within seconds of its start. Until its parent is known it would pass for a conversation in Personal.
  async function meetThread({ environmentId, threadId }) {
    if (typeof environmentId !== "string" || !environmentId || typeof threadId !== "string" || !threadId) return;
    const ref = liveRef(environmentId, threadId);
    if (!lib.spaceOf(ref, { requireAssignment: true })) await loadThreads(readers, [ref]).catch(() => {});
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

  function resolveAgentSpaces(environmentId, threadId, spaceQuery, { parentThreadId = null } = {}) {
    const caller = agentSpace(environmentId, threadId, parentThreadId);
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
        spaces: lib.spaces().filter(row => (!row.archived || row.id === caller.id) && agentSees(caller)(row)).map(bindingOf),
      };
    }
    const match = findAgentSpace(caller, spaceQuery);
    return { callerSpaceId: caller.id, space: bindingOf(match), spaceRow: match };
  }

  // A project names the Space that holds it.
  const describeSpace = ({ id, name, description, kataProject, archived, parentId }) =>
    ({ id, name, description, archived, ...(kataProject && { project: kataProject }), ...(parentId && { space: lib.space(parentId).name }),
      ...(caretaker && !kataProject && !parentId && !archived && (({ mode, threads }) => ({ caretaker: mode, caretakerThreads: threads }))(caretaker.read({ id }))) });

  async function listAgentSpaces(caller, { includeArchived = false }, signal) {
    const rows = lib.spaces().filter(row => (includeArchived || !row.archived || row.id === caller.id) && agentSees(caller)(row));
    const projects = new Set(rows.filter(row => row.kataProject).map(row => row.id));
    const overview = projects.size ? await assistant.kata.overview(projects, signal).catch(() => null) : new Map();
    signal.throwIfAborted();
    return { currentSpaceId: caller.id, ...(!overview && { tasksUnavailable: true }),
      spaces: rows.map(row => ({ ...describeSpace(row), ...overview?.get(row.id) })) };
  }

  // Without a name it is the Space of the conversation that asks. A project answers for itself.
  async function agentSpaceStatus(caller, { space: query, offset = 0 }, signal) {
    if (!Number.isSafeInteger(offset) || offset < 0) fail(400, "Invalid task offset.");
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
    signal.throwIfAborted();
    const assignments = rows.flat().filter(({ ref, thread }) => !thread.settledAt && !thread.archivedAt && sourceThread(readers, ref) === ref && lib.spaceOf(ref) === holder);
    assistant.background.labelHelpers(assignments, id => id === holder);
    caretaker?.hide(assignments);
    // Tet's helpers are its own business, and what the caretaker's threads achieved is on the tasks.
    const threads = assignments.filter(row => !row.hiddenHelper || (row.hiddenHelper === "caretaker" && busy(row.thread)))
      .sort((a, b) => Date.parse(b.thread.updatedAt) - Date.parse(a.thread.updatedAt)).map(({ thread, hiddenHelper }) => ({ threadId: thread.id, title: thread.title,
      status: thread.pendingRuntimeRequest ? "asks the person" : busy(thread) ? "running" : "ended its turn", ...(hiddenHelper && { caretaker: true }) }));
    const setting = caretaker && !row.kataProject && !row.archived && projects.length ? caretaker.read(row) : undefined;
    return { space: row.name, ...spaceStatus({ projects, board, threads, away, offset, now: (config.now ?? Date.now)(),
      caretaker: setting && { mode: setting.mode, threads: setting.threads, rest: setting.rest, ...(setting.host === false && { cannotStart: true }),
        work: setting.work.map(({ reason, tasks }) => ({ reason, tasks: tasks.map(task => task.title) })) } }) };
  }

  async function editAgentSpace(caller, { space: query, name, description, archived, moveTo, caretaker: mode, caretakerThreads: threads }, signal) {
    if (name !== undefined && (typeof name !== "string" || !name.trim())) fail(400, "Enter a Space name.");
    if (description !== undefined && (typeof description !== "string" || description.trim().length > MAX_DESCRIPTION)) {
      fail(400, `Keep the description under ${MAX_DESCRIPTION} characters.`);
    }
    if (archived !== undefined && typeof archived !== "boolean") fail(400, "Set archived to true or false.");
    name = name?.trim();
    const row = query === null ? null : findAgentSpace(caller, query);
    const isProject = !!(row?.kataProject || row?.parentId);
    if (moveTo !== undefined && !isProject) fail(400, "Only a project can move into a Space.");
    const parentId = moveTo === undefined ? undefined : findAgentSpace(caller, moveTo, other => !other.kataProject && !other.parentId).id;
    // A project may share its name with a Space, such as the project nostreka in the Space Nostreka.
    if (name && lib.spaces().some(other => other.id !== row?.id && !!(other.kataProject || other.parentId) === isProject && agentSees(caller)(other) &&
        other.name.toLowerCase() === name.toLowerCase())) {
      fail(409, "A Space with this name already exists. It may be archived.");
    }
    if (!row) {
      if (!name || archived || mode || threads) fail(400, "A new Space needs a name and starts active, without a caretaker.");
      return describeSpace(await createSpace({ name, description }));
    }
    if ([name, description, archived, moveTo, mode, threads].every(value => value === undefined)) fail(400, "Nothing to change.");
    if (mode !== undefined || threads !== undefined) {
      if (!caretaker || isProject || archived || (row.archived && archived !== false)) fail(400, "Only an active Space with projects has a caretaker.");
      caretaker.set(row, { mode, threads });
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
    if (op === "stat") return sf.stat(row, p.path);
    if (op === "read") {
      return sf.read(row, p.path, { allowHydrate: true, asBase64: p.asBase64 === true, maxBytes: 10 * 1024 * 1024 });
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

  async function call(method, s, p, signal, ownerRequest = false) {
    signal.throwIfAborted();
    if (!granted(home)) fail(403, "Access to your home ended.");
    const spaces = lib.spaces();
    let space = available(spaces.find(row => row.id === s));
    if (space.parentId && THREAD_METHODS.has(method)) {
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
      "getGuidance", "editGuidance", "syncSnapshot", "agentEditGuidance", "tasksProxy", "spaceFilesResolve", "spaceFilesHomeOp",
      "integrationsFind", "integrationsCall", "integrationsTransfer", "agentListSpaces", "agentSpaceStatus", "agentEditSpace", "agentMoveToSpace", "agentReadModelPolicy", "agentEditModelPolicy", "placeThread", "addonState", "undoGuidance", "resolveGuidanceProposal",
      "importRepoSource", "removeRepoSource", "listGitSources", "attachGitSource", "updateGitSourceScope", "refreshGitSource", "detachGitSource",
    ].includes(method)) {
      if (!ownerRequest) fail(403, "Guidance access unavailable.");
      if (/^(integrations|spaceFiles|agent\w+Space)/.test(method)) {
        await meetThread(p);
        signal.throwIfAborted();
      }
      if (p?.work && lib.spaceOf(p.work, { requireAssignment: true }) !== s) fail(403, "Work unavailable here.");
      if (method === "syncSnapshot") return assistant.syncSnapshot(s, p);
      if (method === "tasksProxy") {
        if (s !== "personal") fail(403, "Tasks bridge requires the Personal sync scope.");
        return proxyTasksRpc(p, tasks, {
          signal,
          onProjectMutation: () => {
            if (assistant.kata && !projectSync.signal.aborted) void discoverProjects();
          },
        });
      }
      if (method === "spaceFilesResolve") {
        if (s !== "personal") fail(403, "Space files bridge requires the Personal sync scope.");
        const res = resolveAgentSpaces(p.environmentId, p.threadId, p.space, { parentThreadId: p.parentThreadId });
        return res.space ? { callerSpaceId: res.callerSpaceId, space: res.space } : res;
      }
      if (method === "spaceFilesHomeOp") {
        if (s !== "personal") fail(403, "Space files bridge requires the Personal sync scope.");
        return runAgentHomeSpaceOp(p);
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
      if (method === "agentReadModelPolicy" || method === "agentEditModelPolicy") {
        if (s !== "personal") fail(403, "Model policy requires the Personal sync scope.");
        if (!home.ready) fail(503, "Tet is offline.");
        return method === "agentReadModelPolicy" ? assistant.modelPolicy(signal) : assistant.updateModelRouting(p, signal);
      }
      // Tet asks from its own Space. A host's request names the calling conversation, resolved as for its files.
      if (["agentListSpaces", "agentSpaceStatus", "agentEditSpace", "agentMoveToSpace"].includes(method)) {
        if (p.environmentId !== undefined) {
          if (s !== "personal") fail(403, "Spaces bridge requires the Personal sync scope.");
          if (typeof p.threadId !== "string" || !p.threadId) fail(400, "Spaces need the calling conversation.");
        }
        const caller = p.environmentId === undefined ? space : agentSpace(p.environmentId, p.threadId, p.parentThreadId);
        if (method === "agentSpaceStatus") return agentSpaceStatus(caller, p, signal);
        if (method === "agentMoveToSpace") return agentMove(caller, p, signal);
        return method === "agentListSpaces" ? listAgentSpaces(caller, p, signal) : modified(await editAgentSpace(caller, p, signal));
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
      if (method === "undoGuidance") return modified(assistant.undoGuidance(s, p?.expectedRevision));
      if (method === "resolveGuidanceProposal") {
        const context = checkedGuidanceContext(lib, s, conversation.contact(), p?.workPreview);
        return modified(assistant.resolveGuidanceProposal(s, p?.proposalId, p?.approve === true, context));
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
        return { ...assistant.guidance(s, undefined, p?.context), sharing };
      }
      return method === "getGuidance"
        ? assistant.guidance(s, undefined, p?.context)
        : modified(assistant.guidance(s, p, p?.context));
    }
    if (method === "contactReference") return readContact(method, space, p, signal);
    if (method === "reference" && p.ref?.source === "seszat" && !conversation.isContact(p.ref)) {
      // Old links retain the original environment even after a contact is archived.
      const { environmentId, threadId } = p.ref;
      if (lib.spaceOf({ source: "tet", environmentId, threadId }) === "personal") {
        const host = hosts.get(environmentId);
        if (!host || (home.tetOnly && host === home) ||
            !(await listThreads(online(hosts, environmentId))).some(t => t.id === threadId && !t.deletedAt)) {
          return readContact("contactReference", space, p, signal);
        }
      }
    }
    if (home.tetOnly) {
      const current = conversation.contact();
      for (const ref of [p.ref, p.thread, p.statement, p.origin]) {
        if (ref?.source === "seszat" && ref.environmentId === homeEnvironmentId &&
            (!current || ref.threadId !== current.threadId)) fail(403, "Only Tet is available on this home.");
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
      case "tetModel": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        const settings = await home.model.settings(p);
        return p.usageDays === undefined ? settings :
          { ...settings, usage: await home.usage.view(p.usageDays, conversation.contact()?.threadId) };
      }
      case "identity": return { owner, homeEnvironmentId };
      case "projectDocuments": {
        return projectDocumentOp(space, p.name === undefined ? "list" : "read", p, signal);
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
      case "spaceFilesList": return requireSpaceFiles().list(space, p.path);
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
        const { stage, paused, go } = resolved.state;
        return {
          spaceId: project.id,
          issue: resolved.issue,
          title: visible ? resolved.title : undefined,
          ...(visible && { stage, ...(paused && { paused }), ...(go && { go }) }),
        };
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
        return { ...result, ...(result.projects && { projects: result.projects.filter(row => current.has(row.id)) }),
          tasks: result.tasks.filter(row => current.has(row.project)) };
      }
      // Who sees to the tasks of a Space when nobody asks: nobody, or the caretaker, which can also choose what comes next.
      case "caretaker": {
        available(caretaker && !space.kataProject && !space.archived);
        if (p.mode !== undefined || p.threads !== undefined) caretaker.set(space, p);
        return caretaker.read(space);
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
        return tasksResult;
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
        if (kind !== "tet") requireWorker();
        return prepare ? conversation.prepare(s, p) : conversation.outcome(s, p, signal);
      }
      case "contactWork": {
        const { targetThreadId, eventIds } = p;
        const ref = available(conversation.contact());
        available(home.ready && ref.threadId === targetThreadId && Array.isArray(eventIds));
        const work = assistant.background.contactWork(visibleMatter);
        // Resolve files only for results the home made visible, never for a client-supplied matter ID.
        const legacy = eventIds.filter(id => typeof id === "string" && !id.startsWith("matter/"));
        const results = work.matters.flatMap(m => [m, ...(m.replies ?? [])]).filter(item => item.result);
        const files = Map.groupBy(conversation.jobFiles(targetThreadId, results.map(item => item.result)), f => f.eventId);
        for (const item of results) item.files = files.get(item.result) ?? [];
        return { ...work, files: conversation.jobFiles(targetThreadId, legacy, s) };
      }
      case "contact": case "contactFile": case "contactSearch": case "stopTet": return readContact(method, space, p, signal);
      case "finishHandoff": {
        if (!ownerRequest) fail(403, "Use your own Tet home.");
        return lib.finishHandoff(p) ? modified(true) : false;
      }
      case "catalog": {
        const handoffs = ownerRequest ? lib.handoffs() : undefined;
        const refs = home.tetOnly ? [] : p.threads ?? [];
        const assignments = refs.length ? [] : lib.assignments();
        await loadThreads(hosts, refs);
        for (const { environmentId, threadId } of refs) {
          const ref = liveRef(environmentId, threadId);
          if (!hosts.has(environmentId)) {
            // A computer reached through Connect. Without an assignment its thread is in Personal.
            const spaceId = lib.spaceOf(ref, { requireAssignment: true });
            if (spaceId) assignments.push({ ref, spaceId });
            continue;
          }
          // Older local conversations were implicitly personal. Bind only roots seen by the home itself.
          const spaceId = lib.spaceOf(ref, { bindPersonal: environmentId === homeEnvironmentId &&
            owner === `local:${homeEnvironmentId}` && listed(home, threadId) });
          if (spaceId !== "personal" || lib.spaceOf(ref, { requireAssignment: true }) === "personal")
            assignments.push({ ref, spaceId });
        }
        assistant.background.labelHelpers(assignments, visibleMatter);
        caretaker?.hide(assignments);
        const history = lib.threads(ownerRequest ? OWNER : s);
        const files = lib.items(ownerRequest ? OWNER : s).map(({ id, spaceId, name, createdAt, kind, revisionId }) =>
          ({ id, spaceId, name, createdAt, kind, revisionId }));
        let contact = conversation.contact();
        let contactLastMessageAt, contactWaiting;
        if (contact && home.ready && (home.tetOnly || config.connectTet || !conversation.hasPost(contact.threadId))) {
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
        return { owner, homeEnvironmentId, tetOnly: home.tetOnly, postCheckpoints: true, tetQuestions: true, continuationsFollow: true, spaces, handoffs, assignments, history, files,
          defaultStorageHostId: lib.spaceFiles?.getDefaultBinding().storageHostId,
          canManageStorage: ownerRequest, guidanceSync: ownerRequest && work.syncOptions()
            ? { ...work.syncOptions(), synced: assistant.hostSyncs() } : undefined,
          routingHostVersion: ownerRequest ? work.routingHostVersion : undefined,
          waitingJobs, taskLinks: links?.flatMap(projectTask(id => spaces.find(row => row.id === id).visibleToOthers)),
          decisions: waiting.flatMap(projectTask(named)),
          // Tells a client that taskBoard, changeTasks and answerTask are here, without reading a whole board to find out.
          taskBoard: !!assistant.kata,
          caretaker: !!caretaker,
          decisionsPartial: decisions?.partial, integrationActions: assistant.integrationActions(ownerRequest ? named : visibleMatter),
          entrusted: assistant.background.allEntrusted(ownerRequest ? named : visibleMatter),
          integrationSignIns: ownerRequest ? assistant.integrationSignIns(named) : undefined,
          contact, contactLastMessageAt, contactWaiting,
          notices: p.notices === true ? notifier.notices() : undefined,
          contactPresence: { ...presence.value, job: assistant.background.workingTopic(visibleMatter) },
          pageRevision: ownerRequest ? assistant.pages.update : undefined,
          unreadEvents: watches.unreadEvents(), memoryRevisions, feeds: watches.feeds, available: home.ready };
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
          helpers: ownerRequest ? releaseHelpers.concat(helpers.list(s)) : releaseHelpers, workHosts: work.list() };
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
          const item = available(lib.versions(s, ref.threadId).find(row => row.revisionId === ref.messageId));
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
      case "similarThreads": return { refs: await memory.similar(ownerRequest && p.everywhere === true ? OWNER : s, p.query, signal) };
      case "askMemory": return memoryContext(await memory.ask(s, p.question, { thread: p.thread, visibleThreads: p.visibleThreads, signal }));
      case "library": return catalog.library(s);
      case "openFile": return catalog.file(s, p.ref);
      case "openSaved": return catalog.document(s, p.id, p.versionId);
      case "createSpace": return modified(await createSpace(p));
      case "editSpace": return modified(lib.updateSpace(p.id, p));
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
        if (remoteBinding && (out === true || out?.outcome === "deleted")) {
          void work.storage.call(remoteBinding.storageHostId, client => client.cleanupSpace({
            id: sp.id, name: sp.name, folderName: sp.folderName, storageRootId: remoteBinding.storageRootId,
          })).catch(() => {});
        }
        return out?.outcome === "changed" ? out : modified(out);
      }
      case "readNotification": return watches.readNotification(p.id, s);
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
        if (p.environmentId === homeEnvironmentId) requireWorker();
        if (typeof p.environmentId !== "string" || !p.environmentId || p.environmentId.length > 256)
          fail(400, "Invalid destination.");
        // Connect has its own work channel. Only the owner may reserve a fresh ID there.
        if (!ownerRequest || hosts.has(p.environmentId)) online(hosts, p.environmentId);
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
        lib.assign(ref, s);
        return modified(ref);
      }
      case "saveFile": return modified(await catalog.saveFile(s, p));
      case "saveNote": return modified(await catalog.saveNote(s, p));
      case "undoSave": return modified(lib.undo(s, p.id, p.revisionId));
      case "spaceFilesWrite":
        return modified(await requireSpaceFiles().write(space, p.path, {
          text: p.text,
          base64: p.base64,
          baseRevisionId: p.baseRevisionId ?? null,
        }));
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
          const { entries, preview, revision, writes, proposals } = assistant.contactMemory(s, undefined, {
            ...context, messageIds: p.messageIds, workPreview: p.workPreview,
          });
          return { entries, preview, revision, ...(context && { writes, proposals }) };
        }
        const generation = home.generation;
        const { projection: { thread } } = await home.client.threads.getSnapshot(ref.threadId, { bounded: true });
        signal.throwIfAborted();
        if (!granted(home) || !home.ready || home.generation !== generation || thread.id !== ref.threadId || !ownsThread(home, thread) ||
            thread.archivedAt || thread.deletedAt || conversation.contact()?.threadId !== ref.threadId ||
            !lib.spaces().some(row => row.id === s)) fail(403, "Conversation unavailable.");
        return assistant.contactMemory(s, p.undoRevision, {
          ...checkedGuidanceContext(lib, s, ref, p.workPreview), messageIds: p.messageIds, workPreview: p.workPreview,
        });
      }
      case "sendTet":
        return conversation.submit(s, "tet", p, signal, assistant, ownerRequest);
      case "continueArchive":
        requireWorker();
        return conversation.submit(s, "archive", p, signal);
      case "startWork": {
        if (p.targetEnvironmentId == null || p.targetEnvironmentId === homeEnvironmentId) {
          requireWorker();
          return conversation.submit(s, "work", p, signal);
        }
        // Bind the worker's reserved ID before its first turn can ask for private context.
        const reserved = await work.call(p.targetEnvironmentId, "prepare", { space: s, commandId: p.commandId });
        signal.throwIfAborted();
        lib.assign(reserved.ref, s);
        p.onReserved?.(reserved.ref);
        const result = await work.call(p.targetEnvironmentId, "start", {
          space: s, text: p.text, files: p.files, commandId: p.commandId, requireResult: p.requireResult === true,
          ...(p.consultation && { consultation: true }), ...(p.title && { title: p.title }),
        });
        if (result.ref.threadId !== reserved.ref.threadId || result.messageId !== reserved.messageId) fail(409, "Work changed.");
        return modified(result);
      }
      case "steerWork": return assistant.background.write(s, p, undefined, signal);
      default: fail(400, "Unknown home request.");
    }
  }

  return {
    db, call,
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
      if (tool === "write_document") return projectDocumentOp(project, "write", args, signal);
      fail(400, "Unknown document tool.");
    },
    refreshProjects() {
      if (assistant.kata && !projectSync.signal.aborted) void discoverProjects();
    },
    start() {
      lib.spaceFiles?.startWatching(lib.allSpaces());
      void backup?.start();
      void embeddings.sync();
      assistant.sync();
      void updates.flush();
      watches.start();
      notifier.start();
      presence.sync();
      if (assistant.kata) void discoverProjects();
      void caretaker?.check();
      // A home on the same computer as the work sees the repositories itself.
      if (assistant.kata && !home.tetOnly) void watchRepositories(home, (threadId, repositories) =>
        placeThread({ environmentId: homeEnvironmentId, threadId, repositories }, projectSync.signal), { signal: projectSync.signal }).catch(() => {});
    },
    async close() {
      notifier?.close();
      presence.close();
      addons.stop();
      await backup?.close();
      lib.spaceFiles?.close();
      await embeddings.close();
      projectSync.abort();
      clearTimeout(projectTimer);
      caretaker?.close();
      work.close();
      await updates.close();
      await watches.close();
      await assistant.close();
      await Promise.all([...hosts.values()].map(host => host.close()));
      db.close();
    },
  };
}
