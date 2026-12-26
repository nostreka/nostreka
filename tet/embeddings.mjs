// SPDX-License-Identifier: MPL-2.0
import { hash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { fail, granted, liveRef } from "../shared/seszat.mjs";
import { listed, listThreads, loadThreads, ownsThread } from "./lineage.mjs";
import { eventPrefix } from "../client/transcript.mjs";

const openai = "text-embedding-3-large";
const dimensions = { local: 384, openai: 1024 };
const models = { local: "multilingual-e5-small@761b726d", openai: `${openai}@${dimensions.openai}` };

function encoder(directory, provider, key) {
  const controller = new AbortController();
  const { signal } = controller;
  const pending = new Map();
  let worker, sequence = 0, retryAt = 0, delay = 60_000;
  async function embed(texts, { query = false, signal: request } = {}) {
    signal.throwIfAborted();
    request?.throwIfAborted();
    if (provider === "openai") {
      if (Date.now() < retryAt) fail(503, "Check your OpenAI API key.");
      const response = await fetch("https://api.openai.com/v1/embeddings", {
        method: "POST", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000), ...(request ? [request] : [])]),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: openai, dimensions: dimensions.openai, input: texts }),
      });
      if (response.status === 401) {
        retryAt = Date.now() + delay;
        delay = Math.min(delay * 2, 3_600_000);
        fail(400, "Check your OpenAI API key.");
      }
      if (!response.ok) fail(503, "OpenAI embeddings unavailable.");
      const { data } = await response.json();
      if (!Array.isArray(data) || data.length !== texts.length) fail(502, "Incomplete OpenAI embeddings.");
      delay = 60_000;
      return data.sort((a, b) => a.index - b.index).map(({ index, embedding }, i) => {
        if (index !== i || !Array.isArray(embedding) || embedding.length !== dimensions.openai ||
            !embedding.every(value => Number.isFinite(value) && Number.isFinite(Math.fround(value)))) {
          fail(502, "Invalid OpenAI embedding.");
        }
        return Float32Array.from(embedding);
      });
    }
    // ONNX and the tokenizer both do synchronous CPU work.
    if (!worker) {
      worker = new Worker(new URL("./local-embeddings.mjs", import.meta.url), { workerData: directory, env: {} });
      worker.on("message", ({ id, vectors, error }) => {
        const call = pending.get(id);
        if (error) call?.reject(new Error(error));
        else call?.resolve(vectors);
      });
      worker.on("error", () => {}); // Retry initialization after the worker exits.
      worker.on("exit", () => {
        worker = null;
        for (const call of pending.values()) call.reject(new Error("Local embeddings unavailable."));
      });
    }
    const id = ++sequence;
    const call = Promise.withResolvers();
    pending.set(id, call);
    const abort = () => call.reject(request.reason);
    request?.addEventListener("abort", abort, { once: true });
    try {
      worker.postMessage({ texts, id, query });
      return await call.promise;
    } finally {
      pending.delete(id);
      request?.removeEventListener("abort", abort);
    }
  }
  async function close() {
    controller.abort();
    if (!worker) return;
    // Terminating a worker inside a native ONNX call aborts the whole process, so it exits between calls.
    const exited = Promise.withResolvers();
    worker.once("exit", exited.resolve);
    worker.postMessage("close");
    await exited.promise;
  }
  return { provider, model: models[provider], embed, signal, close };
}

// SQLite owns the vectors. A flat matrix keeps the synchronous scan off the database.
function vectorIndex(sql, width, hasSpaceFiles) {
  const threads = new Map();
  const free = [];
  let used = 0;
  let matrix = new Float32Array(width * sql.get`SELECT count(*) n FROM tet_vectors`.n);
  function put(thread, id, post, vector) {
    let group = threads.get(thread);
    if (!group) {
      group = { ref: JSON.parse(thread), rows: new Map() };
      threads.set(thread, group);
    }
    const offset = group.rows.get(id)?.offset ?? free.pop() ?? used++ * width;
    if (offset >= matrix.length) {
      const larger = new Float32Array(Math.max(width * 256, matrix.length * 2));
      larger.set(matrix);
      matrix = larger;
    }
    matrix.set(vector, offset);
    group.rows.set(id, { id, post, offset });
  }
  // Cascades and forgetting can delete rows outside the indexer. Consume only committed deletions.
  function evict() {
    const removed = sql.all`SELECT thread,messageId FROM tet_evicted`;
    if (removed.length) sql.run`DELETE FROM tet_evicted`;
    for (const { thread, messageId } of removed) {
      const group = threads.get(thread);
      const row = group?.rows.get(messageId);
      if (!row) continue;
      matrix.fill(0, row.offset, row.offset + width);
      free.push(row.offset);
      group.rows.delete(messageId);
      if (!group.rows.size) threads.delete(thread);
    }
  }
  for (const { thread, messageId, post, vector } of sql.iterate`SELECT thread,messageId,post,vector FROM tet_vectors`) {
    if (vector.byteLength === width * 4) put(thread, messageId, post, new Float32Array(vector.buffer, vector.byteOffset, width));
  }
  // With `perThread`, each conversation counts once, by its closest message.
  function scan(space, query, readable, canReadPost, perThread) {
    evict();
    const hits = [];
    function add(hit) {
      if (hits.length === 30 && hit.score <= hits[29].score) return;
      let at = hits.length;
      while (at && hit.score > hits[at - 1].score) --at;
      hits.splice(at, 0, hit);
      if (hits.length > 30) hits.pop();
    }
    for (const [thread, { ref, rows }] of threads) {
      let revision;
      if (perThread && ["library", "tet"].includes(ref.source)) continue;
      if (ref.source === "seszat") {
        if (!readable(ref)) continue;
      } else if (ref.source === "library") {
        if (hasSpaceFiles()) {
          const sf = sql.get`SELECT revisionId FROM lib_space_files WHERE itemId=${ref.threadId}
            AND deleted=0 AND dataless=0 AND spaceId IN (SELECT source FROM lib_access WHERE reader=${space}) LIMIT 1`;
          if (sf) {
            revision = sf.revisionId;
          } else if (sql.get`SELECT 1 FROM lib_file_migrations WHERE itemId=${ref.threadId} AND status='done'`) {
            continue;
          }
        }
        if (!revision) {
          revision = sql.get`SELECT revisionId FROM lib_revisions WHERE id=${ref.threadId}
            AND spaceId IN (SELECT source FROM lib_access WHERE reader=${space}) ORDER BY seq DESC LIMIT 1`?.revisionId;
        }
        if (!revision) continue;
      } else if (!sql.get`SELECT 1 FROM lib_threads WHERE key=${thread}
        AND spaceId IN (SELECT source FROM lib_access WHERE reader=${space})`) continue;
      let best;
      for (const { id, offset, post } of rows.values()) {
        if ((revision && revision !== id) || (post && !canReadPost?.(post))) continue;
        let score = 0;
        for (let i = 0; i < width; ++i) score += query[i] * matrix[offset + i];
        if (perThread ? best && score <= best.score : hits.length === 30 && score <= hits[29].score) continue;
        const hit = { ref: { ...ref, messageId: id }, score };
        if (perThread) best = hit;
        else add(hit);
      }
      if (best) add(best);
    }
    return hits;
  }
  function postFor({ environmentId, threadId, messageId }) {
    return threads.get(JSON.stringify(liveRef(environmentId, threadId)))?.rows.get(messageId)?.post;
  }
  return { put, evict, scan, postFor };
}

export function createEmbeddings(db, { lib, hosts, home, contact, directory, config }) {
  const sql = db.createTagStore();
  db.exec(`
    CREATE TABLE IF NOT EXISTS tet_search (id INTEGER PRIMARY KEY CHECK(id=1), provider TEXT, model TEXT, apiKey TEXT, ready INTEGER);
    CREATE TABLE IF NOT EXISTS tet_vectors (
      thread TEXT, messageId TEXT, post TEXT, digest TEXT, provider TEXT, model TEXT, vector BLOB NOT NULL,
      message INTEGER UNIQUE REFERENCES lib_messages(seq) ON DELETE CASCADE,
      revision INTEGER UNIQUE REFERENCES lib_revisions(seq) ON DELETE CASCADE,
      PRIMARY KEY(thread,messageId));
    CREATE TABLE IF NOT EXISTS tet_delegations (thread TEXT PRIMARY KEY, parent TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS tet_forget_vector AFTER INSERT ON lib_removed
    WHEN new.key->>'source'='seszat' AND new.key->>'fileId' IS NULL BEGIN
      DELETE FROM tet_vectors WHERE thread IN (
        WITH RECURSIVE forgotten(thread) AS (
          SELECT json_remove(new.key,'$.messageId') UNION
          SELECT d.thread FROM tet_delegations d JOIN forgotten f ON d.parent=f.thread
          WHERE new.key->>'messageId' IS NULL
        ) SELECT thread FROM forgotten
      ) AND (new.key->>'messageId' IS NULL OR messageId=new.key->>'messageId');
    END;
    CREATE TEMP TABLE IF NOT EXISTS tet_evicted(thread TEXT, messageId TEXT);
    CREATE TEMP TRIGGER IF NOT EXISTS tet_evict AFTER DELETE ON main.tet_vectors BEGIN
      INSERT INTO tet_evicted VALUES(old.thread, old.messageId);
    END;
  `);
  const configured = process.env.NOSTREKA_TET_EMBEDDINGS ?? config.embeddings?.provider;
  const secret = process.env.NOSTREKA_TET_OPENAI_KEY ?? config.embeddings?.apiKey;
  const saved = sql.get`SELECT * FROM tet_search`;
  const provider = configured ?? saved?.provider ?? "local";
  const key = provider === "openai" ? secret ?? saved?.apiKey : null;
  if (!["local", "openai"].includes(provider)) fail(400, "Choose local or OpenAI embeddings.");
  if (provider === "openai" && !validKey(key)) fail(400, "Configure an OpenAI API key for Tet embeddings.");
  const hasSpaceFiles = () => Boolean(lib?.spaceFiles?.enabled &&
    sql.get`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lib_space_files'`);
  let current = encoder(directory, provider, key);
  let timer, resident, switching, ready = false, failed = false;
  const stamps = new Map();
  // A thread's history read can time out on every try. Retrying it each pass loads its host.
  const snapshotRetries = new Map();
  const visits = new WeakMap();
  const schedule = delay => { timer = setTimeout(sync, delay).unref(); };
  const sameModel = saved?.model === current.model && saved.provider === provider;
  // A configuration change also needs a successful probe before discarding a working index.
  if (provider === "local" || sameModel || !saved) activate(current, key);

  function validKey(value) {
    return typeof value === "string" && /^[!-~]{1,512}$/.test(value);
  }

  function activate(engine, key) {
    const { provider, model } = engine;
    const keep = sql.get`SELECT ready FROM tet_search WHERE provider=${provider} AND model=${model}`;
    ready = !!keep?.ready;
    failed = false;
    stamps.clear();
    snapshotRetries.clear();
    const savedKey = secret ? null : key;
    sql.run`INSERT OR REPLACE INTO tet_search VALUES(1,${provider},${model},${savedKey},${Number(ready)})`;
    sql.run`DELETE FROM tet_vectors WHERE provider!=${provider} OR model!=${model} OR length(vector)!=${dimensions[provider] * 4}`;
    sql.run`DELETE FROM tet_evicted`;
    purgeRevoked();
    current = engine;
    resident = vectorIndex(sql, dimensions[provider], hasSpaceFiles);
  }

  function settings({ provider, apiKey } = {}, signal) {
    if (provider === undefined) {
      return { provider: current.provider, managed: configured !== undefined, homeKey: !!secret, ready, failed };
    }
    if (configured !== undefined || !["local", "openai"].includes(provider)) fail(400, "Check the home configuration.");
    if (switching) fail(409, "A provider change is in progress.");
    const key = provider === "openai" ? secret ?? (typeof apiKey === "string" ? apiKey.trim() : null) : null;
    if (provider === "openai" && !validKey(key)) fail(400, "Enter your OpenAI API key.");
    switching = encoder(directory, provider, key);
    return change(switching, key, signal);
  }

  async function change(engine, key, signal) {
    try {
      if (engine.provider === "openai") await engine.embed(["Tet"], { signal });
      signal?.throwIfAborted();
      engine.signal.throwIfAborted();
      clearTimeout(timer);
      await current.close();
      engine.signal.throwIfAborted();
      activate(engine, key);
      schedule(0);
      return settings();
    } finally { switching = null; }
  }

  // Logs name the failure kind only, never message text or keys.
  const failure = error => error?.reason ?? error?.status ?? error?.name ?? "error";
  // A failed thread or batch keeps no vector or stamp, so a later pass retries it.
  function skip(engine, pass, stage, error) {
    if (engine.signal.aborted) throw error;
    const kind = `${stage} ${failure(error)}`;
    pass.skipped.set(kind, (pass.skipped.get(kind) ?? 0) + 1);
  }

  // A sliced string can keep a whole document alive until its batch finishes.
  function queuedText(engine, text) {
    const limit = engine.provider === "local" ? 2500 : 8000;
    return text.length <= limit ? text : Buffer.from(text.slice(0, limit), "utf16le").toString("utf16le");
  }

  // Returns false when a batch was skipped.
  async function index(engine, rows, allowed, pass) {
    // Group similar lengths to limit padding. Long inputs need quadratic attention buffers.
    rows.sort((a, b) => a.text.length - b.text.length);
    const local = engine.provider === "local";
    let complete = true;
    for (let i = 0; i < rows.length; i += 64) {
      const group = rows.slice(i, i + 64);
      const writes = [];
      for (let j = 0; j < group.length;) {
        engine.signal.throwIfAborted();
        const size = !local ? 64 : group[Math.min(j + 15, group.length - 1)].text.length <= 256 ? 16 : 4;
        const batch = group.slice(j, j + size).filter(allowed);
        j += size;
        if (!batch.length) continue;
        let vectors;
        try {
          vectors = await engine.embed(batch.map(row => local ? row.text.slice(0, 2500) :
            Buffer.from(row.text.slice(0, 8000)).subarray(0, 8000).toString()));
        } catch (error) {
          skip(engine, pass, "embed", error);
          complete = false;
          continue;
        }
        engine.signal.throwIfAborted();
        batch.forEach((row, k) => writes.push({ row, vector: vectors[k] }));
      }
      const accepted = writes.filter(({ row }) => allowed(row));
      if (!accepted.length) continue;
      db.exec("BEGIN");
      try {
        for (const { row, vector } of accepted) {
          sql.run`INSERT OR REPLACE INTO tet_vectors VALUES (${row.thread},${row.id},${row.post ?? null},
            ${row.digest ?? null},${engine.provider},${engine.model},${vector},${row.message ?? null},${row.revision ?? null})`;
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      resident.evict();
      for (const { row, vector } of accepted) resident.put(row.thread, row.id, row.post, vector);
      pass.indexed += accepted.length;
    }
    return complete;
  }

  async function library(engine, pass) {
    if (lib?.reconcileSpaceFiles?.()) resident?.evict();
    const chunkSize = 256;
    const maxChunkChars = 2_000_000;
    const allowed = row => {
      if (row.message != null) {
        return sql.get`SELECT 1 FROM lib_messages WHERE seq=${row.message} AND thread=${row.thread} AND id=${row.id}
          AND body->>'text'=${row.text}`;
      }
      if (row.spaceFile) {
        return sql.get`SELECT 1 FROM lib_space_files WHERE itemId=${row.itemId} AND revisionId=${row.id} AND deleted=0 AND dataless=0`;
      }
      return sql.get`SELECT 1 FROM lib_revisions WHERE seq=${row.revision} AND revisionId=${row.id}`;
    };
    let rows = [], chars = 0;
    async function flush() {
      if (!rows.length) return;
      const batch = rows;
      rows = [];
      chars = 0;
      await index(engine, batch, allowed, pass);
      engine.signal.throwIfAborted();
    }
    async function push(row) {
      rows.push(row);
      chars += row.text.length;
      if (rows.length >= chunkSize || chars >= maxChunkChars) await flush();
    }
    // Stop at the original high-water marks even if new items arrive while embedding.
    const lastMessage = sql.get`SELECT max(seq) n FROM lib_messages`.n;
    const lastRevision = sql.get`SELECT max(seq) n FROM lib_revisions`.n;
    for (let after = -Number.MAX_SAFE_INTEGER;;) {
      // CASE keeps SQLite from parsing the JSON of every already indexed message on each pass.
      const page = sql.all`SELECT seq message,thread,id,body->>'text' text FROM lib_messages
        WHERE seq>${after} AND seq<=${lastMessage}
          AND CASE WHEN EXISTS (SELECT 1 FROM tet_vectors WHERE message=lib_messages.seq) THEN 0
            ELSE body->>'role' IN ('user','assistant') AND trim(body->>'text')!='' END
        ORDER BY seq LIMIT 64`;
      if (!page.length) break;
      after = page.at(-1).message;
      for (const row of page) await push(row);
      if (page.length < 64) break;
    }
    const spaceFilesActive = hasSpaceFiles();
    const migrated = spaceFilesActive
      ? new Set(sql.all`SELECT itemId FROM lib_file_migrations WHERE status='done'`.map(r => r.itemId))
      : null;
    for (let after = -Number.MAX_SAFE_INTEGER;;) {
      const page = sql.all`SELECT seq revision,id,revisionId,data,
          (data->>'searchable'='text' AND bytes IS NOT NULL) hasText
        FROM lib_revisions
        WHERE seq>${after} AND seq<=${lastRevision}
          AND NOT EXISTS (SELECT 1 FROM tet_vectors WHERE revision=lib_revisions.seq)
          AND NOT EXISTS (SELECT 1 FROM lib_revisions newer WHERE newer.id IS lib_revisions.id AND newer.seq>lib_revisions.seq)
        ORDER BY seq LIMIT ${chunkSize}`;
      if (!page.length) break;
      after = page.at(-1).revision;
      for (const row of page) {
        if (migrated?.has(row.id)) continue;
        const item = JSON.parse(row.data);
        const content = row.hasText
          ? sql.get`SELECT CAST(bytes AS TEXT) content FROM lib_revisions WHERE seq=${row.revision}`?.content
          : null;
        const thread = JSON.stringify({ source: "library", environmentId: "home", threadId: row.id });
        const text = [item.name, item.text, item.statement?.text, content].filter(Boolean).join("\n");
        if (!text.trim()) continue;
        await push({ thread, id: row.revisionId, revision: row.revision, text: queuedText(engine, text) });
      }
      if (page.length < chunkSize) break;
    }
    if (spaceFilesActive) {
      const lastFile = sql.get`SELECT max(rowid) n FROM lib_space_files`.n;
      for (let after = -Number.MAX_SAFE_INTEGER;;) {
        const page = sql.all`SELECT rowid,itemId,revisionId FROM lib_space_files
          WHERE rowid>${after} AND rowid<=${lastFile} AND deleted=0 AND dataless=0
          ORDER BY rowid LIMIT ${chunkSize}`;
        if (!page.length) break;
        after = page.at(-1).rowid;
        for (const { rowid, itemId, revisionId } of page) {
          const thread = JSON.stringify({ source: "library", environmentId: "home", threadId: itemId });
          if (sql.get`SELECT 1 FROM tet_vectors WHERE thread=${thread} AND messageId=${revisionId}`) continue;
          // The file may have changed or disappeared while the previous batch was in flight.
          const row = sql.get`SELECT * FROM lib_space_files WHERE rowid=${rowid} AND itemId=${itemId}
            AND revisionId=${revisionId} AND deleted=0 AND dataless=0`;
          if (!row) continue;
          sql.run`DELETE FROM tet_vectors WHERE thread=${thread} AND messageId!=${row.revisionId}`;
          let body = "";
          if (row.searchable === "text") {
            const sp = lib.space(row.spaceId);
            const content = lib.spaceFiles.readTextForEmbedding(sp, row);
            if (content === null) continue;
            body = content;
          }
          const text = [row.relPath, body].filter(Boolean).join("\n");
          if (!text.trim()) continue;
          await push({ thread, id: row.revisionId, spaceFile: true, itemId: row.itemId, digest: row.sha256 ?? row.revisionId, text: queuedText(engine, text) });
        }
        resident.evict();
        if (page.length < chunkSize) break;
      }
    }
    await flush();
  }

  // Returns false when the host could not be listed or changed during the pass.
  async function live(engine, host, pass) {
    const { environmentId, client, config } = host;
    let shells;
    try {
      shells = await listThreads(host);
      // A delegated thread whose parent host is unreachable stays unlisted. The rest of this host is indexed.
      // A work host is listed only on its own visit, so its last listing resolves parents until the next one.
      await loadThreads(hosts, shells.flatMap(row => row.delegatedFrom ?? [])
        .filter(ref => !hosts.get(ref.environmentId)?.connect)).catch(() => {});
    } catch (error) {
      skip(engine, pass, "list", error);
      return false;
    }
    engine.signal.throwIfAborted();
    const active = ref => host.config === config && listed(host, ref.threadId) && lib.spaceOf(ref);
    // A parent on a host that is offline or not yet listed on this connection is unresolved, not gone.
    // Its delegated thread keeps its vectors and stays out of results, as `sourceThread` fails closed.
    function unresolved(id) {
      const seen = new Set();
      for (let parent = host.lineage.parents.get(id); parent && !seen.has(JSON.stringify(parent));) {
        seen.add(JSON.stringify(parent));
        const owner = hosts.get(parent.environmentId);
        if (!owner || !granted(owner)) return false;
        if (!owner.ready || owner.lineage?.config !== owner.config) return true;
        parent = owner.lineage.parents.get(parent.threadId);
      }
      return false;
    }
    const threads = new Set();
    for (const shell of shells) {
      const ref = liveRef(environmentId, shell.id);
      const tet = host === home && contact()?.threadId === shell.id;
      if (home.tetOnly && host === home && !tet) continue;
      const thread = JSON.stringify(ref);
      if (!active(ref)) {
        if (listed(host, shell.id) && unresolved(shell.id)) threads.add(thread);
        continue;
      }
      const parent = host.lineage.parents.get(shell.id);
      const stamp = JSON.stringify([shell.updatedAt, shell.itemCount, tet, parent]);
      if (stamps.get(thread) === stamp) { threads.add(thread); continue; }
      if (parent) sql.run`INSERT OR REPLACE INTO tet_delegations VALUES(${thread},${JSON.stringify(parent)})`;
      else sql.run`DELETE FROM tet_delegations WHERE thread=${thread}`;
      if (snapshotRetries.get(thread) > Date.now()) {
        skip(engine, pass, "snapshot", { reason: "backoff" });
        threads.add(thread);
        continue;
      }
      // A very large thread's full snapshot does not fit in memory, so read its newest window, then older pages.
      const read = request => request.catch(error => skip(engine, pass, "snapshot", error));
      const snapshot = await read(client.threads.getSnapshot(shell.id, { bounded: true }));
      engine.signal.throwIfAborted();
      if (!snapshot) {
        snapshotRetries.set(thread, Date.now() + 3_600_000);
        threads.add(thread);
        continue;
      }
      const { projection } = snapshot;
      if (!active(ref) || projection.thread.id !== shell.id || projection.thread.deletedAt || !ownsThread(host, projection.thread)) continue;
      threads.add(thread);
      const users = new Map(projection.runs.map(run => [run.id, run.userMessageId]));
      const previous = new Map(sql.all`SELECT messageId,digest FROM tet_vectors WHERE thread=${thread}`
        .map(row => [row.messageId, row.digest]));
      const seen = new Set();
      let page = { items: projection.visibleTurnItems, messages: projection.messages,
        nextCursor: snapshot.historyCursor, hasMoreHistory: snapshot.hasMoreHistory };
      let indexed = true, streaming = false, waiting = [];
      const cursors = new Set();
      while (page) {
        const records = page.messages ?? [];
        const messages = new Map(records.filter(row => row.threadId === shell.id).map(row => [row.id, row]));
        streaming ||= records.some(row => row.streaming) || page.items.some(row => row.item.streaming);
        const rows = [], candidates = waiting;
        waiting = [];
        for (const { sourceThreadId, item } of page.items) {
          if (sourceThreadId !== shell.id || !["user_message", "assistant_message"].includes(item.type)) continue;
          const message = messages.get(item.messageId);
          if (message && !["user", "assistant"].includes(message.role)) continue;
          // The snapshot has only its window's runs. An older run starts with its one non-steer user message.
          if (item.type === "user_message" && item.runId && !item.inputIntent?.includes("steer") &&
              !users.has(item.runId)) users.set(item.runId, item.messageId);
          candidates.push({ item, text: message?.text ?? item.text, streaming: message?.streaming ?? item.streaming });
        }
        for (const candidate of candidates) {
          const { item, text } = candidate;
          const id = item.messageId;
          // A matter check from the home is never shown, so it is never indexed. Tet's reply to it is.
          if (candidate.streaming || !text?.trim() || id.startsWith(eventPrefix)) continue;
          const post = tet ? (item.type === "user_message" ? id : users.get(item.runId)) : null;
          // A reply can come pages before the post that started its run.
          if (tet && !post && page.hasMoreHistory) { waiting.push(candidate); continue; }
          if (tet && (!post || !sql.get`SELECT 1 FROM tet_posts WHERE threadId=${shell.id}
            AND messageId=${post} AND kind='tet'`)) continue;
          const digest = hash("sha256", JSON.stringify([post, text]));
          if (!seen.has(id) && previous.get(id) !== digest) {
            rows.push({ thread, id, post, text: queuedText(engine, text), digest });
          }
          seen.add(id);
        }
        indexed = await index(engine, rows, row => active({ ...ref, messageId: row.id }), pass) && indexed;
        engine.signal.throwIfAborted();
        if (!page.hasMoreHistory || !page.nextCursor) break;
        // A repeated cursor would loop forever. Treat the thread as unread and back off.
        if (cursors.has(page.nextCursor)) {
          skip(engine, pass, "history", { reason: "cursor" });
          page = null;
          break;
        }
        cursors.add(page.nextCursor);
        page = await read(client.threads.getHistoryPage(shell.id, { cursor: page.nextCursor, view: "conversation" }));
        engine.signal.throwIfAborted();
      }
      if (!page) snapshotRetries.set(thread, Date.now() + 3_600_000);
      else {
        snapshotRetries.delete(thread);
        for (const id of previous.keys()) {
          if (!seen.has(id)) sql.run`DELETE FROM tet_vectors WHERE thread=${thread} AND messageId=${id}`;
        }
      }
      if (page && indexed && active(ref) && !streaming) stamps.set(thread, stamp);
      else stamps.delete(thread);
    }
    if (host.config !== config || !granted(host) || !host.ready) return false;
    for (const { thread } of sql.all`SELECT DISTINCT thread FROM tet_vectors
      WHERE thread->>'source'='seszat' AND thread->>'environmentId'=${environmentId}`) {
      if (threads.has(thread)) continue;
      sql.run`DELETE FROM tet_vectors WHERE thread=${thread}`;
      stamps.delete(thread);
    }
    return true;
  }

  function purgeRevoked() {
    for (const { thread } of sql.all`SELECT DISTINCT thread FROM tet_vectors WHERE thread->>'source'='seszat'`) {
      if (granted(hosts.get(JSON.parse(thread).environmentId))) continue;
      sql.run`DELETE FROM tet_vectors WHERE thread=${thread}`;
      stamps.delete(thread);
    }
  }

  async function sync() {
    clearTimeout(timer);
    const engine = current;
    try {
      if (!resident) {
        await engine.embed(["Tet"]);
        engine.signal.throwIfAborted();
        activate(engine, key);
      }
      purgeRevoked();
      resident.evict();
      const pass = { indexed: 0, skipped: new Map() };
      await library(engine, pass).catch(error => skip(engine, pass, "library", error));
      let reached = 0, unreached = 0;
      for (const host of hosts.values()) {
        engine.signal.throwIfAborted();
        if (!host.ready || !granted(host)) continue;
        // Reading a work host dials it through Connect. Visit it when it connects, then every ten minutes.
        const { config } = host;
        if (host.connect && visits.get(config) > Date.now()) continue;
        const done = await (host.hold ? host.hold(() => live(engine, host, pass)) : live(engine, host, pass));
        if (host.connect) visits.set(config, Date.now() + 600_000);
        if (done) reached++;
        else unreached++;
      }
      if (!engine.signal.aborted) {
        resident.evict();
        failed = unreached > 0 || pass.skipped.size > 0;
        if (!ready && !unreached && (home.ready || !hosts.size)) {
          sql.run`UPDATE tet_search SET ready=1`;
          ready = true;
        }
        if (pass.indexed || failed) {
          const skipped = [...pass.skipped].map(([kind, count]) => `${count} ${kind}`).join(", ");
          console.warn(`Tet search: ${pass.indexed} indexed, ${reached}/${reached + unreached} hosts reached, ` +
            `${ready ? "ready" : "not ready"}${skipped ? `, skipped ${skipped}` : ""}.`);
        }
      }
    } catch (error) {
      if (!engine.signal.aborted) {
        failed = true;
        console.warn(`Tet search: pass stopped (${failure(error)}).`);
      }
    } finally {
      if (!engine.signal.aborted) schedule(home.ready || !hosts.size ? 30_000 : 5000);
    }
  }

  async function search(space, question, readable, canReadPost, signal, perThread) {
    if (!ready) return;
    lib?.reconcileSpaceFiles?.(space);
    resident.evict();
    if (!sql.get`SELECT 1 FROM tet_vectors LIMIT 1`) return;
    const engine = current;
    const [query] = await engine.embed([question], { query: true, signal });
    engine.signal.throwIfAborted();
    signal?.throwIfAborted();
    return resident.scan(space, query, readable, canReadPost, perThread);
  }
  async function close() {
    clearTimeout(timer);
    await Promise.all([switching?.close(), current.close()]);
  }
  return { sync, settings, search, close, postFor: ref => resident?.postFor(ref) };
}
