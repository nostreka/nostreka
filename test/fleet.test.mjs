// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { Connect, fleetHosts, parsePhoneAddRequest } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { openBrowserChannel } from "../client/browser-channel.mjs";
import { routes } from "../shared/routes.mjs";

// A restart or a late OS lock must not let a data request escape while host discovery continues.
test("a protected profile keeps directory access but stops sidebar transfers", async t => {
  const origin = "https://connect.example.org";
  let locked = false;
  const checkSidebar = () => {
    if (locked) throw Object.assign(new Error("Sync paused"), { status: 423 });
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/link")) {
      const { publicKey } = JSON.parse(options.body);
      return Response.json({ id: createHash("sha256").update(publicKey).digest("base64url"), expires: Date.now() + 60000 });
    }
    assert.equal(url, origin + "/v1/status");
    return Response.json({ status: "first", fleet: 1, wire: 2, salt: origin, instance: "test", sync: { format: 2 } });
  });
  const client = await Connect.begin(origin, "Browser", undefined, { checkSidebar });
  const pending = client.start({});
  locked = true;
  await assert.rejects(pending, { status: 423 });
  const restored = await Connect.restore(client.credentials(), { checkSidebar });
  assert.equal((await restored.status()).status, "first");
  await assert.rejects(restored.read(0), { status: 423 });
});

// A protected tab set must not keep a lost computer's key valid, and removing it must not send local data.
// CONNECT_SRC=/path/to/connect node --test --test-name-pattern="protected profile can remove" test/fleet.test.mjs
test("a protected profile can remove a syncing computer but still sends nothing of its own", {
  skip: !process.env.CONNECT_SRC,
}, async t => {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  let locked = false;
  const checkSidebar = () => {
    if (locked) throw Object.assign(new Error("Sync paused"), { status: 423 });
  };
  const enroll = async (name, options) => {
    const client = await Connect.begin(srv.origin, name, undefined, options);
    const response = await fetch(srv.origin + "/v1/identify", { method: "POST", body: JSON.stringify({ id: client.id }),
      headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" } });
    assert.ok(response.ok);
    return client;
  };
  const first = await enroll("First");
  await first.start(null);
  const owner = await Connect.restore(first.credentials(), { originalOwner: true });
  const host = await enroll("Host", { operator: true, services: ["host"] });
  await owner.status();
  await owner.trustOperator(host.id);
  const phrase = randomBytes(32).toString("base64url");
  await owner.createFleetVault(phrase, [{ id: host.id, name: "Host", services: ["host"] }]);
  const enter = async name => {
    const client = await enroll(name, { checkSidebar });
    await client.unlockFleet(phrase, undefined, { installed: true });
    await client.allowFleet({ recipient: client.id });
    return client;
  };
  const here = await enter("Here"), lost = await enter("Lost");
  await here.startSidebar({});
  await lost.allowFleet({ recipient: lost.id, sidebar: true });
  const { revision, state } = await here.read(0);
  locked = true;
  await here.removeComputer(lost.id);
  await assert.rejects(here.write(revision + 1, state), { status: 423 });
  await assert.rejects(here.read(0), { status: 423 });
  locked = false;
  const after = await here.read(0);
  assert.deepEqual([Object.hasOwn(after.state.devices, lost.id), after.state.items], [false, {}]);
  await assert.rejects(lost.status(), { status: 401 });
});

test("Connect accepts a signed block after an outage without another sign-in", {
  skip: !process.env.CONNECT_SRC,
}, async t => {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  const enroll = async (name, options) => {
    const client = await Connect.begin(srv.origin, name, undefined, options);
    const response = await fetch(srv.origin + "/v1/identify", { method: "POST", body: JSON.stringify({ id: client.id }),
      headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" } });
    assert.ok(response.ok);
    return client;
  };
  const first = await enroll("First");
  await first.start(null);
  const owner = await Connect.restore(first.credentials(), { originalOwner: true });
  const host = await enroll("Host", { operator: true, services: ["host"] });
  await owner.status();
  await owner.trustOperator(host.id);
  const phrase = randomBytes(32).toString("base64url");
  await owner.createFleetVault(phrase, [{ id: host.id, name: "Host", services: ["host"] }]);
  await owner.unlockFleet(phrase, undefined, { installed: true });
  const here = await owner.successor();
  await owner.adopt(here);
  owner.moveFleet(here);
  await here.finishHandOver();
  const lost = await enroll("Lost");
  await lost.unlockFleet(phrase, undefined, { installed: true });
  await lost.allowFleet({ recipient: lost.id });
  await here.refreshFleet();
  await here.setFleetDevice(lost.id, { name: "Lost", kind: "browser" });
  await here.cacheFleet(await here.status());
  const restored = await Connect.restore(here.credentials());
  const block = await (await restored.openOfflineFleet(phrase)).sign(lost.id);
  await restored.forwardBlock(block);
  await restored.forwardBlock(block);
  await assert.rejects(lost.status(), { status: 401 });
  assert.equal((await here.status()).devices.find(d => d.id === lost.id).blocked, true);
});

// Connect repeats the list of devices and grants only after a change. The poll must still see the whole list, and a
// withdrawal must arrive with the next answer.
// CONNECT_SRC=/path/to/connect node --test --test-name-pattern="keeps an unchanged list" test/fleet.test.mjs
test("a poll keeps an unchanged list and takes a withdrawal", { skip: !process.env.CONNECT_SRC }, async t => {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  const enroll = async (name, options) => {
    const client = await Connect.begin(srv.origin, name, undefined, options);
    const response = await fetch(srv.origin + "/v1/identify", { method: "POST", body: JSON.stringify({ id: client.id }),
      headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" } });
    assert.ok(response.ok);
    return client;
  };
  const first = await enroll("First");
  await first.start({});
  const owner = await Connect.restore(first.credentials(), { originalOwner: true });
  const host = await enroll("Host", { operator: true, services: ["host"] });
  await owner.status();
  await owner.trustOperator(host.id);
  const phrase = randomBytes(32).toString("base64url");
  await owner.createFleetVault(phrase, [{ id: host.id, name: "Host", services: ["host"] }]);
  const desk = await enroll("Desk");
  await desk.unlockFleet(phrase, undefined, { installed: true });
  await desk.allowFleet({ recipient: desk.id });

  const sizes = [], request = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const response = await request(url, options);
    if (String(url).endsWith("/v1/status")) sizes.push((await response.clone().arrayBuffer()).byteLength);
    return response;
  });
  const poll = () => host.status(undefined, { sessionManage: 1 });
  const before = await poll(), again = await poll();
  assert.ok(sizes[1] < sizes[0] / 2, sizes.join(" "));
  assert.deepEqual(again.devices, before.devices);
  assert.deepEqual(again.routes, before.routes);
  assert.equal((await host.routes(again, owner.id)).length, before.routes.length);
  // A changed copy never reaches the next answer.
  again.routes.length = 0;
  assert.deepEqual((await poll()).routes, before.routes);

  const waiting = desk.read(1, new AbortController().signal).catch(error => error);
  await owner.revoke(before.routes.find(r => r.device === desk.id).id);
  const after = await poll();
  assert.equal(after.routes.find(r => r.device === desk.id).pending, true);
  await waiting;
});

// A proxy denial or a different installation must not make a client discard a saved session.
test("only the pinned status endpoint can confirm revocation", async t => {
  const { owner } = await fleet(t);
  const revoked = { code: "revoked", instance: "test" };
  for (const [status, reason, code] of [
    [401, null, "unauthorized"], [403, revoked, "unauthorized"],
    [401, { ...revoked, instance: "other" }, "unauthorized"], [401, revoked, "revoked"],
  ]) {
    fetch.mock.mockImplementation(async () => reason ? Response.json(reason, { status }) : new Response(null, { status }));
    await assert.rejects(owner.status(), { status, code });
    await assert.rejects(owner.attach(), { status, code: "unauthorized" });
  }
});

// A proxy denial or a 401 from another installation must leave the browser profile usable on retry.
test("web keeps the remembered session until its own Connect instance confirms removal", async t => {
  const { origin, phrase } = await fleet(t);
  const tab = await Connect.begin(origin, "Firefox · Linux");
  await tab.unlockFleet(phrase);
  await tab.allowFleet({ recipient: tab.id, web: true });
  let saved = tab.webProfile();
  const source = readFileSync(new URL("../web/page/device.js", import.meta.url), "utf8");
  const device = runInNewContext(source.replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\ndevice", {
    Connect, location: { origin }, browserSlot: "browser", el: () => ({}), t: en => en,
    document: { querySelector() {}, getElementById: () => ({ append() {} }) },
    localStorage: { getItem: key => key === "browser" ? tab.id : null },
    loadDevice: () => saved, forgetDevice() { saved = null; },
  });
  const resume = () => device(null, new AbortController().signal);
  const deny = (status, instance) => fetch.mock.mockImplementationOnce(async () =>
    instance ? Response.json({ code: "revoked", instance }, { status }) : new Response(null, { status }));
  for (const [status, instance] of [[401], [403], [403, "test"], [401, "other"]]) {
    deny(status, instance);
    await assert.rejects(resume(), { status, code: "unauthorized" });
    assert.equal((await resume()).client.id, tab.id);
  }
  deny(401, "test");
  await assert.rejects(resume(), { code: "revoked" });
  assert.equal(saved, null);
});

// CONNECT_SRC=/path/to/connect node --test --test-name-pattern="terminal-created" test/fleet.test.mjs
test("a terminal-created Fleet keeps its owner and host when the terminal is offline", {
  skip: !process.env.CONNECT_SRC || process.platform !== "linux",
}, async t => {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  const identify = async id => {
    const response = await fetch(srv.origin + "/v1/identify", { method: "POST", body: JSON.stringify({ id }),
      headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" } });
    assert.ok(response.ok, "identify " + response.status);
  };
  const home = mkdtempSync(join(tmpdir(), "fleet-terminal-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // The manager needs a private TTY. Never include its transcript in failure output.
  const terminal = spawn("script", ["-qec", '"$NODE" "$MANAGE" --origin "$ORIGIN"', "/dev/null"], {
    cwd: home, signal: AbortSignal.timeout(30_000),
    env: { HOME: home, NOSTREKA_HOME: join(home, "host"), PATH: process.env.PATH, NODE: process.execPath,
      MANAGE: fileURLToPath(new URL("../connect/manage.mjs", import.meta.url)), ORIGIN: srv.origin },
  });
  const done = once(terminal, "exit").then(([code]) => code, () => null);
  t.after(async () => {
    if (terminal.exitCode === null && terminal.signalCode === null) terminal.kill();
    await done;
  });
  const output = terminal.stdout.setEncoding("utf8")[Symbol.asyncIterator]();
  let buffer = "";
  async function expect(pattern, answer) {
    while (!pattern.test(buffer)) {
      const chunk = await output.next();
      assert.ok(!chunk.done, "Terminal exited before " + pattern);
      buffer += chunk.value;
    }
    const match = buffer.match(pattern);
    buffer = buffer.slice(match.index + match[0].length);
    if (answer !== undefined) terminal.stdin.write(answer + "\n");
    return match[1];
  }
  const owner = await expect(/sign-in\?manage#([\w-]{43})/);
  await identify(owner);
  await expect(/first manager without sync.*yes\/no/, "yes");
  const managerPassword = randomBytes(32).toString("base64url");
  await expect(/New manager passphrase.*: /, managerPassword);
  await expect(/Repeat passphrase: /, managerPassword);
  const host = await Connect.begin(srv.origin, "Host", undefined, { operator: true, services: ["host", "tools"] });
  await identify(host.id);
  await expect(/Host ID: /, host.id);
  await expect(/Private host name: /, "Studio");
  await expect(/Trust this host.*yes\/no/, "yes");
  await expect(/Host ID: /, "");
  await expect(/Seal this list.*yes\/no/, "yes");
  const words = [];
  for (let i = 1; i <= 6; i++) words.push(await expect(new RegExp(`^  ${i}  ([a-z]+)\\r?$`, "m")));
  await expect(/type own: /, "");
  for (let i = 0; i < 2; i++) {
    const asked = await expect(/Word (\d) from your saved copy: /);
    terminal.stdin.write(words[asked - 1].toUpperCase() + "\n");
  }
  assert.equal(await done, 0);
  const phrase = words.map((word, i) => `${i + 1}. ${word}`).join("\n");

  const desktop = await Connect.begin(srv.origin, "Laptop");
  await identify(desktop.id);
  const fleet = await desktop.unlockFleet(phrase, undefined, { installed: true });
  assert.equal(fleet.owner, owner);
  assert.deepEqual(fleet.hosts.map(h => [h.id, h.name]), [[host.id, "Studio"]]);
  const routes = await desktop.routes(await desktop.allowFleet({ recipient: desktop.id }));
  const manage = routes.find(r => r.service === "manage");
  assert.ok(manage && manage.host === host.id && manage.device === desktop.id);
  desktop.lock();

  const web = await Connect.begin(srv.origin, "Web");
  await identify(web.id);
  await web.unlockFleet(phrase);
  const session = await web.approvedWebRoutes(await web.allowFleet({ recipient: web.id, web: true }));
  const admin = session.find(r => r.service === "manage");
  assert.ok(admin?.sessionManage === 1 && admin.device === web.id && admin.id !== manage.id);
  const accepted = await host.routes(await host.status(undefined, { sessionManage: 1 }), owner);
  for (const grant of [manage, admin]) {
    assert.ok(accepted.some(r => r.id === grant.id && r.device === grant.device && r.secret === grant.secret));
  }
  web.lock();
});

test("a merged contact keeps its pairing while desktop and saved web settings use only the agent", {
  skip: !process.env.CONNECT_SRC,
}, async t => {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  async function enroll(name, services) {
    const client = await Connect.begin(srv.origin, name, undefined, services ? { operator: true, services } : {});
    const response = await fetch(srv.origin + "/v1/identify", { method: "POST", body: JSON.stringify({ id: client.id }),
      headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" } });
    assert.ok(response.ok);
    return client;
  }
  const first = await enroll("First");
  await first.start(null);
  const owner = await Connect.restore(first.credentials(), { originalOwner: true });
  const tet = await enroll("Tet", ["tet"]), agent = await enroll("Agent", ["host"]);
  await owner.status();
  for (const host of [tet, agent]) await owner.trustOperator(host.id);
  const phrase = randomBytes(32).toString("base64url");
  await owner.createFleetVault(phrase, [{ id: tet.id, name: "Tet", services: ["tet"] },
    { id: agent.id, name: "Agent", services: ["host"] }]);
  const desktop = await enroll("Desktop"), tab = await enroll("Web");
  async function unlock() {
    await desktop.unlockFleet(phrase, undefined, { installed: true });
    return desktop.routes(await desktop.allowFleet({ recipient: desktop.id }));
  }
  const before = await unlock();
  desktop.lock();
  await tab.unlockFleet(phrase);
  const web = await tab.approvedWebRoutes(await tab.allowFleet({ recipient: tab.id, web: true }));
  const saved = tab.webProfile();
  const management = rows => rows.filter(r => r.service === "manage").map(r => r.host).sort();
  for (const rows of [before, web]) assert.deepEqual(management(rows), [agent.id, tet.id].sort());
  await tet.retireManagement();
  const resumed = await Connect.restore(saved.credentials);
  const active = await resumed.approvedWebRoutes(await resumed.resumeWeb(saved.hosts));
  for (const [old, rows] of [[before, await unlock()], [web, active], [web, await resumed.confirmWeb(phrase)]]) {
    assert.deepEqual(management(rows), [agent.id]);
    assert.deepEqual(rows.map(r => r.id).sort(), old.filter(r => r.host !== tet.id || r.service !== "manage").map(r => r.id).sort());
  }
  assert.ok(resumed.isContactOnly(tet.id));
  assert.ok(!resumed.webProfile().hosts.find(h => h.id === tet.id).manage);
  await assert.rejects(desktop.allowFleet({ recipient: desktop.id, manage: tet.id }), { status: 403 });
  const fresh = await enroll("Fresh");
  await fresh.unlockFleet(phrase, undefined, { installed: true });
  await fresh.allowFleet({ recipient: fresh.id });
  const legacy = await fetch(srv.origin + "/v1/status", { method: "POST", body: JSON.stringify({ sessionManage: 1, sync: 2 }),
    headers: { Authorization: "Bearer " + owner.credentials().access, "Content-Type": "application/json" } });
  const { routes } = await legacy.json();
  const old = routes.filter(r => r.host === tet.id && r.service === "manage");
  assert.equal(old.length, 2);
  assert.ok(old.every(r => r.mode === "offline" && r.device !== fresh.id));
});

// Withdrawing must need neither the other home's ID nor the other owner, and must not survive as a one-sided consent.
// CONNECT_SRC=/path/to/connect node --test --test-name-pattern="contact between" test/fleet.test.mjs
test("either owner withdraws a contact between two accounts by name, in the browser or the terminal", {
  skip: !process.env.CONNECT_SRC || process.platform !== "linux",
}, async t => {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  const session = (action, body, claims) => fetch(srv.origin + "/v1/" + action, { method: "POST", body: JSON.stringify(body),
    headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(claims), "Content-Type": "application/json" } });
  async function account(claims) {
    const identify = async id => assert.equal((await session("identify", { id }, claims)).status, 204);
    const first = await Connect.begin(srv.origin, "First");
    await identify(first.id);
    await first.start(null);
    const owner = await Connect.restore(first.credentials(), { originalOwner: true });
    const home = await Connect.begin(srv.origin, "Home", undefined, { operator: true, services: ["tet"] });
    await identify(home.id);
    await owner.status();
    await owner.trustOperator(home.id);
    const phrase = randomBytes(32).toString("base64url");
    await owner.createFleetVault(phrase, [{ id: home.id, name: "Home", services: ["tet"] }]);
    const desktop = await Connect.begin(srv.origin, "Laptop");
    await identify(desktop.id);
    await desktop.unlockFleet(phrase, undefined, { installed: true });
    return { identify, home, phrase, desktop, owner, claims };
  }
  const a = await account({}), b = await account({ sub: "second", sid: "elsewhere" });
  const allow = (from, to, name) => from.desktop.personConsent({ home: from.home.id, peer: to.home.id, name });
  const seen = async side => (await side.desktop.personContacts()).map(c => [c.name, c.peer, c.mutual]);
  const linked = async side => (await side.home.people(await side.home.status(), side.owner.id)).length;

  await allow(a, b, "Alex");
  assert.deepEqual(await seen(a), [["Alex", b.home.id, false]]);
  assert.deepEqual(await seen(b), []);
  await a.desktop.withdrawPerson((await a.desktop.personContacts())[0].id);
  await allow(b, a, "Kim");
  assert.deepEqual([await linked(a), await linked(b)], [0, 0], "a withdrawn request must not complete later");
  await allow(a, b, "Alex");
  assert.deepEqual(await seen(b), [["Kim", a.home.id, true]]);
  assert.deepEqual([await linked(a), await linked(b)], [1, 1]);

  // The terminal lists the same contact and never asks for an ID.
  const home = mkdtempSync(join(tmpdir(), "fleet-contact-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const terminal = spawn("script", ["-qec", '"$NODE" "$MANAGE" --origin "$ORIGIN" --person', "/dev/null"], {
    cwd: home, signal: AbortSignal.timeout(30_000),
    env: { HOME: home, NOSTREKA_HOME: join(home, "host"), PATH: process.env.PATH, NODE: process.execPath,
      MANAGE: fileURLToPath(new URL("../connect/manage.mjs", import.meta.url)), ORIGIN: srv.origin },
  });
  const done = once(terminal, "exit").then(([code]) => code, () => null);
  t.after(async () => { terminal.kill(); await done; });
  const output = terminal.stdout.setEncoding("utf8")[Symbol.asyncIterator]();
  let buffer = "";
  async function expect(pattern, answer) {
    while (!pattern.test(buffer)) {
      const chunk = await output.next();
      assert.ok(!chunk.done, "Terminal exited before " + pattern);
      buffer += chunk.value;
    }
    const match = buffer.match(pattern);
    buffer = buffer.slice(match.index + match[0].length);
    if (answer !== undefined) terminal.stdin.write(answer + "\n");
    return match[1];
  }
  await b.identify(await expect(/sign-in\?manage#([\w-]{43})/));
  await expect(/Fleet passphrase: /, b.phrase);
  await expect(/1\. Kim · connected/);
  await expect(/allow or revoke: /, "revoke");
  await expect(/Contact number: /, "1");
  await expect(/contact with Kim\?.*yes\/no/, "yes");
  await expect(/Access withdrawn/);
  assert.equal(await done, 0);
  assert.deepEqual([await seen(a), await seen(b), await linked(a), await linked(b)], [[], [], 0, 0]);

  // One new approval is not enough.
  await allow(a, b, "Alex");
  assert.deepEqual([await linked(a), await linked(b)], [0, 0]);
  await allow(b, a, "Kim");
  assert.deepEqual([await linked(a), await linked(b)], [1, 1]);

  // A blocked desktop is refused at once. A host that was offline still has the withdrawal waiting.
  await a.desktop.allowFleet({ recipient: a.desktop.id });
  assert.equal((await session("block", { id: a.desktop.id }, a.claims)).status, 204);
  await assert.rejects(a.desktop.status(), { status: 401 });
  const { devices, routes } = await a.owner.status();
  assert.ok(devices.find(d => d.id === a.desktop.id).blocked);
  const waiting = routes.filter(r => r.device === a.desktop.id);
  assert.ok(waiting.length && waiting.every(r => r.pending));
  for (const { id } of waiting) await a.home.retire(id);
  assert.ok(!(await a.owner.status()).routes.some(r => r.device === a.desktop.id));

  // Before the conversion the first computer owns the consent, so blocking it ends the contact too.
  assert.equal((await session("block", { id: a.owner.id }, a.claims)).status, 204);
  assert.deepEqual([await seen(b), await linked(b)], [[], 0]);
});

// Computers and phones update later than Connect. b549295a is the last client that seals the vault under the old
// key, and Connect has to refuse that write.
// CONNECT_SRC=/path/to/connect node --test --test-name-pattern="phone key" test/fleet.test.mjs
test("phone key approves web and desktop devices, resets passphrase, notifies others, and stops when blocked", {
  skip: !process.env.CONNECT_SRC,
}, async t => {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  const enroll = async (name, options) => {
    const client = await Connect.begin(srv.origin, name, undefined, options);
    const response = await fetch(srv.origin + "/v1/identify", {
      method: "POST",
      body: JSON.stringify({ id: client.id }),
      headers: { Origin: srv.origin, Authorization: "Bearer " + srv.token(), "Content-Type": "application/json" },
    });
    assert.ok(response.ok);
    return client;
  };
  const first = await enroll("First");
  await first.start(null);
  const owner = await Connect.restore(first.credentials(), { originalOwner: true });
  const host = await enroll("Host", { operator: true, services: ["host"] });
  await owner.status();
  await owner.trustOperator(host.id);
  const phrase = "alpha bravo charlie delta echo foxtrot";
  await owner.createFleetVault(phrase, [{ id: host.id, name: "Host", services: ["host"] }], {}, "words");
  await owner.unlockFleet(phrase, undefined, { installed: true });
  const desktop = await owner.successor();
  await owner.adopt(desktop);
  owner.moveFleet(desktop);
  await desktop.finishHandOver();

  // Computers can never export the owner key.
  await assert.rejects(
    desktop.exportPhoneKey(phrase),
    { status: 403 },
  );

  // Enroll a phone, unlock with passphrase, approve mobile profile, and export phone key.
  const phoneRaw = await enroll("Kacper’s iPhone");
  const phone = await Connect.restore({ ...phoneRaw.credentials(), mobile: true });
  await phone.unlockFleet(phrase);
  await phone.allowFleet({ recipient: phone.id, mobile: true });
  const phoneKey = await phone.exportPhoneKey(phrase);
  await phone.setPhoneKeyStatus({ enabled: true, biometry: "face-id", salt: phoneKey.salt });

  // Desktop sees phoneKey on the phone in Connect status.
  const desktopStatus1 = await desktop.status(undefined, { overview: true });
  const phoneRow1 = desktopStatus1.devices.find(d => d.id === phone.id);
  assert.equal(phoneRow1?.phoneKey, "face-id");

  // 1) Phone scans and approves a new web browser without passphrase.
  const webRaw = await enroll("Firefox · macOS");
  const web = await Connect.restore({ ...webRaw.credentials(), web: true });
  const webReq = web.createPhoneAddRequest({ web: true });
  const parsedWeb = parsePhoneAddRequest(webReq.payload);
  assert.equal(parsedWeb?.id, web.id);
  assert.equal(parsedWeb?.kind, "web");

  const phoneSession = await Connect.restore(phone.credentials());
  await phoneSession.unlockFleetWithPhoneKey(phoneKey);
  await phoneSession.approveScannedDevice(parsedWeb);

  const webStatus = await web.status(undefined, { sessionManage: 1 });
  assert.equal(webStatus.status, "connected");
  assert.ok(webStatus.fleetBox?.box);
  const acceptedWeb = await web.acceptPhoneApproval(webStatus, webReq.nonce, { web: true });
  assert.equal(acceptedWeb.hosts.length, 1);
  assert.equal(acceptedWeb.hosts[0].id, host.id);

  // Desktop receives a device-added notice for the new web browser.
  const desktopStatus2 = await desktop.status(undefined, { overview: true });
  assert.ok(desktopStatus2.fleetEvents?.some(e => e.kind === "device-added" && e.deviceId === web.id && e.actorId === phone.id));

  // 2) Phone scans and approves a new desktop browser (receives outer vault key ONLY, never owner key).
  const newDesk = await enroll("MacBook Air");
  const profile = { credentials: newDesk.credentials(), local: { active: false, joinPending: true, items: {}, revision: 0, issued: {} } };
  let unlocks = 0, saved, remember = true;
  const browser = await desktopSync({
    protectLocal: value => { value.context ? unlocks++ : saved = value; return structuredClone(value); },
    AbortSignal, structuredClone, setTimeout: (fn, delay) => delay === 1500 && setImmediate(fn), system: "linux", same: isDeepStrictEqual,
    broker: async () => [], connectRoutes: async () => {}, usingConnect: () => false, allHosts: () => [], canSwitch: () => false,
    IOUtils: { async getChildren() { return []; }, async exists(file) { return file.includes("device"); }, async setPermissions() {},
      async readJSON() { return { value: profile }; }, async writeJSON() {}, async remove() {} },
  });
  const deskReq = browser.createPhoneAddRequest();
  const opening = browser.acceptPhoneApproval(deskReq.nonce, () => remember, new AbortController().signal);
  // The person turns automatic unlock off while the code is on the screen.
  remember = false;
  const parsedDesk = parsePhoneAddRequest(deskReq.payload);
  assert.equal(parsedDesk?.kind, "browser");
  await phoneSession.approveScannedDevice(parsedDesk);
  await opening;
  assert.equal(browser.connected, true);
  assert.equal(unlocks, 0);
  assert.equal(saved.local.autoUnlock, false);
  assert.equal(browser.fleet.hosts.map(h => h.id).join(), host.id);
  assert.equal(browser.phoneKeys.map(({ id, biometry }) => id + " " + biometry).join(), phone.id + " face-id");
  assert.equal((await newDesk.status()).fleetBox, undefined);
  // Desktop unlocked via phone cannot change passphrase without entering passphrase (no owner key).
  await assert.rejects(
    browser.changeFleetPassphrase("one two three four five six", "one two three four five six", "words"),
    { status: 403 },
  );

  // 3) Phone sets a new passphrase using its biometric key.
  const nextPhrase = "acid acorn acre acts afar affix";
  let nextPhoneKey;
  const changed = await phoneSession.changeFleetPassphrase(nextPhrase, nextPhrase, "words", undefined, {
    pending: (_change, key) => { nextPhoneKey = key; },
  });
  assert.equal(changed, "changed");
  assert.ok(nextPhoneKey?.salt && nextPhoneKey.salt !== phoneKey.salt);
  await phoneSession.setPhoneKeyStatus({ enabled: true, biometry: "face-id", salt: nextPhoneKey.salt });

  // Old phone key stops matching after passphrase change.
  const stalePhone = await Connect.restore(phone.credentials());
  await assert.rejects(stalePhone.unlockFleetWithPhoneKey(phoneKey), { code: "passphrase-changed" });
  // New phone key works.
  await stalePhone.unlockFleetWithPhoneKey(nextPhoneKey);

  // Desktop receives a passphrase-changed notice.
  const desktopStatus3 = await desktop.status(undefined, { overview: true });
  assert.ok(desktopStatus3.fleetEvents?.some(e => e.kind === "passphrase-changed" && e.actorId === phone.id));

  // 4) Blocking the phone in Fleet ends its phone key immediately.
  await desktop.unlockFleet(nextPhrase, undefined, { installed: true });
  await desktop.removeComputer(phone.id);
  const blockedPhone = await Connect.restore(phone.credentials());
  await assert.rejects(blockedPhone.unlockFleetWithPhoneKey(nextPhoneKey), { status: 401 });
  const desktopStatus4 = await desktop.status(undefined, { overview: true });
  assert.ok(!desktopStatus4.devices.some(d => d.id === phone.id && d.phoneKey));
});

// CONNECT_SRC=/path/to/connect node --test --test-name-pattern="older client cannot" test/fleet.test.mjs
test("an older client cannot destroy the vault after a passphrase change", { skip: !process.env.CONNECT_SRC }, async t => {
  const { start } = await import(pathToFileURL(join(process.env.CONNECT_SRC, "test/server.mjs")));
  const srv = await start(t);
  const dir = mkdtempSync(join(tmpdir(), "older-client-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "NostrekaConnect.mjs");
  writeFileSync(file, execFileSync("git", ["show", "b549295a:overlay/src/zen/urlbar/NostrekaConnect.sys.mjs"],
    { cwd: fileURLToPath(new URL("..", import.meta.url)) }));
  const { Connect: Older } = await import(pathToFileURL(file));
  const post = (path, token, body) => fetch(srv.origin + "/v1/" + path, { method: "POST", body: JSON.stringify(body),
    headers: { Origin: srv.origin, Authorization: "Bearer " + token, "Content-Type": "application/json" } });
  // With a Browser in Fleet the vault is written through /v1/browser instead of /v1/vault.
  for (const browser of [false, true]) {
    const sub = "person-" + browser;
    const enroll = async (Client, name, options) => {
      const client = await Client.begin(srv.origin, name, undefined, options);
      assert.ok((await post("identify", srv.token({ sub }), { id: client.id })).ok);
      return client;
    };
    const first = await enroll(Connect, "First");
    await first.start(null);
    const owner = await Connect.restore(first.credentials(), { originalOwner: true });
    const host = await enroll(Connect, "Host", { operator: true, services: ["host"] });
    await owner.status();
    await owner.trustOperator(host.id);
    const phrase = randomBytes(32).toString("base64url"), next = randomBytes(32).toString("base64url");
    await owner.createFleetVault(phrase, [{ id: host.id, name: "Host", services: ["host"] }]);
    if (browser) {
      const operator = await enroll(Connect, "Browser", { operator: true, services: ["browser"] });
      await owner.unlockFleet(phrase);
      await owner.addFleetHost({ id: operator.id, name: "Browser", services: ["browser"] });
    }
    const enter = async (Client, name) => {
      const client = await enroll(Client, name);
      await client.unlockFleet(phrase, undefined, { installed: true });
      await client.allowFleet({ recipient: client.id });
      return client;
    };
    const older = await enter(Older, "Older"), current = await enter(Connect, "Current");
    const rename = (client, name) => client.setFleetDevice(host.id, { name, kind: "host" });
    const opened = async passphrase => {
      const client = await enroll(Connect, "Fresh");
      try { return (await client.unlockFleet(passphrase)).devices[host.id].name; }
      finally { await client.cancel(); }
    };
    // Before the first change the older client works as always.
    await older.confirmFleet(phrase);
    await rename(older, "Before");
    await owner.unlockFleet(phrase, undefined, { installed: true });
    assert.equal((await owner.status()).browser.generation > 0, browser);
    assert.equal(await owner.changeFleetPassphrase(next, next, "own"), "changed");
    const web = await enroll(Older, "Older web");
    await web.unlockFleet(next);
    await web.allowFleet({ recipient: web.id, web: true });
    assert.ok(web.webProfile().hosts.some(h => h.id === host.id));
    await older.confirmFleet(next);
    await assert.rejects(rename(older, "Broken"), { status: 409 });
    assert.equal(await opened(next), "Before");
    await current.confirmFleet(next);
    await rename(current, "Current");
    assert.equal(await opened(next), "Current");
    await assert.rejects(opened(phrase), { status: 403 });
    // Opening Fleet again is enough for the older client to write.
    await older.unlockFleet(next, undefined, { installed: true });
    await rename(older, "Older");
    assert.equal(await opened(next), "Older");
  }
});

async function fleet(t, services = ["host"], peers = []) {
  const origin = "https://connect.example.org";
  const info = { fleet: 1, wire: 2, salt: origin, instance: "test" };
  const devices = [];
  const routes = [];
  info.browser = { version: 1, generation: 0 };
  let box, route;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    const auth = options.headers.Authorization;
    const here = devices.find(d => d.auth === auth);
    switch (new URL(url).pathname) {
      case "/v1/link": {
        const { publicKey, operator, services } = body;
        const id = createHash("sha256").update(publicKey).digest("base64url");
        devices.push({ auth, id, publicKey, operator, services, manager: !devices.length,
          pending: devices.length > 0, sidebar: false, approvedBy: devices[0]?.id });
        return Response.json({ id, expires: Date.now() + 60000 });
      }
      case "/v1/status":
        return Response.json({ ...info, status: here.pending ? "pending" : "connected",
          updates: here.manager || body.overview ? devices[0].updates : undefined, stun: devices[0].stun, stunOff: devices[0].stunOff,
          manager: here.manager, devices: devices.map(({ auth, updates, stun, stunOff, ...d }) => d),
          routes: routes.map(r => ({ ...r, issuer: devices[0].id, sender: devices[0].publicKey,
            box: r.host === here.id ? r.hostBox : r.deviceBox, mode: "control" })) });
      case "/v1/browser": {
        if (!here.manager || body.generation !== info.browser.generation ||
          body.previous !== createHash("sha256").update(box).digest("base64url")) {
          return new Response(null, { status: 409 });
        }
        const generation = ++info.browser.generation;
        for (const { host, device } of body.withdraw) {
          routes.find(r => !r.pending && r.host === host && r.device === device && r.service === "browser").pending = true;
        }
        for (const grant of body.grants) {
          const prior = routes.find(r => r.id === grant.id);
          if (prior) {
            assert.equal(prior.hostAuth, grant.hostAuth);
            assert.equal(prior.deviceAuth, grant.deviceAuth);
            Object.assign(prior, grant, { generation });
          } else routes.push({ ...grant, generation });
        }
        box = body.box ?? box;
        return Response.json({ generation });
      }
      case "/v1/stun":
        assert.ok(here.manager);
        Object.assign(here, body.enabled ? { stun: "stun:connect.example:3478", stunOff: undefined } : { stun: undefined, stunOff: true });
        break;
      case "/v1/vault":
        if (!body.box) return Response.json({ box });
        if (info.browser.generation && body.generation !== info.browser.generation) {
          return new Response(null, { status: 409 });
        }
        if (box && body.previous !== createHash("sha256").update(box).digest("base64url")) {
          return new Response(null, { status: 409 });
        }
        box = body.box;
        break;
      case "/v1/adopt":
        assert.ok(here.manager);
        here.vaulted = true;
      // An adopted computer is also approved.
      case "/v1/approve":
      case "/v1/grant": {
        const approve = !url.endsWith("/grant");
        const grants = approve ? body.routes ?? [] : [body];
        if (grants.some(g => ["storage", "tools"].includes(g.service) && routes.some(r =>
            r.host === g.host && r.device === g.device && r.service === g.service))) {
          return new Response(null, { status: 409 });
        }
        const current = approve ? -1 : routes.findIndex(r => r.service === "host" && body.service === "host" &&
          r.host === body.host && r.device === body.device);
        if (current >= 0) {
          if (info.keepsRoutes || routes[current].pending) return new Response(null, { status: 409 });
          routes.splice(current, 1);
        }
        for (const grant of grants.filter(r => r.service === "manage")) {
          const device = devices.find(d => d.id === grant.device);
          if (!here.manager || !device || device.operator ||
              (!!(device.session || body.session) !== (grant.sessionManage === 1)) || grant.tetRouteId ||
              !devices.some(d => d.id === grant.host && d.operator && d.services.some(s => s === "host" || s === "tet"))) {
            return new Response(null, { status: 403 });
          }
          if ([...routes, ...grants].some(r => r !== grant && r.service === grant.service &&
              r.host === grant.host && r.device === grant.device)) return new Response(null, { status: 409 });
        }
        if (approve) {
          assert.equal(body.temporary, undefined);
          Object.assign(devices.find(d => d.id === body.id), { pending: false, session: body.session });
        }
        route = grants[0];
        routes.push(...grants);
        break;
      }
      case "/v1/remove":
        if (body.id === here.id) assert.equal(options.keepalive, true);
        else assert.ok(!options.keepalive, "Gecko system modules reject keepalive");
        devices.splice(devices.findIndex(d => d.id === body.id), 1);
        break;
      case "/v1/cancel":
        assert.ok(!options.keepalive);
        break;
      case "/v1/revoke":
        assert.ok(here.manager);
        if (!routes.some(r => r.id === body.id)) return new Response(null, { status: 404 });
        routes.find(r => r.id === body.id).pending = true;
        break;
      default: assert.fail("Unexpected directory request");
    }
    return new Response(null, { status: 204 });
  });
  const first = await Connect.begin(origin, "Owner");
  const owner = await Connect.restore(first.credentials(), { originalOwner: true });
  const host = await Connect.begin(origin, "Host", undefined, { operator: true, services });
  await owner.trustOperator(host.id);
  const phrase = randomBytes(32).toString("base64url");
  const pins = [{ id: host.id, name: "One", services }];
  for (const offers of peers) {
    const { id } = await Connect.begin(origin, "Peer", undefined, { operator: true, services: offers });
    await owner.trustOperator(id);
    pins.push({ id, name: "Peer", services: offers });
  }
  await owner.createFleetVault(phrase, pins);
  function grant(side) {
    return { ...route, box: route[side + "Box"], issuer: owner.id, sender: owner.credentials().publicKey, mode: "control" };
  }
  return { origin, owner, host, phrase, devices, grant, pins, routes, info, get route() { return route; },
    get box() { return box; }, setBox(next) { box = next; } };
}

test("only a separated installed client signs a lost device block offline with a fresh phrase", async t => {
  const f = await fleet(t);
  const { origin, owner, host, phrase, devices } = f;
  const desktop = await Connect.begin(origin, "Desktop");
  await desktop.unlockFleet(phrase, undefined, { installed: true });
  await desktop.allowFleet({ recipient: desktop.id });
  assert.equal(desktop.offlinePhraseKind, undefined);
  await assert.rejects(desktop.openOfflineFleet(phrase), { status: 403 });
  devices[0].vaulted = true;
  await desktop.unlockFleet(phrase, undefined, { installed: true });
  const before = f.box;
  await desktop.setFleetDevice(host.id, { name: "Den", kind: "host" });
  assert.notEqual(f.box, before);
  assert.equal(desktop.credentials().offlineVault === f.box, true);
  assert.equal(host.credentials().offlineVault, undefined);
  const web = await Connect.begin(origin, "Web");
  await web.unlockFleet(phrase);
  assert.equal(web.credentials().offlineVault, undefined);
  const restored = await Connect.restore(desktop.credentials());
  f.setBox(before);
  await restored.cacheFleet({ vaultHash: createHash("sha256").update(before).digest("base64url") });
  assert.equal((await restored.openOfflineFleet(phrase)).devices[host.id].name, "Den");
  assert.equal(restored.credentials().pendingVault, undefined);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(url, origin + "/v1/owner-block");
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(JSON.parse(options.body).target, host.id);
    return new Response(null, { status: 204 });
  });
  await assert.rejects(restored.openOfflineFleet("wrong"), { status: 403 });
  const opened = await restored.openOfflineFleet(phrase);
  assert.equal(opened.devices[host.id].name, "Den");
  await assert.rejects(opened.sign(owner.id), { status: 403 });
  await assert.rejects(opened.sign(desktop.id), { status: 403 });
  const block = await opened.sign(host.id);
  const key = await crypto.subtle.importKey("raw", Buffer.from(block.publicKey, "base64url"),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.equal(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
    Buffer.from(block.signature, "base64url"),
    Buffer.from(JSON.stringify(["nostreka/owner-block/1", f.info.instance, owner.id, host.id]))), true);
  assert.equal(calls, 0);
  await restored.forwardBlock(block);
  assert.equal(calls, 1);
});

async function desktopSync(options) {
  const source = readFileSync(new URL("../overlay/src/zen/urlbar/NostrekaSync.sys.mjs", import.meta.url), "utf8");
  const sync = runInNewContext(source.slice(source.indexOf("export const statusTopic")).replaceAll("export const", "const") + "\nsync", {
    Connect, fleetHosts, AbortController, hasProtectedSidebar: () => false, checkSidebar() {}, collections: [], managed: false,
    PathUtils: { join: (_, name) => name }, Ci: {}, Cc: { "@mozilla.org/widget/useridleservice;1": { getService() {} } },
    Services: { appinfo: {}, io: {}, obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} } },
    canonicalJSON: JSON.stringify, localOperators: async () => [],
    readLocal: structuredClone, protectLocal: structuredClone, clearTimeout() {},
    ...options,
  });
  await sync.init({ addEventListener() {} });
  return sync;
}

test("the locked desktop persists the block before sending, then retries after restart", async t => {
  const { origin, phrase, devices, host } = await fleet(t);
  devices[0].vaulted = true;
  const desktop = await Connect.begin(origin, "Desktop");
  await desktop.unlockFleet(phrase, undefined, { installed: true });
  await desktop.allowFleet({ recipient: desktop.id });
  let profile = { credentials: desktop.credentials(), local: { active: true, paused: true, issued: {} } };
  let online = false, attempts = 0, tick;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (!url.endsWith("/owner-block")) throw new TypeError("no directory");
    attempts++;
    assert.equal(JSON.parse(options.body).target, host.id);
    return new Response(null, { status: online ? 204 : 503 });
  });
  async function restart() {
    return desktopSync({
      setTimeout(fn, delay) { if (!delay) tick = fn; },
      IOUtils: { async getChildren() { return []; }, async exists() { return true; }, async setPermissions() {},
        async readJSON(file) { return file.includes("device") ? { value: profile } : {}; },
        async writeJSON(file, { value }) { profile = value; } },
      async broker(method, { block }) {
        assert.equal(method, "ownerBlock");
        assert.equal(profile.local.blocks[0].block.signature === block.signature, true);
        return [host.id];
      },
    });
  }
  const first = await restart();
  assert.ok((await first.offlineDevices(phrase)).some(d => d.id === host.id));
  await first.blockDirectly(phrase, host.id);
  assert.equal(first.directBlocks[0].confirmed[0], host.id);
  await tick();
  assert.equal(attempts, 1);
  assert.equal(first.directBlocks[0].forwarded, false);
  online = true;
  const second = await restart();
  await tick();
  assert.equal(attempts, 2);
  assert.equal(second.directBlocks[0].forwarded, true);
  await restart();
  await tick();
  assert.equal(attempts, 2);
});

test("a device notice stays until the block goes through", async () => {
  const settings = readFileSync(new URL("../overlay/src/zen/migration/settings.js", import.meta.url), "utf8");
  const part = (from, to) => settings.slice(settings.indexOf(from), settings.indexOf(to, settings.indexOf(from)));
  const node = (tag, text) => ({ tag, text, children: [], append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; } });
  const root = node("section");
  let authorized = false, answer = "cancelled", removed = 0, dismissed = 0;
  const sync = {
    fleetEvents: [{ id: 1, kind: "device-added", deviceId: "lost", at: 0 }],
    devices: [{ id: "lost", canRemove: true }],
    async remove() {
      if (!authorized) throw Object.assign(new Error(), { code: "passphrase", status: 403 });
      removed++;
    },
    async dismissFleetEvent() { dismissed++; },
  };
  const { render, state } = runInNewContext("let busy, timer, error, done, pollError, polling, noticeKey;\n" +
    part("  async function confirmed(", "  function openTab(") + part("  function renderFleetNotices(", "  let remindedFleet") +
    "({ render: renderFleetNotices, state: () => ({ error }) })", {
    sync, get: () => root, element: node, t: text => text, locale: "en", messages: {}, message() {}, update() {}, poll() {},
    setBusy() {}, clearTimeout() {}, controller: new AbortController(),
    button: (label, action) => ({ label, action }),
    askPassphrase: async () => { authorized = answer === "confirmed"; return answer; },
  });
  render(null);
  const block = root.children[0].children.at(-1).children.find(b => b.label === "Block");
  block.action();
  await new Promise(setImmediate);
  assert.deepEqual([removed, dismissed], [0, 0]);
  answer = "confirmed";
  block.action();
  await new Promise(setImmediate);
  assert.deepEqual([removed, dismissed, state().error], [1, 1, ""]);
});

test("the emergency panel keeps same-name devices separate and hides names on lock", async () => {
  const settings = readFileSync(new URL("../overlay/src/zen/migration/settings.js", import.meta.url), "utf8");
  const source = settings.slice(settings.indexOf("  const directPhrase ="), settings.indexOf("  const pins = [];"));
  const nodes = new Map();
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, {
      children: [], append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      addEventListener(event, handler) { this[event] = handler; },
    });
    return nodes.get(id);
  }
  const input = { clear() { this.value = ""; }, show() {}, focus() {} };
  const lost = randomBytes(32).toString("base64url"), other = randomBytes(32).toString("base64url");
  let consent = false, target;
  const sync = { directBlocks: [],
    async offlineDevices() { return [other, lost].map(id => ({ id, name: "Laptop" })); },
    async blockDirectly(value, id) { target = id; },
  };
  const render = runInNewContext(source + "renderDirectBlock", {
    sync, get, deviceKinds: {}, passphraseField: () => input, t: en => en, line: (...parts) => parts,
    button: (_, click) => ({ click }), element: (_, value) => value, message() {}, update() {},
    window: { confirm: () => consent }, clearTimeout, setTimeout,
  });
  render("here");
  assert.equal(get("directBlock").hidden, true);
  sync.offlinePhraseKind = "own";
  render("here");
  const panel = get("directBlock");
  assert.equal(panel.hidden, false);
  panel.open = true;
  panel.toggle();
  input.value = "typed";
  await get("directList").click();
  const [a, b] = get("directTargets").children;
  assert.notEqual(a[0], b[0]);
  await a[1].click();
  assert.equal(target, undefined);
  consent = true;
  await b[1].click();
  assert.equal(target, lost);
  assert.equal(input.value, "");
  sync.directBlocks.push({ target, confirmed: [other], forwarded: false });
  render("here", { devices: { [lost]: { name: "Laptop" }, [other]: { name: "Den" } } });
  assert.match(get("directProgress").children[0], /Laptop.*Waiting for Connect.*Den/);
  render("here");
  assert.doesNotMatch(get("directProgress").children[0], /Laptop|Den/);
});

test("Fleet reads the manager’s rollout and STUN choice on the owner and another unlocked desktop", async t => {
  const { origin, owner, host, phrase, devices } = await fleet(t);
  const updates = { busy: true, holder: { id: host.id, build: 42, online: true }, builds: { [host.id]: 41 } };
  devices.find(d => d.id === owner.id).updates = updates;
  await owner.unlockFleet(phrase);
  await owner.status();
  assert.deepEqual(await owner.fleetStatus(), { updates, stun: undefined });
  const desktop = await Connect.begin(origin, "Desktop");
  assert.equal((await desktop.status()).updates, undefined);
  await desktop.unlockFleet(phrase, undefined, { installed: true });
  await desktop.allowFleet({ recipient: desktop.id });
  for (const stun of [false, true]) {
    await desktop.setStun(stun);
    await desktop.status();
    assert.deepEqual(await desktop.fleetStatus(), { updates, stun });
  }
  desktop.lock();
  assert.equal(await desktop.fleetStatus(), undefined);
});

// Gecko rejects keepalive before sending a non-sidebar removal or cancellation from a system module.
test("only tab departure uses keepalive when removing a device", async t => {
  const { owner, host, devices, origin } = await fleet(t);
  await owner.remove(host.id);
  assert.ok(!devices.some(d => d.id === host.id));
  const tab = await Connect.begin(origin, "Tab");
  await tab.cancel();
  await tab.leaveTab();
});

// A missing directory row must hide access without erasing a pin, and normalization must not restore a deleted pin.
test("an unlisted Fleet pin survives until explicitly removed from the vault", async t => {
  const { owner, host, phrase, devices } = await fleet(t);
  await owner.unlockFleet(phrase, undefined, { localOperators: async () => [host.id] });
  const operator = devices.pop();
  const fleetView = await owner.unlockFleet(phrase);
  assert.deepEqual(fleetView.hosts, []);
  assert.equal(fleetView.unlistedHosts[0].id, host.id);
  assert.equal(fleetView.devices[host.id].computer, owner.id);
  await owner.setFleetDevice(owner.id, { name: "Renamed", kind: "browser" });
  devices.push(operator);
  assert.equal((await owner.unlockFleet(phrase)).hosts[0].id, host.id);
  await owner.remove(host.id);
  assert.equal(await owner.removeFleetDevice(host.id), true);
  const reopened = await owner.unlockFleet(phrase);
  assert.deepEqual(reopened.hosts, []);
  assert.deepEqual(reopened.unlistedHosts, []);
  assert.ok(!Object.hasOwn(reopened.devices, host.id));
});

// Discovering both bindings must neither select another offline route nor accept unsafe or stale credentials.
test("local Fleet discovery checks the personal service and external Seszat independently", async t => {
  const { localOperator, localOperators } = await import("../build/seszat/client/local-route.mjs");
  const base = mkdtempSync(join(tmpdir(), "fleet-"));
  t.after(() => rmSync(base, { recursive: true }));
  const root = join(base, "ai"), operator = join(base, "host"), home = join(base, "seszat");
  symlinkSync(import.meta.dirname + "/..", root, "dir");
  const secrets = join(operator, "userdata/secrets");
  mkdirSync(secrets, { recursive: true });
  mkdirSync(join(home, "userdata"), { recursive: true });
  const save = (path, data) => writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  save(join(base, "hosting.json"), { operator, home, role: "agent", external: true, environmentId: "external" });
  const managerId = randomBytes(32).toString("base64url");
  function bind(file, environmentId, target) {
    const publicKey = randomBytes(65).toString("base64url");
    const origin = "https://connect.example.org";
    writeFileSync(join(target ?? operator, "userdata/environment-id"), environmentId);
    save(join(secrets, file), { managerId, environmentId, home: target,
      credentials: { publicKey, origin, pinnedOrigin: origin, instance: "test", salt: origin } });
    return createHash("sha256").update(publicKey).digest("base64url");
  }
  const personal = bind("connect.json", "personal");
  const external = bind("seszat.json", "external", home);
  assert.deepEqual(await localOperators(root, operator), [personal, external]);
  assert.equal(await localOperator(root), external);
  chmodSync(join(secrets, "connect.json"), 0o644);
  assert.deepEqual(await localOperators(root, operator), [external]);
  writeFileSync(join(home, "userdata/environment-id"), "other");
  assert.deepEqual(await localOperators(root, operator), []);
});

// A paired service-run host must use its verified route for per-turn tabs without replacing the personal shell.
test("personal Fleet tabs work in either startup order and stop on local revocation", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { localOperator } = await import("../build/seszat/client/local-route.mjs");
  const { connectedServices } = await import("../build/seszat/client/routes.mjs");
  const { connections } = await import("../build/seszat/client/hosts.mjs");
  const base = mkdtempSync(join(tmpdir(), "fleet-tabs-"));
  t.after(() => rmSync(base, { recursive: true }));
  const root = join(base, "ai"), home = join(base, "host"), environmentId = "personal";
  symlinkSync(import.meta.dirname + "/..", root, "dir");
  mkdirSync(join(home, "userdata/secrets"), { recursive: true });
  const save = (path, data) => writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  const file = join(home, "userdata/secrets/connect.json");
  const managerId = randomBytes(32).toString("base64url"), publicKey = randomBytes(65).toString("base64url");
  const origin = "https://connect.example.org", url = "http://127.0.0.1:9292";
  save(join(base, "hosting.json"), { operator: home, home, role: "agent", port: 9292, environmentId });
  save(join(home, "userdata/server-runtime.json"), { origin: url, ownerId: "service" });
  save(file, { managerId, environmentId, credentials: { publicKey, origin, pinnedOrigin: origin, instance: "test", salt: origin } });
  const host = createHash("sha256").update(publicKey).digest("base64url");
  assert.equal(await localOperator(root), host);
  const profile = { id: "route", host, owner: managerId, device: randomBytes(32).toString("base64url"), origin, instance: "test" };
  using db = new DatabaseSync(file + ".fleet.sqlite");
  db.exec("CREATE TABLE routes(id, operator, retired); CREATE TABLE blocked(id)");
  db.prepare("INSERT INTO routes VALUES (?, ?, 0)").run(profile.id, host);
  for (const localFirst of [true, false]) {
    const events = [];
    let direct = 0;
    const pool = connections({ emit(type, frame) { if (type === "localBrowser") events.push(frame); }, changed() {},
      openHost(spec, ready) {
        const client = { threads: { listArchived: async () => ({ threads: [] }) }, async *stream() { direct++; },
          async *subscribeConfig() {}, async *subscribe() { yield { kind: "snapshot", snapshot: {
            snapshotSequence: 1, projects: [], threads: [{ id: "work", activeRunId: "run" }], archivedThreads: [] } }; } };
        const shell = { ...spec, client, ready: true, close() {}, config: { environment: { capabilities: { browserTabs: true } } } };
        queueMicrotask(() => ready(shell));
        return shell;
      },
    });
    const connect = connectedServices(pool, {}, () => false, () => {});
    const refresh = () => connect([], null, null, null, profile, root, home);
    t.after(() => pool.detach(environmentId));
    if (!localFirst) await refresh();
    pool.register({ environmentId, url, personalHome: home, browserProof: "launcher", personal: true });
    const shell = pool.hosts.get(environmentId);
    await new Promise(resolve => setImmediate(resolve));
    await refresh();
    assert.equal(events.at(-1).browserRouteId, profile.id);
    assert.equal(shell.peerStatus, "update");
    assert.equal(pool.hosts.get(environmentId), shell);
    // This computer has its Fleet name too.
    pool.setNames({ [profile.id]: "Hephaistos" });
    assert.equal(shell.name, "Hephaistos");
    const input = { threadId: "work", runId: "run", access: "control", routeId: profile.id };
    assert.throws(() => shell.tabs.prepare({ ...input, runId: "old" }));
    // An unreadable registry must suspend the opening immediately without starting a launcher stream.
    const before = direct;
    db.exec("BEGIN EXCLUSIVE");
    await refresh();
    db.exec("ROLLBACK");
    assert.equal(direct, before);
    assert.equal(events.at(-1).stale, true);
    assert.equal(shell.tabs, undefined);
    assert.equal(shell.peerStatus, undefined);
    await refresh();
    const tabs = shell.tabs;
    assert.equal(tabs.prepare(input).routeId, profile.id);
    // An older server would silently treat the automatic choice as an explicit grant.
    const standing = { claimedAt: 123 };
    assert.throws(() => tabs.prepare({ ...input, standing }));
    shell.config.environment.capabilities.standingBrowserTabs = true;
    assert.throws(() => tabs.prepare({ ...input, standing, personalTab: true }));
    assert.throws(() => tabs.prepare({ ...input, standing: { claimedAt: -1 } }));
    assert.equal(tabs.prepare({ ...input, standing }).routeId, profile.id);
    db.exec("UPDATE routes SET retired=1");
    await refresh();
    assert.equal(events.at(-1).stale, true);
    assert.throws(() => tabs.prepare(input));
    assert.equal(shell.tabs, undefined);
    assert.equal(shell.ready, true);
    await refresh();
    assert.equal(shell.tabs, undefined);
    await connect([]);
    db.exec("UPDATE routes SET retired=0");
  }
});

// The household label must survive a rename and remembered unlock without leaking into the directory or changing access.
test("household sharing is private computer metadata", async t => {
  const { owner, host, phrase } = await fleet(t);
  let remembered;
  const { devices } = await owner.unlockFleet(phrase, undefined, { remember: key => { remembered = key; } });
  const meta = devices[host.id];
  const before = await owner.status();
  await owner.setFleetDevice(host.id, { ...meta, household: true });
  await owner.setFleetDevice(host.id, { name: "Shared", kind: "host" });
  owner.lock();
  const status = await owner.status();
  assert.ok(status.devices.every(d => !("household" in d)));
  assert.deepEqual(status.routes, before.routes);
  const restored = await owner.unlockFleet(undefined, undefined, { remembered });
  assert.equal(restored.devices[host.id].household, true);
  await owner.confirmFleet(phrase);
  await owner.setFleetDevice(host.id, { ...restored.devices[host.id], household: false });
  assert.equal(owner.fleetDevices[host.id].household, undefined);
});

// Only locally verified pins may share a browser's encrypted group, including after rename and remembered unlock.
test("computer grouping survives vault writes without enrolling or granting access", async t => {
  const setup = await fleet(t);
  const { owner, host, origin, phrase } = setup;
  const remote = await Connect.begin(origin, "Remote", undefined, { operator: true, services: ["host"] });
  await owner.unlockFleet(phrase);
  await owner.addFleetHost({ id: remote.id, name: "Remote", services: ["host"] });
  const unknown = randomBytes(32).toString("base64url");
  const localOperators = async () => [host.id, unknown];
  let remembered;
  const { devices } = await owner.unlockFleet(phrase, undefined, { localOperators, remember: key => { remembered = key; } });
  assert.equal(devices[host.id].computer, owner.id);
  assert.equal(devices[remote.id].computer, undefined);
  assert.equal(devices[unknown], undefined);
  await owner.setFleetDevice(host.id, { name: "Renamed", kind: "host" });
  const box = setup.box;
  owner.lock();
  assert.equal(owner.fleetDevices, null);
  assert.ok((await owner.status()).devices.every(d => !d.computer));
  const restored = await owner.unlockFleet(undefined, undefined, { remembered, localOperators });
  assert.equal(restored.devices[host.id].computer, owner.id);
  assert.equal(setup.box, box);
  const detached = await owner.unlockFleet(phrase, undefined, { localOperators: async () => [] });
  assert.equal(detached.devices[host.id].computer, undefined);
  const beforeLock = setup.box;
  await assert.rejects(owner.unlockFleet(phrase, undefined, { localOperators: async () => {
    owner.lock();
    return [host.id];
  } }), { status: 403 });
  assert.equal(setup.box, beforeLock);
  assert.equal(setup.route, undefined);
});

// Offline start must restore only this browser's host selection, without unlocking the manager vault.
test("native host access reopens without Connect by key or passphrase", async t => {
  const { owner, host, phrase } = await fleet(t);
  let remembered;
  await owner.unlockFleet(phrase, undefined, { remember: value => { remembered = value; } });
  const selection = { id: "route", host: host.id, device: owner.id };
  const record = await owner.sealLocalGrant(selection);
  const restored = await Connect.restore(owner.credentials());
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network request"));
  assert.deepEqual(await restored.openLocalGrant(record, { remembered }), selection);
  assert.deepEqual(await restored.openLocalGrant(record, { passphrase: phrase }), selection);
  await assert.rejects(restored.openLocalGrant(record, { passphrase: phrase + "!" }));
  await assert.rejects(restored.openLocalGrant(record, { remembered: { ...remembered, recipient: host.id } }));
  assert.equal(restored.unlocked, false);
  assert.equal(restored.canManageProviders, false);
});

// Automatic unlock cannot add access, so a new host must reach the owner's other computers at once and keep their route IDs.
test("a new host reaches other desktops while resuming a session keeps its original hosts", async t => {
  const { origin, owner, host, phrase, devices } = await fleet(t, ["host", "tet", "tools"]);
  const browser = await Connect.begin(origin, "Safari · iPhone");
  await browser.unlockFleet(phrase);
  await browser.allowFleet({ recipient: browser.id, web: true });
  const profile = browser.webProfile();
  const desktop = await Connect.begin(origin, "Desktop");
  let remembered;
  const opened = await desktop.unlockFleet(phrase, undefined, { installed: true, remember: key => { remembered = key; } });
  assert.deepEqual(opened.devices[browser.id], { name: "Safari · iPhone", kind: "browser", browserAccess: true });
  const first = await desktop.routes(await desktop.allowFleet({ recipient: desktop.id }));
  assert.deepEqual(first.map(r => r.service), ["host", "tet", "manage"]);
  assert.equal(devices.find(d => d.id === desktop.id).session, undefined);
  await owner.unlockFleet(phrase);
  const work = await Connect.begin(origin, "Work", undefined, { operator: true, services: ["host", "storage"] });
  await owner.addFleetHost({ id: work.id, name: "Work", services: ["host", "storage"] });
  await owner.grantComputers(work.id);
  const stale = await Connect.begin(origin, "Gone", undefined, { operator: true, services: ["storage"] });
  await owner.addFleetHost({ id: stale.id, name: "Gone", services: ["storage"] });
  devices.splice(devices.findIndex(d => d.id === stale.id), 1);
  const fake = await Connect.begin(origin, "Other", undefined, { operator: true, services: ["host"] });
  devices.find(d => d.id === fake.id).pending = false;
  const resumed = await Connect.restore(profile.credentials);
  assert.deepEqual((await resumed.routes(await resumed.resumeWeb(profile.hosts))).map(r => r.host), [host.id, host.id]);
  const restored = await Connect.restore(desktop.credentials());
  await restored.status();
  await restored.unlockFleet(undefined, undefined, { remembered });
  await assert.rejects(restored.allowFleet({ recipient: desktop.id }), { code: "passphrase" });
  const all = await restored.routes(await restored.status());
  assert.deepEqual(all.map(r => [r.host, r.service]), [
    [host.id, "host"], [host.id, "tet"], [host.id, "manage"],
    [work.id, "host"], [work.id, "storage"], [work.id, "manage"],
  ]);
  assert.deepEqual(all.slice(0, 3).map(r => r.id), first.map(r => r.id));
  const fresh = await Connect.begin(origin, "Chrome · Android");
  await fresh.unlockFleet(phrase);
  await fresh.allowFleet({ recipient: fresh.id, web: true });
  assert.deepEqual(fresh.webProfile().hosts.map(h => h.id), [host.id, work.id]);
});

// The directory cannot decide which of two pinned Tet hosts is the owner's home.
test("owner content grants follow only the confirmed Tet home when several hosts offer Tet", async t => {
  const { owner, phrase, pins: [first, second] } = await fleet(t, ["host", "tet"], [["tet"]]);
  await owner.unlockFleet(phrase);
  const enroll = async () => (await owner.routes(await owner.allowFleet({ recipient: owner.id })))
    .filter(r => r.service !== "manage").map(r => [r.host, r.service]);
  assert.deepEqual(await enroll(), [[first.id, "host"]]);
  await owner.saveFleetRoles({ home: second.id, agents: [] });
  assert.deepEqual(await enroll(), [[first.id, "host"], [second.id, "tet"]]);
});

// A stale Tet pin missing from Connect must not cost new devices their Tet grant before roles are confirmed.
test("an unlisted Tet pin leaves the remaining Tet home unambiguous", async t => {
  const { origin, phrase, devices, pins: [home, stale] } = await fleet(t, ["host", "tet"], [["tet"]]);
  devices.splice(devices.findIndex(d => d.id === stale.id), 1);
  const phone = await Connect.begin(origin, "Phone");
  await phone.unlockFleet(phrase);
  await phone.allowFleet({ recipient: phone.id, mobile: true });
  assert.deepEqual(phone.mobileProfile().hosts, [{ id: home.id, name: "One", services: ["host", "tet"] }]);
});

// An orphan pin must not lead to an empty approval or an entry in the encrypted device list.
test("enrollment waits for a verified content host in the roster", async t => {
  const setup = await fleet(t);
  const { origin, host, phrase, devices, box } = setup;
  devices.splice(devices.findIndex(d => d.id === host.id), 1);
  const tab = await Connect.begin(origin, "Firefox · Linux");
  await tab.unlockFleet(phrase);
  await assert.rejects(tab.allowFleet({ recipient: tab.id, web: true }), { code: "no-fleet-host" });
  assert.equal((await tab.status()).status, "pending");
  assert.equal(setup.box, box);
});

// Neither a saved tab nor a directory refresh may acquire a new management grant or extend the sign-in deadline.
test("web unlock pins management to this recipient and answers challenges only until the original deadline", async t => {
  const { origin, host, owner, phrase, info } = await fleet(t);
  const client = await Connect.begin(origin, "Web");
  await client.unlockFleet(phrase);
  await client.allowFleet({ recipient: client.id, web: true });
  const legacy = client.webProfile();
  assert.ok(!legacy.hosts[0].manage);
  info.sessionManage = 1;
  const signal = new AbortController().signal;
  const started = Date.now();
  const grants = await client.confirmWeb(phrase, signal);
  const grant = grants.find(r => r.service === "manage");
  assert.ok(grant.web && grant.session && grant.sessionManage === 1 && grant.host === host.id);
  const challenge = crypto.randomUUID();
  const proof = await client.managementProof(grant, challenge);
  const { until } = await host.unwrap({ sender: owner.credentials().publicKey, box: proof },
    `fleet/1/critical/${grant.id}/${host.id}/${client.id}/manage/${challenge}`);
  assert.ok(until >= started + 1800000 && until <= Date.now() + 1800000);
  const saved = client.webProfile();
  assert.ok(saved.credentials.publicKey === legacy.credentials.publicKey && saved.hosts[0].manage === grant.id);
  assert.ok(!JSON.stringify(saved).includes(owner.credentials().privateKey));
  const previous = await Connect.restore(legacy.credentials);
  const status = await previous.resumeWeb(legacy.hosts);
  assert.deepEqual((await previous.routes(status)).map(r => r.service), ["host"]);
  const restored = await Connect.restore(saved.credentials);
  await restored.resumeWeb(saved.hosts);
  assert.ok((await restored.routes(status)).some(r => r.id === grant.id));
  await assert.rejects(restored.managementProof(grant, challenge), { code: "passphrase" });
  await owner.unlockFleet(phrase);
  const second = await Connect.begin(origin, "Second", undefined, { operator: true, services: ["host"] });
  await owner.addFleetHost({ id: second.id, name: "Second", services: ["host"] });
  const refreshed = await previous.confirmWeb(phrase, signal);
  assert.ok(refreshed.some(r => r.host === second.id && r.service === "manage"));
  const stale = await restored.routes(await restored.status(signal, { sessionManage: 1 }));
  assert.ok(stale.length === 2 && stale.every(r => r.host === host.id));
  previous.lock();
  await assert.rejects(restored.confirmWeb("wrong", signal));
  assert.ok(restored.unlocked && !restored.authorized);
  t.mock.method(Date, "now", () => until);
  await assert.rejects(client.managementProof(grant, challenge), { code: "passphrase" });
  assert.ok((await client.routes(status)).some(r => r.id === grant.id));
  client.lock();
  assert.deepEqual(await client.routes(status), []);
});

// A relay must not relabel an owner-sealed session as a desktop grant, swap recipients or supply the web flag.
test("the operator authenticates the session management envelope separately from desktop grants", async t => {
  const { owner, host, devices, phrase } = await fleet(t);
  await owner.unlockFleet(phrase);
  await owner.allowFleet({ recipient: owner.id, manage: host.id });
  const status = await host.status(undefined, { sessionManage: 1 });
  const read = row => host.routes({ ...status, routes: [row] }, owner.id);
  const desktop = status.routes.find(r => r.service === "manage");
  assert.equal((await read(desktop))[0].sessionManager, undefined);
  await assert.rejects(read({ ...desktop, sessionManage: 1 }));
  const random = () => randomBytes(32).toString("base64url");
  const id = random(), device = random();
  const purpose = `fleet/1/session-manage/${id}/${host.id}/${device}/manage/host`;
  const wrap = web => owner.wrap(devices.find(d => d.id === host.id), purpose, { secret: random(), token: random(), web });
  for (const web of [true, false]) {
    const row = { ...desktop, device, id, sessionManage: 1, box: await wrap(web) };
    const [grant] = await read(row);
    assert.ok(grant.sessionManager === owner.credentials().publicKey && grant.web === web);
    await assert.rejects(read({ ...row, sessionManage: undefined }));
    await assert.rejects(read({ ...row, device: random() }));
    await assert.rejects(read({ ...row, web: !web }));
    await assert.rejects(read({ ...row, box: await wrap(undefined) }));
  }
});

// Desktop unlock must restore provider and update controls without granting management to web sessions or storage-only hosts.
test("Fleet unlock grants management once per eligible operator on an approved desktop", async t => {
  const { owner, origin, phrase, pins: [host, tet] } = await fleet(t, ["host"], [["tet"], ["storage"]]);
  const management = async (client, options = {}) => {
    await client.unlockFleet(phrase);
    const status = await client.allowFleet({ recipient: client.id, ...options });
    return status.routes.filter(r => r.device === client.id && r.service === "manage");
  };
  const first = await management(owner);
  assert.deepEqual(first.map(r => r.host), [host.id, tet.id]);
  assert.deepEqual((await management(owner)).map(r => r.id), first.map(r => r.id));
  assert.deepEqual(await management(await Connect.begin(origin, "Web"), { web: true }), []);
});

// A locked, web or mobile client must not inherit management from conversation access.
test("only an unlocked native Fleet manager can grant and use provider management", async t => {
  const { owner, host, phrase, origin } = await fleet(t, ["tet"]);
  const grant = (options = {}) => owner.allowFleet({ recipient: owner.id, manage: host.id, ...options });
  await assert.rejects(grant(), { status: 403 });
  await owner.unlockFleet(phrase);
  for (const options of [{ web: true }, { mobile: true }, { expires: Date.now() + 10000 }, { tetRouteId: "other" }]) {
    await assert.rejects(grant(options), { status: 403 });
  }
  const web = await Connect.restore({ ...(await Connect.begin(origin, "Web")).credentials(), web: true });
  await web.unlockFleet(phrase);
  await assert.rejects(web.allowFleet({ recipient: web.id, manage: host.id }), { status: 403 });
  const storage = await Connect.begin(origin, "Files", undefined, { operator: true, services: ["storage"] });
  await owner.addFleetHost({ id: storage.id, name: "Files", services: ["storage"] });
  await assert.rejects(grant({ manage: storage.id }), { status: 403 });
  await grant();
  const granted = await grant();
  const [tet, manage, files] = await owner.routes(granted);
  const served = await host.routes(await host.status(), owner.id);
  assert.equal(manage.service, "manage");
  assert.notEqual(manage.id, tet.id);
  assert.ok(manage.secret !== tet.secret && served[1].secret === manage.secret);
  owner.lock();
  assert.deepEqual(await owner.routes(granted), []);
  await owner.unlockFleet(phrase);
  await owner.revokeAccess(manage.id);
  assert.deepEqual((await owner.routes(await owner.status())).map(r => r.id), [tet.id, files.id]);
});

// A directory that controls all responses must not substitute a recipient, scope, host or issuer.
test("only the chosen local key can receive a Fleet grant for the verified host", async t => {
  const setup = await fleet(t);
  const { origin, owner, host, phrase } = setup;
  const tab = await Connect.begin(origin, "Tab");
  const other = await Connect.begin(origin, "Other");
  const allow = recipient => tab.allowFleet({ recipient, web: true });
  await assert.rejects(allow(tab.id));
  await assert.rejects(tab.unlockFleet(phrase + "!"));
  await tab.unlockFleet(phrase);
  await assert.rejects(allow(other.id));
  const recipient = setup.devices.find(d => d.id === tab.id);
  recipient.publicKey = other.credentials().publicKey;
  await assert.rejects(allow(tab.id));
  assert.equal(setup.route, undefined);
  recipient.publicKey = tab.credentials().publicKey;
  setup.devices.find(d => d.id === host.id).services.push("tet");
  const status = await allow(tab.id);
  assert.deepEqual(status.routes.map(r => r.service), ["host"]);
  assert.equal(recipient.session, true);
  const offered = setup.grant("device");
  const [accepted] = await tab.routes({ ...status, routes: [offered] });
  const directory = await host.status();
  const open = changes => host.routes({ ...directory, routes: [{ ...setup.grant("host"), ...changes }] }, owner.id);
  const [served] = await open({});
  assert.ok(served.secret === accepted.secret && served.expires === undefined && accepted.expires === undefined);
  await assert.rejects(open({ device: other.id }));
  await assert.rejects(open({ service: "tet" }));
  await assert.rejects(open({ sender: other.credentials().publicKey, issuer: other.id }));
  // Catches older Connect clients crashing when the owner issues a valid route for a newer service.
  const futureRoute = { ...setup.grant("host"), id: "m".repeat(43), service: "future-service" };
  const [keptWithFuture] = await host.routes({ ...directory, routes: [setup.grant("host"), futureRoute] }, owner.id);
  assert.equal(keptWithFuture.id, served.id);
  await assert.rejects(host.routes({ ...directory, routes: [{ ...futureRoute, issuer: other.id }] }, owner.id), { status: 403 });
  await assert.rejects(tab.routes({ ...status, routes: [{ ...offered, host: other.id }] }));
  tab.lock();
  assert.deepEqual(await tab.routes({ ...status, routes: [offered] }), []);

  // Reopening a remembered browser must restore only its saved routes, never the owner's authority.
  await other.unlockFleet(phrase);
  const state = await other.allowFleet({ recipient: other.id, web: true });
  const profile = other.webProfile();
  other.lock();
  const reopened = await Connect.restore(profile.credentials);
  await reopened.resumeWeb(profile.hosts);
  const grant = setup.grant("device");
  const [restored] = await reopened.routes({ ...state, routes: [grant] });
  assert.ok(restored.web && restored.device === other.id && restored.expires === undefined);
  await assert.rejects(reopened.allowFleet({ recipient: other.id, sidebar: true }), { status: 403 });
  await assert.rejects(reopened.routes({ ...state, routes: [{ ...grant, service: "tet" }] }), { status: 403 });
});

// Reopening a phone must not recover manager or sidebar authority, or make a web grant native.
test("a mobile recipient retains all native content services, while web rejects a remote hello", async t => {
  const { serveDevice } = await import("../build/seszat/web/channel.mjs");
  const { origin, owner, host, phrase, devices, grant } = await fleet(t, ["host", "tet"]);
  const phone = await Connect.begin(origin, "Phone");
  const own = phone.credentials();
  const selection = { recipient: phone.id, mobile: true };
  const denied = { status: 403 };
  await phone.unlockFleet(phrase, undefined, { remember() {} });
  await assert.rejects(phone.allowFleet(selection), denied);
  await phone.unlockFleet(phrase);
  await assert.rejects(phone.allowFleet({ ...selection, sidebar: true }), denied);
  await assert.rejects(phone.allowFleet({ ...selection, web: true }), denied);
  await assert.rejects(phone.allowFleet({ ...selection, manage: host.id }), denied);
  await phone.allowFleet(selection);
  assert.equal(devices.find(d => d.id === phone.id).session, true);
  const profile = phone.mobileProfile();
  assert.deepEqual(profile.credentials, { ...own, owner: owner.id, sealed: true, mobile: true, vaultRevision: 2 });
  assert.deepEqual(profile.hosts, [{ id: host.id, name: "One", services: ["host", "tet"] }]);
  assert.equal(phone.canManageFleet, true);
  assert.deepEqual(await phone.inspectFleetHost(host.id), { id: host.id, services: ["host", "tet"], pending: false });
  assert.throws(() => phone.webProfile(), denied);
  phone.lock();
  const reopened = await Connect.restore(profile.credentials);
  await assert.rejects(reopened.resumeWeb(profile.hosts), denied);
  await assert.rejects(reopened.unlockFleet(phrase, undefined, { installed: true }), denied);
  await assert.rejects(reopened.unlockFleet(phrase, undefined, { remember() {} }), denied);
  const deny = instance => fetch.mock.mockImplementationOnce(async () =>
    Response.json({ code: "revoked", instance }, { status: 401 }));
  deny("other");
  await assert.rejects(reopened.resumeMobile(profile.hosts), { status: 401, code: "unauthorized" });
  const state = await reopened.resumeMobile(profile.hosts);
  await assert.rejects(reopened.inspectFleetHost(host.id), denied);
  await assert.rejects(reopened.allowFleet({ recipient: phone.id, sidebar: true }), denied);
  const [received] = await reopened.routes({ ...state, routes: [grant("device")] });
  const served = async () => (await host.routes({ ...await host.status(), routes: [grant("host")] }, owner.id))[0];
  const native = await served();
  assert.ok(!native.web && native.secret === received.secret);
  assert.equal(received.session, true);
  assert.equal(native.session, undefined);
  function hello(route) {
    let result;
    const channel = { async send(data) { result = data; }, close() { result = "closed"; } };
    serveDevice(channel, route.device, { web: route.web, host: { name: "One", environmentId: "one",
      url: "https://example.invalid", auth: { type: "bearer", token: "local" } } }, () => true);
    channel.onmessage({ id: 1, hello: true });
    return result;
  }
  assert.equal(hello(native).host.environmentId, "one");
  const tab = await Connect.begin(origin, "Tab");
  await tab.unlockFleet(phrase);
  await tab.allowFleet({ recipient: tab.id, web: true });
  assert.equal(hello(await served()), "closed");
  devices.find(d => d.id === phone.id).manager = true;
  await assert.rejects(reopened.resumeMobile(profile.hosts), denied);
  deny("test");
  await assert.rejects(reopened.resumeMobile(profile.hosts), { status: 401, code: "blocked" });
});

// Catches regressions where Connect.syncGuidance rejects operator-to-operator sync routes in #route.
test("syncGuidance mints an operator-to-operator sync route decrypted by both Tet home and work host", async t => {
  const { origin, owner, host: homeOp, phrase, grant } = await fleet(t, ["host", "tet"]);
  const workOp = await Connect.begin(origin, "Worker", undefined, { operator: true, services: ["host", "tools"] });
  await owner.unlockFleet(phrase);
  await owner.addFleetHost({ id: workOp.id, name: "Worker", services: ["host", "tools"] });
  await owner.saveFleetRoles({ home: homeOp.id, agents: [workOp.id] });
  await owner.reconcileFleetRoles();
  const routeId = await owner.syncGuidance({
    host: homeOp.id,
    recipient: workOp.id,
    guidance: { access: "sync", homeEnvironmentId: "home-env", spaceId: "personal", environmentId: "work-env", cache: true },
  });
  const [homeRoute] = await homeOp.routes({ ...await homeOp.status(), routes: [grant("host")] }, owner.id);
  const [workRoute] = await workOp.routes({ ...await workOp.status(), routes: [grant("device")] }, owner.id);
  assert.equal(homeRoute.id, routeId);
  assert.equal(workRoute.id, routeId);
  assert.equal(homeRoute.guidance.access, "sync");
  assert.equal(workRoute.guidance.access, "sync");
  assert.equal(workRoute.guidance.cache, true);
});

// Catches regressions where Connect.importGuidance rejects operator-to-operator import routes or drops sourceId.
test("importGuidance mints a source-scoped operator-to-operator route decrypted by both Tet home and work host", async t => {
  const { origin, owner, host: homeOp, phrase, grant } = await fleet(t, ["host", "tet"]);
  const workOp = await Connect.begin(origin, "Worker", undefined, { operator: true, services: ["host", "tools"] });
  await owner.unlockFleet(phrase);
  await owner.addFleetHost({ id: workOp.id, name: "Worker", services: ["host", "tools"] });
  await owner.saveFleetRoles({ home: homeOp.id, agents: [workOp.id] });
  await owner.reconcileFleetRoles();
  const routeId = await owner.importGuidance({
    host: homeOp.id,
    recipient: workOp.id,
    guidance: { access: "import", homeEnvironmentId: "home-env", spaceId: "personal", environmentId: "work-env", sourceId: "repo-src-1" },
  });
  const [homeRoute] = await homeOp.routes({ ...await homeOp.status(), routes: [grant("host")] }, owner.id);
  const [workRoute] = await workOp.routes({ ...await workOp.status(), routes: [grant("device")] }, owner.id);
  assert.equal(homeRoute.id, routeId);
  assert.equal(workRoute.id, routeId);
  assert.equal(homeRoute.guidance.access, "import");
  assert.equal(workRoute.guidance.access, "import");
  assert.equal(homeRoute.guidance.sourceId, "repo-src-1");
  assert.equal(workRoute.guidance.sourceId, "repo-src-1");
});

// A stale unlock or an unmarked web profile must never gain Browser rights after a withdrawal.
test("Browser access is pinned to installed peers and moves new tabs without rotating the channel", async t => {
  const { owner, origin, phrase, host, routes } = await fleet(t, ["host", "tools"]);
  const stale = await Connect.restore(owner.credentials());
  const old = await Connect.begin(origin, "Web");
  await old.unlockFleet(phrase);
  await old.allowFleet({ recipient: old.id });
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.allowFleet({ recipient: owner.id });
  const add = async name => {
    const operator = await Connect.begin(origin, name, undefined, { operator: true, services: ["browser"] });
    await owner.addFleetHost({ id: operator.id, services: ["browser"], name });
    return operator;
  };
  const first = await add("A"), second = await add("B");
  const browserRoutes = async client => (await client.routes(await client.status(), client === owner ? undefined : owner.id))
    .filter(r => r.service === "browser");
  const ownerRoutes = await browserRoutes(owner);
  assert.equal(ownerRoutes[0].browser.scope, "owner");
  const [a, b] = await browserRoutes(host);
  assert.deepEqual([a.browser.placement, b.browser.placement], ["open", "existing-only"]);
  assert.equal(a.browser.scope, "executor");
  assert.equal(routes.filter(r => r.service === "browser" && r.device === old.id).length, 0);
  await stale.unlockFleet(phrase, undefined, { installed: true });
  await owner.saveBrowserAccess({ primary: second.id });
  assert.deepEqual((await browserRoutes(owner)).map(r => r.browser), ownerRoutes.map(r => r.browser));
  const [before, after] = await browserRoutes(host);
  assert.equal(before.id, a.id);
  assert.equal(before.secret, a.secret);
  assert.deepEqual([before.browser.placement, after.browser.placement], ["existing-only", "open"]);
  assert.deepEqual((await browserRoutes(first)).find(r => r.id === a.id).browser, before.browser);
  await owner.saveBrowserAccess({ peer: host.id, enabled: false });
  await assert.rejects(stale.saveBrowserAccess({ peer: host.id, enabled: true }), { status: 409 });
  await owner.reconcileFleetRoles();
  assert.deepEqual(await browserRoutes(host), []);
  await owner.saveBrowserAccess({ peer: host.id, enabled: true });
  assert.notEqual((await browserRoutes(host))[0].id, a.id);
  // Marking a host shared withdraws existing access until the owner opts back in.
  await owner.setFleetDevice(host.id, { ...owner.fleetDevices[host.id], household: true });
  assert.deepEqual(await browserRoutes(host), []);
  await owner.saveBrowserAccess({ peer: host.id, enabled: true });
  assert.equal((await browserRoutes(host))[0].browser.scope, "executor");
  const web = await Connect.begin(origin, "Web after Browser activation");
  await web.unlockFleet(phrase);
  await web.allowFleet({ recipient: web.id, web: true });
  assert.equal(routes.some(r => r.device === web.id && r.service === "browser"), false);
});

// A session must reach Browser only as what it is, under its owner's switch, and never as a desktop.
test("web and phone sessions get their own sealed Browser route and one switch each", async t => {
  const { owner, origin, phrase, routes, info } = await fleet(t);
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.allowFleet({ recipient: owner.id });
  const browser = await Connect.begin(origin, "Browser", undefined, { operator: true, services: ["browser"] });
  await owner.addFleetHost({ id: browser.id, services: ["browser"], name: "Browser" });
  const pair = async kind => {
    const session = await Connect.begin(origin, kind);
    await session.unlockFleet(phrase);
    await session.allowFleet({ recipient: session.id, [kind]: true });
    return session;
  };
  const tabs = async client => (await client.routes(await client.status(), client === browser ? owner.id : undefined))
    .filter(r => r.service === "browser" && r.browser.scope === "owner");
  // Connect does not support these routes yet. The owner's next reconciliation adds the missing one.
  const early = await pair("web");
  const saved = early.webProfile();
  assert.deepEqual(await tabs(early), []);
  info.browserSessions = 1;
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.reconcileFleetRoles();
  const remembered = await Connect.restore(saved.credentials);
  await remembered.resumeWeb(saved.hosts);
  assert.deepEqual((await tabs(remembered)).map(r => [r.web, r.browser.session, r.browser.native]), [[true, "web", undefined]]);
  // A new session does not wait for a computer.
  const web = await pair("web"), phone = await pair("mobile");
  const [tab] = await tabs(web), [app] = await tabs(phone);
  assert.deepEqual([tab.browser.scope, tab.browser.placement, tab.session], ["owner", "open", true]);
  assert.deepEqual([app.web, app.browser.session], [undefined, "mobile"]);
  const served = await tabs(browser);
  assert.deepEqual(served.map(r => [r.device, r.web, r.browser.session]), [
    [owner.id, undefined, undefined], [early.id, true, "web"], [web.id, true, "web"], [phone.id, undefined, "mobile"]]);

  const directory = await browser.status();
  const read = (client, status, row, changes, issuer) => client.routes({ ...status, routes: [{ ...row, ...changes }] }, issuer);
  const row = directory.routes.find(r => r.id === tab.id);
  await assert.rejects(read(browser, directory, row, { device: owner.id }, owner.id));
  await assert.rejects(read(browser, directory, row, { box: directory.routes.find(r => r.id === app.id).box }, owner.id));
  // Even a correctly sealed box has to agree with itself and with its reader.
  const curve = { name: "ECDH", namedCurve: "P-256" }, bytes = value => Buffer.from(value, "base64url");
  const sealed = async (reader, device, changes, web) => {
    const { privateKey, salt = origin } = owner.credentials(), side = reader === browser ? "host" : "device";
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: await crypto.subtle.importKey("raw",
      bytes(reader.credentials().publicKey), curve, false, []) },
    await crypto.subtle.importKey("pkcs8", bytes(privateKey), curve, false, ["deriveBits"]), 256);
    const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: Buffer.from(salt),
      info: Buffer.from("nostreka/connect/1/" + owner.id + "/" + reader.id) },
    await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]), { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const iv = randomBytes(12), additionalData = Buffer.from(`fleet/1/route/${tab.id}/${browser.id}/${device}/browser/${side}`);
    const value = { secret: tab.secret, token: tab.token, web, browser: { ...tab.browser, device, ...changes } };
    return Buffer.concat([iv, Buffer.from(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key,
      Buffer.from(JSON.stringify(value))))]).toString("base64url");
  };
  const offer = async (changes, mark) => read(browser, directory, row, { box: await sealed(browser, web.id, changes, mark) }, owner.id);
  assert.equal((await offer({}, true))[0].browser.session, "web");
  for (const [changes, mark] of [[{}, undefined], [{ session: "mobile" }, true], [{ session: undefined, native: web.id }, true],
    [{ native: web.id }, true], [{ scope: "executor" }, true], [{ session: "desktop" }, undefined]]) {
    await assert.rejects(offer(changes, mark), { status: 403 });
  }
  await assert.rejects(read(owner, await owner.status(), { ...row, device: owner.id },
    { box: await sealed(owner, owner.id, { session: "mobile" }) }), { status: 403 });
  // The same device can only use the kind it paired as.
  assert.deepEqual(await read(phone, await phone.status(), { ...row, device: phone.id },
    { box: await sealed(phone, phone.id, { session: undefined, native: phone.id }) }), []);

  // A computer that opened the vault before these sessions paired leaves them alone.
  const { generation } = info.browser;
  await owner.reconcileFleetRoles();
  assert.equal(info.browser.generation, generation);
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.saveBrowserAccess({ peer: web.id, enabled: false });
  assert.deepEqual((await tabs(browser)).map(r => r.device), [owner.id, early.id, phone.id]);
  assert.ok(!routes.some(r => r.device === web.id && r.service === "browser" && !r.pending));
  await owner.reconcileFleetRoles();
  // Entering the passphrase in the session again must not undo the owner's choice.
  await web.confirmWeb(phrase, new AbortController().signal);
  assert.deepEqual(await tabs(web), []);
  // An older computer could still change the type. The session knows its own.
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.setFleetDevice(web.id, { name: "Web", kind: "host" });
  await web.confirmWeb(phrase, new AbortController().signal);
  await owner.unlockFleet(phrase, undefined, { installed: true });
  assert.deepEqual([owner.fleetDevices[web.id].kind, owner.fleetDevices[web.id].browserAccess], ["browser", false]);
  await owner.saveBrowserAccess({ peer: web.id, enabled: true });
  assert.notEqual((await tabs(web))[0].id, tab.id);
  // A stale web session rejects with 409; a resumed (locked) web session rejects with 403.
  await assert.rejects(web.saveBrowserAccess({ peer: web.id, enabled: true }), { status: 409 });
  const lockedWeb = await Connect.restore(web.webProfile().credentials);
  await lockedWeb.resumeWeb(web.webProfile().hosts);
  await assert.rejects(lockedWeb.saveBrowserAccess({ peer: web.id, enabled: true }), { status: 403 });
  // After confirming with the passphrase, the web session can toggle Browser access itself.
  await lockedWeb.confirmWeb(phrase, new AbortController().signal);
  await lockedWeb.saveBrowserAccess({ peer: web.id, enabled: false });
  assert.deepEqual(await tabs(lockedWeb), []);
});

// Catches a session that keeps opening tabs in the previous default Browser, or needs to sign in again to learn the new one.
test("a web session learns the default Browser from its own grants, also after a change on a computer", async t => {
  const { owner, origin, phrase, info } = await fleet(t);
  info.browserSessions = 1;
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.allowFleet({ recipient: owner.id });
  const add = async name => {
    const browser = await Connect.begin(origin, name, undefined, { operator: true, services: ["browser"] });
    await owner.addFleetHost({ id: browser.id, services: ["browser"], name });
    return browser.id;
  };
  const first = await add("A"), second = await add("B");
  const paired = await Connect.begin(origin, "web");
  await paired.unlockFleet(phrase);
  await paired.allowFleet({ recipient: paired.id, web: true });
  const { credentials, hosts } = paired.webProfile();
  const web = await Connect.restore(credentials);
  await web.resumeWeb(hosts);
  const grants = async () => (await web.routes(await web.status())).filter(r => r.service === "browser");
  const open = list => list.filter(r => r.browser.placement === "open").map(r => r.host);
  const before = await grants();
  assert.deepEqual([before.length, open(before)], [2, [first]]);
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.saveBrowserAccess({ primary: second });
  const after = await grants();
  assert.deepEqual(open(after), [second]);
  const keys = list => list.map(r => [r.id, r.token, r.secret]).sort();
  assert.deepEqual(keys(after), keys(before));
});

// Catches a change of the default Browser that disconnects the tabs a person is watching.
test("a new default Browser reconnects computers but not the person's own channels", () => {
  const down = [], update = routes(() => {}, route => down.push(route.id));
  const list = generation => ["owner", "executor"].map(scope =>
    ({ id: scope, host: "browser", device: "device", service: "browser", side: "host", mode: "control", browser: { scope, generation } }));
  update(list(1), null);
  update(list(2), null);
  assert.deepEqual(down, ["executor"]);
});

// Connect says which device is a session. Only the passphrase entered in one, or the owner's switch, may give it Browser.
test("a device that Connect calls a session gets no Browser route from its name alone", async t => {
  const { owner, host, origin, phrase, routes, info, devices } = await fleet(t);
  info.browserSessions = 1;
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.allowFleet({ recipient: owner.id });
  const browser = await Connect.begin(origin, "Browser", undefined, { operator: true, services: ["browser"] });
  await owner.addFleetHost({ id: browser.id, services: ["browser"], name: "Browser" });
  const live = id => routes.filter(r => r.device === id && r.service === "browser" && !r.pending);
  const claim = (id, changes) => Object.assign(devices.find(d => d.id === id),
    { pending: false, approvedBy: owner.id, session: true, ...changes });
  const stranger = await Connect.begin(origin, "Stranger");
  claim(stranger.id);
  await owner.setFleetDevice(stranger.id, { name: "Old laptop", kind: "browser" });
  await owner.reconcileFleetRoles();
  assert.deepEqual(live(stranger.id), []);
  // A work host with another label, shown as a session, must not turn into an owner.
  await owner.setFleetDevice(host.id, { name: "Work", kind: "mobile" });
  for (const route of live(host.id)) route.pending = true;
  const real = { ...devices.find(d => d.id === host.id) };
  claim(host.id, { operator: false, services: undefined });
  await owner.reconcileFleetRoles().catch(() => {});
  assert.deepEqual(live(host.id), []);
  Object.assign(devices.find(d => d.id === host.id), real, { session: undefined });
  // The owner's own decision counts, and removing the device ends it.
  await owner.saveBrowserAccess({ peer: stranger.id, enabled: true });
  assert.equal(live(stranger.id).length, 1);
  await owner.removeFleetDevice(stranger.id);
  assert.deepEqual(live(stranger.id), []);
});

// Catches regressions where a storage host must find its backup writer in a directory that never lists its peers.
test("a storage grant seals backup writing for a Tet home peer only", async t => {
  const { origin, owner, host: homeOp, phrase, devices } = await fleet(t, ["host", "tet"]);
  const workOp = await Connect.begin(origin, "Worker", undefined, { operator: true, services: ["host", "tools"] });
  const storage = await Connect.begin(origin, "NAS", undefined, { operator: true, services: ["storage"] });
  await owner.unlockFleet(phrase);
  await owner.addFleetHost({ id: workOp.id, name: "Worker", services: ["host", "tools"] });
  await owner.addFleetHost({ id: storage.id, name: "NAS", services: ["storage"] });
  await owner.saveFleetRoles({ home: homeOp.id, agents: [] });
  // A directory cannot make an ordinary worker a backup writer by advertising Tet.
  devices.find(d => d.id === workOp.id).services.push("tet");
  await owner.reconcileFleetRoles();
  const status = await storage.status();
  status.devices = status.devices.filter(d => d.id === storage.id || d.id === owner.id);
  const served = await storage.routes(status, owner.id);
  assert.equal(served.find(r => r.device === homeOp.id).backupWriter, true);
  assert.equal(served.find(r => r.device === workOp.id).backupWriter, undefined);
  const [homeSide] = await homeOp.routes(await homeOp.status(), owner.id);
  assert.equal(homeSide.backupWriter, undefined);
});

// Role migration and local discovery must not erase each other's encrypted metadata.
test("host consent and computer grouping survive alternating vault writes", async t => {
  const { owner, phrase, pins: [home, worker] } = await fleet(t, ["tet"], [["host", "tools"]]);
  await owner.unlockFleet(phrase, undefined, { localOperators: async () => [worker.id] });
  await owner.saveFleetRoles({ home: home.id, agents: [worker.id] });
  const migrated = await owner.unlockFleet(phrase);
  assert.equal(migrated.devices[worker.id].computer, owner.id);
  await owner.saveFleetRoles({ host: worker.id, enabled: false });
  await owner.unlockFleet(phrase, undefined, { localOperators: async () => [home.id] });
  const restored = await owner.unlockFleet(phrase);
  assert.equal(restored.devices[home.id].computer, owner.id);
  assert.equal(restored.devices[worker.id].computer, undefined);
  assert.equal(restored.hosts.find(h => h.id === home.id).roles.home, true);
  assert.equal(restored.hosts.find(h => h.id === worker.id).roles.agents, false);
});

// A directory omission must neither erase consent during migration nor trigger a grant or withdrawal.
test("host roles wait for unlisted pins to return", async t => {
  const { owner, phrase, pins: [home, worker, storage], devices, routes } =
    await fleet(t, ["tet"], [["host", "tools"], ["storage"]]);
  const files = devices.pop();
  await owner.unlockFleet(phrase);
  const review = { home: home.id, agents: [worker.id], reviewed: [home.id, worker.id] };
  devices.push(files);
  await assert.rejects(owner.saveFleetRoles(review), { status: 409 });
  devices.pop();
  await owner.saveFleetRoles(review);
  const operator = devices.pop();
  devices.push(files);
  await owner.unlockFleet(phrase);
  const { proposal } = await owner.reconcileFleetRoles();
  assert.deepEqual(proposal.agents, []);
  const saved = await owner.saveFleetRoles({ ...proposal, reviewed: [home.id, storage.id] });
  assert.equal(saved.unlistedHosts[0].roles.agents, true);
  await owner.reconcileFleetRoles();
  assert.deepEqual(routes.map(r => r.device), [home.id]);
  devices.push(operator);
  await owner.unlockFleet(phrase);
  await owner.reconcileFleetRoles();
  const tools = routes.find(r => r.service === "tools");
  assert.equal(tools.host, worker.id);
  await owner.saveFleetRoles({ host: worker.id, enabled: false });
  devices.pop();
  await owner.reconcileFleetRoles();
  assert.ok(!tools.pending);
  devices.push(operator);
  await owner.unlockFleet(phrase);
  await owner.reconcileFleetRoles();
  assert.ok(tools.pending);
});

// A remembered unlock must offer linking without opening the manager or granting routes.
test("an installed browser can review peer links before entering the Fleet passphrase", async t => {
  const { origin, owner, phrase, pins, routes, info } = await fleet(t, ["host"], [["host"]]);
  info.peer = 1;
  await owner.unlockFleet(phrase);
  await owner.saveFleetRoles({ home: null, agents: [] });
  const laptop = await Connect.begin(origin, "Laptop");
  let remembered;
  await laptop.unlockFleet(phrase, undefined, { installed: true, remember: value => { remembered = value; } });
  await laptop.allowFleet({ recipient: laptop.id });
  const restored = await Connect.restore(laptop.credentials());
  await restored.unlockFleet(undefined, undefined, { installed: true, remembered });
  const { reviewPeers } = await restored.reconcileFleetRoles();
  assert.deepEqual(reviewPeers, pins.map(h => h.id));
  const decision = { reviewPeers, enabled: true };
  await assert.rejects(restored.saveFleetRoles(decision), { code: "passphrase" });
  assert.ok(!routes.some(r => r.service === "peer"));
  await restored.confirmFleet(phrase);
  await restored.saveFleetRoles(decision);
  await restored.unlockFleet(undefined, undefined, { installed: true, remembered });
  assert.deepEqual(await restored.reconcileFleetRoles(), { peer: true });
});

// An operator returning between review and confirmation must trigger a new question, never a partial grant.
test("peer review excludes unavailable computers and refreshes after a stale choice", async t => {
  const { owner, phrase, devices, pins, routes, info } = await fleet(t, ["host"], [["host"], ["host"], ["host"], ["host"]]);
  info.peer = 1;
  let remembered;
  await owner.unlockFleet(phrase, undefined, { installed: true, remember: value => { remembered = value; } });
  await owner.saveFleetRoles({ home: null, agents: [] });
  await owner.saveFleetRoles({ peer: pins[2].id, enabled: true });
  const [, , pending, blocked, other] = devices;
  pending.pending = true;
  blocked.blocked = true;
  other.approvedBy = blocked.id;
  const unlisted = devices.pop();
  await owner.unlockFleet(undefined, undefined, { installed: true, remembered });
  const { reviewPeers, linkedPeers } = await owner.reconcileFleetRoles();
  assert.deepEqual(reviewPeers, [pins[0].id]);
  assert.deepEqual(linkedPeers, []);
  devices.push(unlisted);
  await owner.confirmFleet(phrase);
  await assert.rejects(owner.saveFleetRoles({ reviewPeers, enabled: true }), { status: 409 });
  assert.deepEqual((await owner.refreshFleet()).roles.reviewPeers, [pins[0].id, unlisted.id]);
  assert.ok(!routes.some(r => r.service === "peer"));
});

// Refreshing the list must not dismiss a failed grant before a manager retries it.
test("a Fleet grant error survives refresh until the routes have been applied", async t => {
  const { owner, phrase, pins, routes, info } = await fleet(t, ["host"], [["host"]]);
  info.peer = 1;
  await owner.unlockFleet(phrase);
  await owner.saveFleetRoles({ home: null, agents: [] });
  await owner.saveFleetRoles({ reviewPeers: pins.map(h => h.id), enabled: true });
  const request = globalThis.fetch;
  const offline = t.mock.method(globalThis, "fetch", (url, options) =>
    url.endsWith("/grant") ? new Response(null, { status: 503 }) : request(url, options));
  await assert.rejects(owner.reconcileFleetRoles(), { status: 503 });
  offline.mock.restore();
  assert.equal((await owner.refreshFleet()).roles.error, true);
  assert.equal(routes.length, 0);
  assert.deepEqual(await owner.reconcileFleetRoles(), { peer: true });
  assert.equal(routes.length, 2);
  assert.deepEqual((await owner.refreshFleet()).roles, { peer: true });
});

// A declined migration stays declined and either switch must withdraw both directions.
test("host links need one decision for existing computers and follow both vault switches", async t => {
  const { owner, phrase, pins: [a, b], routes, info, host } = await fleet(t, ["host"], [["host"]]);
  await owner.unlockFleet(phrase);
  await owner.saveFleetRoles({ home: null, agents: [], reviewed: [a.id, b.id] });
  assert.equal((await owner.reconcileFleetRoles()).peer, undefined);
  info.peer = 1;
  const { reviewPeers } = await owner.reconcileFleetRoles();
  assert.deepEqual(reviewPeers, [a.id, b.id]);
  await owner.saveFleetRoles({ reviewPeers, enabled: false });
  await owner.unlockFleet(phrase);
  assert.deepEqual(await owner.reconcileFleetRoles(), { peer: true });
  assert.equal(routes.length, 0);
  for (const row of [a, b]) await owner.saveFleetRoles({ peer: row.id, enabled: true });
  await owner.reconcileFleetRoles();
  assert.deepEqual(routes.map(r => [r.service, r.host, r.device]), [["peer", a.id, b.id], ["peer", b.id, a.id]]);
  const decoded = await host.routes(await host.status(), owner.id);
  assert.deepEqual(decoded.map(r => r.side), ["host", "device"]);
  await owner.saveFleetRoles({ peer: a.id, enabled: false });
  await owner.reconcileFleetRoles();
  assert.ok(routes.every(r => r.pending));
});

// Catches Connect restoring a withdrawn choice by replaying an older vault after this browser restarts.
test("an older Fleet vault cannot undo a newer choice", async t => {
  const setup = await fleet(t, ["tet"], [["host", "tools"]]);
  const { phrase, pins: [home, worker] } = setup;
  let remembered;
  let owner = setup.owner;
  await owner.unlockFleet(phrase, undefined, { remember: value => { remembered = value; } });
  await owner.saveFleetRoles({ home: home.id, agents: [worker.id] });
  const older = setup.box;
  await owner.saveFleetRoles({ host: worker.id, enabled: false });
  const latest = setup.box;
  owner = await Connect.restore(owner.credentials());
  await owner.status();
  setup.setBox(older);
  await assert.rejects(owner.unlockFleet(phrase), { status: 409, code: "stale-fleet" });
  await assert.rejects(owner.unlockFleet(undefined, undefined, { remembered }), { code: "stale-fleet" });
  assert.ok(!owner.unlocked);
  setup.setBox(latest);
  const { hosts } = await owner.unlockFleet(phrase);
  assert.equal(hosts.find(h => h.id === worker.id).roles.agents, false);
});

// Existing passphrases open their Fleet only as they were typed. Suggested words open it however they were copied.
test("suggested words have one spelling and a person's own passphrase is literal", async t => {
  const { origin, owner, host, pins, phrase, setBox } = await fleet(t);
  const enter = async phrase => {
    const client = await Connect.begin(origin, "Laptop");
    await client.unlockFleet(phrase);
  };
  const probe = await Connect.begin(origin, "New");
  assert.equal(await probe.phraseKind(), "own");
  for (const changed of [phrase + " ", phrase.toUpperCase(), " " + phrase]) await assert.rejects(enter(changed), { status: 403 });

  setBox(null);
  const unsealed = await Connect.restore({ ...owner.credentials(), sealed: false }, { originalOwner: true });
  await unsealed.createFleetVault("acid acorn acre acts afar affix", pins, {}, "words");
  assert.equal(await probe.phraseKind(), "words");
  for (const typed of ["acid acorn acre acts afar affix", "1. Acid\n2. Acorn\n3. Acre\n4. Acts\n5. Afar\n6. Affix\n",
    " ACID-acorn, acre  acts afar affix ", "ａｃｉｄ acorn acre acts afar affix"]) await enter(typed);
  await assert.rejects(enter("acorn acid acre acts afar affix"), { status: 403 });
  // A change of Fleet keeps the kind.
  await owner.unlockFleet("acid acorn acre acts afar affix");
  await owner.setFleetDevice(host.id, { name: "Renamed", kind: "host" });
  assert.equal(await probe.phraseKind(), "words");
});

// A stolen computer that opens Fleet by itself must not be able to act as the owner, even with its own checks removed.
test("automatic unlock cannot reach the owner and a typed passphrase lasts half an hour", async t => {
  const setup = await fleet(t);
  const { origin, owner, host, phrase } = setup;
  const laptop = await Connect.begin(origin, "Laptop");
  let remembered;
  await laptop.unlockFleet(phrase, undefined, { installed: true, remember: value => { remembered = value; } });
  await laptop.allowFleet({ recipient: laptop.id });
  const restored = await Connect.restore(laptop.credentials());
  await restored.unlockFleet(undefined, undefined, { remembered, installed: true });
  assert.equal((await restored.routes(await restored.status()))[0].host, host.id);
  const rename = () => restored.setFleetDevice(host.id, { name: "Renamed", kind: "host" });
  await assert.rejects(rename(), { status: 403, code: "passphrase" });
  assert.equal((await restored.refreshFleet()).roster, undefined);

  const key = await crypto.subtle.importKey("raw", Buffer.from(remembered.key, "base64url"), "AES-GCM", false, ["decrypt"]);
  const open = async (bytes, context) => JSON.parse(Buffer.from(await crypto.subtle.decrypt({ name: "AES-GCM",
    iv: bytes.subarray(0, 12), additionalData: Buffer.from(context) }, key, bytes.subarray(12))));
  const vault = await open(Buffer.from(setup.box, "base64url").subarray(32), remembered.context);
  assert.ok(!JSON.stringify(vault).includes(owner.credentials().privateKey));
  await assert.rejects(open(Buffer.from(vault.sealed, "base64url"), remembered.context + "/owner"));

  const box = setup.box;
  await assert.rejects(restored.confirmFleet(phrase + "!"), e => e.status === 403 && !e.code);
  await assert.rejects(rename(), { code: "passphrase" });
  assert.equal(setup.box, box);
  await restored.confirmFleet(phrase);
  await rename();
  const { roster } = await restored.refreshFleet();
  assert.deepEqual(roster.map(d => d.id).sort(), setup.devices.map(d => d.id).sort());
  assert.equal(roster.find(d => d.id === host.id).name, "Renamed");
  const time = Date.now();
  t.mock.method(Date, "now", () => time + 30 * 60_000);
  await assert.rejects(rename(), { code: "passphrase" });
  assert.equal((await restored.refreshFleet()).roster, undefined);
  assert.equal(restored.fleetDevices[host.id].name, "Renamed");
});

// Connect must not learn the system, and recording it must not look like somebody's change to another open Fleet.
test("an installed browser records its system in the vault with a typed passphrase", async t => {
  const setup = await fleet(t);
  const { origin, host, phrase } = setup;
  const enter = async (name, system) => {
    const client = await Connect.begin(origin, name);
    let remembered;
    await client.unlockFleet(phrase, undefined, { installed: true, system, remember: key => { remembered = key; } });
    await client.allowFleet({ recipient: client.id });
    return { client, remembered };
  };
  const { client: desk } = await enter("Desk", "Linux");
  assert.equal(desk.fleetDevices[desk.id].system, "Linux");
  // Set up by a version that did not record the system, then updated.
  const { client: old, remembered } = await enter("Laptop");
  await desk.confirmFleet(phrase);
  const laptop = await Connect.restore(old.credentials());
  await laptop.unlockFleet(undefined, undefined, { installed: true, system: "macOS", remembered });
  assert.equal(laptop.fleetDevices[laptop.id].system, undefined);
  assert.equal((await laptop.confirmFleet(phrase)).devices[laptop.id].system, "macOS");
  const { changed, devices } = await desk.confirmFleet(phrase);
  assert.equal(changed, false);
  assert.equal(devices[laptop.id].system, "macOS");
  await desk.setFleetDevice(laptop.id, { name: "Renamed", kind: "browser" });
  assert.equal(desk.fleetDevices[laptop.id].system, "macOS");
  assert.equal(desk.fleetDevices[host.id].system, undefined);
  assert.ok(!JSON.stringify(setup.devices).includes("macOS"));
});

// What a client does to change the passphrase: the same vault, sealed under a new salt and the next revision.
async function changePassphrase(client, box, from, to) {
  const { origin, instance, salt: site } = client.credentials();
  const context = JSON.stringify(["nostreka/fleet/1", origin, instance, site]);
  const keys = async (phrase, salt) => {
    const material = await crypto.subtle.importKey("raw", Buffer.from(phrase), "PBKDF2", false, ["deriveKey"]);
    return Promise.all([salt, createHash("sha256").update("owner").update(salt).digest()].map(salt => crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations: 1_000_000, hash: "SHA-256" }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])));
  };
  const open = async (key, bytes, context) => JSON.parse(Buffer.from(await crypto.subtle.decrypt({ name: "AES-GCM",
    iv: bytes.subarray(0, 12), additionalData: Buffer.from(context) }, key, bytes.subarray(12))));
  const seal = async (key, value, context) => {
    const iv = randomBytes(12);
    return Buffer.concat([iv, Buffer.from(await crypto.subtle.encrypt({ name: "AES-GCM", iv,
      additionalData: Buffer.from(context) }, key, Buffer.from(JSON.stringify(value))))]);
  };
  const bytes = Buffer.from(box, "base64url"), salt = randomBytes(32);
  const [[key, ownerKey], [nextKey, nextOwnerKey]] = await Promise.all([keys(from, bytes.subarray(0, 32)), keys(to, salt)]);
  const vault = await open(key, bytes.subarray(32), context);
  const own = await open(ownerKey, Buffer.from(vault.sealed, "base64url"), context + "/owner");
  own.credentials.vaultRevision = ++vault.vaultRevision;
  vault.sealed = (await seal(nextOwnerKey, own, context + "/owner")).toString("base64url");
  return Buffer.concat([salt, await seal(nextKey, vault, context)]).toString("base64url");
}

test("a passphrase change checks the whole saved copy, updates both keys and preserves offline access", async t => {
  const setup = await fleet(t);
  const { owner, host, phrase, origin } = setup;
  const other = await Connect.begin(origin, "Other");
  await other.unlockFleet(phrase, undefined, { installed: true });
  let before, after;
  await owner.unlockFleet(phrase, undefined, { installed: true, remember: value => { before = value; } });
  const revision = owner.credentials().vaultRevision, original = setup.box;
  const next = "acid acorn acre acts afar affix";
  await assert.rejects(owner.changeFleetPassphrase(next, next.replace("acts", "apple"), "words"), { status: 403 });
  assert.equal(setup.box, original);
  assert.equal(await owner.changeFleetPassphrase(next, next, "words", undefined, {
    remember: value => { after = value; },
  }), "changed");
  assert.equal(owner.credentials().vaultRevision, revision + 1);
  assert.notEqual(before.salt, after.salt);
  assert.equal(await other.phraseKind(), "words");
  await assert.rejects(other.refreshFleet(), { code: "passphrase-changed" });
  const restored = await Connect.restore(owner.credentials());
  await assert.rejects(restored.unlockFleet(undefined, undefined, { remembered: before }), { code: "passphrase-changed" });
  await restored.unlockFleet(undefined, undefined, { remembered: after });
  await assert.rejects(restored.changeFleetPassphrase(phrase, phrase, "own"), { code: "passphrase" });
  await owner.setFleetDevice(host.id, { name: "After", kind: "host" });
  await other.confirmFleet(next);
  const access = { id: host.id };
  const grant = await other.sealLocalGrant(access);
  assert.deepEqual(await other.openLocalGrant(grant, { passphrase: next }), access);
  await assert.rejects(other.openLocalGrant(grant, { passphrase: phrase }));
  assert.equal(await other.changeFleetPassphrase(phrase, phrase, "own"), "changed");
  assert.equal(await owner.phraseKind(), "own");
  assert.equal((await owner.unlockFleet(phrase)).devices[host.id].name, "After");
});

test("the computer changing the passphrase can use its verified copy immediately offline", async t => {
  const setup = await fleet(t);
  const { origin, phrase, devices, host } = setup;
  devices[0].vaulted = true;
  const desktop = await Connect.begin(origin, "Desktop");
  await desktop.unlockFleet(phrase, undefined, { installed: true });
  await desktop.allowFleet({ recipient: desktop.id });
  const next = "acid acorn acre acts afar affix";
  assert.equal(await desktop.changeFleetPassphrase(next, next, "words"), "changed");
  const restored = await Connect.restore(desktop.credentials());
  assert.equal(restored.offlinePhraseKind, "words");
  assert.equal(restored.credentials().offlineVault === setup.box, true);
  await assert.rejects(restored.openOfflineFleet(phrase), { status: 403 });
  assert.equal((await restored.openOfflineFleet(next)).hosts[0].id, host.id);
});

// Profiles that predate the autoUnlock setting have only the separate unlock file.
async function olderDesktop(origin, phrase, name, remember = true) {
  const client = await Connect.begin(origin, name);
  let unlock;
  await client.unlockFleet(phrase, undefined, { installed: true, remember: remember ? key => { unlock = key; } : undefined });
  await client.allowFleet({ recipient: client.id });
  let profile = { credentials: client.credentials(), local: { active: true, paused: true, issued: {} } };
  return async () => {
    let tick;
    const sync = await desktopSync({
      managed: true,
      setTimeout(fn, delay) { if (!delay) tick = fn; },
      IOUtils: {
        async getChildren() { return []; }, async setPermissions() {},
        async exists(file) { return file.includes("device") || !!unlock; },
        async readJSON(file) { return { value: file.includes("device") ? profile : unlock }; },
        async writeJSON(file, { value }) {
          if (file.includes("device")) profile = value;
          else unlock = value;
        },
        async remove() { unlock = undefined; },
      },
    });
    await tick();
    assert.equal(sync.status, "ready");
    return sync;
  };
}

test("older profiles renew automatic unlock on both sides of a passphrase change", async t => {
  const { origin, phrase } = await fleet(t);
  const restart = await olderDesktop(origin, phrase, "First");
  const restartOther = await olderDesktop(origin, phrase, "Second");
  const first = await restart(), second = await restartOther();
  assert.ok(first.fleet && second.fleet);
  await first.confirmFleet(phrase);
  const next = randomBytes(32).toString("base64url");
  assert.equal(await first.changeFleetPassphrase(next, next, "own"), "changed");
  await second.confirmFleet(next);
  assert.ok((await restart()).fleet);
  assert.ok((await restartOther()).fleet);
});

test("an older profile without a saved key stays locked after a passphrase change and restart", async t => {
  const { origin, phrase } = await fleet(t);
  const restart = await olderDesktop(origin, phrase, "Manual", false);
  const sync = await restart();
  assert.equal(sync.fleet, null);
  await sync.unlockFleet(phrase, false);
  const next = randomBytes(32).toString("base64url");
  assert.equal(await sync.changeFleetPassphrase(next, next, "own"), "changed");
  assert.equal((await restart()).fleet, null);
});

test("retry a passphrase change after another computer renames a host", async t => {
  const { origin, owner, host, phrase } = await fleet(t);
  const restart = await olderDesktop(origin, phrase, "First");
  const sync = await restart();
  await sync.confirmFleet(phrase);
  await owner.unlockFleet(phrase);
  await owner.setFleetDevice(host.id, { name: "Renamed", kind: "host" });
  const next = randomBytes(32).toString("base64url");
  const change = () => sync.changeFleetPassphrase(next, next, "own");
  assert.equal(await change(), "unchanged");
  assert.equal(await change(), "changed");
  assert.equal((await owner.unlockFleet(next)).devices[host.id].name, "Renamed");
});

test("only one of two computers can replace the same vault", async t => {
  const { owner, origin, phrase } = await fleet(t);
  const other = await Connect.begin(origin, "Other");
  await other.unlockFleet(phrase, undefined, { installed: true });
  await owner.unlockFleet(phrase, undefined, { installed: true });
  const first = randomBytes(32).toString("base64url"), second = randomBytes(32).toString("base64url");
  assert.equal(await owner.changeFleetPassphrase(first, first, "own"), "changed");
  await assert.rejects(other.changeFleetPassphrase(second, second, "own"), { status: 409, code: "passphrase-changed" });
  await assert.rejects(other.unlockFleet(second), { status: 403 });
  assert.equal((await other.unlockFleet(first)).owner, owner.id);
});

test("a lost passphrase change reply is resolved from the vault, including after a restart", async t => {
  const setup = await fleet(t);
  const { owner, phrase } = setup, next = randomBytes(32).toString("base64url");
  await owner.unlockFleet(phrase, undefined, { installed: true });
  const request = globalThis.fetch;
  let offline = false, commit = false, pending;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.rekey) {
      if (commit) {
        await request(url, options);
        offline = true;
      }
      throw new TypeError("Reply lost");
    }
    if (offline) throw new TypeError("Offline");
    return request(url, options);
  });
  const change = () => owner.changeFleetPassphrase(next, next, "own", undefined, {
    pending: value => { pending = value; },
  });
  assert.equal(await change(), "unsure");
  assert.equal(await owner.checkFleetPassphraseChange(pending), "unchanged");
  await owner.confirmFleet(phrase);
  commit = true;
  assert.equal(await change(), "unsure");
  assert.equal(await owner.checkFleetPassphraseChange(pending), "unsure");
  offline = false;
  const restored = await Connect.restore(owner.credentials());
  assert.equal(await restored.checkFleetPassphraseChange(pending), "changed");
  assert.equal(await owner.checkFleetPassphraseChange(pending), "changed");
  await assert.rejects(restored.unlockFleet(phrase), { status: 403 });
  assert.equal((await restored.unlockFleet(next)).owner, owner.id);
});

// Catches an open Fleet that accepts a new passphrase and then seals the vault under the old key.
test("a computer that was open during a passphrase change writes under the new one", async t => {
  const setup = await fleet(t);
  const { owner, host, phrase, origin } = setup, next = randomBytes(32).toString("base64url");
  await owner.unlockFleet(phrase);
  setup.setBox(await changePassphrase(owner, setup.box, phrase, next));
  await assert.rejects(owner.confirmFleet(phrase), { status: 403 });
  await owner.confirmFleet(next);
  await owner.setFleetDevice(host.id, { name: "Renamed", kind: "host" });
  const fresh = await Connect.begin(origin, "Fresh");
  assert.equal((await fresh.unlockFleet(next)).devices[host.id].name, "Renamed");
});

// The first computer's profile held the owner's own key, so losing it lost the whole Fleet.
test("the first computer continues under a new key and converts an older vault", async t => {
  const setup = await fleet(t, ["host", "tet"]);
  const { owner, host, phrase, pins, routes } = setup;
  const { origin, instance, salt: site } = owner.credentials();
  const salt = randomBytes(32), iv = randomBytes(12);
  const material = await crypto.subtle.importKey("raw", Buffer.from(phrase), "PBKDF2", false, ["deriveBits"]);
  const old = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 1_000_000, hash: "SHA-256" }, material, 256);
  const context = JSON.stringify(["nostreka/fleet/1", origin, instance, site]);
  const devices = { [owner.id]: { name: "First", kind: "browser", native: true },
    [host.id]: { name: "One", kind: "host", computer: owner.id } };
  setup.setBox(Buffer.concat([salt, iv, Buffer.from(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: Buffer.from(context) },
    await crypto.subtle.importKey("raw", old, "AES-GCM", false, ["encrypt"]),
    Buffer.from(JSON.stringify({ credentials: owner.credentials(), hosts: pins, devices }))))]).toString("base64url"));
  const saved = { owner: owner.id, recipient: owner.id, context, salt: salt.toString("base64url"), key: Buffer.from(old).toString("base64url") };
  await assert.rejects(owner.unlockFleet(undefined, undefined, { remembered: saved, installed: true }), { status: 403 });

  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.allowFleet({ recipient: owner.id });
  const next = await owner.successor();
  await owner.adopt(next);
  owner.moveFleet(next);
  await next.allowFleet({ recipient: next.id });
  const moved = await next.finishHandOver();
  assert.equal(moved[owner.id], undefined);
  assert.equal(moved[next.id].name, "First");
  assert.equal(moved[host.id].computer, next.id);
  assert.ok(routes.filter(r => r.device === owner.id).every(r => r.pending));
  assert.deepEqual((await next.routes(await next.status())).map(r => r.service), ["host", "tet", "manage"]);
  assert.equal((await host.routes(await host.status(), owner.id)).length, 3);
  assert.notEqual(next.credentials().privateKey, owner.credentials().privateKey);
  assert.equal(next.credentials().owner, owner.id);
});

// A directory suggestion must never grant access before confirmation, redirect Tet or revive a revoked worker.
test("host role migration keeps working routes and persists withdrawals across unlocks", async t => {
  const { owner, phrase, pins, routes, devices } = await fleet(t, ["tet"],
    [["host", "tools"], ["host", "tools"], ["tet"], ["storage"], ["host"]]);
  const [home, worker, other, secondHome, storage, basic] = pins;
  const existing = { id: randomBytes(32).toString("base64url"), host: worker.id, device: home.id, service: "tools" };
  routes.push(existing);
  await owner.unlockFleet(phrase);
  const { proposal } = await owner.reconcileFleetRoles();
  assert.deepEqual(proposal, { home: home.id, agents: [worker.id] });
  assert.deepEqual(routes, [existing]);
  await assert.rejects(owner.saveFleetRoles({ home: home.id, agents: [basic.id] }));
  await owner.saveFleetRoles(proposal);
  await owner.reconcileFleetRoles();
  assert.deepEqual(routes.filter(r => r.service === "tools"), [existing]);
  const files = routes.filter(r => r.host === storage.id);
  assert.deepEqual(files.map(r => r.device), [home, worker, other, secondHome, basic].map(h => h.id));
  await owner.saveFleetRoles({ host: worker.id, enabled: false });
  await owner.reconcileFleetRoles();
  assert.equal(existing.pending, true);
  assert.ok(files.every(r => !r.pending));
  routes.splice(routes.indexOf(existing), 1);
  const injected = { ...existing, pending: false, host: other.id, device: secondHome.id };
  routes.push(injected);
  await owner.setFleetDevice(worker.id, { name: "Renamed", kind: "host" });
  owner.lock();
  await assert.rejects(owner.reconcileFleetRoles(), { status: 403 });
  const restored = await owner.unlockFleet(phrase);
  assert.equal(restored.hosts.find(h => h.id === worker.id).roles.agents, false);
  await owner.reconcileFleetRoles();
  assert.equal(injected.pending, true);
  assert.deepEqual(routes.filter(r => !r.pending), files);
  devices.find(d => d.id === worker.id).publicKey = devices[0].publicKey;
  await assert.rejects(owner.reconcileFleetRoles());
});

// Two unlocked managers must converge without rotating grants, racing a newer choice or bypassing host retirement.
test("pairing a host grants only pinned roles once even with two managers", async t => {
  const { owner, origin, phrase, pins, routes, devices } = await fleet(t, ["tet"], [["storage"]]);
  await owner.unlockFleet(phrase);
  await owner.saveFleetRoles({ home: pins[0].id, agents: [] });
  const services = ["host", "tools"];
  const worker = await Connect.begin(origin, "Worker", undefined, { operator: true, services });
  const stranger = await Connect.begin(origin, "Other", undefined, { operator: true, services });
  devices.find(d => d.id === stranger.id).pending = false;
  await owner.addFleetHost({ id: worker.id, name: "Worker", services });
  const second = await Connect.begin(origin, "Second");
  await Promise.all([owner.unlockFleet(phrase), second.unlockFleet(phrase)]);
  await Promise.all([owner.reconcileFleetRoles(), second.reconcileFleetRoles()]);
  assert.equal(routes.length, 3);
  assert.ok(routes.every(r => r.host !== stranger.id && r.device !== stranger.id));
  const tools = routes.find(r => r.service === "tools");
  assert.equal(tools.host, worker.id);
  assert.equal(tools.device, pins[0].id);
  assert.ok(routes.some(r => r.service === "storage" && r.device === worker.id));
  await owner.saveFleetRoles({ host: worker.id, enabled: false });
  await owner.reconcileFleetRoles();
  assert.equal(tools.pending, true);
  await assert.rejects(second.saveFleetRoles({ host: worker.id, enabled: true }), { status: 409 });
  await second.reconcileFleetRoles();
  assert.equal(routes.length, 3);
  routes.splice(routes.indexOf(tools), 1);
  await assert.rejects(second.reconcileFleetRoles(), { status: 409 });
  assert.equal(routes.length, 2);

  // The grant may already be in flight when the other manager saves "off".
  await owner.saveFleetRoles({ host: worker.id, enabled: true });
  await second.unlockFleet(phrase);
  const request = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/grant")) {
      await owner.saveFleetRoles({ host: worker.id, enabled: false });
      await owner.reconcileFleetRoles();
    }
    return request(url, options);
  });
  await assert.rejects(second.reconcileFleetRoles(), { status: 409 });
  assert.equal(routes.find(r => r.service === "tools").pending, true);
});

// Catches regressions in encrypted Fleet device name/kind round-trip, legacy blob compatibility without devices, or metadata leaking after lock().
test("Fleet vault encrypts device names and kinds, decodes legacy blobs without devices, and wipes metadata on lock", async t => {
  const setup = await fleet(t, ["host", "tet"]);
  const { origin, owner, host, phrase } = setup;
  const storageHost = await Connect.begin(origin, "NAS", undefined, { operator: true, services: ["storage"] });
  const browser = await Connect.begin(origin, "Work Laptop");
  const unlocked = await owner.unlockFleet(phrase);
  assert.deepEqual(unlocked.devices[owner.id], { name: "Owner", kind: "browser" });
  assert.deepEqual(unlocked.devices[host.id], { name: "One", kind: "host" });
  await owner.addFleetHost({ id: storageHost.id, name: "Home NAS", services: ["storage"] });
  await owner.setFleetDevice(browser.id, { name: "Work Laptop", kind: "browser" });

  // Verify unlocked status exposes encrypted names and inferred/explicit kinds.
  const unlockedStatus = await owner.status();
  assert.equal(unlockedStatus.devices.find(d => d.id === owner.id).name, "Owner");
  assert.equal(unlockedStatus.devices.find(d => d.id === owner.id).kind, "browser");
  assert.equal(unlockedStatus.devices.find(d => d.id === host.id).kind, "host");
  assert.equal(unlockedStatus.devices.find(d => d.id === storageHost.id).name, "Home NAS");
  assert.equal(unlockedStatus.devices.find(d => d.id === storageHost.id).kind, "storage");
  assert.equal(unlockedStatus.devices.find(d => d.id === browser.id).name, "Work Laptop");
  assert.equal(unlockedStatus.devices.find(d => d.id === browser.id).kind, "browser");

  // Lock must immediately wipe private names and kinds in memory and in subsequent locked status().
  owner.lock();
  const lockedStatus = await owner.status();
  for (const d of lockedStatus.devices) {
    assert.equal(d.name, d.id.slice(0, 12));
    assert.equal(d.kind, undefined);
  }

  // Re-encrypt a legacy vault blob lacking `devices` and verify unlockFleet decodes it cleanly.
  const utf8 = new TextEncoder();
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const material = await crypto.subtle.importKey("raw", utf8.encode(phrase.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 1_000_000, hash: "SHA-256" },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const legacyPayload = {
    credentials: { ...owner.credentials(), owner: owner.id },
    hosts: [
      { id: host.id, name: "Legacy Host", services: ["host", "tet"] },
      { id: storageHost.id, name: "Legacy Storage", services: ["storage"] },
    ],
  };
  const aad = utf8.encode(JSON.stringify(["nostreka/fleet/1", origin, "test", origin]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad },
    key, utf8.encode(JSON.stringify(legacyPayload))));
  setup.setBox(Buffer.concat([salt, iv, Buffer.from(cipher)]).toString("base64url"));

  const legacyUnlocked = await owner.unlockFleet(phrase);
  assert.deepEqual(legacyUnlocked.devices[host.id], { name: "Legacy Host", kind: "host" });
  assert.deepEqual(legacyUnlocked.devices[storageHost.id], { name: "Legacy Storage", kind: "storage" });
  const legacyStatus = await owner.status();
  assert.equal(legacyStatus.devices.find(d => d.id === host.id).name, "Legacy Host");
  assert.equal(legacyStatus.devices.find(d => d.id === storageHost.id).kind, "storage");
  assert.equal(legacyStatus.devices.find(d => d.id === browser.id).name, browser.id.slice(0, 12));
  assert.equal(legacyStatus.devices.find(d => d.id === browser.id).kind, undefined);
});

test("web and mobile sessions manage Fleet, switch Tet home, and never remove synced browsers", async t => {
  const { owner, host, phrase, origin, routes, devices, info } = await fleet(t, ["host", "tet", "tools"]);
  info.sessionManage = 1;
  info.peer = 1;
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.allowFleet({ recipient: owner.id });
  await owner.saveFleetRoles({ home: host.id, agents: [host.id] });

  // Add a second Tet-capable host with both switches off and verify they are honored.
  const second = await Connect.begin(origin, "Demeter", undefined, { operator: true, services: ["host", "tet", "tools"] });
  const addedHosts = await owner.addFleetHost({ id: second.id, services: ["host", "tet", "tools"], name: "Demeter", agents: false, peer: false });
  const addedSecond = addedHosts.find(h => h.id === second.id);
  assert.equal(addedSecond.roles.agents, false);
  assert.equal(addedSecond.roles.peer, false);

  // Pair a web session and a mobile session before switching Tet home.
  const web = await Connect.begin(origin, "Web");
  await web.unlockFleet(phrase);
  await web.allowFleet({ recipient: web.id, web: true });
  assert.ok(web.canManageFleet && web.authorized);

  const mobile = await Connect.begin(origin, "Phone");
  await mobile.unlockFleet(phrase);
  await mobile.allowFleet({ recipient: mobile.id, mobile: true });
  const resumed = await Connect.restore(mobile.mobileProfile().credentials);
  await resumed.resumeMobile(mobile.mobileProfile().hosts);

  // Web can rename a device and switch Tet home to the online second host.
  await web.refreshFleet();
  await web.setFleetDevice(second.id, { name: "Demeter Prime", kind: "host" });
  await web.saveFleetRoles({ home: second.id });
  const switched = await web.reconcileFleetRoles();
  assert.equal(switched.error, undefined);
  const afterSwitch = await web.refreshFleet();
  assert.equal(afterSwitch.hosts.find(h => h.roles?.home)?.id, second.id);
  const liveTet = routes.filter(r => !r.pending && r.service === "tet");
  assert.ok(liveTet.some(r => r.host === second.id && r.device === web.id));
  assert.ok(!liveTet.some(r => r.host === host.id && r.device === web.id));

  // Paired phone is NOT broken by the Tet home switch: routes() still succeeds without 403.
  const phoneRoutesBeforeUnlock = await resumed.routes(await resumed.status());
  assert.ok(phoneRoutesBeforeUnlock.some(r => r.host === host.id && r.service === "host"));
  assert.ok(!phoneRoutesBeforeUnlock.some(r => r.host === second.id && r.service === "tet"));

  // Web cannot remove a synced browser (sidebar: true), but can remove a non-sidebar device.
  const desktop = await Connect.begin(origin, "Desktop");
  await desktop.unlockFleet(phrase, undefined, { installed: true });
  await desktop.allowFleet({ recipient: desktop.id });
  devices.find(d => d.id === desktop.id).sidebar = true;
  await assert.rejects(web.removeComputer(desktop.id), { status: 403 });

  // Switching Tet home to an offline host is rejected.
  devices.find(d => d.id === host.id).online = false;
  await assert.rejects(web.saveFleetRoles({ home: host.id }), { status: 409 });

  // Mobile session picks up the new Tet home and retains Fleet vault after confirmMobile.
  assert.equal(resumed.canManageFleet, false);
  await assert.rejects(resumed.setFleetDevice(second.id, { name: "Nope", kind: "host" }), { status: 403 });
  const phoneRoutesAfterUnlock = await resumed.confirmMobile(phrase, new AbortController().signal);
  assert.ok(phoneRoutesAfterUnlock.some(r => r.host === second.id && r.service === "tet"));
  assert.ok(resumed.canManageFleet && resumed.authorized);
  await resumed.setFleetDevice(second.id, { name: "Demeter Mobile", kind: "host" });
  const st = await resumed.status();
  assert.equal(st.devices.find(d => d.id === second.id).name, "Demeter Mobile");
});

test("setup with confirmed roles, deferred Tet home, removal, sleeping home and in-place remember key", async t => {
  const { owner, host, phrase, origin, routes, devices, info } = await fleet(t, ["host", "tet", "tools", "storage"]);
  await owner.unlockFleet(phrase, undefined, { installed: true });
  await owner.allowFleet({ recipient: owner.id });

  // Add a second Tet candidate before role review.
  const second = await Connect.begin(origin, "Athena", undefined, { operator: true, services: ["host", "tet", "tools"] });
  await owner.addFleetHost({ id: second.id, services: ["host", "tet", "tools"], name: "Athena", agents: true });

  // Owner can defer choosing Tet home during role review; only Home-dependent routes wait.
  await owner.saveFleetRoles({ home: null, agents: [host.id, second.id], reviewed: [host.id, second.id] });
  const deferred = await owner.reconcileFleetRoles();
  assert.equal(deferred.proposal, undefined);
  assert.equal(routes.filter(r => !r.pending && r.service === "tools").length, 0);

  // Choosing a Tet home later applies immediately without lock/unlock and grants the current desktop.
  await owner.saveFleetRoles({ home: host.id });
  await owner.reconcileFleetRoles();
  await owner.grantComputers(host.id);
  const firstTet = routes.find(r => !r.pending && r.service === "tet" && r.host === host.id && r.device === owner.id);
  assert.ok(firstTet);
  assert.ok(routes.some(r => !r.pending && r.service === "tools" && r.host === second.id && r.device === host.id));

  // Existing route IDs are preserved when granting a newly added computer.
  const third = await Connect.begin(origin, "Hephaistos", undefined, { operator: true, services: ["host", "tools"] });
  await owner.addFleetHost({ id: third.id, services: ["host", "tools"], name: "Hephaistos", agents: true });
  await owner.grantComputers(third.id);
  assert.equal(routes.find(r => !r.pending && r.service === "tet" && r.host === host.id && r.device === owner.id)?.id, firstTet.id);
  assert.ok(routes.some(r => !r.pending && r.service === "host" && r.host === third.id && r.device === owner.id));

  // A sleeping Tet home keeps its saved role during reconciliation.
  devices.find(d => d.id === host.id).online = false;
  await owner.reconcileFleetRoles();
  assert.equal((await owner.refreshFleet()).hosts.find(h => h.roles?.home)?.id, host.id);
  devices.find(d => d.id === host.id).online = true;

  // Contacts on the old home block moving Tet home until withdrawn.
  const peerHome = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  info.people = [{ id: "ccccccccccccccccccccccccccccccccccccccccccc", home: host.id, peer: peerHome, issuer: owner.id }];
  await assert.rejects(owner.saveFleetRoles({ home: second.id }), { status: 409, code: "tet-contacts" });
  delete info.people;

  // Manual removal of the active Tet home leaves the remaining eligible candidate selectable.
  await owner.removeComputer(host.id);
  await owner.removeFleetDevice(host.id);
  const afterRemove = await owner.refreshFleet();
  assert.equal(afterRemove.hosts.find(h => h.roles?.home), undefined);
  await owner.saveFleetRoles({ home: second.id });
  await owner.reconcileFleetRoles();
  await owner.grantComputers(second.id);
  assert.ok(routes.some(r => !r.pending && r.service === "tet" && r.host === second.id && r.device === owner.id));

  // confirmFleet can export a remember key later without locking or unpairing.
  let remembered;
  await owner.confirmFleet(phrase, undefined, { remember: key => { remembered = key; } });
  assert.ok(remembered && remembered.owner === owner.id && remembered.recipient === owner.id);
  const reopened = await Connect.restore(owner.credentials());
  const auto = await reopened.unlockFleet(undefined, undefined, { remembered, installed: true });
  assert.equal(auto.hosts.find(h => h.roles?.home)?.id, second.id);
});

test("createFleetVault accepts confirmed roles and rejects two Tet homes", async t => {
  const { owner, host, phrase, origin, setBox } = await fleet(t, ["host", "tet", "tools"]);
  setBox(null);
  const second = await Connect.begin(origin, "Athena", undefined, { operator: true, services: ["host", "tet", "tools"] });
  const unsealed = await Connect.restore({ ...owner.credentials(), sealed: false }, { originalOwner: true });
  await unsealed.trustOperator(second.id);
  await assert.rejects(unsealed.createFleetVault(phrase, [
    { id: host.id, name: "One", services: ["host", "tet", "tools"], roles: { home: true, agents: true } },
    { id: second.id, name: "Two", services: ["host", "tet", "tools"], roles: { home: true, agents: true } },
  ]), { status: 409 });
  await unsealed.createFleetVault(phrase, [
    { id: host.id, name: "One", services: ["host", "tet", "tools"], roles: { home: true, agents: false } },
    { id: second.id, name: "Two", services: ["host", "tet", "tools"], roles: { home: false, agents: true } },
  ]);
  const opened = await unsealed.unlockFleet(phrase, undefined, { installed: true });
  assert.deepEqual(opened.hosts.find(h => h.id === host.id).roles, { home: true, agents: false });
  assert.deepEqual(opened.hosts.find(h => h.id === second.id).roles, { home: false, agents: true });
  const xhtml = readFileSync(new URL("../overlay/src/zen/migration/settings.inc.xhtml", import.meta.url), "utf8");
  assert.ok(xhtml.includes('id="autoUnlock"'));
  assert.ok(xhtml.includes('id="homeReview"'));
  assert.ok(xhtml.includes('id="manualVerify"'));
});

test("only manager-attested installed desktop host routes open the agent browser channel", async t => {
  const { owner, host, phrase, origin, routes, info } = await fleet(t, ["host", "tet", "storage"]);
  const homeDir = mkdtempSync(join(tmpdir(), "browser-attest-"));
  t.after(() => rmSync(homeDir, { recursive: true }));
  mkdirSync(join(homeDir, "userdata/secrets"), { recursive: true });
  writeFileSync(join(homeDir, "userdata/secrets/browser-operator.bin"), randomBytes(32), { mode: 0o600 });

  // Installed desktop browser gets desktop: true on its host route (and never on tet/storage/manage).
  const desktop = await Connect.begin(origin, "Desktop");
  await desktop.unlockFleet(phrase, undefined, { installed: true });
  await desktop.allowFleet({ recipient: desktop.id });

  // Mobile and web sessions never get desktop: true on their host routes.
  const mobile = await Connect.begin(origin, "Phone");
  await mobile.unlockFleet(phrase);
  await mobile.allowFleet({ recipient: mobile.id, mobile: true });

  const web = await Connect.begin(origin, "Web");
  await web.unlockFleet(phrase);
  await web.allowFleet({ recipient: web.id, web: true });

  // A spoofed desktop flag on the Connect directory route is ignored by the operator.
  for (const r of routes) {
    if (r.device === mobile.id || r.device === web.id) r.desktop = true;
  }

  for (const device of [desktop, mobile, web]) {
    const opened = await device.routes(await device.status());
    const route = opened.find(r => r.side === "device" && r.service === "host" && r.device === device.id);
    assert.ok(route);
    assert.equal(route.desktop === true, device === desktop);
  }

  const operatorRoutes = await host.routes(await host.status(), owner.id);
  const desktopHost = operatorRoutes.find(r => r.device === desktop.id && r.service === "host");
  const desktopTet = operatorRoutes.find(r => r.device === desktop.id && r.service === "tet");
  const mobileHost = operatorRoutes.find(r => r.device === mobile.id && r.service === "host");
  const webHost = operatorRoutes.find(r => r.device === web.id && r.service === "host");

  assert.equal(desktopHost.desktop, true);
  assert.equal(desktopTet.desktop, undefined);
  assert.equal(mobileHost.desktop, undefined);
  assert.equal(mobileHost.web, undefined);
  assert.equal(mobileHost.expires, undefined);
  assert.equal(webHost.desktop, undefined);
  assert.equal(webHost.web, true);

  const probe = route => openBrowserChannel(homeDir, route, { active: true }, () => true,
    { environmentId: "env", personal: true }, { device: route.device, signal: new AbortController().signal });
  assert.ok(probe(desktopHost)?.id);
  assert.equal(probe(mobileHost), undefined);
  assert.equal(probe(webHost), undefined);

  // Adding a new host from a mobile session still attests desktop: true for installed computers.
  await mobile.refreshFleet();
  const second = await Connect.begin(origin, "Second", undefined, { operator: true, services: ["host"] });
  await mobile.addFleetHost({ id: second.id, name: "Second", services: ["host"] });
  await mobile.grantComputers(second.id);
  const secondRoutes = await second.routes(await second.status(), owner.id);
  const grantedDesktop = secondRoutes.find(r => r.device === desktop.id && r.service === "host");
  assert.equal(grantedDesktop.desktop, true);
  assert.ok(probe(grantedDesktop)?.id);

  // Pre-attestation desktop host routes are upgraded in place when an installed desktop runs allowFleet.
  const legacy = await Connect.begin(origin, "Legacy Desktop");
  await legacy.unlockFleet(phrase);
  await legacy.allowFleet({ recipient: legacy.id });
  const beforeUpgrade = (await host.routes(await host.status(), owner.id))
    .find(r => r.device === legacy.id && r.service === "host");
  assert.equal(beforeUpgrade.desktop, undefined);
  assert.equal(probe(beforeUpgrade), undefined);

  // An older Connect server refuses the upgrade. Fleet still opens with the current route.
  info.keepsRoutes = true;
  await legacy.unlockFleet(phrase, undefined, { installed: true });
  await legacy.allowFleet({ recipient: legacy.id });
  assert.ok((await legacy.routes(await legacy.status())).some(r => r.id === beforeUpgrade.id));
  info.keepsRoutes = false;

  await legacy.unlockFleet(phrase, undefined, { installed: true });
  await legacy.allowFleet({ recipient: legacy.id });
  const afterUpgrade = (await host.routes(await host.status(), owner.id))
    .filter(r => r.device === legacy.id && r.service === "host");
  assert.equal(afterUpgrade.length, 1);
  assert.notEqual(afterUpgrade[0].id, beforeUpgrade.id);
  assert.equal(afterUpgrade[0].desktop, true);
  assert.ok(probe(afterUpgrade[0])?.id);
});

// Automatic unlock never grants, so a browser paired before the attestation kept its old route and every tab
// it shared was refused until somebody locked Fleet and typed the passphrase again.
test("typing the passphrase in an open Fleet attests a browser that unlocks automatically", async t => {
  const { origin, owner, host, phrase } = await fleet(t, ["host"]);
  const laptop = await Connect.begin(origin, "Laptop");
  await laptop.unlockFleet(phrase);
  await laptop.allowFleet({ recipient: laptop.id });
  let unlock;
  await laptop.unlockFleet(phrase, undefined, { installed: true, remember: key => { unlock = key; } });
  const hostRoutes = async () => (await host.routes(await host.status(), owner.id))
    .filter(r => r.device === laptop.id && r.service === "host");

  let profile = { credentials: laptop.credentials(), local: { active: true, paused: true, issued: {} } }, tick;
  const sync = await desktopSync({
    connectRoutes: async () => true,
    setTimeout(fn, delay) { if (!delay) tick = fn; },
    IOUtils: {
      async getChildren() { return []; }, async setPermissions() {},
      async exists(file) { return file.includes("device") || !!unlock; },
      async readJSON(file) { return { value: file.includes("device") ? profile : unlock }; },
      async writeJSON(file, { value }) {
        if (file.includes("device")) profile = value;
        else unlock = value;
      },
      async remove() { unlock = undefined; },
    },
  });
  await tick();
  assert.ok(sync.fleet);
  const [before] = await hostRoutes();
  assert.equal(before.desktop, undefined);
  assert.deepEqual([...sync.phraseNeeds], ["tabs"]);
  await sync.dismissPhraseNeeds();
  assert.deepEqual([[...sync.phraseNotice], [...sync.phraseNeeds]], [[], ["tabs"]]);
  assert.equal(sync.desktopHost(before.id), undefined);

  await sync.confirmFleet(phrase);
  const after = await hostRoutes();
  assert.equal(after.length, 1);
  assert.equal(after[0].desktop, true);
  assert.equal(sync.desktopHost(after[0].id), host.id);
  assert.deepEqual([...sync.phraseNeeds], []);
});

// Saved sessions and automatic unlock can't take what a computer starts to offer after an update.
test("every client asks for the passphrase once when its computers offer something new", async t => {
  const { origin, host, phrase, routes, info } = await fleet(t, ["host", "storage"]);
  const clients = {};
  for (const kind of ["mobile", "web", "installed"]) {
    const client = await Connect.begin(origin, kind);
    let remembered;
    await client.unlockFleet(phrase, undefined,
      kind === "installed" ? { installed: true, remember: key => { remembered = key; } } : {});
    await client.allowFleet({ recipient: client.id, ...(kind !== "installed" && { [kind]: true }) });
    const hosts = kind === "installed" ? null : (kind === "web" ? client.webProfile() : client.mobileProfile()).hosts;
    clients[kind] = { remembered, credentials: client.credentials(), hosts };
  }
  const resume = async (kind, old) => {
    const { credentials, hosts, remembered } = clients[kind];
    const client = await Connect.restore(credentials);
    if (kind === "installed") await client.unlockFleet(undefined, undefined, { installed: true, remembered });
    else await client[kind === "web" ? "resumeWeb" : "resumeMobile"](
      old ? hosts.map(h => ({ ...h, services: ["host"] })) : hosts);
    return client;
  };
  const ask = async client => {
    const status = await client.status();
    return client.phraseNeeds(status, await client.routes(status));
  };
  for (const kind of Object.keys(clients)) {
    const { id } = await Connect.restore(clients[kind].credentials);
    assert.deepEqual(await ask(await resume(kind)), [], kind);
    // The grants of an older version did not have this service.
    routes.splice(routes.findIndex(r => r.device === id && r.service === "storage"), 1);
    const client = await resume(kind, true);
    assert.deepEqual(await ask(client), ["access"], kind);
    if (kind === "installed") await client.confirmFleet(phrase);
    else await client[kind === "web" ? "confirmWeb" : "confirmMobile"](phrase);
    assert.ok(routes.some(r => r.device === id && r.host === host.id && r.service === "storage"), kind);
    assert.deepEqual(await ask(client), [], kind);
  }

  // An older Connect server keeps the old route, so the passphrase would change nothing the next time either.
  const old = await Connect.begin(origin, "Old");
  await old.unlockFleet(phrase);
  await old.allowFleet({ recipient: old.id });
  await old.unlockFleet(phrase, undefined, { installed: true });
  assert.deepEqual(await ask(old), ["tabs"]);
  info.keepsRoutes = true;
  await old.confirmFleet(phrase);
  assert.deepEqual(await ask(old), []);
  const later = await Connect.restore(old.credentials());
  await later.unlockFleet(phrase, undefined, { installed: true });
  assert.deepEqual(await ask(later), []);
});

test("a standing choice travels only on the scoped subscription and never retries a dropped stream", async () => {
  const { serveTabs } = await import("../build/seszat/client/browser.mjs");
  const scope = { threadId: "work", runId: "run", access: "control" };
  const host = { environmentId: "computer", ready: true };
  for (const standing of [undefined, { claimedAt: 123 }]) {
    const calls = [], frames = [];
    const client = {
      async *stream(method, input) {
        calls.push(input);
        yield { type: "connected", connectionId: "socket" };
      },
    };
    const grant = { standing, client, current: () => true, expires: Date.now() + 60000,
      browserId: "browser", personalTab: false, onReady() {}, ready: Promise.withResolvers() };
    await serveTabs(host, { proof: "fixture", scope }, async (name, args) => {
      frames.push({ name, args });
      return true;
    }, () => {}, new AbortController().signal, grant);
    assert.equal(calls.length, 1);
    assert.equal("standing" in calls[0], !!standing);
    assert.deepEqual(calls[0].standing, standing);
    assert.deepEqual(calls[0].scope, scope);
    assert.deepEqual(frames, [{ name: "browserStarted", args: { environmentId: host.environmentId,
      scope, browserId: grant.browserId, personalTab: false } }]);
  }
});
