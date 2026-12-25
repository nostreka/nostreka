// SPDX-License-Identifier: MPL-2.0
// Fleet's add-on operations on this host, served on the management channel
// beside the host update operations. `nostreka-ai addon` owns the registry and
// its rules. `home` is the operator home that the supervisor reads it from.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const binary = fileURLToPath(new URL("../nostreka-ai", import.meta.url));

function addon(home, args) {
  return new Promise((resolve, reject) => {
    execFile(binary, ["addon", ...args], { env: { ...process.env, NOSTREKA_HOME: home }, timeout: 30000 }, (error, stdout) => {
      // Its message names folders on this computer, so it stays here.
      if (error) reject(new Error("Add-on operation failed."));
      else resolve(stdout);
    });
  });
}

export async function hostAddons(home, method, input = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid add-on request.");
  const { name, enabled, ...rest } = input;
  const change = method === "addons.set" && typeof name === "string" && typeof enabled === "boolean";
  if (Object.keys(rest).length || !change && (method !== "addons.list" || Object.keys(input).length)) {
    throw new Error("Invalid add-on request.");
  }
  if (change) await addon(home, [enabled ? "enable" : "disable", name]);
  return JSON.parse(await addon(home, ["list", "--json"]));
}
