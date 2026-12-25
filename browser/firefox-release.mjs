// SPDX-License-Identifier: MPL-2.0
// Try a Firefox release with the published Browser worker, then push a branch
// that pins it and open an issue with the results, or with the failing check.
// The scheduled workflow runs this without arguments for the latest stable release:
// node browser/firefox-release.mjs [VERSION]
// With VERSION, which may be a beta, it only prints what it would open.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { download } from "./runtime.mjs";

// Mozilla Software Releases <release@mozilla.com>, the primary key.
const mozilla = "14F26682D0916CDD81E37B6D61B7B526D98F0353";
const repo = "https://github.com/nostreka/nostreka";
const run = process.env.GITHUB_RUN_ID ? `[Workflow run](${repo}/actions/runs/${process.env.GITHUB_RUN_ID})` : "";
const root = fileURLToPath(new URL("../", import.meta.url));
const pinned = join(root, "browser/qualified.json");
const pins = JSON.parse(readFileSync(pinned, "utf8"));
const worker = pins.worker.url.split("/").at(-2);

// Remote Tabs' own suites cover the Firefox internals that the release fixture
// does not reach, such as page-load events, dialogs, frames and containers.
const suites = `
import sys, unittest
sys.path.insert(0, "tests")
import test_viewer
skip = unittest.skip("Also fails with Firefox 162.0.2, so it says nothing about a newer one.")
test_viewer.Viewer.test_fast_scroll = skip(test_viewer.Viewer.test_fast_scroll)
unittest.main(module=None, argv=["unittest", "discover", "-s", "tests", "-v"])
`;

const command = (name, ...args) => execFileSync(name, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const gh = (...args) => command("gh", ...args);
const details = (title, text) => `<details><summary>${title}</summary>\n\n~~~~\n${text.slice(-25000).trim()}\n~~~~\n\n</details>`;

async function latest() {
  const res = await fetch("https://product-details.mozilla.org/1.0/firefox_versions.json");
  const version = res.ok && (await res.json()).LATEST_FIREFOX_VERSION;
  if (!/^\d+(\.\d+){1,3}$/.test(version)) throw new Error("Could not read the latest Firefox version.");
  return version;
}

// Returns the results in order. The last one may have failed.
async function qualify(version, work) {
  const inputs = join(work, "inputs");
  const runtime = join(work, "runtime");
  const source = join(work, "remote-tabs");
  const keys = join(work, "keys");
  for (const dir of [inputs, runtime, keys]) mkdirSync(dir);
  const release = "https://archive.mozilla.org/pub/firefox/releases/" + version + "/";
  const url = release + "linux-x86_64/en-US/firefox-" + version + ".tar.xz";
  await download(pins.worker, join(inputs, "worker.tar.gz"));
  command("curl", "-fsSL", "--proto", "=https", "--retry", "3", "--remote-name-all", "--output-dir", inputs,
    url, release + "SHA512SUMS", release + "SHA512SUMS.asc", release + "KEY");
  // gpgv accepts every key in its keyring, even a revoked one. Give it only
  // the pinned key with its current signing subkeys.
  const gpg = (...args) => command("gpg", "--homedir", keys, "--batch", "--quiet", ...args);
  gpg("--import", join(inputs, "KEY"));
  gpg("--export-filter", "drop-subkey=expired -t || revoked -t", "--output", join(keys, "mozilla.gpg"), "--export", mozilla);

  const results = [];
  // The checks never see the workflow's token.
  const env = { PATH: process.env.PATH, HOME: work, LANG: "C.UTF-8", MOZILLA_RELEASE_KEYRING: join(keys, "mozilla.gpg"),
    FIREFOX: join(runtime, "firefox/firefox"),
    // The runner's kernel is too old for the lock around WebGL. This machine is thrown away.
    WEBGL_WITHOUT_LOCK: "1" };
  function passes(name, minutes, cwd, ...args) {
    const file = join(work, "log");
    const log = openSync(file, "w");
    const { status, error } = spawnSync(args[0], args.slice(1),
      { cwd, env, stdio: ["ignore", log, log], timeout: minutes * 60000, killSignal: "SIGKILL" });
    closeSync(log);
    const output = readFileSync(file, "utf8") + (error ? "\nError: " + error.message : "");
    console.log("== " + name + "\n" + output);
    results.push({ name, output, ok: status === 0 });
    return status === 0;
  }
  if (passes("Mozilla signature and worker qualification", 10, root,
    process.execPath, "browser/runtime-release.mjs", "try", version, inputs, runtime)) {
    // Git checks the source against the commit recorded in the pinned worker.
    const revision = readFileSync(join(runtime, "worker/NOTICES"), "utf8").match(/^Remote Tabs ([a-f0-9]{40})\n/)[1];
    command("git", "-c", "advice.detachedHead=false", "clone", "--quiet", "--depth=1", "--revision=" + revision, "https://github.com/nostreka/remote-tabs", source);
    command("make", "-C", source);
    passes("Remote Tabs test suites", 15, source, "python3", "-c", suites);
  }
  const bytes = readFileSync(join(inputs, "firefox-" + version + ".tar.xz"));
  return { results, firefox: { version, url, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } };
}

function success({ version }, results) {
  return `The branch \`firefox-${version}\` moves Browser from Firefox ${pins.firefox.version} to ${version}. **[Open the pull request](${repo}/compare/main...firefox-${version}?expand=1)**. The published worker \`${worker}\` stays the same, so \`minAiBuild\` does too.

${results.map(({ name, output }) => `- **${name}** passed. ${output.match(/^Ran .* tests? in .*$/m)?.[0] ?? ""}`.trim()).join("\n")}

Nothing is signed or published yet. After the merge, close this issue and continue with [the Browser release steps](${repo}/blob/main/RELEASING.md#browser-runtime-for-remote-tabs).

${results.map(({ name, output }) => details(name, output)).join("\n\n")}

${run}`;
}

function failure({ version }, { name, output }) {
  const lines = output.split("\n").filter(line =>
    /^(FAIL|ERROR): |^[\w.]*(Error|Exception|Expired): |^gpgv: BAD|^Browser release qualification failed/.test(line));
  return `Browser stays on Firefox ${pins.firefox.version}. With Firefox ${version}, the published worker \`${worker}\` failed this check: **${name}**.

~~~~
${lines.join("\n").slice(0, 10000) || "No error line found. See the log."}
~~~~

${details("Log", output)}

To repeat it on Linux, run \`node browser/firefox-release.mjs ${version}\`. The scheduled job keeps trying and closes this report once this version passes, for example with a newer worker.

${run}`;
}

async function main(requested) {
  if (requested && !/^\d+(\.\d+){1,3}(b\d+)?$/.test(requested)) throw new Error("Invalid Firefox version.");
  const version = requested || await latest();
  const pinTitle = `Pin Firefox ${version} for Browser`;
  const failTitle = `Firefox ${version} fails Browser qualification`;
  // Only this workflow's own issues count, open or closed.
  const issues = requested ? [] : JSON.parse(gh("issue", "list", "--app", "github-actions", "--state", "all",
    "--limit", "1000", "--json", "title,url"));
  const [prepared, reported] = [pinTitle, failTitle].map(title => issues.find(issue => issue.title === title));
  if (!requested) {
    if (version.localeCompare(pins.firefox.version, "en", { numeric: true }) <= 0) {
      return console.log("Browser already uses Firefox " + pins.firefox.version + ".");
    }
    if (prepared) return console.log("Already prepared in " + prepared.url);
  }
  const work = mkdtempSync(join(tmpdir(), "firefox-release-"));
  try {
    const { results, firefox } = await qualify(version, work);
    const ok = results.every(result => result.ok);
    const title = ok ? pinTitle : failTitle;
    const body = ok ? success(firefox, results) : failure(firefox, results.at(-1));
    const pin = JSON.stringify({ ...pins, build: pins.build + 1, firefox }, null, 2) + "\n";
    if (requested) {
      console.log(`== Would open this issue\n${title}\n\n${body}`);
      if (ok) console.log("== With this browser/qualified.json\n" + pin);
      return;
    }
    if (ok) {
      writeFileSync(pinned, pin);
      command("git", "-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "commit", "--quiet", "-m", title, "browser/qualified.json");
      // A branch without an issue is left from an interrupted run.
      command("git", "-c", "credential.helper=!gh auth git-credential", "push", "--quiet", "--force", "origin",
        "HEAD:refs/heads/firefox-" + version);
      if (reported) gh("issue", "close", reported.url, "--comment", `Firefox ${version} now passes with \`${worker}\`.`);
    } else if (reported) return console.log("Already reported in " + reported.url);
    const file = join(work, "body.md");
    writeFileSync(file, body);
    console.log(gh("issue", "create", "--title", title, "--body-file", file));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

process.umask(0o077);
await main(process.argv[2]);
