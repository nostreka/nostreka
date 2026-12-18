import { randomUUID } from 'node:crypto';
import { fail, granted } from '../shared/seszat.mjs';
import { createWatches } from './watches.mjs';

const pageSize = 25;
const writerSchema = {
  type: 'object', additionalProperties: false, required: ['from', 'exclude', 'select'],
  properties: {
    from: { type: 'string', enum: ['knownIds', 'releaseIds'] },
    exclude: { type: 'string', enum: ['knownIds', 'releaseIds'] },
    select: { type: 'string', enum: ['first', 'last'] },
  },
};

function configure(feeds) {
  const sources = new Map();
  for (const { id, name, url, everyMs = 3_600_000 } of feeds) {
    const bad = new Error('Invalid release feed configuration');
    if (![id, name].every(value => typeof value === 'string' && value.trim()) || sources.has(id) ||
        !Number.isSafeInteger(everyMs) || everyMs < 60_000 || !URL.canParse(url)) throw bad;
    const endpoint = new URL(url);
    if (endpoint.username || endpoint.password || endpoint.hash) throw bad;
    const github = endpoint.origin === 'https://api.github.com' &&
      /^\/repos\/[\w.-]+\/[\w.-]+\/releases\/?$/.test(endpoint.pathname);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) &&
      ['http:', 'https:'].includes(endpoint.protocol);
    if (!local && !github) throw bad;
    if (github) endpoint.search = `?per_page=${pageSize}`;
    sources.set(id, { id, name, endpoint, github, everyMs });
  }
  return sources;
}

async function readFeed({ endpoint, github }, signal, previous) {
  const url = new URL(endpoint);
  const releases = [];
  const cursor = { since: previous?.cursor?.since ?? Math.floor(Date.now() / 1000) * 1000, head: [], prereleases: [] };
  const known = new Set(previous?.ids);
  const overlap = new Set(previous?.cursor?.head ?? previous?.ids);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  for (let page = 1; ; page++) {
    deadline.throwIfAborted();
    if (page > 1) url.searchParams.set('page', page);
    const headers = { Accept: 'application/json' };
    const etag = github && page === 1 && previous?.cursor?.etag;
    if (etag) headers['If-None-Match'] = etag;
    const response = await fetch(url, {
      signal: deadline, redirect: 'error', credentials: 'omit', headers,
    });
    if (etag && response.status === 304) return { notModified: true };
    if (response.status !== 200) throw new Error('Release feed unavailable');
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Invalid release feed');
    if (!github) return rows;
    if (page === 1) cursor.etag = response.headers.get('etag');
    let reached = false;
    for (const row of rows) {
      if (row.draft === true) continue;
      const at = Date.parse(row.published_at);
      if (row.draft !== false || typeof row.prerelease !== 'boolean' || !Number.isSafeInteger(row.id) ||
          !Number.isFinite(at)) throw new Error('Incomplete GitHub release');
      const id = String(row.id);
      if (page === 1) {
        cursor.head.push(id);
        if (row.prerelease) cursor.prereleases.push(id);
      }
      if (overlap.has(id)) reached = true;
      if (row.prerelease) continue;
      // An old release can re-enter the page. A promotion we observed as a prerelease is different.
      if (previous?.cursor && at < cursor.since && !known.has(id) && !previous.cursor.prereleases.includes(id)) continue;
      releases.push({ id, version: row.tag_name, url: row.html_url, at });
    }
    // GitHub caps history at 1,000. Walk back to the last successful check, never to the first tag.
    if (!/rel="next"/.test(response.headers.get('link'))) break;
    if (!rows.length) throw new Error('Empty GitHub release page');
    if (!previous || reached) break;
    if (page * pageSize >= 1000) throw new Error('Incomplete GitHub release history');
  }
  return { rows: releases.sort((a, b) => b.at - a.at), cursor };
}

export function createFollowUps(db, {
  host, feeds = [], allowed, quietHours, allowBackgroundInference = false, changed = () => {}, background,
}) {
  const { client } = host;
  const sources = configure(feeds);
  const controller = new AbortController();
  const { signal } = controller;
  db.exec(`CREATE TABLE IF NOT EXISTS tet_release_signals (
    scheduleId TEXT PRIMARY KEY, watchId TEXT NOT NULL, createdAt TEXT NOT NULL, consumed INTEGER NOT NULL
  )`);
  const cursor = db.prepare('SELECT * FROM tet_release_signals WHERE scheduleId = ?');
  const forget = db.prepare('DELETE FROM tet_release_signals WHERE scheduleId = ?');
  const save = db.prepare(`INSERT INTO tet_release_signals VALUES (?, ?, ?, 0)
    ON CONFLICT(scheduleId) DO UPDATE SET createdAt = excluded.createdAt, consumed = 0
    WHERE createdAt != excluded.createdAt`);
  const consume = db.prepare(`UPDATE tet_release_signals SET consumed = ? WHERE scheduleId = ? AND createdAt = ?`);
  const prompt = 'Signal Tet to check a release.';
  // One signal wakes the home while it owes work. No prompt or private data
  // is scheduled, and the signal itself never invokes a model.
  db.exec('CREATE TABLE IF NOT EXISTS tet_wake (id INTEGER PRIMARY KEY CHECK(id=1), scheduleId TEXT UNIQUE)');
  db.prepare('INSERT OR IGNORE INTO tet_wake VALUES (1, ?)').run('tet-home-' + randomUUID());
  const wakeId = db.prepare('SELECT scheduleId FROM tet_wake').get().scheduleId;
  const wakePrompt = 'Wake Tet for due work.';
  const registered = new Map();
  let started = false;
  let restoredGeneration;
  let session = null;
  let listening = null;
  let retry;

  function homeReady() {
    return !signal.aborted && host.ready && granted(host);
  }

  function generationReady(state) {
    return homeReady() && state.phase === 'connected' && host.generation === state.generation;
  }

  async function verifiedReady() {
    if (!homeReady()) return false;
    try {
      return generationReady(await client.getState());
    } catch {
      return false;
    }
  }

  async function requireReady() {
    signal.throwIfAborted();
    if (!granted(host)) fail(403, 'Host access is unavailable.');
    if (!await verifiedReady()) fail(503, host.name + ' is offline.');
  }

  function rpcSignal() {
    return session ? AbortSignal.any([signal, session.controller.signal]) : signal;
  }

  async function schedule({ id, scheduleId, feedId, restoring, nextDue }) {
    signal.throwIfAborted();
    if (!await verifiedReady()) return false;
    // A regular scheduled prompt would start a model turn.
    const config = await client.getConfig();
    if (!await verifiedReady()) return false;
    if (config.environment.capabilities.scheduledSignals !== true) return false;
    const wake = scheduleId === wakeId;
    const now = Date.now();
    const everyMs = wake ? Math.max(60_000, Math.min(24 * 60 * 60 * 1000, nextDue - now)) : sources.get(feedId).everyMs;
    const instruction = wake ? wakePrompt : prompt;
    let task = registered.get(scheduleId);
    if (task && (task.threadMode !== 'signal' || task.prompt !== instruction || !task.enabled)) return false;
    const next = Date.parse(task?.nextRunAt);
    const target = now + everyMs;
    const reuse = next > now && (wake
      ? next <= target && target - next <= 60_000
      : restoring && task.schedule.everyMs === everyMs);
    if (!reuse) {
      ({ task } = await client.rpc('scheduledTasks.upsert', {
        id: scheduleId, title: wake ? 'Tet' : 'Tet release reminder', prompt: instruction,
        enabled: true, schedule: { type: 'interval', everyMs }, threadMode: 'signal',
        projectId: null, threadId: null, workspaceStrategy: { type: 'root' },
        modelSelection: config.settings.textGenerationModelSelection, runtimeMode: 'approval-required', interactionMode: 'default',
      }, rpcSignal()));
    }
    if (!await verifiedReady() || task.id !== scheduleId || task.threadMode !== 'signal' || !task.enabled || task.blockedByPolicy ||
        task.schedule.type !== 'interval' || (!reuse && task.schedule.everyMs !== everyMs) || !task.createdAt ||
        task.prompt !== instruction || !(Date.parse(task.nextRunAt) > Date.now())) return false;
    save.run(scheduleId, id, task.createdAt);
    registered.set(scheduleId, task);
    return task.nextRunAt;
  }

  async function unschedule({ scheduleId, restoring }) {
    signal.throwIfAborted();
    if (!await verifiedReady()) return false;
    const task = registered.get(scheduleId);
    if (task && (task.threadMode !== 'signal' || task.prompt !== (scheduleId === wakeId ? wakePrompt : prompt))) return false;
    // A lost creation acknowledgement may leave no cursor. Only a fresh list can settle that case.
    if (!task && !cursor.get(scheduleId)) return restoring;
    const result = await client.rpc('scheduledTasks.delete', { id: scheduleId }, rpcSignal());
    if (!await verifiedReady() || result.id !== scheduleId) return false;
    registered.delete(scheduleId);
    forget.run(scheduleId);
  }

  // The durable signal has a one-minute floor. A running home can poll jobs
  // and deliver reminders at their agreed instant without a model turn.
  let timer, checking;
  function watchTimers() {
    clearTimeout(timer);
    if (!homeReady() || checking || !session) return;
    const due = background?.nextTimer?.();
    if (due == null) return;
    timer = setTimeout(async () => {
      const stop = rpcSignal();
      try {
        checking = background.check(stop, true);
        if (await checking && !stop.aborted) {
          notify();
          await updateWake();
        }
      } catch {
        if (!stop.aborted) background.unavailable();
      } finally {
        checking = null;
        watchTimers();
      }
    }, due <= Date.now() ? 1000 : Math.min(86_400_000, due - Date.now())).unref();
  }

  let wakeChange = Promise.resolve();
  function updateWake() {
    watchTimers();
    const update = async () => {
      const nextDue = background?.nextDue();
      if (nextDue == null) {
        if (registered.has(wakeId)) await unschedule({ scheduleId: wakeId });
        return;
      }
      const next = await schedule({ id: wakeId, scheduleId: wakeId, nextDue });
      if (!next) fail(503, 'Tet could not confirm the next check.');
      return next;
    };
    const result = wakeChange.then(update);
    wakeChange = result.catch(() => {});
    return result;
  }

  const watches = createWatches(db, {
    quietHours, schedule, unschedule,
    feedUrl: feedId => sources.get(feedId)?.endpoint.href,
    ensureDestination: spaceId => background.ensureReleaseDestination(spaceId, rpcSignal()),
    deliver: (item, current) => background.deliverRelease(item, rpcSignal(), current),
    allowed: async ({ spaceId, ref }) => await verifiedReady() && await allowed({ spaceId, ref }),
    readFeed: ({ feedId }, previous) => readFeed(sources.get(feedId), rpcSignal(), previous),
    helperAllowed: async ({ action }) => {
      if (!await verifiedReady()) return false;
      if (action !== 'write') return true;
      if (allowBackgroundInference !== true) return false;
      const config = await client.getConfig();
      return await verifiedReady() && config.environment.capabilities.ephemeralGeneration === true;
    },
    async writeHelper({ prompt }) {
      await requireReady();
      const { output } = await client.rpc('server.runEphemeral', {
        prompt, complexity: 'standard', outputSchema: writerSchema,
      }, rpcSignal());
      return JSON.stringify(output);
    },
  });

  function notify() {
    if (!signal.aborted) Promise.resolve().then(changed).catch(() => {});
  }

  async function listen(sessionSignal) {
    // Subscribe only while the verified home is ready; each fresh subscription receives the full task list.
    for await (const { tasks } of client.subscribe('scheduledTasks.subscribe', { includeSignals: true }, { signal: sessionSignal })) {
      if (sessionSignal.aborted) return;
      const state = await client.getState();
      if (!generationReady(state)) continue;
      registered.clear();
      for (const task of tasks) {
        if (task.id.startsWith('tet-release-') || task.id === wakeId) registered.set(task.id, task);
      }
      if (restoredGeneration !== state.generation) {
        await watches.restore();
        await updateWake();
        if (sessionSignal.aborted || !generationReady(await client.getState())) return;
        restoredGeneration = state.generation;
        notify();
      }
      // Process due release signals before any optional inference on the shared wake.
      for (const task of [...registered.values()].sort((a, b) => (a.id === wakeId) - (b.id === wakeId))) {
        if (sessionSignal.aborted || !generationReady(await client.getState())) return;
        const wake = task.id === wakeId;
        if (task.threadMode !== 'signal' || task.prompt !== (wake ? wakePrompt : prompt) ||
            !task.enabled || task.blockedByPolicy ||
            task.lastRunStatus !== 'succeeded') continue;
        const row = cursor.get(task.id);
        if (!row || task.createdAt !== row.createdAt || task.runCount <= row.consumed) continue;
        let mutated;
        if (wake) {
          mutated = await background.check(sessionSignal);
          await updateWake();
        } else {
          const { result } = await watches.check(row.watchId);
          mutated = !['skipped', 'unchanged', 'quiet'].includes(result);
        }
        // A fresh read covers every missed occurrence. A recreated schedule has its own counter.
        if (sessionSignal.aborted || !generationReady(await client.getState())) return;
        consume.run(task.runCount, task.id, task.createdAt);
        if (mutated) notify();
      }
    }
  }

  function stopSession() {
    clearTimeout(timer);
    if (!session) return;
    const active = session;
    session = null;
    registered.clear();
    active.controller.abort();
  }

  function sync() {
    if (signal.aborted || !started) return;
    if (!homeReady()) {
      stopSession();
      return;
    }
    const targetGeneration = host.generation;
    if (session && session.generation !== targetGeneration) stopSession();
    if (listening || retry) return;
    const current = { controller: new AbortController(), generation: targetGeneration };
    session = current;
    const sessionSignal = AbortSignal.any([signal, current.controller.signal]);
    listening = listen(sessionSignal)
      .catch(async () => {
        if (sessionSignal.aborted || !await verifiedReady()) return;
        db.prepare(`UPDATE tet_watches SET risk = ? WHERE status = 'active'`)
          .run('Tet lost its schedule subscription. A reminder may be delayed.');
        background?.unavailable();
        notify();
      })
      .finally(() => {
        if (session === current) session = null;
        listening = null;
        restoredGeneration = undefined;
        if (!homeReady()) return;
        if (current.generation !== host.generation || current.controller.signal.aborted) return sync();
        retry = setTimeout(() => { retry = null; sync(); }, 30_000).unref();
      });
  }

  const action = fn => async (...args) => {
    await requireReady();
    const result = await fn(...args);
    notify();
    return result;
  };
  return {
    ...watches,
    updateWake,
    feeds: [...sources.values()].map(({ id, name, github }) => ({ id, name, github })),
    restore: async () => { if (await verifiedReady()) return watches.restore(); },
    check: async id => (await verifiedReady() ? watches.check(id) : { result: 'skipped' }),
    create: action(watches.create), pause: action(watches.pause), resume: action(watches.resume),
    cancel: action(watches.cancel), readNotification: action(watches.readNotification),
    helpers: { ...watches.helpers, enable: action(watches.helpers.enable) },
    sync,
    start() {
      if (signal.aborted || started) return;
      started = true;
      sync();
    },
    async close() {
      controller.abort();
      clearTimeout(retry);
      stopSession();
      await listening;
      await checking;
      await wakeChange;
    },
  };
}
