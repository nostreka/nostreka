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

/**
 * Runs a shell command on the host and returns its output. Arguments are quoted.
 * With `keepOpen` its input ends only with the connection. `log` also gets its messages as they come.
 */
export async function onHost(host, command, args = [], { input = "", keepOpen = false, log, timeout = 30_000, signal } = {}) {
  const line = [command, ...args.map(quote)].join(" ");
  const child = spawn("ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3", "--", host, line], { timeout, signal });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", text => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", text => {
    stderr = (stderr + text).slice(-20_000);
    log?.write(text);
  });
  child.stdin.on("error", () => {}); // The exit code says why the other side stopped reading.
  if (keepOpen) child.stdin.write(input);
  else child.stdin.end(input);
  const [code] = await once(child, "close");
  if (code !== 0) {
    // ssh itself fails with 255 and ends with its reason. Without a code it was killed or took too long.
    // PREPARE in host-build.mjs reports missing tools with 69.
    const lost = code === 255 || code === null;
    const lines = stderr.trim().split("\n").slice(lost ? -1 : -15).join("\n");
    throw Object.assign(new Error(lost ? `The connection to ${host} was lost: ${code === null ? "ssh was stopped" : lines}`
      : `A command on ${host} failed: ${lines || `exit code ${code}`}`),
      { code: lost ? "connection_failed" : code === 69 ? "build_unavailable" : undefined });
  }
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
