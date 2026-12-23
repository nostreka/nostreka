// SPDX-License-Identifier: MPL-2.0
// Qualification machine, as an unprivileged Linux x64 user:
// node browser/runtime-release.mjs sign|verify SPEC.json INPUTS OUTPUT
// SPEC = {build, ai:{min,max}, workerUrl, firefoxVersion}. INPUTS contains
// worker/ (relocatable Python, native libraries and notices, Remote Tabs and
// bench/fixture.html), firefox-VERSION.tar.xz and Mozilla SHA512SUMS{,.asc}.
// Pin the trusted Mozilla release keyring outside INPUTS. No network or upload.
// firefox-release.mjs tries new Firefox releases with the published worker:
// node browser/runtime-release.mjs try VERSION INPUTS RUNTIME
import { createHash, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { extract, qualify, sandbox, validate } from "./runtime.mjs";
import { verifyWorker } from "./assemble-worker.mjs";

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

function runtime(build, ai, worker, firefox) {
  return { component: "browser", build, platform: "linux-x64", abi: "glibc-2.35", ai, wire: 1, renderer: "1",
    worker, firefox };
}

function signed(bytes, key) {
  return { payload: bytes.toString("base64"), signature: sign(null, bytes, key).toString("base64") };
}

// Return the Firefox archive once Mozilla's signed checksums vouch for it.
async function mozilla(input, version) {
  const name = "firefox-" + version + ".tar.xz";
  const firefox = resolve(input, name);
  const sums = resolve(input, "SHA512SUMS");
  execFileSync("/usr/bin/gpgv", ["--keyring", resolve(process.env.MOZILLA_RELEASE_KEYRING), sums + ".asc", sums]);
  const hash = await digest(firefox, "sha512");
  check(readFileSync(sums, "utf8").split("\n").some(line => {
    const parts = line.trim().split(/\s+/);
    return parts.length === 2 && parts[0] === hash && parts[1] === "linux-x86_64/en-US/" + name;
  }), "Firefox does not match Mozilla's signed digest.");
  return firefox;
}

// Extract both archives into an empty directory and run them in the release sandbox.
function trial(worker, firefox, version, temp) {
  extract(worker, temp, "worker");
  verifyWorker(join(temp, "worker"));
  extract(firefox, temp, "firefox");
  // The offline page uses Tab directly. Also exercise the actual service
  // import and interpreter from the relocated archive before signing.
  const state = mkdtempSync(join(temp, "state-"));
  execFileSync("/usr/bin/bwrap", ["--unshare-net", ...sandbox(temp, state), "-c", [
    "import sys, remote_tabs.service",
    "if sys.implementation.name != 'cpython' or sys.version_info < (3, 11) or sys.base_prefix != '/runtime/worker':",
    "    raise RuntimeError('Relocatable CPython 3.11+ required')",
  ].join("\n")],
    { timeout: 30000, stdio: ["ignore", "inherit", "inherit"] });
  qualify(temp, resolve(tmpdir()), version);
}

async function main(mode, spec, input, output) {
  if (mode === "sign-pinned") {
    // The protected release job signs only reviewed, qualified inputs from this checkout.
    const { build, minAiBuild, worker, firefox } = JSON.parse(readFileSync(new URL("./qualified.json", import.meta.url)));
    // A host must be able to install this runtime before it switches AI builds.
    const ai = { min: minAiBuild, max: Number(process.env.AI_BUILD) };
    const data = runtime(build, ai, worker, firefox);
    const key = readFileSync(new URL("../updates/nostreka-ai.pub.pem", import.meta.url), "utf8");
    const envelope = signed(Buffer.from(JSON.stringify(data)), Buffer.from(process.env.NOSTREKA_AI_SIGNING_KEY_B64, "base64"));
    validate(envelope, { key, build: ai.min });
    validate(envelope, { key, build: ai.max });
    writeFileSync("latest.json", JSON.stringify(envelope) + "\n", { flag: "wx" });
    return;
  }
  check(["sign", "verify", "try"].includes(mode) && process.platform === "linux" && process.arch === "x64" && process.getuid() !== 0,
    "Run sign, verify or try as an unprivileged Linux x86-64 user.");
  if (mode === "try") {
    // A beta calls itself by the version it leads to.
    trial(resolve(input, "worker.tar.gz"), await mozilla(input, spec), spec.replace(/b\d+$/, ""), output);
    return;
  }
  const { build, ai, workerUrl, firefoxVersion } = JSON.parse(readFileSync(spec, "utf8"));
  const key = readFileSync(process.env.NOSTREKA_AI_UPDATE_KEY, "utf8");
  check(/^\d+(?:\.\d+){1,3}(?:esr)?$/.test(firefoxVersion), "Invalid Firefox version.");
  const firefox = await mozilla(input, firefoxVersion);
  const workerName = basename(new URL(workerUrl).pathname);
  check(/^[A-Za-z0-9._-]+\.tar\.gz$/.test(workerName), "Invalid worker archive name.");
  const worker = resolve(output, workerName);
  const manifest = resolve(output, "latest.json");
  if (mode === "sign") {
    verifyWorker(resolve(input, "worker"));
    mkdirSync(output, { recursive: true });
    check(!existsSync(worker) && !existsSync(manifest), "Choose a fresh output directory.");
    execFileSync("/usr/bin/tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner",
      "--format=gnu", "--mode=u=rwX,go=rX", "--exclude=__pycache__", "--exclude=*.pyc",
      "-czf", worker, "-C", resolve(input), "worker"], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
  }
  const data = runtime(build, ai, await artifact(worker, workerUrl), { version: firefoxVersion, ...await artifact(firefox,
    "https://archive.mozilla.org/pub/firefox/releases/" + firefoxVersion + "/linux-x86_64/en-US/" + basename(firefox)) });
  const temp = mkdtempSync(join(tmpdir(), "browser-release-"));
  try {
    trial(worker, firefox, firefoxVersion, temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  const bytes = Buffer.from(JSON.stringify(data));
  const envelope = mode === "sign" ? signed(bytes, readFileSync(process.env.NOSTREKA_AI_SIGNING_KEY))
    : JSON.parse(readFileSync(manifest, "utf8"));
  check(JSON.stringify(validate(envelope, { key, build: ai.min })) === JSON.stringify(data), "Mismatched Browser inputs.");
  if (mode === "sign") writeFileSync(manifest, JSON.stringify(envelope) + "\n", { flag: "wx" });
}

if (import.meta.main) {
  process.umask(0o077);
  main(...process.argv.slice(2)).catch(error => {
    // The output above explains a failed command. Its arguments include the whole fixture.
    console.error("Browser release qualification failed.", error.message.replace(/^(Command failed: \S+).*/s, "$1"));
    process.exitCode = 1;
  });
}
