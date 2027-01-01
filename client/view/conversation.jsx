// SPDX-License-Identifier: MPL-2.0
import { createRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ArrowDown, ArrowLeft, ChevronDown, Ellipsis, Eye, Files, Folder, Layers, MessageSquare, MessagesSquare, Minimize2, PanelRight, SquareArrowOutUpRight, Server, SquareTerminal, X } from "lucide-react";
import { makeWorkspaceFileDropHandlers } from "../t3/workspaceFileDrop";
import { useTimelineFollow } from "../t3/useTimelineFollow";
import { date, flash, hostError, report, request, run, sendLater, t } from "./ui.js";
import { chooseThreadProject, currentSpace, notifications, onlySpaces, threadProject } from "./spaces.js";
import { spaceLabel } from "./integration.js";
import { withGuidance } from "./guidance-data.js";
import { BackgroundCommands } from "./background-commands.jsx";
import { GuidanceRequests } from "./guidance-cards.jsx";
import { BackgroundChecks, FollowUp, followMatter, Helpers } from "./matters.jsx";
import { PullRequests } from "./pull-requests.jsx";
import { HandoffNotice } from "./request-cards.jsx";
import { Requests } from "./requests.jsx";
import { connectProvider, menu, providers, work } from "./actions.js";
import { withAnswerLabels } from "./history.js";
import { arrive, askedCard, askedRequest, firstFocus, followPage, hear, keyOf, look, pageTab } from "./pages.js";
import { conversationContent, foldWork, followTab, helperAuthors, switchView, withHandBacks, withWorkLog } from "./details.js";
import { forgetLost, inLibrary, linkedFile, threadFiles, withCurrentVersions } from "./file-links.js";
import { openReference, PartialJobs, Record, Tool, useGrace } from "./controls.jsx";
import { MessagesTimeline, keyExtractor as rowKey } from "../t3/MessagesTimeline.jsx";
import { TimelineMinimap } from "../t3/TimelineMinimap.jsx";
import { buildTimelineRows } from "../t3/timelineRows.js";
import { ReplySelection } from "./replies.jsx";
import { Panel, ProResults, withTurnChanges } from "./panel.jsx";
import { ThreadStatus } from "./thread-status.jsx";
import { useNewMessages } from "./new-messages.jsx";
import { Composer, GuidanceButton, Queue } from "./composer.jsx";
import { DraftPermissions } from "./permissions.jsx";
import { canPreview, fileKey, Preview } from "./artifacts.jsx";
import { changesLabel, fileTab, openFileTab, tabsLabel, useFileTabs } from "./thread-tabs.jsx";

// The computer is named only when it is the part that doesn't answer.
function connectionText(state) {
  const { mode, offline, homeOffline, remoteHost, platform, host } = state.away ?? state;
  const line = t("Reconnecting…", "Łączę ponownie…");
  if (!offline || !navigator.onLine || !(remoteHost || platform === "web")) return line;
  return line + " " + (homeOffline || mode === "tet" ?
    t("Tet’s computer is asleep or unreachable.", "Komputer Teta jest uśpiony lub nieosiągalny.") :
    t(host + " is asleep or unreachable.", "Komputer " + host + " jest uśpiony lub nieosiągalny."));
}

function Header({ state, details, select, canDetail, preview, toggle, focus, panel, togglePanel, links, composer, helpersOpen, toggleHelpers, waiting, working, background }) {
  const { mode, title, recordKind, host, offline, lost, tetPopover } = state;
  const tet = mode === "tet";
  const web = state.platform === "web";
  const splitLabel = t("Open in Split View", "Otwórz w podzielonym widoku");
  const splitReason = {
    pinned: t("Unpin the tabs to use Split View", "Odepnij karty, żeby podzielić widok"),
    split: t("A tab is already in Split View", "Karta jest już w podzielonym widoku"),
    workspace: t("Tet is in another workspace", "Tet jest w innym obszarze roboczym"),
  }[state.tetSplitBlocked];
  function openTetTab(beside) {
    composer.current?.flushDraft();
    return request("openTetTab", { beside });
  }
  const chat = t("Chat", "Czat");
  const name = tet ? "Tet" : !state.threadId && !recordKind ? t("New thread", "Nowy wątek") :
    title || t("Untitled", "Bez tytułu");
  const source = { "group-chat": "ChatGPT group chat", page: "ChatGPT page", library: "ChatGPT library" }[recordKind];
  // A computer names a folder it no longer has in English.
  const folder = state.projectId && state.project !== "No folder" ? state.project : t("No folder", "Bez folderu");
  const subtitle = lost ? connectionText(state) : tet ? state.loading && !state.quiet ? t("Connecting…", "Łączenie…") :
    state.requests.length ? t("Waiting for you", "Czeka na Ciebie") :
    state.running ? t("Working…", "Pracuję…") : t("Available", "Dostępny") : [source || host,
    details && state.readOnly && state.model,
    state.archived && t("Archived", "Archiwum")].filter(Boolean).join(" · ");
  const space = !tet && state.threadId && (state.libraryAvailable || !!state.spaceMove) && currentSpace(state);
  const assignedProject = space && threadProject(state);
  // Beside no other Space it is named only on a narrow page, like on the phone.
  const lone = !!space && !space.archived && onlySpaces(state.spaceMove?.spaces ?? state.spaces).filter(s => !s.archived).length < 2;
  const busy = state.running || state.requests.length > 0;
  const attention = state.threadTabs?.some(tab => tab.attention) &&
    <span className="tab-attention" aria-label={t("Waiting for you", "Czeka na Ciebie")} />;
  // The popup has no room for every control beside its title. The menu keeps the less frequent ones.
  const more = tetPopover ? [
    !preview && toggle && { label: t("Preview", "Podgląd"), symbol: "preview", action: toggle },
    !preview && togglePanel && { label: tabsLabel, symbol: "panel", action: togglePanel },
    { label: splitLabel, symbol: "split", action: () => openTetTab(true), blocked: splitReason },
  ].filter(Boolean) : [];
  const chooseHost = mode === "thread" && !state.threadId && !recordKind && !state.readOnly && state.draftHosts?.length > 1;
  return <header className="top row">
    {state.backToTet || state.parentThreadId ? <Tool icon={ArrowLeft}
      label={state.backToTet ? t("Back to Tet", "Wróć do Teta") : t("Parent thread", "Wątek główny")} action={() => {
        composer.current?.flushDraft();
        return state.backToTet ? request("openTet", { spaceId: state.spaceId }) : openThreadTab(null);
      }} /> :
      !tet && <span className="thread-icon">{details ? <SquareTerminal /> : <MessageSquare />}</span>}
    <div className="grow">
      <h1 className="truncate" title={name}>{web && (!tet || panel) ?
        <button className="thread-title" title={t("Browse threads", "Pokaż wątki")} onClick={() => request("threads")}>
          <span className="truncate">{name}</span><ChevronDown />
        </button> : name}</h1>
      <div className="subtitle row">
        {tet || lost ? <span className={lost ? "connection offline" : "connection"} /> : <Server />}
        {chooseHost ? <label className="draft-host row" title={t("Choose computer", "Wybierz komputer")}>
          <span className="truncate">{host}</span><ChevronDown />
          <select aria-label={t("Computer for this thread", "Komputer dla tego wątku")}
            aria-keyshortcuts="Control+Shift+H Meta+Shift+H"
            value={state.environmentId} disabled={busy || state.loading}
            onChange={e => {
              const id = e.currentTarget.value;
              run(e.currentTarget, () => composer.current?.switchComputer(id));
            }}>
            {state.draftHosts.map(h => <option key={h.environmentId} value={h.environmentId} disabled={!h.ready}>
              {h.name}{!h.ready && !h.quiet && " · Offline"}
            </option>)}
          </select>
        </label> : null}
        {(!chooseHost || lost) && <span className="truncate" title={subtitle} role={lost ? "status" : undefined}>{subtitle}</span>}
        {!lost && space && (web || !lone) && <button className={"thread-space" + (lone ? " lone" : "")} title={t("Open ", "Otwórz ") + spaceLabel(space, t)}
          disabled={offline}
          onClick={e => run(e.currentTarget, () => request("openSpace", { spaceId: space.id }))}>
          <Layers /><span className="truncate">{spaceLabel(space, t)}</span>
        </button>}
        {!lost && assignedProject && <button className="thread-space" title={t("Change project: ", "Zmień projekt: ") + assignedProject.name}
          disabled={offline || state.readOnly || !!state.parentThreadId}
          onClick={() => chooseThreadProject(state)}>
          <Folder /><span className="truncate">{assignedProject.name}</span>
        </button>}
        {!lost && (space || (tet && state.libraryAvailable)) && !tetPopover && <button className="thread-files" title={t("Files of this Space", "Pliki tego Space")}
          aria-label={t("Files", "Pliki")} disabled={offline || state.homeOffline}
          onClick={e => run(e.currentTarget, () => request("openSpace", { spaceId: tet ? state.spaceId : space.id, show: { tab: "files", thread: threadFiles(state) } }))}>
          <Files /><span>{t("Files", "Pliki")}</span>
        </button>}
        {!lost && !tet && details && !recordKind && (!web || state.threadId || state.projectId) && (!state.readOnly || state.projectId) &&
          <button className="thread-project" title={folder + t(" · Choose folder", " · Wybierz folder")} disabled={offline || busy || !!state.parentThreadId || state.readOnly}
            onClick={e => run(e.currentTarget, () => request("chooseProject"))}>
            <Folder /><span className="truncate">{folder}</span>
          </button>}
        {state.permissions && <DraftPermissions permissions={state.permissions} disabled={offline || busy} />}
        {tet && <GuidanceButton state={state} />}
      </div>
    </div>
    {!tet && !!state.pullRequests?.length && <PullRequests key={state.environmentId + state.threadId} state={state} />}
    {!tet && !!state.backgroundCommands?.length &&
      <BackgroundCommands key={"commands:" + state.environmentId + state.threadId} state={state} />}
    {preview ? <button className="return" onClick={toggle}><MessageSquare />{t("Thread", "Wątek")}</button> : <>
      {toggleHelpers && !helpersOpen && background.length > 0 && <BackgroundChecks checks={background} links={links} />}
      {toggleHelpers && <button className="helpers-toggle" aria-pressed={helpersOpen} onClick={toggleHelpers}
        title={t("Helpers", "Pomocnicy")}>
        {helpersOpen ? <><ArrowLeft aria-hidden />{t("Back to Tet", "Wróć do Teta")}</> : <>
          <MessagesSquare aria-hidden /><span>{t("Helpers", "Pomocnicy")}</span>
          {!!working && <strong role="status">{working + t(" working", " w toku")}</strong>}
          {!!waiting && <strong className="waiting" role="status">{waiting + t(" waiting", " czeka")}</strong>}
        </>}
      </button>}
      {state.inspectable && <ProResults state={state} links={links} details={details} />}
      {toggle && !tetPopover && <button className="view-preview" onClick={toggle} aria-label={t("Preview", "Podgląd")}><Eye /><span>{t("Preview", "Podgląd")}</span></button>}
      {canDetail && <div className="views" role="group" aria-label={t("Thread view", "Widok wątku")}>
        <button aria-pressed={!details} title={chat} onClick={() => select(false)}>
          <MessageSquare /><span>{chat}</span></button>
        <button aria-pressed={details} title="Pro" onClick={() => select(true)}>
          <SquareTerminal /><span>Pro</span></button>
      </div>}
      {togglePanel && !tetPopover && <Tool className="toggle-panel" label={tabsLabel} icon={PanelRight} aria-pressed={panel} action={togglePanel}>
        {attention}</Tool>}
    </>}
    {tetPopover && <Tool icon={SquareArrowOutUpRight} label={t("Open in tab", "Otwórz w karcie")} action={() => openTetTab(false)} />}
    {tetPopover === false && <Tool icon={Minimize2} label={t("Shrink to popup", "Zwiń do okienka")} action={() => {
      composer.current?.flushDraft();
      return request("shrinkTet");
    }} />}
    <Tool icon={Ellipsis} label={tet ? t("Conversation options", "Opcje rozmowy") : t("Thread options", "Opcje wątku")} action={() => menu(state, focus, more)}>
      {tetPopover && attention}</Tool>
    {tetPopover && <Tool icon={X} label={t("Close Tet", "Zamknij Teta")} action={() => request("dismiss")} />}
  </header>;
}

function Status({ state, isDocument, focus, live }) {
  const { lost, error, readOnly, requests, running, activity } = state;
  const model = state.currentModel;
  const label = { running: t("Working…", "Pracuję…"), queued: t("Queued…", "W kolejce…"),
    starting: t("Starting…", "Uruchamianie…"), preparing: t("Preparing…", "Przygotowywanie…"),
    sending: t("Sending to Tet…", "Wysyłam do Teta…"),
    replying: t("Preparing a reply…", "Przygotowuję odpowiedź…"),
    web_search: t("Searching the web…", "Szukam w sieci…"),
    ask_memory: t("Checking memory…", "Sprawdzam pamięć…"),
    start_work: t("Starting a job…", "Uruchamiam zadanie…"),
    checking: t("Checking details…", "Sprawdzam szczegóły…"),
    // Seszat's reason for a queued turn whose start would have ended a running command.
    "Waiting for background work to finish": t("Waiting for background work to finish…", "Czekam na koniec zadania w tle…"),
    waiting: t("Waiting…", "Czekam…") }[activity] || activity || t("Working…", "Pracuję…");
  return <div className="status" role="status">
    {error && <p className="warning">{hostError(error)}</p>}
    {lost ? !readOnly && (!state.canWait || state.localHost) && <p className="warning">{!state.canWait && sendLater}{state.localHost && <>{" "}
      <button className="accent" onClick={e => run(e.currentTarget, () => request("openLocalSettings"))}>{t("Check local AI", "Sprawdź lokalne AI")}</button></>}</p> :
      state.handoff ? <HandoffNotice state={state} /> :
      readOnly ? !error && !state.loading && <p className="muted">{state.providerNative ?
        t("This subagent is read-only. Message the parent thread.", "Ten subagent jest tylko do odczytu. Napisz w wątku głównym.") :
        isDocument ? t("Read-only document", "Dokument tylko do odczytu") : t("Read-only history", "Historia tylko do odczytu")}</p> :
        requests.some(r => !r.childId) || live ? null :
          running ? <p className="working truncate">{label}</p> :
            state.backgroundWork && !state.backgroundCommands?.length && !error ? <p className="muted truncate" title={state.backgroundWork.description}>
              {t("In the background", "W tle")}{state.backgroundWork.description && `: ${state.backgroundWork.description}`}</p> :
            !state.loading && !error && !state.limit && state.modelRequired && state.modelOptions && !model?.available ? <p className="warning">
              {model ? t("The selected model is unavailable.", "Wybrany model jest niedostępny.") :
                state.modelOptions?.length ? t("Choose a model.", "Wybierz model.") :
                t("No models available here.", "Brak dostępnych modeli w tym wątku.")}{" "}
              {(model || !state.modelOptions?.length) &&
                <button className="accent" onClick={e => run(e.currentTarget, () => providers(state, focus))}>{connectProvider}</button>}
            </p> : null}
  </div>;
}

function useVisible() {
  const [visible, setVisible] = useState(!document.hidden);
  useLayoutEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

function openThreadTab(tab, { pinned, beside, help } = {}) {
  return request("openThreadTab", { tab, pinned, beside, help }).catch(error =>
    report(tab?.job && error.name !== "AbortError" ?
      new Error(t("Job page unavailable.", "Strona zadania jest niedostępna.")) : error));
}

function tabLinks(state, open, current) {
  return {
    environmentId: state.environmentId, host: state.host, readRevision: state.readRevision,
    offline: state.offline, findFile: (ref, path) => linkedFile(current.current.messages, ref, path),
    canRead: source => !!state.readRevision && !state.offline && !state.readOnly && source?.source === "seszat" &&
      source.environmentId === state.environmentId && source.threadId === state.threadId,
    openCurrent: (position, original) => open(original && !state.nativeTabs ?
      { ...fileTab(position), original } : fileTab(position), { beside: true }),
    openChanges: runId => open({ kind: "changes", title: changesLabel, runId }, { beside: true }),
    openThread: ref => {
      if (!state.threadTab) return openReference(ref);
      if (ref.environmentId === state.environmentId && !ref.messageId) {
        if (ref.threadId === state.threadId) return open(null);
        const tab = current.current.threadTabs?.find(t => t.kind === "agent" && t.childId === ref.threadId);
        if (tab) return open(tab, { beside: true });
      }
      throw new Error(state.mode === "tet" ? t("Open this link from the conversation.", "Otwórz ten link z rozmowy.") :
        t("Open this link from the thread.", "Otwórz ten link z wątku."));
    },
    followPage: item => followPage(askedRequest(item), { tabs: current.current.threadTabs, open }),
    openPreview: state.threadTabs && (tabId => {
      const tab = current.current.threadTabs?.find(t => t.kind === "preview" && t.tabId === tabId);
      if (!tab) throw new Error(t("This preview is no longer available.", "Ten podgląd nie jest już dostępny."));
      return open(tab, { beside: true });
    }),
  };
}

function NativeThreadTab({ state, ref }) {
  // The window tells this view when the person followed a request to its page.
  const [note, setNote] = useState();
  useImperativeHandle(ref, () => ({ follow: help => help.asked ? arrive(help) : setNote(help.note) }), []);
  useLayoutEffect(() => hear(state), [state]);
  const tab = state.threadTab;
  const visible = useVisible();
  const current = useRef();
  current.current = state;
  const close = () => request("closeThreadTab").catch(report);
  const links = { ...tabLinks(state, openThreadTab, current), openFile: file => request("openFile", { ref: file.ref }) };
  const comment = !state.readOnly && !state.offline && !state.archived ?
    (path, line, pick) => request("threadTabComment", { path, line, pick }).catch(report) : null;
  return <div className="conversation native-tab">
    {state.inspectable ? <Panel key={state.accessRevision} state={state} active={visible} tab={tab} links={links}
      close={close} comment={comment} note={note} pin={() => openThreadTab(tab, { pinned: true })} /> :
      <p className="empty" role="status">{state.error || (state.offline ? "Offline" : state.loading ?
        t("Loading…", "Wczytywanie…") : t("Tab unavailable.", "Karta niedostępna."))}</p>}
  </div>;
}

const emptyGuidance = () => undefined;
const noSubscription = () => () => {};

function Conversation({ ref, state }) {
  const container = useRef(null);
  const { requests, offline, readOnly, libraryAvailable, spaceId, feeds, recordKind } = state;
  const snapshot = useSyncExternalStore(state.guidance?.subscribe ?? noSubscription, state.guidance?.snapshot ?? emptyGuidance);
  const versioned = useMemo(() => withCurrentVersions(state.messages), [state.messages]);
  const messages = withGuidance(withHandBacks(helperAuthors(versioned, state), t), snapshot?.data?.writes);
  const scroll = useRef(null);
  const composer = useRef(null);
  const requestList = useRef(null);
  const focusComposer = () => composer.current?.focus();
  const previous = useRef();
  const position = useRef();
  const focused = useRef();
  const entering = useRef(true);
  const visible = useVisible();
  const [selection, setSelection] = useState({});
  const [point, setPoint] = useState(null);
  const [drag, setDrag] = useState(false);
  const tet = state.mode === "tet";
  const isDocument = recordKind === "page" || recordKind === "library";
  const { details, setDetails, open, setOpen, latest, following, scrolled, bottom, layout } =
    useTimelineFollow(scroll, state, isDocument);
  const news = useNewMessages(scroll, state, visible);
  const canDetail = !tet && !isDocument && (!readOnly || (!recordKind && !messages[0]?.historical));
  const detailed = canDetail && details;
  const showWork = detailed && !tet && !recordKind;
  const [wide, setWide] = useState(false);
  const [panel, setPanel] = useState(null);
  // What an older host's question says about the page the person went to.
  const [note, setNote] = useState();
  useLayoutEffect(() => hear(state), [state]);
  const [files, setFiles] = useFileTabs(state);
  const [full, setFull] = useState(false);
  const canInspect = tet ? !!state.threadTabs?.length : state.inspectable && (showWork || !!state.threadTabs);
  const panelOpen = (tet ? canInspect : state.inspectable) && !!panel && panel.access === state.accessRevision && (canInspect || !!panel.tab);
  const tab = panel?.tab;
  const panelOrigin = useRef(null);
  const lastPreview = useRef(null);
  const native = state.nativeTabs === true && !!state.threadTabs;
  const openTab = useCallback((tab, options) => {
    if (tab && (tab.kind === "agent" ? tab.childId : native)) {
      if (tab.job) setPanel(null);
      return openThreadTab(tab, options);
    }
    panelOrigin.current ??= document.activeElement;
    if (options?.help) setNote(options.help.note);
    if (tab?.kind === "file") setFiles(files => openFileTab(files, tab, options?.pinned));
    setSelection(s => s.shown ? { key: s.key } : s);
    setPanel({ tab, access: state.accessRevision });
  }, [native, state.accessRevision]);
  const openTeam = useCallback(() => openTab(null), [openTab]);
  useLayoutEffect(() => {
    setPanel(null);
    setNote();
    setFull(false);
    lastPreview.current = null;
    panelOrigin.current = null;
  }, [state.threadId, state.accessRevision]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 830));
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const queue = state.inspectable && !state.archived && !state.readOnly ? messages.filter(m => m.queuedRunId) : [];
  const unread = messages.filter(m => m.waitsForAgent);
  const remaining = [];
  const events = new Map(state.unreadEvents?.filter(n => !n.message).map(n => [n.eventId, n.id]));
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
  const focusId = state.focusId ?? (resume && !resume.earlier ? news?.id : undefined);
  const annotated = state.inspectable ? withTurnChanges(history, state.workLog, state.threadId) : history;
  const combined = showWork ? withWorkLog(annotated, state.workLog) : annotated;
  const allRows = queue.length || unread.length ?
    combined.filter(m => !m.waitsForAgent && !(queue.length && m.queuedRunId)) : combined;
  const [lastFocus, setLastFocus] = useState();
  if (lastFocus !== focusId) {
    setLastFocus(focusId);
    const target = focusId && history.find(m => m.id === focusId);
    const folds = [target?.fold, showWork && target?.attempt].filter(Boolean);
    if (folds.length) setOpen(new Set([...open, ...folds.map(fold => fold.id)]));
  }
  const liveWork = showWork && state.running && !offline && !requests.some(r => !r.childId) && state.activity === "running" && state.activeTurn;
  const { rows, helpers, waiting, background } = conversationContent(
    showWork ? buildTimelineRows(allRows, open, liveWork) : foldWork(allRows, open), state);
  // A result can arrive while the person is reading older messages. Keep their place
  // and let the existing jump control take them to the first new answer.
  const [unseen, setUnseen] = useState([]);
  const lastDelivery = useRef(null);
  const nextReply = unseen.find(id => rows.some(row => row.id === id && !row.helper?.added));
  const resultNode = id => {
    const card = scroll.current.querySelector('[data-message="' + CSS.escape(id) + '"]');
    return card?.querySelector(".followups:not([hidden]) [data-result]:last-child") ?? card;
  };
  useLayoutEffect(() => {
    if (!tet || state.loading || !state.matters) return;
    const replies = rows.filter(row => row.helper);
    const previous = lastDelivery.current;
    lastDelivery.current = new Map(replies.map(row => [row.id, row.latestAt ?? 0]));
    if (!previous) return;
    const last = Math.max(0, ...previous.values());
    const fresh = replies.filter(row => !row.helper.added && row.latestAt != null &&
      (previous.has(row.id) ? previous.get(row.id) < row.latestAt : !latest && row.latestAt > last));
    if (fresh.length) setUnseen(ids => [...new Set([...ids, ...fresh.map(row => row.id)])]);
  }, [state.matters, state.loading, latest]);
  useLayoutEffect(() => {
    if (!nextReply) return;
    const node = resultNode(nextReply);
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setUnseen(ids => ids.filter(id => id !== nextReply));
    }, { root: scroll.current });
    observer.observe(node);
    return () => observer.disconnect();
  }, [nextReply, state.matters]);
  function jumpToReply() {
    const target = resultNode(nextReply);
    target?.scrollIntoView({ block: "start" });
    target?.closest("article")?.focus({ preventScroll: true });
    scrolled();
    setUnseen(ids => ids.filter(id => id !== nextReply));
  }
  function jumpToNew() {
    const line = news.line();
    line.scrollIntoView({ block: "start" });
    line.parentElement.querySelector('[data-message="' + CSS.escape(news.id) + '"]')?.focus({ preventScroll: true });
    scrolled();
  }
  const [address, setAddress] = useState(null);
  const drafts = useMemo(() => new Map(), [state.threadId, state.spaceId, state.accessRevision]);
  const recipient = address?.drafts === drafts ? address.helper : null;
  const [showHelpers, setShowHelpers] = useState(false);
  const jobs = libraryAvailable && !!(state.jobsPartial || state.jobs?.length);
  const hasHelpers = tet && !!(helpers.length || jobs);
  const working = helpers.filter(m => m.state === "working").length +
    (jobs ? state.jobs?.filter(job => job.running).length ?? 0 : 0);
  const updates = libraryAvailable && !!(remaining.length || (!tet && jobs));
  const empty = !rows.length && !requests.length && !state.running && !updates && (!offline || state.loading) && !state.error;
  const flags = { offline, readOnly, libraryAvailable, spaceId, feeds, isDocument,
    tet, entrusted: tet ? state.entrusted : undefined, collections: tet ? state.collections : undefined, threadId: state.threadId, canFork: state.canFork, canRetry: state.canFork && !state.running && !state.limit };
  const signature = JSON.stringify(flags);
  const artifacts = useMemo(() => messages.flatMap(m => m.historical ? [] : m.files || [])
    .concat(state.matters?.flatMap(m => [
      ...(m.replies ?? []).flatMap(reply => reply.own ? [] : reply.files ?? []),
      ...(m.result && !m.replies?.some(reply => reply.result === m.result) ? m.files ?? [] : []),
    ]) ?? []), [messages, state.matters]);
  // The library answers while the computer of this thread is off.
  const library = libraryAvailable || !!state.libraryOnline;
  const reachable = file => !offline || (library && inLibrary(file));
  const openable = artifacts.filter(file => !file.missing && reachable(file)).reverse();
  const visuals = openable.filter(canPreview);
  const selected = openable.find(f => fileKey(f.ref) === selection.key);
  const original = tab?.original && openable.find(f => fileKey(f.ref) === tab.original);
  const preview = !!selected && !!selection.shown && selection.access === state.accessRevision;
  const helpersOpen = hasHelpers && showHelpers && !preview;
  useLayoutEffect(() => {
    if (!hasHelpers || state.focusId) setShowHelpers(false);
  }, [hasHelpers, state.focusId, state.accessRevision]);
  const overlay = panelOpen && !preview && (full || !wide);
  useLayoutEffect(() => {
    // A followed request takes the focus itself.
    if (overlay && !firstFocus(tab)) container.current.querySelector(".pro-panel .panel-bar button:enabled:not(.maximize)")?.focus();
  }, [overlay, panel]);
  function closePanel(restore = true) {
    const origin = panelOrigin.current;
    lastPreview.current = state.platform === "web" && tab?.kind === "preview" ? tab.tabId : null;
    panelOrigin.current = null;
    setPanel(null);
    setFull(false);
    if (restore) requestAnimationFrame(() => {
      const target = origin?.isConnected ? origin : container.current?.querySelector(".toggle-panel");
      target?.focus({ preventScroll: true });
    });
  }
  useLayoutEffect(() => {
    if (!panel) return;
    const next = !native && tab?.kind === "preview" ? followTab(tab, state.threadTabs) : tab;
    if (next !== tab) return setPanel({ tab: next, access: state.accessRevision });
    if (!tet) return;
    if (!state.threadTabs?.length) closePanel(false);
    // The list can lose an expired page before the reply leads the person to its new tab.
    else if (tab && !state.threadTabs.some(item => item.tabId === tab.tabId) && [null, "failed"].includes(look(keyOf(tab)).again)) {
      setPanel({ tab: null, access: state.accessRevision });
    }
  }, [tet, panel, native, state.threadTabs, state.accessRevision]);
  const previewOrigin = useRef(null);
  useLayoutEffect(forgetLost, [state.accessRevision]);
  function showPreview(key, marker, marking = false, position) {
    if (offline && !current.current.openable.some(file => fileKey(file.ref) === key)) return report(new Error(t("Reconnect to open files.", "Połącz się ponownie, żeby otworzyć pliki.")));
    previewOrigin.current ??= document.activeElement;
    setSelection({ key, marker, marking, position, shown: true, access: state.accessRevision });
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
  function sourceOf({ ref }) {
    const message = messages.find(m => m.id === ref.messageId);
    if (!message) return;
    const author = message.author === "You" ? t("From you", "Od Ciebie") :
      message.author !== "Assistant" ? message.author : tet ? t("From Tet", "Od Teta") : t("From the agent", "Od agenta");
    return { label: author + " · " + date(message.createdAt), open() {
      previewOrigin.current = null;
      hidePreview();
      links.jump(message.id);
    } };
  }
  const comment = readOnly || offline || state.archived ? null : (path, line, pick) => {
    if (preview) { previewOrigin.current = null; hidePreview(); }
    if (overlay) closePanel(false);
    composer.current?.comment(path, line, pick);
  };
  useLayoutEffect(() => {
    if (selection.shown && !preview) setSelection({});
  }, [selection.shown, preview]);
  const current = useRef();
  current.current = { messages, artifacts, openable, threadTabs: state.threadTabs, state };
  const links = useMemo(() => ({
    ...tabLinks(state, openTab, current),
    messages: () => current.current.messages,
    guidanceState: () => current.current.state,
    showHelper: id => setShowHelpers(id),
    askHelper(helper) {
      composer.current?.flushDraft();
      requestList.current?.hide(false);
      setAddress({ helper, drafts });
    },
    resizeMessage(node, resize) {
      const row = node.closest("[data-result], article");
      const pane = scroll.current;
      const inset = row.hasAttribute("data-result") ? row.closest("article").querySelector(".reply-header").offsetHeight : 0;
      const top = Math.max(row.getBoundingClientRect().top, pane.getBoundingClientRect().top + inset);
      flushSync(resize);
      pane.scrollTop += row.getBoundingClientRect().top - top;
      scrolled();
    },
    reply: !readOnly && (reply => {
      requestList.current?.hide();
      setAddress(null);
      composer.current?.reply(reply);
    }),
    restore: (message, options) => composer.current?.restore(message, options),
    jump: messageId => request("focusMessage", { messageId }),
    opensOffline: file => library && inLibrary(file),
    askFile: !readOnly && !offline && ((path, fromDisk) => composer.current?.askFile(path, fromDisk)),
    openFile(file, marking = false, position) {
      showPreview(fileKey(file.ref), undefined, marking, position);
    },
    openPoint(point) {
      const key = fileKey(point.ref);
      if (!current.current.artifacts.some(file => fileKey(file.ref) === key && canPreview(file))) {
        throw new Error(t("Load the original message to preview this version.", "Wczytaj oryginalną wiadomość, żeby otworzyć tę wersję."));
      }
      showPreview(key, point);
    },
  }), [state.guidance, state.environmentId, state.threadId, state.host, state.accessRevision, state.readRevision, !!state.threadTabs, readOnly, offline, library, openTab, drafts, scrolled]);
  function select(show) {
    if (show === details) return;
    position.current = switchView(scroll.current, position.current, () => flushSync(() => setDetails(show)));
    scrolled();
  }
  const toggle = useCallback(id => {
    const node = scroll.current;
    const trigger = node.querySelector('[data-fold="' + CSS.escape(id) + '"]');
    const top = trigger?.getBoundingClientRect().top;
    flushSync(() => setOpen(current => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    }));
    if (trigger?.isConnected) node.scrollTop += trigger.getBoundingClientRect().top - top;
    scrolled();
  }, [scrolled]);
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



  useLayoutEffect(() => {
    if (!visible) entering.current = following.current;
  }, [visible]);

  // The catalog and the transcript arrive separately. A refresh with the same message needs no second receipt.
  const readThrough = tet && visible && !offline && !state.loading && !state.error && !preview && !overlay && latest &&
    state.unreadEvents?.findLast(n => n.message && messages.some(m => m.eventId === n.eventId))?.id;
  useEffect(() => {
    if (!readThrough) return;
    let stopped = false, retry;
    function read() {
      const node = scroll.current;
      if (document.hidden || !node?.clientHeight || node.closest("[inert], [hidden]")) return;
      request("readNotification", { id: readThrough }).catch(() => {
        if (!stopped) retry = setTimeout(read, 5000);
      });
    }
    read();
    return () => { stopped = true; clearTimeout(retry); };
  }, [readThrough]);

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
      const line = !state.focusId && focus === news?.id && news.line();
      if (!line) target.classList.add("target");
      (line || target).scrollIntoView({ block: state.focusId ? "center" : "start" });
      if (state.focusId) target.focus({ preventScroll: true });
      scrolled();
    } else if (before?.element?.isConnected && before.first !== rowKey(rows[0] ?? {}) && !following.current) {
      node.scrollTop += before.element.getBoundingClientRect().top - before.top;
    } else layout();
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
    attachRevision(selection) { return composer.current?.attachRevision(selection) ?? false; },
    comment,
    flushDraft() { composer.current?.flushDraft(); },
    draftStatus() { return recipient ? null : composer.current?.draftStatus(); },
    currentDraft() { return composer.current?.currentDraft(); },
    followRequest(id, show) { setWanted({ id, show, until: Date.now() + 8000 }); },
  }));
  // The person came here from a notification or, with `show`, from a list, which leads only to the question. Only the current state says whether the request still waits and in
  // which tab. That tab and a subagent's request can arrive a moment after the conversation.
  const [wanted, setWanted] = useState(null);
  useEffect(() => {
    if (!wanted || offline || state.loading || state.quiet) return;
    const item = requests.find(r => r.id === wanted.id), matter = state.matters?.find(m => m.request?.id === wanted.id);
    const card = item ?? matter?.request, asked = card?.page && (item ? askedRequest : askedCard)(card);
    if (wanted.show && (item || matter)) {
      setWanted(null);
      if (item) requestList.current?.show(item.id);
      else setShowHelpers(matter.id);
      return;
    }
    if (asked && pageTab(asked, state.threadTabs)) {
      setWanted(null);
      // Nobody waits for this promise, unlike after a click on the card.
      Promise.try(() => item ? links.followPage(item) : followMatter(matter, state.threadTabs, openTab)).catch(report);
      return;
    }
    const timer = setTimeout(() => {
      setWanted(null);
      if (matter) setShowHelpers(matter.id);
      flash(asked ? t("This page can’t be opened here. It may be closed, or this device has no access to the computer it runs on.",
        "Nie można tu otworzyć tej strony. Mogła zostać zamknięta albo to urządzenie nie ma dostępu do komputera, na którym działa.") :
        t("This request no longer waits for you.", "Ta prośba już na Ciebie nie czeka."));
    }, Math.max(0, wanted.until - Date.now()));
    return () => clearTimeout(timer);
  }, [wanted, state]);

  // The person chose this exact page from the web's list of remote tabs. The thread can list it a moment after it opens.
  const [chosen, setChosen] = useState(null);
  useEffect(() => {
    if (state.showTab) setChosen({ key: keyOf({ remoteBrowser: state.showTab }), until: Date.now() + 8000 });
  }, [state.showTab]);
  useEffect(() => {
    if (!chosen || offline || state.loading) return;
    const tab = state.threadTabs?.find(tab => tab.kind === "preview" && tab.remoteBrowserState !== "expired" &&
      tab.tabId === tab.remoteBrowser?.tab && keyOf(tab) === chosen.key);
    if (tab) {
      setChosen(null);
      openTab(tab);
      return;
    }
    const timer = setTimeout(() => {
      setChosen(null);
      flash(t("This tab can’t be opened here. It may be closed.", "Nie można tu otworzyć tej karty. Mogła zostać zamknięta."));
    }, Math.max(0, chosen.until - Date.now()));
    return () => clearTimeout(timer);
  }, [chosen, state]);

  const drop = makeWorkspaceFileDropHandlers({
    setDragActive: active => setDrag(active && !readOnly && !offline),
    addFiles: files => composer.current?.add(files),
    addFolders: () => report(new Error(t("Choose individual files to attach.", "Wybierz pojedyncze pliki do załączenia."))),
  });
  function togglePanel() {
    if (panelOpen) return closePanel();
    const previous = lastPreview.current;
    const page = previous && state.threadTabs?.find(t => t.kind === "preview" && t.tabId === previous);
    openTab(page || null);
  }
  const fresh = state.platform === "web" && empty && !tet && !state.threadId && !recordKind && !state.loading && !readOnly;
  const scene = preview ? " previewing" : showWork ? " detailed" : "";
  return <div ref={container} className={"conversation" + scene + (isDocument ? " document" : "") + (empty ? " blank" : "") + (fresh ? " new-thread" : "")}
    onDragEnter={e => { if (!e.target.closest(".pro-panel, .request-stack, .helpers, .matter") && !container.current.querySelector("footer .answering")) drop.onDragEnter(e); }}
    onDragOver={e => {
      if (e.target.closest(".pro-panel, .helpers, .matter") || container.current.querySelector("footer .answering")) {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      } else drop.onDragOver(e);
    }} onDragLeave={drop.onDragLeave}
    onDropCapture={e => {
      if (e.dataTransfer.types.includes("Files")) {
        if (e.target.closest(".request-stack, .matter .answer-dock")) { setDrag(false); return; }
        e.stopPropagation();
        if (e.target.closest(".pro-panel, .helpers, .matter") || container.current.querySelector("footer .answering")) {
          e.preventDefault();
          setDrag(false);
          return;
        }
        drop.onDrop(e);
      }
    }}
    onKeyDownCapture={event => {
      if (event.shiftKey && (event.metaKey || event.ctrlKey) && !event.altKey && event.code === "KeyH" &&
          !event.nativeEvent.isComposing && !preview && !overlay) {
        const host = container.current.querySelector(".draft-host select:enabled");
        if (host) {
          event.preventDefault();
          host.focus();
          host.showPicker?.();
        }
      }
      // ProseMirror may consume Escape after a preview point focuses the draft.
      if (preview && event.target.closest("#draft:not([aria-controls])") && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        hidePreview();
      }
    }}
    onKeyDown={event => {
      if (helpersOpen && !overlay && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
        event.preventDefault();
        setShowHelpers(false);
        container.current.querySelector(".helpers-toggle")?.focus();
      }
      if (preview && !event.defaultPrevented && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        hidePreview();
      }
    }}>
    <Header state={state} links={links} composer={composer} focus={focusComposer} details={detailed} select={select} canDetail={canDetail} preview={preview}
      helpersOpen={helpersOpen} waiting={waiting} background={background}
      working={working - background.filter(m => m.state === "working").length}
      toggleHelpers={hasHelpers && (() => { if (overlay) closePanel(false); setShowHelpers(!helpersOpen); })}
      panel={panelOpen} togglePanel={canInspect ? togglePanel : null}
      toggle={preview ? hidePreview : visuals.length ? () => showPreview(fileKey((selected || visuals[0]).ref)) : null} />
    <div className={"conversation-body" + (overlay ? " overlay-panel" : "")}>
      <div className="main-thread" inert={!!overlay}>
        {hasHelpers && <Helpers key={state.accessRevision} visible={helpersOpen} target={typeof showHelpers === "string" ? showHelpers : null} helpers={helpers} waiting={waiting} working={working}
          state={state} links={links} openTab={openTab} />}
        <div className="workspace-area" inert={helpersOpen}>
          <div className="timeline" inert={!!preview} aria-hidden={!!preview}>
            <div className="scroll" ref={scroll} onScroll={scrolled} tabIndex={0} role="region"
              aria-label={isDocument ? t("Document", "Dokument") : tet ? t("Conversation with Tet", "Rozmowa z Tetem") : t("Thread", "Wątek")}>
              <div className="column">
                {state.hasOlder && <button className="older" disabled={offline}
                  onClick={e => run(e.currentTarget, () => request("older"))}>{t("Load earlier messages", "Pokaż wcześniejsze wiadomości")}</button>}
                <MessagesTimeline rows={rows} state={state} open={open} toggle={toggle} flags={flags} links={links}
                  team={canInspect ? openTeam : null} plan={state.workspace?.plan} signature={signature} focusId={state.focusId} news={news} />
                {empty && <div className="empty" role="status">{state.loading ? tet ? t("Loading conversation…", "Wczytywanie rozmowy…") : t("Loading thread…", "Wczytywanie wątku…") :
                  isDocument ? t("Empty document", "Pusty dokument") : readOnly ? t("No messages available.", "Brak dostępnych wiadomości.") :
                  tet ? t("What’s on your mind?", "O czym myślisz?") : t("Send a message to start the thread.", "Napisz wiadomość, żeby rozpocząć wątek.")}</div>}
                {updates && <div className="updates">
                  {!tet && <PartialJobs partial={state.jobsPartial} />}
                  <Record identity={JSON.stringify([state.jobs, state.notifications, offline])}
                    render={() => [...notifications({ notifications: remaining }), ...(tet ? [] : state.jobs || []).map(job => work(job, offline))]} />
                </div>}
              </div>
            </div>
            {!isDocument && <TimelineMinimap scroll={scroll} rows={rows} />}
            {!readOnly && <ReplySelection scroll={scroll} reply={links.reply} />}
            {nextReply ? <button className="latest new-helper-reply" aria-live="polite" onClick={jumpToReply}>
              <ArrowDown aria-hidden />{t("New helper reply", "Nowa odpowiedź pomocnika")}</button> :
              !latest && news?.below ? <button className="latest jump-new" onClick={jumpToNew}>
                <ArrowDown aria-hidden />{t("Jump to new", "Przejdź do nowych")}</button> :
              !latest && !isDocument && <Tool label={t("Jump to latest", "Do ostatniej wiadomości")} className="latest" icon={ArrowDown} action={() => bottom(true)} />}
          </div>
          {preview && <Preview file={selected} files={openable} change={showPreview} links={links} source={sourceOf(selected)} position={selection.position}
            marking={!!selection.marking && !readOnly && !offline} setMarking={marking => setSelection({ ...selection, marking })}
            close={hidePreview} point={selection.marker || point} mark={p => {
              showPreview(selection.key);
              composer.current?.mark(p);
            }} readOnly={readOnly || offline} />}
        </div>
        <footer className="column" inert={helpersOpen}>
          <Status state={state} focus={focusComposer} isDocument={isDocument} live={liveWork && !preview} />
          <ThreadStatus state={state} />
          <Queue key={"queue-" + state.accessRevision} messages={queue} unread={unread} state={state} composer={composer} />
          <Requests ref={requestList} key={state.accessRevision} state={state} composer={composer} preview={preview} links={links}
            visible={visible && !helpersOpen} showThread={() => {
              setAddress(null);
              if (preview) hidePreview();
              if (overlay) closePanel(false);
            }} />
          {state.guidance && <GuidanceRequests state={state} />}
          {!readOnly && recipient && <FollowUp key={recipient.id} helper={recipient} state={state} drafts={drafts}
            close={() => {
              setAddress(value => value === address ? null : value);
              requestAnimationFrame(focusComposer);
            }} />}
          {!readOnly && <Composer ref={composer} state={state} pro={showWork} history={messages} sent={bottom} onPoint={setPoint} jump={links.jump}
            preview={ref => showPreview(fileKey(ref))} />}
        </footer>
      </div>
      {panelOpen && !preview && <Panel key={state.accessRevision} state={state} active={visible}
        tab={tab} open={openTab} files={state.readRevision ? files : []} links={links}
        original={original && (() => { closePanel(false); links.openFile(original, false, tab.position); })}
        remove={tab => setFiles(items => items.filter(item => item !== tab))}
        pin={() => setFiles(items => openFileTab(items, tab, true))}
        full={full} maximize={() => setFull(!full)} close={closePanel}
        comment={comment} note={note} />}
    </div>
    {drag && <div className="drop-target" role="status"><span>{t("Drop files to attach", "Upuść pliki, aby je dołączyć")}</span></div>}
  </div>;
}

function ConversationView({ state, ref, page }) {
  const quiet = useGrace(!!state.loading);
  const dropped = !!(state.offline || state.away || state.reconnecting);
  const lost = !useGrace(dropped, 3000, state.nativeTabs) && dropped;
  if (quiet || lost) state = { ...state, quiet, lost };
  return state.nativeTabs === true && state.threadTab ?
    <NativeThreadTab state={state} ref={page} /> : <Conversation state={state} ref={ref} />;
}

export function conversation(main) {
  const root = createRoot(main);
  const ref = createRef(), page = createRef();
  let previous, pending, frame;
  function render() {
    const state = pending;
    pending = frame = undefined;
    previous = state;
    root.render(<ConversationView state={state} ref={ref} page={page} />);
  }
  function flush() {
    if (!pending) return;
    cancelAnimationFrame(frame);
    flushSync(render);
  }
  // Frames wait while the tab is hidden. Catch up before the view learns that the person is back.
  document.addEventListener("visibilitychange", flush);
  return {
    update(state) {
      pending = state;
      const first = previous?.messages[0];
      const prepend = first && state.messages.length > previous.messages.length &&
        rowKey(first) !== rowKey(state.messages[0]) && state.messages.some(m => rowKey(m) === rowKey(first));
      if (prepend) ref.current?.capture();
      if (!previous || prepend || state.focusId || state.requests.length || previous.requests.length ||
          (previous.messages.at(-1)?.streaming && !state.messages.at(-1)?.streaming) ||
          ["threadId", "accessRevision", "readRevision", "readOnly", "loading", "offline", "away", "reconnecting", "waiting", "running", "steerRunId", "error"]
            .some(key => previous[key] !== state[key])) return flush();
      frame ??= requestAnimationFrame(render);
    },
    draft(next) { flush(); flushSync(() => ref.current?.draft(next)); },
    comment({ path, line, pick }) { flush(); flushSync(() => ref.current?.comment?.(path, line, pick)); },
    follow(help) { flush(); flushSync(() => page.current?.follow(help)); },
    followRequest(id, show) { flush(); flushSync(() => ref.current?.followRequest(id, show)); },
    flushDraft() { ref.current?.flushDraft(); },
    draftStatus() { flush(); return ref.current?.draftStatus(); },
    focus() { flush(); ref.current?.focus(); },
    currentDraft() { return ref.current?.currentDraft(); },
    dispose() {
      document.removeEventListener("visibilitychange", flush);
      cancelAnimationFrame(frame);
      root.unmount();
    },
  };
}
