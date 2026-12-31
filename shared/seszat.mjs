// SPDX-License-Identifier: MPL-2.0
import { createSeszatClient } from "@seszat/sdk";
import {
  CLIENT_CAPABILITIES_QUERY_PARAM, HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  RuntimeMode, WS_METHODS, exhaustedUsageWindow, isProviderAvailable, isRuntimeModeAbove,
  modelRoutingPoolModel, modelRoutingUsesProxyPool, resolveInitialThreadModel, resolveProjectProviderInstanceEnabled,
} from "@seszat/contracts";
import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

export function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

// A running local Seszat may bind its own interface instead of loopback.
// Only the operator can opt into this check. Never resolve a supplied name.
export function endpoint(value, local = false) {
  const url = new URL(value);
  const onMachine = ["127.0.0.1", "[::1]"].includes(url.hostname) ||
    (local === true && Object.values(networkInterfaces()).flat().some(({ address, family }) =>
      url.hostname === (family === "IPv6" ? `[${address}]` : address)));
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && onMachine))) {
    fail(400, "A trusted HTTPS host or a local service is required.");
  }
  return url.origin;
}

export async function requirePersonal(client) {
  const [{ people, environmentOwnerSubject, selfSubject }, threads] = await Promise.all([client.rpc("people.get", {}),
    // A formerly shared home can still contain another person’s archived threads.
    client.threads.list({ includeArchived: true, includeOlderSettled: true, includeSubagents: true })]);
  if (environmentOwnerSubject !== null || selfSubject != null || people.length !== 0 ||
      threads.some(thread => thread.ownerSubject != null)) {
    fail(403, "A shared host requires a grant for this person.");
  }
}

const PROVIDER_SCOPES = ["orchestration:read", "providers:manage"];
export const MANAGE_SCOPES = [...PROVIDER_SCOPES, "settings:write", "diagnostics:read"];

export async function requireManagement({ client, url, auth, person }, signal, legacy = false) {
  const expected = legacy ? PROVIDER_SCOPES : MANAGE_SCOPES;
  const response = await fetch(url + "/api/auth/session", {
    headers: { Authorization: "Bearer " + auth.token }, credentials: "omit", redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  const session = response.ok && await response.json();
  const exact = scopes => Array.isArray(scopes) && scopes.length === expected.length &&
    expected.every(s => scopes.includes(s));
  if (session?.authenticated !== true || session.sessionMethod !== "bearer-access-token" ||
      !(Date.parse(session.expiresAt) > Date.now()) || !exact(session.scopes) || !exact(session.permissions)) {
    fail(403, "Invalid management session.");
  }
  if (!person) return requirePersonal(client);
  const { selfSubject, environmentOwnerSubject, people } = await client.rpc("people.get", {}, signal);
  if (!selfSubject || selfSubject !== environmentOwnerSubject || selfSubject !== person.subject ||
      !people.some(p => p.subject === selfSubject) || person.expiresAt !== session.expiresAt) {
    fail(403, "Only the environment owner can manage providers.");
  }
}

export async function requirePerson({ client, person, url, auth }, fetch, signal) {
  const [sessionResult, peopleResult] = await Promise.allSettled([
    fetch(url + "/api/auth/session", {
      headers: { Authorization: "Bearer " + auth.token }, credentials: "omit", redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    }),
    client.rpc("people.get", {}),
  ]);
  if (sessionResult.status === "rejected") throw sessionResult.reason;
  const response = sessionResult.value;
  if (response.status >= 500 || response.status === 429) throw new Error("Session check unavailable.");
  const session = response.ok && await response.json();
  if (peopleResult.status === "rejected") throw peopleResult.reason;
  const { selfSubject, people, environmentOwnerSubject } = peopleResult.value;
  const withPreview = selfSubject === environmentOwnerSubject && session?.scopes?.includes("preview:operate");
  const exact = scopes => Array.isArray(scopes) && scopes.length === (withPreview ? 3 : 2) &&
    scopes.includes("orchestration:read") && scopes.includes("orchestration:operate") &&
    (!withPreview || scopes.includes("preview:operate"));
  if (session?.authenticated !== true || session.sessionMethod !== "bearer-access-token" ||
      session.expiresAt !== person.expiresAt || !(Date.parse(person.expiresAt) > Date.now()) ||
      !exact(session.scopes) || !exact(session.permissions)) fail(403, "Invalid person session.");
  if (!environmentOwnerSubject || !person.subject || selfSubject !== person.subject ||
      (person.soleOwner && (environmentOwnerSubject !== person.subject || people.length !== 1)) ||
      !people.some(p => p.subject === selfSubject)) fail(403, "Unexpected host identity.");
  return environmentOwnerSubject;
}

// The pinned SDK omits HTTP quota sources from its advertised capabilities.
export function usageSocket(open = address => new WebSocket(address)) {
  return address => {
    const url = new URL(address);
    const capabilities = url.searchParams.get(CLIENT_CAPABILITIES_QUERY_PARAM)?.split(",") ?? [];
    url.searchParams.set(CLIENT_CAPABILITIES_QUERY_PARAM, [...capabilities, HTTP_USAGE_LIMIT_SOURCES_CAPABILITY].join(","));
    return open(url.href);
  };
}

// Keep one authenticated subscription per environment. Neither a changed environment
// ID nor rejected credentials may turn an offline connection into another host.
export function connectHost({ environmentId, name, url, auth, fetch = globalThis.fetch, webSocketConstructor, person, personal, local }, onChange) {
  if (!environmentId || !name || !auth?.token || auth.type !== "bearer") {
    fail(400, "Missing host identity or session.");
  }
  url = endpoint(url, local);
  // Signed attachment URLs use the same path to the host as the SDK.
  const hostFetch = (input, init) => fetch(input, { ...init, redirect: "error" });
  const client = createSeszatClient({
    url, auth, label: "Nostreka", expectedEnvironmentId: environmentId, verifyDescriptor: true,
    fetch: hostFetch, webSocketConstructor: usageSocket(webSocketConstructor),
  });
  const control = new AbortController();
  const guarded = person || personal;
  let expiry;
  const host = { environmentId, name, url, auth, client, fetch: hostFetch, person, personal, ready: false, denied: false, generation: null,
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
            if (person) host.environmentOwnerSubject = await requirePerson(host, fetch, control.signal);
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
  if (!granted(host)) fail(403, "Access to this computer is unavailable.");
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

// Only fresh, published usage windows belong in the picker.
export async function refreshLimits(host, signal) {
  if (!host.config?.environment.capabilities.threadModelRouting) return;
  const request = host.client.rpc(WS_METHODS.serverGetModelRoutingState, {}, signal);
  host.limitRequest = request;
  const result = await request.catch(() => null);
  if (host.limitRequest === request) {
    host.limitRequest = null;
    if (!signal?.aborted) host.pools = result?.poolBudgetFresh ? result.pools.filter(p => p.published) : [];
  }
  signal?.throwIfAborted();
}

export function routingPreviewKey(projectId = null, runtimeMode = null, locationContext = false) {
  return JSON.stringify([projectId ?? null, runtimeMode ?? null, !!locationContext]);
}

export const routingTiers = ["routine", "standard", "complex", "all_in"];

export async function refreshModelRoutingPreview(
  host,
  { projectId = null, runtimeMode, locationContext = false } = {},
  signal,
) {
  if (!host.config?.environment.capabilities.threadModelRouting) return null;
  const key = routingPreviewKey(projectId, runtimeMode, locationContext);
  const pending = host.routingPreviewRequests ?? (host.routingPreviewRequests = new Map());
  const method = WS_METHODS.serverPreviewModelRouting ?? "server.previewModelRouting";
  const request = host.client.rpc(method, {
    projectId: projectId ?? null,
    ...(runtimeMode && { runtimeMode }),
    locationContext: !!locationContext,
    tiers: routingTiers,
  }, signal);
  pending.set(key, request);
  const result = await request.catch(() => null);
  if (pending.get(key) === request) {
    pending.delete(key);
    if (!signal?.aborted && result) {
      const cache = host.routingPreviews ?? (host.routingPreviews = new Map());
      cache.set(key, result);
    }
  }
  signal?.throwIfAborted();
  return result;
}

const effortIds = new Set(["reasoningEffort", "effort", "reasoning", "variant", "reasoning_effort",
  "thinking_level", "thought_level", "thinking"]);

export function controls(entry) {
  const descriptors = entry?.capabilities?.optionDescriptors ?? [];
  const reasoning = descriptors.find(d => d.type === "select" && d.role === "reasoning") ??
    descriptors.find(d => d.type === "select" && !d.role && effortIds.has(d.id));
  return descriptors.filter(d => d.role !== "mode").map(d => ({
    id: d.id, label: d.label, reasoning: d === reasoning, type: d.type,
    speed: d.id === "serviceTier" || d.id === "fastMode",
    value: d.currentValue ?? (d.type === "boolean" ? false : d.options.find(o => o.isDefault)?.id),
    options: d.options?.filter(o => !d.promptInjectedValues?.includes(o.id))
      .map(({ id, label, isDefault }) => ({ id, label, isDefault })),
  }));
}

export function accepts(control, value) {
  return control?.type === "boolean" ? typeof value === "boolean" : !!control?.options?.some(o => o.id === value);
}

function catalogModel(provider, model) {
  return provider?.models.find(m => m.slug === model) ?? provider?.models.find(m => m.aliases?.includes(model));
}

function limit(provider, model, entry, pools = []) {
  const now = Date.now();
  if (provider && modelRoutingUsesProxyPool(provider.driver)) {
    for (const pool of pools) {
      const match = modelRoutingPoolModel(pool.models, model) ?? (entry && modelRoutingPoolModel(pool.models, entry.slug));
      if (!match) continue;
      const window = pool.windows.find(w => w.exhausted && !w.stale &&
        (w.scope === "account" || w.models.includes(match)) && (!w.resetsAt || Date.parse(w.resetsAt) > now));
      if (window) return window;
    }
  }
  const limits = provider?.usageLimits;
  if (!limits) return;
  // Seszat can report a refusal before the utilization counter reaches 100%.
  if (limits.windows.some(w => w.exhausted)) {
    const windows = limits.windows.map(w => w.exhausted ? { ...w, usedPercent: 100 } : w);
    provider = { ...provider, usageLimits: { ...limits, windows } };
  }
  return exhaustedUsageWindow(provider, now, model) ??
    (entry && entry.slug !== model && exhaustedUsageWindow(provider, now, entry.slug));
}

export function providerMode(provider, requested) {
  const supported = provider.supportedRuntimeModes;
  if (!requested || !supported?.length || supported.includes(requested)) return requested;
  return RuntimeMode.literals.findLast(mode => !isRuntimeModeAbove(mode, requested) && supported.includes(mode));
}

// A folder's own default wins over the computer's. Seszat already keeps both within an administrator's limit.
export function defaultMode({ settings }, projectId) {
  return settings.projectSettingsOverrides?.[projectId]?.defaultRuntimeMode ?? settings.defaultRuntimeMode;
}

export function models(config, projectId = null, pools, runtimeMode = config && defaultMode(config, projectId)) {
  if (!config) return [];
  const rows = [];
  for (const provider of config.providers) {
    const { instanceId } = provider;
    // Seszat keeps offering the known models after a check that only failed for a moment.
    if (provider.applicationOnly || !provider.enabled || !provider.installed ||
        (provider.status !== "ready" && !provider.modelsRetained) ||
        provider.auth.status === "unauthenticated" || !isProviderAvailable(provider) ||
        (projectId === null && provider.supportsRepositoryFree === false) ||
        !resolveProjectProviderInstanceEnabled(config.settings, projectId, instanceId)) continue;
    const mode = providerMode(provider, runtimeMode);
    const preferred = provider.models.find(m => m.isDefault) ?? provider.models[0];
    for (const entry of provider.models) {
      const window = limit(provider, entry.slug, entry, pools);
      const unavailable = entry.subProvider && provider.subProviders?.some(p =>
        p.name === entry.subProvider && p.unavailableReason);
      const name = provider.displayName || provider.driver;
      const model = entry.name || entry.slug;
      const info = { label: model + " · " + name, provider: name, model, available: !unavailable && mode !== undefined,
        limited: !!window, resetsAt: window?.resetsAt };
      rows.push({ provider, entry, runtimeMode: mode, preferred: entry === preferred, info });
    }
  }
  return rows;
}

export function matches({ provider, entry }, selection) {
  return provider.instanceId === selection?.instanceId &&
    (entry.slug === selection.model || entry.aliases?.includes(selection.model));
}

export function validOptions(entry, selection) {
  const options = selection.options ?? [];
  if (!Array.isArray(options) || options.some(o => typeof o?.id !== "string") ||
      new Set(options.map(o => o.id)).size !== options.length) return false;
  const allowed = entry.controls ?? controls(entry);
  return options.every(({ id, value }) => accepts(allowed.find(c => c.id === id), value));
}

function checkUsage(config, selection, pools) {
  const provider = config.providers.find(p => p.instanceId === selection.instanceId);
  if (limit(provider, selection.model, catalogModel(provider, selection.model), pools)) {
    fail(409, "This model has reached its limit. Your draft is still here.");
  }
}

// Check before uploading or searching memory, then recheck on send. A stale
// choice must fail with the draft intact, never fall back to another model.
export async function checkReplyModel(host, { threadId, projectId = null, modelSelection, runtimeMode, signal, thread }) {
  if (threadId && !thread) thread = (await host.client.threads.get(threadId)).thread;
  if (!modelSelection && !thread) fail(409, "Choose a model before sending.");
  if (modelSelection && thread?.lineage?.relationshipToParent === "subagent") {
    fail(409, "Delegated tasks keep their model.");
  }
  // Usage readings inform the picker. Only the provider can refuse a manual turn.
  signal?.throwIfAborted();
  if (modelSelection) {
    const config = await host.client.getConfig();
    const rows = models(config, thread ? thread.projectId : projectId, host.pools, thread?.runtimeMode ?? runtimeMode);
    const row = rows.find(row => matches(row, modelSelection));
    if (!row?.info.available || !validOptions(row.entry, modelSelection)) {
      fail(409, "This model or its options are no longer available. Review your choice.");
    }
    return row.runtimeMode;
  }
  if (!thread.runtimeMode) return;
  const provider = host.config?.providers.find(p => p.instanceId === thread.modelSelection?.instanceId);
  if (provider) {
    const mode = providerMode(provider, thread.runtimeMode);
    if (!mode) fail(409, "This model does not support a permitted runtime mode.");
    return mode;
  }
}

async function automaticModel(host, projectId, signal) {
  const { client } = host;
  let config = await client.getConfig();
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
  if (!result.modelSelection) fail(409, "No model is ready on this computer.");
  checkUsage(config, result.modelSelection);
  return result.modelSelection;
}

// The best model of each family for one level of work, from the host's own routing. The routing's own choice comes first.
export async function modelChoices(host, complexity, signal) {
  if (!host.config?.environment.capabilities.threadModelRouting) fail(409, "This computer cannot choose a model by level or family.");
  const { tiers } = await host.client.rpc(WS_METHODS.serverPreviewModelRouting,
    { projectId: null, locationContext: false, tiers: [complexity] }, signal);
  signal?.throwIfAborted();
  return (tiers.find(row => row.complexity === complexity)?.alternatives ?? []).map(row => {
    const provider = host.config.providers?.find(p => p.instanceId === row.instanceId);
    return { family: row.modelFamily, available: row.available, name: catalogModel(provider, row.model)?.name || row.model,
      pin: { instanceId: row.instanceId, model: row.model, ...(row.options?.length && { options: row.options }) } };
  });
}

// A family the level does not offer or that is out of quota is an error, never another model.
// `fixed` marks a family the person named. A choice by level alone stays on Auto, which may change the model at a usage limit.
export function chooseModel(choices, complexity, family) {
  const pick = choices.find(row => row.available && (!family || row.family === family));
  if (!pick) {
    const free = choices.filter(row => row.available).map(row => row.family);
    fail(409, `No ${family ? family + " " : ""}model is available for ${complexity} work on this computer now.` +
      (free.length ? ` Available families: ${free.join(", ")}.` : ""));
  }
  return { complexity, ...(family && { fixed: true }), pin: pick.pin, name: pick.name };
}

// A launch and the initial message are one command. Retries reuse both IDs.
// Never start work as a side effect of reading a projection or reconnecting.
export const continuationDeleted = "The thread that continued this conversation was deleted.";
// A deleted thread and one that never started read alike. Only a start tells them apart: the deleted one keeps its ID.
export async function refuseTaken(host, threadId) {
  const deleted = await host.client.threads.getSnapshot(threadId, { bounded: true })
    .then(({ projection }) => projection.thread.deletedAt != null, error => error?.status === 404);
  fail(409, deleted ? continuationDeleted : "This conversation already continues in another window.");
}

export async function send(host, ref, message, {
  create = false, projectId = null, modelSelection, routedComplexity, automatic = false, title, commandId, messageId, delivery = "auto", targetRunId, signal,
  applicationAgentId, freshContext = false, runtimeMode: shownMode,
  // A person sends it from an app, so Seszat also starts the messages it held before.
  fromApp = false,
  // The model the person chose for this message. A steer has no model of its own to carry it.
  picked = modelSelection,
  // What the caller knows about the thread right now. Without it the whole thread is read again first.
  projection,
  // Called right before the message itself leaves. An earlier error means that nothing was sent.
  posting,
} = {}) {
  const { threadId } = ref;
  if (ref.environmentId !== host.environmentId) fail(503, "Reconnect to the computer.");
  const check = () => {
    signal?.throwIfAborted();
    requireOnline(host);
  };
  check();
  const { threads } = host.client;
  if (create) {
    if (delivery === "steer" || delivery === "queue") fail(409, "This run ended. Your draft is still here.");
    // An application names its own model. Without one, the host chooses.
    if (applicationAgentId) {
      if (!host.config?.environment.capabilities.threadModelRouting) {
        fail(503, "Automatic model selection is unavailable on this computer. Your draft is still here.");
      }
    } else if (automatic) modelSelection = await automaticModel(host, projectId, signal);
    const runtimeMode = applicationAgentId || (!modelSelection && automatic) ? undefined :
      await checkReplyModel(host, { projectId, modelSelection, runtimeMode: shownMode, signal });
    if (shownMode && runtimeMode !== shownMode) fail(409, "The permissions available here changed. Review them before sending.");
    check();
    const explicitTitle = title?.trim();
    const launchModelSelection =
      modelSelection && routedComplexity && host.config?.environment.capabilities.threadModelRouting
        ? { complexity: routedComplexity, pin: modelSelection }
        : modelSelection;
    posting?.();
    return threads.create({
      threadId, commandId, projectId,
      title: explicitTitle || message.text.trim().split("\n")[0].slice(0, 100) || "Conversation",
      ...(!explicitTitle && { generateTitle: true }),
      modelSelection: launchModelSelection, runtimeMode,
      ...(applicationAgentId && { applicationAgentId }),
      initialMessage: { ...message, messageId },
    });
  }
  const { thread, runs } = projection ?? await threads.get(threadId);
  const active = runs.findLast(r => r.threadId === threadId && (r.status === "running" || r.status === "waiting"));
  if (delivery === "steer" && (!active || active.id !== targetRunId || thread.archivedAt || thread.settledAt)) {
    fail(409, "This run ended. Your draft is still here.");
  }
  const runtimeMode = delivery === "steer" ? undefined : await checkReplyModel(host, { thread, modelSelection: applicationAgentId ? undefined : modelSelection, signal });
  if (thread.archivedAt) { check(); await threads.unarchive(threadId); }
  if (thread.settledAt) { check(); await threads.unsettle(threadId); }
  check();
  if (runtimeMode && runtimeMode !== thread.runtimeMode) {
    await threads.setRuntimeMode(threadId, runtimeMode);
    check();
  }
  // The message alone cannot show that somebody picked the model Auto already uses, and Auto would
  // replace it at a usage limit.
  if (fromApp && thread.autoModelTier && picked?.model === thread.modelSelection.model &&
      picked.instanceId === thread.modelSelection.instanceId) {
    await threads.setModelSelection(threadId, thread.modelSelection);
    check();
  }
  posting?.();
  return threads.send(threadId, {
    ...message, ...(modelSelection && { modelSelection }), ...(freshContext && { freshContext: true }),
    commandId, messageId, delivery, targetRunId, retryOnLostAck: false, ...(fromApp && { creationSource: "web" }),
  });
}

// Seszat stores the environment owner's threads without a subject. Sharing
// and operator access never transfer ownership to the person using Tet.
export function ownsThread(host, thread) {
  return (thread.ownerSubject ?? host.environmentOwnerSubject ?? null) === (host.person?.subject ?? null);
}
