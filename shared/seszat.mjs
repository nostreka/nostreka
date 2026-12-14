// SPDX-License-Identifier: MPL-2.0
import { createSeszatClient } from "@seszat/sdk";
import {
  WS_METHODS, exhaustedUsageWindow, isProviderAvailable, modelRoutingCandidateId,
  resolveInitialThreadModel, resolveProjectProviderInstanceEnabled,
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
  let expiry;
  const host = { environmentId, name, url, auth, client, person, personal, ready: false, denied: false, generation: null,
    close() {
      clearTimeout(expiry);
      control.abort();
      host.ready = false;
      host.generation = null;
      host.config = null;
      return client.close();
    },
  };
  function checkExpiry() {
    if (control.signal.aborted) return;
    const left = Date.parse(person.expiresAt) - Date.now();
    if (left > 0) {
      // The Mac can sleep through the deadline. Recheck the wall clock on wake.
      expiry = setTimeout(checkExpiry, Math.min(left, 60_000)).unref();
      return;
    }
    host.denied = true;
    void host.close().catch(() => {});
    onChange(host);
  }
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
  if (person) queueMicrotask(checkExpiry);
  if (granted(host)) {
    void observe();
    void client.connect().catch(() => {}); // The SDK reports failures and retries via subscribeState.
  }
  return host;
}

export function granted(host) {
  return !!host && !host.denied && (!host.person || Date.parse(host.person.expiresAt) > Date.now());
}

function requireOnline(host) {
  if (!granted(host)) fail(403, "Host access is unavailable.");
  if (!host.ready) fail(503, host.name + " is offline. Your draft is still here.");
  return host;
}

export function online(hosts, environmentId) {
  return requireOnline(hosts.get(environmentId));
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

// Only an explicit null document means the host accepts unrestricted local pins.
export async function refreshModelTargets(host, signal) {
  const request = host.client.rpc(WS_METHODS.serverGetModelRouting, {}, signal);
  host.routingRequest = request;
  const { document } = await request.catch(() => ({}));
  const standard = document?.policy?.classes?.standard;
  const targets = document === null ? null : standard?.enabled ? standard.targets ?? [] : [];
  if (host.routingRequest === request) {
    host.routingRequest = null;
    if (!signal?.aborted) host.modelTargets = targets;
  }
  signal?.throwIfAborted();
  return targets;
}

function optionLabels(capabilities, options) {
  const descriptors = new Map(capabilities.optionDescriptors?.map(d => [d.id, d]));
  const labels = [];
  for (const { id, value } of options) {
    const descriptor = descriptors.get(id);
    if (!descriptors.delete(id)) return;
    if (descriptor.type === "boolean") {
      if (typeof value !== "boolean") return;
      labels.push((descriptor.label || id) + (value ? " on" : " off"));
    } else {
      const entry = descriptor.options.find(option => option.id === value);
      if (typeof value !== "string" || (!entry && descriptor.options.length)) return;
      labels.push(entry?.label || value);
    }
  }
  return labels;
}

export function models(config, projectId = null, targets) {
  if (!config) return [];
  const routed = config.environment.capabilities.threadModelRouting && targets !== null;
  if (routed && !targets?.length) return [];
  const now = Date.now();
  const options = [];
  for (const provider of config.providers) {
    const { instanceId, displayName } = provider;
    if (!provider.enabled || !provider.installed || provider.status !== "ready" ||
        provider.auth.status === "unauthenticated" || !isProviderAvailable(provider) ||
        (provider.supportedRuntimeModes && !provider.supportedRuntimeModes.includes(config.settings.defaultRuntimeMode)) ||
        (projectId === null && (routed ? !provider.supportsRepositoryFree : provider.supportsRepositoryFree === false)) ||
        !resolveProjectProviderInstanceEnabled(config.settings, projectId, instanceId)) continue;
    if (routed) {
      for (const { harness, model, options: pins = [] } of targets) {
        if (harness !== provider.driver) continue;
        const entry = provider.models.find(m => m.slug === model) ??
          provider.models.find(m => m.aliases?.includes(model));
        if (!entry?.capabilities?.modelFamily || exhaustedUsageWindow(provider, now, model) ||
            (entry.slug !== model && exhaustedUsageWindow(provider, now, entry.slug))) continue;
        const labels = optionLabels(entry.capabilities, pins);
        if (!labels) continue;
        const target = modelRoutingCandidateId({ harness, model, options: pins });
        const id = JSON.stringify([instanceId, "route", target]);
        if (options.some(row => row.id === id)) continue;
        const label = [entry.name || model, ...labels, displayName || instanceId].join(" · ");
        options.push({ id, label, selection: { instanceId, model, options: pins } });
      }
      continue;
    }
    for (const { slug, name } of provider.models) {
      if (exhaustedUsageWindow(provider, now, slug)) continue;
      options.push({ id: JSON.stringify([instanceId, slug]), label: name + " · " + (displayName || instanceId),
        selection: { instanceId, model: slug } });
    }
  }
  return options;
}

function checkUsage(config, selection) {
  if (!selection) return;
  const provider = config.providers.find(p => p.instanceId === selection.instanceId);
  if (exhaustedUsageWindow(provider, Date.now(), selection.model)) {
    fail(409, "This model has reached its limit. Your draft is still here.");
  }
}

// Avoid spending a memory run on a reply the host already knows it cannot start.
export async function checkReplyBudget(host, { threadId, projectId = null, modelId, signal }) {
  const config = await host.client.getConfig();
  const now = Date.now();
  if (!config.providers?.some(p => exhaustedUsageWindow(p, now))) return;
  if (threadId) {
    const { projection } = await host.client.threads.getSnapshot(threadId, { bounded: true });
    if (!projection.thread.activeRunId) checkUsage(config, projection.thread.modelSelection);
    return;
  }
  const targets = config.environment.capabilities.threadModelRouting
    ? await refreshModelTargets(host, signal) : null;
  if (!modelId && targets === null) {
    checkUsage(config, resolveInitialThreadModel(config.settings, config.providers, projectId, now).modelSelection);
  }
  if (!models(config, projectId, targets).some(row => !modelId || row.id === modelId)) {
    fail(409, "No model is ready for this reply. Your draft is still here.");
  }
}

async function initialModel(host, projectId, modelId, signal) {
  const { client } = host;
  let config = await client.getConfig();
  if (modelId) {
    const targets = config.environment.capabilities.threadModelRouting
      ? await refreshModelTargets(host, signal) : null;
    const choice = models(config, projectId, targets).find(row => row.id === modelId);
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
      config = await client.getConfig();
      result = resolve(config);
      if (!result.pending) break;
    }
  }
  if (!result.modelSelection) fail(409, "No model is ready on this host.");
  checkUsage(config, result.modelSelection);
  return result.modelSelection;
}

// A launch and the initial message are one command. Retries reuse both IDs.
// Never start work as a side effect of reading a projection or reconnecting.
export async function send(host, ref, message, {
  create = false, projectId = null, modelId, title, commandId, messageId, delivery = "auto", targetRunId, signal,
} = {}) {
  const { threadId } = ref;
  if (ref.environmentId !== host.environmentId) fail(503, "Reconnect to the host.");
  const check = () => {
    signal?.throwIfAborted();
    requireOnline(host);
  };
  check();
  const { threads } = host.client;
  if (create) {
    const modelSelection = await initialModel(host, projectId, modelId, signal);
    check();
    return threads.create({
      threadId, commandId, projectId, title: title || message.text.trim().split("\n")[0].slice(0, 100) || "Conversation",
      modelSelection,
      initialMessage: { ...message, messageId },
    });
  }
  const { thread } = await threads.get(threadId);
  if (delivery === "auto" && !thread.activeRunId) checkUsage(await host.client.getConfig(), thread.modelSelection);
  if (thread.archivedAt) { check(); await threads.unarchive(threadId); }
  if (thread.settledAt) { check(); await threads.unsettle(threadId); }
  check();
  return threads.send(threadId, {
    ...message, commandId, messageId, delivery, targetRunId, retryOnLostAck: false,
  });
}
