// SPDX-License-Identifier: MPL-2.0
// Promote a signed Nostreka release only after a clean copy is ready in Kottos.
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { onHost } from "./remote.mjs";
import {
  DEFAULT_LATEST_URL, MANIFEST_FILE_NAME, OCI_ASSET_NAME, defaultPublicKeyPath, prepareRelease, unpackRelease, verifyReleaseManifest,
} from "./release.mjs";

const exec = promisify(execFile);

/** What an image needs next to the package in .release/nostreka-ai. */
export const IMAGE_FILES = ["kottos.profile.json", "nostreka.mjs", "overlay.mjs", "package.mjs", "provider.mjs"];

async function kottos(...args) {
  try {
    const { stdout } = await exec(process.env.KOTTOS_BIN || "kottos", [...args, "--json"]);
    return JSON.parse(stdout);
  } catch (error) {
    if (!error.stdout) throw error;
    const failure = JSON.parse(error.stdout).error;
    throw Object.assign(new Error(failure.message), { code: failure.code });
  }
}

async function assemble(dir, releaseDir, keyPath, signal) {
  const image = join(dir, "image");
  const base = join(image, ".release");
  mkdirSync(base, { recursive: true });
  // Never publish an existing unpacked tree or trust a cached verification result.
  for (const file of [MANIFEST_FILE_NAME, OCI_ASSET_NAME]) {
    copyFileSync(join(releaseDir, file), join(base, file));
  }
  const { build, tag, commit, manifest_digest, application } = await unpackRelease({ releaseDir: base, keyPath, signal });
  const app = JSON.parse(readFileSync(join(application, "release.json"), "utf8"));
  if (app.build !== build || app.commit !== commit) throw new Error("Application does not match the signed release.");
  rmSync(join(base, OCI_ASSET_NAME));
  for (const file of IMAGE_FILES) {
    copyFileSync(new URL(file, import.meta.url), join(image, file));
  }
  const release = { build, tag, commit, manifest_digest };
  writeFileSync(join(image, "release.json"), JSON.stringify(release) + "\n");
  return { image, release };
}

/** The build that is `latest` in Kottos, or null. */
export async function promotedBuild(run) {
  const { images, host } = await run("image", "list", "nostreka");
  const latest = images.find(image => image.channels.includes("latest"));
  if (!latest) return null;
  const path = join(latest.path, "release.json");
  const release = JSON.parse(host ? await onHost(host, "cat", [path]) : readFileSync(path, "utf8"));
  if (!Number.isSafeInteger(release.build)) throw new Error("Missing build number on latest.");
  return { ...release, id: latest.id };
}

async function latestBefore(run, release) {
  const current = await promotedBuild(run);
  if (!current) return "none";
  if (current.build === release.build && current.manifest_digest !== release.manifest_digest) {
    throw new Error("Different images have the same build number.");
  }
  return current.build < release.build ? current.id : null;
}

export async function promoteRelease({ releaseDir, keyPath, signal, run = kottos }) {
  const dir = mkdtempSync(join(tmpdir(), "nostreka-promote-"));
  try {
    signal?.throwIfAborted();
    const { image, release } = await assemble(dir, releaseDir, keyPath, signal);
    let expected = await latestBefore(run, release);
    if (!expected) return { ...release, promoted: false };
    signal?.throwIfAborted();
    const added = await run("image", "add", image);
    const ref = `nostreka@${added.image.id}`;
    signal?.throwIfAborted();
    // Open waits for /healthz. Keep the image pinned until the channel update commits.
    const { session } = await run("open", ref);
    try {
      while (expected) {
        signal?.throwIfAborted();
        try {
          await run("image", "promote", ref, "--if-latest", expected);
          return { ...release, promoted: true };
        } catch (error) {
          if (error.code !== "channel_changed") throw error;
          expected = await latestBefore(run, release);
        }
      }
      return { ...release, promoted: false };
    } finally {
      await run("close", session.id);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Promotes the published release, and downloads it only when Kottos has an older one. Run it as often as you like. */
export async function promoteLatest({ latestUrl = DEFAULT_LATEST_URL, keyPath = defaultPublicKeyPath(), fetchImpl = fetch, signal, run = kottos }) {
  const response = await fetchImpl(latestUrl, { signal });
  if (!response.ok) throw new Error(`${latestUrl} answered ${response.status}.`);
  const { build, tag, commit } = verifyReleaseManifest(await response.json(), { publicKeyPem: readFileSync(keyPath, "utf8") });
  const current = await promotedBuild(run);
  if (current && current.build >= build) return { build: current.build, tag: current.tag, commit: current.commit, promoted: false };
  const releaseDir = mkdtempSync(join(tmpdir(), "nostreka-release-"));
  try {
    await prepareRelease({ outDir: releaseDir, tag, expectedCommit: commit, keyPath, fetchImpl, signal });
    return await promoteRelease({ releaseDir, keyPath, signal, run });
  } finally {
    rmSync(releaseDir, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: "string" }, latest: { type: "boolean" } } });
  if (!values.release === !values.latest) throw new Error("Usage: node kottos/promote.mjs --release <prepared-dir> | --latest");
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(name, () => controller.abort(new Error(`Interrupted by ${name}.`)));
  }
  const { signal } = controller;
  console.log(JSON.stringify(await (values.latest ? promoteLatest({ signal }) : promoteRelease({ releaseDir: values.release, signal }))));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
