// SPDX-License-Identifier: MPL-2.0
// One end of an encrypted channel, using the JavaScript implementation that
// browsers, the web client and Tet run: the device end by default, or a Tet
// home answering guidance requests with `host`. Line-delimited JSON on stdio
// stands in for the control socket and the relay.
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";

const { encryptedChannel } = await import(new URL("../../shared/channel.mjs", import.meta.url));
const route = JSON.parse(process.argv[2]);
const side = process.argv[3] ?? "device";
if (process.argv.includes("--legacy-hello")) {
  const stringify = JSON.stringify;
  let stripped = false;
  JSON.stringify = (value, ...rest) => {
    if (!stripped && value && typeof value === "object" && value.hello === side && value.bulk === true) {
      stripped = true;
      const { bulk: _, ...legacy } = value;
      return stringify(legacy, ...rest);
    }
    return stringify(value, ...rest);
  };
}
const out = value => process.stdout.write(JSON.stringify(value) + "\n");
const b64 = bytes => Buffer.from(bytes).toString("base64");
let closed = false;
const link = {
  id: 1, nonce: randomBytes(32).toString("base64url"),
  alive: () => !closed, useRelay() {},
  signal: data => out({ op: "signal", data }),
  forward: packet => out({ op: "forward", packet: b64(packet) }),
  stop() { if (!closed) { closed = true; link.finish(); } },
};
const channel = encryptedChannel({ ...route, side }, link, {
  Peer: null,
  onopen() { out({ op: "open" }); },
  onclose() { out({ op: "closed" }); process.exit(0); },
});
channel.onmessage = side === "host"
  ? ({ id, call }) => void channel.send({ id, status: 200, data: { value: { echo: call } } })
  : value => out({ op: "message", value });
channel.onbinary = (id, bytes) => out({ op: "binary", id, bytes: b64(bytes) });
out({ op: "nonce", nonce: link.nonce });

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  switch (command.op) {
    case "connected": link.connected(command.nonce); break;
    case "signaled": link.signaled(command.data); break;
    case "receive": link.receive(new Uint8Array(Buffer.from(command.packet, "base64"))); break;
    case "relayed": link.relayed(true); break;
    // Sending waits for ACKs that arrive on this same input, so never await here.
    case "send": channel.send(command.value).catch(() => out({ op: "failed" })); break;
    case "sendBinary":
      channel.sendBinary(command.id, new Uint8Array(Buffer.from(command.bytes, "base64"))).catch(() => out({ op: "failed" }));
      break;
    case "close": link.stop(); break;
  }
}
