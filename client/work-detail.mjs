// SPDX-License-Identifier: MPL-2.0
import { stripVTControlCharacters } from "node:util";

export const stepId = row => JSON.stringify([row.sourceThreadId, row.sourceItemId]);

const types = new Set(["command_execution", "dynamic_tool", "file_change", "file_search", "web_search"]);
const sectionLimit = 16384;

export function expandable({ visibility, sourceThreadId, sourceItemId, item }, threadId) {
  return visibility === "local" && sourceThreadId === threadId && item.threadId === threadId &&
    sourceItemId === item.id && types.has(item.type) && !sensitive(item.toolName);
}

// Withhold the whole result of a sensitive operation. A credential in stdout
// need not have any identifying prefix of its own.
export function sensitive(text) {
  return /secret|password|passwd|passphrase|credential|api[-_ ]?key|token|authorization|bearer\b|cookie|private[-_ ]?key/i.test(text) ||
    /\.env\b|\.pem\b|id_(rsa|ed25519)|\b(?:op|op-agent|sops)\s|\bprintenv\b|(?:^|[\s"'|;])env(?:$|["'|;])/i.test(text) ||
    /\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|:\/\/[^/:\s]+:[^/\s]+@|[?&](?:key|sig|signature)=/i.test(text);
}

// Only known program and operation names may cross in the initial state.
const programs = new Set("rg ls cat sed grep find pwd head tail echo printf curl node python python3 make".split(" "));
const tools = new Set("git npm pnpm yarn bun cargo go docker vp".split(" "));
const operations = new Set("status diff log show add commit push fetch checkout branch grep ls-files test build run install check lint".split(" "));

export function commandLabel(input) {
  const command = input.slice(0, 160).trimStart().replace(/^(?:\/[\w/-]+\/)?(?:ba|z|fi)?sh\s+-l?c\s+['"]?/, "");
  const [path, verb] = command.split(/[\s'";|&]+/, 2);
  const name = path.split("/").at(-1);
  if (tools.has(name)) return operations.has(verb) ? name + " " + verb : name;
  return programs.has(name) ? name : "Command";
}

// MCP envelopes can also carry images, app data and provider metadata.
function toolText(value, result, depth = 0) {
  if (depth > 4 || value == null) return;
  if (typeof value === "string") {
    if (!/^\s*[\[{]/.test(value)) return value;
    try { return toolText(JSON.parse(value), result, depth + 1); } catch { return; }
  }
  if (Array.isArray(value)) {
    if (value.length > 32) result.truncated = true;
    return value.slice(0, 32).map(v => toolText(v, result, depth + 1)).filter(Boolean).join("\n");
  }
  const body = value.content ?? value.text ?? value.result ?? value.structuredContent ?? value.arguments;
  if (body != null) return toolText(body, result, depth + 1);
  const fields = ["command", "cmd", "code", "path", "file_path", "pattern", "query", "url",
    "description", "title", "message", "summary", "status", "output", "stdout", "stderr", "exitCode"];
  return fields.filter(key => ["string", "number", "boolean"].includes(typeof value[key]))
    .map(key => key + ": " + value[key]).join("\n");
}

function fileDiff(item) {
  if (item.status !== "completed") return;
  const { diffStr, oldStr, newStr, changes } = item;
  if (diffStr && /^(?:diff --git |Index: |--- |@@|-.*\n\+)/m.test(diffStr)) return diffStr;
  if (changes?.length > 1) return;
  const lines = (text, prefix) => text ? text.replace(/\n$/, "").split("\n").map(line => prefix + line).join("\n") : "";
  // Some providers record raw contents on add/delete, or a replacement pair.
  if (diffStr && changes?.[0]?.operation === "add") return lines(diffStr, "+");
  if (diffStr && changes?.[0]?.operation === "delete") return lines(diffStr, "-");
  if (oldStr != null && newStr != null && oldStr !== newStr)
    return [lines(oldStr, "-"), lines(newStr, "+")].filter(Boolean).join("\n");
}

export function workSections(id, item) {
  const result = { id, sections: [] };
  function add(label, value, diff = false) {
    if (!value || value.includes("\0")) return;
    const text = stripVTControlCharacters(value);
    if (!text.trim()) return;
    if (sensitive(text)) {
      result.withheld = true;
      return;
    }
    if (text.length > sectionLimit || text.includes("… output truncated for transport")) result.truncated = true;
    result.sections.push({ label, text: text.slice(0, sectionLimit).toWellFormed(), ...(diff && { diff }) });
  }
  if (item.type === "command_execution" || item.type === "dynamic_tool") {
    const command = item.type === "command_execution";
    if (sensitive(item.toolName) || sensitive(command ? item.input : JSON.stringify(item.input)))
      return { ...result, withheld: true };
    add(command ? "Command" : "Input", command ? item.input : toolText(item.input, result));
    add("Output", command ? item.output : toolText(item.output, result));
  } else if (item.type === "file_change") {
    if (sensitive(item.fileName) || item.changes?.some(file => sensitive(file.path) || sensitive(file.oldPath)))
      return { ...result, withheld: true };
    add("Diff", fileDiff(item), true);
  } else if (item.type === "file_search" || item.type === "web_search") {
    add("Search", item.pattern ?? item.patterns?.join("\n"));
    if (result.withheld) return result;
    add("Results", item.results?.slice(0, 50).map(row => row.fileName ?? row.title ?? row.url).join("\n"));
    if (item.results?.length > 50) result.truncated = true;
  }
  return result;
}
