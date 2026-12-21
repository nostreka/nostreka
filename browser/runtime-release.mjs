// SPDX-License-Identifier: MPL-2.0
// Release machine only, as an unprivileged Linux x64 user:
// node browser/runtime-release.mjs sign|verify SPEC.json INPUTS OUTPUT
// SPEC = {build, ai:{min,max}, workerUrl, firefoxVersion}. INPUTS contains
// worker/ (relocatable Python, native libraries and notices, Remote Tabs and
// bench/fixture.html), firefox-VERSION.tar.xz and Mozilla SHA512SUMS{,.asc}.
// Pin the trusted Mozilla release keyring outside INPUTS. No network or upload.
import { createHash, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { extract, qualify, validate } from "./runtime.mjs";

function check(ok, message) {
  if (!ok) throw new Error(message);
}

async function digest(path, algorithm) {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function artifact(path, url) {
  return { url, size: statSync(path).size, sha256: await digest(path, "sha256") };
}

async function main(mode, spec, input, output) {
  check(["sign", "verify"].includes(mode) && process.platform === "linux" && process.arch === "x64" && process.getuid() !== 0,
    "Run sign or verify as an unprivileged Linux x86-64 user.");
  const { build, ai, workerUrl, firefoxVersion } = JSON.parse(readFileSync(spec, "utf8"));
  const key = readFileSync(process.env.NOSTREKA_AI_UPDATE_KEY, "utf8");
  check(/^\d+(?:\.\d+){1,3}(?:esr)?$/.test(firefoxVersion), "Invalid Firefox version.");
  const name = "firefox-" + firefoxVersion + ".tar.xz";
  const path = "linux-x86_64/en-US/" + name;
  const firefox = resolve(input, name);
  const sums = resolve(input, "SHA512SUMS");
  execFileSync("/usr/bin/gpgv", ["--keyring", resolve(process.env.MOZILLA_RELEASE_KEYRING), sums + ".asc", sums]);
  const hash = await digest(firefox, "sha512");
  check(readFileSync(sums, "utf8").split("\n").some(line => {
    const parts = line.trim().split(/\s+/);
    return parts.length === 2 && parts[0] === hash && parts[1] === path;
  }), "Firefox does not match Mozilla's signed digest.");
  const workerName = basename(new URL(workerUrl).pathname);
  check(/^[A-Za-z0-9._-]+\.tar\.gz$/.test(workerName), "Invalid worker archive name.");
  const worker = resolve(output, workerName);
  const manifest = resolve(output, "latest.json");
  if (mode === "sign") {
    mkdirSync(output, { recursive: true });
    check(!existsSync(worker) && !existsSync(manifest), "Choose a fresh output directory.");
    execFileSync("/usr/bin/tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner",
      "--exclude=__pycache__", "--exclude=*.pyc", "-czf", worker, "-C", resolve(input), "worker"]);
  }
  const data = { component: "browser", build, platform: "linux-x64", abi: "glibc-2.35", ai, wire: 1, renderer: "1",
    worker: await artifact(worker, workerUrl),
    firefox: { version: firefoxVersion, ...await artifact(firefox,
      "https://archive.mozilla.org/pub/firefox/releases/" + firefoxVersion + "/" + path) } };
  const temp = mkdtempSync(join(tmpdir(), "browser-release-"));
  try {
    extract(worker, temp, "worker");
    extract(firefox, temp, "firefox");
    for (const required of ["NOTICES", "bin/python3", "remote_tabs/libpixels.so", "remote_tabs/home.py", "bench/fixture.html"]) {
      check(statSync(join(temp, "worker", required)).size > 0, "Missing " + required);
    }
    const libs = readdirSync(join(temp, "worker/lib"));
    for (const lib of ["libdeflate.so.", "liblz4.so.1", "libjxl.so."]) {
      check(libs.some(file => file.startsWith(lib)), "Missing " + lib);
    }
    qualify(temp, resolve(tmpdir()), firefoxVersion);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  const bytes = Buffer.from(JSON.stringify(data));
  const envelope = mode === "sign" ? {
    payload: bytes.toString("base64"),
    signature: sign(null, bytes, readFileSync(process.env.NOSTREKA_AI_SIGNING_KEY)).toString("base64"),
  } : JSON.parse(readFileSync(manifest, "utf8"));
  check(JSON.stringify(validate(envelope, { key, build: ai.min })) === JSON.stringify(data), "Mismatched Browser inputs.");
  if (mode === "sign") writeFileSync(manifest, JSON.stringify(envelope) + "\n", { flag: "wx" });
}

if (import.meta.main) {
  process.umask(0o077);
  main(...process.argv.slice(2)).catch(error => {
    console.error("Browser release qualification failed.", error.message);
    process.exitCode = 1;
  });
}
