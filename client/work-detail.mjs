// SPDX-License-Identifier: MPL-2.0
import { stripVTControlCharacters } from "node:util";

export const stepId = row => JSON.stringify([row.sourceThreadId, row.sourceItemId]);

const types = new Set(["command_execution", "dynamic_tool", "file_change", "file_search", "web_search"]);
const sectionLimit = 16384;

export function expandable({ visibility, sourceThreadId, sourceItemId, item }, threadId) {
  return visibility === "local" && sourceThreadId === threadId && item.threadId === threadId &&
    sourceItemId === item.id && types.has(item.type);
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
    if (text.length > sectionLimit || text.includes("… output truncated for transport")) result.truncated = true;
    result.sections.push({ label, text: text.slice(0, sectionLimit).toWellFormed(), ...(diff && { diff }) });
  }
  if (item.type === "command_execution" || item.type === "dynamic_tool") {
    const command = item.type === "command_execution";
    add(command ? "Command" : "Input", command ? item.input : toolText(item.input, result));
    add("Output", command ? item.output : toolText(item.output, result));
  } else if (item.type === "file_change") {
    add("Diff", fileDiff(item), true);
  } else if (item.type === "file_search" || item.type === "web_search") {
    add("Search", item.pattern ?? item.patterns?.join("\n"));
    add("Results", item.results?.slice(0, 50).map(row => row.fileName ?? row.title ?? row.url).join("\n"));
    if (item.results?.length > 50) result.truncated = true;
  }
  return result;
}
