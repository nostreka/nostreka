// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { accepts, controls, matches, models, validOptions } from "../shared/seszat.mjs";

const key = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const modelId = ({ provider, entry }) => key([provider.instanceId, entry.slug]);
const levels = ["low", "medium", "high"];
const drivers = new Set(["codex", "claudeAgent", "antigravity", "cursor", "openCode", "kiro",
  "openai", "anthropic", "openrouter", "ollama", "muse", "pi", "fx"]);

function quickPicks(rows) {
  const preferred = rows.filter(row => row.preferred);
  const picks = [];
  for (const driver of ["codex", "claudeAgent", "antigravity"]) {
    const row = preferred.find(row => row.provider.driver === driver);
    if (row) picks.push(row);
  }
  for (const row of preferred) {
    if (picks.length === 3) break;
    if (!picks.includes(row)) picks.push(row);
  }
  return picks;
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
export function picker(host, { projectId, runtimeMode, inherited, choice, creating }) {
  const rows = models(host.config, projectId, host.pools, runtimeMode);
  const preferred = host.projectModels?.get(projectId) ?? host.config.settings.defaultModelSelection;
  const base = creating ? preferred : inherited;
  const shortcuts = quickPicks(rows);
  const modelOptions = rows.map(row => {
    const quick = shortcuts.indexOf(row);
    const { shortName, subProvider, isLegacy, badge } = row.entry;
    const { driver, instanceId } = row.provider;
    const info = { id: modelId(row), ...row.info, quick, shortName, subProvider, isLegacy, badge,
      providerId: key(instanceId), driver: drivers.has(driver) ? driver : undefined };
    if (quick >= 0 && row.provider.driver === "codex") {
      const effort = controls(row.entry).find(c => c.reasoning);
      if (effort) info.quickEffort = { id: key(effort.id),
        options: levels.flatMap(level => effort.options.filter(o => o.id === level)) };
    }
    return info;
  });
  const index = choice ? modelOptions.findIndex(o => o.id === choice.id) : rows.findIndex(row => matches(row, base));
  const row = rows[index];
  const view = { modelOptions, modelId: choice?.id || "", currentModel: null, modelRequired: true };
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
  return { view, selection: creating || choice ? selection : undefined };
}
