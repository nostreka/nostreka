// SPDX-License-Identifier: MPL-2.0
// Runs a real Chromium `RTCPeerConnection` via `playwright-core` for the
// ignored `rust_answerer_interops_with_chromium_offerer` test.
// Usage: node direct-chromium.mjs <playwright-dir> <chromium-binary>
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { join } from "node:path";

const root = process.argv[2];
const executablePath = process.argv[3];
const require = createRequire(join(root, "package.json"));
const { chromium } = require("playwright-core");

const out = value => process.stdout.write(JSON.stringify(value) + "\n");

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
});
const context = await browser.newContext();
const page = await context.newPage();

await page.exposeFunction("__hostOut", msg => out(msg));
await page.setContent("<!doctype html><html><body></body></html>");
await page.evaluate(() => {
  const b64 = bytes => {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  };
  const fromB64 = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));

  let pc, dc;
  window.__start = async () => {
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.onconnectionstatechange = () => {
      if (["closed", "failed", "disconnected"].includes(pc.connectionState)) {
        window.__hostOut({ op: "down", state: pc.connectionState });
      }
    };
    dc = pc.createDataChannel("nostreka", { negotiated: true, id: 0 });
    dc.binaryType = "arraybuffer";
    dc.onopen = () => window.__hostOut({ op: "up" });
    dc.onerror = () => window.__hostOut({ op: "down", state: "dc-error" });
    dc.onclose = () => window.__hostOut({ op: "down", state: "dc-close" });
    dc.onmessage = ev => window.__hostOut({ op: "receive", bytes: b64(new Uint8Array(ev.data)) });

    await pc.setLocalDescription(await pc.createOffer());
    if (pc.iceGatheringState !== "complete") {
      await new Promise(resolve => {
        const t = setTimeout(resolve, 4000);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") { clearTimeout(t); resolve(); }
        };
      });
    }
    const { type, sdp } = pc.localDescription;
    window.__hostOut({ op: "signal", message: { id: "chromium-attempt-1", description: { type, sdp } } });
  };
  window.__answer = async msg => { await pc.setRemoteDescription(msg.description); };
  window.__send = bytesB64 => { dc.send(fromB64(bytesB64).buffer); return true; };
  window.__close = () => { pc?.close(); };
});

out({ op: "ready" });

for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  if (cmd.op === "start") {
    await page.evaluate(() => window.__start());
  } else if (cmd.op === "description") {
    await page.evaluate(msg => window.__answer(msg), cmd.message);
  } else if (cmd.op === "send") {
    const ok = await page.evaluate(b => window.__send(b), cmd.bytes);
    out({ op: "sent", ok });
  } else if (cmd.op === "close") {
    await page.evaluate(() => window.__close());
    await browser.close();
    process.exit(0);
  }
}
