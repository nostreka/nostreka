// SPDX-License-Identifier: MPL-2.0
// Reaches the files of a copy that Kottos runs on another machine, over the SSH destination that Kottos uses.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const nostrekaScript = fileURLToPath(new URL("nostreka.mjs", import.meta.url));

const quote = arg => `'${String(arg).replaceAll("'", `'\\''`)}'`;

/** Runs a shell command on the host and returns its output. Arguments are quoted. */
export async function onHost(host, command, args = [], { input = "", timeout = 30_000, signal } = {}) {
  const line = [command, ...args.map(quote)].join(" ");
  const child = spawn("ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", host, line], { timeout, signal });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", text => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  child.stdin.on("error", () => {}); // The exit code says why the other side stopped reading.
  child.stdin.end(input);
  const [code] = await once(child, "close");
  if (code !== 0) throw new Error(`A command on ${host} failed: ${stderr.trim() || `exit code ${code}`}`);
  return stdout;
}

/** Sets the answers of the controlled provider in a copy. `remote` is { host, workDir } for a copy on another machine. */
export async function writeProviderConfig({ data, remote }, config) {
  const path = join(resolve(data), "provider-config.json");
  const text = JSON.stringify(config, null, 2) + "\n";
  if (remote) await onHost(remote.host, "cat >", [path], { input: text });
  else writeFileSync(path, text);
}

/** Approves the access request of a browser in a copy. */
export async function approveRequest({ data, packageDir, remote }, requestId, { timeout }) {
  const args = ["web", "--data", resolve(data)];
  if (remote) {
    const node = join(remote.workDir, ".release/nostreka-ai/node");
    await onHost(remote.host, "exec", [node, join(remote.workDir, "nostreka.mjs"), ...args, "approve", requestId], { timeout });
    return;
  }
  if (packageDir) args.push("--package", resolve(packageDir));
  await promisify(execFile)(process.execPath, [nostrekaScript, ...args, "approve", requestId], { env: { PATH: process.env.PATH }, timeout });
}
