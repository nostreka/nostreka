// SPDX-License-Identifier: MPL-2.0
import http from "node:http";
import https from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { endpoint, fail } from "../shared/seszat.mjs";

export function connectHome({ url, socket, token }, onChange) {
  if (!token || Boolean(url) === Boolean(socket)) fail(400, "Missing Tet connection.");
  const origin = url && new URL(endpoint(url));
  const transport = origin?.protocol === "https:" ? https : http;
  const target = socket ? { socketPath: socket } : { hostname: origin.hostname, port: origin.port || undefined };
  const stopped = new AbortController();

  function request(method, spaceId, params, signal) {
    const deadline = AbortSignal.timeout(method === "changes" ? 35000 : 180000);
    const combined = AbortSignal.any([stopped.signal, deadline, ...(signal ? [signal] : [])]);
    return new Promise((resolve, reject) => {
      const req = transport.request({ ...target, path: "/call", method: "POST", signal: combined,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      }, async response => {
        try {
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          const data = JSON.parse(Buffer.concat(chunks).toString());
          if (response.statusCode !== 200) fail(response.statusCode, data.error || "Tet is unavailable.");
          resolve(data);
        } catch (error) { reject(error); }
      });
      req.on("error", reject);
      req.end(JSON.stringify({ method, spaceId, params }));
    });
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
    close: () => stopped.abort(),
  };
}
