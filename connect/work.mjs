// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fail, liveRef, send } from "../shared/seszat.mjs";

// A tools grant can start work, list its own jobs, and direct or stop their
// original runs. It cannot browse other threads or use a general SDK socket.
export function serveWork(channel, path, grant, host) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (grantId TEXT, commandId TEXT, space TEXT, threadId TEXT UNIQUE,
    messageId TEXT, PRIMARY KEY(grantId,commandId))`);
  const { environmentId, name, client } = host;
  const controller = new AbortController();
  const { signal } = controller;
  channel.onclose = () => { controller.abort(); host.ready = false; db.close(); void client.close(); };
  async function handle({ action, space, text, commandId, threadId }) {
    if (action === "hello") return { name, environmentId };
    if (typeof space !== "string" || space.length > 200) fail(400, "Invalid Space.");
    if (action === "start") {
      if (!/^[\da-f-]{36}$/i.test(commandId) || typeof text !== "string" || !text.trim()) fail(400, "Invalid work.");
      const row = db.prepare("SELECT * FROM jobs WHERE grantId=? AND commandId=?").get(grant, commandId);
      if (row && row.space !== space) fail(409, "Space changed.");
      const ref = liveRef(environmentId, row?.threadId);
      const messageId = row?.messageId ?? randomUUID();
      if (!row) db.prepare("INSERT INTO jobs VALUES (?,?,?,?,?)").run(grant, commandId, space, ref.threadId, messageId);
      await send(host, ref, { text }, { create: true, automatic: true, commandId, messageId, signal });
      return { ref, messageId };
    }
    const records = db.prepare("SELECT * FROM jobs WHERE grantId=? AND space=? ORDER BY rowid DESC").all(grant, space);
    if (!records.length && action === "jobs") return [];
    const threads = await client.threads.list({ includeOlderSettled: true });
    const byId = new Map(threads.map(t => [t.id, t]));
    const jobs = [];
    for (const record of records) {
      const thread = byId.get(record.threadId);
      if (!thread) continue;
      let runId;
      if (thread.activeRunId) {
        const context = await client.threads.readMessageContext({ threadId: thread.id, messageId: record.messageId, before: 0, after: 0 });
        if (context.target.runId === thread.activeRunId) runId = thread.activeRunId;
      }
      jobs.push({ ref: liveRef(environmentId, thread.id), title: thread.title, runId, running: !!runId,
        status: thread.pendingRuntimeRequest ? "Waiting for you" : runId ? "Working" : thread.status });
    }
    if (action === "jobs") return jobs;
    const job = jobs.find(j => j.ref.threadId === threadId);
    if (!job?.running || signal.aborted) fail(409, "This job is no longer running.");
    if (action === "stop") await client.threads.interruptRun(threadId, job.runId);
    else if (action === "steer" && typeof text === "string" && text.trim()) {
      await send(host, job.ref, { text }, { delivery: "steer", targetRunId: job.runId, signal });
    } else fail(400, "Unknown work request.");
  }
  channel.onmessage = message => {
    const { id } = message;
    if (!Number.isSafeInteger(id)) return channel.close();
    handle(message).then(value => channel.send({ id, value }), error =>
      channel.send({ id, status: error.status ?? 503 })).catch(() => channel.close());
  };
}

export function workClient(channel) {
  let next = 0;
  const waiting = new Map();
  channel.onmessage = reply => waiting.get(reply.id)?.(reply);
  channel.onclose = () => { for (const finish of waiting.values()) finish(); };
  return (action, fields) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(finish, 35_000);
    function finish(reply) {
      if (!waiting.delete(id)) return;
      clearTimeout(timer);
      if (!reply || reply.status) reject(Object.assign(new Error("Could not confirm work on this host."),
        { status: reply?.status ?? 503 }));
      else resolve(reply.value);
    }
    waiting.set(id, finish);
    channel.send({ id, action, ...fields }).catch(() => finish());
  });
}
