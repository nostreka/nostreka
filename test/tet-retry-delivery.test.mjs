// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { retryable, supportsRetry } from "../shared/file-ref.mjs";
import { canRetryJob, retryJobDelivery } from "../build/seszat/tet/retry-delivery.mjs";

const ref = { source: "seszat", environmentId: "home", threadId: "tet", messageId: "matter/one/old", fileId: "job-a" };
const operationId = "delivery-a";
const thread = { environmentId: "worker", threadId: "job" };
const matter = { spaceId: "work", thread, result: "matter/one/new", replies: [{ result: ref.messageId }] };
const file = { id: ref.fileId, delivery: { operationId, state: "failed", reason: "access" } };

test("Tet only offers retry for a failed operation on a capable computer", () => {
  for (const reason of ["conflict", "deleted", "cancelled", "reused", "damaged", "unsupported", "missing"])
    assert.equal(retryable({ delivery: { ...file.delivery, reason } }), false);
  for (const state of ["pending", "confirmed"]) assert.equal(retryable({ delivery: { operationId, state } }), false);
  assert.equal(retryable(file), true);
  assert.equal(retryable({ delivery: { ...file.delivery, reason: "refused" } }), true);
  const home = { environmentId: "home", ready: true, config: { environment: { capabilities: {} } } };
  assert.equal(supportsRetry(home), false);
  home.config.environment.capabilities.fileDeliveryRetryVersion = 1;
  assert.equal(supportsRetry(home), true);
  assert.equal(canRetryJob({ ...home, tetOnly: true }, null, ref), false);
  assert.equal(supportsRetry({ ...home, ready: false }), false);
});

test("a retry is bound to the visible reply, the exact file and its latest receipt", async () => {
  const calls = [], retried = [];
  const context = {
    home: { environmentId: "home" },
    work: { canRetryDelivery: id => id === "worker", call: async (...args) => { calls.push(args); return { ok: true }; } },
    conversation: {
      jobFiles: (id, [event]) => id === "tet" && event === ref.messageId ? [file, { id: "job-b" }] : [],
      retried: (...args) => retried.push(args),
    },
  };
  const retry = (input = {}, cards = [matter]) => retryJobDelivery(context, cards, { ref, operationId, ...input });
  await retry({}, [{ spaceId: "hidden" }]);
  await retry({ ref: { ...ref, fileId: "job-b" } });
  await retry({ operationId: "delivery-b" });
  await retry({}, [{ ...matter, thread: { ...thread, environmentId: "old" } }]);
  context.deliveries = { receipt: () => ({ delivery: { operationId, state: "confirmed" } }) };
  await retry();
  assert.deepEqual(calls, []);
  assert.deepEqual(retried, []);
  delete context.deliveries;
  assert.deepEqual(await retry(), { ok: true });
  assert.deepEqual(calls, [["worker", "retryFileDelivery", { space: "work", threadId: "job", operationId }, undefined]]);
  assert.deepEqual(retried, [[ref, operationId]]);
  context.home = { environmentId: "worker", ready: true, config: { environment: { capabilities: { fileDeliveryRetryVersion: 1 } } },
    client: { rpc: async (...args) => { calls.push(args); throw new Error("offline"); } } };
  await assert.rejects(retry(), /offline/);
  assert.deepEqual(calls[1], ["attachments.retryDelivery", { threadId: "job", operationId }, undefined]);
  assert.equal(retried.length, 1);
});
