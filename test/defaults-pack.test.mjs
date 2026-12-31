// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadBundledLibrary } from "../build/seszat/shared/library-parser.mjs";
import { createLibraryStore } from "../build/seszat/shared/library-store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULTS_DIR = path.join(ROOT, "defaults");

const MAX_FILE_BYTES = 64 * 1024;
const MAX_FILES_PER_SKILL = 256;
const MAX_PURPOSE_CHARS = 1024;
const MAX_TOTAL_RULES_BYTES = 96 * 1024;
const MAX_TOTAL_CATALOG_BYTES = 28 * 1024;

const EXPECTED_RULES = ["boundaries", "craft-standards", "seszat-workflow"];
const EXPECTED_SKILLS = [
  "codebase-design",
  "debating",
  "debugging",
  "grilling",
  "implementing",
  "migrating",
  "nostreka-work",
  "orchestrating",
  "parallel-agents",
  "planning",
  "prepare-repo",
  "prototyping",
  "researching",
  "reviewing",
  "ticketing",
  "ui-design",
  "ui-review",
  "verifying",
  "wayfinding",
  "writing-for-agents",
];

// Regression guard: prevent legacy tracker/vault names, plugin-prefixed skill references,
// excluded optional/private skills, or model-specific UI lock-ins from slipping into defaults/.
const FORBIDDEN_PATTERNS = [
  { label: "legacy tracker/vault names", re: /\b(kata|\.kata\.toml|obsidian|tetrahome|tetracube)\b/i },
  {
    label: "plugin-prefixed skill reference",
    re: /\b(craft|design-workflow|nostreka-work|nostreka-design|unity-workflow|infra-workflow|personal-workflow):[a-z][a-z-]+\b/i,
  },
  {
    label: "excluded optional or private skill/workflow name",
    re: /\b(nostreka-brand|computer-use|unity-workflow|infra-workflow|personal-workflow|infra-onedev|infra-ops|infra-secrets|infra-wepwawet|home-assistant|todoist|household|onedev|wepwawet|op-agent|nostreka-toolbox|tod-agent|agent-substrate)\b/i,
  },
  {
    label: "model-specific UI lock-in",
    re: /\b(only codex|codex-only|codex may do ui)\b/i,
  },
];

function parseFrontmatter(text, filePath) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.ok(match, `Missing YAML frontmatter in ${filePath}`);
  const meta = {};
  for (const rawLine of match[1].split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    assert.ok(colon > 0, `Malformed frontmatter line in ${filePath}: ${rawLine}`);
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    meta[key] = value;
  }
  const body = match[2].trim();
  assert.ok(body.length > 0, `Empty body in ${filePath}`);
  return { meta, body };
}

function walkFiles(dir, relBase = "") {
  const out = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = path.join(dir, entry);
    const rel = relBase ? `${relBase}/${entry}` : entry;
    const stat = lstatSync(full);
    assert.ok(!stat.isSymbolicLink(), `Symlink forbidden in defaults/: ${rel}`);
    if (stat.isDirectory()) {
      out.push(...walkFiles(full, rel));
    } else if (stat.isFile()) {
      assert.equal(stat.mode & 0o111, 0, `Executable file forbidden in defaults/: ${rel}`);
      assert.ok(stat.size <= MAX_FILE_BYTES, `File exceeds 64 KiB limit: ${rel} (${stat.size} B)`);
      const buf = readFileSync(full);
      assert.ok(!buf.includes(0), `NUL byte forbidden in defaults/: ${rel}`);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
      out.push({ full, rel, text, size: buf.byteLength });
    } else {
      assert.fail(`Unsupported file type in defaults/: ${rel}`);
    }
  }
  return out;
}

// Catches malformed frontmatter, budget overflows, broken relative links, executable bits,
// symlinks, NUL bytes, or legacy/non-portable references in the bundled defaults/ pack.
test("bundled defaults/ pack satisfies schema, budgets, links, and portability rules", () => {
  const topEntries = readdirSync(DEFAULTS_DIR).sort();
  assert.deepEqual(topEntries, ["rules", "skills"]);

  const rulesDir = path.join(DEFAULTS_DIR, "rules");
  const ruleFiles = walkFiles(rulesDir);
  assert.deepEqual(
    ruleFiles.map(f => f.rel),
    EXPECTED_RULES.map(name => `${name}.md`),
  );

  let totalRulesBytes = 0;
  for (const file of ruleFiles) {
    const stem = file.rel.slice(0, -3);
    const { meta, body } = parseFrontmatter(file.text, `defaults/rules/${file.rel}`);
    assert.equal(meta.name, stem, `Rule name must match slug in ${file.rel}`);
    assert.equal(meta.for, "work", `Rule must be scoped for: work in ${file.rel}`);
    totalRulesBytes += Buffer.byteLength(`## ${meta.name}\n${body}\n\n`, "utf8");
  }
  assert.ok(
    totalRulesBytes <= MAX_TOTAL_RULES_BYTES,
    `Bundled rules exceed 96 KiB budget: ${totalRulesBytes} B`,
  );

  const skillsDir = path.join(DEFAULTS_DIR, "skills");
  const skillDirs = readdirSync(skillsDir).sort();
  assert.deepEqual(skillDirs, EXPECTED_SKILLS);

  let totalCatalogBytes = 0;
  for (const skillName of skillDirs) {
    const dir = path.join(skillsDir, skillName);
    const files = walkFiles(dir);
    assert.ok(files.length <= MAX_FILES_PER_SKILL, `Too many files in skill ${skillName}`);
    const main = files.find(f => f.rel === "SKILL.md");
    assert.ok(main, `Missing SKILL.md in defaults/skills/${skillName}`);

    const { meta, body } = parseFrontmatter(main.text, `defaults/skills/${skillName}/SKILL.md`);
    assert.equal(meta.name, skillName, `Skill name must match directory in ${skillName}`);
    assert.equal(meta.for, "work", `Skill must be scoped for: work in ${skillName}`);
    assert.ok(
      meta.description && meta.description.length > 0 && meta.description.length <= MAX_PURPOSE_CHARS,
      `Invalid description in ${skillName}`,
    );
    if (skillName === "prepare-repo") {
      assert.equal(meta.invocation, "explicit", "prepare-repo must have invocation: explicit");
    } else {
      assert.ok(
        meta.invocation === undefined || meta.invocation === "auto",
        `Unexpected invocation mode in ${skillName}: ${meta.invocation}`,
      );
    }

    const tag = meta.invocation === "explicit" ? " [explicit]" : "";
    totalCatalogBytes += Buffer.byteLength(`- \`${meta.name}\`${tag} — ${meta.description}\n`, "utf8");

    // Verify all relative Markdown links outside code spans/blocks resolve to sibling files within that skill.
    const fileSet = new Set(files.map(f => f.rel));
    for (const file of files) {
      const baseDir = path.posix.dirname(file.rel);
      const stripped = file.text
        .replace(/```[\s\S]*?```/g, "")
        .replace(/`[^`\n]+`/g, "");
      for (const linkMatch of stripped.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const target = linkMatch[1].split("#")[0];
        if (!target || /^(https?:|mailto:)/.test(target)) continue;
        const resolved = path.posix.normalize(baseDir === "." ? target : path.posix.join(baseDir, target));
        assert.ok(
          !resolved.startsWith("..") && fileSet.has(resolved),
          `Broken or out-of-skill link "${target}" in defaults/skills/${skillName}/${file.rel}`,
        );
      }
    }
    assert.ok(body.length > 0);
  }
  assert.ok(
    totalCatalogBytes <= MAX_TOTAL_CATALOG_BYTES,
    `Bundled skill catalog exceeds 28 KiB budget: ${totalCatalogBytes} B`,
  );

  // Portability sweep across every file in defaults/.
  const allFiles = walkFiles(DEFAULTS_DIR);
  for (const file of allFiles) {
    for (const { label, re } of FORBIDDEN_PATTERNS) {
      const m = file.text.match(re);
      assert.equal(m, null, `Forbidden ${label} match (${m?.[0]}) in defaults/${file.rel}`);
    }
  }
});

// Catches parser or packaging regressions when loading the real defaults/ pack into the unified store.
test("bundled defaults/ pack loads cleanly through shared library-parser and library-store", () => {
  const parsed = loadBundledLibrary(DEFAULTS_DIR);
  assert.deepEqual(
    parsed.filter(e => e.kind === "instruction").map(e => e.name),
    EXPECTED_RULES,
  );
  assert.deepEqual(
    parsed.filter(e => e.kind === "skill").map(e => e.name),
    EXPECTED_SKILLS,
  );
  assert.equal(parsed.find(e => e.name === "prepare-repo")?.invocation, "explicit");
  assert.ok(parsed.find(e => e.name === "planning")?.files["technical-design.md"]);
  assert.ok(parsed.find(e => e.name === "planning")?.files["user-behavior.md"]);
  assert.ok(parsed.find(e => e.name === "ui-design")?.files["references/exploration.md"]);

  // Verify staged build/seszat/defaults/ loads automatically into createLibraryStore and stays work-only.
  const db = new DatabaseSync(":memory:");
  try {
    const store = createLibraryStore(db);
    assert.deepEqual(store.snapshot("personal").context.instructions, []);
    assert.deepEqual(store.snapshot("personal").context.skills.map(s => s.name), ["compare", "check_evidence"]);
    const work = store.compileForWork({ spaceId: "personal", driver: "codex" });
    assert.match(work.rules, /lookup_context.*before.*product behavior/);
    assert.equal(work.instructions.length, EXPECTED_RULES.length);
    assert.equal(work.skills.length, EXPECTED_SKILLS.length);
    assert.ok(work.readSkill("planning", "technical-design.md")?.length > 0);
    assert.ok(work.readSkill("researching", "tracing-code.md")?.length > 0);
    const workGuides = ["documents.md", "tasks.md"];
    assert.deepEqual(Object.keys(parsed.find(e => e.name === "nostreka-work").files).sort(), workGuides);
    for (const guide of workGuides) {
      assert.ok(work.readSkill("nostreka-work", guide)?.length > 0, guide);
    }
  } finally {
    db.close();
  }
});
