// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import * as Schema from "effect/Schema";
import {
  AcpRegistryAcceptUrlAuthInput, AcpRegistryPrepareInput, AcpRegistrySearchInput,
  ProviderConsumeResetCreditInput, ProviderInstallCancelInput, ProviderMcpSignInCompleteInput,
  ProviderMcpSignInStartInput, ProviderSetupInput, ProviderUsageAccess, ServerProviderUpdateInput,
  ServerSettingsPatch, UsageSummaryInput, globalIdleCompaction,
} from "@seszat/contracts";

const settingsKeys = ["defaultRuntimeMode", "autoResumeLimitedThreads", "idleCompaction",
  "promptSuggestionsEnabled", "storageCleanup", "autoUpdateProviders", "usageLimitSources", "mcpServers"];
const retention = ["worktreeAfterDays", "browserArtifactsAfterDays", "logsAfterDays"];
const pick = (object, keys) => Object.fromEntries(keys.map(key => [key, object[key]]));
const entries = (object, map) => Object.fromEntries(Object.entries(object).map(([id, value]) => [id, map(value)]));
const empty = Schema.Struct({});
const settingsSchema = Schema.Struct(pick(ServerSettingsPatch.fields, settingsKeys));
const name = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const instance = ProviderSetupInput.fields;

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

function settingsView(settings) {
  return {
    ...pick(settings, settingsKeys),
    idleCompaction: globalIdleCompaction(settings),
    storageCleanup: pick(settings.storageCleanup, retention),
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
  check(Object.keys(input).length && Object.keys(input.storageCleanup ?? {}).every(k => retention.includes(k)));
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

export function hostManagement(client, rpc, signal, providerRow) {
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

  // Each wire method has a closed input schema. Only entries without an adapter
  // have the same input and safe reply as their corresponding engine method.
  const methods = {
    getHostSettings: [empty, async () => settingsView(await rpc("server.getSettings", {}))],
    setHostSettings: [settingsSchema, async patch => {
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
    "server.getStorageCleanupReport": [empty, () => snapshot(client, signal, "server.getStorageCleanupReport", {})],
    "server.getDatabaseStorage": [empty, () => snapshot(client, signal, "server.getDatabaseStorage", {})],
    "server.runStorageCleanup": [empty],
  };
  return {
    methods: Object.keys(methods),
    settingsKeys,
    async request(method, input) {
      check(typeof method === "string" && Object.hasOwn(methods, method));
      const [schema, handle] = methods[method];
      // Decode a copy before defaults are applied, so missing keys and explicit clears differ.
      if (method === "setHostSettings") input = await settingsPatch(structuredClone(input), rpc);
      signal.throwIfAborted();
      const decoded = Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(input);
      return handle ? handle(decoded) : rpc(method, decoded);
    },
  };
}
