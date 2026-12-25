// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { OrchestrationV2ShellSnapshotJson, OrchestrationV2ThreadProjectionJson, OrchestrationV2ThreadShellJson, OrchestrationV2TurnItemJson } from "@seszat/contracts";
import { isLoopbackUrl } from "@seszat/sdk";
import { Schema } from "effect";

const codec = schema => ({ encode: Schema.encodeSync(schema), decode: Schema.decodeUnknownSync(schema) });
const shell = codec(OrchestrationV2ShellSnapshotJson);
const rows = codec(Schema.Array(OrchestrationV2ThreadShellJson));
const projection = codec(OrchestrationV2ThreadProjectionJson);
const items = codec(Schema.Array(OrchestrationV2TurnItemJson));

// Nobody can hear of withdrawn access offline, so a restarted browser shows what a computer or Tet confirmed within a day. Same as on the phone.
const day = 24 * 60 * 60 * 1000;
const threadsKept = 20, sizeLimit = 16 * 1024 * 1024;

const id = value => createHash("sha256").update(value).digest("base64url");
const fresh = copy => copy && Date.now() - copy.at < day && copy.at <= Date.now() ? copy : null;

// Copies for reading without a connection and messages that wait for one. The browser seals them with the key of its
// profile, like drafts. Each computer has its own folder, so losing access to it removes everything at once.
export function savedCopies(native) {
  const later = new Map(), threads = new Map(), written = new Set();
  // In order, so that an older write can't bring back what was removed.
  let tail = Promise.resolve();
  function store(params) {
    const result = tail.then(() => native("saved", params));
    tail = result.catch(() => {});
    return result;
  }
  const read = (folder, name) => store({ folder, name }).then(text => text ? JSON.parse(text) : null).catch(() => null);

  function cancel(folder, name) {
    for (const [key, entry] of later) {
      if (entry.folder !== folder || (name && entry.name !== name)) continue;
      clearTimeout(entry.timer);
      later.delete(key);
    }
  }
  function forget(folder, name) {
    cancel(folder, name);
    for (const key of written) if (key === folder + "/" + name || (!name && key.startsWith(folder + "/"))) written.delete(key);
    if (name) threads.set(folder, threads.get(folder)?.filter(other => other !== name) ?? []);
    else threads.delete(folder);
    return store({ folder, name, value: null }).catch(() => {});
  }
  function write({ folder, name, make }) {
    cancel(folder, name);
    let text;
    try { text = JSON.stringify({ at: Date.now(), ...make() }); } catch { return; }
    if (text.length > sizeLimit) return forget(folder, name);
    written.add(folder + "/" + name);
    void store({ folder, name, value: text }).catch(() => {});
    if (!name.startsWith("thread-")) return;
    const names = (threads.get(folder) ?? []).filter(other => other !== name).concat(name);
    threads.set(folder, names);
    for (const old of names.slice(0, -threadsKept)) void forget(folder, old);
  }
  // A running reply changes a thread many times a second, and a long thread takes a while to write. The first copy is
  // written soon, and a lost connection writes at once.
  function save(folder, name, make, settled = false) {
    const key = folder + "/" + name;
    let { timer, due = Infinity } = later.get(key) ?? {};
    const next = Date.now() + (settled || !written.has(key) ? 2000 : 60_000);
    if (next < due) {
      clearTimeout(timer);
      due = next;
      timer = setTimeout(() => write(later.get(key)), due - Date.now()).unref();
    }
    later.set(key, { folder, name, make, timer, due });
  }
  const threadName = threadId => "thread-" + id(threadId);

  return {
    // This computer's own threads are always here.
    keeps: host => !host.loopback && !isLoopbackUrl(host.url),

    async restore(connect) {
      const computers = [], outbox = [];
      let home;
      for (const { folder, names } of await store({}).catch(() => [])) {
        if (folder === "outbox") {
          for (const name of names) {
            const entry = await read(folder, name);
            // The profile's key can be locked. Only a message that was read can be too old.
            if (!entry) continue;
            if (Date.now() - entry.at < 30 * day) outbox.push(entry);
            else void forget(folder, name);
          }
        } else if (folder === "tet") {
          const catalog = connect && fresh(await read(folder, "catalog"));
          if (catalog) home = { ...catalog, contact: await read(folder, "contact") };
          else void forget(folder);
        } else {
          const copy = fresh(await read(folder, "threads"));
          try {
            if (copy.host.routeId && !connect) throw new Error("Fleet is locked.");
            computers.push({ host: copy.host, archived: rows.decode(copy.archived),
              state: { snapshot: shell.decode(copy.snapshot), sequence: copy.sequence, synchronized: false } });
            threads.set(folder, names.filter(name => name.startsWith("thread-")));
          } catch { void forget(folder); }
        }
      }
      return { computers, home, outbox: outbox.sort((a, b) => a.at - b.at) };
    },

    saveThreads(host, state, archived) {
      const { environmentId, url, name, ownName, routeId, browserOperator, person, personal, environmentOwnerSubject } = host;
      save(id(environmentId), "threads", () => ({ snapshot: shell.encode(state.snapshot), sequence: state.sequence, archived: rows.encode(archived),
        host: { environmentId, url, name, ownName, routeId, browserOperator, person, personal, environmentOwnerSubject, account: host.account } }));
    },
    saveThread({ environmentId }, threadId, { scope, base, details }, settled) {
      save(id(environmentId), threadName(threadId), () => ({ scope, details: [...details.keys()], items: items.encode([...details.values()]),
        base: { ...base, projection: projection.encode(base.projection) } }), settled);
    },
    async thread({ environmentId }, threadId) {
      const copy = await read(id(environmentId), threadName(threadId));
      if (!copy) return;
      try {
        const values = items.decode(copy.items);
        return { scope: copy.scope, base: { ...copy.base, projection: projection.decode(copy.base.projection) },
          details: new Map(copy.details.map((key, index) => [key, values[index]])) };
      } catch { /* An older version wrote it. */ }
    },
    // A lost connection may come before the browser closes.
    flush(environmentId) {
      const folder = environmentId ? id(environmentId) : "tet";
      for (const entry of [...later.values()]) if (entry.folder === folder) write(entry);
    },
    forget: (environmentId, threadId) => void forget(id(environmentId), threadId && threadName(threadId)),

    saveHome: (name, value) => save("tet", name, () => value, true),
    forgetHome: () => void forget("tet"),

    // A message counts as accepted only once it is on disk.
    saveMessage: entry => store({ folder: "outbox", name: entry.id, value: JSON.stringify(entry) }),
    forgetMessage: ({ id }) => forget("outbox", id),
  };
}
