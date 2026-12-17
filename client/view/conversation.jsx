// SPDX-License-Identifier: MPL-2.0
import { createRef, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ArrowDown, ChevronDown, Ellipsis, Eye, Folder, Layers, MessageSquare, PanelRight, Server, SquareTerminal, X } from "lucide-react";
import { makeWorkspaceFileDropHandlers } from "../t3/workspaceFileDrop";
import { preserveReadingPosition } from "../t3/preserveReadingPosition";
import { report, request, run, t } from "./ui.js";
import { chooseSpace, currentSpace, notifications } from "./spaces.js";
import { Requests } from "./requests.jsx";
import { connectProvider, menu, providers, work } from "./actions.js";
import { withAnswerLabels } from "./history.js";
import { foldWork, switchView, withWorkLog } from "./details.js";
import { linkedFile } from "./file-links.js";
import { Record, Tool } from "./controls.jsx";
import { Message } from "./messages.jsx";
import { ReplySelection } from "./replies.jsx";
import { Panel, ProResults, withTurnChanges } from "./panel.jsx";
import { TurnDivider, WorkLog } from "./work.jsx";
import { Composer, GuidanceButton, Queue } from "./composer.jsx";
import { canPreview, fileKey, HostPreview, Preview } from "./artifacts.jsx";
import tetIdle from "../../overlay/src/zen/images/tet.svg";
import tetWorking from "../../overlay/src/zen/images/tet-working.svg";
import tetAsking from "../../overlay/src/zen/images/tet-asking.svg";

function Header({ state, details, select, canDetail, preview, toggle, focus, panel, togglePanel, links, composer }) {
  const { mode, title, recordKind, host, offline, pinned } = state;
  const tet = mode === "tet";
  const webThread = !tet && state.platform === "web";
  const chat = t("Chat", "Czat");
  const name = tet ? "Tet" : !state.threadId && !recordKind ? t("New thread", "Nowy wątek") :
    title || t("Untitled", "Bez tytułu");
  const source = { "group-chat": "ChatGPT group chat", page: "ChatGPT page", library: "ChatGPT library" }[recordKind];
  const subtitle = tet ? offline ? "Offline" : state.loading ? t("Connecting…", "Łączenie…") :
    state.requests.length ? t("Waiting for you", "Czeka na Ciebie") :
    state.running ? t("Working…", "Pracuję…") : t("Online", "Dostępny") : [source || host, details && (state.modelLocked || state.readOnly) && state.model,
    state.archived && t("Archived", "Archiwum")].filter(Boolean).join(" · ");
  const space = (state.libraryAvailable || tet) && state.spaces.filter(s => !s.archived).length > 1 && currentSpace(state);
  const busy = state.running || state.requests.length > 0;
  const chooseHost = mode === "thread" && !state.threadId && !recordKind && !state.readOnly && state.draftHosts?.length > 1;
  return <header className="top row">
    {tet && <img src={state.requests.length ? tetAsking : state.running ? tetWorking : tetIdle}
      alt="" width="32" height="32" draggable={false} />}
    {!tet && <span className="thread-icon">{details ? <SquareTerminal /> : <MessageSquare />}</span>}
    <div className="grow">
      <h1 className="truncate" title={name}>{webThread ?
        <button className="thread-title" title={t("Browse threads", "Pokaż wątki")} onClick={() => request("threads")}>
          <span className="truncate">{name}</span><ChevronDown />
        </button> : name}</h1>
      <div className="subtitle row">
        {tet || offline ? <span className={offline ? "connection offline" : "connection"} /> : <Server />}
        {chooseHost ? <label className="draft-host row" title={t("Choose computer", "Wybierz komputer")}>
          <span className="truncate">{host}</span><ChevronDown />
          <select aria-label={t("Computer for this thread", "Komputer dla tego wątku")}
            value={state.environmentId} disabled={busy || state.loading}
            onChange={e => {
              const id = e.currentTarget.value;
              run(e.currentTarget, () => composer.current?.switchComputer(id));
            }}>
            {state.draftHosts.map(h => <option key={h.environmentId} value={h.environmentId} disabled={!h.ready}>
              {h.name}{!h.ready && " · Offline"}
            </option>)}
          </select>
        </label> : <span className="truncate" title={subtitle}>{subtitle}</span>}
        {space && <button title={space.name + (!tet && state.threadId ? t(" · Move to…", " · Przenieś do…") : t(" · Choose Space", " · Wybierz przestrzeń"))}
          disabled={offline || state.readOnly || (!tet && !!state.threadId && busy)}
          onClick={e => run(e.currentTarget, () => chooseSpace(state))}>
          <Layers /><span className="truncate">{space.name}</span>
        </button>}
        {!tet && details && !recordKind && (!state.readOnly || state.projectId) &&
          <button title={state.project + t(" · Choose project", " · Wybierz projekt")} disabled={offline || busy || state.readOnly}
            onClick={e => run(e.currentTarget, () => request("chooseProject"))}>
            <Folder /><span className="truncate">{state.projectId ? state.project : t("No project", "Bez projektu")}</span>
          </button>}
      </div>
      {tet && <GuidanceButton state={state} />}
    </div>
    {preview ? <button className="return" onClick={toggle}><MessageSquare />{t("Thread", "Wątek")}</button> : <>
      {!details && state.inspectable && state.readRevision && <ProResults state={state} links={links} compact />}
      {toggle && <button className="view-preview" onClick={toggle} aria-label={t("Preview", "Podgląd")}><Eye /><span>{t("Preview", "Podgląd")}</span></button>}
      {canDetail && <div className="views" role="group" aria-label={t("Conversation view", "Widok rozmowy")}>
        <button aria-pressed={!details} title={chat} onClick={() => select(false)}>
          <MessageSquare /><span>{chat}</span></button>
        <button aria-pressed={details} title="Pro" onClick={() => select(true)}>
          <SquareTerminal /><span>Pro</span></button>
      </div>}
      {togglePanel && <Tool className="toggle-panel" label={t("Subagents and workspace", "Subagenci i obszar roboczy")}
        icon={PanelRight} aria-pressed={panel} action={togglePanel} />}
    </>}
    {tet && state.platform !== "web" && <Tool icon={PanelRight} aria-pressed={!!pinned}
      label={pinned ? t("Return to small panel", "Wróć do małego panelu") : t("Pin beside page", "Przypnij obok strony")} action={() => request("pin", { pinned: !pinned })} />}
    <Tool icon={Ellipsis} label={t("Conversation actions", "Opcje rozmowy")} action={() => menu(state, focus)} />
    {tet && state.platform !== "web" && <Tool icon={X} label={t("Close Tet", "Zamknij Teta")} action={() => request("dismiss")} />}
  </header>;
}

function Status({ state, isDocument, focus }) {
  const { offline, homeOffline, host, error, readOnly, requests, running, activity } = state;
  const model = state.currentModel;
  const label = { running: t("Working…", "Pracuję…"), queued: t("Queued…", "W kolejce…"),
    starting: t("Starting…", "Uruchamianie…"), preparing: t("Preparing…", "Przygotowywanie…"),
    waiting: t("Waiting…", "Czekam…") }[activity] || activity || t("Working…", "Pracuję…");
  return <div className="status" role="status">
    {error && <p className="warning">{error}</p>}
    {offline ? <p className="warning">{homeOffline ? "Tet" : host}{t(" is offline.", " jest offline.")}{!readOnly && t(" Your draft stays here.", " Szkic zostaje tutaj.")}</p> :
      readOnly ? !error && <p className="muted">{isDocument ? t("Read-only document", "Dokument tylko do odczytu") : t("Read-only history", "Historia tylko do odczytu")}</p> :
        requests.length ? null :
          running ? <p className="working">{label}</p> :
            !state.loading && !error && state.modelRequired && !model?.available ? <p className="warning">
              {model ? t("The selected model is unavailable.", "Wybrany model jest niedostępny.") :
                state.modelOptions?.length ? t("Choose a model.", "Wybierz model.") :
                t("No models available here.", "Brak dostępnych modeli w tym wątku.")}{" "}
              {(model || !state.modelOptions?.length) &&
                <button className="accent" onClick={e => run(e.currentTarget, () => providers(state, focus))}>{connectProvider}</button>}
            </p> : null}
  </div>;
}

function rowKey(item) {
  const ref = item.ref;
  return ref ? JSON.stringify([ref.source, ref.environmentId, ref.threadId, item.id]) : item.id;
}

function Conversation({ ref, state }) {
  const container = useRef(null);
  const { messages, requests, offline, readOnly, libraryAvailable, spaceId, feeds, recordKind } = state;
  const scroll = useRef(null);
  const composer = useRef(null);
  const focusComposer = () => composer.current?.focus();
  const previous = useRef();
  const following = useRef(true);
  const observedEnd = useRef(0);
  const position = useRef();
  const focused = useRef();
  const entering = useRef(true);
  const [visible, setVisible] = useState(!document.hidden);
  const [latest, setLatest] = useState(true);
  const [details, setDetails] = useState(false);
  const [open, setOpen] = useState(new Set());
  const [selection, setSelection] = useState({});
  const [point, setPoint] = useState(null);
  const [drag, setDrag] = useState(false);
  const tet = state.mode === "tet";
  const isDocument = recordKind === "page" || recordKind === "library";
  const canDetail = !tet && !isDocument && (!readOnly || (!recordKind && !messages[0]?.historical));
  const detailed = canDetail && details;
  const showWork = detailed && !tet && !recordKind;
  const [wide, setWide] = useState(false);
  const [panel, setPanel] = useState();
  const [full, setFull] = useState(false);
  const canInspect = showWork && state.inspectable;
  const panelOpen = state.inspectable && (panel === "changes" || showWork && (panel ?? wide));
  const panelRef = useRef(null);
  const changesOrigin = useRef(null);
  const openTeam = useCallback(() => {
    changesOrigin.current = null;
    setPanel(true);
    requestAnimationFrame(() => panelRef.current?.roster());
  }, []);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 830));
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const queue = state.inspectable && !state.archived && !state.readOnly ? messages.filter(m => m.queuedRunId) : [];
  const remaining = [];
  const events = new Map();
  for (const n of state.notifications ?? []) {
    if (n.readAt) continue;
    if (tet && n.eventId && messages.some(m => m.eventId === n.eventId)) events.set(n.eventId, n.id);
    else remaining.push(n);
  }
  const history = withAnswerLabels(events.size ? messages.map(m =>
    events.has(m.eventId) ? { ...m, notificationId: events.get(m.eventId) } : m) : messages);
  const reading = state.mode === "thread" && !state.loading && !offline && !state.error && state.reading;
  const resume = visible && entering.current && following.current && !state.focusId && !focused.current &&
    !requests.length && reading;
  const focusId = state.focusId ?? (resume && !resume.earlier ? resume.first : undefined);
  const annotated = state.inspectable ? withTurnChanges(history, state.workLog, state.threadId) : history;
  const combined = showWork ? withWorkLog(annotated, state.workLog) : annotated;
  const allRows = queue.length ? combined.filter(m => !m.queuedRunId) : combined;
  const [lastFocus, setLastFocus] = useState();
  if (lastFocus !== focusId) {
    setLastFocus(focusId);
    const fold = focusId && history.find(m => m.id === focusId)?.fold;
    if (fold && !open.has(fold.id)) setOpen(new Set([...open, fold.id]));
  }
  const rows = foldWork(allRows, open);
  const updates = libraryAvailable && !!(state.jobs?.length || remaining.length);
  const empty = !rows.length && !requests.length && !state.running && !updates && !offline && !state.error;
  const flags = { offline, readOnly, libraryAvailable, spaceId, feeds, recordKind, isDocument,
    threadId: state.threadId, spaceName: currentSpace(state)?.name };
  const signature = JSON.stringify(flags);
  const artifacts = useMemo(() => messages.flatMap(m => m.historical ? [] : m.files || []), [messages]);
  const visuals = artifacts.filter(canPreview).reverse();
  const selected = visuals.find(f => fileKey(f.ref) === selection.key);
  const live = !!selection.live && !!state.readRevision && selection.live === state.readRevision;
  const preview = (selection.live ? live : !!selected) && !!selection.shown && selection.access === state.accessRevision && !offline;
  const overlay = panelOpen && !preview && (full || !wide);
  useLayoutEffect(() => {
    if (overlay) container.current.querySelector(".pro-panel .panel-bar button:enabled:not(.maximize)")?.focus();
  }, [overlay]);
  function closePanel() {
    const origin = changesOrigin.current;
    changesOrigin.current = null;
    setPanel(false);
    setFull(false);
    requestAnimationFrame(() => {
      const target = origin?.isConnected ? origin : container.current?.querySelector(".toggle-panel");
      target?.focus({ preventScroll: true });
    });
  }
  const previewOrigin = useRef(null);
  function showPreview(key, marker, marking = false, position, live) {
    if (offline) return report(new Error(t("Reconnect to open files.", "Połącz się ponownie, żeby otworzyć pliki.")));
    previewOrigin.current ??= document.activeElement;
    setSelection({ key, marker, marking, position, live, shown: true, access: state.accessRevision });
  }
  useLayoutEffect(() => {
    if (preview) container.current.querySelector(".return").focus({ preventScroll: true });
    else if (previewOrigin.current) {
      const origin = previewOrigin.current;
      previewOrigin.current = null;
      const target = origin.isConnected && origin !== document.body ? origin : container.current.querySelector(".view-preview, .toggle-panel");
      target?.focus({ preventScroll: true });
    }
  }, [preview]);
  const hidePreview = () => setSelection({ key: selection.key });
  useLayoutEffect(() => {
    if (selection.shown && !preview) setSelection({});
  }, [selection.shown, preview]);
  const current = useRef();
  current.current = { messages, artifacts };
  const links = useMemo(() => ({
    environmentId: state.environmentId, host: state.host,
    messages: () => current.current.messages,
    restore: (message, withdrawOnly) => composer.current?.restore(message, withdrawOnly),
    jump: messageId => request("focusMessage", { messageId }),
    offline, findFile: (ref, path) => linkedFile(current.current.messages, ref, path),
    askFile: !readOnly && !offline && ((path, fromDisk) => composer.current?.askFile(path, fromDisk)),
    canRead: source => !!state.readRevision && !offline && !readOnly && source?.source === "seszat" &&
      source.environmentId === state.environmentId && source.threadId === state.threadId,
    openCurrent: (position, key) => showPreview(key, undefined, false, position, state.readRevision),
    openChanges(runId) {
      changesOrigin.current = document.activeElement;
      setPanel("changes");
      panelRef.current?.changes(runId);
    },
    openFile(file, marking = false, position) {
      if (!canPreview(file)) return request("openFile", { ref: file.ref });
      showPreview(fileKey(file.ref), undefined, marking, position);
    },
    openPoint(point) {
      const key = fileKey(point.ref);
      if (!current.current.artifacts.some(file => fileKey(file.ref) === key && canPreview(file))) {
        throw new Error(t("Load the original message to preview this version.", "Wczytaj oryginalną wiadomość, żeby otworzyć tę wersję."));
      }
      showPreview(key, point);
    },
  }), [state.environmentId, state.threadId, state.host, state.accessRevision, state.readRevision, readOnly, offline]);

  function bottom() {
    following.current = true;
    scroll.current.scrollTop = scroll.current.scrollHeight;
    setLatest(true);
  }
  function scrolled(event) {
    const node = scroll.current;
    const end = node.scrollHeight - node.clientHeight;
    // A thumbnail can move the bottom and fire scroll before ResizeObserver runs.
    const edge = event && following.current ? Math.min(observedEnd.current, end) : end;
    following.current = edge - node.scrollTop < 32;
    setLatest(following.current);
  }
  function select(show) {
    if (show === details) return;
    if (panel === "changes") closePanel();
    position.current = switchView(scroll.current, position.current, () => flushSync(() => setDetails(show)));
    scrolled();
  }
  const toggle = useCallback(id => {
    flushSync(() => setOpen(current => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    }));
    scrolled();
  }, []);
  useLayoutEffect(() => {
    // A mobile keyboard can cover the layout viewport even when using dvh.
    const viewport = window.visualViewport;
    if (!viewport) return;
    const node = container.current;
    function fit() {
      const covered = viewport.scale === 1 && viewport.height < window.innerHeight - 1;
      node.style.maxHeight = covered ? viewport.height + "px" : "";
      node.style.top = covered ? viewport.offsetTop + "px" : "";
    }
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
    };
  }, []);

  useLayoutEffect(() => preserveReadingPosition(scroll.current, () => !following.current), []);

  useLayoutEffect(() => {
    const node = scroll.current;
    const observer = new ResizeObserver(entries => {
      observedEnd.current = node.scrollHeight - node.clientHeight;
      if (!following.current || isDocument) return;
      // Keep a growing diff in place, but still follow images loading elsewhere.
      const stepResized = entries.some(entry => entry.target.matches(".step-body"));
      if (stepResized && entries.every(entry => entry.target !== node)) scrolled();
      else bottom();
    });
    observer.observe(node);
    observer.observe(node.firstElementChild);
    node.querySelectorAll(".step-body").forEach(step => observer.observe(step));
    return () => observer.disconnect();
  }, [isDocument, showWork, open]);

  useLayoutEffect(() => {
    function visibility() {
      if (document.hidden) entering.current = following.current;
      setVisible(!document.hidden);
    }
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);

  // Only the foreground conversation may page back to the unread boundary.
  useLayoutEffect(() => {
    if (resume?.earlier && !document.hidden) request("older").catch(report);
  }, [resume?.earlier]);

  useLayoutEffect(() => {
    if (!reading?.at || !visible || !latest || preview || overlay || resume?.earlier || focused.current) return;
    const frame = requestAnimationFrame(() => {
      const node = scroll.current;
      if (document.hidden || !node.clientHeight || node.closest("[inert], [hidden]") ||
          node.scrollHeight - node.clientHeight - node.scrollTop > 32 || focused.current) return;
      request("visit", { threadId: state.threadId, at: reading.at }).catch(() => {});
    });
    return () => cancelAnimationFrame(frame);
  }, [reading?.at, state.threadId, visible, latest, preview, overlay, resume?.earlier]);

  useLayoutEffect(() => {
    const node = scroll.current;
    const before = previous.current;
    const focus = focusId ?? focused.current;
    const returning = visible && entering.current;
    if (state.focusId || (returning && !state.loading && !offline && !resume?.earlier)) entering.current = false;
    const target = focus && [...node.querySelectorAll("article")].find(row => row.dataset.message === focus);
    focused.current = focus && !target ? focus : undefined;
    if (target) {
      hidePreview();
      node.querySelector(".target")?.classList.remove("target");
      target.classList.add("target");
      target.scrollIntoView({ block: state.focusId ? "center" : "start" });
      if (state.focusId) target.focus({ preventScroll: true });
      scrolled();
    } else if (before?.element?.isConnected && before.first !== rowKey(rows[0] ?? {}) && !following.current) {
      node.scrollTop += before.element.getBoundingClientRect().top - before.top;
    } else if (following.current && !isDocument) {
      bottom();
    }
    previous.current = { first: rowKey(rows[0] ?? {}) };
  }, [state, visible]);

  useImperativeHandle(ref, () => ({
    capture() {
      if (following.current) return;
      const element = scroll.current.querySelector("article");
      if (element) Object.assign(previous.current, { element, top: element.getBoundingClientRect().top });
    },
    focus() {
      if (readOnly) scroll.current.focus();
      else if (!container.current.querySelector("footer .answering")) composer.current?.focus();
    },
    draft(next) { composer.current?.replace(next); },
    flushDraft() { composer.current?.flushDraft(); },
    draftStatus() { return composer.current?.draftStatus(); },
    currentDraft() { return composer.current?.currentDraft(); },
  }));

  const drop = makeWorkspaceFileDropHandlers({
    setDragActive: active => setDrag(active && !readOnly && !offline),
    addFiles: files => composer.current?.add(files),
    addFolders: () => report(new Error(t("Choose individual files to attach.", "Wybierz pojedyncze pliki do załączenia."))),
  });
  const scene = preview ? " previewing" : showWork ? " detailed" : "";
  return <div ref={container} className={"conversation" + scene + (isDocument ? " document" : "") + (empty ? " blank" : "")}
    onDragEnter={e => { if (!e.target.closest(".pro-panel, .request-stack") && !container.current.querySelector("footer .answering")) drop.onDragEnter(e); }}
    onDragOver={e => {
      if (e.target.closest(".pro-panel") || container.current.querySelector("footer .answering")) {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      } else drop.onDragOver(e);
    }} onDragLeave={drop.onDragLeave}
    onDropCapture={e => {
      if (e.dataTransfer.types.includes("Files")) {
        if (e.target.closest(".request-stack")) { setDrag(false); return; }
        e.stopPropagation();
        if (e.target.closest(".pro-panel") || container.current.querySelector("footer .answering")) {
          e.preventDefault();
          setDrag(false);
          return;
        }
        drop.onDrop(e);
      }
    }}
    onKeyDownCapture={event => {
      // ProseMirror may consume Escape after a preview point focuses the draft.
      if (preview && event.target.closest("#draft") && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        hidePreview();
      }
    }}
    onKeyDown={event => {
      if (preview && !event.defaultPrevented && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        hidePreview();
      }
    }}>
    <Header state={state} links={links} composer={composer} focus={focusComposer} details={detailed} select={select} canDetail={canDetail} preview={preview}
      panel={panelOpen} togglePanel={canInspect ? () => panelOpen ? closePanel() : setPanel(true) : null}
      toggle={preview ? hidePreview : visuals.length && !offline ? () => showPreview(fileKey((selected || visuals[0]).ref)) : null} />
    <div className={"conversation-body" + (overlay ? " overlay-panel" : "")}>
      <div className="main-thread" inert={!!overlay}>
        {canInspect && <ProResults state={state} links={links} />}
        <div className="workspace-area">
          <div className="timeline" inert={!!preview} aria-hidden={!!preview}>
            <div className="scroll" ref={scroll} onScroll={scrolled} tabIndex={0} role="region"
              aria-label={isDocument ? t("Document", "Dokument") : t("Conversation", "Rozmowa")}>
              <div className="column">
                {state.hasOlder && <button className="older" disabled={offline}
                  onClick={e => run(e.currentTarget, () => request("older"))}>{t("Load earlier messages", "Pokaż wcześniejsze wiadomości")}</button>}
                <div className="messages">
                  {rows.map(item => item.divider ?
                    <TurnDivider key={item.id} fold={item.divider} open={open.has(item.id)} toggle={toggle} /> :
                    item.entries && !item.ref ?
                    <WorkLog key={item.id} group={item} team={canInspect ? openTeam : null} offline={offline} open={open} toggle={toggle} /> :
                    <Message key={rowKey(item)} message={item} flags={flags} links={links}
                      signature={signature} focus={state.focusId === item.id} />)}
                </div>
                {empty && <div className="empty" role="status">{state.loading ? t("Loading conversation…", "Wczytywanie rozmowy…") :
                  isDocument ? t("Empty document", "Pusty dokument") : readOnly ? t("No messages available.", "Brak dostępnych wiadomości.") :
                  tet ? t("What’s on your mind?", "O czym myślisz?") : t("Send a message to start the conversation.", "Napisz wiadomość, żeby rozpocząć rozmowę.")}</div>}
                {updates && <div className="updates">
                  <Record identity={JSON.stringify([state.jobs, state.notifications, offline])}
                    render={() => [...notifications({ notifications: remaining }), ...(state.jobs || []).map(job => work(job, offline))]} />
                </div>}
              </div>
            </div>
            {!readOnly && <ReplySelection scroll={scroll} composer={composer} />}
            {!latest && !isDocument && !requests.length && <Tool label={t("Jump to latest", "Do ostatniej wiadomości")} className="latest" icon={ArrowDown} action={bottom} />}
          </div>
          {preview && live && <HostPreview key={JSON.stringify([selection.live, selection.position])}
            position={selection.position} revision={selection.live} threadId={state.threadId} links={links}
            original={selected && (() => links.openFile(selected, false, selection.position))} close={hidePreview} />}
          {preview && !live && <Preview file={selected} files={visuals} change={showPreview} links={links} position={selection.position}
            marking={!!selection.marking && !readOnly} setMarking={marking => setSelection({ ...selection, marking })}
            close={hidePreview} point={selection.marker || point} mark={p => {
              showPreview(selection.key);
              composer.current?.mark(p);
            }} readOnly={readOnly} />}
        </div>
        <footer className="column">
          <Status state={state} focus={focusComposer} isDocument={isDocument} />
          <Queue key={"queue-" + state.accessRevision} messages={queue} state={state} composer={composer} />
          <Requests key={state.accessRevision} state={state} composer={composer} preview={preview}
            visible={visible} showThread={() => {
              if (preview) hidePreview();
              if (overlay) { setPanel(false); setFull(false); }
            }} />
          {!readOnly && <Composer ref={composer} state={state} sent={bottom} onPoint={setPoint} jump={links.jump}
            preview={ref => showPreview(fileKey(ref))} />}
        </footer>
      </div>
      {state.inspectable && <Panel ref={panelRef} key={state.accessRevision} state={state} shown={panelOpen && !preview}
        active={panelOpen && !preview && visible} direct={panel === "changes"}
        full={full} maximize={() => setFull(!full)} close={closePanel}
        openFile={position => {
          if (overlay) { setPanel(false); setFull(false); }
          links.openCurrent(position);
        }}
        comment={!readOnly && !offline ? (path, line) => {
          if (overlay) closePanel();
          composer.current?.comment(path, line);
        } : null} />}
    </div>
    {drag && <div className="drop-target" role="status"><span>{t("Drop files to attach", "Upuść pliki, aby je dołączyć")}</span></div>}
  </div>;
}

export function conversation(main) {
  const root = createRoot(main);
  const ref = createRef();
  let previous, pending, frame;
  function render() {
    const state = pending;
    pending = frame = undefined;
    previous = state;
    root.render(<Conversation state={state} ref={ref} />);
  }
  function flush() {
    if (!pending) return;
    cancelAnimationFrame(frame);
    flushSync(render);
  }
  return {
    update(state) {
      pending = state;
      const first = previous?.messages[0];
      const prepend = first && state.messages.length > previous.messages.length &&
        rowKey(first) !== rowKey(state.messages[0]) && state.messages.some(m => rowKey(m) === rowKey(first));
      if (prepend) ref.current?.capture();
      if (!previous || prepend || state.focusId || state.requests.length || previous.requests.length ||
          (previous.messages.at(-1)?.streaming && !state.messages.at(-1)?.streaming) ||
          ["threadId", "accessRevision", "readRevision", "readOnly", "loading", "offline", "running", "steerRunId", "error"]
            .some(key => previous[key] !== state[key])) return flush();
      frame ??= requestAnimationFrame(render);
    },
    draft(next) { flush(); flushSync(() => ref.current.draft(next)); },
    flushDraft() { ref.current?.flushDraft(); },
    draftStatus() { flush(); return ref.current?.draftStatus(); },
    focus() { flush(); ref.current.focus(); },
    currentDraft() { return ref.current.currentDraft(); },
    dispose() { cancelAnimationFrame(frame); root.unmount(); },
  };
}
