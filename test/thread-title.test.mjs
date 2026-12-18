// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { send } from "../build/seszat/shared/seszat.mjs";

function setup() {
  const provider = { instanceId: "codex", driver: "codex", enabled: true, installed: true,
    status: "ready", auth: { status: "authenticated" }, models: [{ slug: "example" }],
    supportedRuntimeModes: ["auto", "full-access"] };
  const config = { settings: { defaultRuntimeMode: "auto", providerInstances: { codex: provider } }, providers: [provider] };
  const host = { config, environmentId: "host", ready: true,
    client: { getConfig: async () => config, threads: { create: input => input } } };
  const ref = { environmentId: "host", threadId: "thread" };
  const modelSelection = { instanceId: "codex", model: "example" };
  return { host, ref, modelSelection };
}

// Catches send() seeding new thread titles without generateTitle so server-side title generation never runs.
test("new threads request title generation unless the caller sets an explicit title", async () => {
  const { host, ref, modelSelection } = setup();
  const auto = await send(host, ref, { text: "First line of prompt\nSecond line" }, { create: true, modelSelection });
  assert.equal(auto.title, "First line of prompt");
  assert.equal(auto.generateTitle, true);

  const explicit = await send(host, ref, { text: "Hello Tet" }, { create: true, title: "Tet", modelSelection });
  assert.equal(explicit.title, "Tet");
  assert.equal(explicit.generateTitle, undefined);
});
