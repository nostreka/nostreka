// SPDX-License-Identifier: MPL-2.0
// Tests fetching and verifying signed Nostreka AI releases and Linux amd64 OCI archives
// for Kottos (N02): valid packages, swapped/tampered images, commit mismatches, missing
// source identifiers, and abort/error cleanup.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promoteLatest, promoteRelease } from "../kottos/promote.mjs";
import {
  DEFAULT_LATEST_URL,
  MANIFEST_FILE_NAME,
  METADATA_FILE_NAME,
  OCI_ASSET_NAME,
  ReleaseVerificationError,
  prepareRelease,
  unpackRelease,
  verifyLocalRelease,
  verifyOciArchive,
  verifyReleaseManifest,
} from "../kottos/release.mjs";

const REPO = "https://github.com/nostreka/nostreka/releases/download/";
const SCRIPT_PATH = new URL("../kottos/release.mjs", import.meta.url).pathname;

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeOciArchive(dir, name, {
  commit = "1".repeat(40),
  os = "linux",
  architecture = "amd64",
  refAnnotation = commit,
  tamperConfigDigest = false,
  omitLayerBlob = false,
  layoutVersion = "1.0.0",
  files,
} = {}) {
  const stage = mkdtempSync(join(dir, "oci-build-"));
  try {
    const blobsDir = join(stage, "blobs/sha256");
    mkdirSync(blobsDir, { recursive: true });

    let layerBytes = Buffer.from(`fake-layer-for-${commit}-${os}-${architecture}`);
    if (files) {
      const root = join(stage, "layer");
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      layerBytes = execFileSync("tar", ["-cz", "-C", root, ...readdirSync(root)]);
    }
    const layerHex = sha256Hex(layerBytes);
    if (!omitLayerBlob) {
      writeFileSync(join(blobsDir, layerHex), layerBytes);
    }

    const configBytes = Buffer.from(
      JSON.stringify({
        architecture,
        os,
        config: {
          Labels: {
            "org.opencontainers.image.revision": commit,
          },
          Entrypoint: ["/opt/nostreka-ai/nostreka-ai"],
          WorkingDir: "/work",
          User: "1000:1000",
        },
      }),
    );
    const configHex = sha256Hex(configBytes);
    writeFileSync(join(blobsDir, configHex), tamperConfigDigest ? Buffer.from("x".repeat(configBytes.length)) : configBytes);

    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: `sha256:${configHex}`,
          size: configBytes.length,
        },
        layers: [
          {
            mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
            digest: `sha256:${layerHex}`,
            size: layerBytes.length,
          },
        ],
      }),
    );
    const manifestHex = sha256Hex(manifestBytes);
    writeFileSync(join(blobsDir, manifestHex), manifestBytes);

    writeFileSync(join(stage, "oci-layout"), JSON.stringify({ imageLayoutVersion: layoutVersion }));
    writeFileSync(
      join(stage, "index.json"),
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: `sha256:${manifestHex}`,
            size: manifestBytes.length,
            annotations: {
              "io.containerd.image.name": `docker.io/library/nostreka-ai:${refAnnotation}`,
              "org.opencontainers.image.ref.name": refAnnotation,
            },
          },
        ],
      }),
    );

    const archivePath = join(dir, name);
    execFileSync("tar", ["-czf", archivePath, "-C", stage, "oci-layout", "index.json", "blobs"]);
    const archiveBytes = readFileSync(archivePath);
    return {
      archivePath,
      archiveBytes,
      archiveSha256: sha256Hex(archiveBytes),
      manifestDigest: `sha256:${manifestHex}`,
      configDigest: `sha256:${configHex}`,
      layerDigest: `sha256:${layerHex}`,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function makeSignedRelease(privateKey, {
  tag = "ai-v0.1.0-alpha.200",
  build = 2500,
  commit = "1".repeat(40),
  ociSha256,
  sources,
  includeAssets = true,
} = {}) {
  const linuxSha = "a".repeat(64);
  const darwinSha = "b".repeat(64);
  const payloadObj = {
    origin: REPO,
    tag,
    build,
    commit,
    sha256: { "linux-x64": linuxSha, "darwin-arm64": darwinSha },
  };
  if (includeAssets) {
    payloadObj.assets = {
      [`nostreka-ai-${commit}-source.tar`]: "c".repeat(64),
      "nostreka-ai-darwin-arm64.tar.gz": darwinSha,
      [OCI_ASSET_NAME]: ociSha256,
      "nostreka-ai-linux-x64.tar.gz": linuxSha,
      "system-packages.tsv": "d".repeat(64),
      "system-sources.tar": "e".repeat(64),
    };
  }
  payloadObj.sources = sources ?? {
    seszat: {
      repository: "nostreka/seszat",
      version: "1.2.98",
      commit: "2".repeat(40),
      sha256: { "seszat-server-1.2.98.tgz": "f".repeat(64) },
    },
    tasks: {
      repository: "nostreka/tasks",
      version: "0.2.3",
      commit: "3".repeat(40),
      sha256: { "ntsk-linux-x64.tar.gz": "9".repeat(64) },
    },
  };
  const bytes = Buffer.from(JSON.stringify(payloadObj));
  return {
    payload: bytes.toString("base64"),
    signature: sign(null, bytes, privateKey).toString("base64"),
  };
}

function makeMockFetch(routes) {
  return async (url, { signal } = {}) => {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const handler = routes[url];
    if (!handler) {
      return new Response("Not Found", { status: 404 });
    }
    return handler(url, { signal });
  };
}

test("prepareRelease fetches, verifies, reports exact digests, and reuses verified archive on repeat", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "kottos-n02-valid-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(tmp, "ai.pub.pem");
  writeFileSync(keyPath, publicKey.export({ type: "spki", format: "pem" }));

  const commit = "a1b2c3d4".repeat(5);
  const tag = "ai-v0.1.0-alpha.201";
  const oci = makeOciArchive(tmp, "good.oci.tar.gz", { commit });
  const envelope = makeSignedRelease(privateKey, { tag, build: 2501, commit, ociSha256: oci.archiveSha256 });

  const ociUrl = `${REPO}${tag}/${OCI_ASSET_NAME}`;
  let ociDownloads = 0;
  const fetchImpl = makeMockFetch({
    [DEFAULT_LATEST_URL]: () => {
      const res = new Response(JSON.stringify(envelope), { status: 200 });
      Object.defineProperty(res, "url", { value: DEFAULT_LATEST_URL });
      return res;
    },
    [ociUrl]: () => {
      ociDownloads += 1;
      const res = new Response(oci.archiveBytes, { status: 200 });
      Object.defineProperty(res, "url", { value: ociUrl });
      return res;
    },
  });

  const outDir = join(tmp, "prepared");
  const result = await prepareRelease({ outDir, expectedCommit: commit, keyPath, fetchImpl });

  assert.equal(result.ok, true);
  assert.equal(result.tag, tag);
  assert.equal(result.build, 2501);
  assert.equal(result.commit, commit);
  assert.equal(result.platform, "linux/amd64");
  assert.equal(result.reused_archive, false);
  assert.equal(result.oci.archive_sha256, oci.archiveSha256);
  assert.equal(result.oci.archive_digest, `sha256:${oci.archiveSha256}`);
  assert.equal(result.oci.manifest_digest, oci.manifestDigest);
  assert.equal(result.oci.config_digest, oci.configDigest);
  assert.equal(result.oci.image_revision, commit);
  assert.deepEqual(result.oci.layers, [oci.layerDigest]);
  assert.equal(result.sources.seszat.commit, "2".repeat(40));
  assert.equal(result.sources.tasks.commit, "3".repeat(40));
  assert.equal(ociDownloads, 1);

  // No staging directory left behind.
  assert.deepEqual(
    readdirSync(outDir).sort(),
    [MANIFEST_FILE_NAME, OCI_ASSET_NAME, METADATA_FILE_NAME].sort(),
  );
  const writtenMeta = JSON.parse(readFileSync(join(outDir, METADATA_FILE_NAME), "utf8"));
  assert.equal(writtenMeta.oci.manifest_digest, oci.manifestDigest);

  // Repeat run reuses the verified OCI archive without re-downloading.
  const repeat = await prepareRelease({ outDir, expectedCommit: commit, keyPath, fetchImpl });
  assert.equal(repeat.reused_archive, true);
  assert.equal(repeat.oci.manifest_digest, oci.manifestDigest);
  assert.equal(ociDownloads, 1);

  // Offline CLI verify succeeds and emits the same exact digests.
  const cliOut = JSON.parse(
    execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "verify",
        "--manifest",
        join(outDir, MANIFEST_FILE_NAME),
        "--oci",
        join(outDir, OCI_ASSET_NAME),
        "--tag",
        tag,
        "--expected-commit",
        commit,
        "--key",
        keyPath,
      ],
      { encoding: "utf8" },
    ),
  );
  assert.equal(cliOut.ok, true);
  assert.equal(cliOut.oci.manifest_digest, oci.manifestDigest);
  assert.equal(cliOut.oci.config_digest, oci.configDigest);
});

test("rejects swapped OCI archive and cleans up staging directory", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "kottos-n02-swapped-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(tmp, "ai.pub.pem");
  writeFileSync(keyPath, publicKey.export({ type: "spki", format: "pem" }));

  const commit = "1".repeat(40);
  const tag = "ai-v0.1.0-alpha.202";
  const goodOci = makeOciArchive(tmp, "good.oci.tar.gz", { commit });
  const swappedOci = makeOciArchive(tmp, "swapped.oci.tar.gz", { commit: "9".repeat(40) });
  const envelope = makeSignedRelease(privateKey, { tag, build: 2502, commit, ociSha256: goodOci.archiveSha256 });

  const ociUrl = `${REPO}${tag}/${OCI_ASSET_NAME}`;
  const fetchImpl = makeMockFetch({
    [DEFAULT_LATEST_URL]: () => {
      const res = new Response(JSON.stringify(envelope), { status: 200 });
      Object.defineProperty(res, "url", { value: DEFAULT_LATEST_URL });
      return res;
    },
    [ociUrl]: () => {
      // Serve a different OCI image than the one signed in the manifest.
      const res = new Response(swappedOci.archiveBytes, { status: 200 });
      Object.defineProperty(res, "url", { value: ociUrl });
      return res;
    },
  });

  const outDir = join(tmp, "prepared");
  await assert.rejects(
    () => prepareRelease({ outDir, keyPath, fetchImpl }),
    (err) => err instanceof ReleaseVerificationError && err.code === "oci_archive_digest_mismatch",
  );
  // Output directory must remain completely clean (no partial files, no staging dir).
  assert.deepEqual(readdirSync(outDir), []);
});

test("rejects mismatched commits (expected commit, OCI revision label, and index annotation)", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "kottos-n02-commit-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(tmp, "ai.pub.pem");
  writeFileSync(keyPath, publicKey.export({ type: "spki", format: "pem" }));

  const manifestCommit = "1".repeat(40);
  const wrongCommit = "2".repeat(40);

  // 1. OCI config revision label disagrees with signed manifest commit.
  const wrongLabelOci = makeOciArchive(tmp, "wrong-label.oci.tar.gz", {
    commit: wrongCommit,
    refAnnotation: manifestCommit,
  });
  const env1 = makeSignedRelease(privateKey, {
    tag: "ai-v0.1.0-alpha.203",
    build: 2503,
    commit: manifestCommit,
    ociSha256: wrongLabelOci.archiveSha256,
  });
  const m1Path = join(tmp, "m1.json");
  writeFileSync(m1Path, JSON.stringify(env1));

  await assert.rejects(
    () => verifyLocalRelease({ manifestPath: m1Path, ociPath: wrongLabelOci.archivePath, keyPath }),
    (err) => err instanceof ReleaseVerificationError && err.code === "oci_commit_mismatch",
  );

  // 2. index.json annotation disagrees with signed manifest commit.
  const wrongAnnotationOci = makeOciArchive(tmp, "wrong-ref.oci.tar.gz", {
    commit: manifestCommit,
    refAnnotation: wrongCommit,
  });
  const env2 = makeSignedRelease(privateKey, {
    tag: "ai-v0.1.0-alpha.204",
    build: 2504,
    commit: manifestCommit,
    ociSha256: wrongAnnotationOci.archiveSha256,
  });
  const m2Path = join(tmp, "m2.json");
  writeFileSync(m2Path, JSON.stringify(env2));

  await assert.rejects(
    () => verifyLocalRelease({ manifestPath: m2Path, ociPath: wrongAnnotationOci.archivePath, keyPath }),
    (err) => err instanceof ReleaseVerificationError && err.code === "oci_ref_commit_mismatch",
  );

  // 3. Valid package rejected when --expected-commit asks for a different commit.
  const goodOci = makeOciArchive(tmp, "good.oci.tar.gz", { commit: manifestCommit });
  const env3 = makeSignedRelease(privateKey, {
    tag: "ai-v0.1.0-alpha.205",
    build: 2505,
    commit: manifestCommit,
    ociSha256: goodOci.archiveSha256,
  });
  const m3Path = join(tmp, "m3.json");
  writeFileSync(m3Path, JSON.stringify(env3));

  await assert.rejects(
    () =>
      verifyLocalRelease({
        manifestPath: m3Path,
        ociPath: goodOci.archivePath,
        expectedCommit: wrongCommit,
        keyPath,
      }),
    (err) => err instanceof ReleaseVerificationError && err.code === "commit_mismatch",
  );
});

test("rejects wrong platform, tampered internal OCI blob, missing layer, bad signature, and incomplete sources", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "kottos-n02-neg-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const otherPubPem = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  const commit = "4".repeat(40);

  // Wrong platform (linux/arm64).
  const arm64Oci = makeOciArchive(tmp, "arm64.oci.tar.gz", { commit, architecture: "arm64" });
  await assert.rejects(
    () => verifyOciArchive(arm64Oci.archivePath, { expectedArchiveSha256: arm64Oci.archiveSha256, expectedCommit: commit }),
    (err) => err instanceof ReleaseVerificationError && err.code === "oci_platform_mismatch",
  );

  // Tampered config blob inside OCI archive.
  const badBlobOci = makeOciArchive(tmp, "badblob.oci.tar.gz", { commit, tamperConfigDigest: true });
  await assert.rejects(
    () => verifyOciArchive(badBlobOci.archivePath, { expectedArchiveSha256: badBlobOci.archiveSha256, expectedCommit: commit }),
    (err) => err instanceof ReleaseVerificationError && err.code === "oci_blob_digest_mismatch",
  );

  // Missing layer blob inside OCI archive.
  const missingLayerOci = makeOciArchive(tmp, "nolayer.oci.tar.gz", { commit, omitLayerBlob: true });
  await assert.rejects(
    () =>
      verifyOciArchive(missingLayerOci.archivePath, {
        expectedArchiveSha256: missingLayerOci.archiveSha256,
        expectedCommit: commit,
      }),
    (err) => err instanceof ReleaseVerificationError && err.code === "oci_missing_layer",
  );

  // Invalid signature (wrong public key).
  const goodEnv = makeSignedRelease(privateKey, { commit, ociSha256: "a".repeat(64) });
  assert.throws(
    () => verifyReleaseManifest(goodEnv, { publicKeyPem: otherPubPem }),
    (err) => err instanceof ReleaseVerificationError && err.code === "manifest_signature_invalid",
  );

  // Missing commit (legacy manifest).
  const noCommitEnv = makeSignedRelease(privateKey, { commit: null, includeAssets: false });
  assert.throws(
    () => verifyReleaseManifest(noCommitEnv, { publicKeyPem: pubPem }),
    (err) => err instanceof ReleaseVerificationError && err.code === "missing_source_commit",
  );

  // Missing tasks source provenance.
  const missingTasksEnv = makeSignedRelease(privateKey, {
    commit,
    ociSha256: "a".repeat(64),
    sources: {
      seszat: {
        repository: "nostreka/seszat",
        version: "1.2.98",
        commit: "2".repeat(40),
        sha256: { "seszat-server-1.2.98.tgz": "f".repeat(64) },
      },
    },
  });
  assert.throws(
    () => verifyReleaseManifest(missingTasksEnv, { publicKeyPem: pubPem }),
    (err) => err instanceof ReleaseVerificationError && err.code === "missing_source_provenance",
  );
});

test("aborting during download cancels cleanly and leaves no staging artifacts", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "kottos-n02-abort-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(tmp, "ai.pub.pem");
  writeFileSync(keyPath, publicKey.export({ type: "spki", format: "pem" }));

  const commit = "5".repeat(40);
  const tag = "ai-v0.1.0-alpha.206";
  const envelope = makeSignedRelease(privateKey, { tag, build: 2506, commit, ociSha256: "a".repeat(64) });
  const ociUrl = `${REPO}${tag}/${OCI_ASSET_NAME}`;

  const controller = new AbortController();
  const fetchImpl = makeMockFetch({
    [DEFAULT_LATEST_URL]: () => {
      const res = new Response(JSON.stringify(envelope), { status: 200 });
      Object.defineProperty(res, "url", { value: DEFAULT_LATEST_URL });
      return res;
    },
    [ociUrl]: (_url, { signal }) => {
      const stream = new ReadableStream({
        start(streamController) {
          streamController.enqueue(new Uint8Array([1, 2, 3, 4]));
          controller.abort();
        },
      });
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const res = new Response(stream, { status: 200 });
      Object.defineProperty(res, "url", { value: ociUrl });
      return res;
    },
  });

  const outDir = join(tmp, "prepared");
  await assert.rejects(
    () => prepareRelease({ outDir, keyPath, fetchImpl, signal: controller.signal }),
    (err) => err instanceof ReleaseVerificationError && err.code === "aborted",
  );
  assert.deepEqual(readdirSync(outDir), []);
});

test("CLI rejects unknown options before downloading or verifying", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "kottos-n02-cli-opts-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(tmp, "ai.pub.pem");
  writeFileSync(keyPath, publicKey.export({ type: "spki", format: "pem" }));

  const commit = "6".repeat(40);
  const wrongCommit = "7".repeat(40);
  const tag = "ai-v0.1.0-alpha.207";
  const oci = makeOciArchive(tmp, "valid.oci.tar.gz", { commit });
  const envelope = makeSignedRelease(privateKey, { tag, build: 2507, commit, ociSha256: oci.archiveSha256 });
  const manifestPath = join(tmp, MANIFEST_FILE_NAME);
  writeFileSync(manifestPath, JSON.stringify(envelope));

  // verify with an unknown constraint (--commit instead of --expected-commit) must fail.
  const verifyRun = spawnSync(
    process.execPath,
    [
      SCRIPT_PATH,
      "verify",
      "--manifest",
      manifestPath,
      "--oci",
      oci.archivePath,
      "--key",
      keyPath,
      "--commit",
      wrongCommit,
    ],
    { encoding: "utf8" },
  );
  assert.equal(verifyRun.status, 1);
  const verifyErr = JSON.parse(verifyRun.stderr);
  assert.equal(verifyErr.ok, false);
  assert.equal(verifyErr.error.code, "invalid_arguments");

  // prepare with a mistyped option (--expected-comit) must fail before touching --out or network.
  const outDir = join(tmp, "should-not-exist");
  const prepareRun = spawnSync(
    process.execPath,
    [
      SCRIPT_PATH,
      "prepare",
      "--out",
      outDir,
      "--expected-comit",
      wrongCommit,
    ],
    { encoding: "utf8" },
  );
  assert.equal(prepareRun.status, 1);
  const prepareErr = JSON.parse(prepareRun.stderr);
  assert.equal(prepareErr.ok, false);
  assert.equal(prepareErr.error.code, "invalid_arguments");
  assert.throws(() => readdirSync(outDir), { code: "ENOENT" });
});

test("unpackRelease takes only the application, replaces an earlier one and keeps it when it fails", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "kottos-n03-unpack-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(tmp, "ai.pub.pem");
  writeFileSync(keyPath, publicKey.export({ type: "spki", format: "pem" }));

  const place = (commit, files) => {
    const oci = makeOciArchive(tmp, OCI_ASSET_NAME, { commit, files });
    writeFileSync(join(tmp, MANIFEST_FILE_NAME), JSON.stringify(makeSignedRelease(privateKey, { commit, ociSha256: oci.archiveSha256 })));
    return oci;
  };
  const app = join(tmp, "nostreka-ai");
  const leftovers = () => readdirSync(tmp).filter(name => name.startsWith(".kottos-staging-"));

  const first = place("8".repeat(40), { "opt/nostreka-ai/nostreka-ai": "one", "opt/nostreka-ai/old": "x", "etc/passwd": "no" });
  const result = await unpackRelease({ releaseDir: tmp, keyPath });
  assert.equal(result.manifest_digest, first.manifestDigest);
  assert.equal(result.application, app);
  assert.deepEqual(readdirSync(app).sort(), ["nostreka-ai", "old"]);

  place("9".repeat(40), { "opt/nostreka-ai/nostreka-ai": "two" });
  await unpackRelease({ releaseDir: tmp, keyPath });
  assert.deepEqual(readdirSync(app), ["nostreka-ai"]);
  assert.equal(readFileSync(join(app, "nostreka-ai"), "utf8"), "two");

  for (const [files, code] of [
    [{ "etc/passwd": "no" }, "oci_missing_application"],
    [{ "opt/nostreka-ai/nostreka-ai": "three", "opt/nostreka-ai/.wh.old": "" }, "oci_unsupported_layer"],
  ]) {
    place("7".repeat(40), files);
    await assert.rejects(unpackRelease({ releaseDir: tmp, keyPath }), error => error.code === code);
  }
  place("7".repeat(40), { "opt/nostreka-ai/nostreka-ai": "three" });
  writeFileSync(join(tmp, OCI_ASSET_NAME), "swapped");
  await assert.rejects(unpackRelease({ releaseDir: tmp, keyPath }), error => error.code === "oci_archive_digest_mismatch");
  await assert.rejects(unpackRelease({ releaseDir: tmp, keyPath, signal: AbortSignal.abort() }), error => error.code === "aborted");

  assert.equal(readFileSync(join(app, "nostreka-ai"), "utf8"), "two");
  assert.deepEqual(leftovers(), []);
  assert.equal(existsSync(join(tmp, "opt")), false);
});

test("promotion verifies a private image, rechecks raced builds and closes the probe on interruption", async t => {
  const dir = mkdtempSync(join(tmpdir(), "kottos-promote-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(dir, "ai.pub.pem");
  writeFileSync(keyPath, publicKey.export({ type: "spki", format: "pem" }));
  const commit = "1".repeat(40);
  const build = 2500;
  const oci = makeOciArchive(dir, OCI_ASSET_NAME, { commit, files: {
    "opt/nostreka-ai/nostreka-ai": "app",
    "opt/nostreka-ai/release.json": JSON.stringify({ build, commit }),
  } });
  const envelope = makeSignedRelease(privateKey, { build, commit, ociSha256: oci.archiveSha256 });
  writeFileSync(join(dir, MANIFEST_FILE_NAME), JSON.stringify(envelope));
  const options = { releaseDir: dir, keyPath };
  const id = "sha256:" + "a".repeat(64);
  const ref = "nostreka@" + id;
  let staged;
  let latest;
  let closed = 0;
  let attempts = 0;
  let controller;
  const run = async (...args) => {
    switch (args.slice(0, 2).join(" ")) {
      case "image list":
        if (!latest) return { images: [] };
        writeFileSync(join(dir, "release.json"), JSON.stringify(latest));
        return { images: [{ id: latest.id, channels: ["latest"], path: dir }] };
      case "image add":
        staged = args[2];
        assert.equal(readFileSync(join(staged, ".release/nostreka-ai/nostreka-ai"), "utf8"), "app");
        assert.equal(existsSync(join(staged, ".release", OCI_ASSET_NAME)), false);
        assert.equal(JSON.parse(readFileSync(join(staged, "release.json"))).build, build);
        return { image: { id } };
      case "open " + ref:
        controller?.abort();
        return { session: { id: "probe" } };
      case "image promote":
        assert.deepEqual(args.slice(2), [ref, "--if-latest", latest?.id ?? "none"]);
        attempts++;
        if (!latest) {
          latest = { id: "B", build: build + 1 };
          throw Object.assign(new Error("race"), { code: "channel_changed" });
        }
        return { image: { id } };
      case "close probe":
        closed++;
        return;
      default: assert.fail(args.join(" "));
    }
  };

  assert.equal((await promoteRelease({ ...options, run })).promoted, false);
  assert.equal(existsSync(staged), false);
  assert.equal(attempts, 1);
  assert.equal(closed, 1);
  latest = { id: "older", build: build - 1 };
  const result = await promoteRelease({ ...options, run });
  assert.equal(result.promoted, true);
  assert.equal(attempts, 2);
  assert.equal(closed, 2);
  latest = { ...result, id };
  assert.equal((await promoteRelease({ ...options, run })).promoted, false);
  assert.equal(closed, 2);

  // Following the feed downloads an archive only for a newer build, and again after a failure.
  const requests = [];
  const files = { "latest.json": MANIFEST_FILE_NAME, [MANIFEST_FILE_NAME]: MANIFEST_FILE_NAME, [OCI_ASSET_NAME]: OCI_ASSET_NAME };
  let broken = false;
  const fetchImpl = async url => {
    const name = String(url).split("/").at(-1);
    requests.push(name);
    if (broken && name === OCI_ASSET_NAME) return new Response("", { status: 503 });
    return new Response(readFileSync(join(dir, files[name])));
  };
  const feed = { keyPath, run, fetchImpl, latestUrl: "https://example.invalid/latest.json" };
  assert.equal((await promoteLatest(feed)).promoted, false);
  assert.deepEqual(requests, ["latest.json"]);
  latest = { id: "older", build: build - 1 };
  broken = true;
  await assert.rejects(promoteLatest(feed));
  assert.equal(attempts, 2);
  broken = false;
  requests.length = 0;
  assert.equal((await promoteLatest(feed)).promoted, true);
  assert.deepEqual(requests, ["latest.json", MANIFEST_FILE_NAME, OCI_ASSET_NAME]);
  attempts = 2;
  closed = 2;

  latest = undefined;
  controller = new AbortController();
  await assert.rejects(promoteRelease({ ...options, run, signal: controller.signal }), { name: "AbortError" });
  assert.equal(attempts, 2);
  assert.equal(closed, 3);
  assert.equal(existsSync(staged), false);

  writeFileSync(join(dir, OCI_ASSET_NAME), "corrupted");
  await assert.rejects(promoteRelease({ ...options, run: () => assert.fail("unexpected Kottos call") }),
    { code: "oci_archive_digest_mismatch" });
});
