// SPDX-License-Identifier: MPL-2.0
import { isProviderAvailable, PROVIDER_DISPLAY_NAMES, resolveInitialThreadModel, resolveProjectProviderInstanceEnabled } from "@seszat/contracts";
import { fail } from "../shared/seszat.mjs";

// Here Tet runs without a shell or files, and its tool-free work runs on the same model.
const complete = new Set(["codex", "claudeAgent", "antigravity"]);
// These can hold the conversation too, for a person who has or wants nothing else.
const drivers = new Set([...complete, "acpRegistry", "fx", "kiro"]);

export const sameModel = (a, b) => a?.instanceId === b?.instanceId && a?.model === b?.model;
const nameOf = provider => provider.displayName || PROVIDER_DISPLAY_NAMES[provider.driver] || provider.instanceId;

// The one model behind everything Tet does. Every reader keeps this object, so a change applies from its next use.
// Without the person's own choice it follows the model of new threads, or the first provider able to run Tet.
export function createTetModel(db, home) {
  db.exec("CREATE TABLE IF NOT EXISTS tet_model (id INTEGER PRIMARY KEY CHECK(id=1), instanceId TEXT NOT NULL, model TEXT NOT NULL)");
  const sql = db.createTagStore();
  let choice = sql.get`SELECT instanceId,model FROM tet_model` ?? null;

  async function read() {
    if (!home.ready) fail(503, "Tet is offline.");
    const { settings, providers } = await home.client.getConfig();
    // An instance reserved for Tet leaves only the reserved ones here.
    const able = providers.filter(p => drivers.has(p.driver) && p.enabled && p.installed && p.auth.status !== "unauthenticated" &&
      isProviderAvailable(p) && resolveProjectProviderInstanceEnabled(settings, null, p.instanceId, true));
    const find = selection => {
      const provider = able.find(p => p.instanceId === selection?.instanceId);
      const model = provider?.models.find(m => m.slug === selection.model || m.aliases?.includes(selection.model));
      return model && { provider, model };
    };
    const resolve = (settings, providers) => resolveInitialThreadModel(settings, providers, null, Date.now(), true).modelSelection;
    // New threads may start on a provider that cannot run Tet, or not all of it.
    const automaticIn = providers => [settings, { ...settings, defaultModelSelection: null }]
      .map(s => resolve(s, providers)).find(selection => providers.some(p => p.instanceId === selection?.instanceId) && find(selection));
    const automatic = automaticIn(able.filter(p => complete.has(p.driver))) ?? automaticIn(able);
    return { able, find, automatic };
  }

  return {
    // Nothing when no provider is ready. Seszat then names the problem. It also picks the model for
    // tool-free work when Tet's own provider cannot run any.
    async current({ toolFree = false } = {}) {
      const { find, automatic } = await read();
      const selection = choice ?? automatic ?? undefined;
      const found = find(selection);
      if (choice && !found) fail(409, `Tet’s model, ${choice.model}, is not available. Sign in to its provider on Tet’s host or choose another model in Settings.`);
      return toolFree && found && !complete.has(found.provider.driver) ? undefined : selection;
    },
    async settings({ choice: next } = {}) {
      const { able, find, automatic } = await read();
      if (next === null) {
        sql.run`DELETE FROM tet_model`;
        choice = null;
      } else if (next !== undefined) {
        if (!find(next)) fail(409, "This model is no longer available. Choose another one.");
        choice = { instanceId: next.instanceId, model: next.model };
        sql.run`INSERT OR REPLACE INTO tet_model VALUES (1,${choice.instanceId},${choice.model})`;
      }
      const picked = find(automatic);
      return {
        choice, available: !choice || !!find(choice),
        automatic: picked ? { provider: nameOf(picked.provider), name: picked.model.name || picked.model.slug } : null,
        providers: able.map(p => ({ instanceId: p.instanceId, name: nameOf(p), models: p.models.map(m => ({ model: m.slug, name: m.name || m.slug })) })),
      };
    },
  };
}

// Every tool-free run of the home goes through here. The purpose is what its usage counts under.
export async function toolFree(home, purpose, prompt, outputSchema, signal) {
  const modelSelection = await home.model.current({ toolFree: true });
  const answer = await home.client.rpc("server.runEphemeral", { prompt, outputSchema, ...(modelSelection && { modelSelection }) }, signal);
  home.usage.add(purpose, answer);
  return answer;
}
