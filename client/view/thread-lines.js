// SPDX-License-Identifier: MPL-2.0
// What the threads on the page of a Space do or ask. The list names a thread and its status, so the rest is read from
// the computer that runs it: once for each change, and again while it works.
export const threadKey = ({ environmentId, threadId }) => environmentId + "/" + threadId;
const versionOf = ({ status, ask, time }) => [status, ask, time].join();

export function threadLines(read, changed) {
  let rows = [];
  const known = new Map();

  async function start(again) {
    const wanted = rows.filter(row => known.get(threadKey(row))?.version !== versionOf(row) || (again && row.status === "running"));
    await Promise.all([...Map.groupBy(wanted, row => row.environmentId)].map(async ([environmentId, group]) => {
      const before = new Map(group.map(row => [row.threadId, { ...known.get(threadKey(row)), version: versionOf(row), busy: undefined }]));
      for (const [threadId, entry] of before) known.set(environmentId + "/" + threadId, entry);
      const answers = await read(environmentId, group.map(row => row.threadId)).catch(() => []);
      for (const { threadId, line, question } of answers) {
        const entry = before.get(threadId);
        if (known.get(environmentId + "/" + threadId) === entry && !entry.busy) Object.assign(entry, { line, question });
      }
      if (answers.length) changed();
    }));
  }

  return {
    get: row => known.get(threadKey(row)),
    sync(next) {
      rows = next.filter(row => !row.hidden);
      const listed = new Set(rows.map(threadKey));
      for (const key of known.keys()) if (!listed.has(key)) known.delete(key);
      void start();
    },
    refresh() { void start(true); },
    forget(row) { known.delete(threadKey(row)); },
    clear() {
      rows = [];
      known.clear();
    },
  };
}
