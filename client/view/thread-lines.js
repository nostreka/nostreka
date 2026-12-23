// SPDX-License-Identifier: MPL-2.0
// What the threads on the page of a Space do or ask. The list names a thread and its status, so the rest is read from
// the computer that runs it: once for each change, and again while it works.
export const threadKey = ({ environmentId, threadId }) => environmentId + "/" + threadId;
const versionOf = ({ status, ask, time }) => [status, ask, time].join();

// Each computer answers one read at a time. Whatever changes meanwhile waits for its next read, and a slow computer
// holds back only its own threads. Nothing is read while the page is hidden.
export function threadLines(read, changed, hidden) {
  let rows = [], known = new Map();
  const reading = new Set();
  const entryOf = row => known.get(threadKey(row));

  async function follow(environmentId) {
    reading.add(environmentId);
    try {
      while (!hidden()) {
        const wanted = rows.filter(row => row.environmentId === environmentId && entryOf(row).due).slice(0, 100)
          .map(row => [row.threadId, entryOf(row)]);
        if (!wanted.length) return;
        for (const [, entry] of wanted) entry.due = entry.failed = false;
        const answers = await read(environmentId, wanted.map(([threadId]) => threadId)).catch(() => []);
        for (const [threadId, entry] of wanted) {
          const answer = answers.find(row => row.threadId === threadId);
          if (!answer) entry.failed = true;
          else if (!entry.busy) Object.assign(entry, { line: answer.line, question: answer.question });
        }
        changed();
      }
    } finally { reading.delete(environmentId); }
  }

  function start() {
    for (const environmentId of new Set(rows.map(row => row.environmentId))) if (!reading.has(environmentId)) void follow(environmentId);
  }

  return {
    get: entryOf,
    sync(next) {
      rows = next.filter(row => !row.hidden);
      const listed = new Set(rows.map(threadKey));
      for (const key of known.keys()) if (!listed.has(key)) known.delete(key);
      for (const row of rows) {
        const version = versionOf(row), old = entryOf(row);
        if (old?.version === version) continue;
        // Only the same request keeps its answers. Another one shows none until it is read.
        const same = row.ask && row.ask === old?.ask;
        known.set(threadKey(row), { version, ask: row.ask, line: old?.line, due: true, ...(same && { question: old.question, busy: old.busy }) });
      }
      start();
    },
    // Work goes on without the list changing. A read that failed gets another try.
    refresh() {
      for (const row of rows) if (row.status === "running" || entryOf(row).failed) entryOf(row).due = true;
      start();
    },
    forget(row) { known.delete(threadKey(row)); },
    // Hands over what was read, so a page that comes back shows it at once.
    stop() {
      rows = [];
      return known;
    },
    restart(saved = new Map()) {
      rows = [];
      known = saved;
    },
  };
}
