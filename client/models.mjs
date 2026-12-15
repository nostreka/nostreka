// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { accepts, controls, matches, models, validOptions } from "../shared/seszat.mjs";

const key = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const modelId = ({ provider, entry }) => key([provider.instanceId, entry.slug]);
const levels = { Fast: "low", Normal: "medium", Pro: "high" };
const drivers = new Set(["codex", "claudeAgent", "antigravity", "cursor", "openCode", "kiro",
  "openai", "anthropic", "openrouter", "ollama", "muse", "pi", "fx"]);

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

// Only the broker needs provider instance IDs or raw option keys. A restored
// draft carries the same opaque choices as a click in the picker.
export function picker(host, v, creating, choice) {
  const projectId = creating ? v.projectId ?? null : v.live.projectId;
  const runtimeMode = v.live.workspace?.runtimeMode;
  const inherited = v.live.modelSelection;
  const { chatModes } = v;
  const preferred = host.projectModels?.get(projectId) ?? host.config.settings.defaultModelSelection;
  const inputs = [host.config, host.pools, projectId, runtimeMode, preferred, inherited, creating, choice, chatModes, v.live.activeModel];
  const cached = v.picker;
  if (cached && Date.now() < cached.expires && inputs.every((value, i) => value === cached.inputs[i])) return cached.result;
  const result = select(host, { projectId, runtimeMode, preferred, inherited, creating, choice, chatModes });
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

function select(host, { projectId, runtimeMode, preferred, inherited, choice, creating, chatModes }) {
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
  const view = { modelOptions, modelId: choice?.id || "", currentModel: null, modelRequired: true,
    chatModes: modesFor(modelOptions, modelOptions[rows.findIndex(row => matches(row, preferred))] ?? modelOptions[selectedIndex], chatModes) };
  let base = initial;
  if (creating) {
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
  const index = choice ? modelOptions.findIndex(o => o.id === choice.id) : rows.findIndex(row => matches(row, base));
  const row = rows[index];
  if (!row) {
    if (base || choice) {
      const model = choice ? "Model unavailable" : base.model;
      view.currentModel = { model, label: model, available: false, controls: [] };
    }
    return { view };
  }
  const saved = matches(row, base) ? base : matches(row, preferred) ? preferred : undefined;
  // A stale saved option must block sending, but the person can explicitly
  // reselect the model using its current offer.
  const selected = saved && (!choice || validOptions(row.entry, saved)) ? saved :
    { instanceId: row.provider.instanceId, model: row.entry.slug };
  const selection = applyOptions(row.entry, selected, choice?.options ?? []);
  const settings = controls(row.entry).map(c => ({
    ...c, id: key(c.id), value: selection?.options?.find(o => o.id === c.id)?.value ?? c.value,
  }));
  const effort = settings.find(c => c.reasoning);
  view.currentModel = { ...modelOptions[index], available: row.info.available && !!selection, controls: settings,
    effort: effort?.value, effortLabel: effort?.options.find(o => o.id === effort.value)?.label };
  if (selection) {
    const matching = view.chatModes.filter(m => m.id === view.currentModel.id && m.effort === effort?.value);
    view.chatMode = matching.find(m => m.name === (choice?.mode ?? "Normal"))?.name ?? matching[0]?.name;
  }
  return { view, selection: creating || choice ? selection : undefined };
}
