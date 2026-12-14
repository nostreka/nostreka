// SPDX-License-Identifier: MPL-2.0
// The signing job receives two finished, tested archives. Only the public key
// and build number go into the application. Neither comes from the download.
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync, createReadStream, createWriteStream } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const repo = "https://github.com/nostreka/nostreka/releases/download/";
const platforms = ["linux-x64", "darwin-arm64"];
const manifest = "nostreka-ai.json";
const archive = platform => "nostreka-ai-" + platform + ".tar.gz";
const read = path => JSON.parse(readFileSync(path, "utf8"));

function check(ok) {
  if (!ok) throw new Error("Invalid Nostreka AI release, key, build number or signature.");
}

function release() {
  const build = Number(process.env.NOSTREKA_AI_BUILD);
  check(Number.isSafeInteger(build) && build > 0);
  const pem = readFileSync(process.env.NOSTREKA_AI_UPDATE_KEY, "utf8");
  check(pem.startsWith("-----BEGIN PUBLIC KEY-----"));
  const key = createPublicKey(pem);
  check(key.asymmetricKeyType === "ed25519");
  return { build, key: key.export({ type: "spki", format: "pem" }) };
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function validate({ payload, signature }, tag, key) {
  const message = Buffer.from(payload, "base64");
  const signed = Buffer.from(signature, "base64");
  check(message.toString("base64") === payload && signed.toString("base64") === signature &&
    createPublicKey(key).asymmetricKeyType === "ed25519" && verify(null, message, key, signed));
  const data = JSON.parse(message);
  check(data.origin === repo && data.tag === tag && Number.isSafeInteger(data.build) && data.build > 0);
  for (const platform of platforms) check(/^[0-9a-f]{64}$/.test(data.sha256[platform]));
  return data;
}

async function download(tag, name, dir) {
  const response = await fetch(repo + tag + "/" + name, { signal: AbortSignal.timeout(600000) });
  check(response.ok && response.url.startsWith("https://"));
  await pipeline(response.body, createWriteStream(join(dir, name), { flags: "wx", mode: 0o600 }));
}

async function main(command, tag, dir) {
  if (command === "stage") {
    const config = process.env.NOSTREKA_AI_BUILD || process.env.NOSTREKA_AI_UPDATE_KEY ? release() : null;
    writeFileSync(join(tag, "release.json"), JSON.stringify(config));
    return;
  }
  check(typeof tag === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(tag));
  const file = join(dir, manifest);
  if (command === "download") {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const current = read(join(root, "release.json"));
    check(current?.key);
    const platform = readFileSync(join(root, "platform"), "utf8");
    check(platforms.includes(platform));
    await download(tag, manifest, dir);
    const next = validate(read(file), tag, current.key);
    check(next.build > current.build);
    await download(tag, archive(platform), dir);
    check(await digest(join(dir, archive(platform))) === next.sha256[platform]);
    console.log(next.build);
    return;
  }

  check(command === "sign" || command === "verify");
  const { build, key } = release();
  const sha256 = {};
  for (const platform of platforms) {
    const path = join(dir, archive(platform));
    const extract = name => execFileSync("/usr/bin/tar", ["-xOzf", path, "nostreka-ai/" + name], { encoding: "utf8" });
    const packaged = JSON.parse(extract("release.json"));
    check(packaged.build === build && packaged.key === key && extract("platform") === platform);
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

main(...process.argv.slice(2)).catch(() => {
  console.error("Could not verify the Nostreka AI release. Check the build, signing keys, tag and archives.");
  process.exitCode = 1;
});
