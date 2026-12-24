// SPDX-License-Identifier: MPL-2.0
import { execFile } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { operator } from "../connect/directory.mjs";
import { binding, bindingPath, requireBinding } from "../connect/pair.mjs";
import { Connect } from "../overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { routes } from "../shared/routes.mjs";
import { browserBroker } from "./broker.mjs";
import { onePassword } from "./onepassword.mjs";
import { connectWorker } from "./worker.mjs";

async function manage(op, tabSet) {
  const args = op === "restart" ? [op, tabSet] : [op];
  const { stdout } = await promisify(execFile)(process.env.NOSTREKA_BROWSER_CLI, args,
    { timeout: op === "update" ? 600000 : 15000, maxBuffer: 128 * 1024 });
  return JSON.parse(stdout);
}

export async function startBrowser(home, onLost) {
  const stop = new AbortController();
  const file = bindingPath(home);
  const mark = join(home, "browser-ready.json");
  const worker = await connectWorker(join(home, "state/gecko.sock"), onLost);
  const update = routes(browserBroker(worker, manage, onePassword(home)), () => {});
  let directory, bound, timer, marked;
  function ready(connectedAt) {
    if (Date.now() - marked < 55000) return;
    writeFileSync(mark + ".tmp", JSON.stringify({ pid: process.pid, connectedAt }), { mode: 0o600 });
    renameSync(mark + ".tmp", mark);
    marked = Date.now();
  }
  async function refresh() {
    try {
      const saved = binding(file);
      const identity = JSON.stringify(saved);
      if (identity !== bound) {
        directory?.close();
        directory = bound = marked = undefined;
        if (!saved) {
          bound = identity;
          return ready(null);
        }
        requireBinding(saved);
        if (!saved.browserOnly || saved.environmentId !== readFileSync(join(home, "userdata/environment-id"), "utf8").trim())
          throw new Error("Wrong Browser installation.");
        const client = await Connect.restore(saved.credentials);
        if (stop.signal.aborted) return;
        directory = operator(saved, client, update, {
          file, services: ["browser"], signal: stop.signal,
          select: route => route.side === "host" && route.service === "browser",
          onStatus: () => ready(Date.now()),
        });
        bound = identity;
      }
      if (directory) await directory.tick();
      else ready(null);
    } catch (error) {
      if ([401, 403].includes(error.status)) directory?.close();
      else directory?.reset();
    } finally {
      if (!stop.signal.aborted) timer = setTimeout(refresh, 2000);
    }
  }
  await refresh();
  return () => {
    stop.abort();
    clearTimeout(timer);
    directory?.close();
    worker.close();
  };
}

if (import.meta.main) {
  process.umask(0o077);
  // Only the supervisor may relaunch us and fence the previous broker.
  startBrowser(process.argv[2], () => process.exit(1)).catch(() => {
    console.error("Could not start the Browser broker.");
    process.exit(1);
  });
}
