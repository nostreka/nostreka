// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createSeszatClient } from "@seszat/sdk";
import { WS_METHODS } from "@seszat/contracts";
import { fail } from "../shared/seszat.mjs";
import { closeDevServer, openDevServer } from "./dev-server.mjs";
import { desktopOperations, pageAutomation } from "./page-automation.mjs";

// Only privileged browser chrome can request this. The host approves the digest
// separately for its authenticated session. A route or a saved host is no proof.
export function browserTabs(host, native, emit, { browserSocket, browserAllowed, routeId }, signal = host.controller.signal) {
  const { environmentId } = host;
  const person = host.person?.subject ?? null;
  const grants = new Map();
  const connections = new Set();
  const attached = ({ threadId }) => {
    const thread = host.threads.get(threadId);
    return !signal.aborted && host.ready && browserAllowed() &&
      host.environmentId === environmentId && (host.browserRouteId ?? host.routeId) === routeId &&
      (host.person?.subject ?? null) === person && thread && !thread.archivedAt && !thread.settledAt;
  };
  const current = grant => attached(grant) && grant.runId &&
    host.threads.get(grant.threadId).activeRunId === grant.runId;
  function stop({ threadId, browserId }) {
    const grant = grants.get(threadId);
    if (!grant || grant.browserId !== browserId) return;
    grants.delete(threadId);
    grant.controller.abort();
    if (grant.started) emit("browserStopped", { browserId });
  }
  signal.addEventListener("abort", () => {
    for (const grant of grants.values()) stop(grant);
    for (const connection of connections) connection.lifetime.abort();
  }, { once: true });

  function prepare({ threadId, runId, access, routeId: target, personalTab = false, standing }) {
    if (!current({ threadId, runId }) || !["watch", "control"].includes(access) ||
        typeof personalTab !== "boolean" ||
        (standing !== undefined && (host.config?.environment.capabilities.standingBrowserTabs !== true ||
          personalTab || access !== "control" || !Number.isSafeInteger(standing?.claimedAt) || standing.claimedAt < 0)) ||
        (access === "watch" && !personalTab) ||
        !routeId || routeId !== target || !(host.personal || person) ||
        grants.get(threadId)?.started) fail(409, "Browser approval unavailable for this run.");
    const proof = randomBytes(32).toString("hex");
    const browserId = createHash("sha256").update(proof).digest("hex");
    const targetBrowser = { environmentId, routeId, person, threadId, runId, access, browserId };
    const webSocketConstructor = browserSocket(targetBrowser);
    // The local tab binding stays in chrome. No tab identifier, URL or profile
    // information belongs in the remote socket proof or subscription.
    grants.set(threadId, { ...targetBrowser, proof, personalTab, standing, webSocketConstructor,
      controller: new AbortController(), expires: Date.now() + 60_000 });
    return targetBrowser;
  }

  function start({ threadId, browserId }) {
    const grant = grants.get(threadId);
    if (!grant || grant.browserId !== browserId || grant.started || Date.now() >= grant.expires || !current(grant)) {
      fail(409, "Request a new browser approval.");
    }
    grant.started = true;
    const { proof, runId, access, controller, expires } = grant;
    const scope = { threadId, runId, access };
    const ready = Promise.withResolvers();
    // End automation immediately at the turn boundary. A tab displaying an
    // approved port can still use its original socket until the tab closes.
    const lifetime = new AbortController();
    const connection = { threadId, lifetime };
    connections.add(connection);
    const routes = new Set();
    const release = id => {
      routes.delete(id);
      if (controller.signal.aborted && !routes.size) lifetime.abort();
    };
    // Use the ordinary SDK relay. Only this socket has a signed browser upgrade,
    // and losing it must never replay consent on another connection.
    const client = createSeszatClient({
      url: host.url, auth: host.auth, fetch: host.fetch, expectedEnvironmentId: environmentId,
      reconnect: { enabled: false },
      webSocketConstructor(address) {
        if (controller.signal.aborted || !current(grant) || Date.now() >= expires || !grant.webSocketConstructor)
          fail(409, "Request a new browser approval.");
        const socket = grant.webSocketConstructor(address);
        delete grant.webSocketConstructor;
        // A refused upgrade can close before the SDK has a stream to interrupt.
        socket.addEventListener("close", () => lifetime.abort(), { once: true });
        return socket;
      },
    });
    controller.signal.addEventListener("abort", () => {
      ready.reject(Object.assign(new Error("Browser authorization failed."), { status: 403 }));
      if (!routes.size || !attached(grant)) lifetime.abort();
    }, { once: true });
    lifetime.signal.addEventListener("abort", () => {
      connections.delete(connection);
      stop(grant);
      void client.close().catch(() => {});
    }, { once: true });
    client.connect().then(() => serveTabs(host, { proof, scope }, native, emit, controller.signal, {
      client, browserId, ready, expires, routes, release, standing: grant.standing, lifetime: lifetime.signal, personalTab: grant.personalTab,
      current: () => current(grant), stop: () => stop(grant),
      onReady: resume => { grant.resume = resume; },
    })).catch(() => {}).finally(() => stop(grant));
    return ready.promise;
  }

  function refresh() {
    for (const grant of grants.values()) if (!current(grant)) stop(grant);
    for (const connection of connections) if (!attached(connection)) connection.lifetime.abort();
  }
  function resume(args) {
    const grant = grants.get(args.threadId);
    return grant?.browserId === args.browserId && current(grant) && grant.resume?.(args);
  }
  return { prepare, start, stop, refresh, resume };
}

const controlChanged = { ok: false, error: {
  _tag: "PreviewAutomationControlInterruptedError", message: "Browser control changed.", detail: "interrupted",
} };

export async function serveTabs(host, credentials, native, emit, signal, grant) {
  const { environmentId } = host;
  const client = grant?.client ?? host.client;
  const { scope } = credentials;
  const firstAllowed = new Map();
  const stale = ({ threadId, sequence }) => firstAllowed.has(threadId) &&
    (!Number.isSafeInteger(sequence) || sequence < firstAllowed.get(threadId));
  // One action can take several commands. Check before each that the agent still has the tab.
  const automate = pageAutomation(async request => stale(request) || signal.aborted ? controlChanged
    : native("browserRequest", { browserRequest: request, environmentId, ...(scope && { browserId: grant.browserId }) }));
  function checkpoint(connectionId, generation) {
    return async ({ threadId, runId }) => {
      const current = () => {
        const thread = host.threads.get(threadId);
        return !signal.aborted && !generation.aborted && host.ready && runId &&
          (!scope || (scope.threadId === threadId && scope.runId === runId && grant.current())) &&
          thread?.activeRunId === runId && !thread.archivedAt && !thread.settledAt;
      };
      if (!current()) return false;
      const next = await client.rpc(WS_METHODS.browserTabCheckpoint, { proof: credentials.proof, connectionId, threadId, runId }, signal);
      if (!current() || !Number.isSafeInteger(next) || next < (firstAllowed.get(threadId) ?? 0)) return false;
      firstAllowed.set(threadId, next);
      return true;
    };
  }

  async function handle({ connectionId, request }, generation) {
    if (signal.aborted || generation.aborted) return;
    if (scope && (!grant.current() || request.threadId !== scope.threadId ||
        (scope.access === "watch" && !["status", "snapshot", "waitFor"].includes(request.operation)))) {
      throw new Error("Out of scope browser request.");
    }
    // Check both sides of the native pipe. A queued open has no tab ID to invalidate.
    let response, server, closed;
    const dev = request.input?.target?.kind === "environment-port";
    try {
      if (!stale(request)) {
        if (dev) {
          if (grant?.personalTab || !["open", "navigate"].includes(request.operation) || request.input.profileId === "shared" ||
              request.input.url) throw new Error("Invalid development server target.");
          server = await openDevServer(client, request,
            grant?.lifetime ?? AbortSignal.any([signal, generation]), id => {
              closed = true;
              grant?.release(id);
            });
          request = { ...request, input: { ...request.input, target: { ...request.input.target, server } } };
        }
        if (!stale(request) && !signal.aborted && !generation.aborted)
          response = await automate(request);
      }
    } catch (error) {
      if (!dev) throw error;
      response = { ok: false, error: {
        _tag: "PreviewAutomationUnsupportedClientError", message: "Development server unavailable.",
      } };
    } finally {
      if (server && (!response?.ok || stale(request) || signal.aborted || generation.aborted)) closeDevServer(server.id);
      if (dev && !server && !signal.aborted && !generation.aborted) {
        const { threadId, requestId } = request;
        await client.rpc(WS_METHODS.closeBrowserDevServer, { threadId, requestId }, signal).catch(() => {});
      }
    }
    if (signal.aborted || generation.aborted || (scope && !grant.current())) {
      if (server) closeDevServer(server.id);
      return;
    }
    if (stale(request)) response = controlChanged;
    try {
      await client.rpc(WS_METHODS.respondBrowserTab,
        { ...response, ...credentials, connectionId, requestId: request.requestId }, signal);
      if (server && !closed && response.ok && grant && !signal.aborted) grant.routes.add(server.id);
      else if (server && signal.aborted) closeDevServer(server.id);
    } catch (error) {
      if (server) closeDevServer(server.id);
      throw error;
    }
  }
  while (!signal.aborted && host.ready) {
    const generation = new AbortController();
    let resume;
    try {
      let active;
      for await (const event of client.stream(WS_METHODS.subscribeBrowserTabs,
        { ...credentials, operations: desktopOperations, ...(grant?.standing && { standing: grant.standing }) }, signal)) {
        if (signal.aborted) break;
        if (event.type === "connected") {
          if (active || (scope && (!grant.current() || Date.now() >= grant.expires))) break;
          active = event.connectionId;
          if (scope) {
            grant.onReady(checkpoint(active, generation.signal));
            const binding = { environmentId, scope, browserId: grant.browserId };
            if (!await native("browserStarted", { ...binding, personalTab: grant.personalTab }) ||
                signal.aborted || !grant.current()) break;
            grant.ready.resolve(binding);
          } else {
            resume = checkpoint(active, generation.signal);
            host.resumeBrowserTabs = resume;
            emit("browserConnected", { environmentId });
          }
        }
        if (event.type === "request" && active && event.connectionId === active) {
          handle(event, generation.signal).catch(() => grant?.stop());
        }
      }
    } catch {
      // Only the local launcher proof can register again.
    } finally {
      generation.abort();
      if (resume && host.resumeBrowserTabs === resume) delete host.resumeBrowserTabs;
      if (!scope) emit("browserStopped", { environmentId, direct: true });
    }
    if (scope) return;
    await delay(1500, undefined, { signal }).catch(() => {});
  }
}
