// SPDX-License-Identifier: MPL-2.0
import { tetRequest } from "../client/home.mjs";
import { fail } from "./seszat.mjs";

const denied = { status: 403, data: { error: "Guidance access unavailable." } };
const changed = { status: 409, data: { error: "Shared guidance changed. Refresh access before starting." } };

const GIT_METHODS = [
  "listGitSources",
  "attachGitSource",
  "updateGitSourceScope",
  "refreshGitSource",
  "detachGitSource",
];
const EDIT_METHODS = [
  "getGuidance",
  "editGuidance",
  "undoGuidance",
  "resolveGuidanceProposal",
  ...GIT_METHODS,
];
const IMPORT_METHODS = ["importRepoSource", "removeRepoSource"];

// Only the operator can supply a verified route. Neither the contact nor the request
// supplies the trusted home, recipient, selected entries or grant lifetime.
export function guidanceGrant(tet, { device, guidance, current, signal, permanent }) {
  const { access, homeEnvironmentId, spaceId, environmentId, sourceId, driver, instanceId, entryIds } = guidance ?? {};
  const post = tet.guidance ?? (tet.socket && tetRequest(tet));
  if (!device || !signal || typeof current !== "function" || !post || !homeEnvironmentId || tet.homeEnvironmentId !== homeEnvironmentId ||
      !spaceId || !["edit", "use", "sync", "import"].includes(access)) return async () => denied;
  const selected = new Set(Array.isArray(entryIds) ? entryIds : []);
  if (access === "sync" && !environmentId) return async () => denied;
  if (access === "import" && (!environmentId || typeof sourceId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(sourceId))) {
    return async () => denied;
  }
  if (access === "use" && (!environmentId || !instanceId || !["codex", "claudeAgent", "antigravity"].includes(driver) ||
      !selected.size || selected.size > 80 || selected.size !== entryIds.length ||
      entryIds.some(id => typeof id !== "string" || !id))) return async () => denied;

  return async (call, requestSignal) => {
    const { method, params = {} } = call ?? {};
    const lifetime = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
    const active = () => !lifetime.aborted && current() && tet.homeEnvironmentId === homeEnvironmentId;
    if (!active() || call?.spaceId !== spaceId || !params || typeof params !== "object") return denied;
    if (access === "edit") {
      if (!EDIT_METHODS.includes(method)) return denied;
      if (GIT_METHODS.includes(method) && spaceId !== "personal") return denied;
      if (method === "editGuidance" && !Number.isSafeInteger(params.baseRevision)) return changed;
    } else if (access === "sync") {
      // A sync route is held by a paired host operator, never an unlocked browser editor.
      // Only read-only filtered snapshots, authorize-gated agent edits and allowlisted Tasks RPCs are allowed.
      if (!["syncSnapshot", "agentEditGuidance", "tasksProxy", "spaceFilesResolve", "spaceFilesHomeOp", "spaceFilesDelivery",
        "integrationsFind", "integrationsCall", "integrationsTransfer", "agentListSpaces", "agentSpaceStatus", "agentContextAccess", "agentLookupContext", "agentSpaceReport", "agentEditSpace", "agentMoveToSpace", "agentHandOverPull", "agentClaimPull", "agentPullStatus", "agentRecordReview", "agentCancelPull", "agentListPull", "agentReleasePull",
        "agentReadModelPolicy", "agentEditModelPolicy", "recordFrictionReport", "agentShareNews", "agentNextReports", "agentAssessReport", "agentDocumentSource", "placeThread", "addonState", "seszatPreferences"].includes(method)) {
        return denied;
      }
      if (params.environmentId !== undefined && params.environmentId !== environmentId) {
        return denied;
      }
    } else if (access === "import") {
      // A daemon import route is strictly pinned to one repository sourceId and host environmentId.
      // It cannot read/edit native entries, grants, recipients, or any other repository source.
      if (!IMPORT_METHODS.includes(method)) return denied;
      if (params.sourceId !== sourceId) return denied;
      if (params.environmentId !== undefined && params.environmentId !== environmentId) return denied;
    } else {
      if (typeof params.threadId !== "string" || !params.threadId || params.environmentId !== environmentId ||
          params.driver !== driver || params.instanceId !== instanceId ||
          (method !== "getGuidance" && (method !== "readSkill" || !selected.has(params.entryId)))) return denied;
    }
    // The local editor reads the same live rows as Tet. Never forward a home token,
    // a contact revision, a built-in procedure or the rest of the Space to a worker.
    const passthrough = access === "sync" || access === "import" ||
      (access === "edit" && method !== "getGuidance");
    let response;
    try {
      const forwardedParams = access === "sync"
        ? {
            ...params,
            environmentId,
            hostName: typeof params.hostName === "string" ? params.hostName.slice(0, 160) : "",
          }
        : access === "import"
          ? {
              ...params,
              sourceId,
              environmentId,
              hostName: typeof params.hostName === "string" ? params.hostName.slice(0, 160) : "",
            }
          : params;
      const read = access === "use"
        ? { work: { source: "seszat", environmentId, threadId: params.threadId }, ...(params.guidanceFormat !== undefined ? { guidanceFormat: params.guidanceFormat } : {}) }
        : {
            ...(permanent && params.sharing === true ? { sharing: true } : {}),
            ...(params.context ? { context: params.context } : {}),
            ...(params.guidanceFormat !== undefined ? { guidanceFormat: params.guidanceFormat } : {}),
          };
      response = await post(
        { method: passthrough ? method : "getGuidance", spaceId, params: passthrough ? forwardedParams : read },
        lifetime,
      );
    } catch {
      return active() ? { status: 503, data: { error: "The guidance home is offline." } } : denied;
    }
    const { status, data } = response;
    if (!active()) return denied;
    if (status !== 200) return { status, data: { error: data.error } };
    if (access === "edit" || access === "sync" || access === "import") return { status, data: { value: data.value } };
    const rows = data.value.entries.filter(row => {
      if (!selected.has(row.id)) return false;
      if (row.managedDetached) return false;
      // Local-only Git repo entries must never leave their owning host through a `use` grant.
      if (row.sourceKind === "repo" && row.repoScope === "local" && row.sourceHostEnvironmentId !== environmentId) {
        return false;
      }
      // Managed entries (and strict derived overrides) with host restrictions must match exact environmentId.
      const effectiveHosts = row.effectiveHosts ?? row.hosts;
      if ((row.sourceKind === "managed" || row.strictHosts === true) && effectiveHosts?.length) {
        const target = typeof environmentId === "string" ? environmentId.trim().toLowerCase() : "";
        if (!target || !effectiveHosts.some(h => h.trim().toLowerCase() === target)) return false;
      }
      // Managed entries and derived overrides narrowed/restricted by harness must match the grant's driver.
      const effectiveHarnesses = row.effectiveHarnesses ??
        (row.sourceKind === "managed" || row.overridesManaged || row.managedOrigin ? row.harnesses : null);
      if (effectiveHarnesses?.length && !effectiveHarnesses.includes(driver)) {
        return false;
      }
      return true;
    });
    if (rows.length !== selected.size) return changed;
    if (method === "readSkill") {
      const row = rows.find(row => row.id === params.entryId);
      if (row?.kind !== "skill" || row.revision !== params.revision) return changed;
      return { status, data: { value: { entryId: row.id, revision: row.revision, instructions: row.instructions } } };
    }
    const entries = rows.map(({ id, revision, kind, name, purpose, instructions }) =>
      ({ id, revision, kind, name, ...(kind === "skill" ? { purpose } : { instructions }) }));
    return { status, data: { value: { entries } } };
  };
}

// The execution operator owns the live channels. Keep no library between turns.
export function guidanceReceiver(environmentId) {
  const grants = new Map();
  function setGuidance(routeId, grant) {
    grants.get(routeId)?.stop.abort();
    grants.delete(routeId);
    if (grant?.guidance.access === "use" && grant.guidance.environmentId === environmentId) {
      grants.set(routeId, { ...grant, stop: new AbortController() });
    }
  }
  async function forTurn(routeId, { homeEnvironmentId, spaceId, threadId, driver, instanceId }, signal) {
    const route = grants.get(routeId);
    const scope = route?.guidance;
    if (!scope || !threadId || scope.homeEnvironmentId !== homeEnvironmentId || scope.spaceId !== spaceId ||
        scope.driver !== driver || scope.instanceId !== instanceId) fail(403, denied.data.error);
    async function request(method, fields, stop) {
      const lifetime = AbortSignal.any([route.stop.signal, signal, stop].filter(Boolean));
      lifetime.throwIfAborted();
      const response = await route.request({ method, spaceId, params: { environmentId, threadId, driver, instanceId, ...fields } }, lifetime);
      lifetime.throwIfAborted();
      if (response.status !== 200) fail(response.status, response.data.error);
      return response.data.value;
    }
    const { entries } = await request("getGuidance", { guidanceFormat: 2 });
    const expected = new Set(scope.entryIds);
    const skills = new Map();
    for (const entry of entries) {
      if (!expected.delete(entry.id)) fail(403, denied.data.error);
      if (entry.kind === "skill") skills.set(entry.id, entry.revision);
    }
    if (expected.size) fail(409, changed.data.error);
    return { entries, async readSkill(entryId, stop) {
      const revision = skills.get(entryId);
      if (!Number.isSafeInteger(revision)) fail(403, denied.data.error);
      const row = await request("readSkill", { entryId, revision }, stop);
      if (row.entryId !== entryId || row.revision !== revision) fail(409, changed.data.error);
      return row.instructions;
    } };
  }
  // Bind the initiating tools peer and its job before routing. Neither a later grant
  // nor a replacement channel may silently take over a request already in the queue.
  function job(peer, spaceId, threadId) {
    const allowed = [...grants].filter(([, g]) => peer && g.peer === peer && g.guidance.spaceId === spaceId);
    if (!allowed.length) return;
    let active;
    return async ({ runId, name, arguments: { driver, instanceId, entryId }, signal }) => {
      const match = allowed.filter(([, g]) => g.guidance.driver === driver && g.guidance.instanceId === instanceId);
      if (!match.length && name === "seszat_turn_context") return [];
      if (match.length !== 1) fail(403, denied.data.error);
      const [[id, route]] = match;
      if (grants.get(id) !== route) fail(403, denied.data.error);
      if (name === "seszat_turn_context") {
        const { entries, readSkill } = await forTurn(id, { ...route.guidance, threadId }, signal);
        active = { route, runId, readSkill };
        return entries;
      }
      if (name !== "seszat_read_skill" || active?.runId !== runId || active.route !== route) fail(403, denied.data.error);
      return active.readSkill(entryId, signal);
    };
  }
  return { setGuidance, forTurn, job };
}
