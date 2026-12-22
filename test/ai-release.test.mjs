// SPDX-License-Identifier: MPL-2.0
// Catches regressions in signed AI latest-feed verification, rollback rejection, up-to-date short-circuiting
// and reading the packaged engine's migration head.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { migrationHead, validate } from "../ai-release.mjs";

const REPO = "https://github.com/nostreka/nostreka/releases/download/";
const LATEST = "https://raw.githubusercontent.com/nostreka/nostreka/browser-updates/updates/ai/latest.json";

function makeSignedEnvelope(privateKey, { tag, build, linuxSha, darwinSha, origin = REPO }) {
  const bytes = Buffer.from(JSON.stringify({
    origin,
    tag,
    build,
    sha256: { "linux-x64": linuxSha, "darwin-arm64": darwinSha },
  }));
  return {
    payload: bytes.toString("base64"),
    signature: sign(null, bytes, privateKey).toString("base64"),
  };
}

// The one-line Browser installer must never update a sibling host, even on a retry.
test("piped Browser setup bootstraps separately and reuses a complete Browser offline", t => {
  const home = mkdtempSync(join(tmpdir(), "nostreka-browser-setup-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const executable = (path, body) => writeFileSync(join(home, path), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  const script = readFileSync(new URL("../docs/install-ai.sh", import.meta.url));
  const setup = () => spawnSync("/bin/sh", ["-s", "--", "setup", "--always-on", "--role", "browser"], {
    input: script, timeout: 10000, env: { HOME: home, XDG_DATA_HOME: home, PATH: `${home}:/usr/bin:/bin` },
  }).status;
  mkdirSync(join(home, "nostreka/ai"), { recursive: true });
  executable("nostreka/ai/nostreka-ai", "exit 35");
  writeFileSync(join(home, "nostreka/ai/release.json"), '{"build":1}');
  executable("uname", 'if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi');
  const sha = "a".repeat(64);
  const feed = makeSignedEnvelope(generateKeyPairSync("ed25519").privateKey, {
    tag: "ai-v0.1.0", build: 2, linuxSha: sha, darwinSha: sha,
  });
  writeFileSync(join(home, "feed"), JSON.stringify(feed));
  executable("curl", `while [ "$#" -gt 0 ] && [ "$1" != --output ]; do shift; done
case "$3" in
  */latest.json) cp "$HOME/feed" "$2" ;;
  */nostreka-ai-linux-x64.tar.gz) exit 43 ;;
  *) exit 44 ;;
esac`);
  assert.equal(setup(), 43, "request a Browser bootstrap archive even beside an older host");
  mkdirSync(join(home, "nostreka-browser/ai"), { recursive: true });
  executable("nostreka-browser/ai/nostreka-ai", '[ "$*" = "setup --always-on --role browser" ]');
  assert.equal(setup(), 43, "a partial installation still needs the current installer");
  mkdirSync(join(home, "nostreka-browser/runtime"));
  executable("curl", "exit 45");
  assert.equal(setup(), 0, "repeat setup with the installed Browser and no network");
});

test("validate accepts signed latest tag and rejects invalid tags, origins or signatures", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const sha = "a".repeat(64);
  const env = makeSignedEnvelope(privateKey, { tag: "ai-v0.1.0-alpha.10", build: 200, linuxSha: sha, darwinSha: sha });

  const parsed = validate(env, null, pubPem);
  assert.equal(parsed.tag, "ai-v0.1.0-alpha.10");
  assert.equal(parsed.build, 200);

  // Explicit tag mismatch must throw.
  assert.throws(() => validate(env, "ai-v0.1.0-alpha.9", pubPem));

  // Bad tag format for latest must throw.
  const badTag = makeSignedEnvelope(privateKey, { tag: "../escape", build: 200, linuxSha: sha, darwinSha: sha });
  assert.throws(() => validate(badTag, null, pubPem));

  // Wrong key must throw.
  const otherPub = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  assert.throws(() => validate(env, null, otherPub));
});

test("fetch and download --latest verify signatures, skip up-to-date downloads, and fetch newer archives", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "nostreka-airelease-"));
  const origFetch = globalThis.fetch;
  const origLog = console.log;
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" });
    const archiveBytes = Buffer.from("fake-tgz-payload");
    const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");
    const envelope = makeSignedEnvelope(privateKey, {
      tag: "ai-v0.1.0-alpha.10",
      build: 205,
      linuxSha: archiveSha,
      darwinSha: archiveSha,
    });
    const archiveUrl = `${REPO}ai-v0.1.0-alpha.10/nostreka-ai-linux-x64.tar.gz`;

    // Stage an isolated copy of ai-release.mjs alongside pubkey/platform/release.json.
    const root = join(tmp, "root");
    const out1 = join(tmp, "out1");
    const out2 = join(tmp, "out2");
    const out3 = join(tmp, "out3");
    for (const d of [root, out1, out2, out3]) {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(root, "ai-release.mjs"), readFileSync(new URL("../ai-release.mjs", import.meta.url)));
    writeFileSync(join(root, "nostreka-ai.pub.pem"), pubPem);
    writeFileSync(join(root, "platform"), "linux-x64");
    writeFileSync(join(root, "release.json"), JSON.stringify({ build: 205, key: pubPem }));

    const mod = await import(pathToFileURL(join(root, "ai-release.mjs")).href);

    let archiveDownloads = 0;
    globalThis.fetch = async (url) => {
      if (url === LATEST) {
        const res = new Response(JSON.stringify(envelope), { status: 200 });
        Object.defineProperty(res, "url", { value: LATEST });
        return res;
      }
      if (url === archiveUrl) {
        archiveDownloads += 1;
        const res = new Response(archiveBytes, { status: 200 });
        Object.defineProperty(res, "url", { value: archiveUrl });
        return res;
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const logs = [];
    console.log = (...args) => logs.push(args.join(" "));

    // 1. fetch with minBuild == current skips archive download.
    await mod.main("fetch", out1, "205");
    assert.deepEqual(logs.splice(0), ["up-to-date"]);
    assert.equal(archiveDownloads, 0);

    // 2. fetch without minBuild downloads and verifies archive.
    await mod.main("fetch", out2);
    assert.deepEqual(logs.splice(0), ["205"]);
    assert.equal(archiveDownloads, 1);
    assert.deepEqual(readFileSync(join(out2, "nostreka-ai-linux-x64.tar.gz")), archiveBytes);

    // 3. download --latest skips when current build >= latest.
    await mod.main("download", "--latest", out3);
    assert.deepEqual(logs.splice(0), ["up-to-date"]);
    assert.equal(archiveDownloads, 1);
  } finally {
    globalThis.fetch = origFetch;
    console.log = origLog;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("migrationHead reads the bundled engine's last migration and refuses an unrecognized bundle", () => {
  const tmp = mkdtempSync(join(tmpdir(), "nostreka-head-"));
  try {
    const bundle = (name, text) => {
      const dist = join(tmp, name);
      mkdirSync(dist);
      writeFileSync(join(dist, "Migrations-a1.mjs"), text);
      writeFileSync(join(dist, "Other-b2.mjs"), "const x=[[1,`Other`,y]];");
      return dist;
    };
    // Seszat 1.2.23 refers to each migration by a variable.
    assert.equal(migrationHead(bundle("eager", "D=[[1,`InitialSchema`,S],[2,`PerformanceIndexes`,C],[5,`PersonalWork`,E]],O=D.map(e=>e);")), 5);
    // The T3 Code v0.1.17 engine loads each migration lazily.
    const lazy = Array.from({ length: 35 }, (_, i) => `[${i + 1},"M${i + 1}",()=>import("./${i + 1}-x.mjs")]`).join(",")
      .replace('"M1"', '"InitialSchema"');
    assert.equal(migrationHead(bundle("lazy", `const D=[${lazy}];`)), 35);
    assert.throws(() => migrationHead(bundle("missing", "const D=[];")));
    assert.throws(() => migrationHead(bundle("unordered", "D=[[1,`InitialSchema`,S],[3,`B`,C],[2,`A`,E]]")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
