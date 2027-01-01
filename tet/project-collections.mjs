// SPDX-License-Identifier: MPL-2.0
// Earlier conversations and files that Tet gathers into a project. Tet finds and proposes them, the person reviews them
// once on a card, and each one is then linked on its own. A link copies, moves and deletes nothing, and everything stays
// in its Space, so nobody gains access. One undo takes back what this collection linked, except what changed since.
import { randomUUID } from "node:crypto";
import { fail } from "../shared/seszat.mjs";
import { sees } from "../shared/spaces.mjs";
import { searchFolders, statFolderFile } from "./file-search-folders.mjs";
import { listThreads, loadThreads, sourceThread } from "./lineage.mjs";

const KEPT = 20;
const same = value => value.normalize("NFC").trim().toLowerCase();

export function createProjectCollections(db, { lib, readers, storage, contact, createProject, openTasks, changed }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_collections (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, messageId TEXT NOT NULL,
      state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tet_project_offers (topic TEXT PRIMARY KEY, offeredAt TEXT NOT NULL)`);
  const sql = db.createTagStore();
  const spaceNamed = id => lib.spaces().find(row => row.id === id);
  const excluded = ref => lib.lookupOff(ref) || (contact(ref) && lib.lookupOff(null));
  const readable = (reader, ref) => lib.canRead(reader, ref) && !excluded(ref);

  function load(id) {
    const row = typeof id === "string" && sql.get`SELECT * FROM tet_collections WHERE id=${id}`;
    if (!row) fail(404, "Collection not found.");
    return { ...row, data: JSON.parse(row.data) };
  }
  function store(row) {
    row.revision++;
    sql.run`UPDATE tet_collections SET state=${row.state}, revision=${row.revision}, data=${JSON.stringify(row.data)} WHERE id=${row.id}`;
  }

  // The same card can be open on two devices, and Tet can act on it as well.
  const running = new Map();
  function alone(id, run) {
    const action = (running.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
    running.set(id, action);
    return action.finally(() => { if (running.get(id) === action) running.delete(id); });
  }

  function destination(space, { project, space: wanted }) {
    const seen = lib.spaces().filter(row => sees(space, row));
    const only = (rows, what) => {
      if (rows.length > 1) fail(409, `Several ${what} have this name. Pass the ID: ` + rows.map(row => row.id).join(", "));
      return rows[0];
    };
    const named = (rows, name) => rows.filter(row => row.id === name).concat(rows.filter(row => row.id !== name && same(row.name) === same(name)));
    const into = wanted === undefined ? undefined : only(named(seen.filter(row => !row.parentId && !row.kataProject), wanted), "Spaces");
    if (wanted !== undefined && !into) fail(404, "Space not found.");
    const matches = named(seen.filter(row => row.parentId && (!into || row.parentId === into.id)), project);
    const found = only(matches.filter(row => !row.archived), "projects");
    if (found) return { id: found.id, name: found.name, parent: lib.space(found.parentId) };
    if (matches.length) fail(409, "This project is archived. Ask whether to restore it or use another name.");
    const parent = into ?? lib.space(space.parentId ?? space.id);
    if (parent.archived) fail(409, "This Space is archived.");
    return { id: null, name: project.trim(), parent };
  }

  async function titles(refs) {
    const found = new Map();
    await Promise.all([...new Set(refs.filter(ref => ref.source === "seszat").map(ref => ref.environmentId))].map(async id => {
      const host = readers.get(id);
      if (!host?.ready) return;
      const rows = await listThreads(host).catch(() => []);
      for (const row of rows) found.set(JSON.stringify(["seszat", id, row.id]), { title: row.title, at: row.updatedAt?.toJSON?.() ?? row.updatedAt });
    }));
    return ref => found.get(JSON.stringify([ref.source, ref.environmentId, ref.threadId]));
  }

  const listedOn = (listing, ref) => listing(ref) !== undefined;
  async function propose(space, args, messageId, signal) {
    const { id: projectId, name, parent } = destination(space, args);
    const reader = space.id;
    const asked = args.groups.flatMap(group => (group.threads ?? []).map(({ source = "seszat", environmentId, threadId }) => ({ source, environmentId, threadId })));
    await loadThreads(readers, asked.filter(ref => ref.source === "seszat")).catch(() => {});
    const history = new Map(lib.threads(reader).map(row => [JSON.stringify([row.ref.source, row.ref.environmentId, row.ref.threadId]), row]));
    const live = await titles(asked);
    const listing = ref => ref.source === "seszat" ? live(ref) : history.get(JSON.stringify([ref.source, ref.environmentId, ref.threadId]));
    signal.throwIfAborted();
    // What cannot be used is only counted. A name would tell that something hidden exists.
    const outside = [], seen = new Set(), skipped = { unavailable: 0, offline: 0, already: 0, ownConversation: 0, withConversation: 0 };
    const linked = new Set(projectId ? lib.projectItems(projectId) : []);
    const elsewhere = (title, spaceId) => { outside.push({ title, spaceId }); };
    const entries = [];

    function addThread(wanted, group, uncertain) {
      if (contact(wanted) || wanted.source === "tet") return void skipped.ownConversation++;
      if (wanted.source === "seszat" && !readers.get(wanted.environmentId)?.ready) return void skipped.offline++;
      const ref = sourceThread(readers, wanted);
      if (!ref || !listedOn(listing, wanted) || !readable(reader, wanted) || !readable(reader, ref)) return void skipped.unavailable++;
      if (contact(ref)) return void skipped.ownConversation++;
      const key = JSON.stringify(ref), title = (listing(ref) ?? listing(wanted)).title ?? "", at = lib.spaceOf(ref);
      if (seen.has(key)) return;
      seen.add(key);
      if (at !== parent.id) return elsewhere(title, at);
      const from = lib.projectOf(ref);
      if (projectId && from === projectId) return void skipped.already++;
      const items = lib.threadItems(ref);
      entries.push({ kind: "thread", ref, title, group, files: items.length, ...(from && { from }), items,
        // Taking a conversation out of another project is for the person to choose.
        ...((uncertain || from) && { uncertain: true }) });
    }
    async function addFile({ space: where, itemId, collection, name }, group, uncertain) {
      const key = "file/" + itemId;
      if (seen.has(key)) return;
      seen.add(key);
      let title, at, source;
      if (collection === "folder") {
        const holder = lib.spaces().find(row => row.id === where && sees(space, row));
        if (!holder) return void skipped.unavailable++;
        const entry = await statFolderFile(lib, storage, holder, { path: name, itemId }, signal).catch(error => {
          signal.throwIfAborted();
          return error.status === 404 || error.status === 400 ? null : undefined;
        });
        if (!entry) return void (entry === null ? skipped.unavailable++ : skipped.offline++);
        [title, at] = [entry.path, holder.id];
      } else {
        const [entry] = lib.versions(reader, itemId);
        if (!entry) return void skipped.unavailable++;
        const roots = lib.itemThreads(itemId);
        // A file known only from conversations that Tet leaves alone stays out as well.
        if (roots.length && roots.every(excluded)) return void skipped.unavailable++;
        const ref = roots.find(ref => readable(reader, ref));
        source = ref && { ref };
        [title, at] = [entry.name, entry.spaceId];
      }
      if (projectId && (at === projectId || linked.has(itemId))) return void skipped.already++;
      if (at !== parent.id) return elsewhere(title, at);
      entries.push({ kind: "file", itemId, title, group, ...(collection === "folder" && { folder: true }), ...(source && { source }), ...(uncertain && { uncertain: true }) });
    }

    for (const [index, group] of args.groups.entries()) {
      for (const thread of group.threads ?? []) addThread({ source: "seszat", ...thread }, index, group.uncertain);
      for (const file of group.files ?? []) await addFile(file, index, group.uncertain);
    }
    // A conversation in the same group brings its files along.
    const chosen = entries.filter(entry => {
      const along = entry.kind === "file" && entries.some(row => row.kind === "thread" && row.group === entry.group && !!row.uncertain === !!entry.uncertain && row.items.includes(entry.itemId));
      if (along) skipped.withConversation++;
      return !along;
    });
    const sources = await titles(chosen.flatMap(entry => entry.source?.ref ?? []));
    signal.throwIfAborted();
    chosen.forEach((entry, index) => {
      delete entry.items;
      entry.key = String(index + 1);
      entry.state = "proposed";
      if (!entry.source) return;
      const { ref } = entry.source;
      entry.source.title = contact(ref) ? "Tet" : sources(ref)?.title ?? history.get(JSON.stringify([ref.source, ref.environmentId, ref.threadId]))?.title;
    });
    const counts = Object.fromEntries(Object.entries(skipped).filter(([, count]) => count));
    if (!chosen.length) return { status: "nothing_new", ...counts, ...(outside.length && { outside: placed(outside, space) }) };
    const row = { id: randomUUID(), spaceId: reader, messageId, state: "proposed", data: { project: { id: projectId, name, spaceId: parent.id }, note: args.note,
      groups: args.groups.map(({ title, why }) => ({ title, ...(why && { why }) })), entries: chosen, outside, skipped: counts } };
    lib.atomic(() => {
      // A new review of the same project takes the place of the one that still waits.
      for (const old of sql.all`SELECT id FROM tet_collections WHERE state='proposed' AND spaceId=${reader}`) {
        const waiting = load(old.id);
        const { project } = waiting.data;
        if (project.spaceId !== parent.id || (projectId ? project.id !== projectId : same(project.name) !== same(name))) continue;
        waiting.state = "replaced";
        store(waiting);
      }
      sql.run`INSERT INTO tet_collections(id, spaceId, messageId, state, data, createdAt)
        VALUES (${row.id}, ${row.spaceId}, ${messageId}, 'proposed', ${JSON.stringify(row.data)}, ${new Date().toISOString()})`;
    });
    changed();
    return { status: "waiting_for_person", ...view(load(row.id)) };
  }

  const placed = (rows, reader) => rows.flatMap(({ title, spaceId }) => {
    const space = spaceNamed(spaceId);
    return space && sees(reader, space) ? [{ title, space: space.name }] : [];
  });

  function view({ id, spaceId, state, revision, createdAt, data }) {
    const { project, groups, entries, outside, skipped, note } = data;
    const reader = spaceNamed(spaceId), target = spaceNamed(project.spaceId), current = project.id && spaceNamed(project.id);
    const others = target ? lib.spaces().filter(row => !row.parentId && !row.archived && row.id !== target.id && sees(row, target)) : [];
    const named = reader ? others.filter(row => sees(reader, row)) : [];
    const shown = entries.map(({ ref, itemId, title, group, from, source, before: _, ...entry }) => {
      const open = ref ? { ref } : { itemId };
      // Something deleted or moved to a hidden Space since then loses its name here too.
      const visible = ref ? readable(spaceId, ref) : entry.folder || !!lib.versions(spaceId, itemId).length;
      const project = from && spaceNamed(from)?.name, told = source?.title && readable(spaceId, source.ref) && source.title;
      return { ...entry, group, ...(visible && { title, ...open, ...(project && { inProject: project }), ...(told && { source: told }) }) };
    });
    return { id, state, revision, createdAt, note, project: { id: current ? project.id : null, name: current?.name ?? project.name, isNew: !project.id || !!project.created, archived: !!current?.archived },
      space: target?.name, readers: named.map(row => row.name), ...(others.length > named.length && { hiddenReaders: others.length - named.length }),
      groups: groups.map((group, index) => ({ ...group, entries: shown.filter(row => row.group === index).map(({ group: _, ...row }) => row) })).filter(group => group.entries.length),
      outside: reader ? placed(outside, reader) : [], ...skipped };
  }

  const pick = (row, keys, states) => {
    if (keys !== undefined && (!Array.isArray(keys) || !keys.every(key => row.data.entries.some(entry => entry.key === key)))) fail(400, "Choose items of this collection.");
    return row.data.entries.filter(entry => states.includes(entry.state) && (keys ? keys.includes(entry.key) : entry.state === "failed" || !entry.uncertain));
  };

  // Without `keys` it takes everything except the uncertain ones. On a repeat it takes what failed the first time.
  const apply = (id, keys, signal) => alone(id, async () => {
    const row = load(id), { project } = row.data;
    if (!["proposed", "done"].includes(row.state)) fail(409, "This collection is closed. Collect again.");
    const chosen = pick(row, keys, row.state === "proposed" ? ["proposed"] : keys ? ["proposed", "failed"] : ["failed"]);
    if (!chosen.length) { if (row.state === "done") return view(row); fail(400, "Choose at least one item."); }
    if (!project.id) {
      const existing = lib.spaces().find(space => space.parentId === project.spaceId && !space.archived && same(space.name) === same(project.name));
      const made = existing ?? await createProject(project.spaceId, { name: project.name }, signal);
      project.id = made.id;
      if (!existing) project.created = { name: made.name, description: made.description };
    }
    const target = spaceNamed(project.id);
    if (!target || target.archived || target.parentId !== project.spaceId) fail(409, "The project was moved, archived or deleted. Collect again.");
    const threads = chosen.flatMap(entry => entry.ref?.source === "seszat" ? [entry.ref] : []);
    await loadThreads(readers, threads).catch(() => {});
    // The rest stays marked as not linked if the home stops half way.
    for (const entry of chosen) Object.assign(entry, { state: "failed", reason: "interrupted" });
    row.state = "done";
    store(row);
    for (const entry of chosen) {
      try {
        const reason = await link(row, entry);
        if (reason) Object.assign(entry, { state: "failed", reason });
      } catch { Object.assign(entry, { state: "failed", reason: "unknown" }); }
    }
    store(row);
    changed();
    return view(row);
  });

  // Links one item and remembers in the same write what was there before. Returns why it could not.
  async function link(row, entry) {
    const { project } = row.data;
    const added = before => {
      Object.assign(entry, { state: "added", ...(before && { before }) });
      delete entry.reason;
      store(row);
    };
    if (entry.kind === "file") {
      if (entry.folder) {
        const found = await statFolderFile(lib, storage, lib.space(project.spaceId), { itemId: entry.itemId, path: entry.title }).catch(error => ({ error }));
        if (found.error) return [400, 404].includes(found.error.status) ? "gone" : "offline";
      } else {
        const [current] = lib.versions(row.spaceId, entry.itemId);
        if (!current) return "gone";
        if (current.spaceId !== project.spaceId) return "moved";
      }
      return lib.atomic(() => {
        if (!lib.addProjectItem(project.id, entry.itemId, row.id, !!entry.folder)) { entry.state = "present"; delete entry.reason; store(row); } else added();
      });
    }
    const { ref } = entry;
    if (!readable(row.spaceId, ref)) return "gone";
    if (lib.spaceOf(ref) !== project.spaceId) return "moved";
    return lib.atomic(() => {
      const before = lib.threadPlace(ref);
      if (before.projectId === project.id) { entry.state = "present"; delete entry.reason; store(row); return; }
      // Somebody put it into a project after the review.
      if (before.projectId !== (entry.from ?? null)) return "other_project";
      lib.setThreadProject(ref, project.id);
      added(before);
    });
  }

  const undo = (id, keys, signal) => alone(id, async () => {
    const row = load(id), { project, entries } = row.data;
    if (row.state === "undone") return view(row);
    if (row.state !== "done") fail(409, "Nothing was linked yet.");
    const chosen = pick(row, keys ?? entries.map(entry => entry.key), ["added"]);
    lib.atomic(() => {
      for (const entry of chosen) {
        const back = spaceNamed(project.id) && (entry.kind === "file" ? lib.removeProjectItem(project.id, entry.itemId, row.id) :
          lib.restoreThreadProject(entry.ref, project.id, entry.before));
        Object.assign(entry, back ? { state: "undone" } : { state: "kept", reason: "changed" });
      }
      if (!entries.some(entry => entry.state === "added")) row.state = "undone";
      store(row);
    });
    if (row.state === "undone" && project.created && await untouched(project, signal)) lib.updateSpace(project.id, { archived: true });
    changed();
    return view(row);
  });

  // A project made for this collection goes to the archive with the undo, unless it has been used for anything else.
  async function untouched({ id, created }, signal) {
    const space = () => spaceNamed(id);
    const empty = () => {
      const now = space();
      return now && !now.archived && now.name === created.name && now.description === created.description && !now.pinned && !now.pinnedFiles &&
        !lib.projectThreadKeys(id).length && !lib.projectItems(id).length && !lib.items(id, id).length;
    };
    try {
      if (!empty() || await openTasks(id, signal)) return false;
      if (lib.spaceFiles?.enabled) {
        const { entries, incomplete } = await searchFolders(lib, storage, space(), "", signal, { optional: true });
        if (entries.length || incomplete) return false;
      }
      return empty();
    } catch { return false; }
  }

  const dismiss = id => alone(id, async () => {
    const row = load(id);
    if (row.state === "proposed") {
      row.state = "dismissed";
      store(row);
      changed();
    }
    return view(row);
  });

  // Tet offers a project for one matter once, whatever the answer was.
  function offer(topic) {
    const key = same(topic), done = sql.get`SELECT offeredAt FROM tet_project_offers WHERE topic=${key}`;
    const earlier = sql.all`SELECT topic, offeredAt FROM tet_project_offers ORDER BY offeredAt DESC LIMIT 50`;
    if (!done) sql.run`INSERT INTO tet_project_offers VALUES (${key}, ${new Date().toISOString()})`;
    return { mayOffer: !done, earlierOffers: earlier };
  }

  // For a later conversation, when the ID is no longer at hand.
  const recent = reader => sql.all`SELECT id FROM tet_collections WHERE spaceId=${reader} ORDER BY createdAt DESC, rowid DESC LIMIT 10`.map(({ id }) => {
    const { state, createdAt, project, groups } = view(load(id));
    return { id, state, createdAt, project: project.name, linked: groups.flatMap(group => group.entries).filter(entry => entry.state === "added").length };
  });

  return { recent, propose, apply, undo, dismiss, offer, read: id => view(load(id)), messageOf: id => load(id).messageId,
    // Which cards changed, so that another device reads them again.
    revisions: () => Object.fromEntries(sql.all`SELECT id, revision FROM tet_collections ORDER BY createdAt DESC LIMIT ${KEPT}`.map(row => [row.id, row.revision])) };
}
