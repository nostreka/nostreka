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

export async function modelRouting(client, projectId, signal) {
  const { tiers } = await client.rpc(WS_METHODS.serverPreviewModelRouting, {
    projectId: projectId ?? null, locationContext: false, tiers: routingTiers,
  }, signal);
  return tiers.map(({ complexity, enabled, status, winner, alternatives }) => ({
    complexity, enabled, status, winner, alternatives,
  }));
}

export async function routingDocument(client, signal) {
  const { document } = await client.rpc(WS_METHODS.serverGetModelRouting, {}, signal);
  return document;
}

const validPolicy = is(ModelRoutingPolicy);

export function validateRouting(policy, hosts) {
  if (!validPolicy(policy)) fail(400, "Provide a complete ModelRoutingPolicy.");
  const catalog = hosts.flatMap(host => host.models);
  const classes = {};
  for (const tier of routingTiers) {
    const { enabled, targets } = policy.classes[tier];
    if (enabled && !targets.length) fail(400, `Tier ${tier} needs at least one target.`);
    const seen = new Set();
    classes[tier] = { enabled, targets: targets.map(({ harness, model, options }) => {
      const entries = catalog.filter(m => m.harness === harness && (m.slug === model || m.aliases.includes(model)));
      if (!entries.length) fail(400, `Tier ${tier}: model "${model}" is not in the live catalog for harness "${harness}".`);
      const entry = entries.find(m => validOptions(m, { options }));
      if (!entry) fail(400, `Tier ${tier}: invalid options for ${harness}/${model}.`);
      const target = { harness, model: entry.slug, options: options.map(({ id, value }) => ({ id, value })) };
      const key = modelRoutingCandidateId(target);
      if (seen.has(key)) fail(400, `Tier ${tier} repeats a target.`);
      seen.add(key);
      return target;
    }) };
  }
  const { boostedFamilies } = policy;
  if (boostedFamilies?.some(f => !catalog.some(m => m.modelFamily === f))) fail(400, "Unknown model family.");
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
