// SPDX-License-Identifier: MPL-2.0
import { connect } from "./host.mjs";

// The web page can use only the same view operations as the local web app.
// A separate workspace per grant keeps views and picked files isolated.
export function servePage(channel, device, host, tet) {
  const client = { id: device };
  const lifetime = new AbortController();
  const app = connect({ hosts: [host], tet }, c => c === client && !lifetime.signal.aborted);
  channel.onclose = () => { lifetime.abort(); app.dispose(); };
  let count = 0;
  async function handle({ request, action, data }) {
    if (!Number.isSafeInteger(request) || ++count > 32) return channel.close();
    let reply;
    try {
      const value = action === "navigation" ? app.navigation() : action === "open" ? await app.open(client, data) :
        await app.request(client, action, data, lifetime.signal);
      reply = { request, status: 200, value };
    } catch (error) {
      const safe = [400, 401, 403, 404, 409, 410, 413, 429, 502, 503].includes(error.status);
      reply = { request, status: safe ? error.status : 500, error: safe ? error.message : "Request failed." };
    } finally { count--; }
    if (!lifetime.signal.aborted) await channel.send(reply);
  }
  channel.onmessage = message => handle(message).catch(() => channel.close());
}
