// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { browserTabs } from "../client/browser-page.mjs";

function withGlobals(patch, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(patch)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  });
}

test("temporary tab claim allows reload and discarded resume, blocks duplicate and restored tabs", async () => {
  const { claimTemporaryTab, markTemporaryTabHidden, clearTemporaryTab, signInSlot } = await import("../web/page/profile.js");
  const store = new Map();
  const sessionStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  let lockHeld = false;
  const locks = {
    request(_name, opts, cb) {
      if (opts?.ifAvailable && lockHeld) return Promise.resolve(cb(null));
      lockHeld = true;
      return Promise.resolve(cb({ name: _name })).finally(() => { lockHeld = false; });
    },
  };
  const id = "A".repeat(43);
  let navType = "reload";
  let wasDiscarded = false;

  await withGlobals({
    sessionStorage,
    navigator: { locks },
    performance: { getEntriesByType: () => [{ type: navType }] },
    document: { get wasDiscarded() { return wasDiscarded; } },
  }, async () => {
    sessionStorage.setItem(signInSlot, id);
    const ac1 = new AbortController();
    assert.deepEqual(await claimTemporaryTab(id, ac1.signal, { fresh: true }), { ok: true });

    // Duplicate tab while original holds lock -> rejected as duplicate, original untouched.
    const dup = await claimTemporaryTab(id, new AbortController().signal);
    assert.deepEqual(dup, { ok: false, reason: "duplicate" });
    assert.equal(lockHeld, true);

    // Original tab unloads (reload) -> lock released, hiddenAt stamped.
    markTemporaryTabHidden(id);
    ac1.abort();
    await new Promise(r => setTimeout(r, 5));
    assert.equal(lockHeld, false);

    // Normal reload within 15s succeeds.
    navType = "reload";
    const ac2 = new AbortController();
    assert.deepEqual(await claimTemporaryTab(id, ac2.signal), { ok: true });
    markTemporaryTabHidden(id);
    ac2.abort();
    await new Promise(r => setTimeout(r, 5));

    // Restored closed tab / browser restart (navigate) -> rejected as restored.
    navType = "navigate";
    const ac3 = new AbortController();
    assert.deepEqual(await claimTemporaryTab(id, ac3.signal), { ok: false, reason: "restored" });
    ac3.abort();
    await new Promise(r => setTimeout(r, 5));

    // Browser-discarded tab resume -> allowed.
    wasDiscarded = true;
    const ac4 = new AbortController();
    assert.deepEqual(await claimTemporaryTab(id, ac4.signal), { ok: true });
    ac4.abort();
    clearTemporaryTab(id);
    assert.equal(sessionStorage.getItem(signInSlot), null);
  });
});

test("background remote-tabs polling passes background: true and does not call recordUse", async () => {
  const dialed = [];
  let useCalls = 0;
  const tabs = browserTabs((route, handlers, options) => {
    dialed.push(options);
    const channel = {
      active: true,
      recordUse() { useCalls++; },
      close() { this.active = false; },
      async send(msg) {
        if (msg.body?.op === "hello") {
          queueMicrotask(() => channel.onmessage?.({
            id: msg.id,
            meta: { protocol: 2, browser: route.host, scope: "owner", generation: 1, placement: "existing-only", worker: "w1", personalTabs: true },
          }));
        }
      },
    };
    queueMicrotask(() => handlers.onopen(channel));
    return channel;
  });

  const route = { id: "r1", host: "h1", token: "t1", browser: { generation: 1, scope: "owner", placement: "existing-only" } };
  const caps = await tabs.capabilities(route, { background: true });
  assert.deepEqual(caps, { personalTabs: true });
  assert.deepEqual(dialed, [{ background: true }]);
  assert.equal(useCalls, 0);

  await tabs.capabilities(route, { background: false });
  assert.equal(useCalls, 1);
  tabs.close();
});
