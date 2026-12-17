// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { remote, serveRemote } from "../build/seszat/shared/remote.mjs";
import { createContactReader } from "../build/seszat/tet/contact.mjs";
import { workspace } from "../build/seszat/client/workspace.mjs";

// A contact-only device can answer one live question, but cannot resolve an approval or a replaced prompt.
test("contact answers keep the original question and attachment binding across the relay", async () => {
  const threadId = "contact", questionId = "choice", requestId = "pending";
  const ref = { source: "seszat", environmentId: "home", threadId };
  const space = { id: "personal" };
  const lib = { spaceOf: () => space.id, spaces: () => [space] };
  const request = { id: requestId, kind: "user_input", status: "pending", responseCapability: { type: "message" } };
  const projection = {
    thread: { id: threadId, title: "Tet", modelSelection: { model: "test" } }, runs: [], messages: [], visibleTurnItems: [],
    runtimeRequests: [request, { ...request, id: "approval", kind: "command", responseCapability: { type: "live" } }],
    turnItems: [
      { threadId, type: "user_input_request", requestId, questions: [{ id: questionId,
        question: "Który kolor?", options: [{ label: "Niebieski" }, { label: "Zielony" }] }] },
      { threadId, type: "approval_request", requestId: "approval", requestKind: "command" },
    ],
  };
  const replies = [], bytes = [];
  const gate = Promise.withResolvers(), uploading = Promise.withResolvers();
  const url = "https://synthetic.invalid";
  const home = { environmentId: "home", ready: true, url,
    async fetch(_, init) {
      uploading.resolve();
      bytes.push(await new Response(init.body).text());
      await gate.promise;
      return new Response(null, { status: 204 });
    },
    client: { httpBaseUrl: url,
      rpc: async () => ({ attachmentId: "pending-test", relativeUrl: "/api/attachments/upload/a.b" }),
      threads: {
        async *subscribe() { yield { state: { projection } }; },
        getSnapshot: async () => ({ projection }),
        dismissUserInput(id, requestId) { replies.push({ id, requestId }); request.status = "resolved"; },
        respondToRequest(id, response) { replies.push({ id, response }); request.status = "resolved"; },
      } },
  };
  const read = createContactReader({ home, lib, conversation: { contact: () => ref } });
  const a = { binary: true, async send(data) { b.onmessage(data); } };
  const b = { binary: true, async send(data) { a.onmessage(data); }, sendBinary: (id, data) => a.onbinary(id, data) };
  serveRemote(a, { tet: { owner: "owner", homeEnvironmentId: "home", async request({ method, params }, signal) {
    try { return { status: 200, data: { value: await read(method, space, params, signal) } }; }
    catch (error) { return { status: error.status ?? 500, data: {} }; }
  } } });
  const { tet } = await remote(b);
  const signal = AbortSignal.timeout(5000);
  const call = (params, method = "respondTet") => tet.request({ method, spaceId: space.id, params }, signal);
  projection.thread.applicationAgent = { agentId: "tet" };
  const run = { id: "reply", threadId, status: "running" };
  projection.runs.push(run);
  projection.turnItems.push({ threadId, runId: run.id, type: "web_search", status: "running" });
  assert.equal((await call({}, "contact")).data.value.activity, "web_search");
  run.status = "completed";
  const { requests, activity } = (await call({}, "contact")).data.value;
  assert.equal(activity, undefined);
  assert.deepEqual(requests.map(r => [r.id, r.dismissible]), [[requestId, true]]);
  const label = requests[0].questions[0].options[0].label;
  const params = { requestId, targetThreadId: threadId, answers: { choice: label } };
  assert.equal((await call({ ...params, targetThreadId: "other" })).status, 409);
  assert.equal((await call({ ...params, requestId: "approval" })).status, 409);
  assert.equal((await call({ ...params, decision: "accept" })).status, 403);
  assert.equal((await call({}, "getGuidance")).status, 403);
  const file = { name: "answer.txt", mime: "text/plain", base64: Buffer.from("blue").toString("base64") };
  const submit = () => call({ ...params, files: [file], questionIds: [questionId] });
  const first = submit();
  await uploading.promise;
  assert.equal((await call(params)).status, 409);
  request.status = "resolved";
  gate.resolve();
  assert.equal((await first).status, 409);
  assert.equal(replies.length, 0);
  request.status = "pending";
  assert.equal((await submit()).status, 200);
  assert.equal((await call(params)).status, 409);
  assert.deepEqual(bytes, ["blue", "blue"]);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, threadId);
  assert.deepEqual(replies[0].response.answers, { choice: "Niebieski" });
  assert.equal(replies[0].response.attachmentsByQuestionId.choice[0].id, "pending-test");
  request.status = "pending";
  const dismiss = { requestId, targetThreadId: threadId, dismiss: true };
  request.responseCapability.type = "live";
  assert.equal((await call(dismiss)).status, 409);
  request.responseCapability.type = "message";
  assert.equal((await call(dismiss)).status, 200);
  assert.deepEqual(replies[1], { id: threadId, requestId });
});

// A dropped work read must not leave the contact waiting forever for an unrelated chat update.
test("an unchanged Tet conversation retries missing job metadata until the view closes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  const catalog = { owner: "owner", homeEnvironmentId: "home", available: true, tetQuestions: true,
    contacts: [{ spaceId: "personal", ref }], spaces: [{ id: "personal" }], assignments: [] };
  let calls = 0, state;
  const worker = { environmentId: "work", ready: true, threads: new Map() };
  const app = workspace({ native: true, hosts: new Map([["work", worker]]), emit(type, data) { if (type === "view") state = data.update.state; } });
  t.after(() => app.dispose());
  app.setHome({ contactOnly: true, async request({ method, params }) {
    const ok = value => ({ status: 200, data: { value } });
    if (method === "catalog") return ok(catalog);
    if (method === "panel") return ok({ notifications: [] });
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "contact" && !params.after) return ok({ version: "one", ref, requests: [],
      messages: [{ ref, eventId: "result", files: [] }] });
    if (method === "contactWork" && params.eventIds.length) {
      if (++calls !== 2) return { status: 503, data: {} };
      return ok({ requests: [{ id: "color" }], activeJob: "Report", jobThreads: [{ environmentId: "work", threadId: "job" }], files: [{ eventId: "result", id: "job-1" }] });
    }
    return new Promise(() => {});
  } });
  const open = async () => {
    await app.open({ id: "v", mode: "tet", environmentId: "home" });
    await new Promise(setImmediate);
  };
  await open();
  assert.equal(calls, 1);
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(state.requests[0].id, "color");
  assert.equal(state.activeJob, "Report");
  assert.equal(state.messages[0].files[0].id, "job-1");
  // A page revealed after the contact loads must follow its own host grant.
  const row = { id: "job", tabs: [{ kind: "preview", tabId: "page" }, { kind: "device" }] };
  worker.threads.set("job", row);
  app.changed(worker, [row]);
  assert.deepEqual(state.threadTabs, [{ kind: "preview", tabId: "page", job: { environmentId: "work", threadId: "job" } }]);
  worker.denied = true;
  app.changed(worker);
  assert.equal(state.threadTabs, undefined);
  await open();
  app.close("v");
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(calls, 3);
});
