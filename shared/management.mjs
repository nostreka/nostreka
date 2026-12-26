// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import * as Schema from "effect/Schema";
import {
  AcpRegistryAcceptUrlAuthInput, AcpRegistryPrepareInput, AcpRegistrySearchInput,
  McpGatewayServerInput, McpGatewaySignInCompleteInput,
  ProviderConsumeResetCreditInput, ProviderInstallCancelInput, ProviderMcpSignInCompleteInput,
  ProviderMcpSignInStartInput, ProviderSetupInput, ProviderUsageAccess, ServerProviderUpdateInput,
  CloudSpeechApiKey, CloudSpeechProvider, PeerLinkRequestAnswerInput, ServerSettingsPatch, SpeechLanguage, UsageSummaryInput, globalIdleCompaction,
} from "@seszat/contracts";
import { localModel } from "./dictation.mjs";

const settingsKeys = ["defaultRuntimeMode", "autoResumeLimitedThreads", "idleCompaction",
  "promptSuggestionsEnabled", "storageCleanup", "autoUpdateProviders", "usageLimitSources", "mcpServers",
  "mcpGatewayEnabled"];
const retention = ["worktreeAfterDays", "browserArtifactsAfterDays", "logsAfterDays"];
const pick = (object, keys) => Object.fromEntries(keys.map(key => [key, object[key]]));
const entries = (object, map) => Object.fromEntries(Object.entries(object).map(([id, value]) => [id, map(value)]));
const empty = Schema.Struct({});
const dictationEngine = Schema.NullOr(Schema.Literals(["local", ...CloudSpeechProvider.literals]));
const preference = { prefer: Schema.optionalKey(SpeechLanguage) };
const storageFields = ServerSettingsPatch.fields.storageCleanup.schema.fields;
const cleanup = { storageCleanup: Schema.optionalKey(Schema.Struct(pick(storageFields, retention))) };
const managedDefaults = { childTempMinutes: 30, tempHours: 2, buildHours: 24, dependencyHours: 24,
  finishedHours: 24, inactiveHours: 168 };
const settingsSchema = Schema.Struct({ ...pick(ServerSettingsPatch.fields, settingsKeys), ...cleanup });
function managedSchemas(defaults) {
  const fields = storageFields.managedRetention?.schema.fields;
  if (!fields || !Object.keys(defaults).every(key => fields[key])) return;
  const extended = { storageCleanup: Schema.optionalKey(Schema.Struct({
    ...pick(storageFields, [...retention, "managedBudgetGiB", "setupReserveGiB"]),
    managedRetention: Schema.optionalKey(Schema.Struct(pick(fields, Object.keys(defaults)))),
  })) };
  return {
    defaults,
    settings: Schema.Struct({ ...pick(ServerSettingsPatch.fields, settingsKeys), ...extended }),
    preview: Schema.Struct({ ...extended, includeManagedStorage: Schema.optionalKey(Schema.Boolean) }),
  };
}
const standard = managedSchemas(managedDefaults);
const disposable = managedSchemas({ ...managedDefaults, discardLocalChanges: false, scratchHours: null });
const name = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const instance = ProviderSetupInput.fields;
// McpStartupMessageInput in the engine's contracts, which a host pinned to an older engine doesn't have.
const mcpFailure = Schema.Struct({ ...instance, name: Schema.String.check(Schema.isMaxLength(1024)),
  definedBy: Schema.Literals(["agent", "settings", "project"]), projectId: Schema.NullOr(name) });
const gatewayServer = Schema.Struct({ server: McpGatewayServerInput.fields.server });
const gatewayComplete = Schema.Struct({
  server: McpGatewaySignInCompleteInput.fields.server,
  callbackUrl: McpGatewaySignInCompleteInput.fields.callbackUrl,
});

// The engine already redacts secrets. Project again here so inline values, secret
// references and later additions to the settings schema cannot reach the device.
function variable({ name, value, sensitive, valueRedacted }, secret = false) {
  return secret || sensitive || valueRedacted
    ? { name, sensitive: true, value: "", valueRedacted: !!(valueRedacted || value) }
    : { name, sensitive: false, value };
}

function transport({ type, command, args, env, url, headers, oauth }) {
  if (type === "stdio") return { type, command, args, env: env.map(v => variable(v)) };
  if (type !== "http") throw new Error("Unsupported MCP transport.");
  return { type, url, headers: headers.map(v => variable(v)), oauth: oauth && {
    clientId: oauth.clientId, issuer: oauth.issuer, tokenEndpoint: oauth.tokenEndpoint,
    clientSecret: oauth.clientSecret && variable(oauth.clientSecret, true),
  } };
}

// Rules written by hand in the settings file also decide about worktrees. The page shows them as they are.
function worktreeRules({ storageCleanup, worktreeCleanup, projectSettingsOverrides = {} }) {
  const policies = [worktreeCleanup, ...Object.values(projectSettingsOverrides).map(o => o.worktreeCleanup)].filter(Boolean);
  return {
    custom: !!policies.length || storageCleanup.worktreeSettledAfterDays != null ||
      ["worktreeOnMerge", "worktreeOnDelete", "worktreeUnchanged"].some(key => storageCleanup[key]),
    removesUntracked: [storageCleanup, ...policies.map(p => p.rules)].some(r => r?.worktreeKeepWhen === "tracked-changes"),
  };
}

function settingsView(settings, managed) {
  return {
    ...pick(settings, settingsKeys),
    idleCompaction: globalIdleCompaction(settings),
    storageCleanup: pick(settings.storageCleanup, retention),
    ...(managed && { managedStorage: {
      managedBudgetGiB: settings.storageCleanup.managedBudgetGiB ?? null,
      setupReserveGiB: settings.storageCleanup.setupReserveGiB ?? 5,
      managedRetention: Object.fromEntries(Object.entries(managed.defaults).map(([key, fallback]) =>
        [key, settings.storageCleanup.managedRetention?.[key] ?? fallback])),
    } }),
    worktreeRules: worktreeRules(settings),
    usageLimitSources: entries(settings.usageLimitSources, ({ kind, url, label, enabled, managementKey }) =>
      ({ kind, url, label, enabled, managementKeySet: !!managementKey })),
    mcpServers: entries(settings.mcpServers, server =>
      ({ enabled: server.enabled, transport: transport(server.transport) })),
  };
}

function check(ok) {
  if (!ok) throw new Error("Invalid management request.");
}

async function settingsPatch(input, rpc) {
  let saved;
  check(Object.keys(input).length);
  check(input.defaultRuntimeMode === undefined || ["auto", "approval-required", "full-access"].includes(input.defaultRuntimeMode));
  for (const [id, source] of Object.entries(input.usageLimitSources ?? {})) {
    check(id.trim() && !Object.hasOwn(Object.prototype, id));
    if (!source) continue;
    if (typeof source.managementKeySet === "boolean") delete source.managementKeySet;
    check(source.managementKey === undefined || typeof source.managementKey === "string");
    // Omission keeps the saved key (including a reference). An empty string clears it.
    if (source.managementKey === undefined) {
      saved ??= (await rpc("server.getSettings", {})).usageLimitSources;
      source.managementKey = saved[id]?.managementKey ?? "";
    }
  }
  for (const server of Object.values(input.mcpServers ?? {})) {
    const secret = server?.transport?.oauth?.clientSecret;
    if (secret) secret.sensitive = true;
  }
  return input;
}

function installState({ driver, operationId, phase, downloadedBytes, totalBytes, version, installedVersion, message }) {
  return { driver, operationId, phase, downloadedBytes, totalBytes, version, installedVersion, message };
}

// These SDK streams immediately publish their current value, including null.
// Returning from for-await closes this subscription, even on a long-lived panel.
async function snapshot(client, signal, method, input, event) {
  for await (const value of client.subscribe(method, input, { signal })) {
    if (!event || value?.type === event) return event ? value.payload : value;
  }
  throw new Error("Missing host snapshot.");
}

export function hostManagement(client, rpc, signal, providerRow, { voice, answerLink }) {
  const config = () => rpc("server.getConfig", {});
  const mutate = async providerInstanceMutation => {
    signal.throwIfAborted();
    await rpc("server.updateSettings", { patch: {}, providerInstanceMutation });
    return true;
  };
  async function edit({ instanceId, ...changes }, remove = false) {
    const { providers, settings } = await config();
    const row = providers.find(p => p.instanceId === instanceId);
    check(row);
    const previous = Object.hasOwn(settings.providerInstances, instanceId) ?
      settings.providerInstances[instanceId] : { driver: row.driver };
    check(previous.driver === row.driver);
    if (remove) {
      check(instanceId !== row.driver && !row.applicationOnly && !previous.applicationOnly);
      return mutate({ operation: "remove", instanceId });
    }
    return mutate({ operation: "upsert", instanceId, instance: { ...previous, ...changes } });
  }
  const sources = async () => (await snapshot(client, signal, "subscribeServerConfig",
    { usageLimitSources: true, omitKeybindings: true }, "usageLimitSourcesUpdated")).sources;

  // Offering a method only where the engine supports it lets a page say why it's missing.
  let managed;
  const available = async () => {
    const { environment } = await config();
    const { storageCleanupPreview, dictationChoice } = environment?.capabilities ?? {};
    managed = storageCleanupPreview && environment.capabilities.managedStorage &&
      (environment.capabilities.disposableRetention && disposable ? disposable : standard);
    return Object.keys(methods).filter(m => m === "server.previewStorageCleanup" || m === "cancelStoragePreview" ? storageCleanupPreview :
      m.startsWith("dictation.") ? voice && dictationChoice : true);
  };
  const previews = {};
  async function runCleanup({ storageCleanup = {} }) {
    const { storageCleanup: saved } = await rpc("server.getSettings", {});
    if (Object.entries(storageCleanup).some(([key, days]) => days !== saved[key])) {
      // The engine cleans up as soon as these change, so a separate run would only report what was left.
      const since = Date.now();
      await rpc("server.updateSettings", { patch: { storageCleanup } });
      for await (const report of client.subscribe("server.getStorageCleanupReport", {}, { signal })) {
        if (Date.parse(report?.startedAt) >= since) return report;
      }
      throw new Error("Missing cleanup report.");
    }
    return rpc("server.runStorageCleanup", {});
  }

  let downloadFailed = false;
  async function speechModels() {
    const response = await voice("models", { signal });
    check(response.ok);
    return (await response.json()).models;
  }
  // `prefer` is the person's own language. It picks the model while recognition is automatic.
  async function dictation({ prefer = "auto" } = {}) {
    const [settings, models] = await Promise.all([rpc("server.getSettings", {}), speechModels()]);
    const { dictationEngine: engine, dictationLanguage: language, cloudSpeechCredentials } = settings;
    const wanted = language === "auto" ? prefer : language;
    const current = models.find(m => m.id === settings.speechModelId);
    // An installed model that knows the language stays, whoever chose it.
    const model = current?.state === "installed" && engine === "local" && (wanted === "auto" || current.languages.includes(wanted))
      ? current : localModel(models, wanted);
    return { engine, language, keys: entries(cloudSpeechCredentials, key => !!key),
      model: { ...pick(model, ["id", "name", "size", "state", "downloaded"]), failed: downloadFailed } };
  }
  const modelAction = async (action, modelId) => check((await voice("models/" + action, { method: "POST",
    type: "application/json", body: JSON.stringify({ modelId }) })).ok);

  // Each wire method has a closed input schema. Only entries without an adapter
  // have the same input and safe reply as their corresponding engine method.
  const methods = {
    ...(answerLink && { "peerLinks.answerRequest": [PeerLinkRequestAnswerInput, input => {
      check(input.answer.type === "link");
      return answerLink(input, signal);
    }] }),
    getHostSettings: [empty, async () => settingsView(await rpc("server.getSettings", {}), managed)],
    setHostSettings: [settingsSchema, async patch => {
      // Removing a server or changing its address via settings leaves its gateway token behind;
      // sign out first while the saved config still names the old address, keeping project-shared grants.
      if (patch.mcpServers && Object.keys(patch.mcpServers).length) {
        const { mcpServers = {} } = await rpc("server.getSettings", {});
        for (const [id, next] of Object.entries(patch.mcpServers)) {
          const prev = Object.hasOwn(mcpServers, id) ? mcpServers[id]?.transport : undefined;
          if (prev?.type === "http" && (next === null || next.transport?.type !== "http" || next.transport.url !== prev.url)) {
            await rpc("mcpGateway.signOut", { server: id, removingFrom: null });
          }
        }
      }
      await rpc("server.updateSettings", { patch });
      return true;
    }],
    "server.getUsageSummary": [UsageSummaryInput],
    getUsageLimits: [Schema.Struct({ refresh: Schema.optionalKey(Schema.Boolean) }), async ({ refresh }) => {
      if (refresh) await rpc("server.refreshProviders", { limitsOnly: true, fresh: true });
      const [{ providers, settings }, limits] = await Promise.all([config(), sources()]);
      return { providers: providers.map(row => ({ ...providerRow(row),
        usageAccess: settings.providerInstances[row.instanceId]?.usageAccess })), sources: limits };
    }],
    "provider.consumeResetCredit": [ProviderConsumeResetCreditInput, async input => {
      const row = input.instanceId
        ? (await config()).providers.find(p => p.instanceId === input.instanceId)
        : (await sources()).find(s => s.id === input.sourceId)?.accounts.find(a => a.id === input.accountId);
      check(row?.driver === "codex");
      signal.throwIfAborted();
      return rpc("provider.consumeResetCredit", input);
    }],
    setProviderUsageAccess: [Schema.Struct({ ...instance, usageAccess: ProviderUsageAccess }), edit],
    setProviderEnabled: [Schema.Struct({ ...instance, enabled: Schema.Boolean }), edit],
    "provider.install.start": [ProviderSetupInput, async input => installState(await rpc("provider.install.start", input))],
    "provider.install.cancel": [ProviderInstallCancelInput, async input => installState(await rpc("provider.install.cancel", input))],
    "provider.install.status": [ProviderSetupInput, async input =>
      installState(await snapshot(client, signal, "provider.install.subscribe", input))],
    "server.updateProvider": [ServerProviderUpdateInput, async input =>
      (await rpc("server.updateProvider", input)).providers.map(providerRow)],
    "server.searchAcpRegistry": [AcpRegistrySearchInput],
    "server.prepareAcpRegistryAgent": [AcpRegistryPrepareInput],
    "server.acceptAcpRegistryUrlAuth": [AcpRegistryAcceptUrlAuthInput],
    createProviderInstance: [Schema.Struct({ driver: Schema.Literals(["codex", "claudeAgent", "acpRegistry"]),
      displayName: name, agentId: Schema.optionalKey(AcpRegistryPrepareInput.fields.agentId) }), async ({ driver, displayName, agentId }) => {
      check((driver === "acpRegistry") === !!agentId);
      const instanceId = driver + "_" + randomUUID();
      const config = agentId ? { agentId } : driver === "codex" ? { setupMode: "managed" }
        : { homePath: "~/.local/share/nostreka/accounts/" + instanceId };
      await mutate({ operation: "create", instanceId, instance: { driver, displayName, enabled: true, config } });
      return { instanceId };
    }],
    renameProviderInstance: [Schema.Struct({ ...instance, displayName: name }), edit],
    removeProviderInstance: [ProviderSetupInput, input => edit(input, true)],
    listProviderThreads: [ProviderSetupInput, async ({ instanceId }) => {
      const threads = await client.threads.list({ includeArchived: true, includeOlderSettled: true, includeSubagents: true });
      return threads.filter(t => t.providerInstanceId === instanceId || t.modelSelection?.instanceId === instanceId)
        .map(({ id, title }) => ({ threadId: id, title }));
    }],
    "tools.agentMcpServers": [empty, async () => {
      const { servers } = await rpc("tools.agentMcpServers", {});
      return { servers: servers.map(server => ({ ...server, transport: server.transport && transport(server.transport) })) };
    }],
    "provider.mcpSignIn.start": [ProviderMcpSignInStartInput],
    "provider.mcpSignIn.complete": [ProviderMcpSignInCompleteInput],
    // The agent's own words, which can hold a secret. The engine gives them to the owner alone.
    "provider.mcpStartupMessage": [mcpFailure],
    "mcpGateway.servers": [empty],
    "mcpGateway.signIn.start": [gatewayServer],
    "mcpGateway.signIn.complete": [gatewayComplete],
    "mcpGateway.signOut": [gatewayServer],
    "server.getStorageCleanupReport": [empty, () => snapshot(client, signal, "server.getStorageCleanupReport", {})],
    "server.getDatabaseStorage": [empty, () => snapshot(client, signal, "server.getDatabaseStorage", {})],
    // The automatic usage scan and the agent preview each have their own reader.
    "server.previewStorageCleanup": [Schema.Struct(cleanup), input => {
      const kind = input.includeManagedStorage ? "managed" : "regular";
      previews[kind]?.abort();
      const preview = previews[kind] = new AbortController();
      return client.rpc("server.previewStorageCleanup", input, AbortSignal.any([signal, preview.signal]));
    }],
    cancelStoragePreview: [Schema.Struct({ includeManagedStorage: Schema.Boolean }), ({ includeManagedStorage }) => {
      previews[includeManagedStorage ? "managed" : "regular"]?.abort();
      return true;
    }],
    "server.runStorageCleanup": [Schema.Struct(cleanup), runCleanup],
    "dictation.state": [Schema.Struct(preference), dictation],
    // The local model is saved with the choice, so dictation starts working when its download ends, even with this page closed.
    "dictation.choose": [Schema.Struct({ ...preference, engine: Schema.optionalKey(dictationEngine),
      language: Schema.optionalKey(SpeechLanguage) }), async ({ engine, language, prefer }) => {
      await rpc("server.updateSettings", { patch: { ...(engine !== undefined && { dictationEngine: engine }),
        ...(language !== undefined && { dictationLanguage: language }) } });
      const state = await dictation({ prefer });
      if (state.engine === "local") await rpc("server.updateSettings", { patch: { speechModelId: state.model.id } });
      return state;
    }],
    "dictation.download": [Schema.Struct(preference), async input => {
      const { model } = await dictation(input);
      downloadFailed = false;
      // The engine answers when the download ends, and keeps going if this channel closes.
      modelAction("download", model.id).catch(() => { downloadFailed = true; });
      return true;
    }],
    "dictation.cancel": [Schema.Struct(preference), async input => {
      await modelAction("cancel", (await dictation(input)).model.id);
      return true;
    }],
    "dictation.remove": [Schema.Struct(preference), async input => {
      const { engine, model } = await dictation(input);
      if (engine === "local") await rpc("server.updateSettings", { patch: { dictationEngine: null } });
      await modelAction("remove", model.id);
      return true;
    }],
    // Write-only. The state says whether a service has a key, never what it is.
    "dictation.setKey": [Schema.Struct({ provider: CloudSpeechProvider, key: Schema.NullOr(CloudSpeechApiKey) }), async ({ provider, key }) => {
      const { dictationEngine } = await rpc("server.getSettings", {});
      await rpc("server.updateSettings", { patch: { cloudSpeechCredentials: { [provider]: key ?? "" },
        ...(key === null && dictationEngine === provider && { dictationEngine: null }) } });
      return true;
    }],
  };
  return {
    available,
    settingsKeys,
    async request(method, input) {
      check(typeof method === "string" && Object.hasOwn(methods, method));
      const [base, handle] = methods[method];
      const schema = managed && method === "setHostSettings" ? managed.settings :
        managed && method === "server.previewStorageCleanup" ? managed.preview : base;
      // Decode a copy before defaults are applied, so missing keys and explicit clears differ.
      if (method === "setHostSettings") input = await settingsPatch(structuredClone(input), rpc);
      signal.throwIfAborted();
      const decoded = Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(input);
      return handle ? handle(decoded) : rpc(method, decoded);
    },
  };
}
