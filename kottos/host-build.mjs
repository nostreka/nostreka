// SPDX-License-Identifier: MPL-2.0
// Builds a full test package on another machine with Kottos. The sources travel as a Git commit of the
// worktree, so nothing that Git ignores leaves this machine and later builds send only what changed.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildTestPackage, snapshot } from "./package.mjs";
import { IMAGE_FILES } from "./promote.mjs";
import { onHost } from "./remote.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const TOOLS = ["ai-release.mjs", ...new Set([...IMAGE_FILES, "host-build.mjs", "package.mjs", "promote.mjs", "release.mjs", "remote.mjs"])]
  .map((file, i) => i ? `kottos/${file}` : file);
const LIMIT = 15 * 60_000;

// A machine without the tools can still run copies, so this has a code of its own.
const PREPARE = `set -eu
for tool in kottos node npm pnpm cargo rustc cc python3 patch flock git tar curl; do
  command -v $tool >/dev/null || { echo "$tool is missing" >&2; exit 69; }
done
dir=$HOME/.cache/nostreka-build
mkdir -p "$dir"
if [ ! -e "$dir/source" ]; then
  new=$(mktemp -d "$dir/new.XXXXXX")
  git init -q "$new" && git -C "$new" config receive.shallowUpdate true
  mv -T "$new" "$dir/source" 2>/dev/null || rm -rf "$new" # Somebody else was first.
fi
# What a killed build or a connection lost before the build left behind. A build takes 15 minutes at most.
find "$dir" -mindepth 1 -maxdepth 1 -mmin +60 \\( -name 'tools.*' -o -name 'work.*' -o -name 'new.*' \\) -exec rm -rf {} +
[ ! -d "$dir/source/.git/refs/kottos" ] || find "$dir/source/.git/refs/kottos" -type f -mmin +60 -delete
echo "$dir"
mktemp -d "$dir/tools.XXXXXX"`;

// The snapshot can hold uncommitted files. Its base stays, so that the next push is small.
const FORGET = 'git -C "$0" update-ref "refs/bases/$2" "$2" 2>/dev/null; git -C "$0" update-ref -d "refs/kottos/$1" 2>/dev/null; rm -rf "$3"';

/** Builds `source` on the host, stores it there as an image and returns the image with the identity of the package. */
export async function buildOnHost({ host, source, signal }) {
  const [dir, tools] = (await onHost(host, PREPARE, [], { signal })).trim().split("\n");
  const temp = mkdtempSync(join(tmpdir(), "kottos-snapshot-"));
  let identity;
  try {
    identity = await snapshot(source, join(temp, "index"), signal);
    const { revision } = identity;
    const url = host.startsWith("ssh://") ? `${host}${dir}/source` : `${host}:${dir}/source`;
    await exec("git", ["-C", source, "push", "--quiet", "--no-verify", "--force", url, `${revision}:refs/kottos/${revision}`],
      { env: { ...process.env, GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=15" }, signal, timeout: LIMIT })
      .catch(async error => {
        // Git hides why its ssh failed. When the host is gone, this says so. Otherwise the error of Git counts.
        if (!signal?.aborted) await onHost(host, "true", [], { signal });
        throw error;
      });
    const { stdout: archive } = await exec("tar", ["-c", "-C", root, ...TOOLS], { encoding: "buffer", signal, maxBuffer: 64 * 1024 * 1024 });
    await onHost(host, "tar -x -C", [tools], { input: archive, signal });
    // The other side stops when its input ends, so a lost connection leaves no build behind.
    return JSON.parse(await onHost(host, "exec node", [join(tools, "kottos/host-build.mjs"), revision, identity.base_commit],
      { keepOpen: true, log: process.stderr, timeout: LIMIT, signal }));
  } finally {
    rmSync(temp, { recursive: true, force: true });
    // The build there does the same, for when the connection is gone. This covers an error before it starts.
    await onHost(host, "sh -c", [FORGET, join(dir, "source"), identity?.revision ?? "", identity?.base_commit ?? "", tools]).catch(() => {});
  }
}

/** The part that runs on the host. */
async function build(revision, signal) {
  const dir = join(homedir(), ".cache/nostreka-build");
  const source = join(dir, "source");
  const kottos = async (...args) => JSON.parse((await exec("kottos", [...args, "--json"], { signal })).stdout);
  const files = IMAGE_FILES.map(file => fileURLToPath(new URL(file, import.meta.url)));

  // The same sources and helpers give the same image, for example for a test of one's own and then check.mjs.
  const key = createHash("sha256").update(revision);
  for (const file of files) key.update(readFileSync(file));
  const record = join(dir, "images", `${key.digest("hex")}.json`);
  if (existsSync(record)) {
    const known = JSON.parse(readFileSync(record, "utf8"));
    if ((await kottos("image", "list", "nostreka")).images.some(({ id }) => id === known.image)) return { ...known, reused: true, build: { cache: "reused", lock_wait_sec: 0 } };
  }

  const work = mkdtempSync(join(dir, "work."));
  try {
    const image = join(work, "image");
    const { package: _, build, ...manifest } = await buildTestPackage({ source, revision, out: join(image, ".release/nostreka-ai"), signal });
    for (const [i, file] of files.entries()) copyFileSync(file, join(image, IMAGE_FILES[i]));
    const result = { image: (await kottos("image", "add", image)).image.id, ...manifest };
    mkdirSync(join(dir, "images"), { recursive: true });
    writeFileSync(record, JSON.stringify(result) + "\n");
    return { ...result, reused: false, build };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stopping = new AbortController();
  const stop = why => stopping.abort(new Error(why));
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => stop(`Interrupted by ${name}.`));
  process.stdin.on("end", () => stop("The caller is gone.")).on("error", () => stop("The caller is gone.")).resume();
  setTimeout(stop, LIMIT, "The build took too long.").unref();
  const [revision, base] = process.argv.slice(2);
  const dir = join(homedir(), ".cache/nostreka-build");
  // It removes the directory it runs from, so never let it run from a checkout.
  if (!base || !realpathSync(root).startsWith(join(realpathSync(dir), "tools."))) {
    console.error("buildOnHost() starts this on the host.");
    process.exit(2);
  }
  const forget = () => exec("sh", ["-c", FORGET, join(dir, "source"), revision, base, root]);
  build(revision, stopping.signal).finally(forget).then(
    result => { console.log(JSON.stringify(result)); process.exit(0); },
    error => { console.error(error.message); process.exit(1); },
  );
}
