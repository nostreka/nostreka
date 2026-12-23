// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { answerCard, cardChoices } from "../build/seszat/client/cards.mjs";
import { providerManager } from "../build/seszat/shared/providers.mjs";
import { transcript } from "../build/seszat/client/transcript.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

// A conversation can decline or use a link, but only the narrow management operation can make one.
test("link cards separate Fleet, ordinary answers and a new manual link", async () => {
  const ordinary = [], manual = [];
  const host = { client: { async rpc(method, { answer }) {
    assert.equal(method, "peerLinks.answerRequest");
    ordinary.push(answer.type);
  } } };
  const { request } = providerManager({}, undefined, { answerLink: input => manual.push(input.answer.type) });
  const other = { environmentId: "other-host", name: "Other", ready: true, routeId: "route" };
  const hosts = new Map([[other.environmentId, other]]);
  const card = cardChoices({ id: "card", kind: "link" }, [{ environmentId: "linked" }], hosts, host);
  const respond = params => answerCard(card, "thread", params, hosts, host,
    (_, input) => request("peerLinks.answerRequest", input));
  await respond({ dismiss: true });
  await respond({ environmentId: "linked" });
  assert.equal(card.machines[1].fleet, true);
  assert.equal(card.machines[1].peerStatus, "update");
  await assert.rejects(respond({ environmentId: other.environmentId }), { status: 409 });
  await respond({ url: "https://test.example.org", access: "auto", pairingCode: "example" });
  for (const answer of [{ type: "decline" }, { type: "use-existing", environmentId: "linked" }, { type: "unknown" }]) {
    await assert.rejects(request("peerLinks.answerRequest", { threadId: "thread", turnItemId: "card", answer }));
  }
  assert.deepEqual(ordinary, ["decline", "use-existing"]);
  assert.deepEqual(manual, ["link"]);
  host.client.rpc = async () => { throw { _tag: "EnvironmentAuthorizationError" }; };
  await assert.rejects(respond({ dismiss: true }), { status: 426 });
});

// Catches an agent that looks busy while it waits for a secret, a secret sent anywhere but its own card,
// and an ignored link card that returns on every visit.
test("a secret card waits for the person and an ignored link card does not", async t => {
  const at = "2026-01-01T00:00:00.000Z";
  const item = { threadId: "main", startedAt: at, updatedAt: at, status: "waiting" };
  const items = [
    { ...item, id: "card", type: "secret_request", secretStatus: "pending", label: "API token", reason: "DNS" },
    { ...item, id: "old", type: "secret_request", secretStatus: "saved", label: "Used", reason: "" },
    { ...item, id: "ignored", type: "link_request", linkStatus: "pending", reason: "" },
  ];
  const projection = {
    thread: { id: "main", title: "Main", modelSelection: { instanceId: "codex", model: "test" } },
    runs: [], subagents: [], checkpoints: [], runtimeRequests: [], turnItems: items,
    messages: [{ id: "next", threadId: "main", role: "user", createdBy: "user", text: "Dalej", attachments: [],
      createdAt: "2026-01-01T00:01:00.000Z" }],
    visibleTurnItems: items.map(row => ({ item: row, sourceThreadId: "main", sourceItemId: row.id, visibility: "local" })),
  };
  const calls = [];
  const host = { ready: true, environmentId: "laptop", name: "Laptop", generation: 1, url: "http://127.0.0.1:1",
    projects: [], controller: new AbortController(), pools: null,
    config: { settings: {}, providers: [], environment: { capabilities: {} } },
    threads: new Map([["main", { id: "main", title: "Main" }]]),
    client: { rpc: async (method, input) => { calls.push([method, input]); } } };
  const shown = Promise.withResolvers();
  const app = workspace({ hosts: new Map([["laptop", host]]),
    emit(type, { update }) { if (type === "view" && update.state?.requests.length) shown.resolve(update.state.requests); },
    followThread(_, threadId, focus, update) {
      setTimeout(() => update(transcript(projection, "laptop")));
      return { threadId, stop() {}, projection: () => projection };
    } });
  t.after(() => app.dispose());
  await app.open({ id: "view", environmentId: "laptop", threadId: "main" });
  assert.deepEqual((await shown.promise).map(row => [row.id, row.kind, row.prompt]), [["card", "secret", "API token"]]);
  await app.call("view", "respond", { threadId: "main", requestId: "card", values: { "": "example" } });
  assert.deepEqual(calls, [
    ["secrets.answerRequest", { threadId: "main", turnItemId: "card", answer: { type: "save", secret: "example" } }],
  ]);
});
