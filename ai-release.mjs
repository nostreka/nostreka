// SPDX-License-Identifier: MPL-2.0
// The signing job receives two finished, tested archives. Only the public key
// and build number go into the application. Neither comes from the download.
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, writeFileSync, createReadStream, createWriteStream } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const repo = "https://github.com/nostreka/nostreka/releases/download/";
const latestUrl = "https://raw.githubusercontent.com/nostreka/nostreka/browser-updates/updates/ai/latest.json";
const platforms = ["linux-x64", "darwin-arm64"];
const manifest = "nostreka-ai.json";
const tagPattern = /^ai-v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const archive = platform => "nostreka-ai-" + platform + ".tar.gz";
const read = path => JSON.parse(readFileSync(path, "utf8"));

function check(ok) {
  if (!ok) throw new Error("Invalid Nostreka AI release, key, build number or signature.");
}

function parsePublicKey(path) {
  const pem = readFileSync(path, "utf8");
  check(pem.startsWith("-----BEGIN PUBLIC KEY-----"));
  const key = createPublicKey(pem);
  check(key.asymmetricKeyType === "ed25519");
  return key.export({ type: "spki", format: "pem" });
}

function release() {
  const build = Number(process.env.NOSTREKA_AI_BUILD);
  check(Number.isSafeInteger(build) && build > 0);
  return { build, key: parsePublicKey(process.env.NOSTREKA_AI_UPDATE_KEY) };
}

// The engine's migration list starts with 1, InitialSchema, and each entry names
// its ID, its name and its loader. The engine records the IDs it applied in
// effect_sql_migrations. The last ID of the bundled list is this build's head.
export function migrationHead(dist) {
  const entry = /\[(\d+),\s*(["'`])\w+\2,[^[\]]*\]/g;
  const list = /\[\s*\[1,\s*(["'`])InitialSchema\1,[^[\]]*\](?:\s*,\s*\[\d+,\s*(["'`])\w+\2,[^[\]]*\])*\s*\]/g;
  const found = new Set();
  for (const name of readdirSync(dist)) {
    if (name.endsWith(".mjs")) {
      for (const match of readFileSync(join(dist, name), "utf8").matchAll(list)) found.add(match[0]);
    }
  }
  check(found.size === 1);
  const ids = [...[...found][0].matchAll(entry)].map(match => Number(match[1]));
  check(ids.every((id, i) => Number.isSafeInteger(id) && (i === 0 || id > ids[i - 1])));
  return ids.at(-1);
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export function validate({ payload, signature }, tag, key) {
  const message = Buffer.from(payload, "base64");
  const signed = Buffer.from(signature, "base64");
  check(message.toString("base64") === payload && signed.toString("base64") === signature &&
    createPublicKey(key).asymmetricKeyType === "ed25519" && verify(null, message, key, signed));
  const data = JSON.parse(message);
  check(data.origin === repo && Number.isSafeInteger(data.build) && data.build > 0);
  if (tag === null) {
    check(typeof data.tag === "string" && data.tag.length <= 128 && tagPattern.test(data.tag));
  } else {
    check(data.tag === tag);
  }
  for (const platform of platforms) check(/^[0-9a-f]{64}$/.test(data.sha256[platform]));
  return data;
}

async function downloadUrl(url, dest) {
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) });
  check(response.ok && response.url.startsWith("https://"));
  await pipeline(response.body, createWriteStream(dest, { flags: "wx", mode: 0o600 }));
}

export async function main(command, arg1, arg2, arg3, arg4) {
  if (command === "stage") {
    // Every package checks its engine's head. Signed releases record it.
    const head = migrationHead(join(arg1, "node_modules/@seszat/server/dist"));
    const config = process.env.NOSTREKA_AI_BUILD || process.env.NOSTREKA_AI_UPDATE_KEY
      ? { ...release(), migrationHead: head }
      : null;
    writeFileSync(join(arg1, "release.json"), JSON.stringify(config));
    return;
  }
  if (command === "fetch") {
    const dir = arg1;
    check(typeof dir === "string" && dir.length > 0);
    const minBuild = arg2 === undefined ? 0 : Number(arg2);
    check(Number.isSafeInteger(minBuild) && minBuild >= 0);
    const root = fileURLToPath(new URL(".", import.meta.url));
    const key = parsePublicKey(join(root, "nostreka-ai.pub.pem"));
    const platform = readFileSync(join(root, "platform"), "utf8");
    check(platforms.includes(platform));
    const file = join(dir, manifest);
    await downloadUrl(latestUrl, file);
    const next = validate(read(file), null, key);
    if (minBuild > 0 && next.build <= minBuild) {
      console.log("up-to-date");
      return;
    }
    const pkg = archive(platform);
    await downloadUrl(repo + next.tag + "/" + pkg, join(dir, pkg));
    check(await digest(join(dir, pkg)) === next.sha256[platform]);
    console.log(next.build);
    return;
  }
  const tag = arg1;
  const dir = arg2;
  const file = join(dir, manifest);
  if (command === "download") {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const current = read(join(root, "release.json"));
    check(current?.key && Number.isSafeInteger(current.build) && current.build > 0);
    const platform = readFileSync(join(root, "platform"), "utf8");
    check(platforms.includes(platform));
    let next;
    if (tag === "--latest") {
      // Optional: the highest build already held and builds never to download again.
      const held = arg3 === undefined ? 0 : Number(arg3);
      const skip = (arg4 ?? "").split(",").filter(Boolean).map(Number);
      check(Number.isSafeInteger(held) && held >= 0 && skip.every(Number.isSafeInteger));
      await downloadUrl(latestUrl, file);
      next = validate(read(file), null, current.key);
      if (next.build <= Math.max(current.build, held) || skip.includes(next.build)) {
        console.log("up-to-date");
        return;
      }
    } else {
      check(typeof tag === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(tag));
      await downloadUrl(repo + tag + "/" + manifest, file);
      next = validate(read(file), tag, current.key);
      check(next.build > current.build);
    }
    const pkg = archive(platform);
    await downloadUrl(repo + next.tag + "/" + pkg, join(dir, pkg));
    check(await digest(join(dir, pkg)) === next.sha256[platform]);
    console.log(next.build);
    return;
  }

  check(typeof tag === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(tag));
  check(command === "sign" || command === "verify");
  const { build, key } = release();
  const sha256 = {};
  for (const platform of platforms) {
    const path = join(dir, archive(platform));
    const extract = name => execFileSync("/usr/bin/tar", ["-xOzf", path, "nostreka-ai/" + name], { encoding: "utf8" });
    const packaged = JSON.parse(extract("release.json"));
    check(packaged.build === build && packaged.key === key && extract("platform") === platform &&
      Number.isSafeInteger(packaged.migrationHead) && packaged.migrationHead > 0);
    sha256[platform] = await digest(path);
  }
  const bytes = Buffer.from(JSON.stringify({ origin: repo, tag, build, sha256 }));
  const envelope = command === "sign" ? {
    payload: bytes.toString("base64"),
    signature: sign(null, bytes, readFileSync(process.env.NOSTREKA_AI_SIGNING_KEY)).toString("base64"),
  } : read(file);
  const signed = validate(envelope, tag, key);
  check(signed.build === build && platforms.every(p => signed.sha256[p] === sha256[p]));
  if (command === "sign") writeFileSync(file, JSON.stringify(envelope) + "\n");
}

const isEntrypoint = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  main(...process.argv.slice(2)).catch(() => {
    console.error("Could not verify the Nostreka AI release. Check the build, signing keys, tag and archives.");
    process.exitCode = 1;
  });
}
