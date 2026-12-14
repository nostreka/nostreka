// SPDX-License-Identifier: MPL-2.0
import { connect } from "./host.mjs";
import { contactGrant } from "../shared/remote.mjs";
import { fail, granted, requirePersonal } from "../shared/seszat.mjs";

export async function serveContact(channel, device, home, tet) {
  const generation = home.generation;
  const current = () => home.ready && granted(home) && generation === home.generation;
  if (!current()) return channel.close();
  if (!home.person) await requirePersonal(home.client);
  if (!current()) return channel.close();
  servePage(channel, device, null, tet, current);
}

// Each grant owns a separate workspace, even when both services run on one computer.
export function servePage(channel, device, host, tet, current = () => true) {
  if (Boolean(host) === Boolean(tet)) throw new Error("Serve exactly one host or Tet home.");
  const client = { id: device };
  const lifetime = new AbortController();
  const authorized = c => c === client && !lifetime.signal.aborted && current();
  const app = connect({ hosts: host ? [host] : [], tet: tet && contactGrant(tet) }, authorized, channel.close);
  serve(channel, (action, data, signal) => {
    if (!authorized(client)) return channel.close();
    if (action === "navigation") return app.navigation(client);
    if (action === "open") return app.open(client, data, signal);
    if (action === "resolve" && host) return app.resolve(data.ref);
    return app.request(client, action, data, signal);
  }, app.dispose, lifetime);
}

function serve(channel, run, dispose, lifetime = new AbortController()) {
  channel.onclose = () => { lifetime.abort(); dispose(); };
  let count = 0;
  async function handle({ request, action, data }) {
    if (!Number.isSafeInteger(request) || ++count > 32) return channel.close();
    let reply;
    try {
      const value = await run(action, data, lifetime.signal);
      reply = { request, status: 200, value };
    } catch (error) {
      const safe = [400, 401, 403, 404, 409, 410, 413, 429, 502, 503].includes(error.status);
      reply = { request, status: safe ? error.status : 500, error: safe ? error.message : "Request failed." };
    } finally { count--; }
    if (!lifetime.signal.aborted) await channel.send(reply);
  }
  channel.onmessage = message => handle(message).catch(() => channel.close());
}
