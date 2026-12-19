// SPDX-License-Identifier: MPL-2.0
// Shared discovery, YAML frontmatter parser and strict text-only validator for
// both Nostreka's bundled `defaults/` library and attached Git repository sources.
import { execFile as execFileCb, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export const MAX_ENTRIES = 500;
export const MAX_NAME_CHARS = 160;
export const MAX_PURPOSE_CHARS = 1024;
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_FILES_PER_SKILL = 256;

const VALID_HARNESSES = new Set(["codex", "claudeAgent", "antigravity"]);
const VALID_FOR_ROLES = new Set(["tet", "work", "all"]);
const VALID_ROLE_MODES = new Set(["always", "skill", false]);
const VALID_INVOCATIONS = new Set(["auto", "explicit"]);
const IGNORED_NAMES = new Set([".gitkeep", ".DS_Store"]);

export class LibraryValidationError extends Error {
  constructor(message, { filePath = null, commitSha = null, status = 400 } = {}) {
    super(message);
    this.name = "LibraryValidationError";
    this.status = status;
    this.filePath = filePath;
    this.commitSha = commitSha;
  }
}

export function isValidRelativeSkillPath(path) {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) return false;
  if (path === "SKILL.md" || path.includes("\0") || path.includes("\\") || path.startsWith("/")) {
    return false;
  }
  return path.split("/").every(seg => seg.length > 0 && seg !== "." && seg !== "..");
}

export function normalizeSubpath(raw) {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") {
    throw new LibraryValidationError("Subpath must be a string.");
  }
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new LibraryValidationError("Invalid repository subpath.");
  }
  const parts = trimmed.split("/");
  if (parts.some(seg => !seg || seg === "." || seg === "..")) {
    throw new LibraryValidationError("Invalid repository subpath.");
  }
  return parts.join("/");
}

export function deterministicEntryId(namespace, kind, name) {
  return createHash("sha256").update(`${namespace}\0${kind}\0${name}`).digest("hex").slice(0, 32);
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function decodeUtf8Text(buf, filePath, commitSha = null) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.byteLength > MAX_FILE_BYTES) {
    throw new LibraryValidationError(
      `${filePath} exceeds the 64 KiB text limit.`,
      { filePath, commitSha },
    );
  }
  if (buf.includes(0)) {
    throw new LibraryValidationError(
      `${filePath} appears to be a binary file (UTF-8 text only).`,
      { filePath, commitSha },
    );
  }
  try {
    return utf8Decoder.decode(buf);
  } catch {
    throw new LibraryValidationError(
      `${filePath} is not valid UTF-8 text.`,
      { filePath, commitSha },
    );
  }
}

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === "\"") {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseYamlScalar(raw, filePath, commitSha, lineNo) {
  const cleaned = stripInlineComment(raw).trim();
  if (cleaned === "") return "";
  if (cleaned.startsWith("\"")) {
    let i = 1;
    let escaped = false;
    while (i < cleaned.length) {
      const ch = cleaned[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        break;
      }
      i++;
    }
    if (i >= cleaned.length || cleaned[i] !== "\"" || cleaned.slice(i + 1).trim() !== "") {
      throw new LibraryValidationError(
        `Invalid double-quoted string in ${filePath} frontmatter (line ${lineNo}).`,
        { filePath, commitSha },
      );
    }
    try {
      return JSON.parse(cleaned.slice(0, i + 1));
    } catch {
      throw new LibraryValidationError(
        `Invalid escape sequence in ${filePath} frontmatter (line ${lineNo}).`,
        { filePath, commitSha },
      );
    }
  }
  if (cleaned.startsWith("'")) {
    let out = "";
    let i = 1;
    let closed = false;
    while (i < cleaned.length) {
      if (cleaned[i] === "'") {
        if (cleaned[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        closed = true;
        i++;
        break;
      }
      out += cleaned[i];
      i++;
    }
    if (!closed || cleaned.slice(i).trim() !== "") {
      throw new LibraryValidationError(
        `Invalid single-quoted string in ${filePath} frontmatter (line ${lineNo}).`,
        { filePath, commitSha },
      );
    }
    return out;
  }
  if (cleaned.startsWith("[")) {
    if (!cleaned.endsWith("]")) {
      throw new LibraryValidationError(
        `Unclosed inline list in ${filePath} frontmatter (line ${lineNo}).`,
        { filePath, commitSha },
      );
    }
    const inner = cleaned.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let current = "";
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (inDouble) {
        current += ch;
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === "\"") inDouble = false;
        continue;
      }
      if (inSingle) {
        current += ch;
        if (ch === "'") {
          if (inner[i + 1] === "'") {
            current += "'";
            i++;
          } else {
            inSingle = false;
          }
        }
        continue;
      }
      if (ch === "\"") {
        inDouble = true;
        current += ch;
      } else if (ch === "'") {
        inSingle = true;
        current += ch;
      } else if (ch === ",") {
        if (!current.trim()) {
          throw new LibraryValidationError(
            `Empty list item in ${filePath} frontmatter (line ${lineNo}).`,
            { filePath, commitSha },
          );
        }
        items.push(parseYamlScalar(current, filePath, commitSha, lineNo));
        current = "";
      } else {
        current += ch;
      }
    }
    if (inSingle || inDouble) {
      throw new LibraryValidationError(
        `Unclosed quote inside list in ${filePath} frontmatter (line ${lineNo}).`,
        { filePath, commitSha },
      );
    }
    if (!current.trim()) {
      throw new LibraryValidationError(
        `Trailing comma in list in ${filePath} frontmatter (line ${lineNo}).`,
        { filePath, commitSha },
      );
    }
    items.push(parseYamlScalar(current, filePath, commitSha, lineNo));
    return items;
  }
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (cleaned === "null" || cleaned === "~") return null;
  return cleaned;
}

export function parseFrontmatter(rawText, filePath, commitSha = null) {
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return { meta: {}, body: normalized.trim() };
  }
  const lines = normalized.split("\n");
  let endIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "---" || trimmed === "...") {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) {
    throw new LibraryValidationError(
      `Unclosed YAML frontmatter in ${filePath}.`,
      { filePath, commitSha },
    );
  }
  const fmLines = lines.slice(1, endIndex);
  const body = lines.slice(endIndex + 1).join("\n").trim();
  const meta = {};
  let i = 0;
  while (i < fmLines.length) {
    const line = fmLines[i];
    const lineNo = i + 2;
    if (!line.trim() || line.trimStart().startsWith("#")) {
      i++;
      continue;
    }
    if (/^\s/.test(line)) {
      throw new LibraryValidationError(
        `Unexpected indentation in ${filePath} frontmatter (line ${lineNo}).`,
        { filePath, commitSha },
      );
    }
    const match = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line);
    if (!match) {
      throw new LibraryValidationError(
        `Invalid frontmatter syntax in ${filePath} (line ${lineNo}).`,
        { filePath, commitSha },
      );
    }
    const key = match[1];
    const rest = match[2].trim();
    const cleanedRest = stripInlineComment(rest).trim();

    if (/^[|>][+-]?$/.test(cleanedRest)) {
      const style = cleanedRest[0];
      const chomp = cleanedRest[1] || "";
      const blockLines = [];
      let baseIndent = null;
      i++;
      while (i < fmLines.length) {
        const next = fmLines[i];
        if (!next.trim()) {
          blockLines.push("");
          i++;
          continue;
        }
        const indentMatch = /^(\s+)/.exec(next);
        if (!indentMatch) break;
        const indent = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(next.slice(baseIndent));
        i++;
      }
      while (blockLines.length && blockLines[blockLines.length - 1] === "") {
        blockLines.pop();
      }
      let value;
      if (style === "|") {
        value = blockLines.join("\n");
      } else {
        const paragraphs = [];
        let buf = [];
        for (const bl of blockLines) {
          if (bl === "") {
            if (buf.length) {
              paragraphs.push(buf.join(" "));
              buf = [];
            } else {
              paragraphs.push("");
            }
          } else {
            buf.push(bl.trim());
          }
        }
        if (buf.length) paragraphs.push(buf.join(" "));
        value = paragraphs.join("\n");
      }
      meta[key] = chomp === "-" ? value.trimEnd() : value;
      continue;
    }

    if (cleanedRest === "") {
      // Block sequence, nested mapping, or null value.
      i++;
      const nested = [];
      while (i < fmLines.length) {
        const next = fmLines[i];
        if (!next.trim() || next.trimStart().startsWith("#")) {
          i++;
          continue;
        }
        if (!/^\s/.test(next)) break;
        nested.push({ text: next, lineNo: i + 2 });
        i++;
      }
      if (!nested.length) {
        meta[key] = null;
      } else if (nested.every(item => /^\s+-\s+/.test(item.text) || /^\s+-$/.test(item.text))) {
        meta[key] = nested.map(item =>
          parseYamlScalar(item.text.replace(/^\s+-\s*/, ""), filePath, commitSha, item.lineNo),
        );
      } else if (nested.every(item => /^\s+[A-Za-z0-9_.-]+\s*:/.test(item.text))) {
        // Opaque nested metadata mapping (allowed for unrecognized third-party keys like `metadata:`).
        meta[key] = { __nestedMap: true };
      } else {
        throw new LibraryValidationError(
          `Invalid block value for '${key}' in ${filePath} frontmatter (line ${nested[0].lineNo}).`,
          { filePath, commitSha },
        );
      }
      continue;
    }

    meta[key] = parseYamlScalar(rest, filePath, commitSha, lineNo);
    i++;
  }
  return { meta, body };
}

function validateStringList(raw, key, filePath, commitSha, { allowedValues = null } = {}) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) {
    throw new LibraryValidationError(
      `'${key}' in ${filePath} must be a non-empty list (up to 64 items).`,
      { filePath, commitSha },
    );
  }
  const items = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim() || item.trim().length > MAX_NAME_CHARS) {
      throw new LibraryValidationError(
        `Invalid item in '${key}' in ${filePath}.`,
        { filePath, commitSha },
      );
    }
    const trimmed = item.trim();
    if (allowedValues && !allowedValues.has(trimmed)) {
      throw new LibraryValidationError(
        `Unsupported '${key}' value '${trimmed}' in ${filePath}.`,
        { filePath, commitSha },
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      items.push(trimmed);
    }
  }
  return items;
}

function validateForRoles(meta, defaultFor, filePath, commitSha) {
  const hasFor = Object.hasOwn(meta, "for") && meta.for !== null;
  const hasTet = Object.hasOwn(meta, "tet") && meta.tet !== null;
  const hasWork = Object.hasOwn(meta, "work") && meta.work !== null;
  if (hasFor && (hasTet || hasWork)) {
    throw new LibraryValidationError(
      `Use either 'for' or explicit 'tet'/'work' role modes in ${filePath}, not both.`,
      { filePath, commitSha },
    );
  }
  if (hasFor) {
    if (typeof meta.for !== "string" || !VALID_FOR_ROLES.has(meta.for)) {
      throw new LibraryValidationError(
        `Invalid 'for' value '${String(meta.for)}' in ${filePath} (expected tet, work, or all).`,
        { filePath, commitSha },
      );
    }
    return meta.for;
  }
  if (hasTet || hasWork) {
    const out = {};
    for (const role of ["tet", "work"]) {
      if (!Object.hasOwn(meta, role) || meta[role] === null) continue;
      const val = meta[role];
      if (!VALID_ROLE_MODES.has(val)) {
        throw new LibraryValidationError(
          `Invalid '${role}' role mode '${String(val)}' in ${filePath} (expected always, skill, or false).`,
          { filePath, commitSha },
        );
      }
      out[role] = val;
    }
    if (!Object.keys(out).length || Object.values(out).every(v => v === false)) {
      throw new LibraryValidationError(
        `Role filter in ${filePath} must enable at least one role.`,
        { filePath, commitSha },
      );
    }
    return out;
  }
  return defaultFor;
}

/**
 * Pure validator/compiler for raw file records discovered under a library root.
 * Only `rules/` and `skills/` are inspected; unrelated files outside them are ignored.
 * Inside `rules/` and `skills/`, symlinks, Git submodules, executables (`100755`),
 * binary files, oversized files, and invalid frontmatter fail validation cleanly.
 */
export function parseLibraryTree(
  rawFiles,
  {
    source = "bundled",
    sourceId = "bundled",
    commitSha = null,
    defaultRuleFor = "all",
    defaultSkillFor = "work",
  } = {},
) {
  const entries = [];
  const seenKeys = new Set();
  const skillsByDir = new Map();

  for (const item of rawFiles) {
    const relPath = item.relPath;
    if (!relPath.startsWith("rules/") && !relPath.startsWith("skills/")) continue;

    if (item.mode === "120000") {
      throw new LibraryValidationError(
        `Symlink not allowed inside Rules & Skills: ${relPath}.`,
        { filePath: relPath, commitSha },
      );
    }
    if (item.mode === "160000") {
      throw new LibraryValidationError(
        `Git submodule not allowed inside Rules & Skills: ${relPath}.`,
        { filePath: relPath, commitSha },
      );
    }
    if (item.mode === "100755") {
      throw new LibraryValidationError(
        `Executable file (mode 100755) not allowed inside Rules & Skills: ${relPath}.`,
        { filePath: relPath, commitSha },
      );
    }
    if (item.mode !== "100644") {
      throw new LibraryValidationError(
        `Unsupported file mode ${item.mode} inside Rules & Skills: ${relPath}.`,
        { filePath: relPath, commitSha },
      );
    }

    const baseName = relPath.split("/").pop();
    if (IGNORED_NAMES.has(baseName)) continue;

    if (relPath.startsWith("rules/")) {
      const rest = relPath.slice("rules/".length);
      // Validate UTF-8 text even for stray non-.md files so binary payloads inside rules/ always fail.
      const text = decodeUtf8Text(item.content, relPath, commitSha);
      if (rest.includes("/") || !rest.endsWith(".md")) {
        throw new LibraryValidationError(
          `Only top-level Markdown files (rules/*.md) are allowed in rules/: ${relPath}.`,
          { filePath: relPath, commitSha },
        );
      }
      const slug = rest.slice(0, -".md".length).trim();
      const { meta, body } = parseFrontmatter(text, relPath, commitSha);
      if (Object.hasOwn(meta, "invocation") && meta.invocation !== null) {
        throw new LibraryValidationError(
          `'invocation' is only valid on skills, not rules (${relPath}).`,
          { filePath: relPath, commitSha },
        );
      }
      const name = meta.name != null ? String(meta.name).trim() : slug;
      if (typeof (meta.name ?? slug) !== "string" || !name || name.length > MAX_NAME_CHARS) {
        throw new LibraryValidationError(
          `Invalid rule name in ${relPath}.`,
          { filePath: relPath, commitSha },
        );
      }
      if (!body || Buffer.byteLength(body, "utf8") > MAX_FILE_BYTES) {
        throw new LibraryValidationError(
          `Rule ${relPath} must have non-empty content within 64 KiB.`,
          { filePath: relPath, commitSha },
        );
      }
      const purpose = meta.description ?? meta.purpose ?? "";
      if (typeof purpose !== "string" || purpose.trim().length > MAX_PURPOSE_CHARS) {
        throw new LibraryValidationError(
          `Invalid description in ${relPath}.`,
          { filePath: relPath, commitSha },
        );
      }
      const forRoles = validateForRoles(meta, defaultRuleFor, relPath, commitSha);
      const hosts = validateStringList(meta.hosts, "hosts", relPath, commitSha);
      const harnesses = validateStringList(meta.harnesses, "harnesses", relPath, commitSha, {
        allowedValues: VALID_HARNESSES,
      });
      const key = `instruction\0${name}`;
      if (seenKeys.has(key)) {
        throw new LibraryValidationError(
          `Duplicate rule name '${name}' in ${relPath}.`,
          { filePath: relPath, commitSha },
        );
      }
      seenKeys.add(key);
      entries.push({
        id: deterministicEntryId(sourceId, "instruction", name),
        kind: "instruction",
        name,
        purpose: purpose.trim(),
        instructions: body,
        files: {},
        enabled: true,
        source,
        sourceId,
        forRoles,
        hosts,
        harnesses,
        invocation: "auto",
        commitSha,
      });
      continue;
    }

    // skills/
    const rest = relPath.slice("skills/".length);
    const slash = rest.indexOf("/");
    const text = decodeUtf8Text(item.content, relPath, commitSha);
    if (slash === -1) {
      throw new LibraryValidationError(
        `Skills must live in skills/<name>/SKILL.md (unexpected file ${relPath}).`,
        { filePath: relPath, commitSha },
      );
    }
    const dir = rest.slice(0, slash);
    const inner = rest.slice(slash + 1);
    let bucket = skillsByDir.get(dir);
    if (!bucket) {
      bucket = { dir, mainPath: null, mainText: null, files: {} };
      skillsByDir.set(dir, bucket);
    }
    if (inner === "SKILL.md") {
      bucket.mainPath = relPath;
      bucket.mainText = text;
    } else {
      if (!isValidRelativeSkillPath(inner)) {
        throw new LibraryValidationError(
          `Invalid skill file path: ${relPath}.`,
          { filePath: relPath, commitSha },
        );
      }
      bucket.files[inner] = text;
    }
  }

  for (const [dir, bucket] of [...skillsByDir.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (bucket.mainText === null) {
      throw new LibraryValidationError(
        `Skill directory skills/${dir}/ is missing SKILL.md.`,
        { filePath: `skills/${dir}`, commitSha },
      );
    }
    const filePath = bucket.mainPath;
    const siblingCount = Object.keys(bucket.files).length;
    if (siblingCount > MAX_FILES_PER_SKILL) {
      throw new LibraryValidationError(
        `Skill ${filePath} exceeds the ${MAX_FILES_PER_SKILL}-file limit.`,
        { filePath, commitSha },
      );
    }
    const { meta, body } = parseFrontmatter(bucket.mainText, filePath, commitSha);
    const rawName = meta.name !== undefined && meta.name !== null ? meta.name : dir;
    if (typeof rawName !== "string" || !rawName.trim() || rawName.trim().length > MAX_NAME_CHARS) {
      throw new LibraryValidationError(
        `Invalid skill name in ${filePath}.`,
        { filePath, commitSha },
      );
    }
    const name = rawName.trim();
    const rawPurpose = meta.description !== undefined && meta.description !== null
      ? meta.description
      : meta.purpose;
    if (typeof rawPurpose !== "string" || !rawPurpose.trim() || rawPurpose.trim().length > MAX_PURPOSE_CHARS) {
      throw new LibraryValidationError(
        `Skill ${filePath} must define a 'description' (up to ${MAX_PURPOSE_CHARS} characters).`,
        { filePath, commitSha },
      );
    }
    if (!body || Buffer.byteLength(body, "utf8") > MAX_FILE_BYTES) {
      throw new LibraryValidationError(
        `Skill ${filePath} must have non-empty Markdown instructions within 64 KiB.`,
        { filePath, commitSha },
      );
    }
    const forRoles = validateForRoles(meta, defaultSkillFor, filePath, commitSha);
    const hosts = validateStringList(meta.hosts, "hosts", filePath, commitSha);
    const harnesses = validateStringList(meta.harnesses, "harnesses", filePath, commitSha, {
      allowedValues: VALID_HARNESSES,
    });
    let invocation = "auto";
    if (Object.hasOwn(meta, "invocation") && meta.invocation !== null) {
      if (typeof meta.invocation !== "string" || !VALID_INVOCATIONS.has(meta.invocation)) {
        throw new LibraryValidationError(
          `Invalid 'invocation' value '${String(meta.invocation)}' in ${filePath} (expected auto or explicit).`,
          { filePath, commitSha },
        );
      }
      invocation = meta.invocation;
    }
    const key = `skill\0${name}`;
    if (seenKeys.has(key)) {
      throw new LibraryValidationError(
        `Duplicate skill name '${name}' in ${filePath}.`,
        { filePath, commitSha },
      );
    }
    seenKeys.add(key);
    const sortedFiles = Object.fromEntries(
      Object.entries(bucket.files).sort(([a], [b]) => a.localeCompare(b)),
    );
    entries.push({
      id: deterministicEntryId(sourceId, "skill", name),
      kind: "skill",
      name,
      purpose: rawPurpose.trim(),
      instructions: body,
      files: sortedFiles,
      enabled: true,
      source,
      sourceId,
      forRoles,
      hosts,
      harnesses,
      invocation,
      commitSha,
    });
  }

  if (entries.length > MAX_ENTRIES) {
    throw new LibraryValidationError(
      `Source exceeds the ${MAX_ENTRIES}-entry Rules & Skills limit.`,
      { commitSha },
    );
  }
  entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  return entries;
}

// Load read-only bundled defaults from a directory on disk (`defaults/rules/*.md`
// and `defaults/skills/<name>/SKILL.md`). Returns `[]` if the directory does not exist.
export function loadBundledLibrary(defaultsDir) {
  if (!defaultsDir || !existsSync(defaultsDir)) return [];
  const rawFiles = [];

  function walk(absDir, relPrefix) {
    if (!existsSync(absDir)) return;
    const rootStat = lstatSync(absDir);
    if (rootStat.isSymbolicLink()) {
      rawFiles.push({ relPath: `${relPrefix}/`, mode: "120000", content: null });
      return;
    }
    if (!rootStat.isDirectory()) return;
    for (const dirent of readdirSync(absDir).sort()) {
      const childAbs = join(absDir, dirent);
      const childRel = `${relPrefix}/${dirent}`;
      const st = lstatSync(childAbs);
      if (st.isSymbolicLink()) {
        rawFiles.push({ relPath: childRel, mode: "120000", content: null });
      } else if (st.isDirectory()) {
        walk(childAbs, childRel);
      } else if (st.isFile()) {
        const executable = (st.mode & 0o111) !== 0;
        rawFiles.push({
          relPath: childRel,
          mode: executable ? "100755" : "100644",
          content: executable ? null : readFileSync(childAbs),
        });
      }
    }
  }

  walk(join(defaultsDir, "rules"), "rules");
  walk(join(defaultsDir, "skills"), "skills");
  return parseLibraryTree(rawFiles, {
    source: "bundled",
    sourceId: "bundled",
    defaultRuleFor: "work",
    defaultSkillFor: "work",
  });
}

function parseLsTreeZ(stdout) {
  const records = [];
  let offset = 0;
  while (offset < stdout.length) {
    const nul = stdout.indexOf(0, offset);
    if (nul === -1) break;
    const entry = stdout.subarray(offset, nul).toString("utf8");
    offset = nul + 1;
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const header = entry.slice(0, tab).trim().split(/\s+/);
    const path = entry.slice(tab + 1);
    const [mode, type, oid, sizeStr] = header;
    const size = sizeStr === "-" || sizeStr === undefined ? null : Number(sizeStr);
    records.push({ mode, type, oid, size, path });
  }
  return records;
}

const MAX_REPO_FILES = 512;
const MAX_TOTAL_REPO_BYTES = 2 * 1024 * 1024;
const GIT_INSPECT_TIMEOUT_MS = 30_000;

async function readGitBlobs(gitDir, oids, { signal, timeoutMs = GIT_INSPECT_TIMEOUT_MS, maxTotalBytes = MAX_TOTAL_REPO_BYTES } = {}) {
  if (!oids.length) return new Map();
  if (signal?.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    throw err;
  }
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", gitDir, "cat-file", "--batch"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let stderr = "";
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(value);
    };
    const killChild = () => {
      try { child.kill("SIGKILL"); } catch {}
    };
    const onAbort = () => {
      killChild();
      const err = new Error("Aborted");
      err.name = "AbortError";
      finish(err);
    };
    const timer = setTimeout(() => {
      killChild();
      finish(new LibraryValidationError("Timed out reading repository contents."));
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });

    // Overhead allowance for batch headers (`<sha> blob <size>\n` + trailing `\n`).
    const maxBufferBytes = maxTotalBytes + oids.length * 128;
    child.stdout.on("data", chunk => {
      totalBytes += chunk.length;
      if (totalBytes > maxBufferBytes) {
        killChild();
        finish(new LibraryValidationError("Repository Rules & Skills content exceeds the 2 MiB total size limit."));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", err => finish(err));
    child.on("close", code => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error(stderr.trim() || `git cat-file exited with code ${code}`));
        return;
      }
      const buf = Buffer.concat(chunks);
      const out = new Map();
      let pos = 0;
      for (const expectedOid of oids) {
        const nl = buf.indexOf(0x0a, pos);
        if (nl === -1) {
          finish(new Error("Unexpected end of git cat-file output."));
          return;
        }
        const header = buf.subarray(pos, nl).toString("utf8");
        pos = nl + 1;
        const parts = header.split(" ");
        if (parts[1] === "missing") {
          finish(new Error(`Missing git blob ${expectedOid}.`));
          return;
        }
        const size = Number(parts[2]);
        if (!Number.isSafeInteger(size) || size < 0 || pos + size > buf.length) {
          finish(new Error("Corrupt git cat-file output."));
          return;
        }
        out.set(expectedOid, buf.subarray(pos, pos + size));
        pos += size + 1; // trailing LF
      }
      finish(null, out);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(oids.join("\n") + "\n");
  });
}

/**
 * Inspect and validate ONLY `rules/` and `skills/` inside a Git commit tree
 * without checking files out onto disk. Detects symlinks (`120000`), submodules
 * (`160000`), and executables (`100755`) directly from canonical Git tree modes.
 */
export async function parseGitCommitTree(
  gitDir,
  { commitSha, subpath = "", sourceId, signal } = {},
) {
  const cleanSubpath = normalizeSubpath(subpath);
  const rootPrefix = cleanSubpath ? `${cleanSubpath}/` : "";
  const rootSpec = cleanSubpath ? `${commitSha}:${cleanSubpath}` : commitSha;

  // Check top-level entries at rootSpec so we catch a symlink/submodule at `rules` or `skills` itself.
  let topOut;
  try {
    const res = await execFile(
      "git",
      ["-C", gitDir, "ls-tree", "-l", "-z", rootSpec],
      { encoding: "buffer", maxBuffer: 4 * 1024 * 1024, timeout: GIT_INSPECT_TIMEOUT_MS, signal },
    );
    topOut = res.stdout;
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new LibraryValidationError(
      cleanSubpath
        ? `Subpath '${cleanSubpath}' was not found in commit ${commitSha.slice(0, 8)}.`
        : `Could not read commit tree ${commitSha.slice(0, 8)}.`,
      { filePath: cleanSubpath || ".", commitSha },
    );
  }

  const topEntries = parseLsTreeZ(topOut);
  const rawFiles = [];
  const treePathsToWalk = [];

  for (const entry of topEntries) {
    if (entry.path !== "rules" && entry.path !== "skills") continue;
    const fullRel = `${rootPrefix}${entry.path}`;
    if (entry.mode === "120000") {
      throw new LibraryValidationError(
        `Symlink not allowed inside Rules & Skills: ${fullRel}.`,
        { filePath: fullRel, commitSha },
      );
    }
    if (entry.mode === "160000") {
      throw new LibraryValidationError(
        `Git submodule not allowed inside Rules & Skills: ${fullRel}.`,
        { filePath: fullRel, commitSha },
      );
    }
    if (entry.type === "tree") {
      treePathsToWalk.push(entry.path);
    } else {
      throw new LibraryValidationError(
        `'${fullRel}' must be a directory inside the repository.`,
        { filePath: fullRel, commitSha },
      );
    }
  }

  const toFetch = [];
  let cumulativeBytes = 0;
  for (const sub of treePathsToWalk) {
    const { stdout } = await execFile(
      "git",
      ["-C", gitDir, "ls-tree", "-r", "-l", "-z", `${commitSha}:${rootPrefix}${sub}`],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: GIT_INSPECT_TIMEOUT_MS, signal },
    );
    for (const record of parseLsTreeZ(stdout)) {
      const relPath = `${sub}/${record.path}`;
      const displayPath = `${rootPrefix}${relPath}`;
      if (record.mode === "120000" || record.mode === "160000" || record.mode === "100755" || record.mode !== "100644") {
        rawFiles.push({ relPath, displayPath, mode: record.mode, content: null });
        continue;
      }
      const baseName = relPath.split("/").pop();
      if (IGNORED_NAMES.has(baseName)) continue;
      if (record.size !== null && record.size > MAX_FILE_BYTES) {
        throw new LibraryValidationError(
          `${displayPath} exceeds the 64 KiB text limit.`,
          { filePath: displayPath, commitSha },
        );
      }
      if (toFetch.length >= MAX_REPO_FILES) {
        throw new LibraryValidationError(
          `Repository exceeds the ${MAX_REPO_FILES}-file limit inside rules/ and skills/.`,
          { filePath: displayPath, commitSha },
        );
      }
      cumulativeBytes += record.size ?? 0;
      if (cumulativeBytes > MAX_TOTAL_REPO_BYTES) {
        throw new LibraryValidationError(
          "Repository Rules & Skills content exceeds the 2 MiB total size limit.",
          { filePath: displayPath, commitSha },
        );
      }
      toFetch.push({ relPath, displayPath, oid: record.oid, mode: record.mode });
    }
  }

  const uniqueOids = [...new Set(toFetch.map(f => f.oid))];
  const blobs = await readGitBlobs(gitDir, uniqueOids, { signal });
  for (const item of toFetch) {
    rawFiles.push({
      relPath: item.relPath,
      mode: item.mode,
      content: blobs.get(item.oid) ?? Buffer.alloc(0),
    });
  }

  const shortSha = commitSha.slice(0, 7);
  try {
    return parseLibraryTree(rawFiles, {
      source: `repo:${sourceId}@${shortSha}`,
      sourceId,
      commitSha,
      defaultRuleFor: "all",
      defaultSkillFor: "work",
    });
  } catch (error) {
    if (error instanceof LibraryValidationError && cleanSubpath && error.filePath && !error.filePath.startsWith(rootPrefix)) {
      throw new LibraryValidationError(error.message, {
        filePath: `${rootPrefix}${error.filePath}`,
        commitSha,
        status: error.status,
      });
    }
    throw error;
  }
}
