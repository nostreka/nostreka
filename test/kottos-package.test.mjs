// SPDX-License-Identifier: MPL-2.0
// Checks what kottos/package.mjs adds around the release build, with a stand-in for build-seszat.sh.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildOnHost } from "../kottos/host-build.mjs";
import { buildTestPackage, readTestPackage, snapshot } from "../kottos/package.mjs";

const script = fileURLToPath(new URL("../kottos/package.mjs", import.meta.url));
const options = { skip: process.platform !== "linux" && "Test packages are built on Linux." };
const sum = "0".repeat(64);

const build = `#!/usr/bin/env bash
set -euo pipefail
release=1.2.3
release_commit=${"a".repeat(40)}
tasks_release=0.1.2
tasks_commit=${"b".repeat(40)}
if [[ \${1-} == --upstream ]]; then exit 0; fi
if [[ -e slow ]]; then echo $$ > "$SESZAT_INPUTS"; sleep 60; fi
if [[ -e broken ]]; then exit 3; fi
mkdir -p build/seszat
if [[ -n \${NOSTREKA_AI_BUILD-}\${NOSTREKA_AI_UPDATE_KEY-} ]]; then echo '{"build":1}'; else echo null; fi > build/seszat/release.json
cp -R tet build/seszat/
# Like Cargo, it compiles only what is newer than its last result.
compiled=$CARGO_TARGET_DIR/compiled
if [[ ! -e $compiled || tet/main.mjs -nt $compiled ]]; then sleep 0.3; cp tet/main.mjs "$compiled"; fi
cp "$compiled" build/seszat/host
sha256sum tet/* > build/seszat/inputs.sha256
echo "$NOSTREKA_REVISION" > build/seszat/NOTICE
`;

function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text, { mode: name.endsWith(".sh") ? 0o755 : 0o644 });
  }
}

function setup(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kottos-n06b-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source");
  write(source, {
    "build-seszat.sh": build,
    "seszat/SHA256SUMS": ["seszat-1.2.3-source.tar.gz", "seszat-contracts-1.2.3.tgz", "seszat-sdk-1.2.3.tgz", "seszat-server-1.2.3.tgz"]
      .map(name => `${sum}  ${name}\n`).join(""),
    "tasks/SHA256SUMS": ["ntsk-darwin-arm64.tar.gz", "ntsk-linux-x64.tar.gz", "tasks-source.tar.gz"].map(name => `${sum}  ${name}\n`).join(""),
    "tet/main.mjs": "original\n",
    ".gitignore": "/build/\n/ignored/\n/tet/ignored.mjs\n",
  });
  const git = (...args) => execFileSync("git", ["-C", source, "-c", "user.name=T", "-c", "user.email=t@localhost", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return { dir, source, git, out: join(dir, "out/nostreka-ai") };
}

test("a test package holds the uncommitted worktree under its own revision", options, async t => {
  const { source, git, out } = setup(t);
  const clean = await buildTestPackage({ source, out });
  assert.notEqual(clean.revision, git("rev-parse", "HEAD"));
  assert.deepEqual(clean.changed_files, []);

  write(source, { "tet/main.mjs": "changed\n", "tet/new.mjs": "new\n", "tet/ignored.mjs": "mine\n" });
  const before = [git("status", "--porcelain"), git("for-each-ref"), git("rev-parse", "HEAD")];
  // Settings of a release job must not turn the result into an official release.
  process.env.NOSTREKA_AI_BUILD = "7";
  t.after(() => { delete process.env.NOSTREKA_AI_BUILD; });
  const changed = await buildTestPackage({ source, out });

  assert.deepEqual([git("status", "--porcelain"), git("for-each-ref"), git("rev-parse", "HEAD")], before);
  assert.equal(readFileSync(join(out, "release.json"), "utf8"), "null\n");
  assert.equal(readFileSync(join(out, "tet/main.mjs"), "utf8"), "changed\n");
  assert.deepEqual(readdirSync(join(out, "tet")).sort(), ["main.mjs", "new.mjs"]);
  assert.deepEqual(changed.changed_files, ["tet/main.mjs", "tet/new.mjs"]);
  assert.equal(changed.base_commit, before[2]);
  assert.equal(readFileSync(join(out, "NOTICE"), "utf8").trim(), changed.revision);
  assert.equal(git("show", `${changed.revision}:tet/main.mjs`), "changed");
  assert.equal(changed.sources.seszat.version, "1.2.3");
  const { package: path, build, ...manifest } = changed;
  assert.deepEqual([clean.build.cache, build.cache], ["cold", "warm"]);
  assert.equal(path, out);
  assert.deepEqual(readTestPackage(out), manifest);

  // The same sources keep their revision.
  assert.equal((await buildTestPackage({ source, out })).revision, changed.revision);
  assert.notEqual(changed.revision, clean.revision);
});

test("builds at the same time never take each other's compiled host", options, async t => {
  const { dir, source } = setup(t);
  const revisions = [];
  for (const name of ["one", "two", "three"]) {
    write(source, { "tet/main.mjs": `${name}\n` });
    revisions.push((await snapshot(source, join(dir, `index-${name}`))).revision);
  }
  const built = await Promise.all(revisions.map((revision, i) => buildTestPackage({ source, revision, out: join(dir, `out-${i}`) })));
  assert.deepEqual(built.map(({ package: out }) => readFileSync(join(out, "host"), "utf8")), ["one\n", "two\n", "three\n"]);
});

test("other directories are never replaced", options, async t => {
  const { dir, source, out } = setup(t);
  write(out, { "mine.txt": "keep" });
  await assert.rejects(buildTestPackage({ source, out }), /not empty/);
  assert.equal(readFileSync(join(out, "mine.txt"), "utf8"), "keep");
  await assert.rejects(buildTestPackage({ source, out: join(source, "tracked") }), /does not ignore/);
  await assert.rejects(buildTestPackage({ source, out: dir }), /not empty|contains/);
  assert.ok(existsSync(join((await buildTestPackage({ source, out: join(source, "ignored/pkg") })).package, "NOTICE")));
});

test("a failed or interrupted build keeps the previous package and leaves nothing behind", options, async t => {
  const { dir, source, out } = setup(t);
  const { revision } = await buildTestPackage({ source, out });
  write(source, { broken: "" });
  await assert.rejects(buildTestPackage({ source, out }), /build-seszat\.sh failed \(3\)/);

  write(source, { slow: "" });
  const pid = join(dir, "pid");
  const child = spawn(process.execPath, [script, "build", "--source", source, "--out", out],
    { env: { ...process.env, SESZAT_INPUTS: pid }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  child.stderr.on("data", chunk => { log += chunk; });
  while (!existsSync(pid) || !readFileSync(pid, "utf8").trim()) {
    assert.equal(child.exitCode, null, log);
    await delay(50);
  }
  child.kill("SIGTERM");
  assert.deepEqual(await once(child, "exit"), [1, null]);
  assert.match(log, /Interrupted by SIGTERM/);
  assert.equal(existsSync(`/proc/${readFileSync(pid, "utf8").trim()}`), false);

  assert.deepEqual(readdirSync(dirname(out)), ["nostreka-ai"]);
  assert.equal(readTestPackage(out).revision, revision);
});

test("another machine builds the exact worktree once and leaves nothing behind", options, async t => {
  const { dir, source, git } = setup(t);
  // The "host" is another home on this machine, behind an ssh that runs the last argument in it.
  const home = join(dir, "it's home"), bin = join(dir, "bin"), pid = join(dir, "pid"), added = join(dir, "added");
  write(home, { ".keep": "" });
  write(bin, {
    "ssh.sh": `#!/bin/sh\nfor line; do :; done\nexport HOME="${home}" SESZAT_INPUTS="${pid}"\ncd "$HOME"\nexec sh -c "$line"\n`,
    "kottos.sh": `#!/bin/sh\nif [ "$2" = add ]; then echo x >> "${added}"; rm -rf "${dir}/image"; cp -R "$3" "${dir}/image"; echo '{"image":{"id":"sha256:abc"}}'; `
      + `else echo '{"images":[{"id":"sha256:abc"}]}'; fi\n`,
    ...Object.fromEntries(["npm", "pnpm", "cargo", "rustc"].map(tool => [`${tool}.sh`, "#!/bin/sh\n"])),
  });
  for (const name of readdirSync(bin)) renameSync(join(bin, name), join(bin, name.replace(".sh", "")));
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  const cache = join(home, ".cache/nostreka-build");
  // A snapshot can hold uncommitted files, so no reference may keep it either.
  const leftovers = () => [...readdirSync(cache).filter(name => !["images", "source"].includes(name)),
    ...execFileSync("git", ["-C", join(cache, "source"), "for-each-ref", "--format=%(refname)", "refs/kottos"], { encoding: "utf8" }).split("\n").filter(Boolean)];
  const run = signal => buildOnHost({ host: "user@host", source, signal });

  write(source, { "tet/main.mjs": "changed\n", "tet/new.mjs": "new\n", "tet/ignored.mjs": "mine\n" });
  const before = [git("status", "--porcelain"), git("for-each-ref"), git("remote")];
  const built = await run();
  assert.equal(built.image, "sha256:abc");
  assert.equal(built.reused, false);
  assert.deepEqual(built.changed_files, ["tet/main.mjs", "tet/new.mjs"]);
  assert.deepEqual(readdirSync(join(dir, "image/.release/nostreka-ai/tet")).sort(), ["main.mjs", "new.mjs"]);
  assert.equal(readTestPackage(join(dir, "image/.release/nostreka-ai")).revision, built.revision);
  assert.ok(existsSync(join(dir, "image/kottos.profile.json")));
  assert.deepEqual([git("status", "--porcelain"), git("for-each-ref"), git("remote")], before);
  assert.equal(built.build.cache, "cold");
  assert.deepEqual(await run(), { ...built, reused: true, build: { cache: "reused", lock_wait_sec: 0 } });
  assert.equal(readFileSync(added, "utf8"), "x\n");
  assert.deepEqual(leftovers(), []);

  write(source, { broken: "" });
  await assert.rejects(run(), error => /build-seszat\.sh failed \(3\)/.test(error.message) && error.code === undefined);
  assert.deepEqual(leftovers(), []);

  write(source, { slow: "" });
  const stopping = new AbortController();
  const interrupted = assert.rejects(run(stopping.signal));
  while (!existsSync(pid) || !readFileSync(pid, "utf8").trim()) await delay(50);
  stopping.abort(new Error("Interrupted by SIGINT."));
  await interrupted;
  for (let i = 0; i < 100 && leftovers().length; i++) await delay(50);
  assert.deepEqual(leftovers(), []);

  assert.equal(existsSync(`/proc/${readFileSync(pid, "utf8").trim()}`), false);

  // Started by hand from a checkout it must not remove that checkout.
  const copy = join(dir, "checkout");
  cpSync(dirname(script), join(copy, "kottos"), { recursive: true, filter: path => !/node_modules|\.release|\.test/.test(path) });
  cpSync(join(dirname(script), "../ai-release.mjs"), join(copy, "ai-release.mjs"));
  assert.equal(spawnSync(process.execPath, [join(copy, "kottos/host-build.mjs"), "a", "b"], { env: { ...process.env, HOME: home } }).status, 2);
  assert.ok(existsSync(join(copy, "kottos/host-build.mjs")));

  // An error between the upload and the build cleans up from this side.
  rmSync(join(source, "slow"));
  rmSync(join(source, "broken"));
  write(source, { "tet/main.mjs": "again\n" });
  const ssh = readFileSync(join(bin, "ssh"), "utf8");
  writeFileSync(join(bin, "ssh"), ssh.replace("exec sh", 'case "$line" in "tar -x"*) exit 1;; esac\nexec sh'));
  await assert.rejects(run());
  assert.deepEqual(leftovers(), []);
  // A connection that breaks, or whose ssh is killed, is no result of the build.
  for (const end of ["echo 'Timeout, server not responding.' >&2; exit 255", "kill -KILL $$"]) {
    writeFileSync(join(bin, "ssh"), ssh.replace("exec sh", () => `case "$line" in *host-build.mjs*) ${end};; esac\nexec sh`));
    await assert.rejects(run(), error => error.code === "connection_failed" && /^The connection to user@host was lost: /.test(error.message));
    assert.deepEqual(leftovers(), []);
  }

  // Git hides why its ssh failed. A host that is gone counts as unavailable, a refused upload with a working connection does not.
  const gone = join(dir, "gone");
  const upload = then => writeFileSync(join(bin, "ssh"), ssh.replace("exec sh",
    () => `[ ! -e "${gone}" ] || exit 255\ncase "$line" in git-receive-pack*) ${then};; esac\nexec sh`));
  upload(`touch "${gone}"; exit 255`);
  await assert.rejects(run(), { code: "connection_failed" });
  rmSync(gone);
  upload("echo 'No space left on device' >&2; exit 1");
  await assert.rejects(run(), error => error.code !== "connection_failed" && /No space left on device/.test(error.message));
  const user = new AbortController();
  upload(`touch "${gone}"; sleep 5`);
  const pushing = assert.rejects(run(user.signal), error => error.code !== "connection_failed");
  while (!existsSync(gone)) await delay(20);
  user.abort(new Error("Interrupted by SIGINT."));
  await pushing;
  rmSync(gone);

  // Without any one of the tools it says so before anything is sent.
  const tools = join(dir, "tools");
  mkdirSync(tools);
  for (const name of readdirSync("/usr/bin")) symlinkSync(join("/usr/bin", name), join(tools, name));
  for (const name of readdirSync(bin).filter(name => name !== "ssh")) {
    rmSync(join(tools, name), { force: true });
    symlinkSync(join(bin, name), join(tools, name));
  }
  rmSync(join(tools, "node"), { force: true });
  symlinkSync(process.execPath, join(tools, "node"));
  writeFileSync(join(bin, "ssh"), ssh.replace("exec sh", `export PATH="${tools}"\nexec /bin/sh`));
  assert.equal((await run()).reused, false);
  for (const tool of ["curl", "tar", "pnpm", "cc"]) {
    renameSync(join(tools, tool), join(dir, tool));
    await assert.rejects(run(), error => error.code === "build_unavailable" && error.message.includes(`${tool} is missing`));
    renameSync(join(dir, tool), join(tools, tool));
  }
});

test("a copy starts from the kottos directory alone, as in the Kottos sandbox", t => {
  const dir = mkdtempSync(join(tmpdir(), "kottos-n06b-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of readdirSync(dirname(script)).filter(name => name.endsWith(".mjs"))) cpSync(join(dirname(script), name), join(dir, name));
  const { stderr } = spawnSync(process.execPath, [join(dir, "nostreka.mjs")], { env: {}, encoding: "utf8" });
  assert.match(stderr, /^Usage:/);
});
