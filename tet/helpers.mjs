import { createHash } from 'node:crypto';

const name = 'compare_releases';
const description = 'Find the oldest new public release in a newest-first feed, ignoring known IDs.';
export const maxReleases = 4096;
const ids = { type: 'array', maxItems: maxReleases, items: { type: 'string', minLength: 1, maxLength: 256 } };
const descriptor = {
  name, description,
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['knownIds', 'releaseIds'],
    properties: { knownIds: ids, releaseIds: ids },
  },
  outputSchema: {
    type: 'object', required: ['result'], additionalProperties: false,
    properties: { result: { enum: ['changed', 'unchanged', 'unknown'] }, id: ids.items },
  },
};

const prompt = `${description} Write a pure set difference followed by a selection.
The host handles missing or invalid input as unknown, and an empty difference as unchanged.
Return only a JSON object with fields from, exclude and select. from and exclude each name
one input array (knownIds or releaseIds). select is first or last in the remaining input order.
For knownIds ["a"] and releaseIds ["c","b","a"], return a rule that selects "b".`;

export function validIds(values) {
  return Array.isArray(values) && values.length <= ids.maxItems &&
    values.every(id => typeof id === 'string' && id.length <= ids.items.maxLength && id.trim() && !id.includes('\0'));
}

// The whole language is eight possible expressions. The writer never receives feed data.
function parse(text) {
  if (typeof text !== 'string' || text.length > 512) return null;
  try {
    const rule = JSON.parse(text);
    if (Object.keys(rule).length !== 3 || !['first', 'last'].includes(rule.select)) return null;
    if (![rule.from, rule.exclude].every(key => ['knownIds', 'releaseIds'].includes(key))) return null;
    return { from: rule.from, exclude: rule.exclude, select: rule.select };
  } catch {
    return null;
  }
}

function compare(input, rule) {
  if (!validIds(input?.knownIds) || !validIds(input.releaseIds) || Object.keys(input).length !== 2) {
    return { result: 'unknown' };
  }
  const excluded = new Set(input[rule?.exclude ?? 'knownIds']);
  const remaining = input[rule?.from ?? 'releaseIds'].filter(id => !excluded.has(id));
  const id = remaining.at(rule?.select === 'first' ? 0 : -1);
  return id === undefined ? { result: 'unchanged' } : { result: 'changed', id };
}

function verified(rule) {
  if (!rule) return false;
  return [
    [[], [], 'unchanged'],
    [['x', 'y'], ['y', 'x'], 'unchanged'],
    [['old'], ['new', '0', 'old'], 'changed', '0'],
    [[], ['1'], 'changed', '1'],
    [['only'], [], 'unchanged'],
    [['x'], null, 'unknown'],
    [undefined, ['x'], 'unknown'],
  ].every(([knownIds, releaseIds, expected, id]) => {
    const actual = compare({ knownIds, releaseIds }, rule);
    return actual.result === expected && actual.id === id;
  });
}

export function createHelpers(db, hooks) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_release_helpers (
    spaceId TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1,
    comparisons INTEGER NOT NULL DEFAULT 0, rule TEXT, version TEXT
  )`);
  const sql = db.createTagStore();
  const find = spaceId => sql.get`SELECT * FROM tet_release_helpers WHERE spaceId = ${spaceId}`;
  const cache = new Map();
  const writing = new Set();

  async function allowed(spaceId, action) {
    try {
      return await hooks.helperAllowed?.({ spaceId, action }) === true;
    } catch {
      return false;
    }
  }

  function current(spaceId) {
    const row = find(spaceId);
    if (!row?.enabled || !row.rule) return null;
    const cached = cache.get(spaceId);
    if (cached?.version === row.version && cached.text === row.rule) return cached;
    const rule = parse(row.rule);
    if (!verified(rule) || createHash('sha256').update(row.rule).digest('hex') !== row.version) {
      sql.run`UPDATE tet_release_helpers SET enabled = 0, rule = NULL, version = NULL WHERE spaceId = ${spaceId}`;
      cache.delete(spaceId);
      return null;
    }
    const helper = { rule: Object.freeze(rule), version: row.version, text: row.rule };
    cache.set(spaceId, helper);
    return helper;
  }

  async function write(spaceId, stillActive) {
    if (writing.has(spaceId) || !hooks.writeHelper) return;
    writing.add(spaceId);
    try {
      if (!await allowed(spaceId, 'write') || !await stillActive() || !find(spaceId)?.enabled) return;
      let answer;
      try {
        answer = await hooks.writeHelper({ spaceId, prompt });
      } catch {
        // Pause the writer just like an invalid rule. Keep checking without inference.
        answer = null;
      }
      if (!await allowed(spaceId, 'write') || !await stillActive()) return;
      const rule = parse(answer);
      if (!verified(rule)) {
        sql.run`UPDATE tet_release_helpers SET enabled = 0 WHERE spaceId = ${spaceId}`;
        return;
      }
      const text = JSON.stringify(rule);
      const version = createHash('sha256').update(text).digest('hex');
      sql.run`UPDATE tet_release_helpers SET rule = ${text}, version = ${version}
        WHERE spaceId = ${spaceId} AND enabled = 1 AND rule IS NULL`;
    } finally {
      writing.delete(spaceId);
    }
  }

  return {
    async check(spaceId, input, stillActive) {
      const row = sql.get`INSERT INTO tet_release_helpers (spaceId, comparisons) VALUES (${spaceId}, 1)
        ON CONFLICT(spaceId) DO UPDATE SET comparisons = comparisons + 1 RETURNING *`;
      if (row.enabled && !row.rule && row.comparisons >= 2) await write(spaceId, stillActive);
      const helper = await allowed(spaceId, 'read') && current(spaceId);
      return { ...compare(input, helper?.rule), helperVersion: helper?.version ?? null };
    },

    async search(spaceId = 'personal', query = '') {
      if (!await allowed(spaceId, 'read')) return [];
      const helper = current(spaceId);
      if (!helper || !`${name} ${description}`.toLowerCase().includes(query.toLowerCase())) return [];
      return [{ ...descriptor, enabled: true, version: helper.version, rule: helper.rule }];
    },

    async status(spaceId = 'personal') {
      if (!await allowed(spaceId, 'read')) return [];
      const row = find(spaceId);
      return [{ name, enabled: row?.enabled !== 0, version: row?.version ?? null }];
    },

    async call(spaceId = 'personal', tool, input) {
      const helper = tool === name && await allowed(spaceId, 'read') && current(spaceId);
      if (!helper) throw Object.assign(new Error('Helper unavailable'), { status: 404 });
      return compare(input, helper.rule);
    },

    async enable(spaceId = 'personal', enabled) {
      if (typeof enabled !== 'boolean' || !await allowed(spaceId, 'manage')) {
        throw Object.assign(new Error('Permission denied'), { status: 403 });
      }
      sql.run`INSERT INTO tet_release_helpers (spaceId, enabled) VALUES (${spaceId}, ${Number(enabled)})
        ON CONFLICT(spaceId) DO UPDATE SET enabled = excluded.enabled`;
    },
  };
}
