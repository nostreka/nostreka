// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { fail } from "../shared/seszat.mjs";
import { builtinTests, catalog, searchRegistry } from "./integration-catalog.mjs";
import { isPublic, REDIRECT_URIS as redirects } from "./integration-oauth.mjs";

const plain = value => value && typeof value === "object" && !Array.isArray(value);
const short = (value, limit) => typeof value === "string" && value.trim() && value.length <= limit;
const stateOf = value => value ? "set" : "missing";
const catalogItem = entry => catalog.find(item => item.id === entry?.catalogId);
const invalid = () => fail(400, "Check the integration settings.");
const stale = () => fail(409, "This integration changed. Reload it and try again.");

// Only the owner may supply a local MCP address. Check the URL parser's canonical host before posting a card.
function publicServer(url) {
  const target = URL.parse(url);
  if (target?.protocol !== "https:") return false;
  const host = target.hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  if (isIP(host)) return isPublic(host);
  return host.includes(".") && host.length <= 253 && !/(^|\.)(localhost|local|lan|internal|home\.arpa)$/.test(host)
    && host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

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

// Identifies the permissions a form was filled from, apart from the connection.
const permissionsOf = ({ spaces, classes, observer }) =>
  createHash("sha256").update(JSON.stringify([spaces, [...classes], observer])).digest("hex").slice(0, 16);

// Applies what the person changed since `base` to the current permissions. A value equal to its base is a copy, not
// a choice. When the same permission changed elsewhere to something else, the current value stays and is reported.
// `enforced` turns a class the form started from into the one in `classes`, when the tool list came in between.
function mergePermissions({ spaces, classes, observer }, p, enforced) {
  const { base } = p;
  if (!plain(base)) invalid();
  const next = {}, conflicts = [];
  if (p.spaces !== undefined) {
    if (!Array.isArray(p.spaces) || !Array.isArray(base.spaces)) invalid();
    next.spaces = [...spaces.filter(id => p.spaces.includes(id) || !base.spaces.includes(id)),
      ...p.spaces.filter(id => !base.spaces.includes(id) && !spaces.includes(id))];
    // Each form left a different last Space, and an integration needs at least one.
    if (p.spaces.length && !next.spaces.length) {
      delete next.spaces;
      conflicts.push({ field: "spaces" });
    }
  }
  if (p.tools !== undefined) {
    if (!plain(p.tools) || !plain(base.tools)) invalid();
    const started = new Map(Object.entries(base.tools)), tools = new Map(classes);
    for (const [name, value] of Object.entries(p.tools)) {
      const before = started.get(name), now = classes.get(name);
      if (value === before) continue;
      // "default" drops the person's own class, so the tool's declared one applies again.
      if (now === undefined || now === enforced(name, before) || now === value) value === "default" ? tools.delete(name) : tools.set(name, value);
      else conflicts.push({ field: "tools", name });
    }
    next.tools = Object.fromEntries(tools);
  }
  if (p.observer !== undefined) next.observer = p.observer === base.observer ? observer : p.observer;
  return { next, conflicts };
}

export function integrationSettings({ store, managed, builtins, declare, revisionOf, secret, reload, changed,
  now, oauth, request, test }) {
  const providers = Object.values(builtins).filter(module => module.fields).map(({ kind, title, fields, signIn }) =>
    ({ kind, name: title ?? kind[0].toUpperCase() + kind.slice(1), fields, ...(signIn && { signIn: true }) }));
  const fixed = new Map(managed.map(bank => [bank.id, bank]));
  const results = new Map();
  let people;

  function prepare(row) {
    const { source, catalogId, registryName, issuer, clientScope, disconnected, ...config } = row.entry;
    if (row.id && row.id !== config.id) invalid();
    const bank = declare(config, row.setup);
    const scope = clientScope ?? (catalogItem(row.entry)?.auth.issuer ? "catalog" : "integration:" + bank.id);
    return { ...bank, person: row, source, catalogId, registryName, issuer, clientScope: scope, disconnected,
      grant: row.secrets.grant && JSON.parse(row.secrets.grant) };
  }

  function load() {
    people = new Map();
    const active = [...managed];
    for (const row of store.rows()) {
      const { id, entry } = row;
      try {
        const bank = prepare(row);
        people.set(id, bank);
        if (!fixed.has(id) && !row.setup && !bank.disconnected) active.push(bank);
      } catch (error) {
        // A removed provider or obsolete setting must not prevent the rest of the home from starting.
        const kind = typeof entry.builtin?.kind === "string" ? entry.builtin.kind : undefined;
        people.set(id, { id, person: row, name: short(entry.name, 150) ? entry.name : id, source: entry.source ?? "url",
          kind, module: Object.hasOwn(builtins, kind) ? builtins[kind] : undefined, settings: {},
          spaces: [], classes: new Map(), observer: false, identity: [id, row.generation],
          failure: error.status === 400 ? error.message : "The stored connection could not be read." });
      }
    }
    reload(active);
  }
  store.expire();
  load();

  function current(bank) {
    if (!bank.person) return bank;
    const latest = people.get(bank.id);
    if (!latest || latest.person.generation !== bank.person.generation) stale();
    return latest;
  }

  function publish(id, row, { client, keepConnection, clearState } = {}) {
    if (row && !(row.entry.disconnected && people.get(id)?.failure)) prepare(row);
    const expireActions = !fixed.has(id) && (!row || row.entry.disconnected);
    store.write(id, row, { client, keepConnection, expireActions, clearState });
    if (!keepConnection && !fixed.has(id)) results.delete(id);
    load();
    changed();
    return people.get(id);
  }

  function save(bank, changes, options) {
    const { entry, secrets, generation } = current(bank).person;
    return publish(bank.id, { entry, secrets, generation: options?.keepConnection ? generation : generation + 1,
      setup: false, ...changes }, options);
  }

  function report(bank, state, details) {
    if (bank.person && people.get(bank.id)?.person.generation !== bank.person.generation) return;
    const previous = results.get(bank.id);
    const before = previous?.status;
    if (state === "listed" && before?.state === "working") state = "working";
    if (before?.state === state && (!details || isDeepStrictEqual(previous.listing, details))) return;
    const status = before?.state === state ? before : { state, at: new Date(now()).toISOString() };
    results.set(bank.id, { listing: details ?? previous?.listing, status });
    changed();
  }

  function saveGrant(bank, grant, previous) {
    const latest = people.get(bank.id);
    if (!latest?.grant || latest.grant.refreshToken !== previous.refreshToken ||
        latest.grant.accessToken !== previous.accessToken) stale();
    store.saveGrant(bank.id, grant);
    latest.grant = grant;
    latest.person.secrets.grant = JSON.stringify(grant);
  }

  // The classes as the home enforces them: a known write saved as a read asks instead.
  function enforced({ id, person }, name, value) {
    const writes = person && fixed.has(id) ? undefined : results.get(id)?.listing?.writes;
    return value === "read" && writes?.includes(name) ? "confirm" : value;
  }
  const classesOf = bank => new Map([...bank.classes].map(([name, value]) => [name, enforced(bank, name, value)]));

  // What the person still has to know once the home has deleted its credentials. `state` is what the provider did with
  // the sign-in, or "kept" for a token or password the person entered, which only they can end.
  function leftover({ kind, name, url, module, person, catalogId }, state) {
    const { grant, ...entered } = person.secrets;
    if (!state && !Object.keys(entered).length) return;
    const item = catalogItem({ catalogId }) ?? module?.signIn;
    const page = item?.manage?.[state ? "grant" : "token"];
    return { state: state ?? "kept", provider: item?.provider ?? (kind ? name : URL.parse(url)?.host ?? name), ...(page && { url: page }) };
  }

  function view(bank) {
    const { id, name, kind, url, spaces, observer, person, grant, catalogId, registryName, settings } = bank;
    const classes = classesOf(bank);
    const collision = person && fixed.has(id);
    const result = collision ? undefined : results.get(id);
    const info = catalogItem(bank);
    const issuer = bank.issuer ?? info?.auth.issuer ?? grant?.issuer;
    const own = issuer && store.clients.get(issuer, "*", bank.clientScope);
    const keys = new Set(Object.keys(settings ?? {}).filter(key => key.endsWith("Env")));
    if (person) for (const field of bank.module?.fields ?? []) if (field.type === "secret") keys.add(field.name);
    const token = secret(bank, "token");
    const signsIn = person && bank.module?.signIn;
    const secrets = kind ? { ...Object.fromEntries([...keys].map(key => [key, stateOf(secret(bank, key))])),
      ...(signsIn && { grant: stateOf(grant) }) }
      : { token: stateOf(token), grant: stateOf(grant), clientSecret: stateOf(own?.clientSecret) };
    const auth = kind ? (kind === "microsoft" ? "oauth" : keys.size ? "token" : "none")
      : token || bank.tokenEnv ? "token" : grant || info || bank.issuer ? "oauth" : "none";
    // A built-in that needs no credential, such as weather, is connected as soon as it is configured.
    const connected = signsIn ? grant : kind ? auth === "none" || [...keys].some(key => secret(bank, key)) : token || grant;
    const state = connected ? "connected" : bank.issuer && !own && !bank.disconnected ? "needs_client" : "not_connected";
    return {
      id, name, source: person ? bank.source : "managed", readOnly: !person,
      ...(kind && { kind, settings: publicSettings(settings) }), ...(url && { url }),
      ...(catalogId && { catalogId }), ...(registryName && { registryName }),
      secrets, auth, ...(grant?.account && { account: grant.account }), spaces,
      ...(result?.listing && { toolDescriptions: result.listing.toolDescriptions }),
      tools: { ...Object.fromEntries((bank.readTools ?? []).map(tool => [tool, "read"])), ...result?.listing?.tools,
        ...Object.fromEntries(classes) },
      // These change something, so they can't be set to read.
      ...(result?.listing?.writes.length && { writes: result.listing.writes }),
      rules: store.rules.list(id),
      // Sending asks first unless a rule or a clear request covers it. Set to confirm by name, it always asks.
      ...(kind === "mail" && { asks: { send_mail: classes.get("send_mail") === "confirm" ? "always" : "first" } }),
      observer, observable: result?.listing?.observable ?? (observer || kind === "mail" || kind === "calendar" || !!settings?.imgw),
      setup: !!person?.setup,
      status: collision ? { state: "failed", detail: "A managed integration has this ID." }
        : bank.failure ? { state: "failed", detail: bank.failure } : result?.status ?? { state },
      connection: revisionOf(bank), revision: revisionOf(bank) + "." + permissionsOf({ ...bank, classes }),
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
      if (!short(p.url, 2048) || (setup && !publicServer(p.url))) invalid();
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
    const [connection, permissions] = String(p.revision).split(".");
    if (revisionOf(bank) !== connection) stale();
    const entry = { ...bank.person.entry };
    const shown = { ...bank, classes: classesOf(bank) };
    if (p.name !== undefined) entry.name = p.name;
    let conflicts = [];
    if (p.base !== undefined) {
      const merged = mergePermissions(shown, p, (name, value) => enforced(bank, name, value));
      Object.assign(entry, merged.next);
      conflicts = merged.conflicts;
    } else {
      // Clients from before `base` send whole values, so an old copy looks like a choice. Accept only a current one.
      const sent = ["spaces", "tools", "observer"].filter(key => p[key] !== undefined);
      if (sent.length && permissions !== permissionsOf(shown)) stale();
      for (const key of sent) entry[key] = p[key];
    }
    const { writes = [] } = results.get(bank.id)?.listing ?? {};
    if (p.tools && writes.some(name => entry.tools[name] === "read")) {
      fail(400, "This tool makes changes, so it can't be set to read.");
    }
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
    const keepConnection = !client && !bank.failure && !!entry.disconnected === !!bank.disconnected &&
      isDeepStrictEqual(entry.builtin, bank.person.entry.builtin) && isDeepStrictEqual(secrets, bank.person.secrets);
    return { ...view(save(bank, { entry, secrets }, { client, keepConnection })), ...(conflicts.length && { conflicts }) };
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
    const removing = op === "remove" || op === "disconnect";
    const bank = removing ? people.get(id) ?? fixed.get(id) : fixed.get(id) ?? people.get(id);
    if (!bank) fail(404, "Integration unavailable.");
    if (op === "test") {
      if (bank.failure || bank.person?.setup || bank.disconnected) return view(bank);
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
    // The rules are the person's own, for managed integrations too.
    if (op === "removeRule") {
      if (!short(p.tool, 128) || !short(p.recipient, 320)) invalid();
      if (store.rules.remove(id, p.tool, p.recipient)) changed();
      return view(current(bank));
    }
    if (!bank.person) fail(403, "Managed integrations are read-only.");
    if (op === "update") return update(bank, p);
    if (removing) {
      // Revoke reads the client row before removal. Cut off local access without waiting for the network.
      const revoking = bank.grant && oauth.revoke(bank.grant);
      const next = op === "remove" ? publish(id, null)
        : save(bank, { entry: { ...bank.person.entry, disconnected: true }, setup: bank.person.setup, secrets: {} });
      const revocation = leftover(bank, await revoking);
      return { ...(next ? view(next) : { id, removed: true }), ...(revocation && { revocation }) };
    }
    const provider = bank.module?.signIn;
    if (bank.kind && !provider) invalid();
    if (op === "signIn") {
      const { redirectUri } = p;
      const target = typeof redirectUri === "string" && URL.parse(redirectUri);
      if (!Object.values(redirects).includes(redirectUri) &&
          !(target?.protocol === "https:" && redirectUri === target.origin + "/app/")) invalid();
      // Revalidate an entry with unreadable credentials before starting a replacement sign-in.
      const start = bank.failure ? save(bank, { secrets: {} })
        : bank.person.setup ? save(bank, {}, { keepConnection: true }) : bank;
      const result = await oauth.begin({ id, url: start.url, catalogAuth: catalogItem(start)?.auth, provider }, redirectUri);
      signal?.throwIfAborted();
      const latest = current(start);
      if (result.needsClient) {
        const { issuer, scope } = result.needsClient;
        const next = save(latest, { entry: { ...latest.person.entry, issuer, clientScope: scope } }, { keepConnection: true });
        report(next, "needs_client");
        return { entry: view(next) };
      }
      return { entry: view(latest), authorizationUrl: result.authorizationUrl, issuerHost: new URL(result.authorizationUrl).host };
    }
    if (op === "completeSignIn") {
      const { state, code, iss, error } = p;
      const result = await oauth.complete({ state, code, iss, error });
      signal?.throwIfAborted();
      if (result.id !== id) invalid();
      const latest = current(bank);
      const entry = { ...latest.person.entry, disconnected: false, ...(!bank.kind && { issuer: result.grant.issuer }) };
      // What a built-in remembers, such as a chosen folder, belongs to the account it was signed in to.
      const signed = save(bank, { entry, secrets: { grant: JSON.stringify(result.grant) } },
        { clearState: !!provider && latest.grant?.subject !== result.grant.subject });
      const item = provider ? { test: provider.profile, account: provider.profile.account } : catalogItem(signed);
      if (!signed.grant.account && item?.account) {
        // GitHub, Todoist and built-ins offer an authenticated profile read instead of an address in the ID token.
        try {
          const account = await test(signed, item.test, signal, item.account);
          if (account) {
            const previous = current(signed).grant;
            saveGrant(signed, { ...previous, account }, previous);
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
      let previous;
      return oauth.token(() => previous = current(bank).grant, lock, grant => saveGrant(bank, grant, previous), rejected);
    },
  };
}
