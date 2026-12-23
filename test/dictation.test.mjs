// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { hostDictation, localModel, maxRecording } from "../build/seszat/shared/dictation.mjs";
import { remote, serveRemote } from "../build/seszat/shared/remote.mjs";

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
  assert.deepEqual(calls, [["POST", "/api/voice/cloud/openai/transcribe", true], ["POST", "/api/voice/cloud/xai/transcribe", true]]);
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
