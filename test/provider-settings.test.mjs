// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const settings = readFileSync(new URL("../overlay/src/zen/migration/settings.js", import.meta.url), "utf8");
const source = readFileSync(new URL("../client/view/computer-settings.js", import.meta.url), "utf8");
const desktop = settings.slice(settings.indexOf("  let selectedComputer = \"\", requestedComputer;"), settings.indexOf("  const { managedPages, renderManagement"));

const host = readFileSync(new URL("../overlay/src/zen/urlbar/NostrekaHost.sys.mjs", import.meta.url), "utf8");
const slice = (text, from, to) => text.slice(text.indexOf(from), text.indexOf(to)).replaceAll("export ", "");

function element(tag, textContent) {
  return {
    tag, textContent, children: [], get childElementCount() { return this.children.length; }, setAttribute() {}, before() {}, after() {},
    append(...items) { for (const item of items) { item.parent = this; this.children.push(item); } },
    replaceWith(item) {
      this.parent.children[this.parent.children.indexOf(this)] = item;
      item.parent = this.parent;
    },
    replaceChildren(...items) { this.children = []; this.append(...items); },
    remove() { this.parent.children = this.parent.children.filter(c => c !== this); },
    contains(item) { return item === this || this.children.some(c => c.contains(item)); },
    querySelectorAll(tags) {
      return this.children.flatMap(c => [...(tags.split(", ").includes(c.tag) ? [c] : []), ...c.querySelectorAll(tags)]);
    },
    focus() {}, addEventListener(event, callback) { this[event] = callback; },
  };
}

async function providers(legacy = false, request, authorize, criticalUntil) {
  const elements = {};
  const get = id => elements[id] ??= element(id);
  get("panel-usage").hidden = true;
  get("panel-mcp").hidden = true;
  const pairFleet = { recipient: "browser", hosts: [{ id: "a", name: "One", services: ["tet"] },
    { id: "b", name: "Two", services: ["host"] }] };
  const sync = { devices: [{ id: "b", online: true }], services: [{ host: "a", device: "browser", id: "grant", service: "manage" }] };
  const rows = [{ instanceId: "test", displayName: "Test", enabled: true, installed: true, auth: { canAuthenticate: true } }];
  const refresh = Promise.withResolvers(), keys = [];
  let notify, closes = 0;
  const panel = {
    authorize, criticalUntil,
    close() { closes++; },
    async request(method, input) {
      if (method === "capabilities") {
        if (legacy) throw new Error("Unknown provider action.");
        return { methods: ["getHostSettings", "createProviderInstance"] };
      }
      if (request) return request(method, input);
      if (method === "getHostSettings") return { autoUpdateProviders: false };
      if (method === "listProviders") return input.refresh ? refresh.promise : rows;
      if (method === "provider.auth.subscribe") notify({ phase: "idle" });
      if (method === "provider.auth.respond") keys.push(input.response.data);
      if (method === "provider.auth.cancel") throw new Error("Expired");
    },
  };
  const Hosts = { allHosts: () => [], host: {}, providerPanel(id, listener) {
    assert.equal(id, "grant");
    notify = state => listener({ instanceId: "test", ...state });
    return { ...panel };
  } };
  const { renderManagement: render, managedPages: pages } = runInNewContext(desktop + source.replaceAll("export ", "") + `
    selectedComputer = "a";
    computerSettings({ get, element, message, button, selection, t, openSignIn,
      select(id) { selectedComputer = id; }, openPanel: (...args) => Hosts.providerPanel(...args) })`, {
    get, element, pairFleet, sync, Hosts, URL, Date, setTimeout, clearTimeout,
    window: { confirm: () => true }, openSignIn: () => {}, signedIn: () => true, offline: () => false, t: en => en,
    thisComputer: "This computer",
    message: (id, value) => { get(id).textContent = value; },
    button: (label, click) => Object.assign(element("button", label), { click }),
  });
  render();
  await setImmediate();
  const list = get("providerList");
  const button = label => list.querySelectorAll("button").find(b => b.textContent === label);
  return { get, list, button, render, pages, refresh, pairFleet, sync, keys, notify, closes: () => closes };
}

// One lost read must not hide a computer's add-ons, and an error must not outlive the state that it describes.
test("desktop Fleet keeps add-ons through a failed read and drops a stale error", async () => {
  const rows = [{ name: "screen", access: null, enabled: true, state: "running" }];
  let refuse = [], offers = true, route = "grant";
  const releases = new Map(), toggles = [], details = { open: true, addEventListener() {} };
  const context = {
    releases, details, rollout: undefined, shown: "fleet", addonText: () => ({ state: "Running", access: "" }), t: en => en,
    document: { hidden: false }, get: () => ({ hidden: false }), manageRoute: () => route, releaseText: () => "", canUpdateNow: () => true,
    element(tag, text) {
      const node = Object.assign(element(tag, text), { dataset: {}, isConnected: true });
      return Object.defineProperty(node, "firstChild", { get() { return this.children[0]; } });
    },
    line(...items) { const row = context.element("div"); row.append(...items); return row; },
    button: label => context.element("button", label),
    roleSwitch(panel, checked) {
      const toggle = Object.assign(context.element("input"), { checked, previousElementSibling: context.element("span") });
      toggles.push(toggle);
      return toggle;
    },
    sharedPanel: () => ({ close() {}, async request(method) {
      if (refuse.includes(method)) throw new Error("Provider request failed.");
      if (method === "hostUpdate.status") return { registered: true };
      return method === "capabilities" ? { methods: offers ? ["addons.list"] : [] } : rows;
    } }),
  };
  const release = runInNewContext(slice(host, "async function manageHost(", "function receive(frame)") +
    "const Hosts = { hostUpdate, hostStatus, switchAddon };" + slice(settings, "  function releaseRow(", "  async function refreshReleases(") +
    '() => releaseRow(element("div"), details, { id: "a" }, "Studio", "")', context);
  release();
  const state = releases.get("a");
  await state.read();
  assert.equal(state.addons, rows);
  for (const lost of ["addons.list", "hostUpdate.status"]) {
    refuse = [lost];
    await state.read();
    assert.equal(state.addons, rows, lost);
  }
  refuse = ["addons.set"];
  await toggles.at(-1).change();
  assert.equal(state.addonError, "screen");
  await state.read();
  assert.equal(state.addonError, null);
  await toggles.at(-1).change();
  assert.equal(state.addonError, "screen");
  route = "next";
  release();
  assert.deepEqual([state.addons, state.addonError], [null, null]);
  await state.read();
  assert.equal(state.addons, rows);
  // The host went back to a release without add-ons.
  offers = false;
  refuse = ["addons.list"];
  await state.read();
  assert.equal(state.addons.length, 0);
});

// An externally hosted engine must open on its Fleet grant instead of a second, unusable local chip.
test("computer settings select the browser’s own Fleet computer without a personal host", () => {
  const pairFleet = { recipient: "browser", devices: { b: { computer: "browser" } }, hosts: [
    { id: "a", name: "Laptop", services: ["host"] }, { id: "b", name: "Studio", services: ["host"] },
  ] };
  const Hosts = { localAvailable: true, host: { enabled: false }, allHosts: () => [] };
  const sync = { devices: [], services: [{ host: "b", device: "browser", id: "grant", service: "manage" }] };
  const select = () => runInNewContext(desktop + '\nselection("providers")', {
    Hosts, sync, pairFleet, signedIn: () => true, offline: () => false, thisComputer: "This computer",
  });
  const own = select();
  assert.equal(own.route.id, "grant");
  assert.deepEqual(Array.from(own.hosts, h => h.name), ["Laptop", "Studio · This computer"]);
  delete pairFleet.devices.b;
  assert.equal(select().selectedComputer, "a");
  Hosts.host.enabled = true;
  assert.equal(select().selectedComputer, "");
  Hosts.host.enabled = false;
  Hosts.localAvailable = false;
  assert.equal(select().selectedComputer, "");
});

// Browser activation can expire during authorization. A cancelled or unclicked link must never accept the registry prompt.
test("registry sign-in waits for a direct click after web authorization", async () => {
  const pending = Promise.withResolvers();
  const accepted = [];
  const row = { enabled: true, instanceId: "test", displayName: "Agent", installed: true,
    auth: { action: { url: "https://example.org/sign-in", elicitationId: "prompt" } } };
  const ui = await providers(false, async (method, input) => {
    if (method === "listProviders") return [row];
    if (method === "getHostSettings") return {};
    if (method === "server.acceptAcpRegistryUrlAuth") accepted.push(input.elicitationId);
  }, () => pending.promise);
  const signIn = ui.button("Sign in").click();
  assert.equal(ui.list.querySelectorAll("a").length, 0);
  pending.resolve(true);
  await signIn;
  ui.button("Cancel").click();
  await ui.button("Sign in").click();
  const [link] = ui.list.querySelectorAll("a");
  assert.equal(link.href, row.auth.action.url);
  assert.equal(link.rel, "noopener noreferrer");
  assert.deepEqual(accepted, []);
  link.click();
  assert.deepEqual(accepted, ["prompt"]);
});

// A browser can close before the agent responds. Only the computer knows when the account can sign in again.
test("registry sign-in follows the accepted prompt until a retry, sign-out or leaving Providers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const end of ["retry", "finished", "leave", "return", "late", "window", "limit", "slow", "expired"]) {
    const action = { url: "https://example.org/sign-in", elicitationId: "first" };
    const row = { enabled: true, instanceId: "test", displayName: "Agent", installed: true, driver: "acpRegistry",
      auth: { status: "unknown", action } };
    let reads = 0, probes = 0;
    const tracked = end === "slow" || end === "expired";
    const deadline = Date.now() + 600_000;
    const leaves = end === "leave" || end === "return" || end === "late";
    const web = end === "retry" || leaves || end === "window";
    const ui = await providers(false, async (method, input) => {
      if (method === "getHostSettings") return {};
      if (method === "server.acceptAcpRegistryUrlAuth") {
        delete row.auth.action;
        return tracked ? { accepted: true, openUntil: new Date(deadline).toISOString() } : { accepted: true };
      }
      assert.equal(method, "listProviders");
      reads++;
      if (input.refresh) {
        probes++;
        if (end !== "limit") row.auth.action = { ...action, elicitationId: "next" };
      }
      return [structuredClone(row)];
    }, web ? async () => true : undefined, end === "window" ? Date.now() + 3000 : undefined);
    await ui.button("Sign in").click();
    if (web) ui.list.querySelectorAll("a")[0].click();
    await setImmediate();
    assert.equal(ui.button("Sign in"), undefined);
    if (end === "finished") row.auth.canLogout = true;
    if (leaves) {
      for (const page of ["providers", "storage", "dictation"]) ui.get("panel-" + page).hidden = true;
      ui.render();
    }
    const initial = reads;
    if (end === "return" || end === "late") {
      t.mock.timers.tick(end === "late" ? 300_000 : 8000);
      await setImmediate();
      assert.equal(reads, initial);
      ui.get("panel-providers").hidden = false;
      ui.render();
      await setImmediate();
      assert.equal(probes, end === "late" ? 1 : 0);
    }
    if (tracked) {
      t.mock.timers.tick(180_000);
      await setImmediate();
      assert.equal(reads, initial + 1);
      assert.equal(probes, 0);
      if (end === "slow") row.auth.canLogout = true;
      else {
        row.auth.action = { ...action, elicitationId: "replacement" };
        t.mock.timers.tick(420_000);
        await setImmediate();
      }
    }
    for (let i = 0; i < 25; i++) {
      t.mock.timers.tick(4000);
      await setImmediate();
    }
    if (["retry", "return", "late", "expired"].includes(end)) assert.ok(ui.button("Sign in"), end);
    if (end === "slow") assert.ok(ui.button("Sign out"));
    if (end === "finished") {
      assert.ok(ui.button("Sign out"));
      assert.equal(reads, initial + 1);
    }
    if (end === "leave" || end === "window") assert.equal(reads, initial);
    assert.equal(probes, ["retry", "return", "late", "limit"].includes(end) ? 1 : 0, end);
    const stopped = reads;
    t.mock.timers.tick(30_000);
    await setImmediate();
    assert.equal(reads, stopped);
  }
});

// A slow refresh must disable sign-in and cannot detach a form opened by an already queued click.
test("Check again cannot overwrite an active sign-in", async () => {
  const ui = await providers();
  const login = ui.button("Sign in");
  const pending = ui.get("refreshManagement").click();
  assert.ok(login.disabled);
  await login.click();
  const proceed = ui.button("Continue");
  assert.ok(proceed);
  ui.refresh.resolve([]);
  await pending;
  assert.equal(ui.button("Continue"), proceed);
  assert.equal(proceed.disabled, false);
});

// Directory ticks and duplicate browser prompts must leave a partially entered callback in place.
test("another host changing cannot restart sign-in or clear the redirect field", async () => {
  const ui = await providers();
  await ui.button("Sign in").click();
  await ui.button("Continue").click();
  const state = { phase: "waiting", flowId: "flow", interaction: { id: "callback", type: "browser",
    url: "https://example.org", acceptsCallback: true, callbackKind: "code" } };
  ui.notify(state);
  const field = ui.list.querySelectorAll("label")[0];
  assert.equal(field.textContent, "Paste the sign-in code");
  field.children[0].value = "partial";
  ui.pairFleet.hosts[1].name = "Renamed";
  ui.sync.devices[0].online = false;
  ui.render();
  ui.notify(structuredClone(state));
  assert.equal(ui.get("managementHosts").children.at(-1).textContent, "Renamed");
  assert.equal(ui.closes(), 0);
  assert.equal(ui.list.querySelectorAll("label")[0], field);
  assert.equal(field.children[0].value, "partial");
});

// Losing the stream before or during a login must allow an immediate retry, including keyboard-only terminal auth.
test("stream failure resets sign-in, and a retried PTY accepts raw keys", async () => {
  const ui = await providers();
  for (const started of [false, true]) {
    await ui.button("Sign in").click();
    if (started) {
      await ui.button("Continue").click();
      ui.notify({ phase: "waiting", flowId: "flow" });
    }
    ui.notify({ phase: "failed" });
    assert.equal(ui.button("Sign in").disabled, false);
    assert.match(ui.get("managementStatus").textContent, /failed/);
  }
  await ui.button("Sign in").click();
  await ui.button("Continue").click();
  ui.notify({ phase: "waiting", flowId: "new", interaction: { id: "pty", type: "terminal",
    output: "\x1b]0;title\x07\x1b[31mLoading\x1b[0m\rNext\x1b[K\r\nYex\bs" } });
  const pre = ui.list.querySelectorAll("pre")[0];
  assert.equal(pre.textContent, "Next\nYes");
  for (const key of ["y", "Enter", "ArrowLeft", "Escape", "Backspace", "c", "Tab"]) {
    pre.keydown({ key, ctrlKey: key === "c", preventDefault() { assert.notEqual(key, "Tab"); } });
  }
  pre.keydown({ key: "x", isComposing: true });
  assert.deepEqual(ui.keys, ["y", "\r", "\x1b[D", "\x1b", "\x7f", "\x03"]);
  await ui.button("Cancel").click();
  assert.equal(ui.button("Sign in").disabled, false);
  assert.equal(ui.list.querySelectorAll("pre").length, 0);
});

// Returning the cursor must preserve the prompt, while a menu redraw must remove stale choices.
test("terminal auth preserves prompts and applies PTY cursor and erase commands", () => {
  const terminalText = runInNewContext("(" + source.match(/^  function terminalText\([\s\S]*?^  }/m)[0] + ")");
  assert.equal(terminalText("Continue? [y/N]\r"), "Continue? [y/N]");
  assert.equal(terminalText("Progress 10%\rProgress 50%"), "Progress 50%");
  assert.equal(terminalText("Pick:\r\n> Browser\r\n  Code\r\n  More\r\x1b[2A\x1b[2K  Code\r\n> API\x1b[J"), "Pick:\n  Code\n> API");
  assert.equal(terminalText("Old menu\r\nUnused\x1b[2J\x1b[HNew"), "New");
  assert.equal(terminalText("Old\x1b[?1049habc\x1b[2D!\x1b[2C?"), "a!c ?");
  assert.equal(terminalText("1234\x1b[2G\x1b[1K\x1b[Esecond\x1b[F!"), "! 34\nsecond");
  assert.equal(terminalText("Old\x1b[3J\x1b[2;3fY\x1b[BZ"), "\n  Y\n   Z");
});

// A new page must follow the selected computer and an old host must keep its working Providers page.
test("per-computer sections share selection, handle old hosts and drop stale panels", async () => {
  for (const legacy of [false, true]) {
    const { get, pages, button, render, closes, sync } = await providers(legacy);
    assert.ok(button("Sign in"));
    let reads = 0;
    pages.storage = { details: element("div"), requires: ["getHostSettings"], read: () => reads++, clear() {} };
    get("panel-providers").hidden = true;
    render();
    await setImmediate();
    assert.equal(reads, legacy ? 0 : 1);
    assert.equal(pages.storage.details.hidden, legacy);
    if (legacy) assert.match(get("managementHint").textContent, /Update Nostreka AI/);
    assert.equal(closes(), legacy ? 2 : 1);
    sync.devices.push({ id: "a", online: false });
    render();
    assert.match(get("managementStatus").textContent, /offline/);
    get("managementHosts").children.at(-1).click();
    assert.equal(get("managementAccess").children[0].textContent, "Refresh access");
    get("panel-storage").hidden = true;
    get("panel-providers").hidden = false;
    render();
    assert.equal(get("managementAccess").children[0].textContent, "Refresh access");
    assert.equal(get("providerDetails").hidden, true);
  }
});

// Reopening Settings during a queued update must show its progress and never start another installer.
test("provider updates survive panel changes and only offer a retry after failure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const row = { driver: "codex", instanceId: "codex", displayName: "Codex", enabled: true, installed: true,
    auth: {}, version: "1", versionAdvisory: { status: "behind_latest", latestVersion: "2", canUpdate: true } };
  const update = Promise.withResolvers();
  let starts = 0;
  const ui = await providers(false, async (method, input) => {
    if (method === "getHostSettings") return { autoUpdateProviders: true };
    if (method === "listProviders") return [structuredClone(row), { ...row, applicationOnly: true, instanceId: "tet" }];
    assert.equal(method, "server.updateProvider");
    assert.equal(input.instanceId, "codex");
    row.updateState = { status: "queued" };
    starts++;
    return update.promise;
  });
  assert.equal(ui.get("autoUpdateProviders").checked, true);
  assert.equal(ui.list.children[1].querySelectorAll("button, input").length, 0);
  const status = text => ui.list.querySelectorAll("small").some(node => node.textContent === text);
  const pending = ui.button("Update 2").click();
  assert.ok(!ui.button("Update 2"));
  assert.ok(status("Checking…") && !status("Updating…"));
  ui.get("panel-providers").hidden = true;
  ui.render();
  ui.get("panel-providers").hidden = false;
  ui.render();
  await setImmediate();
  assert.ok(status("Queued"));
  row.updateState = { status: "running" };
  t.mock.timers.tick(2000);
  await setImmediate();
  assert.ok(status("Updating…"));
  assert.ok(!ui.button("Update 2"));
  row.updateState = { status: "failed", message: "Disk full" };
  update.resolve();
  await pending;
  t.mock.timers.tick(2000);
  await setImmediate();
  assert.ok(status("Disk full"));
  assert.ok(ui.button("Update 2"));
  assert.equal(starts, 1);
});

test("a broken provider shows why and offers another check", async () => {
  const row = { driver: "codex", instanceId: "codex", displayName: "Codex", enabled: true, installed: true,
    status: "error", problem: "failed", auth: { status: "unknown", canAuthenticate: true } };
  const reads = [];
  const ui = await providers(false, async (method, input) => {
    if (method === "getHostSettings") return {};
    assert.equal(method, "listProviders");
    reads.push(input.refresh);
    return [{ ...row }];
  });
  const shown = text => ui.list.querySelectorAll("small").some(node => node.textContent?.startsWith(text));
  assert.ok(shown("The CLI is installed but doesn’t work.") && ui.button("Sign in"));
  Object.assign(row, { status: "ready", problem: undefined });
  await ui.button("Check again").click();
  assert.equal(reads.at(-1), true);
  assert.ok(!shown("The CLI is installed") && !ui.button("Check again"));
});

// The installer finishes before the engine has checked the new CLI. A CLI removed later must offer Install again.
test("a new CLI stays in progress until the computer has checked it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const checked of [true, false]) {
    const row = { driver: "codex", instanceId: "codex", displayName: "Codex", enabled: true, installed: false,
      status: "warning", problem: "unknown", auth: { status: "unauthenticated" }, setup: { canInstall: true } };
    let install = { phase: "succeeded" };
    const ui = await providers(false, async method => {
      if (method === "getHostSettings") return {};
      if (method === "listProviders") return [{ ...row }];
      if (method === "provider.install.start") install = { operationId: "new", phase: "downloading" };
      return install;
    });
    const shown = text => ui.list.querySelectorAll("small").some(node => node.textContent === text);
    assert.ok(shown("Not installed"));
    await ui.button("Install").click();
    assert.ok(shown("Installing…"));
    install = { operationId: "new", phase: "succeeded" };
    t.mock.timers.tick(2000);
    await setImmediate();
    assert.ok(shown("Checking…") && !shown("Not installed") && !ui.button("Install"));
    if (checked) row.installed = true;
    for (let i = 0; i < 31; i++) {
      t.mock.timers.tick(2000);
      await setImmediate();
    }
    assert.ok(!shown("Checking…"));
    assert.equal(!!ui.button("Install"), !checked);
  }
});
