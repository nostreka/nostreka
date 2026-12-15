// SPDX-License-Identifier: MPL-2.0
import { memo, useEffect, useState } from "react";
import { Check, ChevronRight, CircleAlert, Clock, FileDiff, Files, GitBranch, ListChecks,
  LockKeyhole, Search, Terminal, Wrench } from "lucide-react";
import { request, t } from "./ui.js";
import { CopyText } from "./controls.jsx";

function failure(entry) {
  return entry.status === "failed" || !!entry.exitCode;
}

const polish = new Intl.PluralRules("pl");

export const TurnDivider = memo(function TurnDivider({ fold, open, toggle }) {
  const seconds = fold.seconds;
  const duration = [seconds >= 3600 && Math.floor(seconds / 3600) + t("h", " godz."),
    seconds >= 60 && Math.floor(seconds / 60) % 60 + t("m", " min"),
    seconds < 3600 && seconds % 60 + t("s", " s")].filter(Boolean).join(" ");
  return <button className="turn-divider" aria-expanded={open} onClick={() => toggle(fold.id)}>
    <Clock aria-hidden="true" />
    {fold.continued ? t("Continued", "Dalsza praca") : t("Worked", "Praca")}
    {seconds > 0 && t(" for ", " · ") + duration}
    {fold.steps > 0 && <span>{fold.steps} {t(fold.steps === 1 ? "step" : "steps",
      { one: "krok", few: "kroki", many: "kroków" }[polish.select(fold.steps)])}</span>}
    <ChevronRight aria-hidden="true" />
  </button>;
}, (a, b) => a.open === b.open && a.toggle === b.toggle && JSON.stringify(a.fold) === JSON.stringify(b.fold));

function Counts({ item }) {
  return <span className="counts">
    {item.additions != null && <span className="added">+{item.additions}</span>}
    {item.deletions != null && <span className="removed">−{item.deletions}</span>}
  </span>;
}

function Diff({ text }) {
  return text.split("\n").map((line, i) => {
    const style = /^(diff --git |Index: |--- |\+\+\+ )/.test(line) ? "file-header" :
      line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : line.startsWith("@@") ? "hunk" : "";
    return <span key={i} className={style}>{line + "\n"}</span>;
  });
}

const sectionNames = { Command: "Polecenie", Input: "Dane wejściowe", Output: "Wynik",
  Search: "Zapytanie", Results: "Wyniki", Diff: "Zmiany" };

const Output = memo(function Output({ id }) {
  const [detail, setDetail] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    request("workDetail", { id }).then(data => {
      if (active) setDetail(data?.id === id ? data : { error: true });
    }, () => { if (active) setDetail({ error: true }); });
    return () => { active = false; };
  }, [id, attempt]);
  if (!detail) return <small role="status">{t("Loading details…", "Wczytywanie szczegółów…")}</small>;
  if (detail.error) return <div className="row wrap" role="status">
    {t("Couldn’t load details.", "Nie udało się pobrać szczegółów.")}
    <button className="secondary" onClick={() => { setDetail(null); setAttempt(attempt + 1); }}>
      {t("Retry", "Spróbuj ponownie")}
    </button>
  </div>;
  return <>
    {detail.sections.map(({ label, text, diff }) => <div key={label} className="code-block">
      <div className="row"><span className="grow">{t(label, sectionNames[label] ?? label)}</span>
        <CopyText label={t("Copy " + label.toLowerCase(), "Kopiuj · " + sectionNames[label])} text={text} /></div>
      <pre tabIndex={0} className={diff ? "diff" : ""}>{diff ? <Diff text={text} /> : text}</pre>
    </div>)}
    {detail.withheld ? <small className="row"><LockKeyhole />{t("Sensitive content hidden.", "Ukryto dane wrażliwe.")}</small> :
      !detail.sections.length && <small>{t("No details available.", "Brak szczegółów.")}</small>}
    {detail.truncated && <small>{t("Only part of this output is available.", "Dostępna jest tylko część wyniku.")}</small>}
  </>;
});

const icons = { command_execution: Terminal, dynamic_tool: Wrench, file_change: FileDiff,
  todo_list: ListChecks, file_search: Search, web_search: Search, checkpoint: Files };
const labels = new Map(Object.entries({
  Command: "Polecenie", "File change": "Zmiana pliku", "Tool call": "Wywołanie narzędzia",
  "File search": "Wyszukiwanie plików", "Web search": "Wyszukiwanie w sieci", Checkpoint: "Punkt kontrolny",
  Subagent: "Podagent", "Task list": "Lista zadań", "Context compaction": "Skracanie kontekstu",
  Handoff: "Przekazanie", Fork: "Odgałęzienie", "New thread": "Nowy wątek", "Stop requested": "Żądanie zatrzymania",
  "Background command": "Polecenie w tle", "Delegated task": "Zlecone zadanie", Notification: "Powiadomienie",
  "System notification": "Powiadomienie systemowe", "Background task": "Zadanie w tle",
  add: "Dodano", delete: "Usunięto", update: "Zmieniono", rename: "Przeniesiono",
  added: "Dodano", deleted: "Usunięto", modified: "Zmieniono", renamed: "Przeniesiono",
  running: "W toku", waiting: "Oczekuje", queued: "W kolejce", pending: "Oczekuje",
  cancelled: "Anulowano", interrupted: "Przerwano", declined: "Odrzucono",
}));

function translated(label) {
  const [name, count] = label.split(" · ");
  return t(label, labels.has(name) ? labels.get(name) + (count ? " · " + count : "") : label);
}

function filePath(path) {
  return path === "Private file" ? t("Private file", "Plik prywatny") : path;
}

function Path({ path }) {
  const name = path.split(/[\\/]/).pop();
  return <span className="work-path grow" title={path}>
    {name !== path && <bdi className="truncate">{path.slice(0, -name.length)}</bdi>}
    <bdi className="truncate">{name}</bdi>
  </span>;
}

function Status({ item }) {
  if (failure(item)) return <span className="step-state danger"><CircleAlert />
    {item.exitCode ? t("Exit ", "Kod ") + item.exitCode : t("Failed", "Błąd")}
  </span>;
  if (item.status === "completed") return <Check className="done" aria-label={t("Completed", "Ukończono")} />;
  if (!item.status) return null;
  return <span className={"step-state " + (item.status === "running" ? "accent" : "warning")}>
    <Clock />{t(item.status[0].toUpperCase() + item.status.slice(1), translated(item.status))}
  </span>;
}

function Step({ item, expanded, toggle, offline }) {
  const { files, type, status, label } = item;
  const Icon = icons[type] || Wrench;
  const file = files?.length === 1 && type === "file_change" ? files[0] : null;
  const description = translated(label);
  const summary = <>
    <Icon aria-hidden="true" />
    {file ? <Path path={filePath(file.path)} /> :
      <bdi className={"grow truncate" + (type === "command_execution" ? " technical" : "")} title={description}>
        {description}
      </bdi>}
    {files?.length > 1 && <span>{t("Files", "Pliki")} · {item.total || files.length}</span>}
    <Counts item={file && item.additions == null && item.deletions == null ? file : item} />
    <Status item={item} />
  </>;
  if (!item.expandable && !files?.length) return <div className="step row">{summary}</div>;
  return <div>
    <button className="step row" data-step={item.id} aria-expanded={expanded} onClick={toggle}>
      {summary}<ChevronRight aria-hidden="true" />
    </button>
    {expanded && <div className="step-body">
      {files?.map((change, index) => <div className="row change" key={index}>
        {change.kind && <span>{translated(change.kind)}</span>}
        <bdi className="grow">{change.oldPath && change.oldPath + " → "}{filePath(change.path)}</bdi>
        {!file && <Counts item={change} />}
      </div>)}
      {item.total > files?.length && <small>{t(`Showing ${files.length} of ${item.total} files`,
        `Widoczne pliki: ${files.length} z ${item.total}`)}</small>}
      {item.expandable && (offline ? <small>{t("Reconnect for details.", "Połącz się ponownie, by zobaczyć szczegóły.")}</small> :
        <Output key={status} id={item.id} />)}
    </div>}
  </div>;
}

const inspection = new Set(["rg", "ls", "cat", "grep", "find", "pwd", "head", "tail",
  "git status", "git diff", "git log", "git show", "git grep", "git ls-files"]);

function stage(item) {
  if (item.status !== "completed" || failure(item)) return;
  if (item.type === "file_search" || item.type === "web_search" ||
      (item.type === "command_execution" && inspection.has(item.label))) return t("Exploration", "Rozpoznanie");
  if (item.type === "command_execution") return t("Commands", "Polecenia");
  if (item.type === "dynamic_tool") return t("Tools", "Narzędzia");
}

export const WorkLog = memo(function WorkLog({ group, offline, open, toggle }) {
  const { entries } = group;
  const rows = [];
  const step = (item, key) => <Step key={item.id} item={item} expanded={open.has(key)} offline={offline}
    toggle={() => toggle(key)} />;
  // Never group across a message, file change, failure or active step.
  for (let i = 0; i < entries.length;) {
    const first = entries[i];
    const key = first.id + ":stage";
    const expanded = open.has(key);
    const name = stage(first);
    // Keep an inspected step in place when the stream completes it.
    if (!name || open.has(first.id)) {
      rows.push(step(first, first.id));
      i++;
      continue;
    }
    let end = i + 1;
    while (end < entries.length && stage(entries[end]) === name && !open.has(entries[end].id)) end++;
    const items = entries.slice(i, end);
    i = end;
    if (items.length < 3) {
      for (const item of items) rows.push(step(item, item.id));
      continue;
    }
    const Icon = icons[first.type];
    const names = new Set();
    for (const item of items) {
      names.add(item.label);
      if (names.size > 4) break;
    }
    rows.push(<div key={key}>
      <button className="step row stage" aria-expanded={expanded} onClick={() => toggle(key)}>
        <Icon aria-hidden="true" />{name} <span className="stage-count">{items.length}</span>
        <span className="grow truncate">{!expanded && [...names].slice(0, 4).map(translated).join(", ")}
          {!expanded && names.size > 4 && "…"}</span>
        <ChevronRight aria-hidden="true" />
      </button>
      {expanded && <div className="steps">{items.map(item => step(item, item.id + ":nested"))}</div>}
    </div>);
  }
  return <section className="work-log" aria-label={t("Work log", "Przebieg pracy")}>{rows}</section>;
}, (a, b) => a.open === b.open && a.offline === b.offline && a.toggle === b.toggle &&
  JSON.stringify(a.group.entries) === JSON.stringify(b.group.entries));

const modes = { "approval-required": t("Supervised", "Z nadzorem"),
  "auto-accept-edits": t("Auto-accept edits", "Automatyczna akceptacja zmian"),
  auto: "Auto", "full-access": t("Full access", "Pełny dostęp") };

export function Workspace({ state, select }) {
  const { branch, root, runtimeMode } = state.workspace ?? {};
  const files = new Map();
  for (const group of state.workLog || []) {
    for (const entry of group.entries) if (entry.type === "file_change" && entry.status === "completed") {
      for (const file of entry.files || []) files.set(file.path, { file, entry, group });
    }
  }
  if (!branch && !root && !runtimeMode && !files.size) return null;
  return <aside className="workspace stack" aria-label={t("Workspace", "Obszar roboczy")}>
    <strong>{state.projectId ? state.project : state.host}</strong>
    {branch && <small className="row"><GitBranch />{branch}</small>}
    {root && <bdi title={root}>{root}</bdi>}
    {runtimeMode && <small>{modes[runtimeMode] ?? runtimeMode}</small>}
    {files.size > 0 && <div className="changes"><strong>{t("Changed files", "Zmienione pliki")} · {files.size}</strong>
      {[...files.values()].map(({ file, entry, group }) =>
        <button key={file.path} onClick={() => select(group, entry)}>
          <FileDiff /><Path path={filePath(file.path)} /><Counts item={file} />
        </button>)}
    </div>}
  </aside>;
}
