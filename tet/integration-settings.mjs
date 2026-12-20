// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { fail } from "../shared/seszat.mjs";
import { builtinTests, catalog, searchRegistry } from "./integration-catalog.mjs";
import { REDIRECT_URIS as redirects } from "./integration-oauth.mjs";

const plain = value => value && typeof value === "object" && !Array.isArray(value);
const short = (value, limit) => typeof value === "string" && value.trim() && value.length <= limit;
const stateOf = value => value ? "set" : "missing";
const catalogItem = entry => catalog.find(item => item.id === entry?.catalogId);
const invalid = () => fail(400, "Check the integration settings.");
const stale = () => fail(409, "This integration changed. Reload it and try again.");

// Only public fields enter settings. A secret field uses its own name in the store, never a caller's environment name.
function settingsFor(module, input = {}) {
  if (!plain(input)) invalid();
  const settings = {};
  for (const [key, value] of Object.entries(input)) {
    const field = module.fields.find(f => f.name === key && f.type !== "secret");
    if (!field || !["string", "number", "boolean"].includes(typeof value) || String(value).length > 2048) invalid();
    if (value === "" && !field.required) continue;
    // Both encryption selects have a default even when the mail form is showing a JMAP account.
    if (input.protocol === "jmap" && (key === "imapTls" || key === "smtpTls")) continue;
    if (key === "imgw.teryt") settings.imgw = { teryt: value };
    else settings[key] = value;
  }
  // Provider validators expect an Env name even though person entries never resolve it in the environment.
  if (input.protocol === "jmap") settings.tokenEnv = "INTEGRATION_SECRET";
  if (input.protocol === "caldav" || input.protocol === "imap") settings.passwordEnv = "INTEGRATION_SECRET";
  if (input.protocol === "imap") settings.smtpPasswordEnv = "INTEGRATION_SMTP_SECRET";
  if (input.protocol === "ics") settings.urlEnv = "INTEGRATION_SECRET";
  return settings;
}

function publicSettings(settings) {
  const values = Object.fromEntries(Object.entries(settings).filter(([key]) => !key.endsWith("Env")));
  if (settings.protocol === "ics") {
    delete values.url;
    delete values.calendars;
  }
  if (values.imgw) {
    values["imgw.teryt"] = values.imgw.teryt;
    delete values.imgw;
  }
  return values;
}

function credentials(entry, fields, previous, { secrets = {}, token }) {
  if (!plain(secrets)) invalid();
  const next = { ...previous };
  for (const [key, value] of Object.entries(secrets)) {
    if (!fields.some(field => field.type === "secret" && field.name === key)) invalid();
    if (entry.builtin.protocol && !Object.hasOwn(entry.builtin, key)) invalid();
    if (value === null) delete next[key];
    else if (short(value, 16_384)) next[key] = ["passwordEnv", "smtpPasswordEnv"].includes(key) ? value : value.trim();
    else invalid();
  }
  if (token !== undefined) {
    if (entry.builtin || (entry.catalogId && !catalogItem(entry).auth.token)) invalid();
    delete next.grant;
    if (token === null) delete next.token;
    else if (short(token, 16_384) && !/[\r\n]/.test(token)) next.token = token.trim();
    else invalid();
  }
  return next;
}

export function integrationSettings({ store, managed, builtins, declare, revisionOf, secret, reload, changed,
  now, oauth, request, test }) {
  const providers = Object.values(builtins).filter(module => module.fields).map(({ kind, fields }) =>
    ({ kind, name: kind[0].toUpperCase() + kind.slice(1), fields }));
  const fixed = new Map(managed.map(bank => [bank.id, bank]));
  const results = new Map();
  let people;

  function prepare(row) {
    const { source, catalogId, registryName, issuer, clientScope, disconnected, ...config } = row.entry;
    const bank = declare(config, row.setup);
    const scope = clientScope ?? (catalogItem(row.entry)?.auth.issuer ? "catalog" : "integration:" + bank.id);
    return { ...bank, person: row, source, catalogId, registryName, issuer, clientScope: scope, disconnected,
      grant: row.secrets.grant && JSON.parse(row.secrets.grant) };
  }

  function load() {
    people = new Map(store.rows().map(row => [row.entry.id, prepare(row)]));
    reload([...managed, ...[...people.values()].filter(bank => !fixed.has(bank.id) && !bank.person.setup && !bank.disconnected)]);
  }
  store.expire();
  load();

  function current(bank) {
    if (!bank.person) return bank;
    const latest = people.get(bank.id);
    if (!latest || latest.person.generation !== bank.person.generation) stale();
    return latest;
  }

  function publish(id, row, { client, keepListing } = {}) {
    if (row) prepare(row);
    store.write(id, row, client);
    if (!keepListing) results.delete(id);
    load();
    changed();
    return people.get(id);
  }

  function save(bank, changes, options) {
    const { entry, secrets, generation } = current(bank).person;
    return publish(bank.id, { entry, secrets, generation: generation + 1, setup: false, ...changes }, options);
  }

  function report(bank, state, details) {
    if (bank.person && people.get(bank.id)?.person.generation !== bank.person.generation) return;
    const previous = results.get(bank.id);
    const before = previous?.status;
    if (details && before && JSON.stringify(previous.listing) === JSON.stringify(details)) return;
    if (!details && before?.state === state) return;
    const status = details && before ? before : { state, at: new Date(now()).toISOString() };
    results.set(bank.id, { listing: details ?? previous?.listing, status });
    changed();
  }

  function saveGrant(bank, grant) {
    const latest = current(bank);
    store.saveGrant(bank.id, grant);
    latest.grant = grant;
    latest.person.secrets.grant = JSON.stringify(grant);
  }

  function view(bank) {
    const { id, name, kind, url, spaces, observer, person, grant, catalogId, registryName, settings } = bank;
    const collision = person && fixed.has(id);
    const result = collision ? undefined : results.get(id);
    const info = catalogItem(bank);
    const issuer = bank.issuer ?? info?.auth.issuer ?? grant?.issuer;
    const own = issuer && store.clients.get(issuer, "*", bank.clientScope);
    const keys = new Set(Object.keys(settings ?? {}).filter(key => key.endsWith("Env")));
    if (person) for (const field of bank.module?.fields ?? []) if (field.type === "secret") keys.add(field.name);
    const token = secret(bank, "token");
    const secrets = kind ? Object.fromEntries([...keys].map(key => [key, stateOf(secret(bank, key))]))
      : { token: stateOf(token), grant: stateOf(grant), clientSecret: stateOf(own?.clientSecret) };
    const auth = kind ? (kind === "microsoft" ? "oauth" : keys.size ? "token" : "none")
      : token || bank.tokenEnv ? "token" : grant || info || bank.issuer ? "oauth" : "none";
    const connected = kind ? [...keys].some(key => secret(bank, key)) : token || grant;
    const state = connected ? "connected" : bank.issuer && !own && !bank.disconnected ? "needs_client" : "not_connected";
    return {
      id, name, source: person ? bank.source : "managed", readOnly: !person || !!collision,
      ...(kind && { kind, settings: publicSettings(settings) }), ...(url && { url }),
      ...(catalogId && { catalogId }), ...(registryName && { registryName }),
      secrets, auth, ...(grant?.account && { account: grant.account }), spaces,
      ...(result?.listing && { toolDescriptions: result.listing.toolDescriptions }),
      tools: { ...Object.fromEntries((bank.readTools ?? []).map(tool => [tool, "read"])), ...result?.listing?.tools,
        ...Object.fromEntries(bank.classes) },
      observer, observable: result?.listing?.observable ?? (observer || kind === "mail" || kind === "calendar" || !!settings?.imgw),
      setup: !!person?.setup,
      status: collision ? { state: "failed", detail: "A managed integration has this ID." } : result?.status ?? { state },
      revision: revisionOf(bank),
    };
  }

  function add(p, setup = false) {
    const id = "i-" + randomUUID();
    const { source, spaces = ["personal"] } = p;
    const entry = { id, source, spaces };
    let fields = [];
    if (source === "builtin") {
      const provider = providers.find(item => item.kind === p.kind);
      if (!provider) invalid();
      fields = provider.fields;
      entry.builtin = { kind: p.kind, ...settingsFor(provider, p.settings) };
      entry.name = p.name ?? provider.name;
    } else if (source === "catalog") {
      const item = catalogItem(p);
      if (!item) invalid();
      Object.assign(entry, { name: p.name ?? item.name, url: item.url, catalogId: item.id });
    } else if (source === "url" || source === "registry") {
      if (!short(p.url, 2048)) invalid();
      if (source === "registry") {
        if (!short(p.registryName, 200)) invalid();
        entry.registryName = p.registryName;
      }
      entry.url = p.url;
      entry.name = p.name ?? URL.parse(p.url)?.host;
    } else invalid();
    const secrets = setup ? {} : credentials(entry, fields, {}, p);
    return view(publish(id, { entry, secrets, setup, generation: 1 }));
  }

  function update(bank, p) {
    if (revisionOf(bank) !== p.revision) stale();
    const entry = { ...bank.person.entry };
    for (const key of ["name", "spaces", "tools", "observer"]) if (p[key] !== undefined) entry[key] = p[key];
    if (p.settings !== undefined) {
      if (!bank.module?.fields) invalid();
      entry.builtin = { kind: bank.kind, ...settingsFor(bank.module, p.settings) };
    }
    const sameProtocol = entry.builtin?.protocol === bank.settings?.protocol;
    const secrets = credentials(entry, bank.module?.fields ?? [], sameProtocol ? bank.person.secrets : {}, p);
    let client;
    if (p.client !== undefined) {
      const issuer = bank.issuer ?? catalogItem(bank)?.auth.issuer;
      const { clientId, clientSecret } = p.client ?? {};
      if (!issuer || !short(clientId, 2048) || (clientSecret != null && !short(clientSecret, 16_384))) invalid();
      client = { source: "own", issuer, redirectUri: "*", scope: bank.clientScope,
        clientId: clientId.trim(), clientSecret: clientSecret?.trim() };
    }
    if (secrets.token || bank.kind && (p.settings || p.secrets)) delete entry.disconnected;
    if (p.token === null) entry.disconnected = true;
    // Keep the last listing when only the name, Spaces or tool policy changed.
    const keepListing = !client && p.token === undefined && p.settings === undefined && !Object.keys(p.secrets ?? {}).length;
    return view(save(bank, { entry, secrets }, { client, keepListing }));
  }

  async function rpc(p, signal) {
    signal?.throwIfAborted();
    if (store.expire()) { load(); changed(); }
    const { op } = p ?? {};
    if (op === "list") {
      const entries = [...managed, ...people.values()].map(view);
      const revision = createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
      return { revision, entries, catalog, builtins: providers, redirectUris: redirects };
    }
    if (op === "searchRegistry") return searchRegistry(p, signal, request);
    if (op === "add") return add(p);
    let id = p?.id;
    if (op === "completeSignIn") {
      if (!short(p.state, 1024) || !(id = store.signingIn(p.state))) fail(400, "Start sign-in again.");
    }
    const bank = fixed.get(id) ?? people.get(id);
    if (!bank) fail(404, "Integration unavailable.");
    if (op === "test") {
      if (bank.person?.setup || bank.disconnected) return view(bank);
      try {
        const probe = catalogItem(bank)?.test ?? builtinTests[bank.kind];
        await test(bank, probe, signal);
        report(bank, probe ? "working" : "listed");
      } catch (error) {
        signal?.throwIfAborted();
        report(bank, error.status === 401 ? "needs_sign_in" : "failed");
      }
      return view(current(bank));
    }
    if (!bank.person) fail(403, "Managed integrations are read-only.");
    if (op === "update") return update(bank, p);
    if (op === "remove" || op === "disconnect") {
      // Revoke reads the client row before removal. Cut off local access without waiting for the network.
      const revocation = bank.grant && oauth.revoke(bank.grant).catch(() => {});
      const next = op === "remove" ? publish(id, null)
        : save(bank, { entry: { ...bank.person.entry, disconnected: true }, setup: bank.person.setup, secrets: {} });
      await revocation;
      return next ? view(next) : { id, removed: true };
    }
    if (bank.kind) invalid();
    if (op === "signIn") {
      const { redirectUri } = p;
      const target = typeof redirectUri === "string" && URL.parse(redirectUri);
      if (!Object.values(redirects).includes(redirectUri) &&
          !(target?.protocol === "https:" && redirectUri === target.origin + "/app/")) invalid();
      const start = bank.person.setup ? save(bank, {}) : bank;
      const result = await oauth.begin({ id, url: bank.url, catalogAuth: catalogItem(bank)?.auth }, redirectUri);
      signal?.throwIfAborted();
      current(start);
      if (result.needsClient) {
        const { issuer, scope } = result.needsClient;
        const next = save(start, { entry: { ...start.person.entry, issuer, clientScope: scope } });
        if (next.disconnected || next.grant || next.person.secrets.token) report(next, "needs_client");
        return { entry: view(next) };
      }
      return { entry: view(start), authorizationUrl: result.authorizationUrl, issuerHost: new URL(result.authorizationUrl).host };
    }
    if (op === "completeSignIn") {
      const { state, code, iss, error } = p;
      const result = await oauth.complete({ state, code, iss, error });
      signal?.throwIfAborted();
      if (result.id !== id) invalid();
      const entry = { ...bank.person.entry, disconnected: false, issuer: result.grant.issuer };
      const signed = save(bank, { entry, secrets: { grant: JSON.stringify(result.grant) } });
      const item = catalogItem(signed);
      if (!signed.grant.account && item?.account) {
        // GitHub and Todoist offer an authenticated profile read instead of an ID token.
        try {
          const account = await test(signed, item.test, signal, item.account);
          if (account) {
            saveGrant(signed, { ...current(signed).grant, account });
            changed();
          }
        } catch (error) {
          signal?.throwIfAborted();
          report(signed, error.status === 401 ? "needs_sign_in" : "failed");
        }
      }
      return view(current(signed));
    }
    invalid();
  }

  return {
    rpc, setup: p => add(p, true), report, current,
    needsSignIn: bank => results.get(bank.id)?.status.state === "needs_sign_in",
    token(bank, lock, rejected) {
      return oauth.token(() => current(bank).grant, lock, grant => saveGrant(bank, grant), rejected);
    },
  };
}
