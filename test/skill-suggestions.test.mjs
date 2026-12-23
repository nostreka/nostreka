// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { searchComposerItems } from "../client/t3/composerItems.js";
import { mergeSkills } from "../client/view/guidance-data.js";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

// Catches a suggestion the next message would not have: one switched off for the thread, one only another provider
// loads, or one its provider keeps for agents.
test("skills come from this thread and the model that will answer", async t => {
  const at = "2026-01-01T00:00:00.000Z";
  const source = { thread: { id: "main", title: "Main", modelSelection: { instanceId: "claude", model: "test" } },
    runs: [], subagents: [], checkpoints: [], runtimeRequests: [], turnItems: [], visibleTurnItems: [],
    messages: [{ id: "ask", threadId: "main", role: "user", createdBy: "user", text: "Hi", attachments: [], createdAt: at }] };
  const skill = (name, enabled, ...providers) => ({ name, description: name, providers, settingsEnabled: true, enabled });
  const calls = [];
  const host = { ready: true, environmentId: "laptop", name: "Laptop", generation: 1, url: "http://127.0.0.1:1",
    projects: [], controller: new AbortController(), pools: null, threads: new Map([["main", { id: "main", title: "Main" }]]),
    config: { settings: {}, environment: { capabilities: {} }, providers: [{ instanceId: "claude", driver: "claudeAgent",
      skills: [], workspaceSnapshots: [{ skills: [{ name: "internal", userInvocable: false }] }] }] },
    client: { rpc: async (method, input) => { calls.push([method, input]); return { mcpServers: [], skills: [
      skill("review", true, "claude", "codex"), skill("off", false, "claude"), skill("other", true, "codex"), skill("internal", true, "claude"),
    ] }; } } };
  const shown = Promise.withResolvers();
  const app = workspace({ hosts: new Map([["laptop", host]]),
    emit(type, { update }) { if (type === "view" && update.state?.messages.length) shown.resolve(); },
    followThread(_, threadId, focus, update) {
      setTimeout(() => update(transcript(source, "laptop")));
      return { threadId, stop() {}, projection: () => source };
    } });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: "laptop", threadId: "main" });
  await shown.promise;
  assert.deepEqual(await app.call("view", "skills", {}), [{ name: "review", description: "review" }]);
  assert.deepEqual(calls, [["tools.list", { threadId: "main" }]]);
});

// Catches Enter picking a skill for someone typing a shell variable, and a name the message could not carry.
test("a dollar offers only skills whose name starts like the query", () => {
  const items = [{ command: "compact" }, ...mergeSkills([{ name: "code-review", purpose: "Library" }, { name: "Two words" }],
    [{ name: "code-review", description: "Provider" }, { name: "pdf:fill" }]).map(s => ({ skill: true, command: s.name, description: s.description }))];
  const keys = (kind, query) => searchComposerItems(items, { kind, query }).map(item => item.key);
  assert.deepEqual(keys("$", ""), ["$code-review", "$pdf:fill"]);
  assert.deepEqual(keys("$", "rev"), ["$code-review"]);
  assert.deepEqual(keys("$", "ode"), []);
  assert.deepEqual(keys("/", "co"), ["/compact", "$code-review"]);
  assert.equal(items[1].description, "Library");
});
