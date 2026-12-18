// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { connectHost, fail, granted, liveRef, online } from "../shared/seszat.mjs";
import { available, createCatalog } from "./catalog.mjs";
import { createAssistant } from "./assistant.mjs";
import { createContactReader } from "./contact.mjs";
import { createConversations, memoryContext } from "./conversations.mjs";
import { readKataProject } from "./kata.mjs";
import { createLibrary } from "./library.mjs";
import { hasWork, listed, listThreads, loadThreads, markWork, ownsThread, sourceThread, threadShell } from "./lineage.mjs";
import { createMemory } from "./memory.mjs";
import { createFollowUps } from "./schedules.mjs";
import { parseCall } from "./tools.mjs";
import { workHosts } from "./work-hosts.mjs";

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

function isLocalHost(host) {
  const { hostname } = URL.parse(host.url) ?? {};
  return host.local === true || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function shellHasEarlierWork(row) {
  if (!row || row.archivedAt || row.deletedAt || row.forkedFrom) return true;
  if (row.latestRunCompletedAt) return true;
  if (row.latestVisibleMessage?.role === "assistant") return true;
  return !row.activeRunId && !!(row.latestVisibleMessage || row.latestUserMessageAt);
}

function hasEarlierWork(projection, historyCursor) {
  if (historyCursor) return true;
  const { thread, runs = [], messages = [] } = projection ?? {};
  if (!thread || thread.archivedAt || thread.deletedAt || thread.forkedFrom) return true;
  if (runs.some(r => r.completedAt || ["completed", "failed", "cancelled"].includes(r.status))) return true;
  if (messages.some(m => m.role === "assistant")) return true;
  if (messages.filter(m => m.role === "user").length > 1) return true;
  const activeRun = runs.some(r => ["preparing", "starting", "running", "waiting"].includes(r.status));
  return messages.length > 0 && !activeRun;
}

export function createHome(path, config, changed = () => {}, openHost = connectHost) {
  const { owner, homeEnvironmentId, feeds, quietHours, allowBackgroundInference } = config;
  if (!config.hosts?.some(h => h.environmentId === homeEnvironmentId) ||
      new Set(config.hosts.map(h => h.environmentId)).size !== config.hosts.length) {
    fail(400, "Configure one owner and a unique home host.");
  }
  const db = openHomeDatabase(path, config);
  let watches, assistant;
  const hostChanged = host => {
    if (host.environmentId === homeEnvironmentId) {
      assistant?.sync();
      watches?.sync();
    }
    changed();
  };
  const hosts = new Map(config.hosts.map(spec => [spec.environmentId, openHost(spec, hostChanged)]));
  const home = hosts.get(homeEnvironmentId);
  home.tetOnly = config.tetOnly === true;
  const work = workHosts(config.connectFile, home, changed, config.connectTet, (...args) => assistant?.people.sync(...args));
  const lib = createLibrary(db, ref => sourceThread(hosts, ref));
  // The local host checks this view on demand. A move changes access in the same transaction.
  db.exec(`
    CREATE VIEW IF NOT EXISTS seszat_personal_threads AS
      SELECT home AS environment_id, key->>'threadId' AS thread_id
      FROM tet_owner, lib_threads JOIN lib_spaces ON lib_spaces.id=lib_threads.spaceId
      WHERE owner='local:' || home AND key->>'source'='seszat' AND key->>'environmentId'=home
        AND spaceId='personal' AND archived=0 AND NOT EXISTS (SELECT 1 FROM lib_removed r WHERE r.key=lib_threads.key);
  `);
  const catalog = createCatalog(lib, hosts);
  const memory = createMemory({ lib, hosts, home });
  const conversation = createConversations(db, { lib, catalog, hosts, home, memory, changed });
  assistant = createAssistant(db, { home, lib, catalog, conversation, memory, work, config, changed, call, control });
  watches = createFollowUps(db, { host: home, feeds, quietHours, allowBackgroundInference, changed, background: assistant.background,
    allowed: async ({ spaceId, ref }) => {
      if (!lib.spaces().some(space => space.id === spaceId && !space.archived)) return false;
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
  let projectTimer;
  const projectSync = new AbortController();
  async function discoverProjects() {
    const { signal } = projectSync;
    const rows = await assistant.kata.projects(signal).catch(() => []);
    if (signal.aborted) return;
    if (lib.linkProjects(rows)) changed();
    projectTimer = setTimeout(discoverProjects, 60_000).unref();
  }
  const readContact = createContactReader({ home, lib, conversation });
  function requireWorker() {
    if (home.tetOnly) fail(403, "This computer serves Tet only. Choose a work host.");
  }
  const modified = result => { changed(); return result; };
  async function control(s, p, stop) {
    if (p.ref?.environmentId === homeEnvironmentId) {
      requireWorker();
      return conversation.control(s, p, stop);
    }
    if (p.ref?.source !== "seszat" || lib.spaceOf(p.ref) !== s) fail(403, "Work unavailable in this Space.");
    return modified(await work.call(p.ref.environmentId, stop ? "stop" : "steer",
      { space: s, threadId: p.ref.threadId, text: p.text, runId: p.runId, commandId: p.commandId }));
  }

  async function call(method, s, p, signal, ownerRequest = false) {
    signal.throwIfAborted();
    if (!granted(home)) fail(403, "Access to your home ended.");
    const spaces = lib.spaces();
    const space = available(spaces.find(row => row.id === s));
    if (method === "getGuidance" || method === "editGuidance") {
      if (!ownerRequest) fail(403, "Guidance access unavailable.");
      if (space.archived) fail(403, "Open an active Space to manage guidance.");
      if (p?.work && lib.spaceOf(p.work, { requireAssignment: true }) !== s) fail(403, "Work unavailable here.");
      if (method === "getGuidance" && p?.sharing === true) {
        const sharing = await work.sharing(s);
        signal.throwIfAborted();
        if (!sharing || !granted(home) || !lib.spaces().some(row => row.id === s && !row.archived))
          fail(503, "Reconnect to Fleet to share entries.");
        return { ...assistant.guidance(s), sharing };
      }
      return method === "getGuidance" ? assistant.guidance(s) : modified(assistant.guidance(s, p));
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
    const reminders = () => assistant.background.list(s).filter(row => row.kind === "reminder");
    switch (method) {
      case "identity": return { owner, homeEnvironmentId };
      case "projectTasks": {
        available(space.kataProject && !space.archived);
        const tasks = await assistant.kata.tasks(space, p.issue, signal).catch(error => {
          // A rejected integration token must not revoke the browser's Tet grant.
          if (error.status === 401) fail(502, "Kata needs sign-in.");
          throw error;
        });
        signal.throwIfAborted();
        available(granted(home) && lib.spaces().some(row => row.id === s && !row.archived && row.kataProject === space.kataProject));
        return tasks;
      }
      case "preparePost": case "postOutcome": {
        const { kind, commandId, targetEnvironmentId } = p;
        if (!["tet", "archive", "work"].includes(kind) || typeof commandId !== "string" ||
            !/^[\da-f-]{36}$/i.test(commandId)) fail(400, "Invalid send operation.");
        const prepare = method === "preparePost";
        if (prepare && space.archived) fail(409, "Restore this Space to make changes.");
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
        return { ...assistant.background.contactWork(), files: conversation.jobFiles(targetThreadId, eventIds) };
      }
      case "contact": case "contactFile": case "contactSearch": case "stopTet": return readContact(method, space, p, signal);
      case "catalog": {
        const refs = home.tetOnly ? [] : p.threads ?? [];
        const assignments = refs.length ? [] : lib.assignments();
        await loadThreads(hosts, refs);
        const projectSpaces = new Map(spaces.filter(row => row.kataProject && !row.archived).map(row => [row.kataProject, row.id]));
        if (projectSpaces.size) {
          let placed = false;
          for (const { environmentId, threadId } of refs) {
            const host = hosts.get(environmentId);
            if (!host?.ready || !granted(host) || !isLocalHost(host) || !host.client.locations?.read) continue;
            const ref = liveRef(environmentId, threadId);
            if (conversation.isContact(ref) || conversation.isWork(ref) || sourceThread(hosts, ref) !== ref) continue;
            if (lib.spaceOf(ref) !== "personal" || hasWork(host, threadId)) continue;
            const shell = threadShell(host, threadId);
            if (shellHasEarlierWork(shell)) {
              markWork(host, threadId);
              continue;
            }
            const attached = await host.client.locations.read(threadId).catch(() => null);
            signal.throwIfAborted();
            if (attached?.threadId !== threadId || !Array.isArray(attached.attachments)) continue;
            let match;
            for (const entry of attached.attachments) {
              if (entry?.attachment?.detachedAt || entry?.attachment?.threadId !== threadId) continue;
              const name = await readKataProject(entry.location?.cwd);
              signal.throwIfAborted();
              const target = name && projectSpaces.get(name);
              if (target) { match = { name, spaceId: target }; break; }
            }
            if (!match || !host.ready || !granted(host)) continue;
            const snapshot = await host.client.threads.getSnapshot(threadId, { bounded: true }).catch(() => null);
            signal.throwIfAborted();
            if (!snapshot) continue;
            if (hasEarlierWork(snapshot.projection, snapshot.historyCursor)) {
              markWork(host, threadId);
              continue;
            }
            if (!granted(home) || !host.ready || !granted(host) || lib.spaceOf(ref) !== "personal") continue;
            if (!lib.spaces().some(row => row.id === match.spaceId && !row.archived && row.kataProject === match.name)) continue;
            if (lib.place(ref, match.spaceId) === match.spaceId) placed = true;
          }
          if (placed) changed();
        }
        for (const { environmentId, threadId } of refs) {
          if (!hosts.has(environmentId)) continue;
          const ref = liveRef(environmentId, threadId);
          // Older local conversations were implicitly personal. Bind only roots seen by the home itself.
          const spaceId = lib.spaceOf(ref, { bindPersonal: environmentId === homeEnvironmentId &&
            owner === `local:${homeEnvironmentId}` && listed(home, threadId) });
          if (spaceId !== "personal") assignments.push({ ref, spaceId });
        }
        const history = lib.threads(s);
        const files = lib.items(s).map(({ id, spaceId, name, createdAt, kind, revisionId }) =>
          ({ id, spaceId, name, createdAt, kind, revisionId }));
        const contact = conversation.contact();
        let contactLastMessageAt;
        if (contact && home.ready && (home.tetOnly || config.connectTet)) {
          const threads = await listThreads(home);
          if (!granted(home) || !home.ready) fail(503, "Reconnect to Tet.");
          const thread = threads.find(row => row.id === contact.threadId);
          contactLastMessageAt = thread?.latestVisibleMessage?.updatedAt ?? thread?.latestUserAuthoredMessageAt;
        }
        const memoryRevisions = ownerRequest && contact
          ? Object.fromEntries(spaces.map(row => [row.id, assistant.memoryRevision(row.id)]))
          : undefined;
        return { owner, homeEnvironmentId, tetOnly: home.tetOnly, postCheckpoints: true, tetQuestions: true, spaces, assignments, history, files,
          contact, contactLastMessageAt, memoryRevisions, feeds: watches.feeds, available: home.ready };
      }
      case "reminders": return reminders();
      case "panel": {
        const [panel, local, helpers, remote] = await Promise.all([
          watches.panel(s), home.tetOnly ? { jobs: [] } : conversation.jobs(s, signal), watches.helpers.status(s), work.jobs(s, signal),
        ]);
        return { ...panel, reminders: reminders(), jobs: local.jobs.concat(remote.jobs), jobsPartial: local.partial || remote.partial,
          helpers, workHosts: work.list() };
      }
      case "history": return conversation.history(s, p);
      case "reference": {
        const { ref } = p;
        if (ref.source === "library") {
          const item = available(lib.versions(s, ref.threadId).find(row => row.revisionId === ref.messageId));
          return { spaceId: item.spaceId, ref };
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
      case "search": return memory.search(s, p.query, { thread: p.thread, visibleThreads: p.visibleThreads, signal });
      case "askMemory": return memoryContext(await memory.ask(s, p.question, { thread: p.thread, visibleThreads: p.visibleThreads, signal }));
      case "library": return catalog.library(s);
      case "openFile": return catalog.file(s, p.ref);
      case "openSaved": return catalog.document(s, p.id, p.versionId);
      case "createSpace": return modified(lib.createSpace(p));
      case "editSpace": return modified(lib.updateSpace(p.id, p));
      case "deleteSpace": return modified(lib.deleteSpace(p.id));
      case "readNotification": return watches.readNotification(p.id, s);
      case "pause": case "cancel": return watches[method](p.id, s);
      case "stopWork": return assistant.background.controlJob(s, p, true);
    }
    if (space.archived) fail(409, "Restore this Space to make changes.");
    switch (method) {
      case "changeReminder": {
        const { args } = parseCall("change_matter", { id: p.id, action: p.action, reminder: p.reminder });
        available(reminders().some(row => row.id === args.id));
        return assistant.background.manage(s, args.id, args.action, args.reminder, p.revision);
      }
      case "reserve": {
        // A browser may reserve a brand-new ID, never reassign an existing conversation.
        if (p.environmentId === homeEnvironmentId) requireWorker();
        online(hosts, p.environmentId);
        const ref = liveRef(p.environmentId, randomUUID());
        lib.assign(ref, s);
        return modified(ref);
      }
      case "saveFile": return modified(await catalog.saveFile(s, p));
      case "saveNote": return modified(await catalog.saveNote(s, p));
      case "undoSave": return modified(lib.undo(s, p.id, p.revisionId));
      case "moveSaved": return modified(catalog.moveSaved(s, p, true));
      case "move": case "previewMove": {
        if (method === "previewMove" && p.id !== undefined) return catalog.moveSaved(s, p, false);
        if (conversation.isContact(lib.continuation(p.ref) ?? p.ref) || p.ref.source === "tet") {
          fail(409, "A Tet conversation cannot be moved between Spaces.");
        }
        const plan = await catalog.move(s, p, method === "move");
        return method === "move" ? modified(plan) : plan;
      }
      case "watch": return watches.create({ spaceId: s, ref: p.ref, feedId: p.feedId,
        agreement: p.agreement, confirmed: p.confirmed });
      case "resume": return watches.resume(p.id, s);
      case "helper": return watches.helpers.enable(s, p.enabled);
      case "cancelQueuedTet": return readContact(method, space, p, signal);
      case "respondWork": {
        const ref = available(conversation.contact());
        available(home.ready && ref.threadId === p.targetThreadId);
        return modified(await assistant.background.respond(p, signal));
      }
      case "respondTet": return modified(await readContact(method, space, p, signal));
      case "contactMemory": {
        const ref = available(conversation.contact());
        if (!ownerRequest || ref.threadId !== p.targetThreadId) fail(403, "Use your own Tet conversation.");
        const generation = home.generation;
        const { projection: { thread } } = await home.client.threads.getSnapshot(ref.threadId, { bounded: true });
        signal.throwIfAborted();
        if (!granted(home) || !home.ready || home.generation !== generation || thread.id !== ref.threadId || !ownsThread(home, thread) ||
            thread.archivedAt || thread.deletedAt || conversation.contact()?.threadId !== ref.threadId ||
            !lib.spaces().some(row => row.id === s && !row.archived)) fail(403, "Conversation unavailable.");
        return assistant.contactMemory(s, p.undoRevision);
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
        const result = await work.call(p.targetEnvironmentId, "start", {
          space: s, text: p.text, files: p.files, commandId: p.commandId, requireResult: p.requireResult === true,
        });
        if (result.ref.threadId !== reserved.ref.threadId || result.messageId !== reserved.messageId) fail(409, "Work changed.");
        return modified(result);
      }
      case "steerWork": return assistant.background.controlJob(s, p, false);
      default: fail(400, "Unknown home request.");
    }
  }

  return {
    db, call, start() {
      assistant.sync();
      watches.start();
      if (assistant.kata) void discoverProjects();
    },
    async close() {
      projectSync.abort();
      clearTimeout(projectTimer);
      work.close();
      await watches.close();
      await assistant.close();
      await Promise.all([...hosts.values()].map(host => host.close()));
      db.close();
    },
  };
}
