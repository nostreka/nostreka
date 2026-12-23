// SPDX-License-Identifier: MPL-2.0
// Dictation on one computer, always with the engine its owner chose. A client sends a recording and never
// names a service, so an outdated page cannot send someone's voice anywhere else.
import { DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@seszat/contracts";
import { endpoint, fail } from "./seszat.mjs";

// Five minutes of 16 kHz mono 16-bit samples.
export const maxRecording = 5 * 60 * 32_000;
const reasons = new Set(["missing-key", "key-changed", "unreadable-key", "rejected-key", "rate-limit", "model-unavailable"]);

// The first one that knows the language. The engine's catalogue says which languages each has.
const localModels = ["handy-computer/cohere-transcribe-2.0-nano-gguf", "handy-computer/parakeet-ultra-gguf",
  "handy-computer/whisper-large-v3-turbo-gguf"];
export function localModel(models, language) {
  const offered = localModels.map(id => models.find(m => m.id === id)).filter(Boolean);
  return offered.find(m => language === "auto" || m.languages.includes(language)) ?? offered.at(-1);
}

export function voice(host) {
  return (path, { method = "GET", body, type, signal } = {}) =>
    fetch(endpoint(host.url, host.local) + "/api/voice/" + path, { method, body, redirect: "error", signal,
      headers: { Authorization: "Bearer " + host.auth.token, ...(type && { "content-type": type }) } });
}

// Only for a session of the computer's owner. Someone else's recording would be billed to the owner
// and reach a company that person never chose.
export function hostDictation(host, client) {
  const call = voice(host);
  async function choice(signal) {
    const { settings, environment } = await client.rpc("server.getConfig", {}, signal);
    if (!environment.capabilities.dictationChoice) fail(403, "Dictation is unavailable on this computer.");
    return settings;
  }
  async function read(path, signal) {
    const response = await call(path, { signal });
    if (!response.ok) fail(503, "Dictation is unavailable.");
    return response.json();
  }
  return {
    async state(signal) {
      const { dictationEngine: engine } = await choice(signal);
      if (!engine) return { engine: null, ready: false };
      if (engine !== "local") return { engine, ready: (await read("cloud/keys", signal))[engine] === true };
      // Not "status": its first answer waits for a check of the graphics cards, up to ten seconds on a busy computer.
      const { models } = await read("models", signal);
      if (models.some(m => m.active)) {
        // Load it while the person is still speaking.
        call("models/prepare", { method: "POST", signal: AbortSignal.timeout(60_000) }).then(r => r.body?.cancel()).catch(() => {});
        return { engine, ready: true };
      }
      const model = models.find(m => m.downloaded !== undefined);
      return { engine, ready: false, ...(model && { downloaded: model.downloaded, size: model.size }) };
    },
    // Returns { text } or { problem }, never the service's own error text.
    async transcribe(samples, signal) {
      if (!samples.length || samples.length % 2 || samples.length > maxRecording) fail(400, "Invalid recording.");
      const { dictationEngine: engine, dictationLanguage: speechLanguage } = await choice(signal);
      if (!engine) return { problem: "setup" };
      const options = Buffer.from(JSON.stringify({ ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage }));
      const head = Buffer.alloc(4);
      head.writeUInt32LE(options.length + 0x8000_0000); // The top bit marks 16-bit samples.
      const path = engine === "local" ? "transcribe" : "cloud/" + engine + "/transcribe" +
        (engine === "openrouter" ? "?model=" + encodeURIComponent(DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL) : "");
      const response = await call(path, { method: "POST", type: "application/octet-stream", signal,
        body: Buffer.concat([head, options, samples]) });
      const value = await response.json().catch(() => ({}));
      if (response.ok && typeof value.text === "string") return { text: value.text };
      return { problem: reasons.has(value.reason) ? value.reason : value.reason === "speech_busy" ? "busy" : "failed" };
    },
  };
}
