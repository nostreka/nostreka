import { createHash } from 'node:crypto';
import { createHelpers, maxReleases, validIds } from './helpers.mjs';
import { isQuietTime, sourceVersions } from './watch-guidance.mjs';

const timing = 'Checks run while the home is awake and connected. Quiet hours defer reminders to a later check.';
const skipped = { result: 'skipped' };
const unavailable = 'Tet could not check the release source. A reminder may be delayed.';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = (value, limit = 512) => typeof value === 'string' && value.length <= limit && value.trim() && !value.includes('\0');

const failure = (status, message) => Object.assign(new Error(message), { status });

function request(input) {
  const { spaceId = 'personal', ref, feedId, agreement, confirmed } = input ?? {};
  const { source, environmentId, threadId, messageId } = ref ?? {};
  if (confirmed !== true || !['seszat', 'tet', 'chatgpt'].includes(source) ||
      ![spaceId, environmentId, threadId, messageId, feedId].every(value => text(value)) ||
      !text(agreement, 4000)) throw failure(400, 'An explicit release request with a source message is required');
  return { spaceId, ref: { source, environmentId, threadId, messageId }, feedId };
}

function snapshot(feedId, rows) {
  if (!Array.isArray(rows) || rows.length > maxReleases || !validIds(rows.map(row => row?.id))) throw new Error(unavailable);
  const byId = new Map();
  for (const { id, version, url, draft, published } of rows) {
    if (draft || published === false || !text(version) || !text(url, 2048)) throw new Error(unavailable);
    const link = new URL(url);
    if (link.protocol !== 'https:' || link.username || link.password) throw new Error(unavailable);
    const prior = byId.get(id);
    if (prior && (prior.version !== version || prior.url !== link.href)) throw new Error(unavailable);
    byId.set(id, { id, version, url: link.href });
  }
  const releases = [...byId.values()];
  const ids = [...byId.keys()];
  const evidence = sourceVersions(releases.map(({ id, version }) => ({ sourceId: feedId, id, version })));
  return { ids, releases, evidence: digest(evidence) };
}

function scope({ spaceId, ref, feedId }) {
  return { spaceId, ref: JSON.parse(ref), feedId };
}

function registration(id) {
  return { id, scheduleId: `tet-release-${id}` };
}

function view(row) {
  const { id, agreement, status, lastCheckedAt, risk, helperVersion } = row;
  return {
    ...registration(id), ...scope(row), agreement, status, timing, lastCheckedAt, risk, helperVersion,
    condition: 'next-public-release', destination: 'tet', evidence: row.evidence,
  };
}

export function createWatches(db, hooks) {
  const now = hooks.now ?? Date.now;
  const timestamp = () => new Date(now()).toISOString();
  isQuietTime(hooks.quietHours, now()); // Validate the home clock before accepting a promise.
  const { check: compare, ...helpers } = createHelpers(db, hooks);
  // A delivered row is the inbox item. One conditional write records both the result and completion.
  db.exec(`CREATE TABLE IF NOT EXISTS tet_watches (
    id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, ref TEXT NOT NULL, feedId TEXT NOT NULL,
    agreement TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    knownIds TEXT NOT NULL, evidence TEXT NOT NULL, lastCheckedAt TEXT NOT NULL,
    risk TEXT, helperVersion TEXT, release TEXT, readAt TEXT, scheduled INTEGER NOT NULL DEFAULT 1
  )`);
  const get = id => db.prepare('SELECT * FROM tet_watches WHERE id = ?').get(id);
  const pending = new Map();

  // Serialize changes to the same external registration. A slow feed read never blocks cancellation.
  function change(id, fn) {
    const task = (pending.get(id) ?? Promise.resolve()).then(fn, fn);
    pending.set(id, task);
    const clear = () => { if (pending.get(id) === task) pending.delete(id); };
    task.then(clear, clear);
    return task;
  }

  async function allowed(source) {
    try {
      return await hooks.allowed(source) === true;
    } catch {
      return false;
    }
  }

  async function read(source, row) {
    try {
      const saved = row && JSON.parse(row.knownIds);
      // Complete feeds and existing watches store just the list of stable IDs.
      const previous = Array.isArray(saved) ? { ids: saved } : saved;
      const feed = await hooks.readFeed(source, previous);
      const result = snapshot(source.feedId, feed.rows ?? feed);
      const ids = previous?.ids ?? result.ids;
      const checkpoint = feed.cursor ? { ids, cursor: feed.cursor } : ids;
      return { ...result, knownIds: ids, checkpoint: JSON.stringify(checkpoint) };
    } catch {
      throw failure(503, unavailable);
    }
  }

  async function schedule({ id, feedId }, restoring = false) {
    if (await hooks.schedule({ ...registration(id), feedId, restoring }) === false) throw failure(503, 'Schedule rejected');
  }

  async function removeSchedule(id, restoring = false) {
    const row = get(id);
    if (!row?.scheduled || row.status === 'active') return;
    try {
      // Only a new request originating in Tet can also return to that contact.
      // Keep the signal until the server confirms the stable application event.
      if (row.status === 'delivered' && !row.readAt && hooks.deliver) {
        const current = () => !get(id)?.readAt && !isQuietTime(hooks.quietHours, now());
        if (!await allowed(scope(row)) || !current()) return;
        await hooks.deliver({ id, ...scope(row), release: JSON.parse(row.release) }, current);
      }
      if (await hooks.unschedule({ ...registration(id), restoring }) === false) return;
    } catch {
      // A stale wake is inert. Restore will retry cleanup.
      return;
    }
    if (row.status === 'pending') db.prepare('DELETE FROM tet_watches WHERE id = ?').run(id);
    else db.prepare('UPDATE tet_watches SET scheduled = 0 WHERE id = ?').run(id);
  }

  async function activate(row) {
    db.prepare('UPDATE tet_watches SET scheduled = 1 WHERE id = ?').run(row.id);
    try {
      await schedule(row);
      if (!await allowed(scope(row))) throw failure(404, 'Source unavailable');
    } catch {
      await removeSchedule(row.id);
      throw failure(503, 'Tet could not register the release check');
    }
    db.prepare(`UPDATE tet_watches SET status = 'active', risk = NULL, revision = revision + 1
      WHERE id = ?`).run(row.id);
    return view(get(row.id));
  }

  async function create(input) {
    const source = request(input);
    const id = digest(source);
    return change(id, async () => {
      if (!await allowed(source)) throw failure(404, 'Source unavailable');
      const row = get(id);
      if (row && row.status !== 'pending') return view(row);
      const baseline = await read(source);
      if (!await allowed(source)) throw failure(404, 'Source unavailable');
      db.prepare(`INSERT OR REPLACE INTO tet_watches
        (id, spaceId, ref, feedId, agreement, status, knownIds, evidence, lastCheckedAt)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(id, source.spaceId, JSON.stringify(source.ref),
        source.feedId, input.agreement, baseline.checkpoint, baseline.evidence, timestamp());
      return activate(get(id));
    });
  }

  function manage(id, status, spaceId) {
    return change(id, async () => {
      const row = get(id);
      if (!row || row.status === 'pending' || (spaceId !== undefined && row.spaceId !== spaceId) ||
          !await allowed(scope(row))) throw failure(404, 'Watch unavailable');
      if (row.status === status || ['delivered', 'cancelled'].includes(row.status)) return view(row);
      if (status === 'active') {
        await read(scope(row), row);
        if (!await allowed(scope(row))) throw failure(404, 'Source unavailable');
        return activate(row);
      }
      db.prepare(`UPDATE tet_watches SET status = ?, risk = NULL, revision = revision + 1
        WHERE id = ? AND status IN ('active', 'paused')`).run(status, id);
      await removeSchedule(id);
      return view(get(id));
    });
  }

  async function restore() {
    const rows = db.prepare('SELECT id FROM tet_watches WHERE scheduled = 1').all();
    for (const { id } of rows) {
      await change(id, async () => {
        const row = get(id);
        if (row?.status !== 'active') return removeSchedule(id, true);
        if (!await allowed(scope(row))) return;
        try {
          await schedule(row, true);
        } catch {
          db.prepare(`UPDATE tet_watches SET risk = ? WHERE id = ? AND status = 'active'`)
            .run('Tet could not restore the release schedule. A reminder may be delayed.', id);
        }
      });
    }
  }

  async function check(id) {
    const row = get(id);
    if (row?.status === 'delivered' && row.scheduled) await change(id, () => removeSchedule(id));
    if (row?.status !== 'active') return skipped;
    const source = scope(row);
    const stillActive = () => get(id)?.revision === row.revision;
    if (!await allowed(source) || !stillActive()) return skipped;
    let feed;
    try {
      feed = await read(source, row);
    } catch {
      if (!stillActive()) return skipped;
      db.prepare('UPDATE tet_watches SET risk = ?, lastCheckedAt = ? WHERE id = ?').run(unavailable, timestamp(), id);
      return { result: 'unknown' };
    }
    if (!await allowed(source) || !stillActive()) return skipped;
    const input = { knownIds: feed.knownIds, releaseIds: feed.ids };
    const match = await compare(row.spaceId, input, async () => await allowed(source) && stillActive());
    if (!await allowed(source) || !stillActive()) return skipped;
    const release = feed.releases.find(item => item.id === match.id);
    const quiet = release && isQuietTime(hooks.quietHours, now());
    const delivered = release && !quiet;
    const updated = db.prepare(`UPDATE tet_watches SET lastCheckedAt = ?, risk = NULL, evidence = ?,
      helperVersion = ?, status = ?, release = ?, knownIds = ?, revision = revision + 1
      WHERE id = ? AND status = 'active' AND revision = ?`).run(timestamp(), feed.evidence, match.helperVersion,
      delivered ? 'delivered' : 'active', delivered ? JSON.stringify(release) : null,
      match.result === 'unchanged' ? feed.checkpoint : row.knownIds, id, row.revision);
    if (!updated.changes) return skipped;
    if (!delivered) return { result: quiet ? 'quiet' : match.result };
    await change(id, () => removeSchedule(id));
    return { result: 'delivered' };
  }

  async function visible(spaceId, inbox) {
    const rows = db.prepare(`SELECT * FROM tet_watches WHERE spaceId = ? AND status != 'pending'
      ORDER BY rowid`).all(spaceId);
    const result = [];
    for (const row of rows) {
      if (inbox && !row.release) continue;
      if (!await allowed(scope(row))) continue;
      result.push(inbox ? {
        id: row.id, watchId: row.id, spaceId, ref: JSON.parse(row.ref), agreement: row.agreement,
        release: JSON.parse(row.release), createdAt: row.lastCheckedAt, readAt: row.readAt,
      } : view(row));
    }
    return result;
  }

  async function readNotification(id, spaceId = 'personal') {
    const row = get(id);
    if (!row?.release || row.spaceId !== spaceId || !await allowed(scope(row))) return false;
    db.prepare('UPDATE tet_watches SET readAt = COALESCE(readAt, ?) WHERE id = ?').run(timestamp(), id);
    return true;
  }

  return {
    create, restore, check, helpers, readNotification,
    list: (spaceId = 'personal') => visible(spaceId, false),
    notifications: (spaceId = 'personal') => visible(spaceId, true),
    pause: (id, spaceId) => manage(id, 'paused', spaceId),
    resume: (id, spaceId) => manage(id, 'active', spaceId),
    cancel: (id, spaceId) => manage(id, 'cancelled', spaceId),
  };
}
