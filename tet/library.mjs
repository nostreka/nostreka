// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto';
import { createSpaceFiles, sanitizeFileName, sanitizeFolderName } from './space-files.mjs';
import { attachmentRef, catalogRef } from '../shared/file-ref.mjs';
import { sees } from '../shared/spaces.mjs';
import { archiveAttachment } from './history-ids.mjs';

function check(ok, status = 400, message = 'Invalid library input') {
  if (!ok) throw Object.assign(new Error(message), { status });
}

const valid = value => typeof value === 'string' && value.trim() && !value.includes('\0');
const found = value => check(value, 404, 'Library entry unavailable');
const conflict = (ok, message) => check(ok, 409, message);
const json = JSON.stringify;
const fold = text => text.normalize('NFD').toLowerCase().replace(/\p{M}/gu, '').replaceAll('ł', 'l');

// Rebuild the key in one order. Ignore presentation fields from callers.
function threadRef(ref) {
  const { source, environmentId, threadId } = ref ?? {};
  check(['tet', 'chatgpt', 'backup', 'seszat'].includes(source) && valid(environmentId) && valid(threadId));
  return { source, environmentId, threadId };
}

function original(ref) {
  const result = threadRef(ref);
  if (ref.messageId !== undefined || ref.fileId !== undefined) {
    check(valid(ref.messageId));
    result.messageId = ref.messageId;
  }
  if (ref.fileId !== undefined) {
    check(valid(ref.fileId));
    result.fileId = ref.fileId;
  }
  return result;
}

const documentTypes = new Map([
  ['md', 'text/markdown'], ['html', 'text/html'], ['png', 'image/png'], ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'], ['svg', 'image/svg+xml'], ['pdf', 'application/pdf'],
]);

export function documentType(name) {
  const match = /^[^/\\:\p{Cc}]+\.([a-z]+)$/iu.exec(name);
  return match && documentTypes.get(match[1].toLowerCase());
}

export function projectDocument(item) {
  const mime = documentType(item.name);
  return mime === 'text/markdown' ? item.kind === 'note' :
    !!mime && item.kind === 'document' && item.mime.split(';')[0].toLowerCase() === mime;
}

function messageFields(message) {
  const { id, role, author, createdAt, text } = message ?? {};
  check(valid(id) && ['user', 'assistant', 'system'].includes(role) && valid(author)
    && valid(createdAt) && Number.isFinite(Date.parse(createdAt)) && typeof text === 'string');
  return { role, author, createdAt, text };
}

function attachment(ref, file) {
  const { id, name, mime, base64, missing = base64 === undefined } = file ?? {};
  check(valid(id) && valid(name) && valid(mime) && typeof missing === 'boolean');
  check(missing ? base64 === undefined : typeof base64 === 'string');
  const bytes = missing ? null : Buffer.from(base64, 'base64');
  if (bytes) check(bytes.toString('base64') === base64);
  const sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : null;
  const searchable = bytes && /^(text\/|application\/(json|xml|javascript)\b)/i.test(mime);
  return { meta: { id, name, mime, ref, missing, sha256, searchable: searchable ? 'text' : 'name' },
    bytes, text: searchable ? bytes.toString('utf8') : '' };
}

export const MAX_DESCRIPTION = 500;

export { sees };

// The reader of a list or search that the owner asked for. It sees every Space. Agents always read as a Space.
export const OWNER = '*';

export function createLibrary(db, sourceThread = ref => ref, options = {}) {
  const sql = db.createTagStore();
  atomic(() => {
    if (sql.get`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lib_links'`) {
      // Hide a Space if any other Space previously lacked access to it.
      db.exec(`
        DROP VIEW IF EXISTS lib_access;
        ALTER TABLE lib_spaces ADD COLUMN seesOthers INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE lib_spaces ADD COLUMN visibleToOthers INTEGER NOT NULL DEFAULT 1;
        UPDATE lib_spaces AS s SET visibleToOthers=0 WHERE EXISTS (
          SELECT 1 FROM lib_spaces r WHERE r.id<>s.id AND NOT EXISTS (
            SELECT 1 FROM lib_links WHERE reader=r.id AND source=s.id));
        DROP TABLE lib_links;
      `);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS lib_spaces(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER DEFAULT 0,
        seesOthers INTEGER NOT NULL DEFAULT 1, visibleToOthers INTEGER NOT NULL DEFAULT 1);
      INSERT OR IGNORE INTO lib_spaces(id,name) VALUES ('personal','Personal');
    `);
    const spaceCols = new Set(db.prepare('PRAGMA table_info(lib_spaces)').all().map(col => col.name));
    if (!spaceCols.has('folderName')) db.exec('ALTER TABLE lib_spaces ADD COLUMN folderName TEXT');
    if (!spaceCols.has('storageHostId')) db.exec('ALTER TABLE lib_spaces ADD COLUMN storageHostId TEXT');
    if (!spaceCols.has('storageRootId')) db.exec('ALTER TABLE lib_spaces ADD COLUMN storageRootId TEXT');
    if (!spaceCols.has('folderCreated')) db.exec('ALTER TABLE lib_spaces ADD COLUMN folderCreated INTEGER NOT NULL DEFAULT 0');
    if (!spaceCols.has('description')) db.exec("ALTER TABLE lib_spaces ADD COLUMN description TEXT NOT NULL DEFAULT ''");
    if (!spaceCols.has('parentId')) db.exec('ALTER TABLE lib_spaces ADD COLUMN parentId TEXT REFERENCES lib_spaces');
    // The same rule as `sees`. A project's row repeats the switches of its Space. An older release reads this view but
    // changes one row at a time, so a project whose switches differ stands apart at once.
    db.exec(`
      DROP VIEW IF EXISTS lib_access;
      CREATE VIEW lib_access AS WITH own AS (SELECT c.id, c.seesOthers, c.visibleToOthers,
          IIF(c.seesOthers=p.seesOthers AND c.visibleToOthers=p.visibleToOthers, p.id, c.id) home
          FROM lib_spaces c LEFT JOIN lib_spaces p ON p.id=c.parentId)
        SELECT r.id reader, s.id source FROM own r JOIN own s ON r.home=s.home OR (r.seesOthers AND s.visibleToOthers)
        UNION ALL SELECT '${OWNER}', id FROM lib_spaces;
    `);
    if (spaceCols.has('parentId')) {
      // An older release changes switches one row at a time. A project it closed stands apart. Any other follows its Space.
      db.exec(`
        UPDATE lib_spaces AS c SET parentId=NULL FROM lib_spaces p
          WHERE p.id=c.parentId AND (c.seesOthers<p.seesOthers OR c.visibleToOthers<p.visibleToOthers);
        UPDATE lib_spaces AS c SET seesOthers=p.seesOthers, visibleToOthers=p.visibleToOthers FROM lib_spaces p WHERE p.id=c.parentId;
      `);
      return;
    }
    // Every project used to be a Space of its own. One that nobody set apart moves into Personal, where
    // the threads about it already are. Any other stays as it is, so nothing becomes easier to find.
    const threads = sql.get`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lib_threads'`;
    db.exec(`UPDATE lib_spaces SET parentId='personal' WHERE id LIKE 'kata-%' AND seesOthers AND visibleToOthers
      AND EXISTS (SELECT 1 FROM lib_spaces WHERE id='personal' AND seesOthers AND visibleToOthers)
      ${threads ? 'AND id NOT IN (SELECT spaceId FROM lib_threads WHERE spaceId IS NOT NULL)' : ''}`);
  });
  db.exec(`
    CREATE TABLE IF NOT EXISTS lib_threads(
      key TEXT PRIMARY KEY, spaceId TEXT REFERENCES lib_spaces, info TEXT, continuation TEXT);
    CREATE INDEX IF NOT EXISTS lib_thread_space ON lib_threads(spaceId);
    CREATE INDEX IF NOT EXISTS lib_continuations ON lib_threads(continuation) WHERE continuation IS NOT NULL;
    CREATE TABLE IF NOT EXISTS lib_handoffs(
      id TEXT PRIMARY KEY, source TEXT NOT NULL, target TEXT UNIQUE NOT NULL REFERENCES lib_threads(key) ON DELETE CASCADE,
      expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS lib_lookup_off(key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS lib_removed(key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS lib_messages(
      seq INTEGER PRIMARY KEY, thread TEXT REFERENCES lib_threads ON DELETE CASCADE,
      id TEXT, position INTEGER, body TEXT, UNIQUE(thread,id));
    CREATE INDEX IF NOT EXISTS lib_order ON lib_messages(thread,position);
    CREATE TABLE IF NOT EXISTS lib_files(
      seq INTEGER REFERENCES lib_messages ON DELETE CASCADE, id TEXT, bytes BLOB, PRIMARY KEY(seq,id));
    CREATE VIRTUAL TABLE IF NOT EXISTS lib_search USING fts5(words, tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS lib_unindex AFTER DELETE ON lib_messages BEGIN
      DELETE FROM lib_search WHERE rowid=old.seq;
    END;
    CREATE TABLE IF NOT EXISTS lib_revisions(
      seq INTEGER PRIMARY KEY, id TEXT, revisionId TEXT UNIQUE, spaceId TEXT REFERENCES lib_spaces,
      data TEXT, words TEXT, bytes BLOB, saveKey TEXT);
    CREATE INDEX IF NOT EXISTS lib_versions ON lib_revisions(id,seq);
    CREATE INDEX IF NOT EXISTS lib_space_versions ON lib_revisions(spaceId,id,seq);
    CREATE INDEX IF NOT EXISTS lib_saves ON lib_revisions(spaceId,saveKey);
    CREATE TABLE IF NOT EXISTS lib_moved_revisions(
      revisionId TEXT, itemId TEXT, version INTEGER, whole INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(itemId,revisionId));
  `);

  const spaceFiles = options.storage ? createSpaceFiles(db, options.storage) : null;

  function allocateFolderName(displayName, storageRootId = null) {
    const taken = new Set(
      sql.all`SELECT folderName FROM lib_spaces WHERE folderName IS NOT NULL`
        .map(row => row.folderName.normalize('NFC').toLowerCase()),
    );
    if (spaceFiles?.enabled) {
      const rootId = storageRootId ?? spaceFiles.getDefaultBinding().storageRootId;
      for (const name of spaceFiles.diskFolderNamesInRoot(rootId)) taken.add(name);
    }
    return sanitizeFolderName(displayName, taken);
  }

  function ensureInitialFolders() {
    atomic(() => {
      for (const row of sql.all`SELECT id, name, storageRootId FROM lib_spaces WHERE folderName IS NULL ORDER BY rowid`) {
        const folderName = allocateFolderName(row.name, row.storageRootId);
        sql.run`UPDATE lib_spaces SET folderName=${folderName} WHERE id=${row.id}`;
      }
    });
    if (!spaceFiles?.enabled) return;
    for (const row of sql.all`SELECT * FROM lib_spaces WHERE folderCreated=0 ORDER BY rowid`) {
      const sp = spaceInfo(row);
      try {
        if (spaceFiles.ensureSpaceFolder(sp)) {
          const restore = spaceFiles.pendingRestore(sp.id);
          if (restore) {
            if (spaceFiles.restoreSpace(sp, restore)) continue;
            spaceFiles.finishRestore(sp.id);
          }
          sql.run`UPDATE lib_spaces SET folderCreated=1 WHERE id=${row.id}`;
        }
      } catch {
        // Leave folderCreated=0 if root is temporarily unavailable/unmounted at boot.
      }
    }
  }

  // Who chose a thread's Space: 'person', the ID of the project it works on, or nobody yet for one that only started in Personal.
  const projectsEnabled = options.projects === true;
  const threadCols = new Set(db.prepare('PRAGMA table_info(lib_threads)').all().map(col => col.name));
  if (!threadCols.has('placedBy')) {
    db.exec(`ALTER TABLE lib_threads ADD COLUMN placedBy TEXT;
      UPDATE lib_threads SET placedBy='person' WHERE spaceId<>'personal';`);
  }
  let hasProjectColumn = threadCols.has('projectId');
  let hasKataNameColumn = db.prepare('PRAGMA table_info(lib_spaces)').all().some(col => col.name === 'kataName');
  if (projectsEnabled && !hasProjectColumn) {
    db.exec(`ALTER TABLE lib_threads ADD COLUMN projectId TEXT REFERENCES lib_spaces(id);
      CREATE INDEX IF NOT EXISTS lib_thread_project ON lib_threads(projectId) WHERE projectId IS NOT NULL;`);
    hasProjectColumn = true;
  }
  if (projectsEnabled && !hasKataNameColumn) {
    db.exec('ALTER TABLE lib_spaces ADD COLUMN kataName TEXT');
    hasKataNameColumn = true;
  }
  if (projectsEnabled) {
    const cols = new Set(db.prepare('PRAGMA table_info(lib_spaces)').all().map(col => col.name));
    for (const name of ['createdAt', 'pinnedAt', 'pinnedFiles']) if (!cols.has(name)) db.exec(`ALTER TABLE lib_spaces ADD COLUMN ${name} TEXT`);
    // Single files put into a project, apart from those its conversations delivered. The file stays where it is.
    db.exec(`CREATE TABLE IF NOT EXISTS lib_project_items (projectId TEXT NOT NULL, itemId TEXT NOT NULL, spaceId TEXT NOT NULL,
      folder INTEGER NOT NULL, addedBy TEXT NOT NULL, createdAt TEXT NOT NULL, PRIMARY KEY(projectId, itemId)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS lib_project_item ON lib_project_items(itemId);
      -- A link counts while the file is in the Space that holds the project. Only its own computer knows a file in a folder.
      CREATE TEMP VIEW IF NOT EXISTS lib_project_files AS SELECT i.projectId, i.itemId, i.folder FROM main.lib_project_items i
        JOIN main.lib_spaces p ON p.id=i.projectId AND p.parentId=i.spaceId
        WHERE i.folder OR EXISTS (SELECT 1 FROM main.lib_revisions r WHERE r.id=i.itemId AND r.spaceId=i.spaceId)`);
  }
  const isProject = id => typeof id === 'string' && (id.startsWith('kata-') ||
    Boolean(sql.get`SELECT 1 FROM lib_spaces WHERE id=${id} AND parentId IS NOT NULL`));
  // In an older release the person can also move a thread into a project itself.
  db.exec(`UPDATE lib_threads SET spaceId=p.parentId, placedBy='person' FROM lib_spaces p
    WHERE p.id=lib_threads.spaceId AND p.parentId IS NOT NULL`);
  // A thread that is no longer where its project is stays where it is from now on,
  // and any incompatible project assignment is cleared even after an older release moved things.
  const settle = () => {
    db.exec(`UPDATE lib_threads SET placedBy='person' FROM lib_spaces p
      WHERE p.id=lib_threads.placedBy AND lib_threads.spaceId<>COALESCE(p.parentId,p.id)`);
    if (hasProjectColumn) {
      db.exec(`UPDATE lib_threads SET projectId=NULL
        WHERE projectId IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM lib_spaces p
          WHERE p.id=lib_threads.projectId AND p.parentId IS NOT NULL AND p.parentId=lib_threads.spaceId
        )`);
    }
    if (projectsEnabled) {
      db.exec(`DELETE FROM lib_project_items WHERE NOT EXISTS (
        SELECT 1 FROM lib_spaces p WHERE p.id=lib_project_items.projectId AND p.parentId=lib_project_items.spaceId)`);
    }
  };
  settle();

  function atomic(action) {
    db.exec('SAVEPOINT library_write');
    try {
      const result = action();
      db.exec('RELEASE library_write');
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO library_write; RELEASE library_write');
      throw error;
    }
  }

  // Only Space identity and local settings persist. A disconnected project with
  // local work remains an ordinary Space so its threads never lose their home.
  let projects = new Map();
  function linkProjects(rows) {
    if (projects.size === rows.length && rows.every(({ id, name }) => projects.get(id) === name)) return false;
    const insertedIds = [];
    atomic(() => {
      const { seesOthers, visibleToOthers } = space('personal');
      const personal = seesOthers && visibleToOthers ? 'personal' : null;
      const switches = id => id ? space(id) : { seesOthers: true, visibleToOthers: true };
      for (const { id, name, parentId = personal } of rows) {
        const existing = hasKataNameColumn
          ? sql.get`SELECT id, name, kataName FROM lib_spaces WHERE id=${id}`
          : sql.get`SELECT id, name FROM lib_spaces WHERE id=${id}`;
        if (existing) {
          if (hasKataNameColumn) {
            const customDisplay = existing.kataName != null && existing.name !== existing.kataName;
            if (!customDisplay && existing.name !== name) {
              sql.run`UPDATE lib_spaces SET name=${name}, kataName=${name} WHERE id=${id}`;
            } else if (existing.kataName !== name) {
              sql.run`UPDATE lib_spaces SET kataName=${name} WHERE id=${id}`;
            }
          } else if (existing.name !== name) {
            sql.run`UPDATE lib_spaces SET name=${name} WHERE id=${id}`;
          }
        } else {
          const folderName = allocateFolderName(name, null);
          if (hasKataNameColumn) {
            sql.run`INSERT INTO lib_spaces(id,name,kataName,folderName,folderCreated,parentId,seesOthers,visibleToOthers) VALUES (${id},${name},${name},${folderName},0,
              ${parentId},${Number(switches(parentId).seesOthers)},${Number(switches(parentId).visibleToOthers)})`;
          } else {
            sql.run`INSERT INTO lib_spaces(id,name,folderName,folderCreated,parentId,seesOthers,visibleToOthers) VALUES (${id},${name},${folderName},0,
              ${parentId},${Number(switches(parentId).seesOthers)},${Number(switches(parentId).visibleToOthers)})`;
          }
          if (projectsEnabled) sql.run`UPDATE lib_spaces SET createdAt=${new Date().toISOString()} WHERE id=${id}`;
          insertedIds.push(id);
        }
      }
    });
    projects = new Map(rows.map(({ id, name }) => [id, name]));
    if (spaceFiles?.enabled) {
      for (const id of insertedIds) {
        const sp = space(id);
        try {
          if (spaceFiles.ensureSpaceFolder(sp)) {
            sql.run`UPDATE lib_spaces SET folderCreated=1 WHERE id=${id}`;
            spaceFiles.watchSpace(sp);
          }
        } catch { /* leave folderCreated=0 if root unavailable */ }
      }
    }
    return true;
  }

  // Tasks owns a project's name. Show a completed rename before the next discovery.
  function renameProject(id, name) {
    check(projects.has(id) && valid(name));
    if (hasKataNameColumn) sql.run`UPDATE lib_spaces SET name=${name}, kataName=${name} WHERE id=${id}`;
    else sql.run`UPDATE lib_spaces SET name=${name} WHERE id=${id}`;
    projects.set(id, name);
  }

  const validDescription = value => typeof value === 'string' && value.trim().length <= MAX_DESCRIPTION;

  function spaceInfo(row) {
    const { folderCreated: _folderCreated, kataName: _kataName, createdAt: _createdAt, pinnedAt, pinnedFiles, parentId, ...rest } = row;
    const archived = row.archived || (parentId && sql.get`SELECT archived FROM lib_spaces WHERE id=${parentId}`.archived);
    return { ...rest, ...(parentId && { parentId }), ...(pinnedAt && { pinned: true }),
      ...(parentId && pinnedFiles && { pinnedFiles: JSON.parse(pinnedFiles) }), archived: Boolean(archived), seesOthers: Boolean(row.seesOthers),
      ...(projects.has(row.id) && { kataProject: projects.get(row.id) }), visibleToOthers: Boolean(row.visibleToOthers) };
  }

  function hasContents(id) {
    if (sql.get`SELECT 1 FROM lib_spaces WHERE parentId=${id}
      UNION ALL SELECT 1 FROM lib_threads WHERE spaceId=${id}
      UNION ALL SELECT 1 FROM lib_revisions WHERE spaceId=${id} LIMIT 1`) return true;
    if (spaceFiles?.enabled) {
      if (sql.get`SELECT 1 FROM lib_space_files WHERE spaceId=${id} AND deleted=0 LIMIT 1`) return true;
      const row = sql.get`SELECT * FROM lib_spaces WHERE id=${id}`;
      if (row && spaceFiles.hasDiskContents(spaceInfo(row))) return true;
    }
    return false;
  }

  function allSpaces() {
    return sql.all`SELECT * FROM lib_spaces ORDER BY rowid`.map(spaceInfo);
  }

  function spaces() {
    return sql.all`SELECT * FROM lib_spaces ORDER BY rowid`
      .filter(({ id }) => !id.startsWith('kata-') || projects.has(id) || hasContents(id)).map(spaceInfo);
  }

  function space(id) {
    check(valid(id));
    const row = sql.get`SELECT * FROM lib_spaces WHERE id=${id}`;
    found(row);
    return spaceInfo(row);
  }

  function updateSpace(id, changes) {
    return atomic(() => {
      const current = space(id);
      // A project in an archived Space reads as archived. Save only its own state.
      const own = Boolean(sql.get`SELECT archived FROM lib_spaces WHERE id=${id}`.archived);
      const { name = current.name, archived = own, seesOthers = current.seesOthers,
        visibleToOthers = current.visibleToOthers, description = current.description, parentId = current.parentId,
        storageHostId = current.storageHostId, storageRootId = current.storageRootId, pinned, pinnedFiles } = changes;
      if (pinned !== undefined || pinnedFiles !== undefined) {
        check(projectsEnabled, 503, 'Projects are not enabled here yet.');
        check(['undefined', 'boolean'].includes(typeof pinned));
        check(pinnedFiles === undefined || (current.parentId && Array.isArray(pinnedFiles) && pinnedFiles.length <= 20 && pinnedFiles.every(valid)), 400, 'Pin up to 20 files.');
        if (pinned !== undefined) sql.run`UPDATE lib_spaces SET pinnedAt=${pinned ? new Date().toISOString() : null} WHERE id=${id}`;
        if (pinnedFiles) sql.run`UPDATE lib_spaces SET pinnedFiles=${pinnedFiles.length ? json([...new Set(pinnedFiles)]) : null} WHERE id=${id}`;
      }
      check(valid(name) && typeof archived === 'boolean' && !(id === 'personal' && archived));
      check(!current.kataProject || name === current.name);
      check(typeof seesOthers === 'boolean' && typeof visibleToOthers === 'boolean' && validDescription(description));
      check(storageHostId === null || valid(storageHostId));
      check(storageRootId === null || valid(storageRootId));
      conflict(storageHostId === current.storageHostId && storageRootId === current.storageRootId,
        "Changing a Space's storage location requires moving its files.");
      conflict(!current.parentId || (seesOthers === current.seesOthers && visibleToOthers === current.visibleToOthers),
        'Change these switches on the Space that holds this project.');
      const to = parentId === current.parentId ? null : space(parentId);
      if (to) {
        check(isProject(id) && !isProject(parentId));
        // Its threads come along unless more Spaces could then find them. One the person moved elsewhere stays there.
        const follow = current.visibleToOthers || !to.visibleToOthers;
        const fromSpace = current.parentId ?? id;
        conflict(follow || !sql.get`SELECT 1 FROM lib_threads WHERE spaceId=${id}`, "Move this project's threads to another Space first.");
        if (follow) {
          if (hasProjectColumn) {
            sql.run`UPDATE lib_threads SET spaceId=${parentId}
              WHERE spaceId=${id}
                OR (placedBy=${id} AND (projectId IS NULL OR projectId=${id}) AND spaceId=${fromSpace})`;
          } else {
            sql.run`UPDATE lib_threads SET spaceId=${parentId}
              WHERE spaceId=${id} OR (placedBy=${id} AND spaceId=${fromSpace})`;
          }
        }
        sql.run`UPDATE lib_spaces SET parentId=${parentId} WHERE id=${id}`;
        settle();
      }
      // Display-name updates never rename or move the Space's immutable folderName.
      sql.run`UPDATE lib_spaces SET name=${name.trim()}, archived=${Number(archived)}, description=${description.trim()} WHERE id=${id}`;
      sql.run`UPDATE lib_spaces SET seesOthers=${Number((to ?? { seesOthers }).seesOthers)},
        visibleToOthers=${Number((to ?? { visibleToOthers }).visibleToOthers)} WHERE id=${id} OR parentId=${id}`;
      return space(id);
    });
  }

  function previewProjectMove(id, toParentId) {
    const current = space(id);
    check(isProject(id), 400, 'Only a project can move into a Space.');
    const to = space(toParentId);
    check(!isProject(to.id), 400, 'Choose a Space as the destination.');
    const from = current.parentId ?? id;
    const gained = from === to.id ? [] : sql.all`SELECT id,name FROM lib_spaces WHERE parentId IS NULL AND id IN (
      SELECT reader FROM lib_access WHERE source=${to.id} EXCEPT SELECT reader FROM lib_access WHERE source=${from})`;
    const follow = current.visibleToOthers || !to.visibleToOthers;
    let movingThreads = 0;
    let detachedThreads = 0;
    if (from !== to.id) {
      if (follow) {
        movingThreads = Number((hasProjectColumn
          ? sql.get`SELECT count(*) AS n FROM lib_threads WHERE key->>'source'='seszat' AND NOT EXISTS (SELECT 1 FROM lib_removed r WHERE r.key=lib_threads.key)
              AND (spaceId=${id} OR (placedBy=${id} AND (projectId IS NULL OR projectId=${id}) AND spaceId=${from}))`
          : sql.get`SELECT count(*) AS n FROM lib_threads WHERE key->>'source'='seszat' AND NOT EXISTS (SELECT 1 FROM lib_removed r WHERE r.key=lib_threads.key)
              AND (spaceId=${id} OR (placedBy=${id} AND spaceId=${from}))`
        )?.n ?? 0);
      }
      if (hasProjectColumn) {
        detachedThreads = Number(sql.get`SELECT count(*) AS n FROM lib_threads
          WHERE key->>'source'='seszat' AND NOT EXISTS (SELECT 1 FROM lib_removed r WHERE r.key=lib_threads.key)
            AND projectId=${id} AND spaceId=${from}
            AND (${Number(!follow)} = 1 OR placedBy IS NOT ${id})`?.n ?? 0);
      }
    }
    // Single files put into the project stay where they are, and the project loses them.
    const detachedFiles = from === to.id ? 0 : projectItems(id).length;
    return { id, from, to: to.id, gained, movingThreads, detachedThreads, detachedFiles, follow };
  }

  function createProject({ name, parentId = 'personal', id = null, kataProject = null, description = '' }) {
    check(valid(name) && validDescription(description));
    const parent = space(parentId);
    check(!isProject(parent.id), 400, 'Choose a Space for this project.');
    const trimmed = name.trim();
    const projectId = id ?? ('proj-' + randomUUID());
    check(valid(projectId));
    return atomic(() => {
      const existing = sql.get`SELECT id FROM lib_spaces WHERE id=${projectId}`;
      if (existing) {
        if (kataProject) projects.set(projectId, kataProject);
        return space(projectId);
      }
      const folderName = allocateFolderName(trimmed, parent.storageRootId ?? null);
      if (hasKataNameColumn) {
        sql.run`INSERT INTO lib_spaces(id,name,kataName,description,folderName,folderCreated,parentId,storageHostId,storageRootId,seesOthers,visibleToOthers)
          VALUES (${projectId},${trimmed},${kataProject ?? null},${description.trim()},${folderName},0,${parent.id},${parent.storageHostId ?? null},${parent.storageRootId ?? null},
            ${Number(parent.seesOthers)},${Number(parent.visibleToOthers)})`;
      } else {
        sql.run`INSERT INTO lib_spaces(id,name,description,folderName,folderCreated,parentId,storageHostId,storageRootId,seesOthers,visibleToOthers)
          VALUES (${projectId},${trimmed},${description.trim()},${folderName},0,${parent.id},${parent.storageHostId ?? null},${parent.storageRootId ?? null},
            ${Number(parent.seesOthers)},${Number(parent.visibleToOthers)})`;
      }
      if (projectsEnabled) sql.run`UPDATE lib_spaces SET createdAt=${new Date().toISOString()} WHERE id=${projectId}`;
      if (kataProject) projects.set(projectId, kataProject);
      if (spaceFiles?.enabled) {
        const sp = space(projectId);
        try {
          if (spaceFiles.ensureSpaceFolder(sp)) {
            sql.run`UPDATE lib_spaces SET folderCreated=1 WHERE id=${projectId}`;
            spaceFiles.watchSpace(sp);
          }
        } catch { /* leave folderCreated=0 if root unavailable */ }
      }
      return space(projectId);
    });
  }

  function createSpace({ name, description = '', seesOthers = true, visibleToOthers = true, storageHostId = null, storageRootId = null }) {
    check(valid(name) && validDescription(description) && typeof seesOthers === 'boolean' && typeof visibleToOthers === 'boolean');
    check(storageHostId === null || valid(storageHostId));
    check(storageRootId === null || valid(storageRootId));
    const id = randomUUID();
    const trimmed = name.trim();
    if (spaceFiles?.enabled) {
      const defaults = spaceFiles.getDefaultBinding();
      const targetHost = storageHostId ?? defaults.storageHostId;
      const targetRoot = storageRootId ?? defaults.storageRootId;
      check(spaceFiles.isLocalHost(targetHost) || spaceFiles.isRemoteHostKnown(targetHost),
        400, 'Remote storage hosts are not connected yet.');
      check(spaceFiles.hasHostRoot(targetHost, targetRoot), 404, 'Storage root not found.');
    }
    const folderName = allocateFolderName(trimmed, storageRootId);
    let created = 0;
    if (spaceFiles?.enabled) {
      const probe = { id, name: trimmed, folderName, storageHostId, storageRootId };
      if (spaceFiles.ensureSpaceFolder(probe)) created = 1;
    }
    sql.run`INSERT INTO lib_spaces(id,name,description,seesOthers,visibleToOthers,folderName,storageHostId,storageRootId,folderCreated)
      VALUES (${id},${trimmed},${description.trim()},${Number(seesOthers)},${Number(visibleToOthers)},${folderName},${storageHostId},${storageRootId},${created})`;
    const result = space(id);
    if (spaceFiles?.enabled && created) spaceFiles.watchSpace(result);
    return result;
  }

  function spaceDeletePreview(id, { remoteStats = null, remoteAvailable = true, remoteComputer = null } = {}) {
    const sp = space(id);
    const projectCount = Number(sql.get`SELECT count(*) AS n FROM lib_spaces WHERE parentId=${id}`?.n ?? 0);
    const threadCount = Number(sql.get`SELECT count(*) AS n FROM lib_threads WHERE spaceId=${id}`?.n ?? 0);
    const savedCount = Number(sql.get`SELECT count(*) AS n FROM lib_revisions WHERE spaceId=${id}`?.n ?? 0);
    let fileCount = 0;
    let versions = 0;
    let computer = null;
    let folder = null;
    let available = true;
    if (spaceFiles?.enabled) {
      const binding = spaceFiles.effectiveBinding(sp);
      const localVersions = spaceFiles.countRetainedVersions(id);
      if (spaceFiles.isLocalHost(binding.storageHostId)) {
        try {
          const stats = spaceFiles.spaceStats(sp);
          fileCount = stats.fileCount;
          versions = stats.versions;
          computer = stats.computer;
          folder = stats.folder;
        } catch {
          available = false;
          versions = localVersions;
          computer = spaceFiles.computerInfo();
        }
      } else {
        computer = remoteStats?.computer ?? remoteComputer ?? { id: binding.storageHostId, name: binding.storageHostId };
        if (remoteAvailable && remoteStats) {
          fileCount = Number(remoteStats.fileCount ?? 0);
          versions = localVersions + Number(remoteStats.versions ?? 0);
          folder = remoteStats.folder ?? sp.folderName;
        } else {
          available = false;
          versions = localVersions;
          fileCount = Number(sql.get`SELECT count(*) AS n FROM lib_space_files WHERE spaceId=${id} AND deleted=0`?.n ?? 0);
        }
      }
      if (fileCount === 0) {
        const indexed = Number(sql.get`SELECT count(*) AS n FROM lib_space_files WHERE spaceId=${id} AND deleted=0`?.n ?? 0);
        if (indexed > 0 && !available) fileCount = indexed;
      }
    }
    return {
      id: sp.id,
      name: sp.name,
      archived: sp.archived,
      personal: id === 'personal',
      isProject: projects.has(id),
      blockers: {
        projects: projectCount,
        threads: threadCount,
        files: fileCount,
        saved: savedCount,
      },
      versions,
      computer,
      folder,
      available,
    };
  }

  function deleteSpace(id, options = {}) {
    return atomic(() => {
      const sp = space(id);
      check(id !== 'personal');
      const hasVersionsCheck = options && options.versions !== undefined;
      if (hasVersionsCheck) {
        const preview = spaceDeletePreview(id, options);
        const totalBlockers = preview.blockers.projects + preview.blockers.threads + preview.blockers.files + preview.blockers.saved;
        if (!preview.available || preview.isProject || totalBlockers > 0 || preview.versions !== Number(options.versions)) {
          return { outcome: 'changed', preview };
        }
        spaceFiles?.cleanupSpaceBlobs(id);
        sql.run`DELETE FROM lib_spaces WHERE id=${id}`;
        return { outcome: 'deleted', computer: preview.computer, folder: preview.folder };
      }
      if (spaceFiles?.enabled) {
        const binding = spaceFiles.effectiveBinding(sp);
        if (!spaceFiles.isLocalHost(binding.storageHostId)) {
          conflict(options.remoteAvailable === true && options.remoteStats && Number(options.remoteStats.fileCount ?? 1) === 0,
            'Space storage host is offline or Space is not empty');
        }
      }
      conflict(!projects.has(id) && !hasContents(id), 'Space is not empty');
      // Remove orphaned undo/archive blobs inside NOSTREKA_HOME, never deleting the Space folder on disk.
      spaceFiles?.cleanupSpaceBlobs(id);
      sql.run`DELETE FROM lib_spaces WHERE id=${id}`;
      return true;
    });
  }

  ensureInitialFolders();
  if (spaceFiles?.enabled && options.autoMigrate !== false) {
    const migration = spaceFiles.migrateFromSqlite(allSpaces(), options.migrationOptions);
    if (migration.errors.length) {
      console.warn(`Space file migration deferred ${migration.errors.length} item(s).`);
    }
  }

  const removed = ref => sql.get`SELECT 1 FROM lib_removed WHERE key=${json(ref)}`;
  const rememberRemoval = ref => sql.run`INSERT OR IGNORE INTO lib_removed VALUES (${json(ref)})`;
  // A file deleted from the library by its attachment ID, in every message and fork that shows it. The content hash lets
  // the backup find the conversations it is in.
  const hiddenKey = ({ environmentId, attachmentId, sha256 }) => json({ source: 'seszat', environmentId, fileId: attachmentId, sha256 });
  const hideFile = file => sql.run`INSERT OR IGNORE INTO lib_removed VALUES (${hiddenKey(file)})`;
  const showFile = file => sql.run`DELETE FROM lib_removed WHERE key=${hiddenKey(file)}`;
  // Without a computer it asks for a copy that Tet keeps, which has only the ID.
  const fileHidden = (environmentId, fileId) => Boolean(sql.get`SELECT 1 FROM lib_removed WHERE key->>'fileId'=${fileId}
    AND key->>'threadId' IS NULL AND (${environmentId} IS NULL OR key->>'environmentId'=${environmentId})`);
  // A conversation that came back from a backup lives only here. Its computer no longer lists it.
  const restoredHere = (environmentId, threadId) => Boolean(sql.get`SELECT 1 FROM lib_threads
    WHERE key=${json(threadRef({ source: 'backup', environmentId, threadId }))}`);
  const hiddenFiles = () => sql.all`SELECT key FROM lib_removed WHERE key->>'fileId' IS NOT NULL AND key->>'threadId' IS NULL`
    .map(row => JSON.parse(row.key));
  function originalHidden(ref) {
    if (ref.source === 'seszat') return fileHidden(ref.environmentId, ref.fileId);
    const { environmentId, attachmentId } = archiveAttachment(ref);
    return fileHidden(environmentId, attachmentId);
  }
  // Archived messages as they read now, without the files deleted from the library.
  function visibleMessage(message) {
    const files = message.files.filter(file => !originalHidden({ ...message.ref, fileId: file.id }));
    return files.length === message.files.length ? message : { ...message, files };
  }
  const readMessages = rows => rows.map(row => visibleMessage(JSON.parse(row.body)));
  const allowed = (s, target) => Boolean(valid(s) && target &&
    sql.get`SELECT 1 FROM lib_access WHERE reader=${s} AND source=${target}`);

  function spaceOf(ref, { bindPersonal = false, requireAssignment = false } = {}) {
    const thread = threadRef(ref);
    const at = original(ref);
    if (removed(thread) || (at.messageId && removed({ ...thread, messageId: at.messageId }))
      || (at.fileId && (removed(at) || originalHidden(at)))) return null;
    const source = sourceThread(thread, removed);
    // A reserved ID may not be listed yet. Only a verified root can
    // inherit Personal, and a known foreign thread cannot use an old binding.
    if (source === undefined) return sql.get`SELECT spaceId FROM lib_threads WHERE key=${json(thread)}`?.spaceId ?? null;
    if (!source || (source !== thread && removed(source))) return null;
    const row = sql.get`SELECT spaceId FROM lib_threads WHERE key=${json(source)}`;
    if (!row && requireAssignment) return null;
    if (!row && bindPersonal && source === thread && thread.source === 'seszat') {
      sql.run`INSERT INTO lib_threads(key,spaceId) VALUES (${json(thread)},'personal')`;
    }
    return row?.spaceId ?? (thread.source === 'seszat' ? 'personal' : null);
  }
  // Where the person last kept a conversation, also after it was deleted.
  const savedSpaceOf = ref => sql.get`SELECT spaceId FROM lib_threads WHERE key=${json(threadRef(ref))}`?.spaceId ?? null;
  const canRead = (s, ref) => allowed(s, spaceOf(ref));
  // The computer of a thread that names only itself, when exactly one has it.
  function environmentOf(threadId) {
    if (typeof threadId !== 'string' || !threadId) return null;
    const rows = sql.all`SELECT DISTINCT key->>'environmentId' AS id FROM lib_threads
      WHERE key->>'threadId'=${threadId} AND key->>'source'='seszat' LIMIT 2`;
    return rows.length === 1 ? rows[0].id : null;
  }

  // A restored Tet conversation sits in Personal, and only the person's signed posts keep the Space they were written in.
  // Its other messages count where nothing is hidden. No other restored conversation has signed posts.
  function canReadRestored(s, ref) {
    const thread = json(threadRef(ref));
    const source = sql.get`SELECT body->>'$.post.spaceId' source FROM lib_messages WHERE thread=${thread} AND id=${ref.messageId}`?.source;
    if (source) return allowed(s, source);
    const [posts] = sql.all`SELECT count(*) n, count(*) FILTER (WHERE body->>'$.post.spaceId' NOT IN
      (SELECT source FROM lib_access WHERE reader=${s})) hidden FROM lib_messages WHERE thread=${thread} AND body->>'$.post.spaceId' IS NOT NULL`;
    return !posts.n || (!posts.hidden &&
      !sql.get`SELECT 1 FROM lib_spaces WHERE id NOT IN (SELECT source FROM lib_access WHERE reader=${s})`);
  }

  // A thread belongs to the Space that holds a project, never to the project.
  const holder = s => space(s).parentId ?? s;

  // Only a root thread that merely started in Personal still looks for its Space.
  function unplaced(ref) {
    const thread = threadRef(ref);
    if (thread.source !== 'seszat' || sourceThread(thread, removed) !== thread || spaceOf(thread) !== 'personal') return false;
    return hasProjectColumn
      ? !sql.get`SELECT 1 FROM lib_threads WHERE key=${json(thread)} AND (placedBy IS NOT NULL OR projectId IS NOT NULL)`
      : !sql.get`SELECT 1 FROM lib_threads WHERE key=${json(thread)} AND placedBy IS NOT NULL`;
  }

  function projectOf(ref) {
    if (!hasProjectColumn) return null;
    const thread = threadRef(ref);
    if (removed(thread)) return null;
    const source = sourceThread(thread, removed);
    if (source === null || (source && source !== thread && removed(source))) return null;
    const target = source ?? thread;
    const row = sql.get`SELECT t.projectId FROM lib_threads t
      JOIN lib_spaces p ON p.id=t.projectId AND p.parentId IS NOT NULL AND p.parentId=t.spaceId
      WHERE t.key=${json(target)}`;
    return row?.projectId ?? null;
  }

  function setThreadProject(ref, projectId) {
    check(hasProjectColumn, 503, 'Projects are not enabled here yet.');
    const thread = threadRef(ref);
    const source = sourceThread(thread, removed);
    conflict(source === thread || source === undefined, 'Assign the parent conversation instead.');
    found(!removed(thread));
    return atomic(() => {
      const key = json(continuation(thread) ?? thread);
      const currentSpace = spaceOf(thread) ?? 'personal';
      if (projectId !== null) {
        const proj = space(projectId);
        conflict(proj.parentId === currentSpace, 'Project does not belong to this Space.');
      }
      sql.run`INSERT OR IGNORE INTO lib_threads(key,spaceId) VALUES (${key},${currentSpace})`;
      // A thread taken out of the project that placed it no longer follows that project to another Space. In Personal
      // it is again one that nobody placed.
      sql.run`UPDATE lib_threads SET projectId=${projectId}, placedBy=CASE WHEN placedBy=projectId AND projectId IS NOT ${projectId} THEN IIF(spaceId='personal',NULL,'person') ELSE placedBy END
        WHERE key=${key} OR continuation=${key} OR key IN (SELECT target FROM lib_handoffs WHERE source=${key})`;
      return { spaceId: currentSpace, projectId };
    });
  }

  // The project of a conversation and who chose its Space, as one change can put both back.
  function threadPlace(ref) {
    const thread = threadRef(ref);
    const row = sql.get`SELECT projectId, placedBy FROM lib_threads WHERE key=${json(continuation(thread) ?? thread)}`;
    return { projectId: projectOf(ref), placedBy: row?.placedBy ?? null };
  }

  // Takes a conversation out of `from` and back to where it was before, unless somebody has moved it since.
  function restoreThreadProject(ref, from, before) {
    return atomic(() => {
      if (removed(threadRef(ref)) || projectOf(ref) !== from) return false;
      const thread = threadRef(ref), key = json(continuation(thread) ?? thread), { parentId } = space(from);
      const back = before.projectId && sql.get`SELECT 1 FROM lib_spaces WHERE id=${before.projectId} AND parentId=${parentId}` ? before.projectId : null;
      setThreadProject(ref, back);
      if (before.placedBy === null ? spaceOf(ref) === 'personal' : before.placedBy === 'person' || before.placedBy === back)
        sql.run`UPDATE lib_threads SET placedBy=${before.placedBy} WHERE key=${key} OR continuation=${key}`;
      return true;
    });
  }

  // Returns whether the file was not there yet. `by` lets one change take back only what it added itself.
  function addProjectItem(projectId, itemId, by, folder = false) {
    check(projectsEnabled, 503, 'Projects are not enabled here yet.');
    const { parentId } = space(projectId);
    check(parentId && valid(itemId) && valid(by));
    return sql.run`INSERT OR IGNORE INTO lib_project_items VALUES (${projectId},${itemId},${parentId},${Number(folder)},${by},${new Date().toISOString()})`.changes > 0;
  }
  const removeProjectItem = (projectId, itemId, by) => projectsEnabled &&
    sql.run`DELETE FROM lib_project_items WHERE projectId=${projectId} AND itemId=${itemId} AND addedBy=${by}`.changes > 0;
  const projectItems = projectId => projectsEnabled ? sql.all`SELECT itemId FROM lib_project_files WHERE projectId=${projectId}`.map(row => row.itemId) : [];
  const inProject = itemId => projectsEnabled && !!sql.get`SELECT 1 FROM lib_project_files WHERE itemId=${itemId}`;
  // A file joined with another one stays in its projects under the one that remains.
  const joinProjectItems = (itemId, intoId) => projectsEnabled &&
    sql.run`INSERT OR IGNORE INTO lib_project_items SELECT projectId, ${intoId}, spaceId, folder, addedBy, createdAt FROM lib_project_items WHERE itemId=${itemId}`;
  // The files a conversation delivered that are still in the library.
  const threadItems = ref => sql.get`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lib_deliveries'` ?
    sql.all`SELECT DISTINCT d.itemId FROM lib_deliveries d JOIN lib_revisions r ON r.id=d.itemId
      WHERE d.state='confirmed' AND d.root=${json(threadRef(ref))}`.map(row => row.itemId) : [];

  const itemThreads = id => sql.get`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lib_deliveries'` ?
    sql.all`SELECT DISTINCT root FROM lib_deliveries WHERE itemId=${id} AND root IS NOT NULL`.map(row => JSON.parse(row.root)) : [];

  // The projects of each file: those of the conversations that delivered it and those it was put into. The file itself stays in its Space.
  function deliveredProjects() {
    if (!hasProjectColumn) return new Map();
    const rows = sql.all`SELECT DISTINCT d.itemId, t.projectId FROM lib_deliveries d
      JOIN lib_threads t ON t.key=d.root JOIN lib_spaces p ON p.id=t.projectId AND p.parentId=t.spaceId
      JOIN lib_revisions r ON r.id=d.itemId AND r.spaceId=t.spaceId WHERE d.state='confirmed'`;
    if (projectsEnabled) rows.push(...sql.all`SELECT itemId, projectId FROM lib_project_files`);
    return new Map([...Map.groupBy(rows, row => row.itemId)].map(([id, group]) => [id, [...new Set(group.map(row => row.projectId))]]));
  }

  // When each project was created or last got a file, from a conversation or in its folder. Clients add its conversations.
  function projectActivity() {
    if (!projectsEnabled) return new Map();
    const has = name => sql.get`SELECT 1 FROM sqlite_schema WHERE type='table' AND name=${name}`;
    const rows = [...sql.all`SELECT id, createdAt AS at FROM lib_spaces WHERE parentId IS NOT NULL AND createdAt IS NOT NULL`,
      ...sql.all`SELECT projectId AS id, max(createdAt) AS at FROM lib_project_items GROUP BY projectId`,
      ...(spaceFiles?.enabled ? sql.all`SELECT spaceId AS id, max(updatedAt) AS at FROM lib_space_files WHERE deleted=0 GROUP BY spaceId` : []),
      ...(has('lib_deliveries') ? sql.all`SELECT t.projectId AS id, max(d.createdAt) AS at FROM lib_deliveries d
        JOIN lib_threads t ON t.key=d.root WHERE d.state='confirmed' AND t.projectId IS NOT NULL GROUP BY t.projectId` : [])];
    const latest = new Map();
    for (const { id, at } of rows) if (!latest.has(id) || at > latest.get(id)) latest.set(id, at);
    return latest;
  }

  function projectThreadKeys(projectId) {
    if (!hasProjectColumn) return [];
    return sql.all`SELECT t.key FROM lib_threads t
      JOIN lib_spaces p ON p.id=t.projectId AND p.parentId=t.spaceId
      WHERE t.projectId=${projectId}`.map(row => row.key);
  }

  // The first project an agent works in decides, and the thread then follows that project until the person moves it.
  // Returns the Space the thread moved to.
  function place(ref, project) {
    return atomic(() => {
      if (!unplaced(ref)) return null;
      const to = space(holder(project));
      const key = json(threadRef(ref));
      // Nobody chose this Space, so an archived one stays out. Leaving a hidden Personal would let other Spaces find
      // the thread. A thread changing computers waits until it is there.
      if (to.archived || !space('personal').visibleToOthers ||
        sql.get`SELECT 1 FROM lib_handoffs WHERE source=${key} OR target=${key}`) return null;
      sql.run`INSERT OR IGNORE INTO lib_threads(key,spaceId) VALUES (${key},'personal')`;
      sql.run`UPDATE lib_threads SET spaceId=${to.id}, placedBy=${project} WHERE key=${key} OR continuation=${key}`;
      settle();
      return to.id === 'personal' ? null : to;
    });
  }

  // Work the person handed to Tet stays in the Space where they agreed on it.
  function keep(ref) {
    const thread = threadRef(ref), source = sourceThread(thread, removed) || thread, key = json(source);
    sql.run`INSERT OR IGNORE INTO lib_threads(key,spaceId) VALUES (${key},${spaceOf(source)})`;
    sql.run`UPDATE lib_threads SET placedBy='person' WHERE key=${key} OR continuation=${key}`;
  }

  function assign(ref, s, projectId = null) {
    const thread = threadRef(ref);
    check(thread.source === 'seszat');
    const requested = space(s);
    const resolvedProject = projectId ?? (hasProjectColumn && requested.parentId ? requested.id : null);
    s = requested.parentId ?? requested.id;
    if (resolvedProject !== null) {
      check(hasProjectColumn, 503, 'Projects are not enabled here yet.');
      const proj = space(resolvedProject);
      conflict(proj.parentId === s, 'Project does not belong to this Space.');
    }
    found(!removed(thread));
    if (hasProjectColumn) {
      sql.run`INSERT OR IGNORE INTO lib_threads(key,spaceId,placedBy,projectId)
        VALUES (${json(thread)},${s},${resolvedProject ?? (s === 'personal' ? null : 'person')},${resolvedProject})`;
    } else {
      sql.run`INSERT OR IGNORE INTO lib_threads(key,spaceId,placedBy)
        VALUES (${json(thread)},${s},${s === 'personal' ? null : 'person'})`;
    }
    conflict(spaceOf(thread) === s, 'Thread already assigned');
    return s;
  }

  // Reserve the same ID as Seszat's ThreadImportService. The caller cannot bind an
  // arbitrary existing thread. The home owns this database and issues each nonce once.
  function reserveHandoff(s, from, environmentId) {
    const source = threadRef({ ...from, source: 'seszat' });
    check(valid(environmentId) && source.environmentId !== environmentId);
    return atomic(() => {
      space(s);
      conflict(spaceOf(source, { requireAssignment: true }) === s, 'The thread changed Space.');
      const handoffId = randomUUID().replaceAll('-', '');
      const hash = createHash('sha256').update([source.environmentId, source.threadId, handoffId].join('\n')).digest('hex');
      const ref = threadRef({ source: 'seszat', environmentId, threadId: 'thread:import:' + hash.slice(0, 32) });
      if (hasProjectColumn) {
        sql.run`INSERT INTO lib_threads(key,spaceId,placedBy,projectId)
          SELECT ${json(ref)},spaceId,placedBy,projectId FROM lib_threads WHERE key=${json(source)}`;
      } else {
        sql.run`INSERT INTO lib_threads(key,spaceId,placedBy)
          SELECT ${json(ref)},spaceId,placedBy FROM lib_threads WHERE key=${json(source)}`;
      }
      sql.run`INSERT INTO lib_handoffs VALUES (${handoffId},${json(source)},${json(ref)},${Date.now() + 7 * 86400000})`;
      sql.run`INSERT INTO lib_lookup_off SELECT ${json(ref)} FROM lib_lookup_off WHERE key=${json(source)}`;
      return { ...ref, handoffId };
    });
  }

  function finishHandoff({ handoffId, handoffFrom, environmentId, threadId, arrived }) {
    const source = threadRef({ ...handoffFrom, source: 'seszat' });
    const target = threadRef({ source: 'seszat', environmentId, threadId });
    check(valid(handoffId) && typeof arrived === 'boolean');
    return atomic(() => {
      const result = sql.run`DELETE FROM lib_handoffs WHERE id=${handoffId} AND source=${json(source)} AND target=${json(target)}`;
      if (!result.changes) return false;
      if (arrived) moveContinuation(source, target);
      else {
        sql.run`DELETE FROM lib_threads WHERE key=${json(target)} AND info IS NULL`;
        sql.run`DELETE FROM lib_lookup_off WHERE key=${json(target)}`;
      }
      return true;
    });
  }

  // Conversations in which the person turned lookup_context off. Tet has one conversation, whichever thread holds it now.
  const lookupKey = ref => ref ? json(threadRef(ref)) : 'tet';
  const lookupOff = ref => !!sql.get`SELECT 1 FROM lib_lookup_off WHERE key=${lookupKey(ref)}`;
  function setLookupOff(ref, off) {
    check(typeof off === 'boolean');
    atomic(() => {
      const key = lookupKey(ref);
      // A copy on its way to another computer goes along.
      const keys = [key, ...sql.all`SELECT target FROM lib_handoffs WHERE source=${key}`.map(row => row.target)];
      for (const at of keys) {
        if (off) sql.run`INSERT OR IGNORE INTO lib_lookup_off VALUES (${at})`;
        else sql.run`DELETE FROM lib_lookup_off WHERE key=${at}`;
      }
    });
  }
  function lookupsOff() {
    const keys = sql.all`SELECT key FROM lib_lookup_off`.map(row => row.key);
    return { tet: keys.includes('tet'), threads: keys.filter(key => key !== 'tet').map(key => {
      const { environmentId, threadId } = JSON.parse(key);
      return { environmentId, threadId };
    }) };
  }

  // An imported chat goes along when the thread that continues it moves to another computer.
  function moveContinuation(from, to) {
    const source = json(threadRef({ ...from, source: 'seszat' })), target = json(threadRef({ ...to, source: 'seszat' }));
    return atomic(() => {
      const { changes } = sql.run`UPDATE lib_threads SET continuation=${target} WHERE continuation=${source}`;
      if (changes) {
        if (hasProjectColumn) {
          sql.run`INSERT OR IGNORE INTO lib_threads(key,spaceId,placedBy,projectId)
            SELECT ${target},spaceId,placedBy,projectId FROM lib_threads WHERE key=${source}`;
        } else {
          sql.run`INSERT OR IGNORE INTO lib_threads(key,spaceId,placedBy)
            SELECT ${target},spaceId,placedBy FROM lib_threads WHERE key=${source}`;
        }
      }
      return !!changes;
    });
  }

  function handoffs() {
    // Expiry alone cannot distinguish an abandoned move from one which arrived
    // while all clients were away. Reconcile against a live shell before releasing.
    return sql.all`SELECT id,source,target,expires FROM lib_handoffs`.map(({ id, source, target, expires }) => ({
      handoffFrom: JSON.parse(source), handoffId: id, ...JSON.parse(target), expires,
    }));
  }

  function continuation(ref) {
    const row = sql.get`SELECT continuation FROM lib_threads WHERE key=${json(threadRef(ref))}`;
    return row?.continuation ? JSON.parse(row.continuation) : null;
  }

  // `replaces` names a thread its computer reported as deleted. Its ID can never start again.
  function linkContinuation(ref, liveRef, replaces) {
    return atomic(() => {
      const thread = threadRef(ref);
      const live = threadRef(liveRef);
      check(thread.source !== 'seszat' && live.source === 'seszat');
      const existing = continuation(thread);
      if (existing && !(replaces && json(existing) === json(threadRef(replaces)))) return existing;
      const s = spaceOf(thread);
      found(s);
      // Tet histories can converge on the same contact. Other archive continuations are exclusive.
      const previous = sql.get`SELECT key FROM lib_threads WHERE continuation=${json(live)}`;
      conflict(!previous || (thread.source === 'tet' && JSON.parse(previous.key).source === 'tet'),
        'Continuation already linked');
      const projectId = projectOf(thread);
      assign(live, s, projectId);
      // The new thread carries on this one, so it follows the project only if this one did.
      if (projectId) sql.run`UPDATE lib_threads SET placedBy=(SELECT placedBy FROM lib_threads WHERE key=${json(thread)}) WHERE key=${json(live)}`;
      sql.run`UPDATE lib_threads SET continuation=${json(live)} WHERE key=${json(thread)}`;
      return live;
    });
  }

  function inventory(ref) {
    return sql.all`SELECT id,body->'files' files FROM lib_messages WHERE thread=${json(threadRef(ref))} ORDER BY position`
      .map(row => ({ id: row.id, files: JSON.parse(row.files).map(({ id, missing, sha256 }) =>
        ({ id, missing, sha256 })) }));
  }

  function writeMessage(thread, message, position) {
    const ref = { ...thread, messageId: message.id };
    const { files = [] } = message;
    messageFields(message);
    check(Array.isArray(files));
    const seen = new Set();
    const attachments = [];
    for (const file of files) {
      check(valid(file?.id) && !seen.has(file.id));
      seen.add(file.id);
      const at = { ...ref, fileId: file.id };
      if (!removed(at)) attachments.push(attachment(at, file));
    }
    const body = { ...message, ref, files: attachments.map(file => file.meta), active: false, historical: true };
    const { lastInsertRowid: seq } = sql.run`INSERT INTO lib_messages(thread,id,position,body)
      VALUES (${json(thread)},${message.id},${position},${json(body)})`;
    for (const file of attachments) {
      if (file.bytes) sql.run`INSERT INTO lib_files VALUES (${seq},${file.meta.id},${file.bytes})`;
    }
    const words = [message.id, message.author, message.text, ...attachments.flatMap(file =>
      [file.meta.id, file.meta.name, file.text])].join('\n');
    sql.run`INSERT INTO lib_search(rowid,words) VALUES (${seq},${fold(words)})`;
  }

  function importConversation(snapshot, { spaceId = 'personal', reconcile = true } = {}) {
    return atomic(() => {
      const ref = threadRef(snapshot);
      const key = json(ref);
      const { title, archived = false, project, messages } = snapshot;
      check(ref.source !== 'seszat' && typeof title === 'string' && Array.isArray(messages)
        && typeof archived === 'boolean' && typeof reconcile === 'boolean'
        && (project === undefined || typeof project === 'string'));
      if (removed(ref)) return { ref, spaceId: null, messages: 0, files: 0, missing: 0,
        skipped: messages.length, deleted: true };
      // A backup can name a project that was still a Space of its own.
      spaceId = spaceOf(ref) ?? holder(spaceId);
      const { recordKind, createdAt, updatedAt } = snapshot;
      check(recordKind === undefined || ['conversation', 'group-chat', 'page', 'library'].includes(recordKind));
      const info = json({ ref, title, archived, project, recordKind, originalCreatedAt: createdAt, updatedAt,
        isDocument: recordKind === 'page' || recordKind === 'library' });
      sql.run`INSERT INTO lib_threads(key,spaceId,info) VALUES (${key},${spaceId},${info})
        ON CONFLICT(key) DO UPDATE SET info=excluded.info`;

      // A catch-up page can overlap earlier pages. Preserve old positions and append new IDs.
      const old = reconcile ? new Map(sql.all`SELECT id,body->'files' files FROM lib_messages WHERE thread=${key}`
        .map(row => [row.id, row])) : null;
      let next = reconcile ? 0 : sql.get`SELECT coalesce(max(position)+1,0) n FROM lib_messages WHERE thread=${key}`.n;
      if (reconcile) sql.run`DELETE FROM lib_messages WHERE thread=${key}`;
      const seen = new Set();
      let skipped = 0;
      for (const message of messages) {
        check(valid(message?.id) && !seen.has(message.id));
        seen.add(message.id);
        const at = { ...ref, messageId: message.id };
        const previous = reconcile ? old.get(message.id) : sql.get`SELECT position,body->'files' files
          FROM lib_messages WHERE thread=${key} AND id=${message.id}`;
        if (!reconcile && previous) sql.run`DELETE FROM lib_messages WHERE thread=${key} AND id=${message.id}`;
        if (message.deleted === true || message.hidden === true || message.cleared === true) rememberRemoval(at);
        if (removed(at)) { skipped++; continue; }
        check(message.files === undefined || Array.isArray(message.files));
        if (previous) {
          const ids = new Set((message.files ?? []).map(file => file?.id));
          for (const file of JSON.parse(previous.files)) {
            if (!ids.has(file.id)) rememberRemoval({ ...at, fileId: file.id });
          }
        }
        writeMessage(ref, message, previous?.position ?? next++);
      }
      if (reconcile) {
        for (const id of old.keys()) if (!seen.has(id)) rememberRemoval({ ...ref, messageId: id });
      }
      const current = inventory(ref);
      const files = current.flatMap(message => message.files);
      return { ref, spaceId, messages: current.length, files: files.length,
        missing: files.filter(file => file.missing).length, skipped, deleted: false };
    });
  }

  function remove(ref) {
    return atomic(() => {
      const at = original(ref);
      const thread = threadRef(at);
      const key = json(thread);
      rememberRemoval(at);
      if (!at.messageId) {
        sql.run`DELETE FROM lib_threads WHERE key=${key}`;
        sql.run`UPDATE lib_threads SET continuation=NULL WHERE continuation=${key}`;
      } else if (!at.fileId) {
        sql.run`DELETE FROM lib_messages WHERE thread=${key} AND id=${at.messageId}`;
      } else {
        const row = sql.get`SELECT * FROM lib_messages WHERE thread=${key} AND id=${at.messageId}`;
        if (row) {
          const message = JSON.parse(row.body);
          for (const file of message.files) {
            if (!file.missing && file.id !== at.fileId) {
              const { bytes } = sql.get`SELECT bytes FROM lib_files WHERE seq=${row.seq} AND id=${file.id}`;
              file.base64 = Buffer.from(bytes).toString('base64');
            }
          }
          sql.run`DELETE FROM lib_messages WHERE seq=${row.seq}`;
          writeMessage(thread, message, row.position);
        }
      }
      return true;
    });
  }

  // The home and each work host can be reached over independent channels.
  // A device can join saved placements to its own host listings by both IDs.
  function assignments() {
    if (hasProjectColumn) {
      return sql.all`SELECT t.key,t.spaceId,p.id AS projectId FROM lib_threads t
        LEFT JOIN lib_spaces p ON p.id=t.projectId AND p.parentId IS NOT NULL AND p.parentId=t.spaceId
        WHERE t.key->>'source'='seszat'
          AND NOT EXISTS (SELECT 1 FROM lib_removed r WHERE r.key=t.key)`
        .map(({ key, spaceId, projectId }) => ({ ref: JSON.parse(key), spaceId, ...(projectId && { projectId }) }));
    }
    return sql.all`SELECT key,spaceId FROM lib_threads t WHERE key->>'source'='seszat'
      AND NOT EXISTS (SELECT 1 FROM lib_removed r WHERE r.key=t.key)`
      .map(({ key, spaceId }) => ({ ref: JSON.parse(key), spaceId }));
  }

  function threads(s) {
    if (hasProjectColumn) {
      return sql.all`SELECT t.info,t.spaceId,t.continuation,p.id AS projectId,(SELECT body->>'createdAt' FROM lib_messages
        WHERE thread=t.key ORDER BY position DESC LIMIT 1) createdAt FROM lib_threads t
        LEFT JOIN lib_spaces p ON p.id=t.projectId AND p.parentId IS NOT NULL AND p.parentId=t.spaceId
        WHERE t.info IS NOT NULL AND t.spaceId IN (SELECT source FROM lib_access WHERE reader=${s})
        ORDER BY createdAt DESC`.map(({ info, spaceId, createdAt, continuation, projectId }) =>
          ({ ...JSON.parse(info), spaceId, ...(projectId && { projectId }), createdAt, live: JSON.parse(continuation) }));
    }
    return sql.all`SELECT info,spaceId,continuation,(SELECT body->>'createdAt' FROM lib_messages
      WHERE thread=key ORDER BY position DESC LIMIT 1) createdAt FROM lib_threads
      WHERE info IS NOT NULL AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s})
      ORDER BY createdAt DESC`.map(({ info, spaceId, createdAt, continuation }) =>
        ({ ...JSON.parse(info), spaceId, createdAt, live: JSON.parse(continuation) }));
  }

  // Keep the original message IDs as cursors. Catch-up imports can replace rows
  // and reorder positions, so neither SQLite row IDs nor offsets are stable.
  function page(s, ref, { before, limit = 80 } = {}) {
    if (!canRead(s, ref)) return null;
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 500);
    const key = json(threadRef(ref));
    const row = sql.get`SELECT info,spaceId FROM lib_threads WHERE key=${key}`;
    if (!row?.info) return null;
    let end = Number.MAX_SAFE_INTEGER;
    if (before || ref.messageId) {
      const cursor = sql.get`SELECT position FROM lib_messages
        WHERE thread=${key} AND id=${before ?? ref.messageId}`;
      if (!cursor) return null;
      end = before ? cursor.position : cursor.position + Math.ceil(limit / 2);
    }
    const rows = sql.all`SELECT body FROM lib_messages WHERE thread=${key} AND position<${end}
      ORDER BY position DESC LIMIT ${limit + 1}`;
    return { ...JSON.parse(row.info), spaceId: row.spaceId, hasOlder: rows.length > limit,
      messages: readMessages(rows.slice(0, limit).reverse()) };
  }

  function passage(key, position, before, after) {
    check([before, after].every(n => Number.isSafeInteger(n) && n >= 0));
    if (!before && !after) return { before: [], after: [] };
    return {
      before: readMessages(sql.all`SELECT body FROM lib_messages WHERE thread=${key} AND position<${position}
        ORDER BY position DESC LIMIT ${before}`.reverse()),
      after: readMessages(sql.all`SELECT body FROM lib_messages WHERE thread=${key} AND position>${position}
        ORDER BY position LIMIT ${after}`),
    };
  }

  function open(s, ref, { before = 10, after = 10 } = {}) {
    if (!canRead(s, ref)) return null;
    const key = json(threadRef(ref));
    const row = sql.get`SELECT info,spaceId,(SELECT body->>'createdAt' FROM lib_messages
      WHERE thread=${key} ORDER BY position DESC LIMIT 1) createdAt FROM lib_threads WHERE key=${key}`;
    if (!row?.info) return null;
    let messages;
    if (ref.messageId) {
      const hit = sql.get`SELECT body,position FROM lib_messages WHERE thread=${key} AND id=${ref.messageId}`;
      if (!hit) return null;
      const around = passage(key, hit.position, before, after);
      messages = [...around.before, ...readMessages([hit]), ...around.after];
    } else {
      messages = readMessages(sql.all`SELECT body FROM lib_messages WHERE thread=${key} ORDER BY position`);
    }
    return { ...JSON.parse(row.info), spaceId: row.spaceId, createdAt: row.createdAt, messages };
  }

  function file(s, ref) {
    check(valid(ref?.fileId));
    const message = open(s, ref, { before: 0, after: 0 })?.messages[0];
    const meta = message?.files.find(file => file.id === ref.fileId);
    if (!meta || meta.missing) return meta ?? null;
    const { bytes } = sql.get`SELECT bytes FROM lib_files f JOIN lib_messages m USING(seq)
      WHERE m.thread=${json(threadRef(ref))} AND m.id=${ref.messageId} AND f.id=${ref.fileId}`;
    return { ...meta, ...attachmentRef(spaceOf(ref), meta), base64: Buffer.from(bytes).toString('base64') };
  }

  function fileSize(ref) {
    return sql.get`SELECT length(bytes) n FROM lib_files f JOIN lib_messages m USING(seq)
      WHERE m.thread=${json(threadRef(ref))} AND m.id=${ref.messageId} AND f.id=${ref.fileId}`?.n;
  }

  function revision(row) {
    if (!row) return null;
    const item = { ...JSON.parse(row.data), spaceId: row.spaceId };
    if (row.bytes) item.base64 = Buffer.from(row.bytes).toString('base64');
    return item;
  }

  function spaceFileToItem(row) {
    return {
      id: row.itemId,
      revisionId: row.revisionId,
      spaceId: row.spaceId,
      name: row.relPath,
      kind: row.kind,
      mime: row.mime,
      sha256: row.sha256,
      searchable: row.searchable,
      createdAt: row.updatedAt,
      dataless: Boolean(row.dataless),
    };
  }

  function items(s, project = null) {
    const revRows = sql.all`SELECT data,spaceId FROM lib_revisions WHERE seq IN (
      SELECT max(seq) FROM lib_revisions WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${s})
        AND (${project} IS NULL OR spaceId=${project}) GROUP BY id) ORDER BY seq DESC`.map(revision);
    if (!spaceFiles?.enabled) return revRows;
    const migratedIds = new Set(
      sql.all`SELECT itemId FROM lib_file_migrations WHERE status='done'`.map(row => row.itemId),
    );
    const live = revRows.filter(row => !migratedIds.has(row.id));
    const seen = new Set(live.map(row => row.id));
    for (const row of sql.all`SELECT * FROM lib_space_files
      WHERE deleted=0 AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s})
        AND (${project} IS NULL OR spaceId=${project})
      ORDER BY updatedAt DESC`) {
      if (!seen.has(row.itemId)) {
        live.push(spaceFileToItem(row));
        seen.add(row.itemId);
      }
    }
    return live;
  }

  // The Space tab and the agent tools address the same current revision by name.
  function documents(s) {
    if (spaceFiles?.enabled) {
      function requireProjectSpace() {
        const sp = space(s);
        found(projects.has(s));
        return sp;
      }
      return {
        list() {
          const sp = requireProjectSpace();
          const { entries } = spaceFiles.list(sp, '');
          return entries
            .filter(entry => entry.kind === 'file' && !entry.conflict && documentType(entry.name))
            .map(({ name, revisionId, itemId }) => ({ name, ...(itemId ? { itemId } : {}), revisionId }))
            .sort((a, b) => Number(b.name === 'decisions.md') - Number(a.name === 'decisions.md')
              || a.name.localeCompare(b.name));
        },
        read(name, revisionId, { itemId } = {}) {
          const sp = requireProjectSpace();
          const cleanItemId = itemId !== undefined && itemId !== null ? String(itemId).trim() : null;
          if (cleanItemId !== null) {
            check(valid(itemId) && cleanItemId.length <= 128);
            const result = spaceFiles.read(sp, undefined, { itemId: cleanItemId, revisionId: revisionId ?? null, allowHydrate: false });
            found(result.itemId === cleanItemId);
            const mime = documentType(result.name);
            found(mime);
            const binary = !mime.startsWith('text/');
            const docName = result.path ?? result.name;
            const versionMeta = result.currentRevisionId !== undefined
              ? { currentRevisionId: result.currentRevisionId, isCurrent: result.isCurrent ?? (result.revisionId === result.currentRevisionId) }
              : {};
            if (binary) {
              const base64 = typeof result.base64 === 'string' ? result.base64 : Buffer.from(result.text ?? '', 'utf8').toString('base64');
              return { name: docName, itemId: result.itemId, revisionId: result.revisionId, ...versionMeta, mime, base64 };
            }
            const text = result.text ?? (typeof result.base64 === 'string' ? Buffer.from(result.base64, 'base64').toString('utf8') : '');
            return { name: docName, itemId: result.itemId, revisionId: result.revisionId, ...versionMeta, text };
          }
          check(valid(name) && documentType(name));
          const mime = documentType(name);
          const binary = !mime.startsWith('text/');
          const result = spaceFiles.read(sp, name, { revisionId: revisionId ?? null, allowHydrate: false, asBase64: binary });
          const identity = typeof result.itemId === 'string' && result.itemId ? { itemId: result.itemId } : {};
          const versionMeta = result.currentRevisionId !== undefined
            ? { currentRevisionId: result.currentRevisionId, isCurrent: result.isCurrent ?? (result.revisionId === result.currentRevisionId) }
            : {};
          if (binary) return { name, ...identity, revisionId: result.revisionId, ...versionMeta, mime, base64: result.base64 };
          return { name, ...identity, revisionId: result.revisionId, ...versionMeta, text: result.text };
        },
        write({ name, text, base64, baseRevisionId }) {
          const sp = requireProjectSpace();
          check(valid(name) && documentType(name));
          const mime = documentType(name);
          const binary = !mime.startsWith('text/');
          check(binary ? typeof base64 === 'string' && text === undefined : typeof text === 'string' && base64 === undefined,
            400, binary ? 'Provide base64 only for this file.' : 'Provide text only for this document.');
          const written = spaceFiles.writeSync(sp, name, { text, base64, baseRevisionId });
          return { name, ...(written.itemId ? { itemId: written.itemId } : {}), revisionId: written.revisionId };
        },
      };
    }
    function rows() {
      found(projects.has(s));
      return items(s, s).filter(projectDocument);
    }
    const info = ({ id, name, revisionId }) => ({ name, ...(id ? { itemId: id } : {}), revisionId });
    function lookup(name) {
      check(valid(name) && documentType(name));
      const matches = rows().filter(row => row.name === name);
      conflict(matches.length <= 1, 'Multiple documents have this name.');
      return matches[0];
    }
    return {
      list() {
        return rows().map(info).sort((a, b) => Number(b.name === 'decisions.md') - Number(a.name === 'decisions.md')
          || a.name.localeCompare(b.name));
      },
      read(name, revisionId, { itemId } = {}) {
        const cleanItemId = itemId !== undefined && itemId !== null ? String(itemId).trim() : null;
        let current;
        if (cleanItemId !== null) {
          check(valid(itemId) && cleanItemId.length <= 128);
          current = rows().find(row => row.id === cleanItemId);
        } else {
          current = lookup(name);
        }
        found(current);
        const entry = item(s, current.id, revisionId);
        found(entry && projectDocument(entry) && (cleanItemId !== null || entry.name === name));
        const mime = documentType(current.name);
        const versionMeta = revisionId
          ? { currentRevisionId: current.revisionId, isCurrent: entry.revisionId === current.revisionId }
          : {};
        const header = info({ ...entry, name: current.name });
        if (!mime.startsWith('text/')) return { ...header, ...versionMeta, mime, base64: entry.base64 };
        return { ...header, ...versionMeta, text: entry.text ?? Buffer.from(entry.base64, 'base64').toString('utf8') };
      },
      write({ name, text, base64, baseRevisionId }) {
        const current = lookup(name);
        const mime = documentType(name);
        const binary = !mime.startsWith('text/');
        check(binary ? typeof base64 === 'string' && text === undefined : typeof text === 'string' && base64 === undefined,
          400, binary ? 'Provide base64 only for this file.' : 'Provide text only for this document.');
        conflict((current?.revisionId ?? null) === baseRevisionId, 'Revision changed. Read the document again.');
        const input = current ? { id: current.id, baseRevisionId } : {};
        if (mime === 'text/markdown') return info(note(s, { ...input, name, text }));
        const bytes = binary ? Buffer.from(base64, 'base64') : Buffer.from(text);
        if (binary) check(bytes.toString('base64') === base64, 400, 'Invalid base64.');
        return info(append(s, input, { kind: 'document', name, mime,
          sha256: createHash('sha256').update(bytes).digest('hex'), searchable: binary ? 'name' : 'text' }, text, bytes));
      },
    };
  }

  function versionHistory(s) {
    const rows = sql.all`SELECT id,revisionId,data->>'name' AS name,data->>'createdAt' AS createdAt,data->>'version' AS version
      FROM lib_revisions WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) ORDER BY seq DESC`;
    if (spaceFiles?.enabled) {
      const seen = new Set(rows.map(r => `${r.id}\0${r.revisionId}`));
      for (const row of sql.all`SELECT itemId AS id, revisionId, relPath AS name, updatedAt AS createdAt
        FROM lib_space_files WHERE deleted=0 AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s})
        ORDER BY updatedAt DESC`) {
        if (!seen.has(`${row.id}\0${row.revisionId}`)) {
          rows.unshift(row);
          seen.add(`${row.id}\0${row.revisionId}`);
        }
      }
      for (const row of sql.all`SELECT itemId AS id, revisionId, relPath AS name, createdAt
        FROM lib_space_undo WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${s})
        ORDER BY seq DESC`) {
        if (!seen.has(`${row.id}\0${row.revisionId}`)) {
          rows.push(row);
          seen.add(`${row.id}\0${row.revisionId}`);
        }
      }
    }
    return Map.groupBy(rows, row => row.id);
  }

  function versions(s, id) {
    const revRows = sql.all`SELECT data,spaceId FROM lib_revisions WHERE id=${id}
      AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) ORDER BY seq DESC`.map(revision);
    if (!spaceFiles?.enabled) return revRows;
    const out = [];
    const seen = new Set();
    const sf = sql.get`SELECT * FROM lib_space_files WHERE itemId=${id} AND deleted=0
      AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) LIMIT 1`;
    if (sf) {
      out.push(spaceFileToItem(sf));
      seen.add(sf.revisionId);
    }
    for (const u of sql.all`SELECT * FROM lib_space_undo WHERE itemId=${id}
      AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) ORDER BY seq DESC`) {
      if (seen.has(u.revisionId)) continue;
      seen.add(u.revisionId);
      out.push({ id: u.itemId, revisionId: u.revisionId, spaceId: u.spaceId, name: u.relPath,
        kind: u.mime === 'text/markdown' ? 'note' : 'document', mime: u.mime, sha256: u.sha256,
        searchable: 'text', createdAt: u.createdAt });
    }
    for (const r of revRows) {
      if (seen.has(r.revisionId)) continue;
      seen.add(r.revisionId);
      out.push(r);
    }
    return out;
  }

  // A correction can file a version under another document (file-history.mjs). Its old address keeps opening exactly that
  // version. Without a version, only a document that was merged as a whole leads on.
  function itemOf(id, revisionId) {
    const row = revisionId
      ? sql.get`SELECT r.id FROM lib_moved_revisions m JOIN lib_revisions r USING(revisionId)
          WHERE m.itemId=${id} AND m.revisionId=${revisionId}`
      : sql.get`SELECT r.id FROM lib_moved_revisions m JOIN lib_revisions r USING(revisionId)
          WHERE m.itemId=${id} AND m.whole AND NOT EXISTS (SELECT 1 FROM lib_revisions WHERE id=${id}) ORDER BY r.seq DESC LIMIT 1`;
    return row?.id ?? id;
  }

  // One exact version without its content.
  const version = (s, id, revisionId) => versions(s, itemOf(id, revisionId)).find(row => row.revisionId === revisionId);

  function item(s, id, revisionId) {
    const requested = revisionId ?? null;
    if (spaceFiles?.enabled) {
      const sf = sql.get`SELECT * FROM lib_space_files WHERE itemId=${id} AND deleted=0
        AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) LIMIT 1`;
      if (sf) {
        if (requested && requested !== sf.revisionId) {
          const undo = spaceFiles.readUndoByRevision(sf.spaceId, requested, sf.relPath);
          if (undo) {
            const base = { id: sf.itemId, revisionId: undo.revisionId, spaceId: sf.spaceId, name: sf.relPath,
              kind: sf.kind, mime: undo.mime, sha256: undo.sha256, searchable: 'text', createdAt: undo.createdAt };
            return sf.kind === 'note' && !undo.binary ? { ...base, text: undo.text } : { ...base, base64: undo.bytes.toString('base64') };
          }
          const archived = spaceFiles.readArchiveBlob(sf.spaceId, requested, { itemId: sf.itemId, relPath: sf.relPath });
          if (archived) {
            return { id: sf.itemId, revisionId: requested, spaceId: sf.spaceId, name: sf.relPath,
              kind: sf.kind, mime: archived.mime, sha256: archived.sha256,
              searchable: sf.searchable, createdAt: archived.createdAt, base64: archived.bytes.toString('base64') };
          }
          return null;
        } else if (!sf.deleted) {
          const sp = space(sf.spaceId);
          const read = spaceFiles.read(sp, sf.relPath, { allowHydrate: false, asBase64: sf.kind !== 'note' });
          const base = { id: sf.itemId, revisionId: read.revisionId, spaceId: sf.spaceId, name: sf.relPath,
            kind: sf.kind, mime: read.mime, sha256: read.sha256, searchable: sf.searchable, createdAt: sf.updatedAt };
          return read.text !== undefined ? { ...base, text: read.text } : { ...base, base64: read.base64 };
        }
      }
    }
    const row = sql.get`SELECT data,spaceId,bytes FROM lib_revisions WHERE id=${itemOf(id, requested)}
      AND (${requested} IS NULL OR revisionId=${requested})
      AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) ORDER BY seq DESC LIMIT 1`;
    if (!row) return null;
    const entry = revision(row);
    if (spaceFiles?.enabled && entry.migratedRelPath && entry.text === undefined && entry.base64 === undefined) {
      const undo = spaceFiles.readUndoByRevision(entry.spaceId, entry.revisionId, entry.migratedRelPath);
      if (undo) {
        return entry.kind === 'note' && !undo.binary ? { ...entry, text: undo.text } : { ...entry, base64: undo.bytes.toString('base64') };
      }
      const archived = spaceFiles.readArchiveBlob(entry.spaceId, entry.revisionId, {
        itemId: entry.id,
        relPath: entry.migratedRelPath,
      });
      if (archived) return { ...entry, base64: archived.bytes.toString('base64') };
      return null;
    }
    return entry;
  }

  function latest(s, id, baseRevisionId) {
    check(valid(id) && valid(baseRevisionId));
    const row = sql.get`SELECT data FROM lib_revisions WHERE id=${id} AND spaceId=${s} ORDER BY seq DESC LIMIT 1`;
    found(row);
    const current = JSON.parse(row.data);
    conflict(current.revisionId === baseRevisionId, 'Revision changed. Compare or save a separate copy.');
    return current;
  }

  function append(s, { id, baseRevisionId }, fields, content = '', bytes = null, saveKey = null) {
    space(s);
    if (id !== undefined) check(latest(s, id, baseRevisionId).kind === fields.kind);
    else check(baseRevisionId === undefined);
    const data = { ...fields, id: id ?? randomUUID(), revisionId: randomUUID(), createdAt: new Date().toISOString() };
    const words = fold([data.name, data.text, data.statement?.text, data.statement?.author, content].join('\n'));
    sql.run`INSERT INTO lib_revisions(id,revisionId,spaceId,data,words,bytes,saveKey)
      VALUES (${data.id},${data.revisionId},${s},${json(data)},${words},${bytes},${saveKey})`;
    return { ...data, spaceId: s };
  }

  function uniqueNotePath(sp, displayName) {
    const raw = sanitizeFileName(displayName, { appendMd: true });
    const existing = new Set(spaceFiles.list(sp, '').entries.map(e => e.name.normalize('NFC').toLowerCase()));
    if (!existing.has(raw.normalize('NFC').toLowerCase())) return raw;
    const dot = raw.lastIndexOf('.');
    const stem = dot > 0 ? raw.slice(0, dot) : raw;
    const ext = dot > 0 ? raw.slice(dot) : '.md';
    let n = 2;
    while (existing.has(`${stem}-${n}${ext}`.normalize('NFC').toLowerCase())) n++;
    return `${stem}-${n}${ext}`;
  }

  function note(s, { name, text, refs = [], id, baseRevisionId }) {
    return atomic(() => {
      check(valid(name) && typeof text === 'string' && Array.isArray(refs));
      const links = refs.map(original);
      for (const ref of links) found(canRead(s, ref));
      if (spaceFiles?.enabled) {
        const sp = space(s);
        if (id !== undefined) {
          const sf = sql.get`SELECT * FROM lib_space_files WHERE itemId=${id} AND spaceId=${s} AND deleted=0 LIMIT 1`;
          if (sf) {
            check(sf.kind === 'note');
            const written = spaceFiles.writeSync(sp, sf.relPath, { text, baseRevisionId, preserveItemId: id });
            return { id, revisionId: written.revisionId, spaceId: s, name: sf.relPath, kind: 'note',
              text, refs: links, createdAt: written.updatedAt };
          }
          if (sql.get`SELECT 1 FROM lib_file_migrations WHERE itemId=${id} AND status='done'`) {
            found(false);
          }
        } else if (links.length === 0) {
          check(baseRevisionId === undefined);
          const relPath = uniqueNotePath(sp, name);
          const written = spaceFiles.writeSync(sp, relPath, { text, baseRevisionId: null });
          return { id: written.itemId, revisionId: written.revisionId, spaceId: s, name: written.path,
            kind: 'note', text, refs: [], createdAt: written.updatedAt };
        }
      }
      return append(s, { id, baseRevisionId }, { kind: 'note', name, text, refs: links });
    });
  }

  // Bytes and words are always read from the original or supplied by the trusted SDK adapter.
  function save(s, input, live = {}) {
    return atomic(() => {
      if (spaceFiles?.enabled && input.id !== undefined) {
        conflict(!sql.get`SELECT 1 FROM lib_space_files WHERE itemId=${input.id}`,
          'Cannot replace a Space file with a conversation proof.');
      }
      const fileRef = original(input.fileRef);
      const at = input.statementRef ? original(input.statementRef) : null;
      check(fileRef.fileId && (!at || (at.messageId && !at.fileId)));
      const saveKey = json([fileRef, at]);
      const retry = sql.get`SELECT spaceId,data FROM lib_revisions WHERE spaceId=${s} AND saveKey=${saveKey}`;
      if (retry) return revision(retry);
      found(canRead(s, fileRef));
      const source = fileRef.source === 'seszat' ? live.file : file(s, fileRef);
      found(source?.id === fileRef.fileId && !source.missing);
      const { meta, bytes, text } = attachment(fileRef, source);
      found(bytes);
      const fields = { kind: 'document', name: meta.name, mime: meta.mime, sha256: meta.sha256,
        searchable: meta.searchable, fileRef };
      if (at) {
        found(canRead(s, at));
        const message = at.source === 'seszat' ? live.statement : open(s, at, { before: 0, after: 0 })?.messages[0];
        found(message?.id === at.messageId);
        fields.statement = { ref: at, ...messageFields(message) };
      }
      return append(s, input, fields, text, bytes, saveKey);
    });
  }

  function undo(s, id, revisionId) {
    return atomic(() => {
      if (spaceFiles?.enabled) {
        const sf = sql.get`SELECT * FROM lib_space_files WHERE itemId=${id} AND spaceId=${s} AND deleted=0 LIMIT 1`;
        if (sf) {
          check(valid(id) && valid(revisionId));
          conflict(sf.revisionId === revisionId, 'Revision changed. Compare or save a separate copy.');
          const prev = sql.get`SELECT revisionId FROM lib_space_undo
            WHERE spaceId=${s} AND itemId=${id} AND relPath=${sf.relPath} AND revisionId!=${revisionId} ORDER BY seq DESC LIMIT 1`;
          if (prev) {
            spaceFiles.restoreUndoSync(space(s), sf.relPath, prev.revisionId, { baseRevisionId: revisionId });
          } else {
            const currentUndo = sql.get`SELECT created FROM lib_space_undo WHERE spaceId=${s} AND revisionId=${revisionId}`;
            conflict(Boolean(currentUndo?.created), 'No previous version available to undo.');
            spaceFiles.remove(space(s), sf.relPath, { baseRevisionId: revisionId });
          }
          return true;
        }
        if (sql.get`SELECT 1 FROM lib_file_migrations WHERE itemId=${id} AND status='done'`) {
          found(false);
        }
      }
      latest(s, id, revisionId);
      sql.run`DELETE FROM lib_revisions WHERE revisionId=${revisionId}`;
      return true;
    });
  }

  function move(target, to, { commit = false } = {}) {
    return atomic(() => {
      check(typeof commit === 'boolean');
      const isItem = typeof target === 'string';
      const ref = isItem ? null : threadRef(target);
      // A thread on a computer the home cannot reach now has no known parent.
      const source = ref && sourceThread(ref);
      if (ref) conflict(source === ref || source === undefined, 'Move the parent conversation instead.');
      const sfRow = isItem && spaceFiles?.enabled
        ? sql.get`SELECT spaceId FROM lib_space_files WHERE itemId=${target} AND deleted=0 LIMIT 1` : null;
      const from = isItem ? (sfRow?.spaceId ?? sql.get`SELECT spaceId FROM lib_revisions WHERE id=${target}`?.spaceId) : spaceOf(ref) ?? (source === undefined && !removed(ref) ? 'personal' : null);
      found(from);
      if (ref) to = holder(to);
      space(to);
      const gained = sql.all`SELECT id,name FROM lib_spaces WHERE parentId IS NULL AND id IN (
        SELECT reader FROM lib_access WHERE source=${to} EXCEPT SELECT reader FROM lib_access WHERE source=${from})`;
      const unavailable = new Map();
      if (isItem) {
        if (commit && from !== to) {
          if (sfRow) spaceFiles.moveAcrossSpaces(space(from), space(to), target);
          sql.run`UPDATE lib_revisions SET spaceId=${to} WHERE id=${target}`;
        }
      } else {
        // The archived prefix and live replies form one conversation in either direction.
        const key = json(continuation(ref) ?? ref);
        const moving = new Set([key, ...sql.all`SELECT key FROM lib_threads WHERE continuation=${key}`
          .map(row => row.key)]);
        for (const row of sql.all`SELECT data FROM lib_revisions
          WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${from})
          AND spaceId NOT IN (SELECT source FROM lib_access WHERE reader=${to}) ORDER BY seq`) {
          const { id, name, fileRef, statement, refs = [] } = JSON.parse(row.data);
          if ([fileRef, statement?.ref, ...refs].some(link => {
            const at = link && threadRef(link), root = at && sourceThread(at);
            return at && moving.has(json(root === undefined ? at : root));
          })) {
            unavailable.set(id, { id, name });
          }
        }
        const currentProjectId = hasProjectColumn ? projectOf(ref) : null;
        const clearsProject = currentProjectId && from !== to ? space(currentProjectId).name : undefined;
        if (commit && from !== to) {
          if (ref.source === 'seszat') assign(ref, from);
          // A copy on its way to another computer goes along.
          if (hasProjectColumn) {
            sql.run`UPDATE lib_threads SET spaceId=${to}, placedBy='person', projectId=NULL WHERE key=${key} OR continuation=${key}
              OR key IN (SELECT target FROM lib_handoffs WHERE source=${key})`;
          } else {
            sql.run`UPDATE lib_threads SET spaceId=${to}, placedBy='person' WHERE key=${key} OR continuation=${key}
              OR key IN (SELECT target FROM lib_handoffs WHERE source=${key})`;
          }
        }
        return { from, to, gained, unavailable: [...unavailable.values()], ...(clearsProject && { clearsProject }), committed: commit };
      }
      return { from, to, gained, unavailable: [...unavailable.values()], committed: commit };
    });
  }

  // A delivered version lives in a library root. The catalog keeps where, never the bytes. Its save key also keeps
  // `migrateFromSqlite` in this and earlier releases from copying it into the Space folder.
  function deliver(s, { id, baseRevisionId, saveKey, name, mime, sha256, size, version, stored }) {
    check(valid(saveKey) && valid(name) && valid(mime) && stored);
    return append(s, { id, baseRevisionId }, { kind: 'document', name, mime, sha256, size, searchable: 'name', version, stored }, '', null, saveKey);
  }

  // What the source knows about a version that was imported later. The earliest known time counts, so repeating an import
  // or importing another copy never makes a file look newer. Returns whether anything changed.
  function describe(revisionId, { name, createdAt }) {
    const row = sql.get`SELECT seq,data FROM lib_revisions WHERE revisionId=${revisionId}`;
    if (!row) return false;
    const data = JSON.parse(row.data), at = Date.parse(createdAt);
    const earlier = at > 0 && at < Date.parse(data.createdAt), renamed = valid(name) && name !== data.name;
    if (!data.stored || (!earlier && !renamed)) return false;
    if (earlier) data.createdAt = new Date(at).toISOString();
    if (renamed) data.name = name;
    sql.run`UPDATE lib_revisions SET data=${json(data)},words=${fold(data.name)} WHERE seq=${row.seq}`;
    return true;
  }

  function reference(row) {
    // The row has already passed the reader's access check. Only look up its head in that same Space.
    const live = spaceFiles?.enabled && sql.get`SELECT revisionId FROM lib_space_files
      WHERE spaceId=${row.spaceId} AND itemId=${row.id} AND deleted=0`;
    const head = live || sql.get`SELECT revisionId FROM lib_revisions
      WHERE spaceId=${row.spaceId} AND id=${row.id} ORDER BY seq DESC LIMIT 1`;
    return catalogRef(row, head?.revisionId);
  }

  function searchItem(row) {
    const item = revision(row);
    const project = projects.get(item.spaceId);
    if (!project || !projectDocument(item)) return { item };
    // Keep old revisions available by their exact citation, never as current decisions.
    if (sql.get`SELECT 1 FROM lib_revisions WHERE id=${item.id} AND seq>${row.seq}`) return;
    if (item.kind === 'document') {
      if (item.searchable !== 'text') return { item };
      const { bytes } = sql.get`SELECT bytes FROM lib_revisions WHERE seq=${row.seq}`;
      if (bytes == null) return;
      item.text = Buffer.from(bytes).toString('utf8');
    }
    return { item, project };
  }

  function reconcileSpaceFiles(reader = null) {
    if (!spaceFiles?.enabled) return false;
    const rows = reader
      ? sql.all`SELECT * FROM lib_spaces WHERE id IN (SELECT source FROM lib_access WHERE reader=${reader})`
      : sql.all`SELECT * FROM lib_spaces`;
    let any = false;
    for (const row of rows) {
      if (spaceFiles.reconcileSpace(spaceInfo(row))) any = true;
    }
    return any;
  }

  function searchSpaceFileRow(row) {
    if (!spaceFiles?.enabled || !row || row.deleted || row.dataless) return null;
    const sp = space(row.spaceId);
    const item = spaceFileToItem(row);
    if (row.searchable === 'text') {
      const text = spaceFiles.readTextForEmbedding(sp, row);
      if (text === null) return null;
      item.text = text;
    }
    const project = projects.get(row.spaceId);
    if (project && row.searchable === 'text') return { item, project };
    return { item };
  }

  function readHit(s, ref, { before, after }) {
    if (ref.source === 'library') {
      if (spaceFiles?.enabled) {
        const sf = sql.get`SELECT * FROM lib_space_files WHERE itemId=${ref.threadId} AND revisionId=${ref.messageId}
          AND deleted=0 AND dataless=0 AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) LIMIT 1`;
        if (sf) return searchSpaceFileRow(sf);
        if (sql.get`SELECT 1 FROM lib_file_migrations WHERE itemId=${ref.threadId} AND status='done'`) return null;
      }
      const row = sql.get`SELECT seq,data,spaceId FROM lib_revisions WHERE id=${itemOf(ref.threadId, ref.messageId)} AND revisionId=${ref.messageId}
        AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s})`;
      return row && searchItem(row);
    }
    const entry = open(s, ref, { before, after });
    if (!entry) return null;
    const index = entry.messages.findIndex(message => message.id === ref.messageId);
    if (index < 0) return null;
    return { ref, title: entry.title, message: entry.messages[index],
      before: entry.messages.slice(0, index), after: entry.messages.slice(index + 1) };
  }

  function search(s, query, { thread, limit = 30, before = 1, after = 1 } = {}) {
    check(typeof query === 'string' && !query.includes('\0') && Number.isSafeInteger(limit) && limit >= 0);
    // Every word must occur somewhere, like a Seszat message search.
    const words = [...new Set(fold(query).split(/\s+/u).filter(Boolean))];
    if (!words.length || !limit) return [];
    const contains = text => words.every(word => text.includes(word));
    // SQL narrows by the longest word and the rest are checked here.
    const probe = words.reduce((a, b) => b.length > a.length ? b : a);
    const itemId = thread?.source === 'library' ? thread.threadId : null;
    if (thread?.source === 'library') check(valid(itemId) && thread.environmentId === 'home');
    const key = thread && !itemId ? json(threadRef(thread)) : null;
    const hits = [];
    // Trigram MATCH is literal substring search. For one or two characters use instr.
    // Rank only visible rows. Global FTS corpus statistics would include hidden Spaces.
    const long = words.filter(word => [...word].length >= 3);
    const short = words.filter(word => [...word].length < 3);
    const match = [...long.length ? ['lib_search MATCH ?'] : [], ...short.map(() => 'instr(words,?)')].join(' AND ');
    const rows = itemId ? [] : db.prepare(`SELECT t.info,t.spaceId,m.thread,m.body,m.position,m.seq FROM lib_messages m
      JOIN lib_threads t ON t.key=m.thread JOIN lib_search ON lib_search.rowid=m.seq
      WHERE t.spaceId IN (SELECT source FROM lib_access WHERE reader=?) AND (? IS NULL OR t.key=?)
        AND ${match} ORDER BY m.body->>'createdAt' DESC`)
      .iterate(s, key, key, ...long.length ? [long.map(word => `"${word.replaceAll('"', '""')}"`).join(' ')] : [],
        ...short);
    const matched = new Set();
    for (const row of rows) {
      if (hits.length >= limit) break;
      const original = JSON.parse(row.body);
      const message = visibleMessage(original);
      // A match in the original index can come entirely from a deleted attachment.
      if (message !== original) {
        const visible = [message.id, message.author, message.text];
        for (const file of message.files) {
          visible.push(file.id, file.name);
          if (file.searchable === 'text') {
            const rowFile = sql.get`SELECT bytes FROM lib_files WHERE seq=${row.seq} AND id=${file.id}`;
            if (rowFile?.bytes) visible.push(Buffer.from(rowFile.bytes).toString('utf8'));
          }
        }
        if (!contains(fold(visible.join('\n')))) continue;
      }
      matched.add(row.thread);
      hits.push({ ...JSON.parse(row.info), spaceId: row.spaceId, ref: message.ref, message,
        createdAt: message.createdAt, ...passage(row.thread, row.position, before, after) });
    }
    if (!key) {
      let remaining = limit;
      if (spaceFiles?.enabled) {
        reconcileSpaceFiles(s);
        for (const row of sql.iterate`SELECT * FROM lib_space_files
          WHERE deleted=0 AND dataless=0 AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s})
            AND instr(words,${probe}) AND (${itemId} IS NULL OR itemId=${itemId})
          ORDER BY updatedAt DESC`) {
          if (!contains(row.words)) continue;
          const hit = searchSpaceFileRow(row);
          if (!hit) continue;
          hits.push(hit);
          if (!--remaining) break;
        }
      }
      if (remaining > 0) {
        const migrated = spaceFiles?.enabled
          ? new Set(sql.all`SELECT itemId FROM lib_file_migrations WHERE status='done'`.map(r => r.itemId))
          : null;
        for (const row of sql.iterate`SELECT seq,spaceId,data,id,words FROM lib_revisions
          WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) AND instr(words,${probe})
          AND (${itemId} IS NULL OR id=${itemId})
          ORDER BY seq DESC`) {
          if (migrated?.has(row.id) || !contains(row.words)) continue;
          const hit = searchItem(row);
          if (!hit) continue;
          hits.push(hit);
          if (!--remaining) break;
        }
      }
    }
    const date = hit => hit.item?.createdAt ?? hit.createdAt;
    hits.sort((a, b) => Date.parse(date(b)) - Date.parse(date(a)));
    if (!itemId && hits.length < limit) {
      for (const summary of threads(s)) {
        const id = json(summary.ref);
        if ((key && key !== id) || matched.has(id) || !contains(fold(summary.title))) continue;
        const row = sql.get`SELECT position,body FROM lib_messages WHERE thread=${id} ORDER BY position DESC LIMIT 1`;
        if (!row) continue;
        const [message] = readMessages([row]);
        hits.push({ ...summary, ref: message.ref, message, ...passage(id, row.position, before, after) });
        if (hits.length >= limit) break;
      }
    }
    return hits.slice(0, limit);
  }

  function storageBindings(s) {
    const sp = space(s);
    if (!spaceFiles) {
      return {
        enabled: false,
        defaults: { storageHostId: null, storageRootId: 'spaces' },
        roots: [],
        space: { id: sp.id, folderName: sp.folderName, storageHostId: sp.storageHostId, storageRootId: sp.storageRootId },
      };
    }
    return {
      enabled: spaceFiles.enabled,
      defaults: spaceFiles.getDefaultBinding(),
      roots: spaceFiles.roots(),
      space: { id: sp.id, folderName: sp.folderName, ...spaceFiles.effectiveBinding(sp) },
    };
  }

  function storageStatus(s, { all = false, transport } = {}) {
    const sp = space(s);
    check(spaceFiles?.enabled, 503, 'Space folder storage is not configured.');
    const list = all
      ? spaces()
      : spaces().filter(row => row.id === sp.id || allowed(sp.id, row.id));
    return spaceFiles.storageStatusSnapshot(list, { transport });
  }

  function setDefaultStorage({ storageHostId, storageRootId } = {}) {
    check(spaceFiles?.enabled, 503, 'Space folder storage is not configured.');
    spaceFiles.setDefaultBinding({ storageHostId, storageRootId });
    return storageStatus('personal', { all: true });
  }

  function uncreatedSpaces() {
    return sql.all`SELECT * FROM lib_spaces WHERE folderCreated=0 ORDER BY rowid`.map(spaceInfo);
  }

  function markSpaceFolderCreated(id) {
    sql.run`UPDATE lib_spaces SET folderCreated=1 WHERE id=${id}`;
  }

  function recreateSpaceFolder(id) {
    check(spaceFiles?.enabled, 503, 'Space folder storage is not configured.');
    const sp = space(id);
    check(spaceFiles.ensureSpaceFolder(sp, { exclusive: true }), 503, 'Storage root unavailable on this host.');
    markSpaceFolderCreated(id);
    return storageStatus(id, { all: true });
  }

  async function setSpaceStorage(id, binding) {
    check(spaceFiles?.enabled, 503, 'Space folder storage is not configured.');
    const sp = space(id);
    await spaceFiles.moveSpaceToBinding(sp, binding);
    return { space: space(id), status: storageStatus(id, { all: true }) };
  }

  return { spaces, space, allSpaces, assignments, lookupOff, setLookupOff, lookupsOff, reserveHandoff, finishHandoff, moveContinuation, handoffs, linkProjects, renameProject, createProject, createSpace, updateSpace, previewProjectMove, spaceDeletePreview, deleteSpace, move, assign, keep, unplaced, place, projectOf, setThreadProject, threadPlace, restoreThreadProject, threadItems, itemThreads, addProjectItem, removeProjectItem, projectItems, inProject, joinProjectItems, deliveredProjects, projectActivity, projectThreadKeys, spaceOf, savedSpaceOf, hideFile, showFile, fileHidden, hiddenFiles, restoredHere, environmentOf, canRead, canReadRestored, page,
    continuation, linkContinuation, importConversation, inventory, remove, threads, open, file, fileSize,
    search, readHit, items, item, itemOf, reference, documents, version, versions, versionHistory, note, save, deliver, describe, undo, atomic,
    spaceFiles, reconcileSpaceFiles, storageBindings, storageStatus, setDefaultStorage, setSpaceStorage, recreateSpaceFolder, uncreatedSpaces, markSpaceFolderCreated };
}
