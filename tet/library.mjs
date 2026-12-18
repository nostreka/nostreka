// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto';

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
  check(['tet', 'chatgpt', 'seszat'].includes(source) && valid(environmentId) && valid(threadId));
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

function documentType(name) {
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

export function createLibrary(db, sourceThread = ref => ref) {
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
      CREATE VIEW IF NOT EXISTS lib_access AS
        SELECT r.id reader, s.id source FROM lib_spaces r JOIN lib_spaces s
        ON r.id=s.id OR (r.seesOthers AND s.visibleToOthers);
    `);
  });
  db.exec(`
    CREATE TABLE IF NOT EXISTS lib_threads(
      key TEXT PRIMARY KEY, spaceId TEXT REFERENCES lib_spaces, info TEXT, continuation TEXT);
    CREATE INDEX IF NOT EXISTS lib_thread_space ON lib_threads(spaceId);
    CREATE INDEX IF NOT EXISTS lib_continuations ON lib_threads(continuation) WHERE continuation IS NOT NULL;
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
  `);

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
    atomic(() => {
      for (const { id, name } of rows) {
        sql.run`INSERT INTO lib_spaces(id,name) VALUES (${id},${name})
          ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE name<>excluded.name`;
      }
    });
    projects = new Map(rows.map(({ id, name }) => [id, name]));
    return true;
  }

  function spaceInfo(row) {
    return { ...row, archived: Boolean(row.archived), seesOthers: Boolean(row.seesOthers),
      ...(projects.has(row.id) && { kataProject: projects.get(row.id) }),
      visibleToOthers: Boolean(row.visibleToOthers) };
  }

  function hasContents(id) {
    return sql.get`SELECT 1 FROM lib_threads WHERE spaceId=${id}
      UNION ALL SELECT 1 FROM lib_revisions WHERE spaceId=${id} LIMIT 1`;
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
      const { name = current.name, archived = current.archived, seesOthers = current.seesOthers,
        visibleToOthers = current.visibleToOthers } = changes;
      check(valid(name) && typeof archived === 'boolean' && !(id === 'personal' && archived));
      check(!current.kataProject || name === current.name);
      check(typeof seesOthers === 'boolean' && typeof visibleToOthers === 'boolean');
      sql.run`UPDATE lib_spaces SET name=${name.trim()}, archived=${Number(archived)},
        seesOthers=${Number(seesOthers)}, visibleToOthers=${Number(visibleToOthers)} WHERE id=${id}`;
      return space(id);
    });
  }

  function createSpace({ name, seesOthers = true, visibleToOthers = true }) {
    check(valid(name) && typeof seesOthers === 'boolean' && typeof visibleToOthers === 'boolean');
    const id = randomUUID();
    sql.run`INSERT INTO lib_spaces(id,name,seesOthers,visibleToOthers)
      VALUES (${id},${name.trim()},${Number(seesOthers)},${Number(visibleToOthers)})`;
    return space(id);
  }

  function deleteSpace(id) {
    return atomic(() => {
      space(id);
      check(id !== 'personal');
      conflict(!projects.has(id) && !hasContents(id), 'Space is not empty');
      sql.run`DELETE FROM lib_spaces WHERE id=${id}`;
      return true;
    });
  }

  const removed = ref => sql.get`SELECT 1 FROM lib_removed WHERE key=${json(ref)}`;
  const rememberRemoval = ref => sql.run`INSERT OR IGNORE INTO lib_removed VALUES (${json(ref)})`;
  const allowed = (s, target) => Boolean(valid(s) && target &&
    sql.get`SELECT 1 FROM lib_access WHERE reader=${s} AND source=${target}`);

  function spaceOf(ref, { bindPersonal = false, requireAssignment = false } = {}) {
    const thread = threadRef(ref);
    const at = original(ref);
    if (removed(thread) || (at.messageId && removed({ ...thread, messageId: at.messageId }))
      || (at.fileId && removed(at))) return null;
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
  const canRead = (s, ref) => allowed(s, spaceOf(ref));

  function assign(ref, s) {
    const thread = threadRef(ref);
    check(thread.source === 'seszat');
    space(s);
    found(!removed(thread));
    sql.run`INSERT OR IGNORE INTO lib_threads(key,spaceId) VALUES (${json(thread)},${s})`;
    conflict(spaceOf(thread) === s, 'Thread already assigned');
    return s;
  }

  function continuation(ref) {
    const row = sql.get`SELECT continuation FROM lib_threads WHERE key=${json(threadRef(ref))}`;
    return row?.continuation ? JSON.parse(row.continuation) : null;
  }

  function linkContinuation(ref, liveRef) {
    return atomic(() => {
      const thread = threadRef(ref);
      const live = threadRef(liveRef);
      check(thread.source !== 'seszat' && live.source === 'seszat');
      const existing = continuation(thread);
      if (existing) return existing;
      const s = spaceOf(thread);
      found(s);
      // Tet histories can converge on the same contact. ChatGPT continuations are exclusive.
      const previous = sql.get`SELECT key FROM lib_threads WHERE continuation=${json(live)}`;
      conflict(!previous || (thread.source === 'tet' && JSON.parse(previous.key).source === 'tet'),
        'Continuation already linked');
      assign(live, s);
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
      spaceId = spaceOf(ref) ?? spaceId;
      space(spaceId);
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
    return sql.all`SELECT key,spaceId FROM lib_threads t WHERE key->>'source'='seszat'
      AND NOT EXISTS (SELECT 1 FROM lib_removed r WHERE r.key=t.key)`
      .map(({ key, spaceId }) => ({ ref: JSON.parse(key), spaceId }));
  }

  function threads(s) {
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
      messages: rows.slice(0, limit).reverse().map(entry => JSON.parse(entry.body)) };
  }

  function passage(key, position, before, after) {
    check([before, after].every(n => Number.isSafeInteger(n) && n >= 0));
    if (!before && !after) return { before: [], after: [] };
    return {
      before: sql.all`SELECT body FROM lib_messages WHERE thread=${key} AND position<${position}
        ORDER BY position DESC LIMIT ${before}`.reverse().map(row => JSON.parse(row.body)),
      after: sql.all`SELECT body FROM lib_messages WHERE thread=${key} AND position>${position}
        ORDER BY position LIMIT ${after}`.map(row => JSON.parse(row.body)),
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
      messages = [...around.before, JSON.parse(hit.body), ...around.after];
    } else {
      messages = sql.all`SELECT body FROM lib_messages WHERE thread=${key} ORDER BY position`
        .map(message => JSON.parse(message.body));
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
    return { ...meta, base64: Buffer.from(bytes).toString('base64') };
  }

  function revision(row) {
    if (!row) return null;
    const item = { ...JSON.parse(row.data), spaceId: row.spaceId };
    if (row.bytes) item.base64 = Buffer.from(row.bytes).toString('base64');
    return item;
  }

  function items(s, project = null) {
    return sql.all`SELECT data,spaceId FROM lib_revisions WHERE seq IN (
      SELECT max(seq) FROM lib_revisions WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${s})
        AND (${project} IS NULL OR spaceId=${project}) GROUP BY id) ORDER BY seq DESC`.map(revision);
  }

  // The Space tab and the agent tools address the same current revision by name.
  function documents(s) {
    function rows() {
      found(projects.has(s) && !space(s).archived);
      return items(s, s).filter(projectDocument);
    }
    const info = ({ name, revisionId }) => ({ name, revisionId });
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
      read(name, revisionId) {
        const current = lookup(name);
        found(current);
        const entry = item(s, current.id, revisionId);
        found(entry && entry.name === name && projectDocument(entry));
        const mime = documentType(name);
        if (!mime.startsWith('text/')) return { ...info(entry), mime, base64: entry.base64 };
        return { ...info(entry), text: entry.text ?? Buffer.from(entry.base64, 'base64').toString('utf8') };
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
    const rows = sql.all`SELECT id,revisionId,data->>'name' AS name,data->>'createdAt' AS createdAt
      FROM lib_revisions WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) ORDER BY seq DESC`;
    return Map.groupBy(rows, row => row.id);
  }

  function versions(s, id) {
    return sql.all`SELECT data,spaceId FROM lib_revisions WHERE id=${id}
      AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) ORDER BY seq DESC`.map(revision);
  }

  function item(s, id, revisionId) {
    const requested = revisionId ?? null;
    return revision(sql.get`SELECT data,spaceId,bytes FROM lib_revisions WHERE id=${id}
      AND (${requested} IS NULL OR revisionId=${requested})
      AND spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) ORDER BY seq DESC LIMIT 1`);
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

  function note(s, { name, text, refs = [], id, baseRevisionId }) {
    return atomic(() => {
      check(valid(name) && typeof text === 'string' && Array.isArray(refs));
      const links = refs.map(original);
      for (const ref of links) found(canRead(s, ref));
      return append(s, { id, baseRevisionId }, { kind: 'note', name, text, refs: links });
    });
  }

  // Bytes and words are always read from the original or supplied by the trusted SDK adapter.
  function save(s, input, live = {}) {
    return atomic(() => {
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
      if (ref) conflict(sourceThread(ref) === ref, 'Move the parent conversation instead.');
      const from = isItem ? sql.get`SELECT spaceId FROM lib_revisions WHERE id=${target}`?.spaceId : spaceOf(ref);
      found(from);
      check(!space(to).archived);
      const gained = sql.all`SELECT id,name FROM lib_spaces WHERE id IN (
        SELECT reader FROM lib_access WHERE source=${to} EXCEPT SELECT reader FROM lib_access WHERE source=${from})`;
      const unavailable = new Map();
      if (isItem) {
        if (commit) sql.run`UPDATE lib_revisions SET spaceId=${to} WHERE id=${target}`;
      } else {
        // The archived prefix and live replies form one conversation in either direction.
        const key = json(continuation(ref) ?? ref);
        const moving = new Set([key, ...sql.all`SELECT key FROM lib_threads WHERE continuation=${key}`
          .map(row => row.key)]);
        for (const row of sql.all`SELECT data FROM lib_revisions
          WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${from})
          AND spaceId NOT IN (SELECT source FROM lib_access WHERE reader=${to}) ORDER BY seq`) {
          const { id, name, fileRef, statement, refs = [] } = JSON.parse(row.data);
          if ([fileRef, statement?.ref, ...refs].some(link => link && moving.has(json(sourceThread(threadRef(link)))))) {
            unavailable.set(id, { id, name });
          }
        }
        if (commit && from !== to) {
          if (ref.source === 'seszat') assign(ref, from);
          sql.run`UPDATE lib_threads SET spaceId=${to} WHERE key=${key} OR continuation=${key}`;
        }
      }
      return { from, to, gained, unavailable: [...unavailable.values()], committed: commit };
    });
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
      item.text = Buffer.from(bytes).toString('utf8');
    }
    return { item, project };
  }

  function readHit(s, ref, { before, after }) {
    if (ref.source === 'library') {
      const row = sql.get`SELECT seq,data,spaceId FROM lib_revisions WHERE id=${ref.threadId} AND revisionId=${ref.messageId}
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
    const phrase = fold(query.trim());
    if (!phrase || !limit) return [];
    const itemId = thread?.source === 'library' ? thread.threadId : null;
    if (thread?.source === 'library') check(valid(itemId) && thread.environmentId === 'home');
    const key = thread && !itemId ? json(threadRef(thread)) : null;
    const hits = [];
    // Trigram MATCH is literal substring search. For one or two characters use instr.
    // Rank only visible rows. Global FTS corpus statistics would include hidden Spaces.
    const long = [...phrase].length >= 3;
    const match = long ? 'lib_search MATCH ?' : 'instr(words,?)';
    const rows = itemId ? [] : db.prepare(`SELECT t.info,t.spaceId,m.thread,m.body,m.position FROM lib_messages m
      JOIN lib_threads t ON t.key=m.thread JOIN lib_search ON lib_search.rowid=m.seq
      WHERE t.spaceId IN (SELECT source FROM lib_access WHERE reader=?) AND (? IS NULL OR t.key=?)
        AND ${match} ORDER BY m.body->>'createdAt' DESC LIMIT ?`)
      .all(s, key, key, long ? `"${phrase.replaceAll('"', '""')}"` : phrase, limit);
    const matched = new Set();
    for (const row of rows) {
      matched.add(row.thread);
      const message = JSON.parse(row.body);
      hits.push({ ...JSON.parse(row.info), spaceId: row.spaceId, ref: message.ref, message,
        createdAt: message.createdAt, ...passage(row.thread, row.position, before, after) });
    }
    if (!key) {
      let remaining = limit;
      for (const row of sql.iterate`SELECT seq,spaceId,data FROM lib_revisions
        WHERE spaceId IN (SELECT source FROM lib_access WHERE reader=${s}) AND instr(words,${phrase})
        AND (${itemId} IS NULL OR id=${itemId})
        ORDER BY seq DESC`) {
        const hit = searchItem(row);
        if (!hit) continue;
        hits.push(hit);
        if (!--remaining) break;
      }
    }
    const date = hit => hit.item?.createdAt ?? hit.createdAt;
    hits.sort((a, b) => Date.parse(date(b)) - Date.parse(date(a)));
    if (!itemId && hits.length < limit) {
      for (const summary of threads(s)) {
        const id = json(summary.ref);
        if ((key && key !== id) || matched.has(id) || !fold(summary.title).includes(phrase)) continue;
        const row = sql.get`SELECT position,body FROM lib_messages WHERE thread=${id} ORDER BY position DESC LIMIT 1`;
        if (!row) continue;
        const message = JSON.parse(row.body);
        hits.push({ ...summary, ref: message.ref, message, ...passage(id, row.position, before, after) });
        if (hits.length >= limit) break;
      }
    }
    return hits.slice(0, limit);
  }

  return { spaces, assignments, linkProjects, createSpace, updateSpace, deleteSpace, move, assign, spaceOf, canRead, page,
    continuation, linkContinuation, importConversation, inventory, remove, threads, open, file,
    search, readHit, items, item, documents, versions, versionHistory, note, save, undo };
}
