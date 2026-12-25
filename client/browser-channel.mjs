// SPDX-License-Identifier: MPL-2.0
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Called only for an attested installed desktop host after the operator verifies both peers.
// A new opening invalidates even a prepared approval for the same route.
export function openBrowserChannel(home, route, channel, current, host, { device, signal }) {
  return browserOpening(home, route.id, host, device, signal, () => channel.active && current() &&
    route.side === "host" && route.mode === "control" && route.service === "host" && route.desktop === true &&
    !route.web && route.expires === undefined && device === route.device);
}

export function browserOpening(home, idOfRoute, host, device, signal, current) {
  const { environmentId } = host;
  const person = host.person?.subject ?? null;
  const live = () => current() && !signal.aborted && host.environmentId === environmentId &&
    (host.person ? person && host.person.subject === person : person === null && host.personal === true);
  if (!environmentId || !/^[\w-]{43}$/.test(device) || !live()) return;
  const id = randomBytes(32).toString("base64url");
  return {
    id,
    open(address, ticket, grant) {
      const { opening, routeId, browserId, threadId, runId, access } = grant;
      if (!ticket || !live() || opening !== id || routeId !== idOfRoute || grant.environmentId !== environmentId ||
          grant.person !== person || !/^[a-f0-9]{64}$/.test(browserId) || !["watch", "control"].includes(access) ||
          typeof threadId !== "string" || !threadId || typeof runId !== "string" || !runId) return;
      const key = readFileSync(join(home, "userdata/secrets/browser-operator.bin"));
      if (key.length !== 32) return;
      const expires = Date.now() + 60_000;
      const signature = createHmac("sha256", key).update(JSON.stringify([
        ticket, opening, device, expires, environmentId, person, browserId, threadId, runId, access,
      ])).digest("hex");
      const ws = new WebSocket(address, { headers: { "x-seszat-browser": [id, device, expires, signature].join(".") } });
      const stop = () => ws.close();
      signal.addEventListener("abort", stop, { once: true });
      ws.addEventListener("close", () => signal.removeEventListener("abort", stop), { once: true });
      ws.addEventListener("message", event => {
        if (!live()) { event.stopImmediatePropagation(); stop(); }
      });
      return ws;
    },
  };
}
