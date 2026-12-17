// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const python = process.env.PYTHON || "python3";

function runPython(code, args = []) {
  return execFileSync(python, ["-I", "-c", code, join(root, "install.py"), ...args], { encoding: "utf8" });
}

function makeDir(base, name, mtimeSec) {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  utimesSync(dir, mtimeSec, mtimeSec);
  return dir;
}

// Stale ai-<16hex> releases used to accumulate indefinitely after upgrades.
test("prune keeps active, pending ai-next and one previous release while ignoring non-release entries", t => {
  const base = mkdtempSync(join(tmpdir(), "nostreka-install-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const active = "ai-1111111111111111";
  const pending = "ai-2222222222222222";
  const prevNew = "ai-3333333333333333";
  const oldA = "ai-4444444444444444";
  const oldB = "ai-5555555555555555";

  makeDir(base, oldA, 100);
  const oldBDir = makeDir(base, oldB, 200);
  const lockedSub = join(oldBDir, "nested");
  mkdirSync(lockedSub);
  const lockedFile = join(lockedSub, "data");
  writeFileSync(lockedFile, "x");
  chmodSync(lockedFile, 0o400);
  chmodSync(lockedSub, 0o500);
  utimesSync(oldBDir, 200, 200);

  makeDir(base, prevNew, 300);
  makeDir(base, active, 400);
  makeDir(base, pending, 500);

  // Non-release entries must never be removed.
  makeDir(base, "host", 50);
  makeDir(base, "ai-custom", 50);
  makeDir(base, "ai-1234", 50);
  writeFileSync(join(base, "ai-0000000000000000"), "not a dir");
  symlinkSync(active, join(base, "ai-0000000000000001"));

  symlinkSync(active, join(base, "ai"));
  symlinkSync(pending, join(base, "ai-next"));

  runPython(`
import runpy, sys
mod = runpy.run_path(sys.argv[1])
mod["prune"](sys.argv[2])
`, [base]);

  assert.equal(existsSync(join(base, active)), true);
  assert.equal(existsSync(join(base, pending)), true);
  assert.equal(existsSync(join(base, prevNew)), true);
  assert.equal(existsSync(join(base, oldA)), false);
  assert.equal(existsSync(join(base, oldB)), false);

  assert.equal(existsSync(join(base, "host")), true);
  assert.equal(existsSync(join(base, "ai-custom")), true);
  assert.equal(existsSync(join(base, "ai-1234")), true);
  assert.equal(existsSync(join(base, "ai-0000000000000000")), true);
  assert.equal(lstatSync(join(base, "ai-0000000000000001")).isSymbolicLink(), true);
});

// Activating ai-next must prune older releases while preserving the newly active and immediately previous release.
test("activate promotes ai-next and prunes stale releases", t => {
  const base = mkdtempSync(join(tmpdir(), "nostreka-activate-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const out = runPython(`
import hashlib, json, os, runpy, sys
from pathlib import Path

mod = runpy.run_path(sys.argv[1])
base = Path(sys.argv[2]).resolve()

def make_release(build, mtime):
    tmp = base / f"tmp-{build}"
    tmp.mkdir()
    for rel in ("node", "nostreka-ai", "seszat", "local-session.py", "tet/main.mjs",
                "service.py", "ai-release.mjs", "connect/listener.mjs", "connect/pair.mjs",
                "node_modules/@seszat/server/dist/bin.mjs", "node_modules/@seszat/sdk/dist/index.js"):
        p = tmp / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("ok")
        if rel in ("node", "nostreka-ai", "seszat"):
            p.chmod(0o755)
    (tmp / "inputs.sha256").write_text(f"inputs-{build}\\n")
    (tmp / "release.json").write_text(json.dumps({"key": "k1", "build": build}))
    name = "ai-" + mod["digest"](tmp)[:16]
    dest = base / name
    tmp.rename(dest)
    os.utime(dest, (mtime, mtime))
    return name

oldest = make_release(1, 100)
prev = make_release(2, 200)
superseded = make_release(3, 300)
nxt = make_release(4, 400)

(base / "ai").symlink_to(prev)
(base / "ai-next").symlink_to(nxt)

exec_calls = []
os.execv = lambda exe, argv: exec_calls.append((exe, [str(a) for a in argv]))
mod["activate"](base)

print(json.dumps({
    "oldest": oldest,
    "prev": prev,
    "superseded": superseded,
    "nxt": nxt,
    "exec_calls": len(exec_calls),
}))
`, [base]);

  const { oldest, prev, superseded, nxt, exec_calls } = JSON.parse(out);
  assert.equal(exec_calls, 1);
  assert.equal(readlinkSync(join(base, "ai")), nxt);
  assert.equal(existsSync(join(base, "ai-next")), false);
  assert.equal(existsSync(join(base, nxt)), true);
  assert.equal(existsSync(join(base, prev)), true);
  assert.equal(existsSync(join(base, superseded)), false);
  assert.equal(existsSync(join(base, oldest)), false);
});
