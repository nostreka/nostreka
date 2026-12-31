// SPDX-License-Identifier: MPL-2.0
// The author's own test of a change for kottos/check.mjs --test. The file exports a `criterion`, one sentence
// that says what must be true, and either `test` for a fix or `positive` and `negative` for a new feature.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import * as helpers from "./playwright.mjs";

const CASES = {
  before: "without the change",
  after: "with the change",
  positive: "positive case",
  negative: "negative case",
};
export const describeCase = name => CASES[name];

/** Loads the test once, so every run uses the same one, and keeps a copy with the evidence. Fills in `record`. */
export async function loadChangeTest(record, artifactsDir) {
  let module, bytes;
  try {
    bytes = readFileSync(record.file);
    record.sha256 = createHash("sha256").update(bytes).digest("hex");
    const url = pathToFileURL(record.file);
    url.searchParams.set("sha256", record.sha256);
    module = await import(url.href);
  } catch (error) {
    throw new Error(`Cannot load the test of the change: ${error.message}`, { cause: error });
  }
  const { criterion, test, positive, negative, browser = {} } = module;
  const functions = [test, positive, negative].map(value => typeof value === "function").join();
  const kind = { "true,false,false": "fix", "false,true,true": "feature" }[functions];
  if (typeof criterion !== "string" || !criterion.trim() || !kind)
    throw new Error(`${record.file} must export a criterion and either test() for a fix, or positive() and negative() for a new feature.`);
  writeFileSync(join(artifactsDir, `change-${basename(record.file)}`), bytes);
  Object.assign(record, { kind, criterion: criterion.trim().replace(/\s+/g, " ") });
  for (const name of kind === "fix" ? ["before", "after"] : ["positive", "negative"]) record[name] = { result: "not_run" };
  return { kind, browser, before: test, after: test, positive, negative };
}

/** Runs one case in a new signed-in browser and saves its trace and screenshot. Throws what the test throws. */
export async function runCase({ test, name, instance: { origin, data, remote }, packageDir, artifactsDir, signal }) {
  const browser = await helpers.launchBrowser({ handleSignals: !signal });
  const close = () => { browser.close().catch(() => {}); };
  signal?.addEventListener("abort", close, { once: true });
  try {
    await helpers.withTracedPage(browser, { ...test.browser,
      tracePath: join(artifactsDir, `change-${name}-trace.zip`), screenshotPath: join(artifactsDir, `change-${name}.png`),
    }, async page => {
      await helpers.approveBrowserSession(page, { origin, data, packageDir, remote });
      await test[name]({ ...helpers, page, origin, signal });
    });
  } finally {
    signal?.removeEventListener("abort", close);
    await browser.close().catch(() => {});
  }
}

/** What the runs together say about the change. */
export function judgeChange({ kind, ...runs }) {
  const results = (kind === "fix" ? ["after", "before"] : ["positive", "negative"]).map(name => runs[name].result);
  for (const result of ["interrupted", "error"]) if (results.includes(result)) return result;
  if (kind === "fix" ? results[0] === "failed" : results.includes("failed")) return "failed";
  if (results.includes("not_run")) return "not_run";
  return kind === "fix" && results[1] === "passed" ? "not_reproduced" : "verified";
}
