// SPDX-License-Identifier: MPL-2.0
// Fleet's update operations on this host, served on the management channel
// beside the provider operations. The release serving the channel runs them
// with `nostreka-ai update-control`, which owns the update record.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const operations = { "hostUpdate.status": "status", "hostUpdate.now": "now", "hostUpdate.rollback": "rollback" };
const binary = fileURLToPath(new URL("../nostreka-ai", import.meta.url));

const isHostUpdate = method => typeof method === "string" && Object.hasOwn(operations, method);

export function hostUpdate(method, input) {
  const empty = input === undefined || (input !== null && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).length === 0);
  if (!isHostUpdate(method) || !empty) return Promise.reject(new Error("Invalid update request."));
  return new Promise((resolve, reject) => {
    execFile(binary, ["update-control", operations[method]], { timeout: 30000, maxBuffer: 65536 }, (error, stdout) => {
      if (error) return reject(new Error("Update operation failed."));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error("Update operation failed.")); }
    });
  });
}
