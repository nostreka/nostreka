// SPDX-License-Identifier: MPL-2.0
import { WS_METHODS } from "@seszat/contracts";
import { isLoopbackUrl } from "@seszat/sdk";
import { remoteOrigin } from "../shared/remote.mjs";
import { fail } from "../shared/seszat.mjs";

const direct = host => host.url !== remoteOrigin;
const originOf = url => URL.canParse(url) ? new URL(url).origin : undefined;

// Loopback names whichever computer opens it, so another one cannot use it to reach this host.
function addresses(host) {
  const urls = (host.config?.directEndpoints ?? []).map(endpoint => endpoint.httpBaseUrl);
  if (direct(host)) urls.push(host.url);
  return [...new Set(urls)].filter(url => !isLoopbackUrl(url));
}

export const cardReads = {
  link: async ({ client }) => (await client.rpc(WS_METHODS.peerLinksNames, {})).links,
  handoff: async ({ client }, threadId) => (await client.rpc(WS_METHODS.threadHandoffOptions, { threadId })).options,
};

// The view gets names and choices, never an address or a pairing code.
export function cardChoices(card, read, hosts, host) {
  if (!read || read.error) return { ...card, unavailable: read?.error };
  if (card.kind === "handoff") return { ...card, machines: read.map(option => {
    const { environmentId, reason, reasonCode, projectSelectionRequired } = option;
    const label = hosts.get(environmentId)?.name ?? option.label;
    if (!projectSelectionRequired) return { environmentId, label, reason, reasonCode };
    const projects = new Map((option.projectChoices ?? []).map(project => [project.id, project]));
    for (const project of hosts.get(environmentId)?.projects ?? []) if (!project.archivedAt) projects.set(project.id, project);
    const addProject = option.addProject;
    const detail = addProject ? undefined : reason;
    return { environmentId, label, addProject, detail, reasonCode,
      reason: !projects.size && !addProject ? reason || "Update Nostreka AI on this computer." : undefined, projects: [...projects.values()].map(({ id, title, workspaceRoot }) => ({ id, title, workspaceRoot })) };
  }) };
  const linked = new Set(read.map(link => link.environmentId));
  const machines = read.map(({ environmentId, label }) =>
    ({ environmentId, label: hosts.get(environmentId)?.name ?? label, linked: true }));
  for (const row of hosts.values()) {
    if (row === host || linked.has(row.environmentId)) continue;
    if (row.routeId || row.browserRouteId || !direct(row)) {
      machines.push({ environmentId: row.environmentId, label: row.name, fleet: true, offline: !row.ready,
        peerStatus: row.peerStatus ?? "update" });
    } else if (row.ready && addresses(row).length) {
      machines.push({ environmentId: row.environmentId, label: row.name });
    }
  }
  // Two computers on separate networks can share a private address, so only a single match names one.
  const named = card.url ? [...hosts.values()].filter(row => addresses(row).some(url => originOf(url) === originOf(card.url))) : [];
  return { ...card, machines, peerStatus: host.peerStatus,
    ...(card.url && { environmentId: named.length === 1 ? named[0].environmentId : undefined }) };
}

async function linkAnswer(card, { environmentId, url, access, pairingCode }, hosts) {
  if (card.machines?.some(row => row.environmentId === environmentId && row.linked)) return { type: "use-existing", environmentId };
  if (!environmentId) return { type: "link", urls: [card.url ?? url], access, pairingCode };
  const target = hosts.get(environmentId);
  if (target && (target.routeId || !direct(target))) fail(409, "Check the link switches for both computers in Fleet.");
  if (!target?.ready) fail(409, "That computer is offline.");
  if (!pairingCode) {
    if (!direct(target)) fail(400, "Paste a pairing code from that computer.");
    ({ credential: pairingCode } = await target.client.createPairingCredential({ purpose: "peer-link", access, label: "Nostreka link" })
      .catch(() => fail(400, "Paste a pairing code from that computer.")));
  }
  return { type: "link", environmentId, label: target.ownName ?? target.name, urls: addresses(target), access, pairingCode };
}

const known = new Set(["SecretRequestError", "PeerLinkRequestError", "ThreadHandoffError", "EnvironmentAuthorizationError"]);

export async function answerCard(card, threadId, params, hosts, host, answerLink) {
  const target = { threadId, ...(card.id && { turnItemId: card.id }) };
  const { dismiss, values, environmentId, projectId } = params;
  const decline = { type: "decline" };
  try {
    if (card.kind === "handoff") {
      if (dismiss) return await host.client.rpc(WS_METHODS.threadHandoffCancel, target);
      const { addProject, handoffId, excludePersonalGuidance } = params;
      return await host.client.rpc(WS_METHODS.threadHandoffStart, { ...target, environmentId,
        ...(addProject ? { addProject } : projectId && { projectId }), ...(handoffId && { handoffId }),
        ...(excludePersonalGuidance && { excludePersonalGuidance: true }) });
    }
    if (card.kind === "secret") await host.client.rpc(WS_METHODS.secretsAnswerRequest, { ...target,
      answer: dismiss ? decline : { type: "save", ...(card.fields ? { values } : { secret: values[""] }) } });
    else {
      const answer = dismiss ? decline : await linkAnswer(card, params, hosts);
      if (answer.type === "link") {
        if (!answerLink) fail(403, "Unlock Fleet on an installed computer to make a new link.");
        await answerLink(host, { ...target, answer });
      } else {
        await host.client.rpc(WS_METHODS.peerLinksAnswerRequest, { ...target, answer }).catch(error => {
          if (error._tag === "EnvironmentAuthorizationError" || error.status === 403)
            fail(426, "Update Nostreka AI on this computer.");
          throw error;
        });
      }
    }
  } catch (error) {
    if (error.status || error.name === "AbortError") throw error;
    if (card.kind === "handoff" && error._tag === "ThreadHandoffError") {
      throw Object.assign(new Error(error.message), { status: 409,
        notStarted: error.reason === "refused" || error.reason === "project_required" });
    }
    // An encoding or transport error can quote the typed secret or the pairing code.
    fail(409, known.has(error._tag) ? error.message : "Couldn’t send the answer. Try again.");
  }
}
