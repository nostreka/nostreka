// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { clampManagedRuntimeMode, managedRuntimeModeDenial, RuntimeMode } from "@seszat/contracts";
import { accepts, controls, defaultMode, matches, models, providerMode, routingPreviewKey, validOptions } from "../shared/seszat.mjs";

const key = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const modelId = ({ provider, entry }) => key([provider.instanceId, entry.slug]);
const levels = { Fast: "low", Normal: "medium", Pro: "high" };
export const AUTO_TIERS = ["standard", "complex", "all_in"];
const drivers = new Set(["codex", "claudeAgent", "antigravity", "cursor", "openCode", "kiro",
  "openai", "anthropic", "openrouter", "ollama", "muse", "pi", "fx"]);

export function rememberedTier(autoTiers, spaceId) {
  const space = autoTiers?.[spaceId];
  if (AUTO_TIERS.includes(space)) return space;
  const fallback = autoTiers?.["*"];
  if (AUTO_TIERS.includes(fallback)) return fallback;
  return "standard";
}

export function autoCandidateChoice(view, tier, id) {
  const tierView = view.autoRouting?.tiers?.find(t => t.id === tier);
  const candidate = tierView?.alternatives?.find(c => c.id === id);
  if (!candidate?.available) return;
  return { id: candidate.id, options: candidate.options ?? [] };
}

export function availableMode(model, effort) {
  return !!model?.available && (model.efforts?.length ? model.efforts.some(o => o.id === effort) : effort === undefined);
}

function modesFor(catalog, preferred, saved) {
  return Object.entries(levels).map(([name, level]) => {
    const custom = saved?.[name];
    if (custom) {
      const model = catalog.find(m => m.id === custom.id);
      return { name, id: custom.id, effort: custom.effort, custom: true, available: availableMode(model, custom.effort) };
    }
    const effort = name === "Normal" && !preferred?.efforts?.length ? undefined : level;
    return { name, id: preferred?.id, effort, available: availableMode(preferred, effort) };
  });
}

export function modeChoice(view, name) {
  const mode = view.chatModes?.find(m => m.name === name);
  if (!mode?.available) return;
  const model = view.modelOptions.find(row => row.id === mode.id);
  return { id: mode.id, mode: name, options: mode.effort === undefined ? [] :
    [{ id: model.effortId, value: mode.effort }] };
}

function applyOptions(entry, base, changes) {
  if (!Array.isArray(changes)) return;
  const allowed = controls(entry);
  const options = new Map(base.options?.map(o => [o.id, o.value]));
  for (const change of changes) {
    const control = allowed.find(c => key(c.id) === change?.id);
    if (!control || !accepts(control, change.value)) return;
    options.set(control.id, change.value);
  }
  const selection = changes.length ? { ...base, options: [...options].map(([id, value]) => ({ id, value })) } : base;
  if (validOptions(entry, selection)) return selection;
}

export function offeredModes(config, provider) {
  return RuntimeMode.literals.filter(mode => (!provider?.supportedRuntimeModes || provider.supportedRuntimeModes.includes(mode)) &&
    !managedRuntimeModeDenial(config.managedPolicy, mode));
}

// A mode chosen for a draft can come from another computer, which allowed more.
const chosenMode = ({ config }, v) => v.runtimeMode && clampManagedRuntimeMode(config.managedPolicy, v.runtimeMode);

// What the draft shows is also what its first run gets.
export function draftPermissions(host, v, selection, canChoose) {
  const { config } = host;
  const provider = config.providers.find(p => p.instanceId === selection?.instanceId);
  const requested = chosenMode(host, v) ?? defaultMode(config, v.projectId);
  return { mode: (provider && providerMode(provider, requested)) ?? requested, modes: canChoose ? offeredModes(config, provider) : [] };
}

// Only the broker needs provider instance IDs or raw option keys. A restored
// draft carries the same opaque choices as a click in the picker.
export function picker(host, v, creating, choice) {
  const projectId = creating ? v.projectId ?? null : v.live.projectId;
  const threadMode = v.live.workspace?.runtimeMode;
  const runtimeMode = threadMode ?? chosenMode(host, v);
  const inherited = v.live.modelSelection;
  const { chatModes, autoTiers, spaceId } = v;
  const preferred = host.projectModels?.get(projectId) ?? host.config.settings.defaultModelSelection;
  const routingPreview = host.routingPreviews?.get(routingPreviewKey(projectId, threadMode, false)) ?? null;
  const inputs = [host.config, host.pools, routingPreview, projectId, runtimeMode, preferred, inherited, creating, choice, chatModes, autoTiers, spaceId, v.live.activeModel];
  const cached = v.picker;
  if (cached && Date.now() < cached.expires && inputs.every((value, i) => value === cached.inputs[i])) return cached.result;
  const result = select(host, { projectId, runtimeMode, preferred, inherited, creating, choice, chatModes, autoTiers, spaceId, routingPreview });
  // Steering has no model parameter. A different choice needs its own turn.
  const active = v.live.activeModel;
  if (active && result.selection) {
    const signature = ({ instanceId, model, options = [] }) =>
      key([instanceId, model, options.map(({ id, value }) => [id, value]).sort()]);
    result.view.queueNext = signature(active) !== signature(result.selection);
  }
  let expires = Infinity;
  for (const model of result.view.modelOptions) {
    if (model.resetsAt) {
      const reset = Date.parse(model.resetsAt);
      if (reset < expires) expires = reset;
    }
  }
  v.picker = { inputs, expires, result };
  return result;
}

function mapPreviewCandidate(rows, modelOptions, candidate) {
  if (!candidate) return null;
  const index = rows.findIndex(row => matches(row, candidate));
  if (index < 0) return null;
  const row = rows[index];
  const optionRow = modelOptions[index];
  const allowed = controls(row.entry);
  const hashedOptions = [];
  for (const option of candidate.options ?? []) {
    const control = allowed.find(c => c.id === option.id);
    if (control && accepts(control, option.value)) {
      hashedOptions.push({ id: key(control.id), value: option.value });
    }
  }
  const reasoning = allowed.find(c => c.reasoning);
  const effortValue = reasoning
    ? (candidate.options?.find(o => o.id === reasoning.id)?.value ?? reasoning.value)
    : undefined;
  const effortLabel = reasoning?.options?.find(o => o.id === effortValue)?.label;
  return {
    id: optionRow.id,
    label: optionRow.label,
    model: optionRow.model,
    shortName: optionRow.shortName,
    subProvider: optionRow.subProvider,
    provider: optionRow.provider,
    driver: optionRow.driver,
    modelFamily: candidate.modelFamily,
    effort: effortValue,
    effortLabel,
    options: hashedOptions,
    rawSelection: {
      instanceId: row.provider.instanceId,
      model: row.entry.slug,
      options: candidate.options ?? [],
    },
    available: Boolean(candidate.available && row.info.available),
    reserve: Boolean(candidate.reserve),
    limited: !candidate.available && candidate.reasonCode === "exhausted",
    resetsAt: candidate.availableAt || undefined,
    headroom: candidate.headroom ?? null,
    reasonCode: candidate.reasonCode,
  };
}

function buildAutoRouting(rows, modelOptions, routingPreview, { creating, choice, autoTiers, spaceId }) {
  if (!routingPreview?.tiers?.length) return null;
  const tiers = AUTO_TIERS.map(id => {
    const raw = routingPreview.tiers.find(t => t.complexity === id);
    if (!raw) {
      return { id, enabled: false, status: "unsatisfiable", reason: null, winner: null, alternatives: [] };
    }
    const winner = mapPreviewCandidate(rows, modelOptions, raw.winner);
    const alternatives = (raw.alternatives ?? [])
      .map(c => mapPreviewCandidate(rows, modelOptions, c))
      .filter(Boolean);
    return {
      id,
      enabled: Boolean(raw.enabled),
      status: raw.status,
      reason: raw.reason ?? null,
      winner,
      alternatives,
    };
  });
  if (!tiers.some(t => t.enabled)) return null;
  const preferredTier = (choice?.autoTier && AUTO_TIERS.includes(choice.autoTier))
    ? choice.autoTier
    : rememberedTier(autoTiers, spaceId);
  const tier = tiers.find(t => t.id === preferredTier && t.enabled)?.id
    ?? tiers.find(t => t.enabled)?.id
    ?? "standard";
  const active = Boolean(creating && (!choice || choice.autoTier));
  return { active, tier, source: routingPreview.source ?? "default", tiers };
}

function stripRaw(candidate) {
  if (!candidate) return null;
  const { rawSelection: _, ...pub } = candidate;
  return pub;
}

function select(host, { projectId, runtimeMode, preferred, inherited, choice, creating, chatModes, autoTiers, spaceId, routingPreview }) {
  const rows = models(host.config, projectId, host.pools, runtimeMode);
  const modelOptions = rows.map(row => {
    const { shortName, subProvider, isLegacy, badge } = row.entry;
    const { driver, instanceId } = row.provider;
    const effort = controls(row.entry).find(c => c.reasoning);
    return { id: modelId(row), ...row.info, shortName, subProvider, isLegacy, badge,
      effortId: effort && key(effort.id), efforts: effort?.options,
      providerId: key(instanceId), driver: drivers.has(driver) ? driver : undefined };
  });
  // A second instance can offer the same model through a different account.
  // Count configured providers before filtering out failed or offline routes.
  const enabled = host.config.providers.filter(p => !p.applicationOnly && p.enabled && p.installed);
  const initial = creating ? preferred : inherited;
  const selectedIndex = initial ? rows.findIndex(row => matches(row, initial)) :
    creating && enabled.length === 1 ? rows.findIndex(row => row.preferred) : -1;
  const auto = buildAutoRouting(rows, modelOptions, routingPreview, { creating, choice, autoTiers, spaceId });
  const publicAuto = auto && {
    active: auto.active,
    tier: auto.tier,
    source: auto.source,
    tiers: auto.tiers.map(t => ({
      id: t.id, enabled: t.enabled, status: t.status, reason: t.reason,
      winner: stripRaw(t.winner),
      alternatives: t.alternatives.map(stripRaw),
    })),
  };
  const view = { modelOptions, modelId: choice?.id || "", currentModel: null, modelRequired: true,
    ...(publicAuto ? { autoRouting: publicAuto } : {
      chatModes: modesFor(modelOptions, modelOptions[rows.findIndex(row => matches(row, preferred))] ?? modelOptions[selectedIndex], chatModes),
    }) };

  // New conversations with Auto routing resolve directly to the previewed winner.
  if (creating && auto?.active) {
    const tierView = auto.tiers.find(t => t.id === auto.tier);
    const winner = tierView?.winner;
    if (!winner) {
      const firstAlt = tierView?.alternatives?.[0];
      view.currentModel = firstAlt
        ? { ...stripRaw(firstAlt), available: false, controls: [], auto: true, autoTier: auto.tier }
        : { model: tierView?.reason || "Model unavailable", label: tierView?.reason || "Model unavailable",
            available: false, controls: [], auto: true, autoTier: auto.tier, limited: tierView?.status === "waiting" };
      return { view };
    }
    const index = rows.findIndex(row => matches(row, winner.rawSelection));
    const row = rows[index];
    const selection = validOptions(row.entry, winner.rawSelection)
      ? winner.rawSelection
      : { instanceId: row.provider.instanceId, model: row.entry.slug };
    const settings = controls(row.entry).map(c => ({
      ...c, id: key(c.id), value: selection.options?.find(o => o.id === c.id)?.value ?? c.value,
    }));
    const effort = settings.find(c => c.reasoning);
    view.currentModel = { ...modelOptions[index], available: winner.available && !!selection,
      controls: settings, effort: effort?.value,
      effortLabel: effort?.options.find(o => o.id === effort.value)?.label,
      auto: true, autoTier: auto.tier, reserve: winner.reserve, headroom: winner.headroom };
    return { view, selection, routedComplexity: auto.tier };
  }

  let base = initial;
  if (creating && !publicAuto) {
    const normal = modeChoice(view, "Normal");
    if (normal) {
      const row = rows[modelOptions.findIndex(o => o.id === normal.id)];
      const defaults = matches(row, preferred) ? preferred :
        { instanceId: row.provider.instanceId, model: row.entry.slug };
      base = validOptions(row.entry, defaults) ? applyOptions(row.entry, defaults, normal.options) : defaults;
    } else if (chatModes?.Normal) {
      // A saved assignment can disappear when changing project or host catalog.
      base = undefined;
      if (!choice) view.currentModel = { model: "Model unavailable", available: false, controls: [] };
    }
  }
  const index = choice?.id ? modelOptions.findIndex(o => o.id === choice.id) : rows.findIndex(row => matches(row, base));
  const row = rows[index];
  if (!row) {
    if (base || choice?.id) {
      const model = choice?.id ? "Model unavailable" : base.model;
      view.currentModel = { model, label: model, available: false, controls: [] };
    }
    return { view };
  }
  const saved = matches(row, base) ? base : matches(row, preferred) ? preferred : undefined;
  // A stale saved option must block sending, but the person can explicitly
  // reselect the model using its current offer.
  const selected = saved && (!choice?.id || validOptions(row.entry, saved)) ? saved :
    { instanceId: row.provider.instanceId, model: row.entry.slug };
  const selection = applyOptions(row.entry, selected, choice?.options ?? []);
  const settings = controls(row.entry).map(c => ({
    ...c, id: key(c.id), value: selection?.options?.find(o => o.id === c.id)?.value ?? c.value,
  }));
  const effort = settings.find(c => c.reasoning);
  view.currentModel = { ...modelOptions[index], available: row.info.available && !!selection, controls: settings,
    effort: effort?.value, effortLabel: effort?.options.find(o => o.id === effort.value)?.label };
  if (selection && view.chatModes) {
    const matching = view.chatModes.filter(m => m.id === view.currentModel.id && m.effort === effort?.value);
    view.chatMode = matching.find(m => m.name === (choice?.mode ?? "Normal"))?.name ?? matching[0]?.name;
  }
  return { view, selection: creating || choice?.id ? selection : undefined };
}
