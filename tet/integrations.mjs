// SPDX-License-Identifier: MPL-2.0
// Personal MCP integrations for Tet: remote servers and built-ins that run inside the home. Every tool has a class
// (read, act, confirm or off) that the home checks on every call. A confirm call becomes a pending action that runs
// once, when the person approves it. Every operation opens its own short session, so nothing is shared between calls.
import { createHash, randomUUID } from "node:crypto";
// Remote servers use SDK 2.x: it speaks the stateless 2026-07-28 protocol after server/discover and falls back to the
// 2025-11-25 initialize handshake. Built-ins stay on the 1.x client in memory, next to their 1.x servers.
import { Client as RemoteClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { credential } from "./credentials.mjs";
import { builtins as registry } from "./integration-builtins.mjs";
import { addressOf, createIntegrationStore } from "./integration-store.mjs";
import { createOAuth as defaultOAuth } from "./integration-oauth.mjs";
import { integrationSettings } from "./integration-settings.mjs";
import { plainText } from "./integration-catalog.mjs";

const TIMEOUT_MS = 30_000; // One deadline for a whole operation, including every page.
const MAX_RESPONSE_BYTES = 2_000_000; // Per HTTP response from a remote server, error bodies included. Four images fit.
const MAX_FETCH_BYTES = 4 * 1024 * 1024; // Per response body a built-in fetches.
const MAX_TOOL_PAGES = 5;
const MAX_CHANGE_PAGES = 5;
const MAX_TEXT = 100_000;
const MAX_ARGS = 16_000;
const MAX_IMAGE_BYTES = 256 * 1024;
const MAX_IMAGES = 4;
const MAX_LINKS = 20;
const MAX_STATE_BYTES = 64 * 1024;
const MAX_RECEIPT = 2000;
const MAX_FOUND = 20; // Tools one search returns.
const MAX_REQUEST_STATE = 16 * 1024; // Bytes of a server's opaque continuation a pending action keeps.
const MAX_ROUNDS = 3; // Questions from the server one call may chain.
const MAX_CHOICES = 20;
const MAX_MESSAGE = 2000; // Characters of the server's question a card shows.
const SEND = "send_mail"; // The one tool a rule or a clear request can run without a card.
const SPENT = "This draft was already sent or may have been. Check Sent mail.";
const ACTION_MS = 60 * 60_000; // A pending action expires after an hour.
const RECEIPT_MS = 24 * 60 * 60_000; // Resolved actions stay listed for a day.
const KEEP_MS = 30 * 24 * 60 * 60_000;
const OVERLAP_MS = 60_000; // Consecutive change windows overlap to absorb clock skew and late records.
const MAX_SEEN = 500; // Record versions remembered to drop repeats from the overlap.
const OBSERVER_TOOLS = ["change_token", "read_changes"];
const CLASSES = ["read", "act", "confirm", "off"];
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const FIELDS = new Set(["id", "name", "url", "tokenEnv", "builtin", "spaces", "tools", "readTools", "observer"]);

class IntegrationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function fail(status, message) {
  throw new IntegrationError(status, message);
}

const short = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
const distinct = value => Array.isArray(value) && value.length <= 100 && new Set(value).size === value.length;
const envName = value => short(value, 128) && /^[A-Z_][A-Z0-9_]*$/.test(value);
const plain = value => !!value && typeof value === "object" && !Array.isArray(value);
// Everyone a draft goes to, each address once. Nothing when one of them has no plain address to compare.
function recipientsOf({ to, cc, bcc }) {
  const all = [to, cc, bcc].flatMap(group => group ?? []).map(({ email }) => addressOf(email));
  return all.length && all.every(Boolean) ? [...new Set(all)] : null;
}
const hex = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const iso = ms => new Date(ms).toISOString();
// Arguments are compared and stored with sorted keys, so the same call always has the same digest.
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : plain(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// HTTPS, or plain HTTP to this machine's loopback only. Never resolve a supplied name.
function trusted(url) {
  return !!url && !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)));
}

function declare(entry, index, builtins, setup = false) {
  const { id, name, url, tokenEnv, builtin, spaces = ["personal"], tools = {}, readTools = [], observer = false } = entry ?? {};
  const invalid = () => fail(400, `Integration ${index + 1} needs an id, a name and either an HTTPS or loopback MCP url ` +
    "with optional tokenEnv or a builtin with its kind, plus optional spaces, tools, readTools (without observer tools) and observer only.");
  if (!plain(entry) || Object.keys(entry).some(key => !FIELDS.has(key)) ||
      !short(id, 40) || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || !short(name?.trim?.(), 150) ||
      (url === undefined) === (builtin === undefined) ||
      !distinct(spaces) || !spaces.length || !spaces.every(space => short(space, 200)) ||
      !distinct(readTools) || !readTools.every(tool => short(tool, 128)) ||
      !plain(tools) || Object.keys(tools).length > 200 ||
      !Object.entries(tools).every(([tool, value]) => short(tool, 128) && CLASSES.includes(value)) ||
      [...readTools, ...Object.keys(tools)].some(tool => OBSERVER_TOOLS.includes(tool)) ||
      readTools.some(tool => Object.hasOwn(tools, tool) && tools[tool] !== "read") ||
      typeof observer !== "boolean") invalid();
  // The configuration overrides the class a server declares. An entry with the older readTools list keeps it as
  // an allowlist, so an update never widens a saved configuration.
  const classes = new Map(Object.entries(tools));
  const bank = { id, name: name.trim(), spaces: [...spaces], classes, observer,
    readTools: Object.hasOwn(entry, "readTools") ? [...readTools] : null };
  if (url !== undefined) {
    const target = URL.parse(url);
    if (!trusted(target) || (tokenEnv !== undefined && !envName(tokenEnv))) invalid();
    return { ...bank, url: target.href, origin: target.origin, tokenEnv, identity: [target.href, tokenEnv ?? null] };
  }
  if (tokenEnv !== undefined || !plain(builtin)) invalid();
  const { kind, ...input } = builtin;
  const module = typeof kind === "string" && Object.hasOwn(builtins, kind) ? builtins[kind] : undefined;
  if (!module) fail(400, `Integration ${index + 1} names an unknown built-in kind.`);
  let settings;
  try {
    settings = setup ? input : JSON.parse(JSON.stringify(module.settings(input)));
  } catch (error) {
    fail(400, `Integration ${index + 1} has invalid built-in settings: ${String(error?.message || "invalid").slice(0, 300)}`);
  }
  // Fields ending in Env name the service environment variables that hold its secrets.
  if (!plain(settings) || Object.entries(settings).some(([field, value]) => field.endsWith("Env") && !envName(value))) {
    fail(400, `Integration ${index + 1} has invalid built-in settings.`);
  }
  return { ...bank, kind, module, settings, identity: ["builtin", kind, settings] };
}

function secret(bank, field) {
  if (bank.person) return bank.person.secrets[field];
  const name = field === "token" ? bank.tokenEnv : bank.settings?.[field];
  return name ? credential(name)?.trim() : undefined;
}

function secretValues(bank) {
  if (bank.person) {
    const { grant, ...values } = bank.person.secrets;
    return Object.values(values);
  }
  const names = bank.module ? Object.entries(bank.settings).filter(([field]) => field.endsWith("Env")).map(([, name]) => name)
    : bank.tokenEnv ? [bank.tokenEnv] : [];
  return names.map(name => credential(name)?.trim()).filter(Boolean);
}

// Signing in changes the generation. Refreshing a grant for the same account keeps its pending approvals valid.
// Managed credentials can change without a configuration edit, so their fingerprint also identifies the connection.
function revisionOf(bank) {
  const values = secretValues(bank);
  if (bank.person) return hex([bank.identity, bank.person.generation, bank.grant?.account, hex(values)]).slice(0, 16);
  return hex(values.length ? [...bank.identity, hex(values.sort()).slice(0, 16)] : bank.identity).slice(0, 16);
}

// Removes every resolved secret from anything that came back, in its plain, JSON-escaped and URL-encoded forms.
function redact(value, secrets) {
  if (value === undefined || !secrets.size) return value;
  const forms = new Set();
  for (const secret of secrets) {
    forms.add(secret).add(JSON.stringify(secret).slice(1, -1)).add(encodeURIComponent(secret));
  }
  for (const form of [...forms]) forms.add(form.replace(/%[0-9A-F]{2}/g, code => code.toLowerCase()));
  const json = [...forms].sort((a, b) => b.length - a.length)
    .reduce((text, form) => text.replaceAll(form, "[redacted]"), JSON.stringify(value));
  try {
    return JSON.parse(json);
  } catch {
    fail(502, "The integration answer was withheld because it could not be redacted.");
  }
}

// Caps a response body. A remote server's operation stops at once; a built-in sees its own read fail.
function limited(response, max, over) {
  if (!response.body || response.status === 204 || response.status === 205) return response;
  let size = 0;
  const body = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size <= max) return controller.enqueue(chunk);
      const error = new IntegrationError(502, "The integration answer is too large.");
      over?.(error);
      controller.error(error);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// Requests stay on the configured origin, carry the credential only there and never follow redirects.
function guardedFetch(bank, scope, stop, secrets, deps) {
  const refuse = message => {
    stop.abort(new IntegrationError(502, message));
    scope.throwIfAborted();
  };
  return async (input, init = {}) => {
    const url = new URL(input?.url ?? input);
    if (url.origin !== bank.origin) refuse("The integration tried to leave its trusted origin.");
    const signal = init.signal ? AbortSignal.any([init.signal, scope]) : scope;
    const lock = (name, fn) => deps.lock(bank.id, name, fn, signal);
    const bearer = async rejected => {
      try {
        return await deps.settings.token(bank, lock, rejected);
      } catch (error) {
        if (error.status === 401) stop.abort(new IntegrationError(401, "This integration needs sign-in."));
        throw error;
      }
    };
    const send = token => {
      deps.settings.current(bank);
      const headers = new Headers(init.headers);
      if (token) {
        secrets.add(token);
        headers.set("authorization", `Bearer ${token}`);
      }
      return deps.request(url, { ...init, headers, signal, redirect: "manual" });
    };
    const token = bank.grant ? await bearer() : secret(bank, "token");
    let response = await send(token);
    if (response.status === 401 && bank.grant) {
      await response.body?.cancel().catch(() => {});
      response = await send(await bearer(token));
    }
    if ([401, 403].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      stop.abort(new IntegrationError(401, "This integration needs sign-in."));
      scope.throwIfAborted();
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      refuse("The integration answered with a redirect.");
    }
    return limited(response, MAX_RESPONSE_BYTES, error => stop.abort(error));
  };
}

function remote(bank, scope, stop, secrets, deps) {
  if (bank.tokenEnv && !secret(bank, "token")) fail(401, "This integration needs sign-in.");
  const transport = new StreamableHTTPClientTransport(new URL(bank.url), {
    fetch: guardedFetch(bank, scope, stop, secrets, deps),
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1 },
  });
  return {
    transport,
    close() {
      // Abort a slow DELETE through guardedFetch without holding up the caller.
      const cleanup = setTimeout(() => stop.abort(), 2000).unref();
      return transport.terminateSession().catch(() => {}).finally(() => clearTimeout(cleanup));
    },
  };
}

// The person may sign in to another account, or disconnect, while an operation waits for its server.
function stillCurrent(bank, deps) {
  try {
    return deps.settings.current(bank);
  } catch {
    fail(409, "This integration was signed in again or disconnected during this operation. Check what it did before trying again.");
  }
}

// A built-in is the home's own code: a fresh MCP server for this operation, reached in memory. Every secret its
// settings name is redacted, whether or not it asks for it. Its state and locks belong to this id and kind.
async function builtin(bank, scope, secrets, deps) {
  for (const value of secretValues(bank)) secrets.add(value);
  const owner = bank.person ? "person:" + bank.id : `${bank.kind}:${bank.id}`;
  const state = deps.state(owner);
  // Private to this operation. A built-in can supply card details without putting them in MCP results.
  const card = {};
  const ctx = {
    card, savedAttachment: deps.savedAttachment,
    ...(bank.kind === "mail" && deps.mailFiles && {
      saveMailAttachment: file => deps.saveAttachment(file, scope),
    }),
    secret(field) {
      if (typeof field !== "string" || !field.endsWith("Env")) return undefined;
      let value = secret(bank, field);
      if (bank.person && bank.settings.protocol === "imap" && field === "smtpPasswordEnv") value ??= secret(bank, "passwordEnv");
      if (!value) return undefined;
      secrets.add(value);
      return value;
    },
    // An operation that outlived its sign-in must not leave anything of the old account behind.
    state: { get: state.get, set(key, value) { stillCurrent(bank, deps); state.set(key, value); } },
    lock: (name, fn) => deps.lock(owner, name, fn, scope),
    async fetch(input, init = {}) {
      const signal = init.signal ? AbortSignal.any([init.signal, scope]) : scope;
      deps.settings.current(bank);
      const { maxBytes = MAX_FETCH_BYTES, ...request } = init;
      const response = await deps.request(input, { ...request, signal });
      stillCurrent(bank, deps);
      return limited(response, maxBytes);
    },
    // The person's own sign-in, refreshed and stored as for a remote server. A managed entry has none.
    ...(bank.person && bank.module.signIn && { signIn: {
      async token(rejected) {
        const token = await deps.settings.token(bank, (name, fn) => deps.lock(owner, name, fn, scope), rejected);
        secrets.add(token);
        return token;
      },
      scope: () => deps.settings.current(bank).grant?.scope ?? "",
      subject: () => deps.settings.current(bank).grant?.subject,
    } }),
    // An address or token that must not come back in a result, whatever the provider echoes.
    hide(value) { secrets.add(value); },
    now: deps.now,
    timeZone: deps.timeZone,
    signal: scope,
  };
  const server = bank.module.createServer(bank.settings, ctx);
  const [transport, end] = InMemoryTransport.createLinkedPair();
  await server.connect(end);
  return { transport, card, close: () => server.close() };
}

async function session(bank, signal, deps, work) {
  signal?.throwIfAborted();
  const timeout = deps.saveAttachment ? 120_000 : TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeout);
  const stop = new AbortController();
  const scope = AbortSignal.any([deadline, stop.signal, ...(signal ? [signal] : [])]);
  const secrets = new Set();
  const hide = value => redact(value, secrets);
  const info = { name: "tet", version: "1.0.0" };
  // Form elicitation is declared on every request, as Google requires. A 2026-07-28 server asks through an
  // input_required result, which the home turns into a card (manual mode). Nothing answers a 2025-era server's
  // elicitation request, so the SDK refuses it and the call fails.
  const client = bank.module ? new Client(info) : new RemoteClient(info, { versionNegotiation: { mode: "auto" },
    capabilities: { elicitation: { form: {} } }, inputRequired: { autoFulfill: false }, listMaxPages: MAX_TOOL_PAGES });
  const options = { signal: scope, timeout };
  let opened, listed = [];
  try {
    opened = bank.module ? await builtin(bank, scope, secrets, deps) : remote(bank, scope, stop, secrets, deps);
    await client.connect(opened.transport, options);
    return await work({
      hide, card: opened.card,
      async tools() {
        const tools = [];
        let cursor;
        for (let page = 0; page < MAX_TOOL_PAGES; page++) {
          // SDK 2.x walks every page itself, up to listMaxPages.
          const result = await client.listTools(cursor ? { cursor } : undefined, options);
          tools.push(...result.tools);
          if (!(cursor = result.nextCursor)) {
            listed = tools;
            // Redact the complete untrusted description before clipping it, even when a secret crosses the limit.
            const rows = hide(tools.slice(0, 200).filter(tool => offered(tools, tool.name))
              .map(tool => [tool.name, defaultClass(bank, tool), tool.description]));
            deps.settings.report(bank, "listed", {
              tools: Object.fromEntries(rows),
              toolDescriptions: Object.fromEntries(rows.map(([name, , description]) => [name, plainText(description, 300)])),
              writes: hide(tools.filter(tool => writes(bank, tool)).map(tool => tool.name)),
              observable: OBSERVER_TOOLS.every(name => readOnly(tools, name)),
            });
            return tools;
          }
        }
        fail(502, "The integration lists too many tools.");
      },
      // retry carries the person's answer to the server's question: { inputResponses, requestState }. A remote
      // server may answer with { resultType: "input_required" } instead of a result.
      call: async (name, args, retry) => {
        stillCurrent(bank, deps);
        const params = { name, arguments: args, ...retry };
        const tool = listed.find(tool => tool.name === name);
        // On 2026-07-28 SDK 2.4.0 would validate a server's question as the tool's result. The home passes the
        // definition without its output schema and checks a complete result itself. 2025 servers cannot ask a
        // question, so the SDK validates their results as before.
        const check = !bank.module && client.getProtocolEra() === "modern" && tool?.outputSchema && outputCheck(tool.outputSchema);
        let result = bank.module ? await client.callTool(params, undefined, options) : await client.callTool(params,
          { ...options, allowInputRequired: true, ...(check && { toolDefinition: { ...tool, outputSchema: undefined } }) });
        stillCurrent(bank, deps);
        if (check && result.resultType !== "input_required" && !result.isError &&
            (result.structuredContent === undefined || !check(result.structuredContent).valid)) {
          fail(502, "The integration answered outside its declared output schema.");
        }
        result = hide(result);
        if (result.isError && result._meta?.["nostreka/status"] === "needs_sign_in") deps.settings.report(bank, "needs_sign_in");
        if (!result.isError && result.resultType !== "input_required") deps.settings.report(bank, "listed");
        return result;
      },
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    // guardedFetch turns every 401 and 403 into this stop.
    if (stop.signal.reason?.status === 401 || error.status === 401) deps.settings.report(bank, "needs_sign_in");
    if (stop.signal.aborted) throw stop.signal.reason;
    if (error instanceof IntegrationError) throw error;
    if (deadline.aborted) fail(504, "The integration did not answer in time.");
    fail(502, "The integration did not answer.");
  } finally {
    void Promise.resolve(opened?.close()).catch(() => {}).then(() => client.close()).catch(() => {});
  }
}

// A tool qualifies only when the server lists exactly one tool of that name and declares it read-only.
function readOnly(tools, name) {
  const found = tools.filter(tool => tool.name === name);
  return found.length === 1 && found[0].annotations?.readOnlyHint === true ? found[0] : null;
}

// A tool Tet may call directly: listed exactly once and not part of the change feed.
function offered(tools, name) {
  const found = tools.filter(tool => tool.name === name);
  return found.length === 1 && !OBSERVER_TOOLS.includes(name) ? found[0] : null;
}

// Sending set to confirm by name, not only by the tool's own declaration, always asks: no rule or request changes that.
// A saved read counts as confirm, see classOf.
const alwaysAsks = bank => ["confirm", "read"].includes(bank.classes.get(SEND));

// Nostreka's own built-ins and the servers in its catalog declare reliably what only reads. What a server the person
// or an operator added does is theirs to judge.
const vouched = bank => !!(bank.module || bank.catalogId);
const writes = (bank, tool) => vouched(bank) && tool.annotations?.readOnlyHint !== true;

// The configuration decides first, but a known write set to read asks instead, so nothing runs it unattended. Under the older readTools allowlist only a listed read-only tool is a read and
// every other tool is off. Otherwise a read-only tool is a read, only a built-in may declare act, and every other
// tool needs the person's confirmation.
function classOf(bank, tool) {
  const set = bank.classes.get(tool.name);
  return set === "read" && writes(bank, tool) ? "confirm" : set ?? defaultClass(bank, tool);
}

function defaultClass(bank, tool) {
  const readOnly = tool.annotations?.readOnlyHint === true;
  if (bank.readTools) return readOnly && bank.readTools.includes(tool.name) ? "read" : "off";
  if (readOnly) return "read";
  return bank.module && tool._meta?.["nostreka/class"] === "act" ? "act" : "confirm";
}

function permit(kind, use) {
  if (kind === "off") fail(403, "This tool is switched off for this integration.");
  if (use === "read" && kind !== "read") fail(403, "This tool is not an authorized read for this integration. Use act_integration for it.");
  if (use === "act" && kind === "read") fail(403, "This tool is a read. Use read_integration for it.");
}

function argument(args) {
  args ??= {};
  let json;
  try {
    if (plain(args)) json = JSON.stringify(canonical(args));
  } catch {}
  if (!json || json.length > MAX_ARGS) fail(400, "Tool arguments must be a small JSON object.");
  return json;
}

const web = uri => short(uri, 2000) && ["https:", "http:"].includes(URL.parse(uri)?.protocol);

// The only kind of question a card can show: one form elicitation with a single enum or boolean field.
// Returns { key, field, message, choices: [{ value, label? }] } or null.
function question(requests) {
  const entries = plain(requests) ? Object.entries(requests) : [];
  if (entries.length !== 1) return null;
  const [key, request] = entries[0];
  const { mode = "form", message, requestedSchema } = plain(request?.params) ? request.params : {};
  const fields = plain(requestedSchema?.properties) ? Object.entries(requestedSchema.properties) : [];
  if (request?.method !== "elicitation/create" || mode !== "form" || typeof message !== "string" ||
      fields.length !== 1 || requestedSchema.type !== "object") return null;
  const [field, schema] = fields[0];
  const shown = message.length > MAX_MESSAGE ? message.slice(0, MAX_MESSAGE - 1) + "…" : message;
  if (schema?.type === "boolean") return { key, field, message: shown, choices: [{ value: true }, { value: false }] };
  // The current titled form (oneOf) or the enum with its parallel enumNames.
  const options = schema?.type !== "string" ? []
    : Array.isArray(schema.oneOf) ? schema.oneOf.map(item => [item?.const, item?.title])
    : Array.isArray(schema.enum) ? schema.enum.map((value, index) => [value, schema.enumNames?.[index]]) : [];
  if (!options.length || options.length > MAX_CHOICES || !options.every(([value]) => short(value, 200)) ||
      new Set(options.map(([value]) => value)).size !== options.length) return null;
  return { key, field, message: shown,
    choices: options.map(([value, label]) => ({ value, ...(short(label, 200) && { label }) })) };
}

// What a card keeps of the server's question to retry the call once it is answered. Any other input it asks for is
// reported as unsupported.
function asked(result, round) {
  const { inputRequests: requests, requestState } = result;
  if (!question(requests) || JSON.stringify(requests).length > MAX_TEXT || (requestState !== undefined &&
      !(typeof requestState === "string" && Buffer.byteLength(requestState) <= MAX_REQUEST_STATE))) {
    fail(502, "The integration asked for input that Nostreka does not support.");
  }
  return { requests, ...(requestState !== undefined && { requestState }), round };
}

// The SDK's validator for a tool's declared output schema. A schema it cannot compile fails the call before it runs,
// as in the SDK.
function outputCheck(schema) {
  try {
    return new AjvJsonSchemaValidator().getValidator(schema);
  } catch {
    fail(502, "The integration declares an output schema that cannot be checked.");
  }
}

// A server's question reaches the person only as a card from a conversation. Anywhere else it ends the call.
function complete(result) {
  if (result.resultType === "input_required") {
    fail(403, "The integration asks for the person's answer, which only a conversation can request.");
  }
  return result;
}

// A tool error is a failure, never an observation. Its (already redacted) text explains it briefly. Images go to
// show, which hands them to the person and returns small references for the model; without it they are omitted.
async function readResult(result, show, status = 502) {
  complete(result);
  const blocks = Array.isArray(result.content) ? result.content : [];
  const texts = blocks.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text);
  let text = texts.join("\n\n");
  if (result.isError) {
    if (result._meta?.["nostreka/status"] === "needs_sign_in") fail(401, "This integration needs sign-in.");
    fail(status, `The integration tool failed: ${text.slice(0, 300) || "no details"}`);
  }
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + "\n[truncated]";
  const links = [], images = [];
  let large = 0, extra = 0, other = 0;
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") continue;
    if (block?.type === "resource_link" && web(block.uri) && links.length < MAX_LINKS) {
      links.push({ uri: block.uri, name: String(block.name ?? "").slice(0, 200),
        ...(short(block.mimeType, 100) && { mimeType: block.mimeType }) });
    } else if (block?.type === "image" && typeof block.data === "string" && IMAGE_TYPES.includes(block.mimeType)) {
      const bytes = Buffer.from(block.data, "base64");
      if (bytes.length > MAX_IMAGE_BYTES) large++;
      else if (images.length === MAX_IMAGES) extra++;
      else if (bytes.length) images.push({ mime: block.mimeType, base64: bytes.toString("base64") });
      else other++;
    } else other++;
  }
  // The call already ran. Images that cannot be shown are reported as omitted, never as a failed call.
  const shown = images.length && show ? await show(images).catch(() => null) : null;
  const notes = [
    large && `${large} images over 256 KiB omitted`,
    extra && `${extra} images beyond the first ${MAX_IMAGES} omitted`,
    images.length && !shown && `${images.length} images omitted because only a conversation can show them`,
    other && `${other} other non-text content blocks omitted`,
  ].filter(Boolean);
  if (notes.length) text += `\n[${notes.join("; ")}]`;
  const structured = result.structuredContent;
  const keep = structured && typeof structured === "object" && JSON.stringify(structured).length <= MAX_TEXT;
  return { content: [{ type: "text", text }], ...(keep && { structuredContent: structured }),
    ...(links.length && { links }), ...(shown && { images: shown }) };
}

function feedData(result) {
  if (complete(result).isError) fail(502, "The integration change feed failed.");
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  try {
    return JSON.parse(result.content?.filter(block => block?.type === "text").at(-1)?.text);
  } catch {
    fail(502, "The integration change feed is invalid.");
  }
}

function feedPage(data) {
  const { records, nextCursor } = data ?? {};
  if (!Array.isArray(records) || records.length > 100 || (nextCursor != null && !short(nextCursor, 2000))) {
    fail(502, "The integration change feed is invalid.");
  }
  return {
    nextCursor: nextCursor || null,
    records: records.map(record => {
      const { id, version, available = true, url, data } = record ?? {};
      if (!short(id, 500) || !short(version, 500) || typeof available !== "boolean") {
        fail(502, "The integration change feed is invalid.");
      }
      return { id, version, available, ...(typeof url === "string" ? { url } : {}), data: data ?? null };
    }),
  };
}

const instant = value => typeof value === "string" && !Number.isNaN(Date.parse(value));

// null starts a new baseline. A checkpoint from another revision of the integration does too.
function resumed(previous, revision) {
  if (previous == null) return null;
  const { revision: from, changeToken, asOf, since, cursor, seen } = previous;
  if (typeof from !== "string" || !instant(asOf) || !short(changeToken, 512) ||
      (cursor !== undefined && !(short(cursor, 2000) && instant(since))) ||
      !Array.isArray(seen) || seen.length > MAX_SEEN || !seen.every(digest => /^[0-9a-f]{16}$/.test(digest))) {
    fail(400, "This change checkpoint is invalid.");
  }
  return from === revision ? { changeToken, asOf, since, cursor, seen } : null;
}

const recordDigest = ({ id, version }) => createHash("sha256").update(`${id}\n${version}`).digest("hex").slice(0, 16);

// A pending action is bound to the integration's current connection, the tool and its exact arguments.
const actionDigest = (bank, tool, json) => hex([bank.id, revisionOf(bank), tool, json]);

// input is the server's question, for an action that waits for the person's answer. Its message is untrusted text.
function shown(row) {
  const input = row.input && JSON.parse(row.input);
  const open = input && question(input.requests);
  // The card keeps naming the project after the answer. A mail draft is there only while it waits.
  const args = { ...JSON.parse(row.args), ...(input?.projectName && { projectName: input.projectName }), ...input?.card };
  return { id: row.id, spaceId: row.spaceId, integration: row.integration, tool: row.tool, args,
    summary: row.summary, status: row.status, createdAt: iso(row.createdAt), expiresAt: iso(row.expiresAt),
    ...(open && { input: { message: open.message, choices: open.choices, round: input.round } }),
    // Set by the home alone when it saves a mail attachment. Any server can take an argument called projectName.
    ...(input?.projectName && { copiesTo: input.projectName }),
    // Sent without a card: who got it and its subject. For the person only, because a subject can hold a code.
    ...(input?.subject !== undefined && { receipt: { recipients: input.to, subject: input.subject } }),
    ...(row.resolvedAt != null && { resolvedAt: iso(row.resolvedAt) }), ...(row.outcome && { outcome: JSON.parse(row.outcome) }),
    origin: { environmentId: row.environmentId, threadId: row.threadId, runId: row.runId, messageId: row.messageId } };
}

// Every word of the query appears in the integration's or the tool's name or description.
function matches(query, ...texts) {
  const haystack = texts.join("\n").toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => haystack.includes(word));
}

export function createIntegrations(config = [], { db, builtins = registry, now = Date.now, store, mailFiles, createOAuth = defaultOAuth,
  changed = () => {}, seesPersonal = () => false, fetch: request = (...args) => fetch(...args),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
  if (!Array.isArray(config)) fail(400, "Integrations must be a list.");
  let banks = config.map((entry, index) => declare(entry, index, builtins));
  if (new Set(banks.map(bank => bank.id)).size !== banks.length) fail(400, "Integration IDs must be unique.");
  db.exec(`CREATE TABLE IF NOT EXISTS tet_integration_actions (
    id TEXT PRIMARY KEY, integration TEXT NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL, digest TEXT NOT NULL,
    summary TEXT NOT NULL, spaceId TEXT NOT NULL, threadId TEXT, runId TEXT, messageId TEXT,
    createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, status TEXT NOT NULL, resolvedAt INTEGER, outcome TEXT,
    environmentId TEXT, input TEXT
  );
  CREATE INDEX IF NOT EXISTS tet_integration_action_status ON tet_integration_actions(status, expiresAt)`);
  const columns = db.prepare("PRAGMA table_info(tet_integration_actions)").all().map(column => column.name);
  for (const column of ["environmentId", "input"]) {
    if (!columns.includes(column)) db.exec(`ALTER TABLE tet_integration_actions ADD COLUMN ${column} TEXT`);
  }
  const sql = db.createTagStore();
  // A restart interrupted these calls, so nobody knows whether they ran. They are never retried.
  sql.run`UPDATE tet_integration_actions SET status='unknown', resolvedAt=${now()},
    outcome=${JSON.stringify({ error: "The home restarted during this action, so its outcome is unknown." })}
    WHERE status='running'`;

  const locks = new Map();
  const deps = {
    now, timeZone, request, mailFiles,
    // Runs fn alone among the operations of one integration that lock the same name, for example a refresh with a
    // rotating grant. The home is one process. The lock is held until fn settles, even if its caller is aborted and
    // stops waiting. A caller aborted while queued leaves the queue.
    async lock(integration, name, fn, signal) {
      if (!short(name, 200) || typeof fn !== "function") throw new Error("An integration lock takes a name and a function.");
      const key = JSON.stringify([integration, name]);
      const previous = locks.get(key) ?? Promise.resolve();
      let release;
      const turn = new Promise(resolve => { release = resolve; });
      // The next caller waits for this one, and through it for every caller before.
      const tail = previous.then(() => turn);
      locks.set(key, tail);
      void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
      const stopped = new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      stopped.catch(() => {});
      try {
        await Promise.race([previous, stopped]);
        signal.throwIfAborted();
      } catch (error) {
        release();
        throw error;
      }
      const running = Promise.resolve().then(fn);
      void running.then(release, release);
      return Promise.race([running, stopped]);
    },
    state(integration) {
      const name = key => {
        if (!short(key, 200)) throw new Error("Integration state keys are short strings.");
        return key;
      };
      return {
        get(key) {
          const row = sql.get`SELECT value FROM tet_integration_state WHERE integration=${integration} AND key=${name(key)}`;
          return row ? JSON.parse(row.value) : undefined;
        },
        set(key, value) {
          if (value === undefined) {
            sql.run`DELETE FROM tet_integration_state WHERE integration=${integration} AND key=${name(key)}`;
            return;
          }
          const json = JSON.stringify(value);
          if (json === undefined || Buffer.byteLength(json) > MAX_STATE_BYTES) {
            throw new Error("Integration state values are JSON of at most 64 KiB.");
          }
          sql.run`INSERT OR REPLACE INTO tet_integration_state VALUES (${integration},${name(key)},${json})`;
        },
      };
    },
  };

  store ??= createIntegrationStore(db, now);
  const oauth = createOAuth({ now, clients: store.clients, signins: store.signins });
  deps.settings = integrationSettings({ store, managed: banks, builtins, revisionOf, secret, now, request, changed, oauth,
    declare: (entry, setup) => declare(entry, 0, builtins, setup),
    reload: next => { banks = next; },
    test: (bank, probe, signal, accountField) => session(bank, signal, deps, async ({ tools, call }) => {
      const listed = await tools();
      if (probe) {
        const tool = offered(listed, probe.tool);
        if (!tool) fail(403, "The integration does not offer a test read.");
        permit(classOf(bank, tool), "read");
        const result = await readResult(await call(probe.tool, probe.args));
        if (accountField) {
          const data = result.structuredContent ?? JSON.parse(result.content[0].text);
          if (short(data?.[accountField], 320)) return data[accountField];
        }
      }
    }),
  });

  // An integration connected in Personal also serves every Space that sees Personal. What it does there belongs to that Space.
  const serves = (bank, spaceId) => bank.spaces.includes(spaceId) || (bank.spaces.includes("personal") && seesPersonal(spaceId));

  function find(spaceId, id) {
    const bank = banks.find(bank => bank.id === id);
    if (!bank || !serves(bank, spaceId)) fail(404, "This integration is unavailable here.");
    return bank;
  }

  // Bind the destination to this invocation, never to the model's next call. A revoked
  // account or Space must stop a transfer even after the mail server has sent its last byte.
  function attachmentCall(bank, spaceId, tool, json) {
    if (!mailFiles || bank.kind !== "mail") return deps;
    // JMAP can reuse a blob ID for differently named parts in one message.
    const revision = revisionOf(bank);
    const source = (id, blobId, name) => hex([bank.id, revision, id, blobId, name]);
    if (tool === "read_mail") return { ...deps, savedAttachment(id, blobId, name) {
      const current = stillCurrent(bank, deps);
      if (serves(current, spaceId)) return mailFiles.saved(spaceId, source(id, blobId, name));
    } };
    if (tool !== "save_mail_attachment") return deps;
    const { projectId, name, id, blobId, ...extra } = JSON.parse(json);
    if (Object.keys(extra).length || ![projectId, name, id, blobId].every(value => typeof value === "string" && value.trim()))
      fail(400, "Choose one attachment from read_mail and a project in this Space.");
    function check() {
      const current = stillCurrent(bank, deps);
      if (!serves(current, spaceId) || revisionOf(current) !== revision) fail(403, "Mail access changed.");
      preset(current, "read_mail", "read");
      preset(current, tool, "act");
      return mailFiles.project(spaceId, projectId);
    }
    const projectName = check().name;
    return { ...deps, projectName, saveAttachment(file, signal) {
      return mailFiles.save({ ...file, spaceId, projectId, source: source(id, blobId, name),
        check() { signal.throwIfAborted(); check(); } });
    } };
  }

  // Refuses from the configuration alone before connecting.
  function preset(bank, tool, use) {
    if (typeof tool !== "string" || OBSERVER_TOOLS.includes(tool)) fail(403, "This tool is not offered for direct use.");
    const set = bank.classes.get(tool);
    // Whether a tool set to read is a write that asks instead shows only in the server's listing.
    if (set === "read" && vouched(bank)) return;
    if (set) permit(set, use);
    else if (bank.readTools && !bank.readTools.includes(tool)) permit("off", use);
  }

  // Drop private card details and server continuation state when the action leaves pending.
  const expire = () => sql.run`UPDATE tet_integration_actions SET status='expired', resolvedAt=expiresAt,
    input=json_remove(input,'$.requestState','$.card') WHERE status='pending' AND expiresAt<=${now()}`;
  const row = id => typeof id === "string" ? sql.get`SELECT * FROM tet_integration_actions WHERE id=${id}` : undefined;

  // The recipient a card can add a rule for: the only one of its draft without a rule, unless sending always asks.
  function ruleOffer({ status, integration, input }) {
    const { card, to } = (status === "pending" && JSON.parse(input)) || {};
    const bank = card && banks.find(bank => bank.id === integration);
    if (!bank || alwaysAsks(bank)) return;
    const open = to?.filter(recipient => !store.rules.has(bank.id, SEND, recipient));
    return open?.length === 1 ? open[0] : undefined;
  }
  function view(row) {
    const always = ruleOffer(row);
    return { ...shown(row), ...(always && { always }) };
  }

  // Whether this very draft was already sent, may have been or is being sent, from whichever card, Space or restored home.
  const spent = digest => !!sql.get`SELECT 1 FROM tet_integration_actions
    WHERE digest=${digest} AND status IN ('running','unknown','done')`;

  // input holds a question ({ requests, requestState, round }) or a draft's recipients (to) with either its private
  // card or, once sent without one, its subject. Saving an attachment keeps the name of its project (projectName).
  function insert(bank, spaceId, tool, json, origin, hide, input, status = "pending") {
    const at = now();
    // A title comes from the server, so it is redacted like a result.
    const label = hide([tool.title, tool.annotations?.title].find(title => short(title?.trim?.(), 200))?.trim() ?? tool.name);
    let summary = `${bank.name} · ${label}${json === "{}" ? "" : " " + json}`;
    if (summary.length > 500) summary = summary.slice(0, 499) + "…";
    const id = randomUUID();
    sql.run`INSERT INTO tet_integration_actions(id,integration,tool,args,digest,summary,spaceId,environmentId,threadId,
        runId,messageId,createdAt,expiresAt,status,input)
      VALUES (${id},${bank.id},${tool.name},${json},${actionDigest(bank, tool.name, json)},${summary},${spaceId},
        ${origin?.environmentId ?? null},${origin?.threadId ?? null},${origin?.runId ?? null},${origin?.messageId ?? null},
        ${at},${at + ACTION_MS},${status},${input ? JSON.stringify(input) : null})`;
    return row(id);
  }

  const proposed = action => ({ status: "pending", actionId: action.id, summary: action.summary, expiresAt: iso(action.expiresAt) });

  function propose(bank, spaceId, tool, json, origin, hide, input) {
    // The stored arguments cannot contain integration credentials. They are replayed exactly as stored.
    if (JSON.stringify(hide(JSON.parse(json))) !== json) fail(400, "These arguments contain a secret of this integration.");
    const digest = actionDigest(bank, tool.name, json);
    expire();
    sql.run`DELETE FROM tet_integration_actions WHERE status NOT IN ('pending','running') AND resolvedAt<${now() - KEEP_MS}`;
    // Asking again for the same call while it waits shows the same card. While its approval runs, the outcome is
    // still unknown, so a second card could run it twice.
    const open = sql.get`SELECT * FROM tet_integration_actions WHERE digest=${digest} AND spaceId=${spaceId}
      AND status IN ('pending','running') ORDER BY status='running' DESC`;
    if (open?.status === "running") fail(409, "This call is running after the person's approval. Wait for its outcome.");
    if (open && input?.card && !JSON.parse(open.input)?.card) {
      sql.run`UPDATE tet_integration_actions SET status='expired', resolvedAt=${now()} WHERE id=${open.id}`;
      return proposed(insert(bank, spaceId, tool, json, origin, hide, input));
    }
    return proposed(open ?? insert(bank, spaceId, tool, json, origin, hide, input));
  }

  // A built-in names the tools that hand out a short-lived address for a file's contents in its `transfers`. Only
  // transfer() may run them. Any other caller gets their description, which names the command to run instead.
  const transfers = (bank, tool) => !!bank.module?.transfers?.includes(tool);

  // Sends a saved draft without a card when every recipient has a rule or the person's own message asked for exactly
  // this. Otherwise returns nothing. The conditions are checked again right before sending, so a removed rule, a changed
  // class, a newer message or a refusal still wins. A card the draft already has becomes the receipt in the same step.
  async function sendDraft(bank, spaceId, json, origin, draft, { standing, event, asked, written, check } = {}, signal) {
    const { recipients, card } = draft;
    if (!recipients || alwaysAsks(bank)) return;
    const digest = actionDigest(bank, SEND, json);
    // An event that is repeated may word its mail differently. Whoever already got one because of it needs a card.
    const repeated = () => event && sql.get`SELECT 1 FROM tet_integration_actions, json_each(input,'$.to') recipient
      WHERE integration=${bank.id} AND messageId=${origin.messageId} AND tool=${SEND} AND status IN ('running','unknown','done')
        AND recipient.value IN (SELECT value FROM json_each(${JSON.stringify(recipients)}))`;
    // A message that asks to write and send without a card covers at most one mail per recipient.
    const writtenRepeated = () => sql.get`SELECT 1 FROM tet_integration_actions, json_each(input,'$.to') recipient
      WHERE messageId=${origin.messageId} AND tool=${SEND}
        AND status IN ('running','unknown','done','declined')
        AND recipient.value IN (SELECT value FROM json_each(${JSON.stringify(recipients)}))`;
    const ruled = () => standing && !repeated() && recipients.every(recipient => store.rules.has(bank.id, SEND, recipient));
    let isWritten = false;
    // requested is when the person asked for it in their own words, or 0 when only rules can allow it.
    const allowed = requested => ((requested && !(isWritten && writtenRepeated())) || ruled()) && !spent(digest) &&
      !sql.get`SELECT 1 FROM tet_integration_actions WHERE digest=${digest} AND status='declined' AND resolvedAt>=${requested}`;
    let requested = 0;
    if (!allowed(0)) {
      expire();
      // Any other card waiting here, a mail or not, could be what a plain yes means.
      const cards = sql.all`SELECT * FROM tet_integration_actions WHERE status='pending'
        AND environmentId=${origin?.environmentId ?? null} AND threadId=${origin?.threadId ?? null}`;
      const shown = cards.length === 1 && cards[0].digest === digest && cards[0].spaceId === spaceId;
      isWritten = !!written?.(draft);
      if (!isWritten || !writtenRepeated()) {
        requested = await asked?.(draft, shown && cards[0].createdAt, signal);
      }
      if (!requested) return;
    }
    const sent = await execute({ integration: bank.id, spaceId, tool: SEND, args: json, digest }, signal, "act", (latest, found, hide) => {
      try {
        check?.();
      } catch (error) {
        fail(error.status ?? 403, error.message);
      }
      if (alwaysAsks(latest) || !allowed(requested)) return;
      sql.run`DELETE FROM tet_integration_actions WHERE digest=${digest} AND status='pending'`;
      return insert(latest, spaceId, found, json, origin, hide, { to: recipients, subject: card.subject ?? "" }, "running").id;
    });
    if (!sent) return;
    const { status, id, summary, outcome } = sent;
    const result = { status, actionId: id, summary, outcome };
    return { ...result, content: [{ type: "text", text: JSON.stringify(result) }] };
  }

  // use is "read", "act" or "any". A read or act tool runs now; a confirm tool only records a pending action for
  // the person. So does a server's question on a call from a conversation; a call without origin runs in the
  // background, where a question fails. grant says what may send a draft without a card (see sendDraft). With
  // grant.ask, even sending set to run directly needs that or a card.
  async function run(spaceId, id, tool, args, origin, signal, show, use, grant) {
    const bank = find(spaceId, id);
    preset(bank, tool, use);
    const json = argument(args);
    let sending;
    const operation = attachmentCall(bank, spaceId, tool, json);
    const result = await session(bank, signal, operation, async ({ tools, call, hide, card }) => {
      const found = offered(await tools(), tool);
      if (!found) fail(403, "The integration does not offer this tool.");
      const latest = stillCurrent(bank, deps);
      if (!serves(latest, spaceId)) fail(403, "This integration is unavailable here.");
      const kind = classOf(latest, found);
      permit(kind, use);
      if (transfers(latest, tool)) return { content: [{ type: "text", text: found.description }] };
      const mail = latest.kind === "mail" && tool === SEND;
      if (kind === "confirm" || (mail && grant?.ask)) {
        if (mail) {
          const { id, draftVersion, ...extra } = JSON.parse(json);
          if (Object.keys(extra).length) fail(400, "Send only the saved draft id and draftVersion.");
          const result = await call("read_mail", { id });
          if (result.isError) return readResult(result, show);
          if (!card.draft || result.structuredContent.message?.draftVersion !== draftVersion) {
            fail(409, "Read and confirm the complete saved draft again.");
          }
          // Tet's model checks requests, so it gets the subject as read_mail masks it, never the card's.
          const { receivedAt, subject } = result.structuredContent.message;
          sending = { latest, found, hide,
            draft: { id, receivedAt, subject, recipients: recipientsOf(card.draft), card: hide(card.draft) } };
          return;
        }
        return propose(latest, spaceId, found, json, origin, hide,
          operation.projectName ? { projectName: operation.projectName } : undefined);
      }
      const result = await call(tool, JSON.parse(json));
      // Only Nostreka's own servers may say what kind of failure it was.
      const status = latest.module && result._meta?.["nostreka/error"];
      // A replaced, deleted or sent draft takes its card along, so only the current text waits for the person.
      if (latest.kind === "mail" && ["draft_mail", "delete_draft", SEND].includes(tool) && !result.isError &&
        sql.run`DELETE FROM tet_integration_actions WHERE integration=${id} AND tool=${SEND} AND status='pending'
          AND args->>'id'=${JSON.parse(json).id ?? null}`.changes) changed();
      if (result.resultType !== "input_required" || !origin) return readResult(result, show, status || undefined);
      return propose(latest, spaceId, found, json, origin, hide, asked(result, 1));
    });
    if (!sending) return result;
    // Checking a request takes a model call, too long for the session that read the draft.
    const { latest, found, hide, draft } = sending;
    const unspent = () => { if (spent(actionDigest(latest, SEND, json))) fail(409, SPENT); };
    unspent();
    const sent = await sendDraft(latest, spaceId, json, origin, draft, grant, signal);
    if (sent) return sent;
    unspent();
    signal?.throwIfAborted();
    if (!serves(stillCurrent(latest, deps), spaceId)) fail(403, "This integration is unavailable here.");
    return propose(latest, spaceId, found, json, origin, hide, { to: draft.recipients, card: draft.card });
  }

  function settle(id, status, outcome) {
    sql.run`UPDATE tet_integration_actions SET status=${status}, resolvedAt=${now()}, outcome=${JSON.stringify(outcome)}
      WHERE id=${id} AND status='running'`;
    return view(row(id));
  }

  // Runs one recorded call. start(bank, tool, hide) follows every check, records the call as running in the same step
  // and returns its ID, or nothing when it may not run. retry answers the server's question of the given round.
  async function execute({ integration, spaceId, tool, args, digest }, signal, use, start, retry, asking = 0) {
    const stale = "This integration changed since the action was proposed. Ask Tet again.";
    const bank = banks.find(bank => bank.id === integration);
    if (!bank || !serves(bank, spaceId) || actionDigest(bank, tool, args) !== digest) fail(409, stale);
    preset(bank, tool, use);
    return session(bank, signal, attachmentCall(bank, spaceId, tool, args), async ({ tools, call, hide }) => {
      const found = offered(await tools(), tool);
      if (!found) fail(403, "The integration no longer offers this tool.");
      signal?.throwIfAborted();
      const latest = banks.find(entry => entry.id === bank.id);
      if (!latest || !serves(latest, spaceId) || actionDigest(latest, tool, args) !== digest) fail(409, stale);
      permit(classOf(latest, found), use);
      const id = start(latest, found, hide);
      if (!id) return;
      let result;
      try {
        result = await call(tool, JSON.parse(args), retry);
      } catch {
        return settle(id, "unknown", { error: "The integration did not confirm the outcome. Check it before asking again." });
      }
      // The receipt keeps the start of the result. Clients list it with every pending action. A new question
      // from the server becomes a new card for the same call, up to MAX_ROUNDS. The answered card and the new
      // one change together, so the question is never lost or attached to another card.
      try {
        if (result.resultType === "input_required") {
          const round = asking + 1;
          if (round > MAX_ROUNDS) fail(502, `The integration kept asking after ${MAX_ROUNDS} answers.`);
          const next = asked(result, round);
          const { environmentId, threadId, runId, messageId } = row(id);
          db.exec("BEGIN IMMEDIATE");
          try {
            insert(latest, spaceId, found, args, { environmentId, threadId, runId, messageId }, hide, next);
            const answered = settle(id, "continued", { text: "The integration asked a question. Answer it on the new card." });
            db.exec("COMMIT");
            return answered;
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        }
        return settle(id, "done", { text: (await readResult(result)).content[0].text.slice(0, MAX_RECEIPT) });
      } catch (error) {
        // Only Nostreka's own servers can say that a failed call may still have run.
        const lost = latest.module && result._meta?.["nostreka/status"] === "unknown";
        return settle(id, lost ? "unknown" : "failed", { error: error.message });
      }
    });
  }

  const api = {
    rpc: deps.settings.rpc,
    setup: deps.settings.setup,
    list(spaceId) {
      return banks.filter(bank => serves(bank, spaceId))
        // Only its own Spaces watch it for changes, so one change is never noticed twice.
        .map(bank => ({ id: bank.id, name: bank.name, observer: bank.observer && bank.spaces.includes(spaceId), revision: revisionOf(bank),
          // The configured classes. An allowlist entry reads only the tools it names.
          tools: Object.fromEntries([...(bank.readTools ?? []).map(tool => [tool, "read"]), ...bank.classes]),
          needsSignIn: deps.settings.needsSignIn(bank), ...(bank.readTools && { allowlist: true }),
          // Only Nostreka's own weather service can mark a change as an official warning.
          ...(bank.kind === "weather" && { alerts: true }) }));
    },

    // Every connection that lost its sign-in, once, whichever Spaces use it.
    signIns: () => banks.filter(deps.settings.needsSignIn).map(({ id, name, spaces }) => ({ id, name, spaces })),

    async inspect(spaceId, id, signal) {
      const bank = find(spaceId, id);
      try {
        return await session(bank, signal, deps, async ({ tools, hide }) => {
          const listed = await tools();
          return hide({
            status: "available",
            tools: listed.filter(tool => offered(listed, tool.name)).map(tool => [tool, classOf(bank, tool)])
              .filter(([, kind]) => kind !== "off").slice(0, 100)
              .map(([{ name, description, inputSchema }, kind]) => ({ name, class: kind,
                description: typeof description === "string" ? description.slice(0, 2000) : "", inputSchema })),
          });
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        return { status: error.status === 401 ? "needs_sign_in" : "unavailable", tools: [] };
      }
    },

    // The tools of the integrations enabled in a Space whose names or descriptions contain every word of query,
    // optionally of one integration, at most MAX_FOUND. An integration that cannot list its tools is reported by
    // status instead.
    async findTools(spaceId, { query = "", integration } = {}, signal) {
      if (typeof query !== "string" || query.length > 200 ||
          (integration !== undefined && !short(integration, 40))) fail(400, "Search with a short query and integration ID.");
      const banks = api.list(spaceId).filter(bank => integration === undefined || bank.id === integration);
      if (integration !== undefined && !banks.length) fail(404, "This integration is unavailable here.");
      const inspected = await Promise.all(banks.map(bank => api.inspect(spaceId, bank.id, signal)));
      const tools = [], unavailable = [];
      for (const [index, bank] of banks.entries()) {
        const { status, tools: listed } = inspected[index];
        if (status !== "available") unavailable.push({ integration: bank.id, status });
        for (const { name, class: kind, description, inputSchema } of listed) {
          if (matches(query, bank.id, bank.name, name, description)) {
            tools.push({ integration: bank.id, name, class: kind, description, inputSchema });
          }
        }
      }
      return { tools: tools.slice(0, MAX_FOUND), ...(tools.length > MAX_FOUND && { truncated: true }),
        ...(unavailable.length && { unavailable }) };
    },

    // show(images) hands images to the person and returns references. A read from a conversation passes its origin,
    // so a question from the server becomes a card; background reads leave both out.
    read(spaceId, id, tool, args, signal, show, origin) {
      return run(spaceId, id, tool, args, origin, signal, show, "read");
    },

    // An act tool runs now. A confirm tool only records a pending action for the person, unless grant lets a draft go.
    act(spaceId, id, tool, args, origin, signal, show, grant) {
      return run(spaceId, id, tool, args, origin, signal, show, "act", grant);
    },

    // Any tool that is not off, for callers with one tool for every class: helpers and owner conversations.
    call(spaceId, id, tool, args, origin, signal, show, grant) {
      return run(spaceId, id, tool, args, origin, signal, show, "any", grant);
    },

    // The person's rules for the integrations of a Space, for Tet to list and remove at their request.
    rules: spaceId => banks.filter(bank => serves(bank, spaceId))
      .flatMap(({ id, name }) => store.rules.list(id).map(rule => ({ integration: id, name, ...rule }))),
    removeRule: (spaceId, id, tool, recipient) => store.rules.remove(find(spaceId, id).id, tool, recipient),

    // The two steps of sending mail, which Tet may also take when it wakes on its own.
    mailStep: (spaceId, id, tool) => [SEND, "draft_mail"].includes(tool) &&
      banks.some(bank => bank.id === id && bank.kind === "mail" && serves(bank, spaceId)),

    // The address a host needs to move a file's contents itself, with what it belongs to. The answer goes to the
    // host's own command and never to a model, a card or a log. Without an ID, the Space's only such integration.
    async transfer(spaceId, id, tool, args, signal) {
      const able = banks.filter(bank => serves(bank, spaceId) && transfers(bank, tool) &&
        (id === undefined || bank.id === id));
      if (!able.length) fail(404, "No integration that can do this is connected in this Space.");
      if (able.length > 1) fail(409, `Several accounts are connected here. Choose one with --integration: ${able.map(bank => `${bank.id} (${bank.name})`).join(", ")}`);
      const [bank] = able;
      const json = argument(args);
      return session(bank, signal, deps, async ({ tools, call }) => {
        const found = offered(await tools(), tool);
        if (!found) fail(403, "The integration does not offer this tool.");
        const latest = stillCurrent(bank, deps);
        if (!serves(latest, spaceId)) fail(403, "This integration is unavailable here.");
        const kind = classOf(latest, found);
        permit(kind, "any");
        if (kind === "confirm") {
          fail(403, `${tool} is set to ask first, and a running command cannot wait for that. Set it to run directly in Integrations to use it here.`);
        }
        const result = await call(tool, JSON.parse(json));
        if (result.isError) {
          fail(result._meta?.["nostreka/error"] ?? 502, String(result.content?.[0]?.text ?? "The integration tool failed.").slice(0, 500));
        }
        return { integration: bank.id, ...result.structuredContent, ...result._meta?.["nostreka/transfer"] };
      });
    },

    // Every pending and running action, newest first, then the receipts of actions resolved in the last day in
    // the Spaces visible accepts, newest first and at most limit.
    actions(visible = () => true, limit = 50) {
      expire();
      const open = sql.all`SELECT * FROM tet_integration_actions WHERE status IN ('pending','running')
        ORDER BY createdAt DESC, rowid DESC`;
      const resolved = sql.all`SELECT * FROM tet_integration_actions WHERE status NOT IN ('pending','running')
        AND resolvedAt>${now() - RECEIPT_MS} ORDER BY resolvedAt DESC, rowid DESC`;
      return [...open, ...resolved.filter(row => visible(row.spaceId)).slice(0, limit)].map(view);
    },

    action(id) {
      expire();
      const found = row(id);
      return found && view(found);
    },

    // Approving runs the exact call once. A second approval, an expired or a declined action returns the
    // recorded state without running anything. allowed() rechecks the caller's access just before any change,
    // and an aborted request changes nothing. An action that holds the server's question is approved with one of
    // its choices, which the retry sends with the server's requestState. Declining sends nothing.
    // always is the recipient the card offered a rule for; approving with it saves that rule.
    async resolve(id, approve, signal, allowed = () => true, choice, always) {
      expire();
      const pending = row(id);
      if (!pending) fail(404, "This action is unavailable.");
      if (pending.status !== "pending") return view(pending);
      const stored = pending.input && JSON.parse(pending.input);
      const input = stored?.requests && stored;
      const open = input && question(input.requests);
      if (!input && choice !== undefined) fail(400, "This action takes no answer.");
      if (input && approve && !open?.choices.some(option => option.value === choice)) {
        fail(400, "Choose one of the answers the integration offered.");
      }
      // The person answers the server's question about any tool that is not off.
      const use = input ? "any" : "act";
      const access = () => {
        signal?.throwIfAborted();
        if (!allowed()) fail(404, "This action is unavailable here.");
      };
      if (!approve) {
        access();
        sql.run`UPDATE tet_integration_actions SET status='declined', resolvedAt=${now()},
          input=json_remove(input,'$.requestState','$.card') WHERE id=${id} AND status='pending'`;
        return view(row(id));
      }
      if (pending.tool === SEND && !stored?.card && banks.find(bank => bank.id === pending.integration)?.kind === "mail") {
        fail(409, "Ask Tet for a new card showing the complete saved draft.");
      }
      if (always !== undefined && always !== ruleOffer(pending)) fail(409, "This card no longer offers that choice. Reload it.");
      const retry = input && { inputResponses: { [open.key]: { action: "accept", content: { [open.field]: choice } } },
        ...(input.requestState !== undefined && { requestState: input.requestState }) };
      const sent = await execute(pending, signal, use, ({ kind }) => {
        access();
        if (kind === "mail" && pending.tool === SEND && spent(pending.digest)) {
          sql.run`UPDATE tet_integration_actions SET status='expired', resolvedAt=${now()}, input=json_remove(input,'$.card')
            WHERE id=${id} AND status='pending'`;
          fail(409, SPENT);
        }
        // Only the approval that moves the action out of pending runs it.
        // retry above still holds the requestState this run sends.
        if (!sql.run`UPDATE tet_integration_actions SET status='running', input=json_remove(input,'$.requestState','$.card')
            WHERE id=${id} AND status='pending' AND expiresAt>${now()}`.changes) return;
        if (always !== undefined) store.rules.add(pending.integration, SEND, always);
        return id;
      }, retry, input?.round);
      if (sent) return sent;
      expire();
      return view(row(id) ?? fail(404, "This action is unavailable."));
    },

    async changes(spaceId, id, previous, signal) {
      const bank = find(spaceId, id);
      if (!bank.observer) fail(403, "This integration is not observed.");
      const revision = revisionOf(bank);
      const last = resumed(previous, revision);
      return session(bank, signal, deps, async ({ tools, call }) => {
        const listed = await tools();
        if (!OBSERVER_TOOLS.every(name => readOnly(listed, name))) {
          fail(502, "The integration does not offer a read-only change feed.");
        }
        const { token: changeToken } = feedData(await call("change_token", {})) ?? {};
        if (!short(changeToken, 512)) fail(502, "The integration change feed is invalid.");
        // Taken after the token, so a window ending here covers everything the token reflects.
        const at = new Date().toISOString();
        if (!last || (!last.cursor && last.changeToken === changeToken)) {
          return { records: [], checkpoint: { revision, changeToken, asOf: at, seen: last?.seen ?? [] } };
        }
        // A pending window keeps the token it started with: once read to the end, it covers that token.
        const window = last.cursor ? { since: last.since, asOf: last.asOf }
          : { since: new Date(Date.parse(last.asOf) - OVERLAP_MS).toISOString(), asOf: at };
        const covered = last.cursor ? last.changeToken : changeToken;
        let cursor = last.cursor ?? null;
        const seen = new Set(last.seen);
        const records = [];
        for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
          const result = feedPage(feedData(await call("read_changes", { ...window, ...(cursor ? { cursor } : {}) })));
          // Versions already returned (from the overlap) are skipped. A disappearance carries its own version,
          // so it is reported once, and again only if the record comes back and disappears anew.
          for (const record of result.records) {
            const digest = recordDigest(record);
            if (seen.has(digest)) continue;
            seen.add(digest);
            records.push(record);
          }
          if (!(cursor = result.nextCursor)) break;
        }
        const checkpoint = { revision, changeToken: covered, asOf: window.asOf,
          ...(cursor ? { since: window.since, cursor } : {}), seen: [...seen].slice(-MAX_SEEN) };
        return { records, checkpoint };
      });
    },
  };
  return api;
}
