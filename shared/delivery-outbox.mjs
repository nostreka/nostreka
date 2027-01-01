// SPDX-License-Identifier: MPL-2.0
// Keeps a private copy of every file handed over on this computer until Tet's home confirms its version. The copy lives
// under `userdata/secrets`, which no cleanup of threads, worktrees or temporary folders touches.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { fail } from "./seszat.mjs";
import { requireSpace, syncPath, withSpace } from "../tet/library-files.mjs";

const CHUNK_BYTES = 2 * 1024 * 1024;
const PARALLEL = 3;
const FIRST_RETRY_MS = 5_000;
const LAST_RETRY_MS = 5 * 60_000;
const INPUT = ["space", "name", "mime", "itemId", "baseRevisionId", "reuseItemId", "reuseRevisionId", "attachmentId"];

async function digestFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// `home(params, signal)` calls the home's delivery operations. `storage(hostId, run)` runs with a direct client of that
// storage host. Both fail while the other side is away.
export function createDeliveryOutbox({ dir, home, storage, firstRetryMs = FIRST_RETRY_MS }) {
  const doneDir = join(dir, "done");
  const pathOf = (id, end) => join(dir, id + end);
  const entries = new Map(); // operationId -> { record, attempts, running, timer }
  const locks = new Map();
  const stop = new AbortController();
  let ready, supported = false, running = 0;

  async function writeRecord(folder, record) {
    const target = join(folder, record.operationId + ".json"), temp = `${target}.${randomUUID()}.tmp`;
    const file = await fs.promises.open(temp, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(record));
      await file.sync();
    } finally { await file.close(); }
    await fs.promises.rename(temp, target);
    await syncPath(fs, folder);
  }

  async function readRecord(path) {
    try { return JSON.parse(await fs.promises.readFile(path, "utf8")); } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  const drop = (...paths) => Promise.all(paths.map(path => fs.promises.rm(path, { force: true })));

  async function load() {
    const names = await fs.promises.readdir(dir).catch(error => { if (error.code === "ENOENT") return []; throw error; });
    if (!names.length) return;
    supported = names.includes("enabled");
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const record = await readRecord(join(dir, name));
      // The answer was saved just before the process ended.
      if (await readRecord(join(doneDir, name))) await drop(join(dir, name), pathOf(record.operationId, ".bin"));
      else entries.set(record.operationId, { record, attempts: 0 });
    }
    // A copy without its record was never acknowledged, so its sender still has the file.
    for (const name of names) {
      if (name.endsWith(".tmp") || (name.endsWith(".bin") && !entries.has(name.slice(0, -4)))) await drop(join(dir, name));
    }
  }

  // One operation at a time for each ID, so a repeated request meets the first one's result.
  async function locked(id, run) {
    const before = locks.get(id);
    const { promise, resolve } = Promise.withResolvers();
    locks.set(id, promise);
    await before;
    try { return await run(); } finally {
      resolve();
      if (locks.get(id) === promise) locks.delete(id);
    }
  }

  // Remembered on disk, so that a file can also be handed over while the home is away. The home also tells the
  // conversation's Space, which counts if the conversation is deleted before the file arrives there.
  async function support(signal, caller) {
    await (ready ??= load());
    try {
      const { enabled, spaceId } = await home({ op: "support", ...caller }, signal);
      if (caller) caller.spaceId = spaceId ?? null;
      if (enabled === supported) return supported;
      supported = enabled === true;
      if (supported) {
        await fs.promises.mkdir(doneDir, { recursive: true, mode: 0o700 });
        await fs.promises.writeFile(join(dir, "enabled"), "", { mode: 0o600 });
      } else await drop(join(dir, "enabled"));
    } catch { /* An earlier home doesn't know the question and one that is away can't answer. Keep what it said last. */ }
    return supported;
  }

  function about({ operationId, input, size, failed, result, sent, waiting }) {
    return { operationId, name: input.name, size, ...(result ?? (failed ? { ...failed, state: "failed" } : { ...waiting, state: "pending", sent: sent ?? 0 })) };
  }

  // The answer kept here can be older than a deletion or a lost access, so the home confirms it every time.
  async function present(record, caller, signal) {
    if (record.result?.state !== "confirmed") return about(record);
    const { threadId = null, parentThreadId = null } = caller ?? {};
    return about({ ...record, result: await home({ op: "commit", threadId, parentThreadId, messageId: record.caller.messageId, historyId: record.caller.historyId, operationId: record.operationId }, signal) });
  }

  // Tells the home when a file from history was sent and what its page is called, once its version is confirmed.
  async function describe(id, { name, createdAt }, caller, signal) {
    const record = await find(id, caller);
    if (record.result?.state !== "confirmed") return about(record);
    const { threadId = null, parentThreadId = null } = caller ?? {};
    return about({ ...record, result: await home({ op: "describe", threadId, parentThreadId, messageId: record.caller.messageId,
      historyId: record.caller.historyId, operationId: record.operationId, name, createdAt }, signal) });
  }

  // Only the conversation that handed a file over sees or steers its delivery.
  const owns = (record, caller) => record.caller.threadId === (caller?.threadId ?? null);

  async function find(id, caller) {
    await (ready ??= load());
    if (typeof id !== "string" || !/^[\w-]{8,128}$/.test(id)) fail(400, "Invalid operation ID.");
    const record = entries.get(id)?.record ?? await readRecord(join(doneDir, id + ".json"));
    if (!record || !owns(record, caller)) fail(404, "Delivery not found.");
    return record;
  }

  const status = async (id, caller, signal) => present(await find(id, caller), caller, signal);

  // Resolves once the bytes and the request are on this computer's disk. That is still only `pending`.
  async function capture(id, input, caller, stream, { size: declared = null, signal } = {}) {
    if (typeof id !== "string" || !/^[\w-]{8,128}$/.test(id)) fail(400, "Invalid operation ID.");
    const sender = { threadId: caller?.threadId ?? null, parentThreadId: caller?.parentThreadId ?? null, messageId: input.messageId ?? null };
    // Persist the source together with the bytes. A retry or a status read must pass
    // the same history checks even when it happens on a later version of the bridge.
    if (input.history === "1") {
      if (!input.attachmentId) fail(400, "A historical file needs its attachment ID.");
      sender.historyId = input.attachmentId;
    }
    if (!await support(signal, sender)) fail(404, "Files from conversations are not kept here yet.");
    const wanted = Object.fromEntries(INPUT.map(key => [key, input[key] ?? null]));
    if (!wanted.reuseItemId !== !wanted.reuseRevisionId || (wanted.reuseItemId && wanted.itemId))
      fail(400, "Choose an existing version or publish a change.");
    if (!wanted.name || !wanted.mime) fail(400, "Give the file's name and type.");
    if (!wanted.itemId !== !wanted.baseRevisionId) fail(400, "Name both the document and the version you changed, or neither for a new document.");
    return locked(id, () => withSpace(async () => {
      const temp = pathOf(id, `.${randomUUID()}.tmp`);
      try {
        await requireSpace(fs, dir, declared ?? 0);
        const hash = createHash("sha256");
        let size = 0;
        const file = await fs.promises.open(temp, "wx", 0o600);
        try {
          for await (const chunk of stream) {
            signal?.throwIfAborted();
            hash.update(chunk);
            size += chunk.length;
            await file.appendFile(chunk);
          }
          // A sender that disappears can end its stream early without an error.
          if (declared !== null && declared !== size) fail(400, "The file did not arrive whole.");
          await file.sync();
        } finally { await file.close(); }
        const record = { operationId: id, input: wanted, caller: sender,
          sha256: hash.digest("hex"), size };
        const earlier = entries.get(id)?.record ?? await readRecord(join(doneDir, id + ".json"));
        if (earlier) {
          const same = ({ input, caller: { threadId }, sha256 }) => JSON.stringify([INPUT.map(key => input[key] ?? null), threadId, sha256]);
          if (same(earlier) !== same(record)) fail(409, "This operation ID was already used for something else.");
          return await present(earlier, caller, signal);
        }
        await fs.promises.rename(temp, pathOf(id, ".bin"));
        await writeRecord(dir, record);
        entries.set(id, { record, attempts: 0 });
        pump();
        return about(record);
      } finally { await drop(temp); }
    }));
  }

  // Keep the operation ID (including any pending upload or cancellation at home), but a
  // deletion handover no longer needs a live source thread like a history scan does.
  async function keep(attachmentId, { name, mime }, caller, stream, options) {
    if (typeof attachmentId !== "string" || !/^[\w-]{1,255}$/.test(attachmentId)) fail(400, "Invalid attachment.");
    await (ready ??= load());
    const id = "attachment-" + createHash("sha256").update(attachmentId).digest("hex").slice(0, 40);
    const waiting = [...entries.values()].find(({ record }) => record.input.attachmentId === attachmentId);
    if (waiting?.record.caller.historyId && owns(waiting.record, caller)) {
      const { operationId } = waiting.record;
      await locked(operationId, async () => {
        const entry = entries.get(operationId);
        if (!entry?.record.caller.historyId) return;
        const record = { ...entry.record, caller: { ...entry.record.caller } };
        delete record.failed;
        delete record.caller.historyId;
        await support(options?.signal, record.caller);
        record.caller.spaceId ??= entry.record.caller.spaceId;
        await writeRecord(dir, record);
        entry.record = record;
        clearTimeout(entry.timer);
        entry.timer = null;
        entry.attempts = 0;
        pump();
      });
    } else if (!waiting && !await readRecord(join(doneDir, id + ".json"))) {
      await capture(id, { name, mime, attachmentId }, caller, stream, options);
    }
    return { kept: true };
  }

  // The home tells in its answer that a disk is full. A storage host tells it with an error code.
  async function ask(params, signal) {
    const answer = await home(params, signal);
    if (answer.state === "pending" && answer.reason) throw Object.assign(new Error(answer.message), { status: 503, code: answer.reason });
    return answer;
  }

  async function send(record, { uploadId, offset, hostId, home: viaHome }) {
    const file = await fs.promises.open(pathOf(record.operationId, ".bin"), "r");
    try {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      while (offset < record.size) {
        stop.signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, 0, CHUNK_BYTES, offset);
        if (!bytesRead) fail(503, "The kept copy is shorter than expected.");
        const bytes = buffer.subarray(0, bytesRead);
        ({ offset } = viaHome
          ? await ask({ op: "chunk", ...record.caller, operationId: record.operationId, offset, base64: bytes.toString("base64") }, stop.signal)
          : await storage(hostId, client => client.libraryChunk(uploadId, offset, bytes, stop.signal)));
        record.sent = offset;
        delete record.waiting;
      }
    } finally { await file.close(); }
  }

  async function deliver(record) {
    const { operationId, caller, input, sha256, size } = record;
    let answer;
    try { answer = await ask({ op: input.reuseItemId ? "reuse" : "begin", ...caller, operationId, ...input, sha256, size }, stop.signal); } catch (error) {
      if (![400, 409, 413].includes(error?.status)) throw error;
      return { state: "failed", reason: "refused", message: error.message };
    }
    // Storage can ask for the content again, when it arrived damaged or was lost there.
    for (let round = 0; answer.state === "pending" && round < 3; round++) {
      if (answer.damaged && await digestFile(pathOf(operationId, ".bin")) !== sha256) {
        return { state: "failed", reason: "damaged", message: "The copy on this computer is damaged. Hand the file over again." };
      }
      await send(record, answer.upload);
      answer = await ask({ op: "commit", ...caller, operationId }, stop.signal);
    }
    if (answer.state === "pending") fail(503, "Storage did not accept the content.");
    return answer;
  }

  async function finish(entry, answer) {
    const { record } = entry;
    const { operationId } = record;
    if (answer.state === "confirmed" || ["cancelled", "deleted"].includes(answer.reason)) {
      await writeRecord(doneDir, { ...record, result: answer });
      await drop(pathOf(operationId, ".json"), pathOf(operationId, ".bin"));
      entries.delete(operationId);
    } else {
      // Its bytes may be the only copy. They stay until somebody retries or cancels.
      const { state, ...failed } = answer;
      // Status can trigger an immediate restart. Publish a failure only once it survives one.
      const next = { ...record, failed };
      await writeRecord(dir, next);
      entry.record = next;
    }
  }

  async function attempt(entry) {
    entry.running = true;
    running++;
    const { record } = entry;
    try {
      const answer = await deliver(record);
      await locked(record.operationId, async () => {
        // A keep may have replaced this history request while it was on the wire.
        if (entry.cancelled || entry.record !== record) return;
        delete record.waiting;
        await withSpace(() => finish(entry, answer));
      });
    } catch (error) {
      // An outage. The next attempt continues where storage stopped.
      if (stop.signal.aborted || entry.cancelled || entry.record !== record) return;
      if (error?.code === "storage_full") entry.record.waiting = { reason: "storage_full", message: error.message };
      else delete entry.record.waiting;
      const wait = Math.min(LAST_RETRY_MS, firstRetryMs * 2 ** Math.min(entry.attempts++, 10));
      entry.timer = setTimeout(() => { entry.timer = null; pump(); }, wait).unref();
    } finally {
      entry.running = false;
      running--;
      pump();
    }
  }

  function pump() {
    if (stop.signal.aborted) return;
    for (const entry of entries.values()) {
      if (running >= PARALLEL) return;
      if (!entry.running && !entry.timer && !entry.record.failed && !entry.cancelled) void attempt(entry);
    }
  }

  // Call it when the home or a storage host comes back.
  async function wake() {
    // Seszat reads the remembered answer before it deletes attachments, also when nothing was handed over yet.
    await support();
    if (stop.signal.aborted) return;
    for (const entry of entries.values()) {
      clearTimeout(entry.timer);
      entry.timer = null;
      entry.attempts = 0;
    }
    pump();
  }

  async function retry(id, caller, signal) {
    await find(id, caller);
    return locked(id, async () => {
      const entry = entries.get(id);
      if (entry?.record.failed) {
        const { failed, sent, ...next } = entry.record;
        await writeRecord(dir, next);
        entry.record = next;
        entry.attempts = 0;
        pump();
      }
      return status(id, caller, signal);
    });
  }

  async function cancel(id, caller, signal) {
    await find(id, caller);
    return locked(id, async () => {
      const entry = entries.get(id);
      if (!entry) return status(id, caller, signal);
      // The home decides, because it may have confirmed the version already.
      const answer = await home({ op: "cancel", ...entry.record.caller, operationId: id }, signal);
      entry.cancelled = true;
      clearTimeout(entry.timer);
      await finish(entry, answer);
      return status(id, caller, signal);
    });
  }

  return {
    support, capture, keep, status, describe, retry, cancel, wake,
    // Attachments that the person deleted from the library since, under the IDs they have on this computer.
    async removed(signal) {
      if (!await support(signal)) return [];
      return (await home({ op: "removed" }, signal)).attachmentIds;
    },
    async list(caller) {
      await (ready ??= load());
      return [...entries.values()].filter(({ record }) => owns(record, caller)).map(({ record }) => about(record));
    },
    close() {
      stop.abort();
      for (const { timer } of entries.values()) clearTimeout(timer);
    },
  };
}
