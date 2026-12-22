#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// `nostreka-ai onedrive`: moves files between this computer and the person's OneDrive. The Tet home checks access and
// hands out one short-lived address per file over the host's private bridge. The bytes go straight to or from Microsoft.
// An address opens its file to anyone who has it, so it is never printed, written down or included in an error.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, stat, statfs, utimes } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { apiJson, turnBridge } from "./files-cli.mjs";

const HELP = `\
Usage: nostreka-ai onedrive get <id> [-o|--out <path>] [--force] [--integration <id>]
       nostreka-ai onedrive put <file> --folder <id|root> [--name <name>] [--integration <id>]
       nostreka-ai onedrive put <file> --replace <id> --version <version> [--integration <id>]

Find ids and versions with the OneDrive tools (search_files, list_files, file_details).
get saves a file, or a folder with everything in it. For a folder, --out is the folder to fill.
Run the same command again to continue an interrupted transfer.`;

const PART = 10 * 1024 * 1024; // Microsoft requires a multiple of 320 KiB and recommends 5 to 10 MiB.
const PATIENCE_MS = 5 * 60_000; // How long to keep trying without any progress.
const AT_ONCE = 4; // Files of a folder.
const PASSING = new Set([408, 429, 500, 502, 503, 504]);

const failure = (status, message) => Object.assign(new Error(message), { status });
const megabytes = bytes => `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;

// Waits between attempts, longer each time, and gives up after PATIENCE_MS without progress.
function patience() {
  let since = Date.now(), pause = 1000;
  return {
    progress() { since = Date.now(); pause = 1000; },
    async wait(error, seconds) {
      const delay = seconds > 0 ? seconds * 1000 : pause;
      if (Date.now() + delay - since > PATIENCE_MS) throw error;
      await sleep(delay);
      pause = Math.min(pause * 2, 30_000);
    },
  };
}

function reporter(name, total) {
  let last = Date.now();
  return done => {
    if (Date.now() - last < 15_000) return;
    last = Date.now();
    console.error(`${name}: ${megabytes(done)} of ${megabytes(total)}`);
  };
}

function connection(integration, env) {
  const endpoint = turnBridge(env);
  if (!endpoint) throw failure(403, "OneDrive is available only in the owner's own conversations and their subagents.");
  async function ask(path, body) {
    try {
      return await apiJson(endpoint, "POST", path, body, env);
    } catch (error) {
      throw error.status ? error : failure(503, "Nostreka bridge is unavailable. Ensure Nostreka AI is running and paired.");
    }
  }
  // Once a transfer runs, a home that restarts or a busy OneDrive is worth waiting for.
  async function keepAsking(path, body, waiting) {
    for (;;) {
      try {
        return await ask(path, body);
      } catch (error) {
        if (!PASSING.has(error.status) || (!waiting && error.status !== 429)) throw error;
        await (waiting ??= patience()).wait(error, Number(/after (\d+) seconds/.exec(error.message)?.[1]));
      }
    }
  }
  return {
    async transfer(tool, args, waiting) {
      const answer = await keepAsking("/integrations/transfer", { integration, tool, args }, waiting);
      integration ??= answer.integration;
      if (answer.address && new URL(answer.address).protocol !== "https:") throw failure(502, "The home returned an address that is not HTTPS.");
      return answer;
    },
    async read(tool, args, waiting) {
      const { content } = await keepAsking("/integrations/call", { integration, tool, args }, waiting);
      return JSON.parse(content[0].text);
    },
  };
}

// Any failure to reach Microsoft, without the address that fetch may put into its own errors.
async function send(address, init) {
  try {
    return await fetch(address, init);
  } catch {
    throw failure(503, "The connection to OneDrive was interrupted.");
  }
}

const retryAfter = response => Number(response.headers.get("retry-after"));

// A name from OneDrive becomes one path segment here and nothing else.
function localName(name) {
  if (!name || name === "." || name === ".." || /[/\\\0]/.test(name)) throw failure(400, `${JSON.stringify(name)} can't be saved under that name here.`);
  return name;
}

const details = path => stat(path).catch(error => {
  if (error.code !== "ENOENT") throw error;
});

async function download(home, file, destination, force) {
  const { id, name } = file;
  const present = await details(destination);
  if (present) {
    if (!present.isFile()) throw failure(409, `${destination} exists and is not a file.`);
    if (present.size === file.size && Math.abs(present.mtimeMs - Date.parse(file.modified)) < 1000) return { unchanged: true };
    if (!force) throw failure(409, `${destination} already exists and differs. Use --force to overwrite it, or another --out.`);
  }
  const partial = version => join(dirname(destination), `.onedrive-${createHash("sha256").update(`${id}\n${version}`).digest("hex").slice(0, 16)}.part`);
  const waiting = patience(), report = reporter(name, file.size);
  let current = file, part = partial(current.version);
  let done = (await details(part))?.size ?? 0;
  while (done !== current.size || !await details(part)) {
    if (done > current.size) done = 0;
    let pause;
    try {
      const response = await send(current.address, { headers: done ? { range: `bytes=${done}-` } : {} });
      if (!response.ok) {
        await response.body?.cancel();
        pause = retryAfter(response);
        throw failure(503, `OneDrive answered the download with HTTP ${response.status}.`);
      }
      if (response.status !== 206) done = 0; // The whole file, whatever was asked for.
      else if (!response.headers.get("content-range")?.startsWith(`bytes ${done}-`)) throw failure(503, "OneDrive sent a different part of the file.");
      const count = async function* (chunks) {
        for await (const chunk of chunks) {
          done += chunk.length;
          waiting.progress();
          report(done);
          yield chunk;
        }
      };
      await pipeline(response.body ? Readable.fromWeb(response.body) : Readable.from([]), count, createWriteStream(part, { flags: done ? "a" : "w", mode: 0o600 }));
      if (done !== current.size) throw failure(503, "OneDrive ended the download early.");
    } catch (error) {
      if (error.code && error.syscall && !/^(?:read|connect)$/.test(error.syscall)) throw failure(500, `Could not write ${destination}: ${error.code}`);
      await waiting.wait(error.status ? error : failure(503, "The connection to OneDrive was interrupted."), pause);
      // Addresses expire within minutes, so every attempt gets a new one and sees whether the file is still the same.
      const next = await home.transfer("download_file", { id }, waiting);
      if (next.version !== current.version) {
        await rm(part, { force: true });
        part = partial(next.version);
      }
      current = next;
      done = (await details(part))?.size ?? 0;
    }
  }
  const modified = new Date(current.modified);
  if (!Number.isNaN(modified.getTime())) await utimes(part, modified, modified);
  await rename(part, destination);
  return { version: current.version, size: current.size };
}

async function downloadFolder(home, folder, destination, force) {
  if (folder.id === "root") throw failure(400, "Choose a folder. The whole OneDrive is not downloaded at once.");
  await mkdir(destination, { recursive: true });
  const { bavail, bsize } = await statfs(destination);
  if (folder.size > bavail * bsize) throw failure(507, `${folder.name} takes ${megabytes(folder.size)} and only ${megabytes(bavail * bsize)} is free here.`);
  const summary = { folder: folder.name, saved: destination, files: 0, bytes: 0, unchanged: 0, shortcuts: 0, failed: 0, problems: [] };
  const problem = (path, error) => {
    summary.failed++;
    if (summary.problems.length < 20) summary.problems.push(`${path}: ${error.message}`);
  };
  const folders = [{ id: folder.id, path: destination }];
  while (folders.length) {
    const { id, path } = folders.pop();
    let cursor;
    do {
      const page = await home.read("list_files", { folderId: id, ...(cursor && { cursor }) }, patience());
      const queue = page.items.values();
      await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        for (const item of queue) {
          const target = join(path, item.name);
          try {
            localName(item.name);
            if (item.shared) summary.shortcuts++; // It leads out of this folder.
            else if (item.type === "folder") {
              await mkdir(target, { recursive: true });
              folders.push({ id: item.id, path: target });
            } else {
              const saved = await download(home, await home.transfer("download_file", { id: item.id }, patience()), target, force);
              if (saved.unchanged) summary.unchanged++;
              else {
                summary.files++;
                summary.bytes += saved.size;
              }
            }
          } catch (error) {
            if ([401, 503].includes(error.status)) throw error; // Nothing else would work either.
            problem(target, error);
          }
        }
      }));
      cursor = page.nextCursor;
    } while (cursor);
  }
  return summary;
}

async function get(home, id, { out, force }) {
  const item = { ...await home.transfer("download_file", { id }), id };
  if (item.type === "folder") return downloadFolder(home, item, resolve(out ?? localName(item.name)), force);
  let destination = resolve(out ?? localName(item.name));
  if (out && (await details(destination))?.isDirectory()) destination = join(destination, localName(item.name));
  await mkdir(dirname(destination), { recursive: true });
  const { unchanged, version = item.version, size = item.size } = await download(home, item, destination, force);
  return { id, name: item.name, version, size, saved: destination, ...(unchanged && { unchanged }) };
}

async function put(home, source, { folder, name, replace, version }) {
  if (replace ? !version || folder || name : !folder || version) throw failure(400, HELP);
  const file = await open(source).catch(error => { throw failure(400, `Could not open ${source}: ${error.code}`); });
  try {
    const info = await file.stat(), { size, mtimeMs: modified } = info;
    if (!info.isFile()) throw failure(400, "Choose one file. Create folders with create_folder.");
    name ??= basename(source).normalize("NFC");
    const args = { ...(replace ? { replaceId: replace, version } : { folderId: folder, name }), size, modified };
    const look = waiting => home.read("file_details", replace ? { id: replace } : { id: folder, path: name }, waiting);
    const opened = await home.transfer("upload_file", args);
    if (opened.saved) return opened.saved;
    const waiting = patience(), report = reporter(name, size), buffer = Buffer.alloc(Math.min(PART, size));
    let { address } = opened, offset, sentLast = false, saved;
    const cancel = () => send(address, { method: "DELETE" }).catch(() => {});
    // The answer to the last part can get lost. Then only OneDrive knows whether the file arrived.
    const arrived = async () => {
      if (!sentLast) return false;
      const now = await look(waiting).catch(error => { if (error.status !== 404) throw error; });
      return now?.size === size && now.version !== version;
    };
    const restart = async () => {
      ({ address } = await home.transfer("upload_file", { ...args, restart: true }, waiting));
      offset = undefined;
      sentLast = false;
    };
    while (!saved) {
      let pause;
      try {
        if (offset === undefined) {
          const response = await send(address);
          const { nextExpectedRanges: [next] = [] } = response.ok ? await response.json().catch(() => ({})) : {};
          if (!response.ok) await response.body?.cancel();
          if (PASSING.has(response.status)) {
            pause = retryAfter(response);
            throw failure(503, `OneDrive answered the upload with HTTP ${response.status}.`);
          }
          if (next === undefined) {
            if (await arrived()) break;
            await waiting.wait(failure(502, "OneDrive no longer has this upload. Run the command again."));
            await restart();
            continue;
          }
          offset = Number.parseInt(next, 10);
        }
        const now = await file.stat();
        if (now.size !== size || now.mtimeMs !== modified) {
          await cancel();
          throw failure(409, `${source} changed during the upload, so nothing was saved. Run the command again.`);
        }
        const length = Math.min(PART, size - offset), last = offset + length === size;
        if (last && replace && offset && (await look(waiting)).version !== version) {
          await cancel();
          throw failure(409, "The file changed in OneDrive during the upload, so it was not saved over. Download the current version and apply your changes to it.");
        }
        const { bytesRead } = await file.read(buffer, 0, length, offset);
        if (bytesRead !== length) throw failure(409, `${source} changed during the upload. Run the command again.`);
        sentLast ||= last;
        const response = await send(address, { method: "PUT", body: buffer.subarray(0, length),
          headers: { "content-range": `bytes ${offset}-${offset + length - 1}/${size}` } });
        const answer = await response.json().catch(() => ({}));
        if (response.status === 200 || response.status === 201) saved = answer;
        else if (response.ok) {
          offset = Number.parseInt(answer.nextExpectedRanges?.[0] ?? offset + length, 10);
          waiting.progress();
          report(offset);
        } else if (response.status === 409 || response.status === 412) {
          throw failure(409, "Something with this name appeared in OneDrive during the upload, so nothing was saved over it.");
        } else if (response.status === 507) throw failure(507, "There isn't enough free space in OneDrive.");
        else {
          pause = retryAfter(response);
          throw failure(503, `OneDrive answered the upload with HTTP ${response.status}.`);
        }
      } catch (error) {
        if (error.status !== 503) throw error;
        await waiting.wait(error, pause);
        offset = undefined; // Ask OneDrive which parts it has.
      }
    }
    // The upload is done, so a home that is offline now only costs the new version.
    const current = await look().catch(() => undefined);
    return current ? { id: current.id, name: current.name, version: current.version, size }
      : { name: saved?.name ?? name, size, note: "Saved. Use file_details for its id and version." };
  } finally {
    await file.close();
  }
}

export async function runOneDriveCli(argv, env = process.env) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      out: { type: "string", short: "o" }, force: { type: "boolean" }, folder: { type: "string" }, name: { type: "string" },
      replace: { type: "string" }, version: { type: "string" }, integration: { type: "string" }, help: { type: "boolean", short: "h" },
    } });
  } catch (error) {
    throw failure(400, error.message);
  }
  const { values, positionals: [command, subject, ...extra] } = parsed;
  if (values.help || !command) {
    console.log(HELP);
    return 0;
  }
  if (!["get", "put"].includes(command) || !subject || extra.length) throw failure(400, HELP);
  const home = connection(values.integration, env);
  const done = await (command === "get" ? get : put)(home, subject, values);
  console.log(JSON.stringify(done, null, 2));
  return done.failed ? 1 : 0;
}

if (import.meta.main) {
  runOneDriveCli(process.argv.slice(2)).then(
    code => process.exit(code),
    error => {
      console.error(error?.status ? error.message : `The transfer failed${error?.code ? ` (${error.code})` : ""}.`);
      process.exit(error?.status === 409 ? 2 : 1);
    },
  );
}
