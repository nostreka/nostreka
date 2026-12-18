// SPDX-License-Identifier: MPL-2.0
import { hash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { fail, granted, liveRef } from "../shared/seszat.mjs";
import { listed, listThreads, loadThreads, ownsThread } from "./lineage.mjs";

const models = { local: "multilingual-e5-small@761b726d", openai: "text-embedding-3-large" };

function encoder(directory, provider, key) {
  const controller = new AbortController();
  const { signal } = controller;
  const pending = new Map();
  let worker, sequence = 0;
  async function embed(texts) {
    signal.throwIfAborted();
    if (provider === "openai") {
      if (!key) throw new Error("Missing OpenAI key.");
      const response = await fetch("https://api.openai.com/v1/embeddings", {
        method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: models.openai, dimensions: 1024, input: texts }),
      });
      if (!response.ok) throw new Error("OpenAI embeddings unavailable.");
      const { data } = await response.json();
      return data.sort((a, b) => a.index - b.index).map(row => Float32Array.from(row.embedding));
    }
    // ONNX and the tokenizer both do synchronous CPU work.
    if (!worker) {
      worker = new Worker(new URL("./local-embeddings.mjs", import.meta.url), { workerData: directory, env: {} });
      worker.on("message", ({ id, vectors }) => {
        pending.get(id).resolve(vectors);
        pending.delete(id);
      });
      worker.on("error", () => {}); // Failed downloads and inference are retried on the next pass.
      worker.on("exit", () => {
        worker = null;
        for (const call of pending.values()) call.reject(new Error("Local embeddings unavailable."));
        pending.clear();
      });
    }
    const call = Promise.withResolvers();
    pending.set(++sequence, call);
    worker.postMessage({ texts, id: sequence });
    return call.promise;
  }
  return { provider, model: models[provider], embed, signal, close() { controller.abort(); void worker?.terminate(); } };
}

export function createEmbeddings(db, { lib, hosts, home, contact, directory, config }) {
  const sql = db.createTagStore();
  db.exec(`
    CREATE TABLE IF NOT EXISTS tet_search (id INTEGER PRIMARY KEY CHECK(id=1), provider TEXT, apiKey TEXT);
    CREATE TABLE IF NOT EXISTS tet_vectors (
      thread TEXT, messageId TEXT, post TEXT, digest TEXT, provider TEXT, model TEXT, vector BLOB,
      message INTEGER UNIQUE REFERENCES lib_messages(seq) ON DELETE CASCADE,
      revision INTEGER UNIQUE REFERENCES lib_revisions(seq) ON DELETE CASCADE,
      PRIMARY KEY(thread,messageId));
    CREATE TRIGGER IF NOT EXISTS tet_forget_vector AFTER INSERT ON lib_removed
    WHEN new.key->>'source'='seszat' AND new.key->>'fileId' IS NULL BEGIN
      DELETE FROM tet_vectors WHERE thread=json_remove(new.key,'$.messageId')
        AND (new.key->>'messageId' IS NULL OR messageId=new.key->>'messageId');
    END;
  `);
  const configured = process.env.NOSTREKA_TET_EMBEDDINGS ?? config.embeddings?.provider;
  const secret = process.env.NOSTREKA_TET_OPENAI_KEY ?? config.embeddings?.apiKey;
  const saved = sql.get`SELECT * FROM tet_search`;
  let current, timer, ready = false, failed = false;
  const stamps = new Map();
  const schedule = delay => { timer = setTimeout(sync, delay).unref(); };

  function use(provider, key) {
    if (!["local", "openai"].includes(provider)) fail(400, "Choose local or OpenAI embeddings.");
    clearTimeout(timer);
    current?.close();
    ready = failed = false;
    stamps.clear();
    current = encoder(directory, provider, key);
    sql.run`DELETE FROM tet_vectors WHERE provider!=${provider} OR model!=${current.model}`;
  }
  use(configured ?? saved?.provider ?? "local", secret ?? saved?.apiKey);

  function settings({ provider, apiKey } = {}) {
    if (provider !== undefined) {
      if (configured !== undefined || !["local", "openai"].includes(provider)) fail(400, "Check the home configuration.");
      const key = provider === "openai" ? secret ?? apiKey?.trim() : null;
      if (provider === "openai" && (!key || !/^[!-~]{1,512}$/.test(key))) fail(400, "Enter your OpenAI API key.");
      sql.run`INSERT OR REPLACE INTO tet_search VALUES (1,${provider},${secret ? null : key})`;
      use(provider, key);
      schedule(0);
    }
    return { provider: current.provider, managed: configured !== undefined, homeKey: !!secret, ready, failed };
  }

  async function index(engine, rows, allowed) {
    // Group similar lengths to limit padding, and bound OpenAI input even for non-ASCII text.
    rows.sort((a, b) => a.text.length - b.text.length);
    // Keep local batches small because attention buffers grow quadratically with input length.
    const size = engine.provider === "local" ? 4 : 16;
    for (let i = 0; i < rows.length; i += size) {
      engine.signal.throwIfAborted();
      const batch = rows.slice(i, i + size).filter(allowed);
      if (!batch.length) continue;
      const vectors = await engine.embed(batch.map(row => engine.provider === "local" ? row.text.slice(0, 6000) :
        Buffer.from(row.text.slice(0, 8000)).subarray(0, 8000).toString()));
      engine.signal.throwIfAborted();
      db.exec("BEGIN");
      try {
        for (const [j, row] of batch.entries()) {
          if (!allowed(row)) continue;
          sql.run`INSERT OR REPLACE INTO tet_vectors VALUES (${row.thread},${row.id},${row.post ?? null},
            ${row.digest ?? null},${engine.provider},${engine.model},${vectors[j]},${row.message ?? null},${row.revision ?? null})`;
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    }
  }

  async function library(engine) {
    const rows = sql.all`SELECT seq message,thread,id,body->>'text' text FROM lib_messages
      WHERE seq NOT IN (SELECT message FROM tet_vectors WHERE message IS NOT NULL)
        AND body->>'role' IN ('user','assistant') AND trim(body->>'text')!=''`;
    for (const row of sql.all`SELECT seq revision,id,revisionId,data,
        CASE WHEN data->>'searchable'='text' THEN CAST(bytes AS TEXT) END content
        FROM lib_revisions WHERE seq IN (SELECT max(seq) FROM lib_revisions GROUP BY id)
        AND seq NOT IN (SELECT revision FROM tet_vectors WHERE revision IS NOT NULL)`) {
      const item = JSON.parse(row.data);
      const thread = JSON.stringify({ source: "library", environmentId: "home", threadId: row.id });
      rows.push({ thread, id: row.revisionId, revision: row.revision,
        text: [item.name, item.text, item.statement?.text, row.content].filter(Boolean).join("\n") });
    }
    await index(engine, rows, row => row.message != null
      ? sql.get`SELECT 1 FROM lib_messages WHERE seq=${row.message} AND thread=${row.thread} AND id=${row.id}
          AND body->>'text'=${row.text}`
      : sql.get`SELECT 1 FROM lib_revisions WHERE seq=${row.revision} AND revisionId=${row.id}`);
  }

  async function live(engine, host) {
    const { environmentId, client, config } = host;
    let shells;
    try {
      shells = await listThreads(host);
      await loadThreads(hosts, shells.flatMap(row => row.delegatedFrom ?? []));
    } catch { return false; }
    engine.signal.throwIfAborted();
    const active = ref => host.config === config && listed(host, ref.threadId) && lib.spaceOf(ref);
    const threads = new Set();
    let complete = true;
    for (const shell of shells) {
      const ref = liveRef(environmentId, shell.id);
      const tet = host === home && contact()?.threadId === shell.id;
      if ((home.tetOnly && host === home && !tet) || !active(ref)) continue;
      const thread = JSON.stringify(ref);
      threads.add(thread);
      const stamp = JSON.stringify([shell.updatedAt, shell.itemCount, tet]);
      if (stamps.get(thread) === stamp) continue;
      const snapshot = await client.threads.getSnapshot(shell.id).catch(() => null);
      engine.signal.throwIfAborted();
      if (!snapshot) { complete = false; continue; }
      const { projection } = snapshot;
      if (!active(ref) || projection.thread.id !== shell.id || projection.thread.deletedAt || !ownsThread(host, projection.thread)) continue;
      const users = new Map(projection.runs.map(run => [run.id, run.userMessageId]));
      const messages = new Map(projection.messages.filter(row => row.threadId === shell.id).map(row => [row.id, row]));
      const previous = new Map(sql.all`SELECT messageId,digest FROM tet_vectors WHERE thread=${thread}`
        .map(row => [row.messageId, row.digest]));
      const rows = [];
      for (const { sourceThreadId, item } of projection.visibleTurnItems) {
        if (sourceThreadId !== shell.id || !["user_message", "assistant_message"].includes(item.type)) continue;
        const id = item.messageId;
        const message = messages.get(id);
        if (message && !["user", "assistant"].includes(message.role)) continue;
        const text = message?.text ?? item.text;
        if ((message?.streaming ?? item.streaming) || !text?.trim()) continue;
        const post = tet ? (item.type === "user_message" ? id : users.get(item.runId)) : null;
        if (tet && (!post || !sql.get`SELECT 1 FROM tet_posts WHERE threadId=${shell.id}
          AND messageId=${post} AND kind='tet'`)) continue;
        const digest = hash("sha256", JSON.stringify([post, text]));
        if (previous.get(id) !== digest) rows.push({ thread, id, post, text, digest });
        previous.delete(id);
      }
      for (const id of previous.keys()) sql.run`DELETE FROM tet_vectors WHERE thread=${thread} AND messageId=${id}`;
      await index(engine, rows, row => active({ ...ref, messageId: row.id }));
      engine.signal.throwIfAborted();
      if (active(ref)) stamps.set(thread, stamp);
    }
    if (host.config !== config || !granted(host) || !host.ready) return;
    for (const { thread } of sql.all`SELECT DISTINCT thread FROM tet_vectors
      WHERE thread->>'source'='seszat' AND thread->>'environmentId'=${environmentId}`) {
      if (threads.has(thread)) continue;
      sql.run`DELETE FROM tet_vectors WHERE thread=${thread}`;
      stamps.delete(thread);
    }
    return complete;
  }

  async function sync() {
    clearTimeout(timer);
    const engine = current;
    try {
      await library(engine);
      let complete = true;
      for (const host of hosts.values()) {
        engine.signal.throwIfAborted();
        if (host.ready && granted(host) && !await live(engine, host)) complete = false;
      }
      if (!engine.signal.aborted) {
        failed = !complete;
        ready ||= complete && (home.ready || !hosts.size);
      }
    } catch {
      if (!engine.signal.aborted) failed = true;
    } finally {
      if (!engine.signal.aborted) schedule(home.ready || !hosts.size ? 30_000 : 5000);
    }
  }

  async function search(space, question, readable) {
    if (!ready || !sql.get`SELECT 1 FROM tet_vectors LIMIT 1`) return;
    const engine = current;
    const [query] = await engine.embed([question]);
    engine.signal.throwIfAborted();
    const hits = [];
    for (const row of sql.iterate`SELECT v.thread,v.messageId,v.post,v.vector FROM tet_vectors v
      LEFT JOIN lib_threads t ON t.key=v.thread LEFT JOIN lib_revisions r ON r.seq=v.revision
      WHERE (v.message IS NULL AND v.revision IS NULL)
        OR (coalesce(r.spaceId,t.spaceId) IN (SELECT source FROM lib_access WHERE reader=${space})
          AND (v.revision IS NULL OR NOT EXISTS (SELECT 1 FROM lib_revisions newer WHERE newer.id=r.id AND newer.seq>r.seq)))`) {
      const ref = { ...JSON.parse(row.thread), messageId: row.messageId };
      if (ref.source === "seszat" && !readable(ref, row.post)) continue;
      const vector = new Float32Array(row.vector.buffer, row.vector.byteOffset, query.length);
      let score = 0;
      for (let i = 0; i < query.length; i++) score += query[i] * vector[i];
      hits.push({ ref, score });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, 30);
  }
  return { sync, settings, search, close() { clearTimeout(timer); current.close(); } };
}
