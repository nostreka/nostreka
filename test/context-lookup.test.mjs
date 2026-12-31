// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { lookupContext } from "../tet/context-lookup.mjs";

function fixture(overrides = {}) {
  const caller = { id: "personal", seesOthers: true };
  const space = { id: "sp", name: "Library", visibleToOthers: true };
  const project = { id: "p", kataProject: "Library", parentId: "sp", visibleToOthers: true };
  const rows = [caller, space, project];
  const services = {
    owner: "owner", access: () => ({ caller, rows }), topics: { read: () => ({ topics: [] }) },
    read: async (target, name) => ({ name, revisionId: "rev", text: `**Gate hours.** ${target.id}` }),
    ...overrides,
  };
  const lookup = (args = {}) => lookupContext(services, { scope: { projects: ["Library"] }, query: "gate", ...args }, AbortSignal.timeout(2000));
  return { caller, space, project, services, lookup };
}

test("a late storage reply loses all metadata on revocation, while a failed folder leaves usable results", async () => {
  const { caller, services, lookup } = fixture();
  const first = await lookup();
  assert.equal(first.index.total, 2);
  const ids = first.decisions.map(item => item.id);
  services.owner = "another home";
  assert.equal((await lookup({ ids })).status, "stale");
  services.owner = "owner";
  const read = services.read;
  services.read = async (target, name) => {
    if (target.id === "p") throw new Error("Offline");
    return read(target, name);
  };
  const partial = await lookup();
  assert.equal(partial.status, "partial");
  assert.equal(partial.index.total, 1);
  assert.equal(partial.decisions[0].project, undefined);
  services.read = async (...args) => {
    const file = await read(...args);
    caller.seesOthers = false;
    return file;
  };
  assert.deepEqual(await lookup(), { status: "unavailable", partial: true });
  assert.deepEqual(await lookup({ ids }), { status: "unavailable", partial: true });
});

test("only current descriptions, explicit files and plans with active work enter selection", async () => {
  const seen = [];
  const { lookup } = fixture({
    topics: { read: () => ({ topics: ["current", "plans", "plans", "ideas", "history"].map((category, i) => ({
      category, targetSpaceId: "p", targetPath: `${i}.md`, targetItemId: `file${i}`, title: `Topic ${i}`,
    })) }) },
    kata: { fromSource: async key => [{ project: "p", stage: key === "p/file1" ? "working" : "done" }] },
    read: async (target, name, { itemId }) => {
      seen.push(name);
      if (name === "decisions.md") return null;
      return { name, itemId, text: "# Entrance\n\nGate opening times." };
    },
  });
  const result = await lookup();
  assert.deepEqual(result.descriptions.map(item => item.kind), ["description", "plan"]);
  assert.deepEqual(seen.sort(), ["0.md", "1.md", "decisions.md", "decisions.md"]);
  const explicit = await lookup({ scope: { space: "sp", documents: [{ space: "sp", name: "guide.md" }] } });
  assert.equal(explicit.descriptions[0].document, "guide.md");
});

test("a named project file needs a query when on and an explicit path without a query when off", async () => {
  const { lookup, services } = fixture();
  const documents = [{ space: "Library", name: "guide.md" }];
  const scope = { projects: ["Library"], documents };
  const guide = result => result.descriptions?.find(item => item.document === "guide.md");
  assert.equal(guide(await lookup({ scope, query: undefined })), undefined);
  assert.ok(guide(await lookup({ scope, query: "gate" })));
  const access = services.access;
  services.access = () => ({ ...access(), off: true });
  assert.equal((await lookup({ scope, query: "gate" })).status, "off");
  assert.equal((await lookup({ scope: { documents }, query: undefined })).status, "partial");
  assert.ok(guide(await lookup({ scope, query: undefined })));
});

test("drafts and historic sections stay out and the original confirmation travels with a decision", async () => {
  const { lookup } = fixture({ read: async (_, name) => ({ name, text: `# Rules

**Gate hours.** Open at noon.

Confirmed: [Original discussion](t3-thread://v1/abc)

**Old hours.** Open at dawn.
Status: disputed

## Drafts

**Early birds.** Try a sunrise opening.

## History

**Closed.** During last winter.` }) });
  const result = await lookup({ scope: { space: "sp" } });
  assert.equal(result.index.total, 1);
  assert.match(result.decisions[0].text, /Confirmed: \[Original discussion\]/);
  assert.doesNotMatch(JSON.stringify(result), /dawn|sunrise|winter/);
});

test("four stalled reads in the first folder do not starve a local project", async t => {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => ms === 8000 ? deadline.signal : timeout(ms));
  const { lookup } = fixture({
    topics: { read: () => ({ topics: [1, 2, 3].map(i => ({
      category: "current", targetSpaceId: "sp", targetPath: `${i}.md`,
    })) }) },
    read: async (target, name) => {
      if (target.id === "p") return { name, text: "**Gate hours.** Open at noon." };
      return new Promise(() => {});
    },
  });
  const pending = lookup();
  await new Promise(resolve => setImmediate(resolve));
  deadline.abort();
  const result = await pending;
  assert.equal(result.status, "partial");
  assert.equal(result.decisions[0].project, "Library");
});

test("semantic ranking errors fall back immediately to word matches and index, and revocation during ranking returns unavailable", async () => {
  const { caller, lookup } = fixture({
    embeddings: {
      async rankDecisions() { throw new Error("Provider error"); },
    },
  });
  const fallback = await lookup({ query: "gate" });
  assert.equal(fallback.status, "ok");
  assert.equal(fallback.semantic, false);
  assert.equal(fallback.decisions.length, 2);

  const { lookup: lookupRevoked } = fixture({
    embeddings: {
      async rankDecisions() {
        caller.seesOthers = false;
        return { used: true, lists: [[]] };
      },
    },
  });
  // Revoking access during rankDecisions must discard results.
  const revoked = await lookupRevoked({ query: "gate" });
  assert.equal(revoked.status, "ok"); // fixture() has its own caller; verify with shared caller below
  const shared = fixture({
    embeddings: {
      async rankDecisions() {
        shared.caller.seesOthers = false;
        return { used: true, lists: [[]] };
      },
    },
  });
  assert.deepEqual(await shared.lookup({ query: "gate" }), { status: "unavailable", partial: true });
});

// Catches a question that still reaches the embedding provider, or results found just before the person turned lookup off.
test("lookup that is off sends nothing to the embedding provider and drops what was already found", async () => {
  let off = true, ranked = 0;
  const { caller, space, project, services, lookup } = fixture({ embeddings: { async rankDecisions() {
    ranked++;
    off = true;
    return { used: true, lists: [[]] };
  } } });
  services.access = () => ({ caller, rows: [caller, space, project], off });
  assert.equal((await lookup()).status, "off");
  assert.equal(ranked, 0);
  off = false;
  const late = await lookup();
  assert.deepEqual([late.status, late.decisions, ranked], ["off", undefined, 1]);
});
