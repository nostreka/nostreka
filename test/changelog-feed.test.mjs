// SPDX-License-Identifier: MPL-2.0
// Catches drift between docs/changelog/index.html and docs/changelog/feed.xml, plus broken Atom XML generation.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_INPUT,
  DEFAULT_OUTPUT,
  parseChangelogDays,
  renderAtomFeed,
} from "../.github/scripts/changelog-feed.mjs";

const GENERATOR = fileURLToPath(new URL("../.github/scripts/changelog-feed.mjs", import.meta.url));

test("docs/changelog/feed.xml stays in sync with docs/changelog/index.html and parses as Atom 1.0", () => {
  const html = readFileSync(DEFAULT_INPUT, "utf8");
  const feed = readFileSync(DEFAULT_OUTPUT, "utf8");
  const days = parseChangelogDays(html);

  assert.equal(feed, renderAtomFeed(html), "Regenerate docs/changelog/feed.xml with: node .github/scripts/changelog-feed.mjs");
  assert.ok(days.length >= 6);
  assert.match(feed, /<updated>\d{4}-\d{2}-\d{2}T12:00:00Z<\/updated>/);
  assert.ok(feed.includes(`<id>https://nostreka.com/changelog/#${days[0].id}</id>`));
  assert.ok(!feed.includes("YYYY-MM-DD"), "Template comment must not leak into feed.xml");

  const parsed = execFileSync(
    "python3",
    [
      "-c",
      [
        "import json, sys, xml.etree.ElementTree as ET",
        "NS = {'a': 'http://www.w3.org/2005/Atom'}",
        "root = ET.fromstring(sys.stdin.read())",
        "entries = root.findall('a:entry', NS)",
        "print(json.dumps({",
        "  'tag': root.tag,",
        "  'count': len(entries),",
        "  'firstId': entries[0].findtext('a:id', default='', namespaces=NS),",
        "  'firstTitle': entries[0].findtext('a:title', default='', namespaces=NS),",
        "  'firstContentHasUl': '<ul>' in entries[0].findtext('a:content', default='', namespaces=NS),",
        "}))",
      ].join("\n"),
    ],
    { input: feed, encoding: "utf8" },
  );
  const summary = JSON.parse(parsed);
  assert.equal(summary.tag, "{http://www.w3.org/2005/Atom}feed");
  assert.equal(summary.count, Math.min(days.length, 30));
  assert.equal(summary.firstId, `https://nostreka.com/changelog/#${days[0].id}`);
  assert.equal(summary.firstTitle, days[0].title);
  assert.equal(summary.firstContentHasUl, true);

  const okCheck = spawnSync(process.execPath, [GENERATOR, "--check"], { encoding: "utf8" });
  assert.equal(okCheck.status, 0, okCheck.stderr);

  const dir = mkdtempSync(join(tmpdir(), "nostreka-feed-"));
  try {
    const staleOutput = join(dir, "feed.xml");
    writeFileSync(staleOutput, "<feed/>", "utf8");
    const staleCheck = spawnSync(process.execPath, [GENERATOR, "--check", "--output", staleOutput], {
      encoding: "utf8",
    });
    assert.equal(staleCheck.status, 1);
    assert.match(staleCheck.stderr, /out of date/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderAtomFeed ignores template comments, escapes HTML entities once, and enforces day invariants", () => {
  const sample = `
    <!--
      <section class="details day" id="YYYY-MM-DD">
        <h2><a href="#YYYY-MM-DD"><time datetime="YYYY-MM-DD">Month D, YYYY</time></a></h2>
        <div><ul><li>Template</li></ul></div>
      </section>
    -->
    <section class="details day" id="2026-12-20">
      <h2><a href="#2026-12-20"><time datetime="2026-12-20">December 20, 2026</time></a></h2>
      <div>
        <ul>
          <li><strong>Rules &amp; Skills.</strong> Escaped <code>&lt;tag&gt;</code>. <a href="https://github.com/nostreka/nostreka/pull/1">nostreka#1</a></li>
        </ul>
      </div>
    </section>
    <section class="details day" id="2026-12-19">
      <h2><a href="#2026-12-19"><time datetime="2026-12-19">December 19, 2026</time></a></h2>
      <div>
        <ul>
          <li><strong>Older day.</strong> Kept when within cap.</li>
        </ul>
      </div>
    </section>
  `;

  const xml = renderAtomFeed(sample, { maxEntries: 1 });
  assert.ok(!xml.includes("YYYY-MM-DD"));
  assert.ok(!xml.includes("2026-12-19"));
  assert.ok(xml.includes("Rules &amp;amp; Skills."));
  assert.ok(xml.includes("&amp;lt;tag&amp;gt;"));

  const decodedContent = execFileSync(
    "python3",
    [
      "-c",
      "import sys, xml.etree.ElementTree as ET; NS={'a':'http://www.w3.org/2005/Atom'}; print(ET.fromstring(sys.stdin.read()).find('a:entry/a:content', NS).text)",
    ],
    { input: xml, encoding: "utf8" },
  );
  assert.ok(decodedContent.includes("<strong>Rules &amp; Skills.</strong>"));
  assert.ok(decodedContent.includes("<code>&lt;tag&gt;</code>"));

  assert.throws(
    () =>
      parseChangelogDays(`
        <section class="details day" id="2026-12-18">
          <h2><a href="#2026-12-18"><time datetime="2026-12-18">December 18, 2026</time></a></h2>
          <div><ul><li>A</li></ul></div>
        </section>
        <section class="details day" id="2026-12-19">
          <h2><a href="#2026-12-19"><time datetime="2026-12-19">December 19, 2026</time></a></h2>
          <div><ul><li>B</li></ul></div>
        </section>
      `),
    /ordered newest first/,
  );

  assert.throws(
    () =>
      parseChangelogDays(`
        <section class="details day" id="2026-02-30">
          <h2><a href="#2026-02-30"><time datetime="2026-02-30">February 30, 2026</time></a></h2>
          <div><ul><li>Bad date</li></ul></div>
        </section>
      `),
    /Invalid changelog day id/,
  );
});
