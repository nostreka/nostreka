// SPDX-License-Identifier: MPL-2.0
const constraints = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };

// Device IDs differ between pages, so a preferred microphone is known by its name. Names are readable only while
// one is open.
async function open(label) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
  if (!label || stream.getAudioTracks()[0].label === label) return stream;
  const wanted = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === "audioinput" && d.label === label);
  if (!wanted) return stream;
  stream.getTracks().forEach(track => track.stop());
  return navigator.mediaDevices.getUserMedia({ audio: { ...constraints, deviceId: { exact: wanted.deviceId } } });
}

/** Records until `stop`, which gives 16 kHz mono 16-bit samples. `cancel` drops the recording. Both let go of the microphone. */
export async function record(label, signal, lost) {
  const stream = await open(label);
  const release = () => stream.getTracks().forEach(track => track.stop());
  if (signal.aborted) {
    release();
    throw signal.reason;
  }
  const recorder = new MediaRecorder(stream), parts = [];
  recorder.addEventListener("dataavailable", event => parts.push(event.data));
  const ended = new Promise(resolve => recorder.addEventListener("stop", resolve, { once: true }));
  // An unplugged microphone ends the recording, and what was said until then still counts.
  stream.getAudioTracks()[0].addEventListener("ended", lost, { once: true });
  recorder.start(1000);
  signal.addEventListener("abort", () => {
    if (recorder.state !== "inactive") recorder.stop();
    release();
  }, { once: true });
  return async () => {
    if (recorder.state !== "inactive") recorder.stop();
    await ended;
    release();
    const bytes = await new Blob(parts, { type: recorder.mimeType }).arrayBuffer();
    // Decoding also converts to the context's rate.
    const audio = await new OfflineAudioContext(1, 1, 16_000).decodeAudioData(bytes);
    const samples = new Int16Array(audio.length);
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    for (let i = 0; i < samples.length; i++) {
      const value = channels.reduce((sum, channel) => sum + channel[i], 0) / channels.length;
      samples[i] = Math.max(-1, Math.min(1, value)) * 32767;
    }
    return samples;
  };
}
