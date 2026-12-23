// SPDX-License-Identifier: MPL-2.0
// Qualification machine, as an unprivileged Linux x64 user:
// node browser/runtime-release.mjs sign|verify SPEC.json INPUTS OUTPUT
// SPEC = {build, ai:{min,max}, workerUrl, firefoxVersion}. INPUTS contains
// worker/ (relocatable Python, native libraries and notices, Remote Tabs and
// bench/fixture.html), firefox-VERSION.tar.xz and Mozilla SHA512SUMS{,.asc}.
// Pin the trusted Mozilla release keyring outside INPUTS. No network or upload.
// firefox-release.mjs tries new Firefox releases with the published worker:
// node browser/runtime-release.mjs try VERSION INPUTS RUNTIME
// The release workflows use GitHub. Only publish changes anything there:
// AI_BUILD=N node browser/runtime-release.mjs prepare pinned|public
// node browser/runtime-release.mjs sign-prepared
// node browser/runtime-release.mjs publish latest.json
import { createHash, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { download, extract, qualify, sandbox, validate } from "./runtime.mjs";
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

const feed = "repos/nostreka/nostreka/contents/updates/browser/latest.json";
const gh = (...args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
const publicKey = () => readFileSync(new URL("../updates/nostreka-ai.pub.pem", import.meta.url), "utf8");

// Check the signature and both ends of the range.
function verified(envelope) {
  const { ai } = JSON.parse(Buffer.from(envelope.payload, "base64"));
  validate(envelope, { key: publicKey(), build: ai.min });
  return validate(envelope, { key: publicKey(), build: ai.max });
}

// GitHub's API, unlike the raw address that hosts read, has no cache.
function published() {
  const { sha, content } = gh(feed + "?ref=browser-updates");
  const text = Buffer.from(content, "base64").toString();
  return { sha, text, data: verified(JSON.parse(text)) };
}

// Hosts take a manifest only if its number is higher. Always counting on from
// the public one keeps an AI release and a new worker from using the same number.
// An AI release passes no pins and extends the public runtime, because a newer
// worker on main may still wait for its desktop. Null means nothing to sign.
export function nextRuntime(current, aiBuild, pins) {
  check(Number.isSafeInteger(aiBuild) && aiBuild >= (pins?.minAiBuild ?? current.ai.min), "Invalid AI build.");
  const build = Math.max(pins?.build ?? 0, current.build + 1);
  // Never take the runtime away from an AI build that is already covered.
  const max = Math.max(aiBuild, current.ai.max);
  if (pins) return runtime(build, { min: pins.minAiBuild, max }, pins.worker, pins.firefox);
  return max === current.ai.max ? null : { ...current, build, ai: { ...current.ai, max } };
}

// The release workflows sign only reviewed pins or a runtime that is already
// public. Only sign-prepared sees the private key, and it reads no network.
async function release(mode, source) {
  if (mode === "prepare") {
    check(["pinned", "public"].includes(source), "Prepare the pinned or the public runtime.");
    const pins = JSON.parse(readFileSync(new URL("./qualified.json", import.meta.url)));
    const { data: current } = published();
    const name = ({ worker, firefox }) => worker.url.split("/").at(-2) + " with Firefox " + firefox.version;
    if (source === "public" && (pins.worker.sha256 !== current.worker.sha256 || pins.firefox.sha256 !== current.firefox.sha256)) {
      console.log(`main pins ${name(pins)}, which is not public yet. This release keeps ${name(current)}.`);
    }
    const data = nextRuntime(current, Number(process.env.AI_BUILD), source === "pinned" ? pins : undefined);
    if (!data) return console.log(`Browser runtime ${current.build} already covers AI build ${process.env.AI_BUILD}.`);
    const temp = mkdtempSync(join(tmpdir(), "browser-release-"));
    try {
      for (const part of ["worker", "firefox"]) await download(data[part], join(temp, part));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    writeFileSync("runtime.json", JSON.stringify(data), { flag: "wx" });
    console.log(`Browser runtime ${data.build}: ${name(data)}, AI builds ${data.ai.min} through ${data.ai.max}.`);
  } else if (mode === "sign-prepared") {
    const envelope = signed(readFileSync("runtime.json"), Buffer.from(process.env.NOSTREKA_AI_SIGNING_KEY_B64, "base64"));
    verified(envelope);
    writeFileSync("latest.json", JSON.stringify(envelope) + "\n", { flag: "wx" });
  } else {
    const text = readFileSync(source, "utf8");
    const { build, ai } = verified(JSON.parse(text));
    const { sha, data: current } = published();
    check(build > current.build && ai.max >= current.ai.max,
      `Browser runtime ${current.build} for AI builds up to ${current.ai.max} is already public. Sign again.`);
    // GitHub refuses the change if somebody else published since that read.
    gh("-X", "PUT", feed, "-f", "branch=browser-updates", "-f", "sha=" + sha, "-f", "content=" + Buffer.from(text).toString("base64"),
      "-f", `message=Publish Browser runtime ${build} for AI builds ${ai.min} through ${ai.max}`);
    check(published().text === text, "The published Browser runtime differs. Check browser-updates.");
    console.log(`Published Browser runtime ${build} for AI builds ${ai.min} through ${ai.max}.`);
  }
}

async function main(mode, spec, input, output) {
  if (["prepare", "sign-prepared", "publish"].includes(mode)) return release(mode, spec);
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
