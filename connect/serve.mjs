// SPDX-License-Identifier: MPL-2.0
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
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
  if (arg("--host") !== "127.0.0.1" || !home?.startsWith("/") || (!file?.startsWith("/") && !process.env.SESZAT_PERSONAL_THREADS_DB?.startsWith("/")) ||
      !/^\d+$/.test(arg("--port"))) throw new Error();
  const [{ peerHost }, { devLinks }, { readPrivateBridgeFile }] = await Promise.all([import("./peer-engine.mjs"),
    import("./dev-links.mjs"), import("../shared/bridge.mjs")]);
  const bridge = process.env.NOSTREKA_LOCAL_TASKS_FILE;
  const deliveries = file ? bridge : home + "/userdata/secrets/tet/deliveries-local.json";
  const service = () => {
    const { origin: url, preferencesToken: token } = deliveries && readPrivateBridgeFile(deliveries) || {};
    return url && token ? { url, token } : undefined;
  };
  host = {
    ...(file && { ...peerHost(home, "http://127.0.0.1:" + arg("--port"), file),
      devLinks: context => devLinks(file, context) }),
    // The bridge gets a new port and token whenever its process starts.
    fileService() {
      const { origin: url, token } = deliveries && readPrivateBridgeFile(deliveries) || {};
      return url && token && { url, token };
    },
    ...(bridge && { settingsService: service }),
    // Set beside the bridge's file while the home keeps files from conversations.
    attachmentKeeper: () => deliveries && existsSync(join(dirname(deliveries), "deliveries/enabled")) ? { service: service() } : undefined };
} catch {
  console.error("Starting Seszat without Connect links.");
}
await run(host && (async () => host));
