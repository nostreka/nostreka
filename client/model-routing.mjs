// SPDX-License-Identifier: MPL-2.0
import { is } from "effect/Schema";
import { ModelRoutingPolicy, WS_METHODS, isProviderAvailable, modelRoutingCandidateId } from "@seszat/contracts";
import { controls, fail, routingTiers, validOptions } from "../shared/seszat.mjs";

// A portable catalog contains no provider configuration, login or instance credentials.
export function routingCatalog(config) {
  const entries = [];
  for (const provider of config.providers ?? []) {
    if (provider.applicationOnly || !provider.enabled || !provider.installed || provider.status !== "ready" ||
        provider.auth?.status === "unauthenticated" || !isProviderAvailable(provider)) continue;
    for (const model of provider.models ?? []) {
      if (!model.capabilities?.modelFamily || (model.subProvider &&
          provider.subProviders?.some(p => p.name === model.subProvider && p.unavailableReason))) continue;
      entries.push({
        harness: provider.driver, provider: provider.displayName || provider.driver,
        slug: model.slug, name: model.name || model.slug, aliases: model.aliases ?? [],
        isDefault: Boolean(model.isDefault), isLegacy: Boolean(model.isLegacy),
        modelFamily: model.capabilities.modelFamily, controls: controls(model),
      });
    }
  }
  return entries;
}

export async function modelRouting(client, projectId, signal, config) {
  const { tiers } = await client.rpc(WS_METHODS.serverPreviewModelRouting, {
    projectId: projectId ?? null, locationContext: false, tiers: routingTiers,
  }, signal);
  return tiers.map(({ complexity, enabled, status, winner, alternatives }) => {
    const provider = winner?.instanceId && config?.providers?.find(p => p.instanceId === winner.instanceId);
    const model = provider?.models?.find(m => m.slug === winner.model || m.aliases?.includes(winner.model));
    const effort = controls(model).find(c => c.reasoning);
    return { complexity, enabled, status, winner, alternatives,
      ...(effort && { reasoning: { id: effort.id, value: effort.value } }) };
  });
}

export async function routingDocument(client, signal) {
  const { document } = await client.rpc(WS_METHODS.serverGetModelRouting, {}, signal);
  return document;
}

const validPolicy = is(ModelRoutingPolicy);

// Seszat candidate IDs stringify option values. An offline exemption must also match their types.
const savedTargetKey = ({ harness, model, options }) => JSON.stringify([harness, model,
  options.map(({ id, value }) => [id, value]).sort()]);

export function validateRouting(policy, hosts, currentPolicy) {
  if (!validPolicy(policy)) fail(400, "Provide a complete ModelRoutingPolicy.");
  const catalog = hosts.flatMap(host => host.ready ? host.models : []);
  // A sleeping host cannot vouch for new choices, but its saved targets remain portable.
  const saved = new Set(Object.values(currentPolicy?.classes ?? {}).flatMap(t => t.targets.map(savedTargetKey)));
  const classes = {};
  for (const tier of routingTiers) {
    const { enabled, targets } = policy.classes[tier];
    if (enabled && !targets.length) fail(400, `Tier ${tier} needs at least one target.`);
    const seen = new Set();
    classes[tier] = { enabled, targets: targets.map(({ harness, model, options }) => {
      const target = { harness, model, options: options.map(({ id, value }) => ({ id, value })) };
      if (!saved.has(savedTargetKey(target))) {
        const entries = catalog.filter(m => m.harness === harness && (m.slug === model || m.aliases.includes(model)));
        if (!entries.length) fail(400, `Tier ${tier}: model "${model}" is not in the live catalog for harness "${harness}".`);
        const entry = entries.find(m => validOptions(m, { options }));
        if (!entry) fail(400, `Tier ${tier}: invalid options for ${harness}/${model}.`);
        target.model = entry.slug;
      }
      const key = modelRoutingCandidateId(target);
      if (seen.has(key)) fail(400, `Tier ${tier} repeats a target.`);
      seen.add(key);
      return target;
    }) };
  }
  const { boostedFamilies } = policy;
  if (boostedFamilies?.some(f => !currentPolicy?.boostedFamilies?.includes(f) && !catalog.some(m => m.modelFamily === f))) {
    fail(400, "Unknown model family.");
  }
  return { schemaVersion: 2, classes, boostedFamilies };
}

export async function publishRouting(client, policy, expectedRevision, signal) {
  if (expectedRevision !== null && (typeof expectedRevision !== "string" || !expectedRevision || expectedRevision.length > 64)) {
    fail(400, "Provide the current routing revision.");
  }
  try {
    const { document } = await client.rpc(WS_METHODS.serverUpdateModelRouting, { expectedRevision, policy }, signal);
    return document;
  } catch (error) {
    // Seszat reports compare-and-set failures as SettingsSyncError without a status.
    if (((await routingDocument(client, signal))?.revision ?? null) !== expectedRevision) {
      fail(409, "Model routing changed. Refresh before saving.");
    }
    throw error;
  }
}
