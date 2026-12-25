// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronDown, ChevronRight, ChevronUp, ChevronsDownUp, Circle, CircleAlert,
  CircleCheck, CircleDashed, CirclePause, Clock, FileDiff, Folder, GitBranch, LockKeyhole, Maximize, MessageCircleQuestion,
  MessageSquare, Minimize, Monitor, PanelsTopLeft, RefreshCw, ShieldAlert, X } from "lucide-react";
import { Tool } from "./controls.jsx";
import { splitFilePathPosition } from "../t3/fileLinks";
import { Markdown } from "./markdown.jsx";
import { Counts, Diff, Output, Plan } from "./work.jsx";
import { permissionModes as modes } from "./permission-modes.js";
import { hostError, locale, request, t } from "./ui.js";
import { DevicePicker, PanelTabs, ThreadTabs, changesLabel as changes, tabTitle, tabsLabel } from "./thread-tabs.jsx";
import { ThreadMedia } from "./thread-media.jsx";
import { HostPreview } from "./artifacts.jsx";

const locations = t("Locations", "Lokalizacje");
const closeLabel = t("Close panel", "Zamknij panel");
const unavailable = t("Unavailable", "Niedostępne");

function status(a) {
  if (a.request) return [MessageCircleQuestion, a.request === "user_input" ? t("Question", "Pytanie") :
    t("Approval", "Zgoda"), "warning"];
  if (a.workState === "waiting") return [MessageCircleQuestion, t("Waiting for you", "Czeka na Ciebie"), "warning"];
  if (a.workState === "background") return [Clock, t("In the background", "W tle"), "muted"];
  if (a.workState === "running") return [CircleDashed, t("Working", "W toku"), "accent"];
  if (a.live && a.workState === "") return [Circle, t("Idle", "Bezczynny"), "muted"];
  switch (a.status) {
    case "pending": case "queued": return [Circle, t("Queued", "W kolejce"), "muted"];
    case "completed": return [CircleCheck, t("Finished", "Zakończone"), "done"];
    case "failed": return [CircleAlert, t("Failed", "Nieudane"), "danger"];
    case "interrupted": case "cancelled": case "rolled_back": return [CirclePause, t("Stopped", "Zatrzymane"), "muted"];
    case "idle": return [Circle, t("Idle", "Bezczynny"), "muted"];
    case "waiting": return [CirclePause, t("Waiting", "Oczekuje"), "muted"];
    default: return a.live === false ? [Circle, t("Finished", "Zakończone"), "muted"] :
      [CircleDashed, t("Working", "W toku"), "accent"];
  }
}

const finished = a => !a.request && ["completed", "failed", "cancelled", "interrupted", "idle", "rolled_back"].includes(a.status);
const name = a => a.title || t("Subagent", "Subagent");

function Task({ agent, links }) {
  const [Icon, label, style] = status(agent);
  return <article className="scroll task-info stack">
    <small className={"row " + style}><Icon />{label} {agent.model}</small>
    {agent.prompt && <div><strong>{t("Assignment", "Zadanie")}</strong><p>{agent.prompt}</p></div>}
    {agent.progress && !finished(agent) && <p>{agent.progress}</p>}
    {agent.result && <div><strong>{t("Result", "Wynik")}</strong><Markdown text={agent.result} links={links} /></div>}
  </article>;
}

function totals(entries) {
  function count(key) {
    const values = entries.map(e => e[key] ?? e.files?.reduce((sum, f) =>
      sum == null || f[key] == null ? undefined : sum + f[key], 0));
    if (values.every(Number.isFinite)) return values.reduce((a, b) => a + b, 0);
  }
  return { additions: count("additions"), deletions: count("deletions") };
}

const isChange = e => e.type === "file_change" && e.runId && e.files?.length && e.status === "completed";
const fileCount = entries => new Set(entries.flatMap(e => e.files.map(f => f.path))).size;

// The log is anchored to the next message, which can still be folded commentary.
// Only local file edits carry a run ID. Never carry them into a new user turn.
export function withTurnChanges(messages, workLog, threadId) {
  if (!workLog?.length) return messages;
  const runs = new Map();
  for (const { entries, before } of workLog) {
    for (const entry of entries.filter(isChange)) {
      const run = runs.get(entry.runId) || { entries: [] };
      run.entries.push(entry);
      run.before = before;
      runs.set(entry.runId, run);
    }
  }
  const targets = new Map();
  for (const [runId, { entries, before }] of runs) {
    if (before?.threadId === threadId) targets.set(before.messageId, { runId, count: fileCount(entries), ...totals(entries) });
  }
  let pending;
  return messages.map(message => {
    if (message.ref?.source !== "seszat" || message.ref.threadId !== threadId || message.role === "user") {
      pending = undefined;
      return message;
    }
    pending = targets.get(message.id) || pending;
    if (!pending || message.fold || message.streaming || message.role !== "assistant" || !message.itemId) return message;
    const turnChanges = pending;
    pending = undefined;
    return { ...message, turnChanges };
  });
}

function gitLabel(source) {
  const name = source.cwd.split(/[\\/]/).at(-1);
  if (!source.rangeId) return t("Working tree", "Drzewo robocze") + " · " + name;
  const title = source.title.replace(/^Commits since attach$/, t("Commits since attach", "Commity od dołączenia"))
    .replace(/^Commits since /, t("Commits since ", "Commity od "))
    .replace(/^Pre-existing changes at attach$/, t("Changes before attach", "Zmiany sprzed dołączenia"))
    .replace(/^Uncommitted at last capture$/, t("Last snapshot", "Ostatni zapis"));
  return title + " · " + name;
}

function CommentHint() {
  return <small className="writing-to row"><MessageSquare />{t("Select a line to comment.", "Wybierz wiersz, żeby go skomentować.")}</small>;
}

function GitFile({ file, text, expanded, comment, load, openFile }) {
  const [open, setOpen] = useState(expanded);
  const [result, setResult] = useState();
  const diff = text || result?.diff;
  const hunk = diff?.search(/^@@ /m) ?? -1;
  // The summary already names the file. Keep renames and permission changes.
  const meta = hunk < 0 ? diff : diff.slice(0, hunk).replace(/^(?:diff --git |index |--- |\+\+\+ ).*\n/gm, "").trimEnd();
  return <details className="git-file" open={open} onToggle={e => {
    const show = e.currentTarget.open;
    setOpen(show);
    if (show && !text && !result) load(file.path).then(setResult, () => setResult({ kind: "unavailable" }));
  }}>
    <summary><FileDiff /><bdi className="grow" title={file.path}>{file.path}</bdi>
      <Counts item={file} /><Tool icon={Folder} label={t("Open current file", "Otwórz aktualny plik")}
        onClick={event => { event.preventDefault(); openFile(file.path); }} /><ChevronDown /></summary>
    {open && (diff ? <>
      {result?.truncated && <p className="warning">{t("Showing part of this diff.", "Pokazano część zmian.")}</p>}
      <div className="code-block"><pre tabIndex={0} className="diff">
        {meta && <span className="file-header">{meta}</span>}
        {hunk >= 0 && <Diff text={diff.slice(hunk).replace(/\n$/, "")} comment={comment && (line => comment(file.path, line))} />}
      </pre></div>
    </> : <p role="status">{!result ? t("Reading Git changes…", "Wczytywanie zmian Git…") :
      result.reason === "too-large" ? t("This diff is too large to preview.", "Ta różnica jest za duża na podgląd.") :
        t("Refresh to check this file again.", "Odśwież zmiany, żeby sprawdzić ten plik ponownie.")}</p>)}
  </details>;
}

function GitChanges({ state: { threadId, readRevision: revision, host }, comment, commits, openFile }) {
  const [sources, setSources] = useState();
  const [choice, select] = useState(0);
  const [result, setResult] = useState();
  const [attempt, retry] = useState(0);
  const source = sources?.[choice];
  useEffect(() => {
    let active = true;
    request("readThreadResource", { threadId, revision, kind: "changes" }).then(value => {
      if (active && value.kind === "changes") setSources(value.sources.filter(item => !!item.rangeId === commits));
      else if (active) setResult(value);
    }, () => { if (active) setResult({ kind: "unavailable" }); });
    return () => { active = false; };
  }, [threadId, revision, attempt, commits]);
  useEffect(() => {
    if (!source) return;
    let active = true;
    const { locationId, rangeId } = source;
    request("readThreadResource", { threadId, revision, kind: "diff", locationId, rangeId }).then(
      value => { if (active) setResult(value); },
      () => { if (active) setResult({ kind: "unavailable" }); },
    );
    return () => { active = false; };
  }, [threadId, revision, source]);
  const patch = result?.kind === "diff" ? result : null;
  // Git can return the stats and patch in different orders. Never label a
  // comment by index. Fetch quoted or incomplete patches by name on demand.
  const byHeader = new Map();
  if (patch?.diff && !patch.truncated) {
    for (const text of patch.diff.split(/(?=^diff --git )/m)) byHeader.set(text.split("\n", 1)[0], text);
  }
  const load = path => request("readThreadResource", {
    threadId, revision, kind: "diff", locationId: source.locationId, rangeId: source.rangeId, path,
  });
  return <>
    <div className="row panel-bar">
      {source ? <select className="grow" aria-label={commits ? t("Commit range", "Zakres commitów") : locations} value={choice}
        title={source.cwd} onChange={e => { setResult(undefined); select(Number(e.target.value)); }}>
        {sources.map((item, i) => <option key={i} value={i}>{gitLabel(item)}</option>)}
      </select> : <span className="grow truncate">{host}</span>}
      {patch && !!patch.files.length && <Counts item={totals(patch.files)} />}
      <Tool icon={RefreshCw} label={t("Refresh Git changes", "Odśwież zmiany Git")}
        action={() => { setResult(undefined); setSources(undefined); select(0); retry(attempt + 1); }} />
    </div>
    <div className="scroll work-log patches" tabIndex={0} aria-label={changes}>
      {source && <small className="git-context">{host} · <bdi>{source.cwd}</bdi>
        {!source.rangeId && <span>{t("Changes since the last commit, including work outside this thread.", "Zmiany od ostatniego commitu, także spoza wątku.")}</span>}</small>}
      {sources?.length === 0 ? <p role="status">{commits ?
        t("No commit ranges available.", "Brak dostępnych zakresów commitów.") :
        t("No working tree available.", "Brak dostępnego drzewa roboczego.")}</p> :
        !result ? <p role="status">{t("Reading Git changes…", "Wczytywanie zmian Git…")}</p> :
        !patch ? <p role="status">{result.reason === "too-large" ? t("This diff is too large to preview.", "Ta różnica jest za duża na podgląd.") :
          result.reason === "changed" ? t("The comparison changed. Refresh to see it.", "Porównanie się zmieniło. Odśwież widok.") :
            t("Git changes unavailable.", "Nie udało się otworzyć zmian Git.")}</p> :
        !patch.files.length && !patch.truncated && !patch.diff ? <p role="status">{t("No changes.", "Brak zmian.")}</p> :
        <>{patch.truncated && <p role="status">{patch.files.length ?
          t("Open a file to load its diff.", "Otwórz plik, żeby wczytać jego zmiany.") :
          t("Showing part of this diff.", "Pokazano część zmian.")}</p>}
          {!patch.files.length && patch.diff && <pre className="diff"><Diff text={patch.diff} /></pre>}
          {patch.files.map((file, i) => {
            const text = byHeader.get("diff --git a/" + (file.previousPath || file.path) + " b/" + file.path);
            return <GitFile key={file.path} file={file} text={text} load={load}
              openFile={path => openFile({ path: source.cwd.replace(/[\\/]$/, "") + "/" + path, fromDisk: true })}
              comment={comment && ((path, line) => comment(path + " · " + gitLabel(source), line))}
              expanded={!!text && (i === 0 || patch.diff.length < 64000)} />;
          })}</>}
    </div>
    {comment && !!patch?.files.length && <CommentHint />}
  </>;
}

function Changes({ entries, comment, state, runId, openFile }) {
  const git = state.readRevision && !state.offline && !state.readOnly;
  const [scope, setScope] = useState(runId || !git ? "turn" : "tree");
  const [folded, setFolded] = useState(new Set());
  const turn = runId ?? entries.at(-1)?.runId;
  const shown = scope === "all" ? entries : entries.filter(e => e.runId === turn);
  const collapse = shown.some(e => !folded.has(e.id));
  return <>
    {git && <div className="views change-sources" role="group" aria-label={t("Show changes", "Zakres zmian")}>
      {turn && <button aria-pressed={scope === "turn"} onClick={() => setScope("turn")}>
        {runId ? t("This turn", "Ta tura") : t("Last edit", "Ostatnia edycja")}</button>}
      <button aria-pressed={scope === "tree"} onClick={() => setScope("tree")}>{t("Working tree", "Drzewo robocze")}</button>
      <button aria-pressed={scope === "commits"} onClick={() => setScope("commits")}>{t("Commits", "Commity")}</button>
    </div>}
    {(scope === "tree" || scope === "commits") && git ?
      <GitChanges key={scope} state={state} comment={comment} commits={scope === "commits"} openFile={openFile} /> : <>
    <div className="row panel-bar">
      <span className="grow">{t("Recorded by tools", "Zapis narzędzi")}</span>
      {entries.some(e => e.runId !== turn) &&
        <button aria-pressed={scope === "all"} onClick={() => setScope(scope === "all" ? "turn" : "all")}>
          {t("Whole thread", "Cały wątek")}</button>}
      <Counts item={totals(shown)} />
      <Tool icon={ChevronsDownUp} label={collapse ? t("Collapse files", "Zwiń pliki") : t("Expand files", "Rozwiń pliki")}
        action={() => setFolded(new Set(collapse ? shown.map(e => e.id) : []))} />
    </div>
    <div className="scroll work-log patches" tabIndex={0} aria-label={changes}>
      {state.offline && <p role="status">{t("Reconnect to see details.", "Połącz się ponownie, żeby zobaczyć szczegóły.")}</p>}
      {shown.map(entry => {
        const path = entry.files.map(f => f.path).join(", ");
        const open = !folded.has(entry.id);
        return <div key={entry.id}>
          <button className="row step" aria-expanded={open} onClick={() => {
            const next = new Set(folded);
            if (!next.delete(entry.id)) next.add(entry.id);
            setFolded(next);
          }}><FileDiff /><bdi className="grow" title={path}>{path}</bdi><Counts item={totals([entry])} /><ChevronRight /></button>
          {open && entry.expandable && !state.offline && <Output id={entry.id}
            comment={comment && (line => comment(path, line))} />}
        </div>;
      })}
    </div>
    {comment && !state.offline && shown.some(entry => entry.expandable) && <CommentHint />}
    </>}
  </>;
}

function Meter({ label, value }) {
  const pct = Number.isFinite(value) ? Math.round(value * 100) : null;
  return <span className="meter">{label}<span><i style={{ width: (pct || 0) + "%" }} /></span>
    <b title={pct == null ? unavailable : undefined}>{pct == null ? "—" : pct + "%"}</b></span>;
}

const gb = bytes => (bytes / 1024 ** 3).toLocaleString(locale, { maximumFractionDigits: 1 }) + " GiB";

function OpenPath({ state, openFile }) {
  const [value, setValue] = useState("");
  const position = splitFilePathPosition(value.trim());
  const disabled = !state.readRevision || state.offline || state.readOnly;
  return <form className="open-path" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (position.path && !disabled) openFile({ ...position, fromDisk: true });
  }}>
    <label><small>{t("Open a file on ", "Otwórz plik na ") + state.host}</small>
      <input name="path" type="text" autoFocus required maxLength={4096} placeholder={t("File path", "Ścieżka pliku")}
        value={value} onChange={event => setValue(event.target.value)} disabled={disabled}
        autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
    <button className="primary" type="submit" disabled={!position.path || disabled}>{t("Open", "Otwórz")}</button>
  </form>;
}

function LocationList({ items, expired = [], operations = [], canPrepare = false, threadId, offline = false, onChanged, openChanges }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  async function run(key, method, params) {
    setBusy(key);
    setError("");
    try {
      await request(method, { threadId, ...params });
      onChanged?.();
    } catch (reason) {
      setError(hostError(reason.message));
    } finally {
      setBusy("");
    }
  }
  const hasAny = Boolean(items?.length || expired.length || operations.length);
  return <>
    {!hasAny && <small>{items ? t("No locations attached.", "Brak dodanych lokalizacji.") :
      t("Location list unavailable.", "Lista lokalizacji jest niedostępna.")}</small>}
    {items?.map(({ id, path, role, branch }, i) => <div key={id || i} className="location">
      <bdi>{path || t("Private path", "Prywatna ścieżka")}</bdi><small>
        {[role === "working" ? t("Working", "Robocza") : t("Read only", "Tylko odczyt"), branch].filter(Boolean).join(" · ")}</small>
    </div>)}
    {expired.map((entry, i) => {
      const preparing = operations.some(op => op.sourceLocationId === entry.sourceLocationId &&
        op.status !== "ready" && op.status !== "failed");
      const key = "prepare:" + (entry.id || i);
      return <div key={entry.id || i} className="location expired">
        <bdi>{entry.path || t("Private path", "Prywatna ścieżka")}</bdi>
        <small>{[t("Expired", "Wygasła"), entry.repository, entry.branch].filter(Boolean).join(" · ")}</small>
        <div className="row location-actions">
          <button type="button" disabled={!canPrepare || offline || busy === key || preparing}
            onClick={() => run(key, "prepareLocation", { sourceLocationId: entry.sourceLocationId })}>
            {preparing || busy === key ? t("Preparing…", "Przygotowywanie…") :
              t("Prepare fresh workspace", "Przygotuj ponownie")}</button>
          {openChanges && <button type="button" disabled={offline} onClick={openChanges}>
            {t("Source history", "Historia zmian")}</button>}
        </div>
      </div>;
    })}
    {operations.map(op => {
      const key = "retry:" + op.commandId;
      return <div key={op.commandId} className="location operation">
        <small className={op.status === "failed" ? "warning" : undefined}>
          {op.error || (op.status === "failed" ? t("Workspace preparation failed.", "Nie udało się przygotować katalogu.") :
            t("Preparing workspace…", "Przygotowywanie katalogu…"))}</small>
        {op.status === "failed" && <div className="row location-actions">
          <button type="button" disabled={!canPrepare || offline || busy === key}
            onClick={() => run(key, "retryLocation", { commandId: op.commandId })}>
            {t("Retry", "Ponów")}</button>
        </div>}
      </div>;
    })}
    {error && <p className="warning" role="alert">{error}</p>}
  </>;
}

function Locations({ state, openFile, openChanges }) {
  const [info, setInfo] = useState();
  const [tick, setTick] = useState(0);
  const { threadId, offline } = state;
  useEffect(() => {
    if (offline) return;
    let active = true, timer;
    function load() {
      request("inspectThread", { threadId }).then(data => {
        if (!active) return;
        setInfo(data);
        if (data.locationOperations?.some(op => op.status !== "ready" && op.status !== "failed")) {
          timer = setTimeout(load, 2000);
        }
      }, () => { if (active) setInfo({ locations: null }); });
    }
    load();
    return () => { active = false; clearTimeout(timer); };
  }, [threadId, offline, tick]);
  return <>
    {offline ? <small>{t("Reconnect to open files.", "Połącz się ponownie, żeby otworzyć pliki.")}</small> :
      info === undefined ? <small>{t("Loading…", "Wczytywanie…")}</small> :
      <LocationList items={info.locations} expired={info.expiredLocations} operations={info.locationOperations}
        canPrepare={info.canPrepareLocations} threadId={threadId} offline={offline}
        onChanged={() => setTick(n => n + 1)} openChanges={openChanges} />}
    <OpenPath state={state} openFile={openFile} />
  </>;
}

export function ProResults({ state, links, details }) {
  const id = useId();
  const sheet = useRef(null);
  const trigger = useRef(null);
  const [open, setOpen] = useState(false);
  if (!state.inspectable || state.readOnly || (!state.readRevision && !state.offline)) return null;
  const title = (details ? t("Files and changes on ", "Pliki i zmiany na ") :
    t("Open a file on ", "Otwórz plik na ")) + state.host;
  const git = t("Git changes", "Zmiany Git");
  function close() {
    sheet.current.hidePopover();
    trigger.current.focus({ preventScroll: true });
  }
  return <>
    <button ref={trigger} type="button" className="tool" aria-label={title} title={title} popoverTarget={id}><Folder /></button>
    {details && <Tool className="open-git" icon={FileDiff} label={git} disabled={state.offline}
      action={() => links.openChanges()} />}
    <section className="file-popover" popover="auto" id={id} ref={sheet} aria-label={locations}
      onToggle={event => setOpen(event.newState === "open")}>
      <div className="row"><Folder /><strong className="grow">{locations}</strong>
        <Tool icon={X} label={t("Close", "Zamknij")} action={close} /></div>
      {open && <Locations key={state.readRevision} state={state} openFile={position => {
        close();
        links.openCurrent(position);
      }} openChanges={details ? () => { close(); links.openChanges(); } : undefined} />}
      {details && <button className="result-row" disabled={state.offline} onClick={() => { close(); links.openChanges(); }}>
        <FileDiff /><span className="grow">{git}</span><ChevronRight />
      </button>}
    </section>
  </>;
}

function Environment({ state, data, openFile, openChanges, onChanged }) {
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
    } catch (reason) { setError(hostError(reason.message)); }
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
      {sheet === "locations" && <>
        <LocationList items={data.locations} expired={data.expiredLocations} operations={data.locationOperations}
          canPrepare={data.canPrepareLocations} threadId={state.threadId} offline={state.offline}
          onChanged={onChanged} openChanges={openChanges ? () => { show(""); openChanges(); } : undefined} />
        {state.readRevision && <OpenPath key={state.readRevision} state={state} openFile={position => {
          show("");
          openFile(position);
        }} />}
      </>}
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
        <small>{t("File previews follow the agent’s permissions.", "Podgląd plików zależy od uprawnień agenta.")}</small>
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

function useInspection(state, active) {
  const [data, setData] = useState();
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const { threadId, offline, running } = state;
  const loaded = useRef(0);
  useEffect(() => {
    if (!active || offline || !threadId) return;
    let cancelled = false, timer;
    async function read() {
      let live = false;
      try {
        const result = await request("inspectThread", { threadId });
        live = result.agents.some(a => !finished(a)) ||
          Boolean(result.locationOperations?.some(op => op.status !== "ready" && op.status !== "failed"));
        if (!cancelled) { setData(result); setError(""); loaded.current = Date.now(); }
      } catch (reason) {
        // Keep the last details through a host restart.
        if (!cancelled && !(Date.now() - loaded.current < 45_000)) setError(hostError(reason.message));
      }
      if (!cancelled) timer = setTimeout(read, running || live ? 2500 : 6500);
    }
    read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [active, threadId, offline, running, tick]);
  return { data, error, refresh: () => setTick(n => n + 1) };
}

function roster(state, data, files) {
  const agents = new Map((data?.agents || []).map(a => [a.id, a]));
  const tabs = (state.threadTabs ?? []).map(tab => {
    if (tab.kind !== "agent") return tab;
    const request = agents.get(tab.childId)?.request;
    agents.delete(tab.childId);
    return request ? { ...tab, request, live: true } : tab;
  });
  tabs.push(...files);
  // Provider tasks without a separate thread still have an inspectable result.
  for (const agent of agents.values()) {
    if (!state.threadTabs || !agent.childId) tabs.push({ kind: "agent", id: agent.id, childId: agent.childId,
      title: name(agent), status: agent.status, request: agent.request, live: !finished(agent) });
  }
  const changesIndex = tabs.findIndex(tab => tab.kind === "changes");
  if (!state.threadTabs || (changesIndex >= 0 && tabs[changesIndex].plus == null && tabs[changesIndex].minus == null)) {
    const entries = (state.workLog ?? []).flatMap(g => g.entries).filter(isChange);
    if (entries.length || state.readRevision) {
      const { additions, deletions } = entries.length ? totals(entries) : {};
      const tab = { kind: "changes", title: tabs[changesIndex]?.title || changes, plus: additions, minus: deletions };
      if (changesIndex < 0) tabs.unshift(tab);
      else tabs[changesIndex] = tab;
    }
  }
  return tabs;
}

// Resize the web split without re-rendering the conversation or reconnecting the viewer.
function PanelDivider() {
  const handle = useRef(null);
  function resize(left) {
    const panel = handle.current.parentElement;
    const chat = panel.closest(".conversation");
    const width = chat.clientWidth;
    const size = Math.max(390, Math.min(width - 390, width - left));
    chat.style.setProperty("--panel-width", (100 * size / width) + "cqw");
  }
  useLayoutEffect(() => {
    const node = handle.current;
    const panel = node.parentElement;
    const chat = panel.closest(".conversation");
    const observer = new ResizeObserver(() => {
      if (chat.clientWidth) node.setAttribute("aria-valuenow", Math.round(100 * (1 - panel.offsetWidth / chat.clientWidth)));
    });
    observer.observe(panel);
    observer.observe(chat);
    return () => observer.disconnect();
  }, []);
  return <div ref={handle} className="panel-divider" role="separator" aria-orientation="vertical"
    aria-label={t("Resize thread panel", "Zmień szerokość panelu wątku")} tabIndex={0}
    onPointerDown={e => { if (!e.button) e.currentTarget.setPointerCapture(e.pointerId); }}
    onPointerMove={e => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        resize(e.clientX - e.currentTarget.closest(".conversation").getBoundingClientRect().left);
      }
    }}
    onKeyDown={e => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      resize(e.currentTarget.parentElement.offsetLeft + (e.key === "ArrowLeft" ? -24 : 24));
    }} />;
}

export function Panel({ state, active, tab, open, files = [], remove, pin, links, original, full, maximize, close, comment, note }) {
  const native = !!state.threadTab;
  const web = state.platform === "web" && !native;
  const list = !tab;
  const inspect = state.inspectable && (list || tab.kind === "agent");
  const { data, error, refresh } = useInspection(state, active && inspect);
  const tabs = native ? [] : roster(state, data, files);
  const agentCount = web && tabs.filter(t => t.kind === "agent").length;
  const agent = tab?.kind === "agent" && data?.agents.find(a => !a.childId && a.id === tab.id);
  const current = tab?.kind === "preview" && state.threadTabs?.find(t => t.kind === "preview" && t.tabId === tab.tabId);
  const title = list ? tabsLabel : agent ? name(agent) : tabTitle(current || tab);
  const leave = () => list ? close() : open(null);
  return <aside className={"pro-panel" + (tab ? " tab-panel" : "")} aria-label={title} onKeyDown={e => {
    if (native || e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing || e.target.closest(".thread-media, dialog")) return;
    e.preventDefault();
    leave();
  }}>
    {web && <PanelDivider />}
    {!native && <div className="panel-bar row">
      {list ? <PanelsTopLeft /> : agentCount ?
        <Tool className="agent-count" icon={GitBranch} label={tabsLabel + " · " + t("Subagents", "Subagenci") + ": " + agentCount}
          action={leave}><span>{t("Subagents", "Subagenci")}</span>{agentCount}</Tool> : <Tool icon={ArrowLeft} label={tabsLabel} action={leave} />}
      {web && tab && tab.kind !== "agent" ? <PanelTabs tabs={tabs} open={open} active={tab} /> :
        <strong className="grow truncate" title={title}>{title}</strong>}
      {list && state.inspectable && state.threadTabs && !state.readOnly && !state.archived &&
        <DevicePicker threadId={state.threadId} disabled={state.offline} open={open} />}
      <Tool icon={full ? Minimize : Maximize} className="maximize" label={full ? t("Restore split", "Przywróć podział") :
        t("Expand panel", "Powiększ panel")} action={maximize} />
      <Tool icon={X} label={web ? t("Hide panel", "Schowaj panel") : closeLabel} action={close} />
    </div>}
    {error && inspect && <small className="warning" role="alert">{error}</small>}
    {!native && <>
      <div className="scroll roster" hidden={!list} tabIndex={0} aria-label={tabsLabel}>
        {data?.partial && <small className="warning">{t("Partial list", "Lista niepełna")}</small>}
        {!tabs.length && !error && <p className="muted">{data ? t("No tabs in this thread.", "W tym wątku nie ma kart.") :
          state.offline ? "Offline" : t("Loading…", "Wczytywanie…")}</p>}
        <ThreadTabs state={state} tabs={tabs} open={open} remove={remove} status={status} />
        <Plan steps={state.workspace?.plan} />
      </div>
      {list && state.inspectable && <Environment state={state} data={state.offline || error ? {} : data || {}}
        openFile={links.openCurrent} openChanges={links.openChanges} onChanged={refresh} />}
    </>}
    {tab?.kind === "agent" && (agent ? <Task agent={agent} links={links} /> :
      <p className="empty" role="status">{unavailable}</p>)}
    {tab?.kind === "changes" && <Changes key={JSON.stringify([state.readRevision, tab.runId])} state={state}
      runId={tab.runId} entries={(state.workLog ?? []).flatMap(g => g.entries).filter(isChange)}
      comment={comment} openFile={links.openCurrent} />}
    {tab?.kind === "file" && <div className="tab-content">
      {state.readRevision && !state.offline && !state.readOnly ?
        <HostPreview key={tab.position.path} position={tab.position} revision={state.readRevision}
          threadId={state.threadId} links={links} original={original} close={close} comment={comment}
          pinned={tab.pinned || files.some(f => f.position.path === tab.position.path && f.pinned)} pin={pin} /> :
        <p className="empty" role="status">{state.offline ? "Offline" : unavailable}</p>}
    </div>}
    {(tab?.kind === "preview" || tab?.kind === "device") && <div className="tab-content">
      <ThreadMedia key={JSON.stringify([tab.tabId, tab.hostId, tab.deviceId])} tab={tab} state={state} open={open} close={close}
        comment={comment} note={note} />
    </div>}
  </aside>;
}
