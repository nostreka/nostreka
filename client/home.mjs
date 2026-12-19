// SPDX-License-Identifier: MPL-2.0
import http from "node:http";
import https from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { endpoint, fail } from "../shared/seszat.mjs";

// Post one call to Tet's /call. Resolves with the HTTP status and the JSON body.
export function tetRequest({ url, socket, token }) {
  if (!token || Boolean(url) === Boolean(socket)) fail(400, "Missing Tet connection.");
  const origin = url && new URL(endpoint(url));
  const transport = origin?.protocol === "https:" ? https : http;
  const target = socket ? { socketPath: socket } : { hostname: origin.hostname, port: origin.port || undefined };
  return (body, signal) => new Promise((resolve, reject) => {
    const req = transport.request({ ...target, path: "/call", method: "POST", signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks).toString()) });
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

// A remote home (shared/remote.mjs) supplies `request` instead of an address and token.
export function connectHome(spec, onChange) {
  const post = spec.request ?? tetRequest(spec);
  const stopped = new AbortController();

  async function request(method, spaceId, params, signal) {
    const deadline = AbortSignal.timeout(method === "changes" || method === "contact" ? 35000 : 180000);
    const combined = AbortSignal.any([stopped.signal, deadline, ...(signal ? [signal] : [])]);
    const { status, data } = await post({ method, spaceId, params }, combined);
    if (status !== 200) fail(status, data.error || "Tet is unavailable.");
    return data;
  }

  async function observe() {
    let after;
    let offline = false;
    while (!stopped.signal.aborted) {
      try {
        const { revision } = await request("changes", "personal", { after });
        if (after !== revision || offline) onChange({ ready: true });
        after = revision;
        offline = false;
      } catch (error) {
        if (stopped.signal.aborted) break;
        const denied = [401, 403].includes(error.status);
        if (!offline || denied) onChange({ ready: false, denied });
        if (denied) break;
        offline = true;
        await delay(4000, undefined, { signal: stopped.signal }).catch(() => {});
      }
    }
  }

  if (onChange) void observe();
  return {
    async call(method, spaceId, params = {}, signal) {
      const data = await request(method, spaceId, params, signal).catch(error => {
        if (error.status || signal?.aborted) throw error;
        fail(503, "Tet is offline. Your draft is still here.");
      });
      return data.value;
    },
    transport: () => spec.transport?.() ?? { mode: "local", relayLimited: false, retryAt: null },
    close: () => stopped.abort(),
  };
}

// Poll Tet even before its first message, without opening a session on the home's engine.
export function followContact(home, spaceId, focusId, update, denied) {
  let controller, first, hasOlder;
  function stop() { controller?.abort(); }
  async function watch(through, older = false) {
    let target = !older && through;
    stop();
    controller = new AbortController();
    const { signal } = controller;
    let after;
    while (!signal.aborted) {
      try {
        const page = await home.call("contact", spaceId, { after, through, older }, signal);
        if (signal.aborted) return;
        after = page.version;
        if (!page.messages) continue;
        first = page.messages[0]?.id;
        if (target) {
          if (page.messages.some(row => row.id === target)) page.focusId = target;
          else page.error = "The linked message is no longer available.";
          target = undefined;
        }
        hasOlder = page.hasOlder;
        through = first;
        older = false;
        update(page);
      } catch (error) {
        if (signal.aborted) return;
        if ([401, 403, 404].includes(error.status)) return denied();
        update(null);
        after = undefined;
        await delay(3500, undefined, { signal }).catch(() => {});
      }
    }
  }
  void watch(focusId);
  return { stop, focus: id => void watch(id), older() {
    if (!hasOlder || !first) return false;
    void watch(first, true);
    return true;
  } };
}
