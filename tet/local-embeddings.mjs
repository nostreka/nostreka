// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, rm, open } from "node:fs/promises";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { Tokenizer } from "@huggingface/tokenizers";
import { InferenceSession, Tensor } from "onnxruntime-node";

// A query waits for at most the batch already running. Requests also wait for the model to load.
const queue = [];
let running = true;
parentPort.on("message", request => {
  // ONNX calls block this thread, so none is running here. This also stops a model download.
  if (request === "close") process.exit();
  if (request.query) queue.unshift(request);
  else queue.push(request);
  if (!running) drain();
});

const revision = "761b726dd34fb83930e26aab4e9ac3899aa1fa78";
const directory = join(workerData, "multilingual-e5-small", revision);
await mkdir(directory, { recursive: true });
async function asset(name, size, digest) {
  const path = join(directory, name.split("/").at(-1));
  async function verify(stream, file) {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > size) return false;
      hash.update(chunk);
      if (file) await file.writeFile(chunk);
    }
    return bytes === size && hash.digest("hex") === digest;
  }
  if (await verify(createReadStream(path)).catch(() => false)) return path;
  const url = `https://huggingface.co/Xenova/multilingual-e5-small/resolve/${revision}/${name}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error("Model download failed.");
  const partial = `${path}.${randomUUID()}.partial`;
  try {
    const file = await open(partial, "wx");
    try {
      if (!await verify(response.body, file)) throw new Error("Model checksum failed.");
    } finally { await file.close(); }
    await rename(partial, path);
  } finally { await rm(partial, { force: true }); }
  return path;
}

const tokenizer = new Tokenizer(
  JSON.parse(await readFile(await asset("tokenizer.json", 17082730, "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"))),
  JSON.parse(await readFile(await asset("tokenizer_config.json", 443, "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b"))));
const session = await InferenceSession.create(
  await asset("onnx/model_quantized.onnx", 118308185, "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193"),
  { intraOpNumThreads: 4, enableCpuMemArena: false });

// Symmetric retrieval uses the same prefix on both sides. Normalize the masked sum
// directly, since dividing by the token count does not change its direction.
async function embed(texts) {
  const tokens = texts.map(text => {
    const { ids } = tokenizer.encode("query: " + text);
    if (ids.length > 512) ids.splice(511, ids.length - 512);
    return ids;
  });
  const width = Math.max(...tokens.map(ids => ids.length));
  const tensor = () => new Tensor("int64", new BigInt64Array(texts.length * width), [texts.length, width]);
  const input_ids = tensor(), attention_mask = tensor();
  input_ids.data.fill(1n);
  for (const [i, ids] of tokens.entries()) {
    input_ids.data.set(ids.map(BigInt), i * width);
    attention_mask.data.fill(1n, i * width, i * width + ids.length);
  }
  const { last_hidden_state: { data } } = await session.run({ input_ids, attention_mask, token_type_ids: tensor() });
  return tokens.map((ids, i) => {
    const vector = new Float32Array(384);
    let offset = i * width * vector.length;
    for (let j = 0; j < ids.length; ++j) {
      for (let k = 0; k < vector.length; ++k) vector[k] += data[offset++];
    }
    const norm = Math.hypot(...vector);
    for (let k = 0; k < vector.length; ++k) vector[k] /= norm;
    return vector;
  });
}

async function drain() {
  running = true;
  while (queue.length) {
    const { id, texts } = queue.shift();
    try { parentPort.postMessage({ id, vectors: await embed(texts) }); }
    catch { parentPort.postMessage({ id, error: "Local embedding failed." }); }
  }
  running = false;
}
await drain();
