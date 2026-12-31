// SPDX-License-Identifier: MPL-2.0
// One action on many files, one after another. Every file ends with its own outcome, and only what is left is tried again.

// "done", or why not:
//   taken   - the folder has a file with this name
//   changed - the file is another one than on the list
//   gone    - the file is no longer there
//   other   - it is no longer there, and nothing confirms that the file with its name in the folder is it
//   newer   - undoing found another file or version where it moved this one, and left it alone
//   refused - no permission, or a name that cannot be used
//   failed  - it did not happen, and trying again can help
//   unsure  - the connection broke and nobody knows
//   waiting - its turn never came
export const againHelps = state => ["changed", "refused", "failed", "unsure", "waiting"].includes(state);

const lost = error => !error?.status || [502, 503, 504].includes(error.status);

export function stateOf(error) {
  if (error?.status === 404) return "gone";
  if (error?.status === 409 || error?.status === 416) return "changed";
  return [400, 401, 403, 413].includes(error?.status) ? "refused" : "failed";
}

// `work` does one row. It throws, or answers with a state when it knows better than the error.
export async function eachFile(rows, work, { signal, progress = () => {} } = {}) {
  const results = [];
  let broken = false;
  for (const row of rows) {
    if (broken || signal?.aborted) {
      results.push({ ...row, state: "waiting" });
      continue;
    }
    progress(results.length, row);
    let result;
    try {
      result = { state: "done", ...await work(row) };
    } catch (error) {
      // The page is gone, and nobody would read the outcome.
      if (error?.name === "AbortError" && !signal?.aborted) throw error;
      result = error?.name === "AbortError" ? { state: "waiting" } : { state: stateOf(error), error };
    }
    // Without a connection every other file would only wait for its own timeout.
    broken = result.state === "unsure";
    results.push({ ...row, ...result });
  }
  progress(results.length);
  return results;
}

export const numbered = (path, number) => {
  const slash = path.lastIndexOf("/") + 1, dot = path.lastIndexOf(".");
  const end = dot > slash ? dot : path.length;
  return path.slice(0, end) + " (" + number + ")" + path.slice(end);
};

// Reading a file can give it a new revision, but its ID, size and time stay through a move. A file with the right name
// and none of that can be somebody else's.
const same = (row, there) => there.revisionId === row.revisionId ||
  !!row.itemId && there.itemId === row.itemId && there.size === row.size && there.mtimeMs === row.mtimeMs;
const arrived = (row, there) => !there ? { state: "gone" } : same(row, there) ? { state: "done", revisionId: there.revisionId } : { state: "other" };

// The rows that bring moved files back. Each still names its revision, so what took its place since then stays.
export const reversed = moved => moved.map(({ from, to, name, revisionId, itemId, size, mtimeMs }) =>
  ({ name, from: to, to: from, revisionId, itemId, size, mtimeMs }));

// Rows are `{ from, to, revisionId, itemId, size, mtimeMs }`. `move(from, to, revisionId)` moves one file and never replaces another, and
// `stat(path)` tells what is at a path. `rename` finds a free name instead of stopping at a taken one.
export function moveFiles(rows, { move, stat, rename = false, ...options }) {
  const at = async path => {
    try { return await stat(path); } catch (error) {
      if (error?.status === 404) return null;
      throw error;
    }
  };
  async function once(row, to) {
    try {
      const answer = await move(row.from, to, row.revisionId);
      if (answer?.revisionId) return { state: "done", to, revisionId: answer.revisionId };
      // An older home does not say which revision it is now.
      const there = await at(to).catch(() => null);
      return { state: "done", to, revisionId: there && same(row, there) ? there.revisionId : row.revisionId };
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      try {
        if (error?.status === 409) return { state: await at(to) || /exist/i.test(error.message) ? "taken" : "changed", error };
        // An earlier attempt whose answer was lost can have moved it.
        if (error?.status === 404) return { ...(row.state === "unsure" ? arrived(row, await at(to)) : { state: "gone" }), to, error };
        if (!lost(error)) throw error;
        if (await at(row.from)) return { state: "failed", error };
        return { ...arrived(row, await at(to)), to, error };
      } catch (cause) {
        if (cause?.name === "AbortError" || cause === error) throw cause;
        return { state: lost(error) ? "unsure" : stateOf(error), to, error };
      }
    }
  }
  return eachFile(rows, async row => {
    let result = await once(row, row.to);
    for (let number = 2; rename && result.state === "taken" && number < 100; number++) result = await once(row, numbered(row.to, number));
    const { state, to, revisionId, error } = result;
    // Nobody knows yet whether it is there, so the next attempt has to look at the same path.
    return state === "done" ? { state, to, revisionId } : { state, error, ...(state === "unsure" && { to }) };
  }, options);
}
