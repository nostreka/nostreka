// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const settings = readFileSync(new URL("../overlay/src/zen/migration/settings.js", import.meta.url), "utf8");
const section = (start, end) => settings.slice(settings.indexOf(start), settings.indexOf(end));

test("Fleet keeps host exclusions independent of the local agent tab switch", () => {
  const fleet = { hosts: ["one", "two", "blocked", "storage"].map(id =>
    ({ id, name: id, services: [id === "storage" ? "storage" : "host"] })) };
  const sync = { fleet };
  const group = fleet.hosts.map(({ id }) => ({ id, blocked: id === "blocked" }));
  const saved = new Map();
  const toggle = checked => ({ checked, dataset: {}, addEventListener(event, fn) { this[event] = fn; },
    click() { this.checked = !this.checked; this.change({ target: this }); } });
  const global = toggle(false);
  const render = runInNewContext(section("  function changeAgentTabs(", "  const viewTabs =") + "agentTabExclusions", {
    pairFleet: fleet, sync, signedIn: () => true, t: en => en, get: () => global,
    agentTabsAllowed: (_, id) => saved.get(id) ?? !!id,
    setAgentTabsAllowed(current, allowed, id) { assert.equal(current, fleet); saved.set(id, allowed); },
    roleSwitch(body, checked, label) { return body[label] = toggle(checked); },
  });
  function switches() {
    const body = {};
    render(body, fleet, fleet.hosts, group);
    return Object.values(body);
  }
  const rows = switches();
  assert.equal(rows.length, 2);
  rows[0].click();
  global.click();
  assert.equal(saved.get(undefined), true);
  assert.equal(saved.get("one"), false);
  global.click();
  assert.equal(saved.get(undefined), false);
  assert.deepEqual(switches().map(row => row.checked), [true, false]);
  global.click();
  switches()[0].click();
  assert.equal(saved.get("one"), true);
  sync.fleet = null;
  rows[1].click();
  assert.equal(rows[1].checked, false);
  assert.equal(saved.has("two"), false);
});
