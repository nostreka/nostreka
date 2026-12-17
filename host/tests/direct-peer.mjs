// SPDX-License-Identifier: MPL-2.0
// Runs `directPath` from `shared/transport.mjs` with `werift` for the ignored
// `direct_interop` test. Line-delimited JSON on stdio carries signals and frames.
// Usage: node direct-peer.mjs <offerer|answerer> <path-to-werift-node_modules-dir>
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { join } from "node:path";

const role = process.argv[2];
const weriftRoot = process.argv[3];
const require = createRequire(join(weriftRoot, "package.json"));
const { RTCPeerConnection } = require("werift");
const { directPath } = await import(new URL("../../shared/transport.mjs", import.meta.url));

const out = value => process.stdout.write(JSON.stringify(value) + "\n");
const b64 = bytes => Buffer.from(bytes).toString("base64");

const route = { side: role === "offerer" ? "device" : "host", stun: null };
const path = directPath(route, RTCPeerConnection, {
  signal: message => out({ op: "signal", message }),
  receive: data => {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    out({ op: "receive", bytes: b64(bytes) });
  },
  up: () => out({ op: "up" }),
  down: () => out({ op: "down" }),
});

out({ op: "ready" });

for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  switch (cmd.op) {
    case "start": path.start(); break;
    case "description": path.description(cmd.message); break;
    case "send": {
      const buf = Buffer.from(cmd.bytes, "base64");
      const ok = path.send(new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
      out({ op: "sent", ok });
      break;
    }
    case "burst": {
      const size = cmd.size;
      const count = cmd.count;
      let ok = true;
      for (let i = 0; i < count; i++) {
        const msg = new Uint8Array(size);
        msg[0] = i & 0xff;
        msg[1] = (i >> 8) & 0xff;
        msg[size - 1] = (i ^ 0x5a) & 0xff;
        if (!path.send(msg)) { ok = false; break; }
      }
      out({ op: "burstSent", ok });
      break;
    }
    case "drop": path.drop(); break;
    case "close": path.close(); process.exit(0);
  }
}
