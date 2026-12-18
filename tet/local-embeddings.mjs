// SPDX-License-Identifier: MPL-2.0
import { hash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { Tokenizer } from "@huggingface/tokenizers";
import { InferenceSession, Tensor } from "onnxruntime-node";

const revision = "761b726dd34fb83930e26aab4e9ac3899aa1fa78";
const directory = join(workerData, "multilingual-e5-small", revision);
await mkdir(directory, { recursive: true });
async function asset(name, digest) {
  const path = join(directory, name.split("/").at(-1));
  const cached = await readFile(path).catch(() => null);
  if (cached && hash("sha256", cached) === digest) return cached;
  const url = `https://huggingface.co/Xenova/multilingual-e5-small/resolve/${revision}/${name}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error("Model download failed.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash("sha256", bytes) !== digest) throw new Error("Model checksum failed.");
  await writeFile(path + ".partial", bytes);
  await rename(path + ".partial", path);
  return bytes;
}

const tokenizer = new Tokenizer(
  JSON.parse(await asset("tokenizer.json", "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39")),
  JSON.parse(await asset("tokenizer_config.json", "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b")));
const session = await InferenceSession.create(
  await asset("onnx/model_quantized.onnx", "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193"),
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
    return vector.map(value => value / norm);
  });
}

parentPort.on("message", async ({ texts, id }) => {
  parentPort.postMessage({ id, vectors: await embed(texts) });
});
