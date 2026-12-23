// SPDX-License-Identifier: MPL-2.0
import { run } from "@seszat/server/dist/bin.mjs";

// Only the optional extension is fallible here. Never retry server startup.
const file = process.env.NOSTREKA_PEER_BINDING;
delete process.env.NOSTREKA_PEER_BINDING;
let host;
try {
  const arg = name => {
    const index = process.argv.indexOf(name, 3);
    if (index >= 0) return process.argv[index + 1];
  };
  const home = arg("--base-dir");
  if (arg("--host") !== "127.0.0.1" || !home?.startsWith("/") || !file?.startsWith("/") ||
      !/^\d+$/.test(arg("--port"))) throw new Error();
  const { peerHost } = await import("./peer-engine.mjs");
  host = peerHost(home, "http://127.0.0.1:" + arg("--port"), file);
} catch {
  console.error("Starting Seszat without Connect links.");
}
await run(host && (async () => host));
