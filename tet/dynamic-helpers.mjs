// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getQuickJS } from "quickjs-emscripten";
import { z } from "zod";
import { fail, granted } from "../shared/seszat.mjs";
import { documentType } from "./library.mjs";

const key = z.string().min(1).max(160);
const json = z.record(z.string(), z.unknown());
const resource = {
  space: key.describe("Project Space ID from home.helperSpaces"),
  name: key.refine(name => documentType(name) === "text/markdown"),
};
const grant = z.strictObject({ op: z.literal("document.append"), ...resource });
const append = z.strictObject({ ...resource, text: z.string().min(1) });
// Keep untrusted patterns, references and combinators out of the host schema converter.
const inputSchema = z.strictObject({
  type: z.literal("object"), additionalProperties: z.boolean().optional(),
  properties: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/), z.strictObject({
    type: z.enum(["string", "integer", "number", "boolean"]), description: z.string().optional(),
    minLength: z.int().nonnegative().optional(), maxLength: z.int().nonnegative().optional(),
  })), required: z.array(key).optional(),
}).refine(s => s.required?.every(k => Object.hasOwn(s.properties, k)) ?? true);
export const helperDraft = z.strictObject({
  description: z.string().trim().min(1).max(1000),
  code: z.string().min(1).max(16384).describe("Synchronous function body with input and now (ISO timestamp). Return JSON. May once call host.document.append({text, space?, name?}). Omit target for a single grant."),
  inputSchema: json.describe("JSON Schema object with scalar properties (string, number, integer, boolean), optional required and additionalProperties."),
  grants: z.array(grant).max(8), microagents: z.boolean(),
  requestedOps: z.array(z.literal("document.append")).max(1).optional(),
  tests: z.array(z.strictObject({
    input: json, expected: z.unknown(), now: key.optional(),
    document: z.strictObject({ before: z.string(), after: z.string() }).optional(),
  })).min(1).max(8),
});
const definition = helperDraft.extend({ inputSchema });

function bounded(value, limit = 65536) {
  const text = JSON.stringify(value);
  if (!text || Buffer.byteLength(text) > limit) fail(413, "Helper data exceeds the size limit.");
  return text;
}

// Only JSON crosses the WASM boundary. Defer the effect until the entire result
// is validated, so errors, oversized results and timeouts cannot leave a write.
async function run(d, input, now) {
  const data = bounded(input);
  if (!z.fromJSONSchema(d.inputSchema).safeParse(input).success) fail(400, "Invalid helper input.");
  const engine = await getQuickJS();
  const vm = engine.newContext();
  try {
    vm.runtime.setMemoryLimit(8 * 1024 * 1024);
    vm.runtime.setMaxStackSize(256 * 1024);
    const deadline = performance.now() + 100;
    vm.runtime.setInterruptHandler(() => performance.now() >= deadline);
    const result = vm.evalCode(`(() => {
      const { parse, stringify } = JSON;
      const calls = [];
      const host = { document: { append(args) { calls.push(parse(stringify(args))); } } };
      const fn = new Function("input", "host", "now", ${JSON.stringify('"use strict";\n' + d.code)});
      const value = fn(JSON.parse(${JSON.stringify(data)}), host, ${JSON.stringify(now)});
      return stringify({ value, calls });
    })()`);
    if (result.error) {
      result.error.dispose();
      fail(400, "Helper failed or exceeded its execution limit.");
    }
    const text = result.value.consume(handle => vm.getString(handle));
    if (Buffer.byteLength(text) > 65536) fail(413, "Helper output exceeds 64 KiB.");
    const output = JSON.parse(text);
    if (!Object.hasOwn(output, "value") || !Array.isArray(output.calls) || output.calls.length > 1)
      fail(400, "Return a JSON value and request at most one append.");
    if (!output.calls.length) return { value: output.value };
    const [args] = output.calls;
    const target = d.grants.length === 1 ? d.grants[0] : null;
    const parsed = append.safeParse({ space: target?.space, name: target?.name, ...args });
    if (!parsed.success || !d.grants.some(g => g.op === "document.append" &&
      g.space === parsed.data.space && g.name === parsed.data.name)) fail(403, "Document append not granted.");
    return { value: output.value, write: parsed.data };
  } finally {
    vm.dispose();
  }
}

function excerpt(value) {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 300 ? text.slice(0, 300) + "…" : text;
}

async function samples(d) {
  for (const [i, test] of d.tests.entries()) {
    const { value, write } = await run(d, test.input, test.now ?? "2000-01-01T00:00:00.000Z");
    const doc = test.document;
    const differs = (what, expected, actual) => fail(400,
      `Helper sample ${i + 1}: ${what} differs. Expected ${excerpt(expected)}, got ${excerpt(actual)}.`);
    if (!isDeepStrictEqual(value, test.expected)) differs("the returned value", test.expected, value);
    if (doc && !write) fail(400, `Helper sample ${i + 1}: document is set, but the code appended nothing. Leave document out of a sample that writes nothing.`);
    if (!doc && write) fail(400, `Helper sample ${i + 1}: the code appended ${excerpt(write.text)}. Add document with before and after to this sample.`);
    if (doc && doc.before + write.text !== doc.after) differs("the document after the append", doc.after, doc.before + write.text);
  }
  return { passed: d.tests.length };
}

const hash = (space, name, data) => createHash("sha256").update(JSON.stringify([space, name, data])).digest("hex");

export function createDynamicHelpers(db, { home, lib, projectDocumentOp, changed }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_helpers (
    spaceId TEXT REFERENCES lib_spaces(id) ON DELETE CASCADE, name TEXT NOT NULL, definition TEXT NOT NULL,
    approvedHash TEXT, deletionRequested INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(spaceId, name)
  )`);
  const sql = db.createTagStore();
  function visible(s) {
    const spaces = lib.spaces();
    const current = spaces.find(row => row.id === s && !row.archived);
    if (!granted(home) || !current) fail(403, "Helper unavailable in this Space.");
    return spaces.filter(row => !row.archived && (row.id === s || (current.seesOthers && row.visibleToOthers)));
  }
  function access(s, target = s) {
    const other = visible(s).find(row => row.id === target);
    if (!other) fail(403, "Helper unavailable in this Space.");
    return other;
  }
  function checkGrants(s, grants) {
    const spaces = visible(s);
    for (const [i, grant] of grants.entries()) {
      if (!spaces.some(row => row.id === grant.space && row.kataProject))
        fail(403, `grants[${i}].space must be a visible project Space ID from home.helperSpaces.`);
    }
  }
  function read(s, name, version) {
    access(s);
    if (typeof name !== "string") fail(400, "Invalid helper name.");
    const row = sql.get`SELECT * FROM tet_helpers WHERE spaceId=${s} AND name=${name}`;
    if (!row) fail(404, "Helper unavailable.");
    const helper = describe(row);
    if (version !== undefined && helper.version !== version) fail(409, "Helper changed. Review it again.");
    return helper;
  }
  function describe(row) {
    const { spaceId, name, definition, approvedHash, deletionRequested } = row;
    const version = hash(spaceId, name, definition);
    return { data: JSON.parse(definition), name, version, enabled: approvedHash === version, deletionRequested: !!deletionRequested };
  }
  function list(s, query = "") {
    access(s);
    return sql.all`SELECT * FROM tet_helpers WHERE spaceId=${s} ORDER BY name`.map(describe)
      .filter(h => `${h.name} ${h.data.description}`.toLowerCase().includes(query.toLowerCase()))
      .map(({ data: { code, tests, ...details }, ...item }) => ({ ...item, ...details }));
  }
  function save(s, name, draft, shared = false) {
    checkGrants(s, draft.grants);
    const data = bounded(draft, 131072);
    if (shared) {
      if (!sql.run`INSERT OR IGNORE INTO tet_helpers(spaceId,name,definition) VALUES (${s},${name},${data})`.changes)
        fail(409, "A helper with that name already exists.");
    } else {
      sql.run`INSERT INTO tet_helpers(spaceId,name,definition) VALUES (${s},${name},${data})
        ON CONFLICT(spaceId,name) DO UPDATE SET definition=excluded.definition,approvedHash=NULL,deletionRequested=0`;
    }
    changed();
    return { name, version: hash(s, name, data), enabled: false };
  }
  async function edit(s, { action, name, draft, to, version }) {
    if (typeof name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(name) || name === "compare_releases")
      fail(400, "Invalid helper name.");
    if (action === "save") {
      bounded(draft, 131072);
      const result = definition.safeParse(draft);
      if (!result.success) fail(400, `Invalid helper definition at ${result.error.issues[0].path.join(".")}.`);
      const requestedOps = result.data.grants.length ? ["document.append"] : result.data.requestedOps ?? [];
      return save(s, name, { ...result.data, requestedOps });
    }
    const { data } = read(s, name, version);
    if (action === "read") return data;
    if (action === "test") {
      // Shared drafts have only the operation type. Supply a sample target for tests.
      if (!data.grants.length && data.requestedOps.includes("document.append"))
        data.grants = [{ op: "document.append", space: s, name: "sample.md" }];
      return samples(data);
    }
    if (action === "share") {
      if (!to || to === s) fail(400, "Choose another Space.");
      access(s, to);
      return save(to, name, { ...data, grants: [] }, true);
    }
    if (action !== "propose_delete") fail(400, "Unknown helper action.");
    sql.run`UPDATE tet_helpers SET deletionRequested=1 WHERE spaceId=${s} AND name=${name}`;
    changed();
    return { name, deletionRequested: true };
  }
  async function manage(s, p, signal) {
    const { action, name, version } = p;
    if (action === "call") return call(s, name, p.args, signal);
    if (!["approve", "revoke", "delete"].includes(action)) return edit(s, p);
    if (!version) fail(400, "Provide the reviewed helper version.");
    const { data } = read(s, name, version);
    if (action === "approve") {
      if (data.requestedOps.length && !data.grants.length) {
        const result = grant.safeParse(p.grant);
        if (!result.success) fail(400, "Select a Markdown document.");
        data.grants = [result.data];
      }
      await samples(data);
      signal.throwIfAborted();
      checkGrants(s, data.grants);
      read(s, name, version);
      const text = bounded(data, 131072);
      sql.run`UPDATE tet_helpers SET definition=${text},approvedHash=${hash(s, name, text)} WHERE spaceId=${s} AND name=${name}`;
    } else if (action === "revoke") {
      sql.run`UPDATE tet_helpers SET approvedHash=NULL WHERE spaceId=${s} AND name=${name}`;
    } else {
      sql.run`DELETE FROM tet_helpers WHERE spaceId=${s} AND name=${name}`;
    }
    changed();
    return action === "delete" ? { deleted: name } : { name, enabled: action === "approve", version: read(s, name).version };
  }
  function approved(s, name, microagent = false, version) {
    const helper = read(s, name, version);
    if (!helper.enabled || (microagent && !helper.data.microagents))
      fail(403, "Helper is not approved for this call.");
    return helper;
  }
  async function call(s, name, args, signal, microagentVersion) {
    const helper = approved(s, name, !!microagentVersion, microagentVersion);
    const { value, write } = await run(helper.data, args, new Date().toISOString());
    function check() {
      signal.throwIfAborted();
      approved(s, name, !!microagentVersion, helper.version);
      if (write) {
        const project = access(s, write.space);
        if (!project.kataProject) fail(403, "Project unavailable.");
        return project;
      }
    }
    const project = check();
    if (write) {
      const { name, text } = write;
      const current = await projectDocumentOp(project, "read", { name }, signal, check);
      await projectDocumentOp(check(), "write", { name, text: current.text + text, baseRevisionId: current.revisionId }, signal, check);
    }
    return value;
  }
  return { list, visible, edit, manage, call, approved };
}
