// SPDX-License-Identifier: MPL-2.0
// Builds the complete Nostreka AI package from a worktree, including uncommitted changes,
// for local tests. It runs the release build on a snapshot without a build number or an
// update key, so the result is never an official release.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const TEST_PACKAGE_FILE = "test-package.json";
const KIND = "nostreka-test-package";

/** The identity of a package built here, or null for any other package. */
export function readTestPackage(root) {
  const file = join(root, TEST_PACKAGE_FILE);
  if (!existsSync(file)) return null;
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (data?.kind !== KIND) throw new Error(`Unexpected ${file}`);
  return data;
}

function assertReplaceable(out) {
  if (existsSync(out) && readdirSync(out).length && !readTestPackage(out))
    throw new Error(`${out} is not empty and is not a test package.`);
}

// Records the worktree as a commit that no branch points to. Its ID names exactly these
// sources, `git show` can still open it, and the index and branches stay as they are.
export async function snapshot(source, index, signal) {
  const git = async (args, env = {}) => {
    const { stdout } = await execFileAsync("git", ["-C", source, ...args],
      { env: { ...process.env, ...env }, signal, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  };
  const base = (await git(["rev-parse", "--verify", "HEAD"])).trim();
  const own = { GIT_INDEX_FILE: index };
  await git(["read-tree", base], own);
  await git(["add", "--all"], own);
  const tree = (await git(["write-tree"], own)).trim();
  // A fixed author and the date of the base commit give the same sources the same ID.
  const date = (await git(["show", "-s", "--format=%cI", base])).trim();
  const who = { NAME: "Nostreka Kottos", EMAIL: "kottos@localhost", DATE: date };
  const identity = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap(role =>
    Object.entries(who).map(([key, value]) => [`GIT_${role}_${key}`, value])));
  const revision = (await git(["commit-tree", tree, "-p", base, "-m", "Nostreka test package"], identity)).trim();
  const changed = (await git(["diff", "--name-only", "--no-renames", "-z", base, revision])).split("\0").filter(Boolean);
  return { revision, base_commit: base, changed_files: changed };
}

// The identity of a commit that snapshot() made, also in another repository.
async function identify(source, revision, signal) {
  const git = async (...args) => (await execFileAsync("git", ["-C", source, ...args], { signal, maxBuffer: 64 * 1024 * 1024 })).stdout;
  const base = (await git("rev-parse", "--verify", `${revision}^`)).trim();
  return { revision, base_commit: base,
    changed_files: (await git("diff", "--name-only", "--no-renames", "-z", base, revision)).split("\0").filter(Boolean) };
}

// Runs in its own process group, so an interruption also ends cargo, pnpm and the rest.
async function command(file, args, { cwd, env, signal }) {
  signal?.throwIfAborted();
  const child = spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", 2, 2] });
  const end = name => { try { process.kill(-child.pid, name); } catch { /* Everything has ended. */ } };
  let timer;
  const abort = () => {
    // SIGINT lets the build scripts remove their own temporary files.
    end("SIGINT");
    timer = setTimeout(end, 10_000, "SIGKILL");
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const [code, sig] = await new Promise((done, fail) => {
      child.once("error", fail);
      child.once("exit", (...result) => done(result));
    });
    if (signal?.aborted) end("SIGKILL");
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`${basename(file)} ${args.join(" ")} failed (${sig ?? code}).`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/**
 * Builds `source`, or a snapshot in it, into `out` and returns the identity of the package.
 * `build` says whether an earlier build had left a compiled host and how long this one waited for its turn.
 */
export async function buildTestPackage({ source, revision, out, signal }) {
  const { stdout } = await execFileAsync("git", ["-C", source, "rev-parse", "--show-toplevel"], { signal });
  const root = realpathSync(stdout.trim());
  out = resolve(out);
  assertReplaceable(out);
  mkdirSync(dirname(out), { recursive: true });
  out = join(realpathSync(dirname(out)), basename(out));
  if (root === out || root.startsWith(out + sep)) throw new Error(`${out} contains the worktree.`);
  if (out.startsWith(root + sep)) {
    await execFileAsync("git", ["-C", root, "check-ignore", "-q", out], { signal }).catch(() => {
      throw new Error(`Git does not ignore ${out}, so the next build would include it. Choose a directory outside the worktree.`);
    });
  }

  const work = mkdtempSync(join(dirname(out), ".kottos-package-"));
  try {
    const identity = revision ? await identify(root, revision, signal) : await snapshot(root, join(work, "index"), signal);
    const tree = join(work, "source");
    mkdirSync(tree);
    const archive = join(work, "source.tar");
    await command("git", ["-C", root, "archive", "--format=tar", "-o", archive, identity.revision], { signal });
    await command("tar", ["-xmf", archive, "-C", tree], { signal });

    const target = join(root, "build/kottos/host-target");
    mkdirSync(target, { recursive: true });
    const env = { ...process.env, NOSTREKA_REVISION: identity.revision, CARGO_TARGET_DIR: target,
      SESZAT_INPUTS: resolve(root, process.env.SESZAT_INPUTS || "upstream") };
    // These would make it an official release, another platform or reuse a host built from other sources.
    for (const name of ["NOSTREKA_AI_BUILD", "NOSTREKA_AI_UPDATE_KEY", "NOSTREKA_AI_COMMIT", "NOSTREKA_HOST_BIN_DIR", "SESZAT_TARGET"])
      delete env[name];
    await command("./build-seszat.sh", ["--upstream"], { cwd: tree, env, signal });
    // Builds that share the compiled host take turns. Cargo compares file times, so the sources have to be newer
    // than the build before this one. Otherwise Cargo would take the host of other sources for this one.
    const turn = join(work, "turn");
    const asked = Date.now();
    await command("flock", [join(target, ".kottos-package.lock"), "sh", "-c",
      '{ date +%s%3N; ls "$CARGO_TARGET_DIR"; } > "$0" && find . -type f -exec touch {} + && exec "$@"', turn, "./build-seszat.sh"], { cwd: tree, env, signal });
    const [began, ...compiled] = readFileSync(turn, "utf8").trim().split("\n");
    const build = { cache: compiled.length ? "warm" : "cold", lock_wait_sec: Math.max(0, Math.round((began - asked) / 100) / 10) };

    const built = join(tree, "build/seszat");
    if (JSON.parse(readFileSync(join(built, "release.json"), "utf8")) !== null)
      throw new Error("The build produced an official release identity.");
    // Kottos shows a running copy only this directory, so nothing outside it is imported at the top.
    const { pinnedSources } = await import("../ai-release.mjs");
    const versions = Object.fromEntries(Object.entries(pinnedSources(tree))
      .map(([name, { version, commit }]) => [name, { version, commit }]));
    const manifest = { version: 1, kind: KIND, ...identity,
      inputs_sha256: createHash("sha256").update(readFileSync(join(built, "inputs.sha256"))).digest("hex"), sources: versions };
    writeFileSync(join(built, TEST_PACKAGE_FILE), JSON.stringify(manifest, null, 2) + "\n");

    signal?.throwIfAborted();
    assertReplaceable(out);
    const previous = join(work, "previous");
    if (existsSync(out)) renameSync(out, previous);
    try {
      renameSync(built, out);
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, out);
      throw error;
    }
    return { ...manifest, package: out, build };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const usage = "Usage: node kottos/package.mjs build [--source <worktree>] [--out <dir>]";

async function main([name, ...args]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    source: { type: "string", default: fileURLToPath(new URL("..", import.meta.url)) },
    out: { type: "string", default: fileURLToPath(new URL(".test/nostreka-ai", import.meta.url)) },
  } });
  if (name !== "build" || positionals.length) throw new Error(usage);
  const stopping = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => stopping.abort(new Error(`Interrupted by ${sig}.`)));
  console.log(JSON.stringify(await buildTestPackage({ ...values, signal: stopping.signal })));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
