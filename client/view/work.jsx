// SPDX-License-Identifier: MPL-2.0
import { memo, useEffect, useState } from "react";
import { Brain, Check, ChevronDown, ChevronRight, Circle, CircleAlert, CircleCheck, CircleDashed, Clock, FileDiff, Files, ListChecks,
  LockKeyhole, Search, Terminal, Wrench } from "lucide-react";
import { request, t } from "./ui.js";
import { CopyText } from "./controls.jsx";
import { WorkLogButton, WorkLogRow } from "../t3/WorkLog.jsx";
import { TurnFoldTimelineRow } from "../t3/TimelineWorkGroupRows.jsx";

function failure(entry) {
  return entry.status === "failed" || !!entry.exitCode;
}

export function Counts({ item }) {
  return <span className="counts">
    {item.additions != null && <span className="added">+{item.additions}</span>}
    {item.deletions != null && <span className="removed">−{item.deletions}</span>}
  </span>;
}

export function Diff({ text, comment }) {
  return text.split("\n").map((line, i) => {
    const style = /^(diff --git |Index: |--- |\+\+\+ )/.test(line) ? "file-header" :
      line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : line.startsWith("@@") ? "hunk" : "";
    if (comment && line && !["file-header", "hunk"].includes(style))
      return <button key={i} className={style} onClick={() => comment(line)}
        title={t("Comment on this line", "Skomentuj wiersz")}>{line}</button>;
    return <span key={i} className={style}>{line + "\n"}</span>;
  });
}

const sectionNames = { Command: "Polecenie", Input: "Dane wejściowe", Output: "Wynik",
  Search: "Zapytanie", Results: "Wyniki", Diff: "Zmiany" };

export const Output = memo(function Output({ id, comment }) {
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
      <pre tabIndex={0} className={diff ? "diff" : ""}>{diff ? <Diff text={text} comment={comment} /> : text}</pre>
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

function Step({ item, expanded, toggle, offline, team }) {
  const { files, type, status, label } = item;
  if (type === "reasoning") return <WorkLogRow icon={<Brain />} label={summary(label)} wrapLabel />;
  const Icon = icons[type] || Wrench;
  const file = files?.length === 1 && type === "file_change" ? files[0] : null;
  const description = translated(label);
  const props = { icon: <Icon />, label: file ? <Path path={filePath(file.path)} /> :
    <bdi title={description}>{description}</bdi>, trailing: <>
      {files?.length > 1 && <span>{t("Files", "Pliki")} · {item.total || files.length}</span>}
      <Counts item={file && item.additions == null && item.deletions == null ? file : item} />
      <Status item={item} />
    </> };
  if (type === "subagent" && team) return <WorkLogButton {...props} onClick={team} />;
  if (!item.expandable && !files?.length) return <WorkLogRow {...props} />;
  return <div>
    <WorkLogButton {...props} data-step={item.id} aria-expanded={expanded} onClick={toggle}
      trailing={<>{props.trailing}<ChevronRight aria-hidden="true" /></>} />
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

export function Plan({ steps, inline }) {
  if (!steps?.length) return null;
  const current = steps.find(step => step.status === "running");
  const count = steps.filter(step => step.status === "completed").length + "/" + steps.length;
  return <details className="plan"><summary>
    {inline ? <WorkLogRow icon={<ListChecks />} trailing={<ChevronRight />}
      label={t("Tasks ", "Zadania ") + count + (current ? " · " + current.text : "")} /> :
      <><ListChecks />Plan<small className="count">{count}</small>
        <small className="grow truncate">{current?.text}</small><ChevronDown /></>}
    </summary>
    {steps.map(step => <div className="row" key={step.id}>
      {step.status === "completed" ? <CircleCheck className="done" /> :
        step.status === "running" ? <CircleDashed className="accent" /> : <Circle />}{step.text}</div>)}
  </details>;
}

function summary(text) {
  return text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/\s+/g, " ").trim();
}

function activityLabel(item) {
  if (!item) return t("Work details", "Szczegóły pracy");
  const name = translated(item.label);
  const running = item.status === "running";
  if (item.type === "command_execution") return (running ? t("Running ", "Uruchamiam ") : t("Ran ", "Wykonano ")) + name;
  if (item.type === "dynamic_tool") return (running ? t("Using ", "Używam ") : t("Used ", "Użyto ")) + name;
  if (item.type === "file_change" && item.files?.length === 1)
    return (running ? t("Editing ", "Edytuję ") : t("Edited ", "Zmieniono ")) + filePath(item.files[0].path).split(/[\\/]/).at(-1);
  return name;
}

export function TurnWork({ row, plan, toggle, expanded }) {
  const live = row.kind === "work-live";
  const Icon = icons[row.entry?.type] || (row.summary ? Brain : Wrench);
  const label = expanded ? t("Hide work", "Ukryj przebieg pracy") :
    row.summary && !row.entry ? summary(row.summary.label) : activityLabel(row.entry);
  return <TurnFoldTimelineRow row={row} expanded={expanded} toggle={toggle}
    activity={live && { icon: <Icon />, label }}>
    {live && !expanded && <>
      {row.beforePlan && <WorkLogButton icon={<Brain />} label={summary(row.beforePlan.label)}
        trailing={<ChevronRight />} onClick={() => toggle(row.id)} />}
      {row.hasPlan && <Plan steps={plan} inline />}
      {row.entry && row.summary && <WorkLogRow icon={<Brain />} wrapLabel
        label={<span className="live-summary">{summary(row.summary.label)}</span>} />}
    </>}
  </TurnFoldTimelineRow>;
}

export const WorkLog = memo(function WorkLog({ group, offline, open, toggle, team }) {
  return <section className="work-log" aria-label={t("Work log", "Przebieg pracy")}>
    {group.entries.map(item => <Step key={item.id} item={item} expanded={open.has(item.id)} offline={offline}
      team={team} toggle={() => toggle(item.id)} />)}
  </section>;
}, (a, b) => a.open === b.open && a.offline === b.offline && a.team === b.team && a.toggle === b.toggle &&
  JSON.stringify(a.group.entries) === JSON.stringify(b.group.entries));
