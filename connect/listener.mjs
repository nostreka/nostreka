// SPDX-License-Identifier: MPL-2.0
import { join } from "node:path";
import { createSeszatClient } from "@seszat/sdk";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { connectHome } from "../client/home.mjs";
import { openBrowserChannel } from "../client/browser-channel.mjs";
import { readResource, threadReadSocket } from "../client/thread-read.mjs";
import { requirePerson, requirePersonal } from "../shared/seszat.mjs";
import { answerLinkRequest } from "../shared/host-grant.mjs";
import { serveProviders } from "../shared/providers.mjs";
import { hostUpdate } from "./updates.mjs";
import { hostAddons } from "./addons.mjs";
import { hostSettingsSync } from "./settings-sync.mjs";
import { peerStatus } from "./peer.mjs";
import { serveDevice } from "../web/channel.mjs";
import { attach } from "../web/host.mjs";
import { localPullActions } from "./pull-actions.mjs";
import { localDeliveryTool } from "./delivery-tool.mjs";
import { localReleaseJobs, offered, releaseJobs } from "./release-jobs.mjs";
import { serveWork } from "./work.mjs";
import { guidanceEditor, serveGuidance } from "./guidance.mjs";

// Each channel owns a separate scoped session. The monitor verifies the
// running installation and revokes that session on EOF, including a crash.
export async function serve(home, saved, existing, route, channel, current, onHostHello, receiver, tetNotifications) {
  const { hostOnly, environmentId, credentials } = saved;
  if (!current() || route.side !== "host" || (existing && route.service === "manage") ||
      !(hostOnly ? ["host", "tools", "manage"] : ["host", "tet", "guidance", "manage"]).includes(route.service)) {
    return channel.close();
  }
  const link = existing ? null : await attach(home, hostOnly, environmentId, () => channel.close(), {
    ownerSession: route.service === "host", manage: route.service === "manage" && "settings",
  });
  const host = existing ? { ...await existing.acquire(route, current) } : { name: credentials.name, environmentId,
    url: link.frame.origin, auth: { type: "bearer", token: link.frame.access }, personal: true };
  const tet = link?.frame.tet;
  const expiry = Date.parse(host.person?.expiresAt ?? host.expiresAt ?? link?.frame.expiresAt);
  if (Number.isFinite(expiry)) channel.expires = expiry;
  const release = () => link?.close();
  if (!current()) return release();
  try {
    await serveHost({ home, saved, route, channel, current, host, tet, external: !!existing,
      release, onHostHello, receiver, tetNotifications });
  } catch (error) {
    if (existing && current()) existing.release(route.id)?.catch(() => {});
    channel.close();
    throw error;
  }
}

// Serves one confirmed channel with the session acquired for its grant. The
// Rust listener runs this through connect/worker.mjs. A failure leaves the
// channel open so the caller can release the session first.
// `notifications(device, key)` keeps a phone's host notification key (connect/notifier.mjs);
// `tetNotifications(device, key)` keeps its Tet notification key (tet/notifier.mjs).
export async function serveHost({ home, saved, route, channel, current, host, tet, external, release, onHostHello, receiver,
  gitSources, notifications, tetNotifications }) {
  const { environmentId } = saved;
  if (route.service === "manage") {
    const { sessionManager, id, device, web } = route;
    if (!current() || route.side !== "host" || (sessionManager ? typeof web !== "boolean" : web !== undefined) ||
        route.expires !== undefined || route.tetRouteId !== undefined ||
        host.environmentId !== environmentId) {
      release?.();
      throw new Error("Invalid management grant.");
    }
    // Both directory implementations pin this public key before passing the grant to the listener.
    const verify = sessionManager && (async (challenge, box) => {
      const operator = await Connect.restore(saved.credentials);
      const purpose = `fleet/1/critical/${id}/${route.host}/${device}/manage/${challenge}`;
      const { until } = await operator.unwrap({ sender: sessionManager, box }, purpose);
      return until;
    });
    return serveProviders(channel, host, current, release, {
      hostUpdate, hostAddons: (method, input) => hostAddons(home, method, input),
      hostSettingsSync: (method, input) => hostSettingsSync(home, method, input), verify,
      answerLink: sessionManager ? undefined : (input, signal) => answerLinkRequest(saved.home ?? home, host, input, signal),
    });
  }
  const access = new AbortController();
  let probe;
  channel.onclose = () => {
    access.abort();
    void probe?.close();
    release?.();
  };
  const webSocketConstructor = route.service === "host" && route.mode === "control" && route.device
    ? threadReadSocket(saved.home ?? home, host, route.device) : undefined;
  probe = createSeszatClient({ url: host.url, auth: host.auth, expectedEnvironmentId: environmentId,
    webSocketConstructor, reconnect: { enabled: false } });
  await probe.connect();
  if (host.person) host.environmentOwnerSubject = await requirePerson({ client: probe, ...host }, fetch,
    AbortSignal.any([access.signal, AbortSignal.timeout(12000)]));
  else await requirePersonal(probe);
  if (route.service === "host") host.peerStatus = peerStatus(home, saved, host.environmentOwnerSubject);
  if (!current()) return channel.close();
  if (route.service === "guidance") {
    await serveGuidance(channel, route, tet, current);
  } else if (route.service === "tools") {
    serveWork(channel, join(home, "userdata/secrets/work.sqlite"), route.id, {
      ...host, client: probe, ready: true,
      pullActions: db => localPullActions(db, saved.home ?? home, environmentId, host.person?.subject),
      releaseJobs: { names: () => releaseJobs(saved.home ?? home).jobs, run: db => localReleaseJobs(db, saved.home ?? home) },
      deliveryTool: { offers: () => offered(saved.home ?? home), tool: localDeliveryTool(saved.home ?? home) },
      ...(receiver && { guidance: receiver, peer: route.device }),
      ...(gitSources && { gitSources }),
    });
  } else {
    if (webSocketConstructor) {
      host.readThreadResource = async (input, signal) => {
        if (!current()) throw new Error("Host disconnected.");
        const value = await readResource(probe, input, AbortSignal.any([signal, access.signal]));
        if (!current()) throw new Error("Host disconnected.");
        return value;
      };
    }
    // Only a device that stays paired can receive notifications. Its key goes with its route,
    // and host and Tet notifiers stay separate so one route can never write the other's keys.
    const permanent = !route.web && route.expires === undefined;
    const service = route.service === "tet"
      ? { tet, client: probe, current,
        guidance: permanent || route.web ? await guidanceEditor(tet, route.device, current, { permanent }) : undefined,
        ...(tetNotifications && permanent && { notifications: key => tetNotifications(route.device, key) }) }
      : { host, client: probe, current, ...(notifications && permanent && { notifications: key => notifications(route.device, key) }) };
    // Only a manager-attested installed desktop host grant can bind a native
    // session. Neither the hello frame nor the directory supplies it.
    const device = route.device;
    if (onHostHello === undefined) onHostHello = openBrowserChannel.bind(null, saved.home ?? home);
    const confirmed = service.host && route.desktop === true && !route.web && route.expires === undefined && onHostHello
      ? () => { channel.browser = onHostHello(route, channel, current, host, { device, signal: access.signal }); }
      : undefined;
    serveDevice(channel, device, { ...service, web: route.web }, current, confirmed);
  }
}

// One local observer per visible service. Only a coalesced change bit ever
// reaches control. Titles, message previews and searches stay end to end.
export async function observe(home, saved, existing, service, signal, hint) {
  const lifetime = new AbortController();
  signal = AbortSignal.any([signal, lifetime.signal]);
  const { hostOnly, environmentId } = saved;
  const link = existing ? null : await attach(home, hostOnly, environmentId, () => lifetime.abort());
  let client, contact;
  try {
    signal.throwIfAborted();
    if (service === "tet") {
      contact = connectHome(link.frame.tet, hint);
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return;
    }
    const host = existing ? await existing.acquire({ id: ":navigation" }, () => !signal.aborted) :
      { url: link.frame.origin, auth: { type: "bearer", token: link.frame.access }, personal: true };
    signal.throwIfAborted();
    client = createSeszatClient({ url: host.url, auth: host.auth, expectedEnvironmentId: environmentId,
      reconnect: { enabled: false } });
    await client.connect();
    if (host.person) await requirePerson({ client, ...host }, fetch, signal);
    else await requirePersonal(client);
    for await (const _ of client.shell.subscribe({ signal, omitIdleSubagents: true, omitOlderSettled: true })) hint();
  } finally {
    contact?.close();
    await client?.close();
    link?.close();
    await existing?.release(":navigation");
  }
}
