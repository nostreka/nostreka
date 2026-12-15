// SPDX-License-Identifier: MPL-2.0
import { attachControl } from "../shared/control.mjs";
import { grants, pinBinding } from "./pair.mjs";
import { setTimeout as delay } from "node:timers/promises";

// The local process monitor still checks its PID and binding. A registered
// operator refreshes remote state only after a directory change or disconnect.
export function operator(saved, client, update, { file, services, select, reconcile, retire, observe, signal }) {
  const lifetime = new AbortController();
  const stopped = AbortSignal.any([lifetime.signal, signal]);
  let control, version, dirty = true, task, terminal, retryAt = 0, backoff = 500, legacy = false;
  const watchers = new Map();
  let generation = 0;
  function watch(requested) {
    if (!observe) return;
    for (const [service, controller] of watchers) if (!requested.includes(service)) {
      controller.abort();
      watchers.delete(service);
    }
    for (const service of requested) {
      if (watchers.has(service) || !services.includes(service) || stopped.aborted) continue;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, stopped]);
      watchers.set(service, controller);
      let timer;
      const hint = () => {
        if (timer || signal.aborted) return;
        timer = setTimeout(() => {
          timer = null;
          if (!signal.aborted) control?.hint(service);
        }, 300);
      };
      void (async () => {
        while (!signal.aborted) {
          try { await observe(service, signal, hint); } catch { /* Recheck the local session before resuming. */ }
          await delay(4000, undefined, { signal }).catch(() => {});
        }
        clearTimeout(timer);
      })();
    }
  }
  function reset() {
    generation++;
    version = null;
    control?.close();
    control = null;
    update([]);
    watch([]);
    dirty = true;
  }
  function changed(source) {
    if (source !== control || stopped.aborted) return;
    dirty = true;
    queueMicrotask(() => { void tick().catch(() => {}); });
  }
  async function incoming(id, offer, source) {
    if (stopped.aborted || source !== control) return;
    if (source.version !== version) dirty = true;
    if (dirty || task) await tick();
    if (stopped.aborted || source !== control || dirty) return;
    return update.incoming(id, offer, source);
  }
  async function refresh() {
    const attempt = generation;
    const current = () => attempt === generation && !stopped.aborted;
    while (dirty && current()) {
      dirty = false;
      const snapshot = await grants(saved, client, stopped);
      if (!current()) return;
      if (!snapshot.status) {
        reset();
        retryAt = Date.now() + 2000;
        return;
      }
      const { list, status, self, pending } = snapshot;
      pinBinding(file, saved, client);
      let wanted = list.filter(select);
      update.prune(wanted);
      if (reconcile) wanted = await reconcile(wanted);
      if (!current()) return;
      if (retire) for (const route of pending) {
        await client.retire(route.id);
        if (!current()) return;
      }
      legacy = status.wire !== 2;
      if (!legacy && !control) {
        const info = await client.attach(stopped);
        if (!current()) return;
        if (info.instance !== status.instance) throw new Error("Connect installation changed.");
        const next = await attachControl(client.origin, info, {
          services: services.filter(s => self.services.includes(s)), signal: stopped,
          onchange: changed, onoffer: incoming,
          onlegacy: (id, source) => { void incoming(id, undefined, source).catch(() => {}); },
          onlost(_code, source) { if (control === source) reset(); },
          onwatch: watch,
        });
        if (!current()) return next.close();
        control = next;
        if (control.version !== status.version) dirty = true;
      }
      if (stopped.aborted) return reset();
      if (!legacy && !control?.active) throw new Error("Connect disconnected.");
      version = status.version;
      update(wanted, control);
      retryAt = legacy ? Date.now() + 4000 : 0;
      backoff = 500;
    }
  }
  function tick() {
    if (terminal) return Promise.reject(terminal);
    if (task || stopped.aborted || Date.now() < retryAt) return task;
    if (legacy) dirty = true;
    if (!dirty) return;
    task = refresh().catch(error => {
      reset();
      if ([401, 403].includes(error.status)) terminal = error;
      retryAt = Date.now() + backoff * (0.8 + Math.random() * 0.4);
      backoff = Math.min(30000, backoff * 2);
      throw error;
    }).finally(() => { task = null; });
    return task;
  }
  return {
    tick, reset,
    close() { lifetime.abort(); reset(); },
  };
}
