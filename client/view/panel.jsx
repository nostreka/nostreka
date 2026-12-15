// SPDX-License-Identifier: MPL-2.0
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronDown, ChevronRight, ChevronUp, ChevronsDownUp, Circle, CircleAlert,
  CircleCheck, CircleDashed, CirclePause, FileDiff, Folder, ListChecks, LockKeyhole, Maximize, MessageCircleQuestion,
  MessageSquare, Minimize, Monitor, Network, ShieldAlert, X } from "lucide-react";
import { Tool } from "./controls.jsx";
import { Markdown } from "./markdown.jsx";
import { Requests } from "./requests.jsx";
import { Counts, Output } from "./work.jsx";
import { request, t } from "./ui.js";

const team = t("Subagents", "Subagenci");
const changes = t("Changes", "Zmiany");
const locations = t("Locations", "Lokalizacje");
const closeLabel = t("Close panel", "Zamknij panel");
const unavailable = t("Unavailable", "Niedostępne");
const modes = {
  "approval-required": [t("Supervised", "Z nadzorem"), t("Ask before sensitive actions.", "Pytaj przed wrażliwymi działaniami.")],
  "auto-accept-edits": [t("Auto-accept edits", "Akceptuj zmiany"), t("Allow file edits automatically.", "Zezwalaj na edycję plików bez pytania.")],
  auto: ["Auto", t("The host evaluates actions.", "Host ocenia działania.")],
  "full-access": [t("Full access", "Pełny dostęp"), t("The agent can run commands without your approval.",
    "Agent może wykonywać polecenia bez Twojej zgody.")],
};

function status(a) {
  if (a.request) return [MessageCircleQuestion, a.request === "user_input" ? t("Question", "Pytanie") :
    t("Decision needed", "Potrzebna decyzja"), "warning"];
  switch (a.status) {
    case "pending": case "queued": return [Circle, t("Queued", "W kolejce"), "muted"];
    case "completed": return [CircleCheck, t("Completed", "Gotowe"), "done"];
    case "failed": return [CircleAlert, t("Failed", "Błąd"), "danger"];
    case "interrupted": case "cancelled": return [CirclePause, t("Stopped", "Zatrzymano"), "muted"];
    case "idle": return [Circle, t("Idle", "Bezczynny"), "muted"];
    case "waiting": return [CirclePause, t("Waiting", "Oczekuje"), "muted"];
    default: return [CircleDashed, t("Working", "W toku"), "accent"];
  }
}

function elapsed(agent, now) {
  const end = agent.completedAt ? Date.parse(agent.completedAt) : now;
  const seconds = Math.floor((end - Date.parse(agent.startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0 || (finished(agent) && !agent.completedAt)) return "";
  return [seconds >= 3600 && Math.floor(seconds / 3600) + " h", seconds >= 60 && Math.floor(seconds / 60) % 60 + " min",
    seconds < 3600 && seconds % 60 + " s"].filter(Boolean).join(" ");
}

const finished = a => !a.request && ["completed", "cancelled", "interrupted", "idle"].includes(a.status);
const rank = a => a.request ? 0 : a.status === "failed" ? 1 : finished(a) ? 3 : 2;
const name = a => a.title || t("Subagent", "Subagent");

function AgentRow({ agent, now, open }) {
  const [Icon, label, style] = status(agent);
  const detail = agent.progress || agent.result || (agent.prompt !== agent.title && agent.prompt);
  return <button className="agent-row" onClick={open}>
    <Icon className={style} />
    <strong className="truncate">{name(agent)}</strong><time>{elapsed(agent, now)}</time><ChevronRight />
    <small className="truncate">{agent.model}</small><small className={style}>{label}</small>
    {detail && <span className="truncate">{detail}</span>}
  </button>;
}

function Agent({ agent, child, state, now, error }) {
  const [Icon, label, style] = status(agent);
  const chat = child && child.threadId === agent.childId ? child : null;
  const scroll = useRef(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (following.current && scroll.current.clientHeight) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [chat]);
  return <>
    <div className="agent-head">
      <strong>{name(agent)}</strong>
      <div className="row"><small className="grow truncate">{[agent.model, elapsed(agent, now)].filter(Boolean).join(" · ")}</small>
        <span className={"row " + style}><Icon />{label}</span></div>
    </div>
    <div className="scroll agent-history stack" ref={scroll} tabIndex={0} aria-label={name(agent)}
      onScroll={({ currentTarget: el }) => { following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
      {agent.prompt && !chat?.messages.some(m => m.text === agent.prompt) &&
        <div className="assignment"><strong>{t("Assignment", "Zadanie")}</strong><p>{agent.prompt}</p></div>}
      {chat?.messages.map(m => <div key={m.id} className={m.role === "user" ? "assignment" : ""}>
        {m.text && <Markdown text={m.text} />}{m.files.map((file, i) => <small key={i}>{file}</small>)}
      </div>)}
      {agent.progress && !finished(agent) && agent.progress !== chat?.messages.at(-1)?.text && <p>{agent.progress}</p>}
      {agent.result && !chat?.messages.some(m => m.text === agent.result) &&
        <div><strong>{t("Result", "Wynik")}</strong><Markdown text={agent.result} /></div>}
      {agent.childId && !chat && !error && <small>{t("Opening conversation…", "Otwieranie rozmowy…")}</small>}
      {!agent.childId && <small>{t("No separate conversation available.", "Brak osobnej rozmowy.")}</small>}
    </div>
    {chat && <Requests child state={{ ...chat, draftScope: state.draftScope, answerDrafts: state.answerDrafts,
      environmentId: state.environmentId, spaceId: state.spaceId,
      parentThreadId: state.threadId, platform: state.platform, offline: state.offline || !!error,
      readOnly: chat.readOnly || state.readOnly || state.archived }} />}
    <div className="writing-to row"><MessageSquare /><span className="truncate">{t("Writing in ", "Piszesz w wątku ")}
      <strong>{state.title}</strong></span></div>
  </>;
}

function Plan({ steps }) {
  if (!steps?.length) return null;
  const current = steps.find(step => step.status === "running");
  return <details className="plan"><summary><ListChecks />Plan
    <small className="count">{steps.filter(step => step.status === "completed").length}/{steps.length}</small>
    <small className="grow truncate">{current?.text}</small><ChevronDown /></summary>
    {steps.map(step => <div className="row" key={step.id}>
      {step.status === "completed" ? <CircleCheck className="done" /> :
        step.status === "running" ? <CircleDashed className="accent" /> : <Circle />}{step.text}</div>)}
  </details>;
}

function totals(entries) {
  function count(key) {
    const values = entries.map(e => e[key] ?? e.files?.reduce((sum, f) =>
      sum == null || f[key] == null ? undefined : sum + f[key], 0));
    if (values.every(Number.isFinite)) return values.reduce((a, b) => a + b, 0);
  }
  return { additions: count("additions"), deletions: count("deletions") };
}

function Changes({ entries, comment, offline }) {
  const [all, setAll] = useState(false);
  const [folded, setFolded] = useState(new Set());
  const shown = all ? entries : entries.filter(e => e.runId === entries.at(-1)?.runId);
  const collapse = shown.some(e => !folded.has(e.id));
  return <>
    <div className="row panel-bar">
      <select className="grow" aria-label={t("Show changes", "Zakres zmian")} value={all ? "all" : "latest"}
        onChange={e => setAll(e.target.value === "all")}>
        <option value="latest">{t("Last response", "Ostatnia odpowiedź")}</option>
        <option value="all">{t("Whole thread", "Cały wątek")}</option>
      </select>
      <Counts item={totals(shown)} />
      <Tool icon={ChevronsDownUp} label={collapse ? t("Collapse files", "Zwiń pliki") : t("Expand files", "Rozwiń pliki")}
        action={() => setFolded(new Set(collapse ? shown.map(e => e.id) : []))} />
    </div>
    <div className="scroll work-log patches" tabIndex={0} aria-label={changes}>
      {shown.map(entry => {
        const path = entry.files.map(f => f.path).join(", ");
        const open = !folded.has(entry.id);
        return <div key={entry.id}>
          <button className="row step" aria-expanded={open} onClick={() => {
            const next = new Set(folded);
            if (!next.delete(entry.id)) next.add(entry.id);
            setFolded(next);
          }}><FileDiff /><bdi className="grow" title={path}>{path}</bdi><Counts item={totals([entry])} /><ChevronRight /></button>
          {open && entry.expandable && !offline && <Output id={entry.id}
            comment={comment && (line => comment(path, line))} />}
        </div>;
      })}
    </div>
    {comment && <small className="writing-to row"><MessageSquare />{t("Select a line to comment.", "Wybierz wiersz, żeby go skomentować.")}</small>}
  </>;
}

function Meter({ label, value }) {
  const pct = Number.isFinite(value) ? Math.round(value * 100) : null;
  return <span className="meter">{label}<span><i style={{ width: (pct || 0) + "%" }} /></span>
    <b title={pct == null ? unavailable : undefined}>{pct == null ? "—" : pct + "%"}</b></span>;
}

const gb = bytes => (bytes / 1024 ** 3).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " GiB";

function Environment({ state, data }) {
  const [sheet, setSheet] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const previous = state.workspace?.runtimeMode;
  const { cpuUtilization, cpuCount, totalMemoryBytes, availableMemoryBytes, diskFreeBytes } = data;
  const used = totalMemoryBytes - availableMemoryBytes;
  const ram = totalMemoryBytes ? used / totalMemoryBytes : null;
  function show(next) {
    setSheet(sheet === next ? "" : next);
    setConfirm(false);
    setError("");
  }
  async function change(mode) {
    if (mode === "full-access" && !confirm) return setConfirm(true);
    setSaving(true);
    setError("");
    try {
      await request("changePermissions", { threadId: state.threadId, previous, mode, confirm });
      show("");
    } catch (reason) { setError(reason.message); }
    finally { setSaving(false); }
  }
  const access = t("Permissions", "Uprawnienia");
  const titles = { host: state.host, locations, permissions: access };
  return <div className="environment" onKeyDown={e => {
    if (sheet && e.key === "Escape") { e.preventDefault(); show(""); }
  }}>
    {sheet && <section className="host-details" aria-label={titles[sheet]}>
      <div className="row"><strong className="grow">{titles[sheet]}</strong>
        <Tool label={t("Close", "Zamknij")} icon={X} action={() => show("")} /></div>
      {sheet === "host" && <div className="stack">
        <div className="row"><span className="grow">CPU{cpuCount && " · " + cpuCount}</span><Meter value={cpuUtilization} /></div>
        <div className="row"><span className="grow">RAM{totalMemoryBytes ? " · " + gb(used) + " / " + gb(totalMemoryBytes) : ""}</span>
          <Meter value={ram} /></div>
        {diskFreeBytes != null && <span>{t("Free disk space", "Wolne miejsce")} · {gb(diskFreeBytes)}</span>}
      </div>}
      {sheet === "locations" && (!data.locations?.length ? <small>{data.locations ?
        t("No locations attached.", "Brak dodanych lokalizacji.") : unavailable}</small> :
        data.locations.map(({ path, role, branch }, i) => <div key={i} className="location">
          <bdi>{path || t("Private path", "Prywatna ścieżka")}</bdi><small>
            {[role === "working" ? t("Working", "Robocza") : t("Read only", "Tylko odczyt"), branch].filter(Boolean).join(" · ")}</small>
        </div>))}
      {sheet === "permissions" && <>
        <small>{t("Main thread", "Główny wątek")} · {state.title}</small>
        {confirm ? <div className="stack" role="alert">
          <strong>{modes["full-access"][1]}</strong>
          <div className="row"><button onClick={() => setConfirm(false)}>{t("Cancel", "Anuluj")}</button>
            <button disabled={saving || !data.modes?.includes("full-access")} className="danger"
              onClick={() => change("full-access")}>{t("Enable full access", "Włącz pełny dostęp")}</button></div></div> :
          data.modes?.map(mode => <button key={mode} className="permission" aria-pressed={mode === previous}
            disabled={saving || mode === previous} onClick={() => change(mode)}>
            <span className="grow">{modes[mode][0]}<small>{modes[mode][1]}</small></span>{mode === previous && <Check />}</button>)}
        <small>{t("Location access stays the same.", "Dostęp do lokalizacji pozostaje bez zmian.")}</small>
        {error && <p className="warning" role="alert">{error}</p>}
      </>}
    </section>}
    <button className="host-line" aria-expanded={sheet === "host"} onClick={() => show("host")}>
      <Monitor /><span className="grow truncate">{state.host}</span><Meter label="CPU" value={cpuUtilization} />
      <Meter label="RAM" value={ram} /><ChevronUp /></button>
    <div className="row">
      <button aria-expanded={sheet === "locations"} onClick={() => show("locations")}>
        <Folder />{locations}<span className="count">{data.locations?.length ?? "—"}</span></button>
      {previous && <button className="mode" aria-label={access + " · " + (modes[previous]?.[0] ?? previous)}
        disabled={!data.modes?.length || state.offline || state.readOnly} aria-expanded={sheet === "permissions"}
        onClick={() => show("permissions")}>
        {previous === "full-access" ? <ShieldAlert className="warning" /> : <LockKeyhole />}
        <span className="truncate">{modes[previous]?.[0] ?? previous}</span><ChevronUp /></button>}
    </div>
  </div>;
}

export function Panel({ ref, state, shown, active, full, maximize, close, comment }) {
  const [data, setData] = useState(null);
  const [now, setNow] = useState(Date.now);
  const [selected, select] = useState(null);
  const [diff, setDiff] = useState(false);
  const [error, setError] = useState("");
  const back = useRef(null);
  const list = useRef(null);
  const agents = (data?.agents ?? []).toSorted((a, b) => rank(a) - rank(b));
  const index = agents.findIndex(a => a.id === selected);
  const agent = agents[index];
  const childId = agent?.childId;
  const count = agents.filter(a => !finished(a)).length;
  const entries = (shown ? state.workLog ?? [] : []).flatMap(g => g.entries).filter(e =>
    e.type === "file_change" && e.runId && e.files?.length && e.status === "completed");
  const fileCount = new Set(entries.flatMap(e => e.files.map(f => f.path))).size;
  const threadId = state.threadId;
  useEffect(() => {
    if (!active || state.offline || !threadId) return;
    let cancelled = false, timer;
    async function read() {
      try {
        const result = await request("inspectThread", { threadId, childId });
        if (!cancelled) { setData(result); setError(""); }
      } catch (reason) {
        if (!cancelled) setError(reason.message);
      }
      if (!cancelled) timer = setTimeout(read, childId || state.running || count ? 2500 : 6500);
    }
    read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [active, threadId, childId, state.offline, state.running, !!count]);
  useEffect(() => {
    if (!active || !count || state.offline) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, count, state.offline]);
  function go(id) {
    select(id);
    setDiff(false);
    requestAnimationFrame(() => (id ? back.current : list.current)?.focus({ preventScroll: true }));
  }
  useImperativeHandle(ref, () => ({ roster: () => go(null) }));
  const row = a => <AgentRow agent={a} now={now} open={() => go(a.id)} key={a.id} />;
  return <aside className="pro-panel" hidden={!shown} aria-label={team}
    onKeyDown={e => {
      if (e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing) return;
      e.preventDefault();
      if (diff || agent) go(null);
      else close();
    }}>
    <div className="panel-bar row">
      {agent || diff ? <button ref={back} onClick={() => go(null)}><ArrowLeft />{team}</button> :
        <><Network /><strong>{team}</strong>{count > 0 && <span className="count">{count}</span>}</>}
      <span className="grow" />
      {agent && <><small>{index + 1} / {agents.length}</small>
        <Tool icon={ChevronUp} disabled={!index} label={t("Previous agent", "Poprzedni subagent")} action={() => go(agents[index - 1].id)} />
        <Tool icon={ChevronDown} disabled={index === agents.length - 1} label={t("Next agent", "Następny subagent")} action={() => go(agents[index + 1].id)} /></>}
      {diff && <strong>{changes}</strong>}
      <Tool icon={full ? Minimize : Maximize} className="maximize" label={full ? t("Restore split", "Przywróć podział") :
        t("Expand panel", "Powiększ panel")} action={maximize} />
      <Tool icon={X} label={closeLabel} action={close} />
    </div>
    {error && <small className="warning" role="alert">{error}</small>}
    <div className="scroll roster" hidden={!!agent || diff} ref={list} tabIndex={0} aria-label={team}>
      {data?.partial && <small className="warning">{t("Partial list", "Lista niepełna")}</small>}
      {!agents.length && !error && <p className="muted">{data ? t("No subagents in this thread.", "W tym wątku nie ma subagentów.") :
        state.offline ? "Offline" : t("Loading…", "Wczytywanie…")}</p>}
      {agents.slice(0, count).map(row)}
      {agents.length > count && <details><summary>{t("Finished", "Zakończone")} · {agents.length - count}<ChevronDown /></summary>
        {agents.slice(count).map(row)}</details>}
      <Plan steps={state.workspace?.plan} />
      {entries.length > 0 && <button className="show-changes" onClick={() => { setDiff(true); requestAnimationFrame(() => back.current?.focus()); }}>
        <FileDiff />{changes}<span className="count">{fileCount}</span><Counts item={totals(entries)} /><ChevronRight /></button>}
    </div>
    {agent ? <Agent key={agent.id} agent={agent} child={data.child} state={state} now={now} error={error} /> :
      diff ? <Changes entries={entries} comment={comment} offline={state.offline} /> :
      <Environment state={state} data={state.offline || error ? {} : data || {}} />}
  </aside>;
}
