// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from "react";
import { ChevronRight, FileDiff, Files, GitBranch, ListChecks, Search, Terminal, Wrench } from "lucide-react";
import { request } from "./ui.js";
import { CopyText } from "./controls.jsx";

function failure(entry) {
  return entry.status === "failed" || !!entry.exitCode;
}

export function TurnDivider({ fold, open, toggle }) {
  const seconds = fold.seconds;
  const duration = [seconds >= 3600 && Math.floor(seconds / 3600) + "h",
    seconds >= 60 && Math.floor(seconds / 60) % 60 + "m",
    seconds < 3600 && seconds % 60 + "s"].filter(Boolean).join(" ");
  return <button className="turn-divider" aria-expanded={open} onClick={() => toggle(fold.id)}>
    {fold.continued ? "Continued" : "Worked"}{seconds > 0 && " for " + duration}<ChevronRight />
  </button>;
}

function Counts({ item }) {
  return <span className="counts">
    {item.additions != null && <span className="added">+{item.additions}</span>}
    {item.deletions != null && <span className="removed">−{item.deletions}</span>}
  </span>;
}

function Output({ id }) {
  const [detail, setDetail] = useState(null);
  useEffect(() => {
    let active = true;
    request("workDetail", { id }).then(data => {
      if (active && data.id === id) setDetail(data);
    }, error => { if (active) setDetail({ error: error.message }); });
    return () => { active = false; };
  }, [id]);
  if (!detail) return <small role="status">Loading…</small>;
  if (!detail.sections?.length) return <small>{detail.error || "No output available to display."}</small>;
  return <>
    {detail.sections.map(({ label, text, diff }) => <div key={label} className="code-block">
      <div className="row"><span className="grow">{label}</span>
        <CopyText label={"Copy " + label.toLowerCase()} text={text} /></div>
      <pre tabIndex={0} className={diff ? "diff" : ""}>{diff ? text.split("\n").map((line, i) =>
        <span key={i} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" :
          line.startsWith("@@") ? "hunk" : ""}>{line + "\n"}</span>) : text}</pre>
    </div>)}
    {detail.truncated && <small>Only part of this output is available.</small>}
  </>;
}

const icons = { command_execution: Terminal, dynamic_tool: Wrench, file_change: FileDiff,
  todo_list: ListChecks, file_search: Search, web_search: Search, checkpoint: Files };

function Step({ item, expanded, toggle, offline }) {
  const { files, type, status, exitCode, label } = item;
  const Icon = icons[type] || Wrench;
  const file = files?.length === 1 && type === "file_change" ? files[0] : null;
  const description = file ? file.path : label;
  const summary = <>
    <Icon aria-hidden="true" />
    <span className="grow truncate" title={description}>{description}</span>
    {files?.length > 1 && <span>{item.total || files.length} files</span>}
    <Counts item={item} />
    {failure(item) ? <span className="danger">{exitCode ? "Exit " + exitCode : status}</span> :
      status !== "completed" && <span className="accent">{status}</span>}
  </>;
  if (!item.expandable && !files?.length) return <div className="step row">{summary}</div>;
  return <div>
    <button className="step row" data-step={item.id} aria-expanded={expanded} onClick={toggle}>{summary}<ChevronRight /></button>
    {expanded && <div className="step-body">
      {(!file || file.oldPath || !item.expandable) && files?.map((change, index) => <div className="row change" key={index}>
        <span>{change.kind}</span><bdi className="grow">{change.oldPath && change.oldPath + " → "}{change.path}</bdi>
        <Counts item={change} />
      </div>)}
      {item.total > files?.length && <small>Showing {files.length} of {item.total} files</small>}
      {item.expandable && (offline ? <small>Reconnect for details.</small> : <Output key={status} id={item.id} />)}
    </div>}
  </div>;
}

export function WorkLog({ group, offline, open, toggle }) {
  const { entries, id } = group;
  const compress = entries.length > 3 && !entries.some(e => e.status === "running" || failure(e));
  const expanded = !compress || open.has(id + ":group");
  const commands = entries.filter(e => e.type === "command_execution").length;
  return <section className="work-log" aria-label="Work log">
    {compress && <button className="step row" aria-expanded={expanded} onClick={() => toggle(id + ":group")}>
      <Terminal />{commands === entries.length ? "Ran " + commands + " commands" : entries.length + " steps"}
      <ChevronRight />
    </button>}
    {expanded && <div className={compress ? "steps" : ""}>
      {entries.map(item => <Step key={item.id} item={item} expanded={open.has(item.id)} offline={offline}
        toggle={() => toggle(item.id)} />)}
    </div>}
  </section>;
}

export function Workspace({ state, select }) {
  const { branch, root, runtimeMode } = state.workspace ?? {};
  const files = new Map();
  for (const group of state.workLog || []) {
    for (const entry of group.entries) if (entry.type === "file_change") {
      for (const file of entry.files || []) files.set(file.path, { file, entry, group });
    }
  }
  if (!branch && !root && !runtimeMode && !files.size) return null;
  return <aside className="workspace stack" aria-label="Workspace">
    <strong>{state.projectId ? state.project : state.host}</strong>
    {branch && <small className="row"><GitBranch />{branch}</small>}
    {root && <bdi title={root}>{root}</bdi>}
    {runtimeMode && <small>{runtimeMode}</small>}
    {files.size > 0 && <div className="changes"><strong>Changes</strong>
      {[...files.values()].map(({ file, entry, group }) =>
        <button key={file.path} title={file.path} onClick={() => select(group, entry)}>
          <FileDiff /><span className="grow truncate">{file.path.split("/").pop()}</span><Counts item={file} />
        </button>)}
    </div>}
  </aside>;
}
