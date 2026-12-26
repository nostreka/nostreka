// SPDX-License-Identifier: MPL-2.0
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WS_METHODS } from "@seszat/contracts";
import { endpoint, fail, granted } from "../shared/seszat.mjs";

// Never install this constructor on an SDK socket opened by the relay. The
// local broker has a private pipe instead of a Fleet key, unique to this launch.
export function threadReadSocket(home, host, device = randomBytes(32).toString("base64url")) {
  const target = endpoint(host.url, true).replace(/^http/, "ws");
  const person = host.person?.subject ?? null;
  const { environmentId } = host;
  // An independently installed server without the operator key still serves conversations.
  let key;
  try { key = readFileSync(join(home, "userdata/secrets/thread-read-operator.bin")); }
  catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (key.length !== 32) fail(403, "Invalid host connection.");
  return address => {
    const url = new URL(address);
    const tickets = url.searchParams.getAll("wsTicket");
    if (url.origin !== target || url.pathname !== "/ws" || tickets.length !== 1 || !tickets[0] ||
        !environmentId || (!person && !host.personal) || !/^[\w-]{43}$/.test(device)) fail(403, "Invalid host connection.");
    const expires = Date.now() + 60_000;
    const signature = createHmac("sha256", key).update(JSON.stringify([
      "thread.readResource", tickets[0], device, expires, environmentId, person,
    ])).digest("hex");
    return new WebSocket(address, { headers: { "x-seszat-thread-read": [device, expires, signature].join(".") } });
  };
}

export async function readResource(client, input, signal) {
  signal.throwIfAborted();
  const value = await client.rpc(WS_METHODS.threadReadResource, input, signal).catch(() => {
    signal.throwIfAborted();
    fail(403, "File access unavailable.");
  });
  signal.throwIfAborted();
  if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) fail(413, "Result too large.");
  return value;
}

// Regranting the same live route must never revive a pending read or preview.
export function bindThreadReads(host, read, allowed = () => true) {
  const lifetime = host.controller.signal;
  let access;
  function refresh() {
    const enabled = !lifetime.aborted && host.ready && granted(host) && allowed();
    if (!enabled) {
      const old = access;
      access = undefined;
      host.threadReadSignal = undefined;
      host.readThreadResource = undefined;
      old?.abort();
      return;
    }
    if (access) return;
    access = new AbortController();
    const scope = access.signal;
    host.threadReadSignal = scope;
    host.readThreadResource = async (input, signal) => {
      const request = signal ? AbortSignal.any([signal, scope]) : scope;
      const check = () => {
        request.throwIfAborted();
        if (!allowed() || !host.ready || !granted(host) || !(host.readThread?.(input.threadId) ?? host.threads.get(input.threadId))) {
          fail(403, "Thread file access ended.");
        }
      };
      check();
      const value = await read(input, request);
      check();
      return value;
    };
  }
  host.refreshThreadReads = refresh;
  lifetime.addEventListener("abort", refresh, { once: true });
  refresh();
}
