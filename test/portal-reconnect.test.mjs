// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import * as exchanges from "../build/seszat/web/page/exchange.js";

// Detects a tab switch or a dropped control socket tearing down the open conversation,
// and a withdrawal that no longer reaches a hidden tab.
test("an open conversation survives hiding the tab and losing control, but not a withdrawal", { timeout: 10_000 }, async t => {
  const window = new EventTarget();
  t.after(() => window.dispatchEvent(new Event("pagehide")));
  const document = Object.assign(new EventTarget(), { hidden: false });
  const show = visible => { document.hidden = !visible; document.dispatchEvent(new Event("visibilitychange")); };
  const channels = [], gates = [], controls = [];
  let resets = 0, checks = 0, view = null, attach = Promise.resolve();
  const route = { id: "grant", host: "mac", service: "host", web: true, mode: "control" };
  const client = { id: "browser", unlocked: true, attach() {}, routes: async () => [{ ...route }],
    async status() { checks++; return {}; } };
  function connectRoute(_, options) {
    const channel = { binary: true, active: true, relayOnly() {}, recordUse() {},
      stop(code) {
        if (!channel.active) return;
        channel.active = false;
        channel.onclose?.(code);
        options.onclose(code, "offline");
      },
      close: () => channel.stop(4000),
      async send({ request, action }) {
        await delay(1);
        channel.onmessage({ request, status: 200, value: action === "navigation" ?
          { environments: [{ environmentId: "env", ready: true }], threads: [] } :
          { id: "host-view", version: 1, state: { environmentId: "env", threadId: "thread" } } });
      } };
    channels.push(channel);
    setTimeout(() => options.onopen(channel), 1);
    return channel;
  }
  async function attachControl(origin, info, { onlost }) {
    await attach;
    const control = { close() { for (const c of channels) c.stop(4000); }, subscribe() {},
      lose(code) { control.close(); onlost(code, control); } };
    controls.push(control);
    return control;
  }
  const source = readFileSync(new URL("../build/seszat/web/page/portal.js", import.meta.url), "utf8");
  const connectPortal = runInNewContext(source.replace(/^import .*$/gm, "").replace("export function", "function") +
    "\nconnectPortal", { ...exchanges, connectRoute, attachControl, document, window, crypto, AbortController, AbortSignal,
    BroadcastChannel: class { close() {} }, isSecureContext: true, location: {}, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: { getItem() {} }, forgetDevice() {}, t: en => en, button() {},
    device: async () => ({ client, names: new Map() }) });
  const opened = Promise.withResolvers();
  const portal = connectPortal({ gate: title => gates.push(title), resetView() { resets++; view = null; }, renderNav() {},
    guidanceChanged() {}, forget() {}, pause() {}, active: () => view, restore: () => ({}),
    async open(route) {
      const next = { ...route, environmentId: "env", threadId: "thread", mode: "thread" };
      portal.target(next);
      const { value } = await portal.post("open", next);
      view = { route: next, id: value.id };
      opened.resolve();
    } });
  await portal.start();
  await opened.promise;
  assert.deepEqual([...new Set(gates)], ["Connecting…"]);

  const before = { resets, channels: channels.length, checks };
  show(false);
  show(true);
  await delay(20);
  assert.deepEqual({ resets, channels: channels.length }, { resets: before.resets, channels: before.channels });
  assert.equal(channels.at(-1).active, true);
  assert.ok(checks > before.checks, "coming back checks the grants");

  // Requests made while the control socket is away wait for the next one.
  const back = Promise.withResolvers();
  attach = back.promise;
  controls.at(-1).lose(4000);
  await assert.rejects(portal.post("poll", { id: view.id }), { status: 410 });
  const reopened = portal.post("open", { ...view.route });
  await delay(20);
  assert.equal(resets, before.resets);
  back.resolve();
  view = { route: view.route, id: (await reopened).value.id };
  assert.equal(controls.length, 2);
  assert.equal(resets, before.resets);

  show(false);
  controls.at(-1).lose(4003);
  assert.equal(view, null);
  assert.equal(gates.at(-1), "Access ended");
});
