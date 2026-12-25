// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { fail } from "./seszat.mjs";

// A value kept up to date only while somebody reads it. `start(signal, publish)` follows its source and publishes the
// whole value. `read(after)` answers at once unless the reader already has this version, and then waits for the next.
// `wait` stays below the 30 seconds that Connect gives one request.
export function followed(start, { wait = 20_000, rest = 60_000 } = {}) {
  let current, timer;
  function stop() {
    clearTimeout(timer);
    current?.controller.abort();
    current = null;
  }
  function begin() {
    const controller = new AbortController();
    const session = { controller, readers: 0, waiting: new Set() };
    start(controller.signal, value => {
      const text = JSON.stringify(value);
      if (controller.signal.aborted || text === session.text) return;
      Object.assign(session, { text, value, version: randomUUID() });
      for (const wake of session.waiting) wake();
    });
    return session;
  }
  async function read(after, signal) {
    signal?.throwIfAborted();
    clearTimeout(timer);
    const session = current ??= begin();
    session.readers++;
    try {
      if (session.version === undefined || session.version === after) await new Promise(resolve => {
        const limit = setTimeout(done, wait);
        function done() {
          clearTimeout(limit);
          session.waiting.delete(done);
          session.controller.signal.removeEventListener("abort", done);
          signal?.removeEventListener("abort", done);
          resolve();
        }
        session.waiting.add(done);
        session.controller.signal.addEventListener("abort", done);
        signal?.addEventListener("abort", done);
      });
      signal?.throwIfAborted();
      const { version, value } = session;
      if (session.controller.signal.aborted || version === undefined) fail(503, "The state is not available yet.");
      return version === after ? { version } : { version, value };
    } finally {
      if (!--session.readers && session === current) timer = setTimeout(stop, rest).unref();
    }
  }
  return { read, stop };
}
