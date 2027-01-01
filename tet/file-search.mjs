// SPDX-License-Identifier: MPL-2.0
import { catalogRef, imageLabels } from "../shared/file-ref.mjs";
import { parallel } from "../shared/parallel.mjs";
import { fail, granted, liveRef } from "../shared/seszat.mjs";
import { listed, loadThreads, ownsThread, sourceThread } from "./lineage.mjs";
import { readablePost } from "./memory.mjs";
import { folderKey } from "./document-text.mjs";
import { kindOf } from "./file-text.mjs";
import { searchFolders } from "./file-search-folders.mjs";
import { archiveAttachment } from "./history-ids.mjs";

const fold = text => text.normalize("NFC").toLowerCase();
const address = ({ source, environmentId, threadId, messageId }) => ({ source, environmentId, threadId, messageId });
const same = (a, b) => a.source === b.source && a.environmentId === b.environmentId && a.threadId === b.threadId;
const excerpt = (text, query) => {
  const start = Math.max(0, fold(text).indexOf(query) - 60);
  return text.slice(start, start + query.length + 140);
};

function archivedMessage(lib, reader, ref) {
  if (lib.lookupOff(ref) || (ref.source === "tet" && lib.lookupOff(null))) return;
  if (!lib.canRead(reader, ref) || !lib.canReadRestored(reader, ref)) return;
  const message = lib.open(reader, ref, { before: 0, after: 0 })?.messages[0];
  if (message?.files.some(file => file.id === ref.fileId)) return message;
}

// Only the message that actually carried this attachment can explain a match.
// Search candidates never supply display text or authority.
async function messageMatches({ lib, readers, sql, contact }, sources, { reader, visible }, query, threadFilter, signal, miss) {
  const found = new Map();
  const allowed = ref => {
    const root = sourceThread(readers, address(ref));
    return root && visible(ref) && !lib.lookupOff(ref) && !lib.lookupOff(root) &&
      !(contact(ref) && lib.lookupOff(null)) && lib.canRead(reader, ref.messageId ? ref : address(ref));
  };
  const live = sources.filter(row => row.source === "seszat" && visible(row));
  await loadThreads(readers, live).catch(() => {});
  for (const ref of sources) {
    if (!query || ref.source === "seszat" || !visible(ref)) continue;
    const message = archivedMessage(lib, reader, ref);
    if (!message?.text || !fold(message.text).includes(query)) continue;
    const current = () => archivedMessage(lib, reader, ref)?.text === message.text;
    found.set(ref, { ref: address(ref), text: imageLabels(message.text), current });
  }
  await parallel([...Map.groupBy(live, row => row.environmentId)], 4, async ([environmentId, rows]) => {
    const host = readers.get(environmentId);
    if (!granted(host)) return;
    if (!host.ready) {
      for (const row of rows) if (visible(row) && lib.canRead(reader, address(row)) && !lib.lookupOff(row)) miss(row);
      return;
    }
    const { client, config, auth } = host;
    const valid = ref => readers.get(environmentId) === host && host.client === client && host.config === config &&
      host.auth === auth && listed(host, ref.threadId) && allowed(ref);
    const threads = Map.groupBy(rows.filter(valid), row => row.threadId);
    if (query) for (const group of threads.values()) for (const row of group) if (!row.fileId) miss(row);
    if (!threads.size) return;
    const include = config?.environment?.capabilities?.questionAnswerSearch ? { includeQuestionAnswers: true } : {};
    try {
      const matches = [];
      if (query) {
        const page = query.length >= 2 && config?.environment?.capabilities?.scopedThreadSearch &&
          await client.threads.search({ query, threadIds: [...threads.keys()], limit: 50, ...include }).catch(() => null);
        if (!page || page.matches.length >= 50) for (const group of threads.values()) group.forEach(miss);
        if (page) matches.push(...page.matches);
      }
      // Tet replies inherit the initiating post's Space. Resolve saved replies even
      // when browsing or matching only the filename, without searching by message text.
      if (threadFilter && contact(threadFilter)) {
        const seen = new Set(matches.map(row => row.messageId));
        for (const row of threads.get(threadFilter.threadId) ?? []) {
          if (!row.messageId || seen.has(row.messageId) || readablePost(sql, reader, row.threadId)(row.messageId)) continue;
          matches.push(row);
          seen.add(row.messageId);
        }
      }
      await parallel(matches, 4, async ({ threadId, messageId }) => {
        signal.throwIfAborted();
        const ref = { ...liveRef(environmentId, threadId), messageId };
        if (!threads.has(threadId) || !messageId || !valid(ref)) return;
        const tet = contact(ref);
        const context = await client.threads.readMessageContext({
          threadId, messageId, before: tet ? 10 : 0, after: 0, ...include,
        }).catch(error => {
          if (error.status !== 404) threads.get(threadId).forEach(miss);
        });
        if (!context) return;
        const { thread, target, before = [] } = context;
        if (thread.id !== threadId || thread.deletedAt || !ownsThread(host, thread) || target.messageId !== messageId ||
            target.streaming) return;
        const post = tet && (target.role === "user" ? messageId :
          before.find(row => target.runId && row.runId === target.runId && row.role === "user")?.messageId);
        for (const source of threads.get(threadId)) {
          if (source.messageId && source.messageId !== messageId) continue;
          if (!source.fileId || !target.attachments?.some(file => file.id === source.fileId)) continue;
          const at = { ...ref, fileId: source.fileId };
          const current = () => valid(at) && contact(ref) === tet && (!tet ||
            (post && readablePost(sql, reader, threadId)(post)));
          if (current()) found.set(source, { ref, text: imageLabels(target.text ?? ""), current });
        }
      });
    } catch {
      signal.throwIfAborted();
      for (const group of threads.values()) group.filter(valid).forEach(miss);
    }
  });
  return found;
}

export function createFileSearch(db, { lib, readers, storage, contact, deliveries, documentText }) {
  const sql = db.createTagStore();
  // An archive receipt identifies its original attachment by a hash. Rebuild the
  // mapping from IDs only, once per conversation, including for earlier imports.
  function sourceOf({ environmentId, threadId, attachmentId, operationId }, archives) {
    const archive = /^(chatgpt|tet):(.+)$/.exec(environmentId);
    if (!archive || operationId !== "backfill-" + attachmentId?.slice(0, 40)) {
      return { ...liveRef(environmentId, threadId), fileId: attachmentId };
    }
    const ref = { source: archive[1], environmentId: archive[2], threadId };
    const key = JSON.stringify(ref);
    if (!archives.has(key)) {
      const byId = new Map();
      for (const row of sql.all`SELECT m.id messageId, f.id fileId FROM lib_messages m
        JOIN lib_files f USING(seq) WHERE m.thread=${key}`) {
        const file = { ...ref, ...row };
        byId.set(archiveAttachment(file).attachmentId, file);
      }
      archives.set(key, byId);
    }
    return archives.get(key).get(attachmentId);
  }

  function documents(spaceId, archives, { projectId = null, sourceSpaceId = spaceId } = {}) {
    let rows;
    if (projectId && sourceSpaceId !== projectId) {
      const keys = JSON.stringify(lib.projectThreadKeys?.(projectId) ?? []), own = JSON.stringify(lib.projectItems(projectId));
      rows = sql.all`SELECT id, revisionId, data FROM lib_revisions WHERE spaceId=${sourceSpaceId} AND (
          id IN (SELECT itemId FROM lib_deliveries WHERE state='confirmed' AND root IN (SELECT value FROM json_each(${keys})))
          OR id IN (SELECT value FROM json_each(${own}))) ORDER BY seq DESC`;
    } else {
      rows = sql.all`SELECT id, revisionId, data FROM lib_revisions WHERE spaceId=${sourceSpaceId} ORDER BY seq DESC`;
    }
    const migrated = lib.spaceFiles?.enabled && new Set(sql.all`SELECT itemId FROM lib_file_migrations WHERE status='done'`.map(r => r.itemId));
    const links = deliveries && archives ? sql.all`SELECT d.key->>0 environmentId, d.key->>1 operationId, d.threadId, d.attachmentId, d.revisionId
      FROM lib_deliveries d JOIN lib_revisions r ON r.id=d.itemId AND r.revisionId=d.revisionId
      WHERE r.spaceId=${sourceSpaceId} AND d.state='confirmed' AND d.threadId IS NOT NULL` : [];
    const byRevision = Map.groupBy(links, row => row.revisionId);
    const projects = deliveries ? lib.deliveredProjects?.() ?? new Map() : new Map();
    return Map.groupBy(rows.filter(row => !migrated?.has(row.id)).map(row => {
      const item = { ...JSON.parse(row.data), spaceId: sourceSpaceId };
      const sources = item.fileRef ? [item.fileRef] :
        (byRevision.get(row.revisionId) ?? []).map(link => sourceOf(link, archives)).filter(Boolean);
      const projectIds = projects.get(row.id);
      return { item, sources, projectIds, associatedProjectId: projectId ?? projectIds?.[0] };
    }), row => row.item.id);
  }

  return async function search(scope, { query = "", path, thread, revisionIds, offset = 0, limit = 30 }, signal) {
    if (typeof query !== "string" || query.length > 200 || query.includes("\0") ||
        !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        (path !== undefined && typeof path !== "string") ||
        (thread !== undefined && (!thread?.source || !thread.threadId || !thread.environmentId)) ||
        (revisionIds !== undefined && (path !== undefined || thread !== undefined || !Array.isArray(revisionIds) ||
          revisionIds.length > 100 || !revisionIds.every(id => typeof id === "string")))) fail(400, "Invalid file search.");
    const q = fold(query.trim());
    const results = [], gaps = [];
    // A device finds words in the messages of its computers by itself. Here it only learns which of those versions it may see.
    const wanted = revisionIds && new Set(revisionIds);
    const initial = scope();
    const { spaces } = initial;
    const collections = [];
    const archives = q || thread ? new Map() : null;
    const binding = space => JSON.stringify([space, lib.spaceFiles?.enabled && lib.spaceFiles.effectiveBinding(space)]);
    const before = spaces.map(binding);
    await parallel(spaces, 4, async space => {
      signal.throwIfAborted();
      const spaceId = space.id;
      const isProj = Boolean(space.kataProject || space.parentId);
      const label = { spaceId, spaceName: space.name, ...(isProj && { projectId: spaceId }) };
      const add = row => results.push({ ...label, ...row });
      const reason = (name, path) => !q ? { kind: "recent", text: name } :
        fold(name).includes(q) ? { kind: "name", text: name } :
        path && fold(path).includes(q) ? { kind: "path", text: path } : null;
      let entries = [];
      if (!thread && !wanted) {
        // A Space and its projects rarely share a folder, so only a search in one place requires it.
        const found = await searchFolders(lib, storage, space, path ?? "", signal, { optional: spaces.length > 1 });
        if (found.incomplete) gaps.push({ spaceId, source: "folder" });
        entries = found.entries;
        // Files put into the project stay in the folder of its Space.
        const own = path === undefined && space.parentId && !spaces.some(other => other.id === space.parentId) ? new Set(lib.projectItems(spaceId)) : null;
        const parent = own?.size && lib.space(space.parentId);
        if (parent) {
          const around = await searchFolders(lib, storage, parent, "", signal, { optional: true });
          if (around.incomplete) gaps.push({ spaceId, source: "folder" });
          const linked = around.entries.filter(entry => entry.itemId && own.has(entry.itemId));
          if (linked.length) collections.push({ spaceId: parent.id, entries: linked, docs: new Map(), reason,
            add: row => results.push({ spaceId: parent.id, spaceName: parent.name, projectId: spaceId, ...row }) });
        }
      }
      const docs = path === undefined ? documents(spaceId, archives) : new Map();
      // When searching a project directly (without its parent Space in `spaces`), include delivered files
      // stored in the parent Space that belong to threads assigned to this project, once each.
      if (path === undefined && deliveries && space.parentId && !spaces.some(other => other.id === space.parentId)) {
        const linkedDocs = documents(spaceId, archives, { projectId: spaceId, sourceSpaceId: space.parentId });
        for (const [id, versions] of linkedDocs) {
          if (!docs.has(id)) docs.set(id, versions);
        }
      }
      collections.push({ spaceId, entries, docs, add, reason });
    });
    const all = new Map();
    for (const { spaceId, docs } of collections) {
      for (const versions of docs.values()) for (const { sources } of versions) {
        for (const ref of sources) if (!thread || same(thread, ref)) all.set(ref, spaceId);
      }
    }
    const missed = new Set();
    const messages = (q || thread) && all.size ? await messageMatches({ lib, readers, sql, contact }, [...all.keys()], initial, q, thread, signal,
      ref => missed.add(all.get(ref))) : new Map();
    signal.throwIfAborted();
    const current = scope();
    if (initial.reader !== current.reader || current.spaces.length !== spaces.length ||
        current.spaces.some((space, index) => binding(space) !== before[index])) fail(409, "Access changed. Search again.");
    for (const spaceId of missed) gaps.push({ spaceId, source: "messages" });

    function inThread(ref) {
      if (!same(thread, ref) || !current.visible(ref) || !lib.canRead(current.reader, address(ref))) return false;
      if (ref.source !== "seszat") return !!archivedMessage(lib, current.reader, ref);
      const root = sourceThread(readers, address(ref));
      if (!root || !listed(readers.get(ref.environmentId), ref.threadId) || lib.lookupOff(ref) || lib.lookupOff(root)) return false;
      if (!contact(ref)) return true;
      // Deliveries belong to the thread even when its messages do not match the query.
      // A saved source can also identify a particular post in Tet's mixed-Space conversation.
      return !lib.lookupOff(null) && (!ref.messageId || readablePost(sql, current.reader, ref.threadId)(ref.messageId) ||
        messages.get(ref)?.current());
    }
    // From here on nothing waits, so the text belongs to the versions that were just listed.
    const text = q ? documentText?.search(q) : null;
    const content = text && { files: 0, searched: 0 }, unsearched = new Set();
    // Returns where the text of this very version matches and counts what could not be searched.
    function inText(spaceId, key, revisionId, file) {
      if (!text || !["pdf", "docx", "image"].includes(kindOf(file))) return;
      const { state, blankPages, ocrPages, partial, at } = file.dataless ? { state: "cloudOnly" } : text.find(key, revisionId, file.size);
      content.files++;
      content[state] = (content[state] ?? 0) + 1;
      if (blankPages) content.blankPages = (content.blankPages ?? 0) + blankPages;
      if (ocrPages) content.ocrPages = (content.ocrPages ?? 0) + ocrPages;
      if (partial || (state !== "searched" && state !== "withoutText")) unsearched.add(spaceId);
      return at && { kind: "content", at };
    }
    for (const { spaceId, entries, docs, add, reason } of collections) {
      for (const entry of entries) {
        const { name, path, itemId, revisionId, fileRef, mime, size, dataless, mtimeMs } = entry;
        const previous = entry.previousNames?.find(old => fold(old).includes(q));
        const found = entry.kind !== "directory" && inText(spaceId, folderKey(spaceId, entry), revisionId, entry);
        const match = reason(name, path) || (previous && { kind: "previousName", text: previous }) || found;
        if (match) add({ collection: "folder", kind: entry.kind === "directory" ? "folder" : "file",
          name, path, itemId, revisionId, fileRef, mime, size, dataless, updatedAt: new Date(mtimeMs).toISOString(), match });
      }
      for (const versions of docs.values()) {
        const head = versions[0].item;
        let added = false;
        for (const { item, sources, projectIds, associatedProjectId } of versions) {
          if (wanted && !wanted.has(item.revisionId)) continue;
          const refs = thread ? sources.filter(inThread) : sources;
          if (thread && !refs.length) continue;
          const { name, id: itemId, revisionId, mime, size, version } = item;
          const itemSpaceId = item.spaceId ?? spaceId;
          const found = inText(itemSpaceId, revisionId, revisionId, item);
          if (added && (q || !wanted)) continue;
          let match = reason(name);
          if (match && item !== head && q) match.kind = "previousName";
          if (!match && item.statement?.text && fold(item.statement.text).includes(q)) {
            match = { kind: "statement", text: excerpt(item.statement.text, q) };
          }
          match ??= found;
          if (!match) {
            const message = refs.map(ref => messages.get(ref)).find(row => row?.current() && fold(row.text).includes(q));
            if (message) match = { kind: "message", text: excerpt(message.text, q), ref: message.ref };
          }
          if (!match) continue;
          const live = sql.get`SELECT id, spaceId FROM lib_revisions WHERE revisionId=${revisionId}`;
          if (live?.spaceId !== itemSpaceId || live.id !== itemId || sql.get`SELECT revisionId FROM lib_revisions WHERE id=${itemId} ORDER BY seq DESC LIMIT 1`?.revisionId !== head.revisionId) {
            gaps.push({ spaceId: itemSpaceId, source: "library" });
            break;
          }
          const refOut = catalogRef(item, head.revisionId);
          const ownerSpace = itemSpaceId === spaceId ? null : lib.space(itemSpaceId);
          add({ ...(ownerSpace && { spaceId: ownerSpace.id, spaceName: ownerSpace.name }),
            collection: item.stored ? "delivery" : "saved", kind: item.kind === "note" ? "note" : "file",
            name, itemId, revisionId, mime, size, version, versionCount: versions.length, updatedAt: head.createdAt,
            ...(associatedProjectId && { projectId: associatedProjectId }), ...(projectIds && { projectIds }),
            ...refOut,
            ...(associatedProjectId && refOut.fileRef && { fileRef: { ...refOut.fileRef, projectId: associatedProjectId } }),
            match });
          added = true;
        }
      }
    }
    results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.spaceId.localeCompare(b.spaceId) ||
      (a.itemId ?? a.path).localeCompare(b.itemId ?? b.path));
    for (const spaceId of unsearched) gaps.push({ spaceId, source: "content" });
    if (content?.pending) documentText.wake();
    const items = results.slice(offset, offset + limit).map(row => row.match.at ? { ...row, match: text.show(row.match.at) } : row);
    return { items, nextOffset: offset + limit < results.length ? offset + limit : null,
      incomplete: gaps.length > 0, gaps, ...(content && { content }) };
  };
}
