// SPDX-License-Identifier: MPL-2.0
import { run } from "@seszat/server/dist/bin.mjs";

// Only the optional extension is fallible here. Never retry server startup.
let host;
try {
  const { peerHost } = await import("./peer-engine.mjs");
  const arg = name => process.argv.at(process.argv.indexOf(name) + 1);
  const home = arg("--base-dir");
  const file = process.env.NOSTREKA_PEER_BINDING;
  delete process.env.NOSTREKA_PEER_BINDING;
  if (arg("--host") !== "127.0.0.1" || !home?.startsWith("/") || !file?.startsWith("/") ||
      !/^\d+$/.test(arg("--port"))) throw new Error();
  host = peerHost(home, "http://127.0.0.1:" + arg("--port"), file);
} catch {
  console.error("Starting Seszat without Connect links.");
}
await run(host && (async () => host));
