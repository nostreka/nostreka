// SPDX-License-Identifier: MPL-2.0
// Generate docs/changelog/feed.xml (Atom 1.0) from docs/changelog/index.html.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = "https://nostreka.com";
const CHANGELOG_URL = `${SITE}/changelog/`;
const FEED_URL = `${CHANGELOG_URL}feed.xml`;
const FEED_TITLE = "Nostreka Changelog";
const FEED_SUBTITLE =
  "What changed in Nostreka, day by day, across the browser, Nostreka AI, Seszat, Connect, mobile and Tasks.";
const DEFAULT_MAX_ENTRIES = 30;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_INPUT = resolve(REPO_ROOT, "docs/changelog/index.html");
export const DEFAULT_OUTPUT = resolve(REPO_ROOT, "docs/changelog/feed.xml");

function decodeHtmlEntities(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, name) => ({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    "#39": "'",
  }[name]));
}

function escapeXmlText(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttr(text) {
  return escapeXmlText(text).replace(/"/g, "&quot;");
}

function isValidIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function getAttr(attrs, name) {
  const match = new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return match ? (match[1] ?? match[2]) : null;
}

function dedent(block) {
  const lines = block.replace(/^\s*\n/, "").replace(/\s+$/, "").split("\n");
  const indents = lines
    .filter(line => line.trim().length > 0)
    .map(line => line.match(/^[ \t]*/)[0].length);
  const minIndent = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map(line => line.slice(minIndent)).join("\n").trim();
}

export function parseChangelogDays(html) {
  const stripped = html.replace(/<!--[\s\S]*?-->/g, "");
  const sectionPattern = /<section\b([^>]*)>([\s\S]*?)<\/section>/g;
  const days = [];
  const seen = new Set();

  for (const match of stripped.matchAll(sectionPattern)) {
    const [, attrs, body] = match;
    const className = getAttr(attrs, "class") ?? "";
    if (!/(?:^|\s)day(?:\s|$)/.test(className)) continue;

    const id = getAttr(attrs, "id");
    if (!id || !isValidIsoDate(id)) {
      throw new Error(`Invalid changelog day id: ${id ?? "(missing)"}`);
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate changelog day id: ${id}`);
    }
    if (days.length > 0 && id >= days[days.length - 1].id) {
      throw new Error(`Changelog days must be ordered newest first (${id} after ${days[days.length - 1].id})`);
    }
    seen.add(id);

    const timeMatch = /<time\b([^>]*)>([\s\S]*?)<\/time>/.exec(body);
    if (!timeMatch) {
      throw new Error(`Missing <time> heading in changelog day ${id}`);
    }
    const datetime = getAttr(timeMatch[1], "datetime");
    if (datetime !== id) {
      throw new Error(`Mismatched <time datetime="${datetime ?? ""}"> in changelog day ${id}`);
    }
    const title = decodeHtmlEntities(timeMatch[2]).trim();
    if (!title) {
      throw new Error(`Empty date label in changelog day ${id}`);
    }

    const divStart = body.indexOf("<div>");
    const divEnd = body.lastIndexOf("</div>");
    if (divStart === -1 || divEnd === -1 || divEnd <= divStart) {
      throw new Error(`Missing content <div> in changelog day ${id}`);
    }
    const contentHtml = dedent(body.slice(divStart + "<div>".length, divEnd));
    if (!contentHtml) {
      throw new Error(`Empty content in changelog day ${id}`);
    }

    days.push({ id, title, html: contentHtml });
  }

  if (days.length === 0) {
    throw new Error("No changelog day sections found.");
  }

  return days;
}

// What Tet needs to know about a change: where it has to be installed and which part of the home has to be on.
const APPS = ["desktop", "web", "phone"];
export const NEEDS = ["projects", "document-search", "library", "caretaker", "daily-report", "tasks", "backup"];
const plain = html => decodeHtmlEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

export function parseChangelogEntries(html) {
  return parseChangelogDays(html).map(({ id, html: body }) => {
    const seen = new Set();
    const entries = [...body.matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/g)].map(([, attrs, content]) => {
      const title = plain(/<strong>([\s\S]*?)<\/strong>/.exec(content)?.[1] ?? "");
      const words = name => (getAttr(attrs, name) ?? "").split(" ").filter(Boolean);
      const places = words("data-in"), needs = words("data-needs"), security = getAttr(attrs, "data-security");
      if (!title || !places.length || !(places.every(app => APPS.includes(app)) || (places.length === 1 && ["home", "other"].includes(places[0]))))
        throw new Error(`Say in data-in where "${title}" (${id}) has to be installed: home, other or apps out of ${APPS.join(", ")}`);
      if (needs.some(need => !NEEDS.includes(need))) throw new Error(`Unknown data-needs of "${title}" (${id}). Use: ${NEEDS.join(", ")}`);
      if (security != null && security !== "important") throw new Error(`Unknown data-security of "${title}" (${id}). Use: important`);
      const refs = [...content.matchAll(/<a\b[^>]*>([\w.-]+#\d+)<\/a>/g)].map(match => match[1]);
      // The first pull request names the entry, so that a better wording does not make it news again.
      let key = `${id}/${refs[0] ?? title}`;
      while (seen.has(key)) key += "+";
      seen.add(key);
      return { id: key, title, text: plain(content.replace(/<strong>[\s\S]*?<\/strong>/, "").replace(/<a\b[^>]*>[\w.-]+#\d+<\/a>/g, "")), in: places, needs, ...(security === "important" && { security: true }), refs };
    });
    const releases = [...body.matchAll(/github\.com\/nostreka\/([\w.-]+)\/releases\/tag\/v?([\w.-]+)/g)].map(([, repo, version]) => ({ repo, version }));
    return { id, entries, releases };
  });
}

export function renderAtomFeed(html, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const days = parseChangelogDays(html).slice(0, maxEntries);
  const feedUpdated = `${days[0].id}T12:00:00Z`;

  const entries = days.map(day => {
    const url = `${CHANGELOG_URL}#${day.id}`;
    const timestamp = `${day.id}T12:00:00Z`;
    return [
      "  <entry>",
      `    <id>${escapeXmlText(url)}</id>`,
      `    <title>${escapeXmlText(day.title)}</title>`,
      `    <link rel="alternate" type="text/html" href="${escapeXmlAttr(url)}"/>`,
      `    <published>${timestamp}</published>`,
      `    <updated>${timestamp}</updated>`,
      `    <content type="html">${escapeXmlText(day.html.replace(/<li\b[^>]*>/g, "<li>"))}</content>`,
      "  </entry>",
    ].join("\n");
  });

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en" xml:base="${CHANGELOG_URL}">`,
    `  <id>${CHANGELOG_URL}</id>`,
    `  <title>${escapeXmlText(FEED_TITLE)}</title>`,
    `  <subtitle>${escapeXmlText(FEED_SUBTITLE)}</subtitle>`,
    `  <link rel="self" type="application/atom+xml" href="${FEED_URL}"/>`,
    `  <link rel="alternate" type="text/html" href="${CHANGELOG_URL}"/>`,
    `  <icon>${SITE}/assets/nostreka-small.svg</icon>`,
    `  <updated>${feedUpdated}</updated>`,
    "  <author>",
    "    <name>Nostreka</name>",
    `    <uri>${SITE}/</uri>`,
    "  </author>",
    ...entries,
    "</feed>",
    "",
  ].join("\n");
}

function parseArgs(argv) {
  let check = false;
  let input = DEFAULT_INPUT;
  let output = DEFAULT_OUTPUT;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--input" && i + 1 < argv.length) {
      input = resolve(argv[++i]);
    } else if (arg === "--output" && i + 1 < argv.length) {
      output = resolve(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return { check, input, output };
}

function main() {
  const { check, input, output } = parseArgs(process.argv.slice(2));
  const html = readFileSync(input, "utf8");
  const expected = renderAtomFeed(html);

  if (check) {
    const actual = existsSync(output) ? readFileSync(output, "utf8") : null;
    if (actual !== expected) {
      process.stderr.write(
        `${output} is out of date. Run: node .github/scripts/changelog-feed.mjs\n`,
      );
      process.exit(1);
    }
    return;
  }

  writeFileSync(output, expected, "utf8");
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main();
}
