// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, packages/client-runtime/src/work-log/presentation.ts.
// See seszat/T3-LICENSE.

const plural = new Intl.PluralRules("pl");
const english = new Intl.ListFormat("en");
const polish = new Intl.ListFormat("pl");
const priority = { command_execution: 0, file_change: 0, web_search: 1, file_search: 1, dynamic_tool: 2 };

function actionLabel(type, count, t) {
  const form = plural.select(count);
  const pl = (one, few, many) => form === "one" ? one : form === "few" ? few : many;
  const suffix = count === 1 ? "" : "s";
  switch (type) {
    case "command_execution":
      return t(`Ran ${count} command${suffix}`, `Wykonano ${count} ${pl("polecenie", "polecenia", "poleceń")}`);
    case "file_change":
      return t(`Changed ${count} file${suffix}`, `Zmieniono ${count} ${pl("plik", "pliki", "plików")}`);
    case "web_search":
      return t(`Searched the web ${count} time${suffix}`, `Przeszukano sieć ${count} ${pl("raz", "razy", "razy")}`);
    case "file_search":
      return t(`Searched code ${count} time${suffix}`, `Przeszukano kod ${count} ${pl("raz", "razy", "razy")}`);
    case "dynamic_tool":
      return t(`Used ${count} tool${suffix}`, `Użyto ${count} ${count === 1 ? "narzędzia" : "narzędzi"}`);
    default:
      return t(`Performed ${count} other action${suffix}`, `Wykonano ${count} ${pl("inną czynność", "inne czynności", "innych czynności")}`);
  }
}

function changedFiles(entries) {
  const paths = new Set();
  let omitted = 0;
  for (const { files, total } of entries) {
    for (const { path } of files) {
      if (path === "Private file") omitted++;
      else paths.add(path);
    }
    omitted += total - files.length;
  }
  return paths.size + omitted;
}

export function summarizeToolGroup(entries, t) {
  const tools = entries.filter(entry => entry.type !== "reasoning");
  if (!tools.length) {
    const count = entries.length;
    return { type: "reasoning", label: count === 1 ? t("Thought", "Myśl") : t(`Thought (×${count})`, `Myśl (×${count})`) };
  }
  const groups = Map.groupBy(tools, entry => entry.type);
  // Pick the two highest-priority actions, then describe them in timeline order.
  const selected = [...groups.keys()].sort((a, b) => priority[a] - priority[b]).slice(0, 2);
  const labels = [];
  let remaining = tools.length;
  for (const [type, group] of groups) {
    if (!selected.includes(type)) continue;
    remaining -= group.length;
    labels.push(actionLabel(type, type === "file_change" ? changedFiles(group) : group.length, t));
  }
  if (remaining) labels.push(actionLabel("other", remaining, t));
  if (labels.length === 1) return { type: selected[0], label: labels[0] };
  const clauses = labels.map((label, i) => i ? label[0].toLowerCase() + label.slice(1) : label);
  return { type: "mixed", label: t(english, polish).format(clauses) };
}

export function liveThoughtLine(markdown) {
  const heading = /^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)/.exec(markdown)?.[1];
  const text = (heading ?? markdown).replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]+/gm, "").replace(/\*\*|`+|~~/g, "").replace(/\s+/g, " ").trim();
  const end = /[.?!]["'”’)]?(?=\s)|[。！？]["'”’）」』]?/.exec(text);
  return !heading && end ? text.slice(0, end.index + end[0].length) : text;
}
