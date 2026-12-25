// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { workspace } from "../build/seszat/client/workspace.mjs";
import { hostDictation, localModel, maxRecording } from "../build/seszat/shared/dictation.mjs";
import { remote, serveRemote } from "../build/seszat/shared/remote.mjs";
import { dictationHosts } from "../web/page/exchange.js";

function pair() {
  const ends = [0, 1].map(() => ({ active: true, binary: true }));
  ends.forEach((end, i) => {
    const other = ends[1 - i];
    end.send = async message => { queueMicrotask(() => other.onmessage?.(structuredClone(message))); };
    end.sendBinary = async (id, bytes) => { await other.onbinary?.(id, new Uint8Array(bytes)); };
    end.close = () => {};
  });
  return ends;
}

// Catches a recording sent to a service the owner didn't choose, one accepted from another person, and a service's
// error text, which can quote the key, reaching a client.
test("a recording goes only to the engine the computer's owner chose, and only from the owner", async t => {
  const calls = [], secret = "sk-private";
  const engine = createServer(async (request, response) => {
    let size = 0;
    for await (const chunk of request) size += chunk.length;
    calls.push([request.method, request.url, size > 6]);
    const refused = request.url.includes("/cloud/xai/");
    response.writeHead(refused ? 422 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(refused ? { reason: "rejected-key", message: secret } : { text: "Hello" }));
  }).listen(0, "127.0.0.1");
  await once(engine, "listening");
  t.after(() => engine.close());
  const settings = { dictationEngine: "openai", dictationLanguage: "pl" };
  const client = { rpc: async () => ({ settings, environment: { capabilities: { dictationChoice: true } } }) };
  const host = { url: "http://127.0.0.1:" + engine.address().port, environmentId: "laptop", name: "Laptop",
    auth: { type: "bearer", token: "token" }, environmentOwnerSubject: "owner" };
  async function connect(subject) {
    const [near, far] = pair();
    serveRemote(near, { host: { ...host, person: { subject, expiresAt: "2099-01-01" } }, client, current: () => true });
    return [(await remote(far)).host.dictation, far];
  }
  const signal = AbortSignal.timeout(5000), samples = Buffer.alloc(100_000);
  const [dictation] = await connect("owner");
  assert.deepEqual(await dictation.transcribe(samples, signal), { text: "Hello" });
  settings.dictationEngine = "xai";
  assert.deepEqual(await dictation.transcribe(samples, signal), { problem: "rejected-key" });
  settings.dictationEngine = null;
  assert.deepEqual(await dictation.transcribe(samples, signal), { problem: "setup" });
  await assert.rejects(dictation.transcribe(Buffer.alloc(maxRecording + 2), signal));
  await assert.rejects(hostDictation(host, client).transcribe(Buffer.alloc(3), signal));
  settings.dictationEngine = "openai";
  const [offered, channel] = await connect("guest");
  assert.equal(offered, undefined);
  const reply = new Promise(resolve => { channel.onmessage = resolve; });
  await channel.send({ id: 9, transcribe: { size: 4 } });
  assert.deepEqual(await reply, { id: 9, error: true });
  assert.deepEqual(calls.filter(([, url]) => url.startsWith("/api/voice/")), [["POST", "/api/voice/cloud/openai/transcribe", true], ["POST", "/api/voice/cloud/xai/transcribe", true]]);
});

// Catches the first dictation after a download failing as "unreachable" while the engine still looks for graphics cards.
test("the local model's state doesn't wait for the engine to check the graphics cards", async t => {
  let model = { id: "local", size: 10, active: false, downloaded: 4 };
  const engine = createServer((request, response) => {
    if (request.url === "/api/voice/status") return;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/api/voice/models" ? { models: [{ id: "other", size: 5, active: false }, model] } : {}));
  }).listen(0, "127.0.0.1");
  await once(engine, "listening");
  t.after(() => { engine.closeAllConnections(); engine.close(); });
  const dictation = hostDictation({ url: "http://127.0.0.1:" + engine.address().port, auth: { token: "token" } }, { rpc: async () =>
    ({ settings: { dictationEngine: "local" }, environment: { capabilities: { dictationChoice: true } } }) });
  assert.deepEqual(await dictation.state(AbortSignal.timeout(5000)), { engine: "local", ready: false, downloaded: 4, size: 10 });
  model = { id: "local", size: 10, active: true };
  assert.deepEqual(await dictation.state(AbortSignal.timeout(5000)), { engine: "local", ready: true });
});

// Catches a person being offered a download that cannot recognize their language.
test("the local model knows the person's language", () => {
  const [nano, parakeet, whisper] = [["cohere-transcribe-2.0-nano", "en", "pl"], ["parakeet-ultra", "en", "pl", "cs"],
    ["whisper-large-v3-turbo", "en", "th"]].map(([name, ...languages]) => ({ id: "handy-computer/" + name + "-gguf", languages }));
  const models = [{ id: "other", languages: ["cs"] }, whisper, parakeet, nano];
  assert.deepEqual(["auto", "pl", "cs", "th"].map(language => localModel(models, language)), [nano, nano, parakeet, whisper]);
});

// Catches Tet using a computer that is shared, offline or not set up, jumping between computers, and a recording that
// goes to a computer the person was not told about.
test("another of the person's computers transcribes for a home that only runs Tet", async t => {
  const heard = [];
  const engines = { desk: "openai", laptop: "local", server: "xai" };
  const computer = (id, fields) => ({ environmentId: id, name: id, ready: true, dictates: true, routeId: "route-" + id, threads: new Map(), projects: [],
    dictation: { state: async () => ({ engine: engines[id], ready: !!engines[id] }),
      transcribe: async samples => { heard.push([id, samples.length]); return { text: "Hello" }; } }, ...fields });
  const hosts = new Map([computer("shared", { dictates: false }), computer("asleep", { suspended: true }),
    computer("server"), computer("laptop"), computer("desk", { routeId: undefined })].map(host => [host.environmentId, host]));
  let state;
  const app = workspace({ hosts, native() {}, emit(type, data) { if (type === "view") state = data.update.state ?? state; } });
  t.after(() => app.dispose());
  app.setHome({ remote: true, async request({ method, params }) {
    const ok = value => ({ status: 200, data: { value } }), ref = { source: "seszat", environmentId: "home", threadId: "tet" };
    if (method === "catalog") return ok({ owner: "owner", homeEnvironmentId: "home", tetOnly: true, available: true,
      contact: ref, spaces: [{ id: "personal" }], assignments: [] });
    if (method === "panel") return ok({ notifications: [] });
    if (method === "history") return ok({ messages: [], live: ref });
    if (method === "contact" && !params.after) return ok({ version: "one", ref, requests: [], messages: [] });
    return new Promise(() => {});
  } });
  await app.open({ id: "tet", mode: "tet", environmentId: "home" });
  await new Promise(setImmediate);
  const ask = () => app.call("tet", "dictation", {});
  const file = { name: "dictation.pcm", mime: "application/octet-stream", base64: Buffer.alloc(8).toString("base64") };
  const dictate = () => app.call("tet", "dictate", { files: [file] });
  assert.equal(state.dictation, true);
  assert.deepEqual(await ask(), { engine: "openai", ready: true, environmentId: "desk", computer: "desk" });
  assert.deepEqual(await dictate(), { text: "Hello" });
  engines.desk = null;
  assert.equal((await ask()).computer, "server");
  // The laptop comes first in the list now, but the server still works.
  const server = hosts.get("server");
  hosts.delete("server");
  hosts.set("server", server);
  assert.equal((await ask()).computer, "server");
  server.dictates = false;
  app.changed(server, []);
  await assert.rejects(dictate(), { status: 503 });
  assert.equal((await ask()).computer, "laptop");
  assert.deepEqual(await dictate(), { text: "Hello" });
  for (const host of hosts.values()) host.dictates = false;
  app.changed(server, []);
  assert.equal(state.dictation, undefined);
  await assert.rejects(ask(), { status: 403 });
  assert.deepEqual(heard, [["desk", 8], ["laptop", 8]]);
  const nav = (id, row) => ({ request() {}, route: { host: "operator-" + id }, nav: { environments: [{ environmentId: id, name: id, ready: true, ...row }] } });
  const executors = [nav("shared"), nav("server", { dictation: true }), nav("off", { dictation: true, ready: false }), nav("laptop", { dictation: true })];
  assert.deepEqual(dictationHosts(executors).map(row => row.name), ["server", "laptop"]);
  assert.deepEqual(dictationHosts(executors, "laptop").map(row => row.name), ["laptop", "server"]);
});
