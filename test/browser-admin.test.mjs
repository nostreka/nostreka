// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { workspace } from "../build/seszat/client/workspace.mjs";

const route = { host: "browser", routeId: "owner-route" };
const tab = { tab: "one", worker: "worker", generation: 7, peer: "offline" };

function fixture(native = true) {
  const app = workspace({ hosts: new Map(), native, emit() {} });
  const status = { managedImage: false, tabSet: "a".repeat(64), liveTabs: 1, pendingOpens: 0, draining: false };
  const calls = [];
  const client = { async call(body) {
    calls.push(body);
    switch (body.op) {
      case "catalog": return { meta: { tabs: [tab] } };
      case "status": return { meta: { ...status } };
      case "close": return { meta: { closed: true } };
      default: return { meta: { accepted: true } };
    }
  } };
  app.setBrowserHost(route.host, { route: { id: route.routeId }, info: { scope: "owner", worker: tab.worker }, client });
  return { app, calls, status, client };
}

test("the switcher discards a pending catalog when its grant disappears", async () => {
  const { app, calls } = fixture();
  const pending = app.browserAdmin("browserCatalog", route);
  app.setBrowserHost(route.host, null, route.routeId, true);
  await assert.rejects(pending, reason => reason === "revoked");
  assert.deepEqual(calls, [{ op: "catalog" }]);
  await assert.rejects(app.browserAdmin("browserCatalog", route), { status: 403 });
});

// An offline executor must not strand a tab or grant its owner controls to a web session.
test("Fleet closes the displayed tab directly over the native owner channel", async () => {
  const { app, calls } = fixture();
  const { tabs } = await app.browserAdmin("browserStatus", route);
  assert.deepEqual(tabs, [tab]);
  await app.browserAdmin("browserCloseTab", { ...route, ...tabs[0] });
  assert.deepEqual(calls.at(-1), { op: "close", tab: "one", worker: "worker", generation: 7 });
  await assert.rejects(app.browserAdmin("browserStatus", { ...route, routeId: "other" }));
  await assert.rejects(app.browserAdmin("command", route));
  await assert.rejects(fixture(false).app.browserAdmin("browserStatus", route));
  app.setBrowserHost(route.host, null, route.routeId);
  await assert.rejects(app.browserAdmin("browserStatus", route));
});

// Replacing one tab with another must invalidate consent even when the count stays unchanged.
test("Restart requires the reviewed tab set and updates respect managed images", async () => {
  const { app, status, calls, client } = fixture();
  const displayed = await app.browserAdmin("browserStatus", route);
  const restart = () => app.browserAdmin("browserRestart", { ...route, ...displayed });
  status.tabSet = "b".repeat(64);
  assert.equal((await restart()).accepted, false);
  assert.ok(!calls.some(call => call.op === "restart"));
  status.tabSet = displayed.tabSet;
  assert.equal((await restart()).accepted, true);
  assert.deepEqual(calls.at(-1), { op: "restart", tabSet: displayed.tabSet });
  await app.browserAdmin("browserUpdate", route);
  assert.deepEqual(calls.at(-1), { op: "update" });
  status.managedImage = true;
  await assert.rejects(restart());
  await assert.rejects(app.browserAdmin("browserUpdate", route));
  const call = client.call;
  let catalogs = 0;
  client.call = body => body.op === "catalog" && ++catalogs === 2
    ? { meta: { tabs: [{ ...tab, tab: "two" }] } } : call(body);
  assert.equal((await app.browserAdmin("browserStatus", route)).tabSet, null);
});
