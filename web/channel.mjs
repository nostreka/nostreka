// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { connect, upload } from "./host.mjs";
import { connectHome } from "../client/home.mjs";
import { validPoint } from "../client/transcript.mjs";
import { fail, granted, requirePersonal } from "../shared/seszat.mjs";

export function webIdentity(device, { environmentId, person }) {
  return createHash("sha256").update(JSON.stringify([device, environmentId, person?.subject])).digest("base64url");
}

// A standalone home handles only the contact. Its own Seszat connection is
// never used to populate the browser's host list or read a transcript.
export async function serveContact(channel, device, home, tet) {
  if (!home.ready || !granted(home)) return channel.close();
  const generation = home.generation;
  if (!home.person) await requirePersonal(home.client);
  const hostRoute = await channel.bindHost(webIdentity(device, home));
  const contact = connectHome(tet);
  serve(channel, async (action, data, signal) => {
    if (!home.ready || !granted(home) || generation !== home.generation) {
      channel.close();
      fail(503, "Tet is offline.");
    }
    if (action === "navigation") {
      const { contacts, spaces } = await contact.call("catalog", "personal", { threads: [] }, signal);
      return { hostRoute, homeId: home.environmentId,
        contacts: contacts.map(({ spaceId, ref }) => ({ spaceId, threadId: ref.threadId })),
        spaces: spaces.map(({ id, name, archived }) => ({ id, name, archived })) };
    }
    if (action !== "call" || data.method !== "send") fail(400, "Unknown contact action.");
    const { text, files = [], commandId, spaceId, targetRunId } = data.params;
    if (targetRunId !== undefined && (typeof targetRunId !== "string" || !targetRunId)) fail(400, "Invalid run.");
    if (!Array.isArray(files)) fail(400, "Invalid attachments.");
    const { preview } = data.params;
    if (preview && (!validPoint(preview.point) || typeof preview.text !== "string")) fail(400, "Invalid feedback.");
    const { ref } = await contact.call("sendTet", spaceId, { text, files: files.map(upload), commandId, targetRunId, preview,
      visibleThreads: [] }, signal);
    return { threadId: ref.threadId, environmentId: ref.environmentId };
  }, contact.close);
}

// The web page can use only the same view operations as the local web app.
// A separate workspace per grant keeps views and picked files isolated.
export function servePage(channel, device, host, tet) {
  const client = { id: device };
  const lifetime = new AbortController();
  const app = connect({ hosts: [host], tet }, c => c === client && !lifetime.signal.aborted, channel.close);
  serve(channel, (action, data, signal) => action === "navigation" ? app.navigation() :
    action === "open" ? app.open(client, data) : app.request(client, action, data, signal), app.dispose, lifetime);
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
