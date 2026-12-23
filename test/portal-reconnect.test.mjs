// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import * as exchanges from "../build/seszat/web/page/exchange.js";

// A portal page over fake channels. `reply(host, action, data)` is what each computer answers.
function portalPage(t, { routes, names = new Map(), reply }) {
  const window = new EventTarget();
  t.after(() => window.dispatchEvent(new Event("pagehide")));
  const document = Object.assign(new EventTarget(), { hidden: false });
  const page = { channels: [], gates: [], controls: [], resets: 0, checks: 0, view: null, attach: Promise.resolve(),
    show(visible) { document.hidden = !visible; document.dispatchEvent(new Event("visibilitychange")); } };
  const { channels } = page;
  const client = { id: "browser", unlocked: true, attach() {}, routes: async () => routes.map(route => ({ ...route })),
    async status() { page.checks++; return {}; } };
  function connectRoute({ host }, options) {
    const channel = { binary: true, active: true, relayOnly() {}, recordUse() {},
      stop(code) {
        if (!channel.active) return;
        channel.active = false;
        channel.onclose?.(code);
        options.onclose(code, "offline");
      },
      close: () => channel.stop(4000),
      async send({ request, action, data }) {
        await delay(1);
        channel.onmessage({ request, status: 200, value: reply(host, action, data) });
      } };
    channels.push(channel);
    setTimeout(() => options.onopen(channel), 1);
    return channel;
  }
  async function attachControl(origin, info, { onlost }) {
    await page.attach;
    const control = { close() { for (const c of channels) c.stop(4000); }, subscribe() {},
      lose(code) { control.close(); onlost(code, control); } };
    page.controls.push(control);
    return control;
  }
  const source = readFileSync(new URL("../build/seszat/web/page/portal.js", import.meta.url), "utf8");
  const connectPortal = runInNewContext(source.replace(/^import .*$/gm, "").replace("export function", "function") +
    "\nconnectPortal", { ...exchanges, connectRoute, attachControl, document, window, crypto, AbortController, AbortSignal,
    BroadcastChannel: class { close() {} }, isSecureContext: true, location: {}, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: { getItem() {} }, forgetDevice() {}, t: en => en, button() {},
    device: async () => ({ client, names }) });
  const opened = Promise.withResolvers();
  const portal = page.portal = connectPortal({ gate: title => page.gates.push(title),
    resetView() { page.resets++; page.view = null; }, renderNav() {},
    guidanceChanged() {}, forget() {}, pause() {}, active: () => page.view, restore: () => ({}),
    async open(route) {
      const next = { ...route, environmentId: "env", threadId: "thread", mode: "thread" };
      portal.target(next);
      const { value } = await portal.post("open", next);
      page.view = { route: next, id: value.id };
      opened.resolve();
    } });
  page.start = async () => { await portal.start(); await opened.promise; };
  return page;
}

const hostRoute = host => ({ id: "grant-" + host, host, service: "host", web: true, mode: "control" });

// Detects a tab switch or a dropped control socket tearing down the open conversation,
// and a withdrawal that no longer reaches a hidden tab.
test("an open conversation survives hiding the tab and losing control, but not a withdrawal", { timeout: 10_000 }, async t => {
  const page = portalPage(t, { routes: [hostRoute("mac")], reply: (_, action) => action === "navigation" ?
    { environments: [{ environmentId: "env", ready: true }], threads: [] } :
    { id: "host-view", version: 1, state: { environmentId: "env", threadId: "thread" } } });
  const { channels, controls, gates, portal, show } = page;
  await page.start();
  assert.deepEqual([...new Set(gates)], ["Connecting…"]);

  const before = { resets: page.resets, channels: channels.length, checks: page.checks };
  show(false);
  show(true);
  await delay(20);
  assert.deepEqual({ resets: page.resets, channels: channels.length }, { resets: before.resets, channels: before.channels });
  assert.equal(channels.at(-1).active, true);
  assert.ok(page.checks > before.checks, "coming back checks the grants");

  // Requests made while the control socket is away wait for the next one.
  const back = Promise.withResolvers();
  page.attach = back.promise;
  controls.at(-1).lose(4000);
  await assert.rejects(portal.post("poll", { id: page.view.id }), { status: 410 });
  const reopened = portal.post("open", { ...page.view.route });
  await delay(20);
  assert.equal(page.resets, before.resets);
  back.resolve();
  page.view = { route: page.view.route, id: (await reopened).value.id };
  assert.equal(controls.length, 2);
  assert.equal(page.resets, before.resets);

  show(false);
  controls.at(-1).lose(4003);
  assert.equal(page.view, null);
  assert.equal(gates.at(-1), "Access ended");
});

// Catches a computer that the portal calls by the name from its pairing instead of the one in Fleet.
test("the portal calls every computer by its Fleet name", { timeout: 10_000 }, async t => {
  const machines = () => [{ environmentId: "nas-env", label: "Athena-Seszat" }, { environmentId: "stranger", label: "Zeus" }];
  const page = portalPage(t, { routes: [hostRoute("mac"), hostRoute("nas")],
    names: new Map([["mac", "Hephaistos"], ["nas", "Athena"]]),
    reply(host, action) {
      if (action === "navigation") return { threads: [], environments: [host === "mac" ?
        { environmentId: "env", name: "Hephaistos-Seszat", ready: true } : { environmentId: "nas-env", name: "Athena-Seszat", ready: true }] };
      if (action === "call") return { kind: "handoff", machines: machines() };
      return { id: "host-view", version: 1, state: { environmentId: "env", threadId: "thread", host: "Hephaistos-Seszat",
        handoff: { state: "departed", ...machines()[0] }, requests: [{ id: "move", machines: machines() }, { id: "question" }],
        matters: [{ id: "m", thread: { environmentId: "nas-env" }, adopted: { agent: "Codex", host: "Athena-Seszat" } }] } };
    } });
  const { portal } = page;
  await page.start();
  while (portal.navigation().environments.length < 2) await delay(5);
  assert.deepEqual(Array.from(portal.navigation().environments, row => row.name).sort(), ["Athena", "Hephaistos"]);
  const { value } = await portal.post("open", { ...page.view.route });
  const { host, handoff, requests, matters } = value.state;
  assert.deepEqual([host, handoff.label, matters[0].adopted.host], ["Hephaistos", "Athena", "Athena"]);
  // A computer outside this browser's grants keeps the name it was given.
  assert.deepEqual(Array.from(requests[0].machines, row => row.label), ["Athena", "Zeus"]);
  const options = await portal.post("call", { id: value.id, method: "handoffOptions", params: {} });
  assert.deepEqual(Array.from(options.value.machines, row => row.label), ["Athena", "Zeus"]);
});

// Catches the hosted page sending to a hidden Space, or refusing an open one, once the Tet home goes offline.
test("without the Tet home only threads in open Spaces take messages", { timeout: 10_000 }, async t => {
  const ids = ["thread", "open", "hidden"], sent = [];
  const tet = { id: "grant-home", host: "home", service: "tet", web: true, mode: "control" };
  const routes = [hostRoute("mac"), tet];
  const page = portalPage(t, { routes, reply(host, action, data) {
    if (action === "navigation" && host === "home") return { home: true, homeId: "home-env", environments: [], threads: [],
      spaces: [{ id: "personal", open: true, seesOthers: true, visibleToOthers: true }, { id: "open", open: true, seesOthers: true, visibleToOthers: true },
        { id: "hidden", open: false, seesOthers: true, visibleToOthers: false }],
      assignments: ids.slice(1).map(id => ({ ref: { environmentId: "env", threadId: id }, spaceId: id })) };
    if (action === "navigation") return { environments: [{ environmentId: "env", ready: true }],
      threads: ids.map(threadId => ({ environmentId: "env", threadId })) };
    if (action === "call") sent.push(data.id);
    return { id: data.threadId, version: 1, state: { environmentId: "env", threadId: data.threadId } };
  } });
  const { portal, show } = page;
  await page.start();
  while (!portal.navigation().home) await delay(5);
  const views = [];
  for (const threadId of ids) {
    const route = { mode: "thread", environmentId: "env", threadId };
    portal.target(route);
    views.push((await portal.post("open", route)).value.id);
  }
  const send = id => portal.post("call", { id, method: "send", params: { text: "Hello" } });
  await send(views[2]);
  sent.length = 0;
  tet.mode = "offline";
  show(false);
  show(true);
  while (portal.navigation().home) await delay(5);
  await send(views[0]);
  await send(views[1]);
  await assert.rejects(send(views[2]), { status: 503 });
  assert.deepEqual(sent, ["thread", "open"]);
});
