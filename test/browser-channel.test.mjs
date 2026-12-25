// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openBrowserChannel } from "../client/browser-channel.mjs";

// A retained route or a stale hello must never let a revoked operator forward another action.
test("only the current permanent host opening can bind a browser socket", t => {
  const home = mkdtempSync(join(tmpdir(), "browser-operator-"));
  t.after(() => rmSync(home, { recursive: true }));
  mkdirSync(join(home, "userdata/secrets"), { recursive: true });
  writeFileSync(join(home, "userdata/secrets/browser-operator.bin"), randomBytes(32), { mode: 0o600 });
  t.mock.property(globalThis, "WebSocket", class extends EventTarget {
    constructor(url, options) {
      super();
      assert.ok(options.headers["x-seszat-browser"]);
    }
    close() { this.closed = true; }
  });
  const device = randomBytes(32).toString("base64url");
  const route = { side: "host", service: "host", mode: "control", id: "route", device, desktop: true };
  const host = { environmentId: "host", person: { subject: "alice" } };
  const channel = { active: true };
  const controller = new AbortController();
  let live = true;
  const start = changes => openBrowserChannel(home, { ...route, ...changes }, channel,
    () => live, host, { device, signal: controller.signal });
  for (const change of [{ service: "tet" }, { service: "tools" }, { web: true }, { device: "other" },
    { desktop: undefined }, { desktop: false }, { desktop: "true" },
    { expires: Date.now() + 60000 }]) assert.equal(start(change), undefined);
  const first = start();
  const grant = { opening: first.id, routeId: route.id, environmentId: "host", person: "alice",
    browserId: "a".repeat(64), threadId: "thread", runId: "run", access: "watch" };
  const open = (binding, change) => binding.open("ws://127.0.0.1/ws", "ticket", { ...grant, ...change });
  assert.equal(open(start()), undefined);
  assert.equal(open(first, { person: "other" }), undefined);
  assert.equal(open(first, { environmentId: "other" }), undefined);
  const socket = open(first);
  socket.addEventListener("message", () => assert.fail("stale action"));
  live = false;
  socket.dispatchEvent(new Event("message"));
  assert.equal(socket.closed, true);
  assert.equal(open(first), undefined);
});
