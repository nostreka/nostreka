// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { extract, stage, validate } from "../../browser/runtime.mjs";
import { nextRuntime } from "../../browser/runtime-release.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const release = { build: 53, key: publicKey.export({ type: "spki", format: "pem" }) };
const envelope = data => {
  const bytes = Buffer.from(JSON.stringify(data));
  return { payload: bytes.toString("base64"), signature: sign(null, bytes, privateKey).toString("base64") };
};

function archive(base, name) {
  return execFileSync("/usr/bin/bsdtar", ["-czf", "-", "-C", base, name], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
}

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "browser-feed-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const files = new Map();
  function artifact(name, url) {
    mkdirSync(join(base, name));
    writeFileSync(join(base, name, "file"), "payload");
    const bytes = archive(base, name);
    files.set(url, bytes);
    return { url, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  const data = { component: "browser", build: 3, platform: "linux-x64", abi: "glibc-2.35",
    ai: { min: 50, max: 55 }, wire: 1, renderer: "1",
    worker: artifact("worker", "https://github.com/nostreka/remote-tabs/releases/download/v3/worker.tar.gz"),
    firefox: { version: "162.0", ...artifact("firefox",
      "https://archive.mozilla.org/pub/firefox/releases/162.0/linux-x86_64/en-US/firefox-162.0.tar.xz") } };
  const request = async url => files.has(url) ? new Response(files.get(url)) : Response.json(envelope(data));
  return { base, data, files, request };
}

// Detects wrong-component, wrong-wire or replayed builds and truncated downloads becoming installed.
test("only complete signed compatible runtime inputs produce a staged manifest", async t => {
  const { base, data, files, request } = fixture(t);
  // bsdtar runs inside the destination, even when stage-pinned gets a relative path.
  const target = relative(process.cwd(), join(base, "staged"));
  for (const patch of [{ component: "ai" }, { wire: 2 }, { renderer: "2" }, { abi: "other" },
    { platform: "darwin-arm64" }, { ai: { min: 54, max: 60 } }]) {
    assert.throws(() => validate(envelope({ ...data, ...patch }), release));
  }
  assert.throws(() => validate({ ...envelope(data), signature: "AAAA" }, release));
  assert.equal(await stage(target, release, 3, request), 0);
  assert(!existsSync(target));
  assert.equal(await stage(target, release, 2, url => {
    assert(files.has(url), "a pinned image build must never consult latest");
    return request(url);
  }, envelope(data)), 3);
  assert.deepEqual(validate(JSON.parse(readFileSync(join(target, "browser.json"))), release), data);
  const bytes = files.get(data.firefox.url);
  for (const [i, bad] of [bytes.subarray(0, -1), Buffer.alloc(bytes.length), Buffer.concat([bytes, bytes])].entries()) {
    files.set(data.firefox.url, bad);
    const interrupted = join(base, "interrupted-" + i);
    await assert.rejects(stage(interrupted, release, 2, request));
    assert(!existsSync(interrupted), "a failed download must leave the pinned path reusable");
    assert.equal(readFileSync(join(target, "firefox/file"), "utf8"), "payload");
  }
  files.set(data.firefox.url, bytes);
  assert.equal(await stage(join(base, "interrupted-0"), release, 2, request), 3);
  await assert.rejects(stage(target, release, 2, request), { code: "EEXIST" });
  assert.deepEqual(validate(JSON.parse(readFileSync(join(target, "browser.json"))), release), data);
});

// Rejects an archive that would let the worker follow a link outside the signed tree.
test("worker extraction rejects escaping links", t => {
  const { base } = fixture(t);
  const dest = join(base, "extracted");
  mkdirSync(dest);
  writeFileSync(join(dest, "outside"), "unchanged");
  symlinkSync("../outside", join(base, "worker/escape"));
  const file = join(base, "unsafe.tar.gz");
  writeFileSync(file, archive(base, "worker"));
  assert.throws(() => extract(file, dest, "worker"));
  assert.equal(readFileSync(join(dest, "outside"), "utf8"), "unchanged");
});

// Detects an AI release that strands Browser hosts, publishes an unreleased worker or reuses a number.
test("an AI release extends the public runtime and every manifest gets a new number", () => {
  const worker = { url: "worker-6" }, firefox = { version: "162.0" };
  const current = { component: "browser", build: 19, ai: { min: 875, max: 1132 }, worker, firefox };
  const pins = { build: 21, minAiBuild: 900, worker: { url: "worker-7" }, firefox };
  assert.equal(nextRuntime(current, 1132), null);
  const first = nextRuntime(current, 1202);
  assert.deepEqual(first, { ...current, build: 20, ai: { min: 875, max: 1202 } });
  assert.equal(nextRuntime(first, 1250, pins).build, 21);
  const second = nextRuntime(first, 1222);
  const next = nextRuntime(second, 1210, pins);
  assert.deepEqual([second.build, next.build, next.worker.url, next.ai], [21, 22, "worker-7", { min: 900, max: 1222 }]);
  assert.throws(() => nextRuntime(current, NaN));
});
