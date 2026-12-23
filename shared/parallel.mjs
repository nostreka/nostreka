// SPDX-License-Identifier: MPL-2.0
// Runs at most `limit` items at once. A failure rejects and starts no further items.
export async function parallel(items, limit, run) {
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      await run(items[index], index);
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker));
  } finally { next = items.length; }
}
