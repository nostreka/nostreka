// SPDX-License-Identifier: MPL-2.0
import { createSeszatClient } from "@seszat/sdk";
import {
  exhaustedUsageWindow, isProviderAvailable, resolveInitialThreadModel, resolveProjectProviderInstanceEnabled,
} from "@seszat/contracts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function endpoint(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      (url.protocol !== "https:" &&
       !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) {
    fail(400, "A trusted HTTPS host or a local service is required.");
  }
  return url.origin;
}

export async function requirePersonal(client) {
  const { people, environmentOwnerSubject, selfSubject } = await client.rpc("people.get", {});
  // A formerly shared home can still contain another person’s archived threads.
  if (environmentOwnerSubject !== null || selfSubject != null || people.length !== 0 || (await client.threads.list({
    includeArchived: true, includeOlderSettled: true, includeSubagents: true,
  })).some(thread => thread.ownerSubject != null)) {
    fail(403, "A shared host requires a grant for this person.");
  }
}

async function requirePerson({ client, person, url, auth }, fetch, signal) {
  const response = await fetch(url + "/api/auth/session", {
    headers: { Authorization: "Bearer " + auth.token }, credentials: "omit", redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  if (response.status >= 500 || response.status === 429) throw new Error("Session check unavailable.");
  const session = response.ok && await response.json();
  const exact = scopes => Array.isArray(scopes) && scopes.length === 2 &&
    scopes.includes("orchestration:read") && scopes.includes("orchestration:operate");
  if (session?.authenticated !== true || session.sessionMethod !== "bearer-access-token" ||
      session.expiresAt !== person.expiresAt || !(Date.parse(person.expiresAt) > Date.now()) ||
      !exact(session.scopes) || !exact(session.permissions)) fail(403, "Invalid person session.");
  const { selfSubject, people, environmentOwnerSubject } = await client.rpc("people.get", {});
  if (!environmentOwnerSubject || !person.subject || selfSubject !== person.subject ||
      !people.some(p => p.subject === selfSubject)) fail(403, "Unexpected host identity.");
}

// Keep one authenticated subscription per environment. Neither a changed environment
// ID nor rejected credentials may turn an offline connection into another host.
export function connectHost({ environmentId, name, url, auth, fetch = globalThis.fetch, person, personal }, onChange) {
  if (!environmentId || !name || !auth?.token || auth.type !== "bearer") {
    fail(400, "Missing host identity or session.");
  }
  url = endpoint(url);
  const client = createSeszatClient({
    url, auth, label: "Nostreka", expectedEnvironmentId: environmentId, verifyDescriptor: true,
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  });
  const control = new AbortController();
  const guarded = person || personal;
  const host = { environmentId, name, url, auth, client, person, personal, ready: false, denied: false, generation: null,
    close() {
      control.abort();
      host.ready = false;
      host.generation = null;
      host.config = null;
      return client.close();
    },
  };
  async function observe() {
    try {
      for await (const state of client.subscribeState(control.signal)) {
        if (control.signal.aborted) return;
        let ready = state.phase === "connected" && state.environmentId === environmentId;
        let denied = state.phase === "blocked";
        const generation = ready ? state.generation : null;
        if (host.ready === ready && host.denied === denied && host.generation === generation) continue;
        if (ready && guarded) {
          if (host.ready) {
            Object.assign(host, { ready: false, generation: null, config: null });
            onChange(host);
          }
          // A socket is usable only after checking this specific connection.
          try {
            if (person) await requirePerson(host, fetch, control.signal);
            else await requirePersonal(client);
          } catch (error) {
            if (error.status !== 403) {
              await delay(3000, undefined, { signal: control.signal });
              const current = await client.getState();
              if (current.phase === "connected" && current.generation === state.generation) await client.reconnect();
              continue;
            }
            ready = false;
            denied = true;
          }
          if (control.signal.aborted) return;
          const current = await client.getState();
          if (ready && (current.generation !== state.generation || current.phase !== "connected")) continue;
        }
        if (control.signal.aborted) return;
        Object.assign(host, { ready, denied, generation: ready ? generation : null, config: ready ? state.serverConfig : null });
        onChange(host);
        if (denied && guarded) return await host.close();
      }
    } catch {
      if (!control.signal.aborted) {
        Object.assign(host, { ready: false, generation: null, config: null });
        onChange(host);
      }
    }
  }
  void observe();
  void client.connect().catch(() => {}); // The SDK reports failures and retries via subscribeState.
  return host;
}

export function online(hosts, environmentId) {
  const host = hosts.get(environmentId);
  if (!host || host.denied) fail(403, "Host access is unavailable.");
  if (!host.ready) fail(503, host.name + " is offline. Your draft is still here.");
  return host;
}

export function liveRef(environmentId, threadId = randomUUID()) {
  return { source: "seszat", environmentId, threadId };
}

export function busy(thread) {
  return Boolean(thread?.activeRunId || thread?.pendingRuntimeRequest ||
    thread?.pendingBackgroundTasks?.length);
}

export function contextMessage(text, entries) {
  const records = [];
  for (const [kind, label, payload] of entries) {
    if (payload == null) continue;
    const contextId = randomUUID();
    if (JSON.stringify(payload).length > 64_000) fail(413, "Attached context is too long.");
    records.push({ kind, label, version: 1, contextId, payload });
    text += "\n[" + label + "](t3-context://v1/" + kind + "/" + contextId + ")";
  }
  return records.length ? { text, context: { version: 1, records } } : { text };
}

export function models(config, projectId = null) {
  if (!config) return [];
  const now = Date.now();
  const options = [];
  for (const provider of config.providers) {
    const { instanceId, displayName } = provider;
    if (!provider.enabled || !provider.installed || provider.status !== "ready" ||
        provider.auth.status === "unauthenticated" || !isProviderAvailable(provider) ||
        (provider.supportedRuntimeModes && !provider.supportedRuntimeModes.includes(config.settings.defaultRuntimeMode)) ||
        (projectId === null && provider.supportsRepositoryFree === false) ||
        !resolveProjectProviderInstanceEnabled(config.settings, projectId, instanceId)) continue;
    for (const { slug, name } of provider.models) {
      if (exhaustedUsageWindow(provider, now, slug)) continue;
      options.push({ id: JSON.stringify([instanceId, slug]), label: name + " · " + (displayName || instanceId),
        selection: { instanceId, model: slug } });
    }
  }
  return options;
}

async function initialModel(client, projectId, modelId, signal) {
  const config = await client.getConfig();
  if (modelId) {
    const choice = models(config, projectId).find(row => row.id === modelId);
    if (!choice) fail(409, "This model is no longer available. Choose another model.");
    return choice.selection;
  }
  // Only hosts with routing accept the enhanced SDK's implicit complexity.
  if (config.environment.capabilities.threadModelRouting) return;
  const resolve = current => resolveInitialThreadModel(current.settings, current.providers, projectId, Date.now());
  let result = resolve(config);
  if (result.pending) {
    // The first local provider check can finish after the connection opens.
    const deadline = AbortSignal.timeout(15000);
    for await (const _ of client.subscribeConfig(signal ? AbortSignal.any([signal, deadline]) : deadline)) {
      result = resolve(await client.getConfig());
      if (!result.pending) break;
    }
  }
  if (!result.modelSelection) fail(409, "No model is ready on this host.");
  return result.modelSelection;
}

// A launch and the initial message are one command. Retries reuse both IDs.
// Never start work as a side effect of reading a projection or reconnecting.
export async function send(host, ref, message, {
  create = false, projectId = null, modelId, title, commandId, messageId, delivery = "auto", targetRunId, signal,
} = {}) {
  const { threadId } = ref;
  if (ref.environmentId !== host.environmentId || !host.ready) fail(503, "Reconnect to the host.");
  const { threads } = host.client;
  if (create) {
    const modelSelection = await initialModel(host.client, projectId, modelId, signal);
    signal?.throwIfAborted();
    return threads.create({
      threadId, commandId, projectId, title: title || message.text.trim().split("\n")[0].slice(0, 100) || "Conversation",
      modelSelection,
      initialMessage: { ...message, messageId },
    });
  }
  const { thread } = await threads.get(threadId);
  if (thread.archivedAt) await threads.unarchive(threadId);
  if (thread.settledAt) await threads.unsettle(threadId);
  return threads.send(threadId, {
    ...message, commandId, messageId, delivery, targetRunId, retryOnLostAck: false,
  });
}
