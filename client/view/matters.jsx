// SPDX-License-Identifier: MPL-2.0
import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, ChevronUp, Ellipsis, Globe, MessageSquareMore, MessagesSquare, Plus, Reply, Square, X } from "lucide-react";
import { CollapsibleUserMessageBody } from "../t3/TimelineUserMessageRow.jsx";
import { TimelineRowTimestamp } from "../t3/TimelineRowParts.jsx";
import { Markdown } from "./markdown.jsx";
import { linkedFile } from "./file-links.js";
import { useMessageFold } from "./message-fold.jsx";
import { Attachment, InlinePage } from "./artifacts.jsx";
import { ComposerPendingApprovalActions } from "../t3/ComposerPendingApprovalActions.jsx";
import { needsReply } from "./details.js";
import { CopyText, PartialJobs, Record, Tool } from "./controls.jsx";
import { addToChatsLabel, work } from "./actions.js";
import { followPage, pageTab, showPage } from "./page-request.js";
import { pageBackText, pageLost } from "./integration.js";
import { pageLostText, Pending, stillWaits, usePageBack } from "./requests.jsx";
import { flash, report as showError, request, run, t } from "./ui.js";

const changed = "Sprawa się zmieniła. Spróbuj jeszcze raz.";
const cardErrors = new Map([
  ["This matter changed.", changed],
  ["Work changed.", changed],
  ["This conversation changed.", "Wątek się zmienił. Spróbuj jeszcze raz."],
  ["Matter unavailable.", "Ta sprawa jest niedostępna."],
  ["Open the matter’s Space first.", "Najpierw otwórz Space tej sprawy."],
  ["Nothing is running in this matter.", "Pomocnik już nie pracuje nad tą sprawą."],
  ["Stop already requested.", "Prośba o zatrzymanie już została wysłana."],
  ["This approval changed.", "Prośba o zgodę się zmieniła. Sprawdź ją ponownie."],
  ["This job request changed.", "Prośba pomocnika się zmieniła. Sprawdź ją ponownie."],
  ["This matter was stopped. Start a new matter.", "Praca została zatrzymana. Zacznij nową sprawę."],
  ["The helper is not waiting for an answer.", "Pomocnik już nie czeka na odpowiedź."],
  ["Write a message.", "Napisz wiadomość."],
  ["Update the work host to run matters.", "Zaktualizuj aplikację na komputerze pomocnika."],
  ["A waiting question takes a text answer. Send the files in your next write.",
    "Odpowiedz tekstem. Pliki wyślij w następnej wiadomości."],
]);

async function cardAction(action) {
  try {
    return await action();
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new Error(t(error.message, cardErrors.get(error.message) ?? "Nie udało się. Spróbuj jeszcze raz."), { cause: error });
  }
}

const labels = {
  idle: t("Idle", "Bezczynny"), working: t("Working", "W toku"), done: t("Finished", "Zakończone"),
  failed: t("Failed", "Nieudane"), cancelled: t("Stopped", "Zatrzymane"),
};
const waiting = t("Waiting for you", "Czeka na Ciebie");
const preparing = t("Tet is preparing a reply", "Tet przygotowuje odpowiedź");
function progress(matter) {
  if (matter.stopping && matter.state === "working") return t("Stopping…", "Zatrzymywanie…");
  if (needsReply(matter)) return waiting;
  if (matter.replyPending) return preparing;
  if (matter.missingReport) return t("No answer", "Brak odpowiedzi");
  return labels[matter.state];
}
// Every client colours these the same: waiting orange, working blue, done green, failed red.
function tone(matter) {
  if (needsReply(matter)) return "waiting";
  if (matter.replyPending) return "working";
  return matter.missingReport ? "failed" : matter.state;
}
const replyEditor = reply => ({ id: "reply", reply, questions: [{ id: "text", question: reply, options: [] }] });
// The page a helper needs help with, among the tabs of its own thread.
const matterPages = ({ thread }, tabs) => tabs?.filter(t => t.job?.threadId === thread.threadId && t.job.environmentId === thread.environmentId);
export function followMatter({ thread, request }, tabs, open) {
  const pages = matterPages({ thread }, tabs), instruction = request.questions.find(q => q.header === "Takeover")?.question;
  if (!request.page) return showPage(pages[0], instruction, open);
  // Tet's card has an ID of its own. Browser and the helper's Seszat know the question by theirs.
  return followPage(request.page, instruction, { tabs: pages, open, request: request.requestId, key: request.requestId ?? request.id });
}

const helperEditor = replyEditor(t("Reply to the helper…", "Odpowiedz pomocnikowi…"));
const agentEditor = replyEditor(t("Reply to the agent…", "Odpowiedz agentowi…"));

function sendMatter(state, matter, params) {
  return cardAction(() => request("respond", { matterId: matter.id, threadId: state.threadId, runId: matter.runId,
    requestId: matter.request?.id, commandId: crypto.randomUUID(), ...params }));
}

function ThreadMenu({ state, helper, open }) {
  const menu = useRef(null);
  const label = t("Thread options", "Opcje wątku");
  return <details className="thread-options" ref={menu}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false; }}
    onKeyDown={e => {
      if (e.key === "Escape") {
        e.preventDefault();
        menu.current.open = false;
        menu.current.firstChild.focus();
      }
    }}>
    <summary title={label} aria-label={label}><Ellipsis /></summary>
    <div onClick={() => { menu.current.open = false; }}>
      <button onClick={open}><MessagesSquare />{t("Full thread", "Cały wątek")}</button>
      {!state.readOnly && !helper.adopted && <button disabled={state.offline || state.loading}
        onClick={e => run(e.currentTarget, () => sendMatter(state, helper, { addToChats: true }))}>
        <Plus />{addToChatsLabel}</button>}
    </div>
  </details>;
}

function ResultFiles({ files, links }) {
  return files?.map(file => file.publishedHeight && !file.missing ?
    <InlinePage key={file.id} file={file} links={links} /> :
    <div className="media row wrap" key={file.id}><Attachment file={file} links={links} /></div>);
}

function ResultText({ reply, links, thread }) {
  const source = { ...thread, messageId: reply.id };
  const local = { ...links, environmentId: thread.environmentId, askFile: null,
    findFile: (ref, path) => linkedFile([{ ref: source, files: reply.files }], ref, path) };
  return <div dir="auto">
    {reply.text && <Markdown text={reply.text} links={local} source={source} />}
    {reply.question && <Markdown text={reply.question} links={local} source={source} />}
  </div>;
}

function FollowUpResult({ reply, links, thread }) {
  const fold = useMessageFold(reply.text, links);
  return <div className="followup" data-result={reply.id}>
    <span className="reply-icon"><MessageSquareMore aria-hidden /></span>
    {fold.body(<ResultText reply={reply} links={links} thread={thread} />)}
    <ResultFiles files={reply.files} links={links} />
  </div>;
}

function CheckDetails({ check, links }) {
  return <div className="check-details stack">
    {check.brief && <div>
      <div className="row"><strong>{t("Tet to helper", "Tet do pomocnika")}</strong>
        <TimelineRowTimestamp createdAt={check.startedAt} /></div>
      <p dir="auto">{check.brief}</p>
    </div>}
    {(check.summary || check.files?.length > 0) && <div>
      <strong>{t("Helper to Tet", "Pomocnik do Teta")}</strong>
      {check.summary && <p dir="auto">{check.summary}</p>}
      {check.files?.length > 0 && <div className="media row wrap">
        {check.files.map(file => <Attachment key={file.id} file={file} links={links} />)}
      </div>}
    </div>}
    <div className="row wrap">
      {(check.canStop || needsReply(check)) && <button className="accent" onClick={() => links.showHelper(check.id)}>
        {needsReply(check) ? t("Review request", "Zobacz prośbę") : t("View current status", "Zobacz, co się dzieje")}</button>}
      <button disabled={links.offline} onClick={e => run(e.currentTarget, () => links.openThread(check.thread))}>
        {t("Full thread", "Cały wątek")}<ArrowUpRight aria-hidden /></button>
    </div>
  </div>;
}

export function Consultation({ check, links }) {
  const [expanded, setExpanded] = useState(false);
  const done = check.state === "done" && !check.replyPending && !check.missingReport;
  const checking = check.state === "working" && !check.stopping;
  const label = done ? t("How I checked", "Jak to sprawdziłem") :
    checking ? t("Checking with a helper", "Sprawdzam z pomocnikiem") : progress(check);
  return <article className="consultation">
    <button aria-expanded={expanded} title={check.title}
      onClick={e => links.resizeMessage(e.currentTarget, () => setExpanded(!expanded))}>
      {done ? <Check aria-hidden /> : <span className="check-dot" aria-hidden />}
      <span role="status">{label}{!done && <> · <bdi>{check.title}</bdi></>}</span><ChevronDown aria-hidden />
    </button>
    {expanded && <CheckDetails check={check} links={links} />}
  </article>;
}

const plural = new Intl.PluralRules("pl");

export function BackgroundChecks({ checks, links }) {
  const id = useId();
  const count = checks.length;
  const label = count === 1 ? t("In the background", "W tle") + " · " + checks[0].title :
    count + t(" in the background", plural.select(count) === "few" ? " sprawy w tle" : " spraw w tle");
  return <>
    <button className="background-checks" popoverTarget={id} title={label}>
      <span className="check-dot" aria-hidden /><span className="truncate">{label}</span><ChevronDown aria-hidden />
    </button>
    <section className="checks-popover" popover="auto" id={id} aria-label={label}
      onClick={e => { if (e.target.closest("button")) e.currentTarget.hidePopover(); }}>
      {checks.map(check => <details key={check.id} open={count === 1}>
        <summary><bdi>{check.title}</bdi><small>{progress(check)}</small></summary>
        <CheckDetails check={check} links={links} />
      </details>)}
    </section>
  </>;
}

export function HelperReply({ row, links, state }) {
  const { helper, reply, followups } = row;
  const { thread, title, action, added } = helper;
  const fold = useMessageFold(reply.text, links);
  const [hiddenThrough, setHiddenThrough] = useState(null);
  const last = followups.at(-1);
  const expanded = last && hiddenThrough !== last.id;
  const open = e => run(e.currentTarget, () => links.openThread(thread));
  const status = helper.state && action !== "reply" && progress(helper);
  return <article className="helper-reply" tabIndex={-1} data-message={row.id} aria-label={title}>
    <div className="reply-header row">
      <span className="reply-icon"><MessageSquareMore aria-hidden /></span>
      <button className="thread-link" title={title} disabled={links.offline} onClick={open}>
        <bdi>{title}</bdi><ArrowUpRight aria-hidden />
      </button>
      {status ? <button className="helper-progress" data-state={tone(helper)} onClick={() => links.showHelper(helper.id)}>
        <span role="status">{status}</span><ChevronDown aria-hidden /></button> :
        <TimelineRowTimestamp createdAt={reply.at} />}
      {!added && fold.close}
      {!added && <ThreadMenu state={state} helper={helper} open={open} />}
    </div>
    {!added && row.latestAt != null && <>
      {fold.body(<ResultText reply={reply} links={links} thread={thread} />)}
      <ResultFiles files={reply.files} links={links} />
      {last && <div className="followups" hidden={!expanded}>
        {followups.map(m => m.own ? <div key={m.id} className="user">
          <div className="body" dir="auto"><CollapsibleUserMessageBody focus={false}>
            <Markdown text={m.text} user />
          </CollapsibleUserMessageBody>{m.files?.length > 0 && <small>{m.files.join(", ")}</small>}</div>
        </div> : <FollowUpResult key={m.id} reply={m} links={links} thread={thread} />)}
      </div>}
      <div className="row helper-actions">
        {action === "reply" && !state.readOnly && <button className="ask" disabled={links.offline || state.loading}
          onClick={() => { setHiddenThrough(null); links.askHelper(helper); }}>
          <Reply aria-hidden />{t("Follow up", "Dopytaj")}</button>}
        {action === "activity" && !status && <button onClick={() => links.showHelper(helper.id)}>
          {t("View current status", "Zobacz, co się dzieje")}</button>}
        {last && <button aria-expanded={!!expanded}
          onClick={e => links.resizeMessage(e.currentTarget, () => setHiddenThrough(expanded ? last.id : null))}>
          {expanded ? <><ChevronUp />{t("Collapse thread", "Zwiń wątek")}</> :
            <><ChevronDown />{t("Messages", "Wiadomości")} · {followups.length}</>}
        </button>}
        {reply.text && <CopyText text={[reply.text, reply.question].filter(Boolean).join("\n\n")} />}
      </div>
    </>}
  </article>;
}

// Keep the Tet editor mounted. Follow-ups have their own drafts, including local File objects.
export function FollowUp({ helper, state, drafts, close }) {
  const current = state.matters?.find(m => m.id === helper.id);
  const stale = !current || current.added || current.runId !== helper.runId || current.request || current.stopping ||
    current.state !== "done";
  const item = { ...replyEditor(t("Write a message…", "Napisz wiadomość…")), id: helper.id, addressed: true };
  return <div className="followup-editor answering" onKeyDown={e => {
    if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); close(); }
  }}>
    <div className="row"><Reply /><bdi className="grow truncate">{helper.title}</bdi>
      <Tool icon={X} label={t("Back to Tet", "Wróć do Teta")} action={close} /></div>
    {stale && <small role="alert">{t("The thread changed. Reopen it before sending.",
      "Wątek się zmienił. Sprawdź go przed wysłaniem.")}</small>}
    <Pending item={item} state={state} expanded answers={drafts} visible={!stale}
      sendLabel={t("Send", "Wyślij") + " · " + helper.title} onReply={async ({ answers, files }) => {
        const text = answerText(item, answers) || files.map(f => f.name).join(", ");
        const receipt = await sendMatter(state, helper, { text, files });
        if (receipt?.pending) flash(t("Delivery unconfirmed. Check the thread before sending again.",
          "Brak potwierdzenia. Przed ponowną wysyłką sprawdź wątek."));
        close();
      }} />
  </div>;
}

export function Helpers({ helpers, waiting, working, state, links, openTab, visible, target }) {
  const [selected, select] = useState();
  const [filter, setFilter] = useState(null);
  const jobs = state.libraryAvailable ? state.jobs ?? [] : [];
  const filtered = filter === "waiting" && waiting > 0 || filter === "working" && working > 0;
  const shownJobs = !filtered ? jobs : filter === "working" ? jobs.filter(job => job.running) : [];
  const list = useRef(null);
  // Opening a reply goes straight to its thread's current request, never a stale question.
  useLayoutEffect(() => {
    if (!visible) return;
    setFilter(null);
    select(target);
    list.current.scrollTop = 0;
  }, [visible, target]);
  useLayoutEffect(() => {
    if (visible && target && selected === target) {
      const heading = list.current.querySelector(".matter-heading[aria-expanded=true]");
      const input = heading?.parentElement.querySelector(".answer-dock textarea:enabled");
      const focus = heading?.parentElement.dataset.state === "done" && input ? input : heading;
      focus?.focus({ preventScroll: true });
      heading?.scrollIntoView({ block: "start" });
    }
  }, [visible, target, selected]);
  return <section ref={list} className="helpers scroll" hidden={!visible} aria-label={t("Helpers", "Pomocnicy")}>
    <div className="column">
      <div className="row wrap">
        <h2 className="grow">{t("Helpers", "Pomocnicy")}</h2>
        {working > 0 && <button className="accent" aria-pressed={filter === "working"}
          onClick={() => setFilter(filter === "working" ? null : "working")}>{t("Working", "W toku")} · {working}</button>}
        {waiting > 0 && <button className="waiting" aria-pressed={filter === "waiting"}
          onClick={() => setFilter(filter === "waiting" ? null : "waiting")}>{t("Waiting for you", "Czekają na Ciebie")} · {waiting}</button>}
      </div>
      <PartialJobs partial={state.libraryAvailable && state.jobsPartial} />
      {shownJobs.length > 0 && <Record identity={JSON.stringify([shownJobs, state.offline])}
        render={() => shownJobs.map(job => work(job, state.offline))} />}
      <div className="helper-list">{helpers.map(matter =>
        <MatterCard key={matter.id} matter={matter} state={state} links={links} openTab={openTab}
          hidden={filtered && (filter === "waiting" ? !needsReply(matter) : matter.state !== "working")} expanded={selected === matter.id}
          toggle={() => select(selected === matter.id ? null : matter.id)} />)}
      </div>
    </div>
  </section>;
}

function answerText(item, answers) {
  return item.questions.filter(q => answers[q.id] !== undefined).map(q => {
    const value = answers[q.id];
    const parts = Array.isArray(value) ? value : [value];
    return parts.map(v => v && (q.options.find(o => o.value === v)?.label ?? v)).join(", ");
  }).join("\n");
}

function MatterCard({ matter, state, links, openTab, hidden, expanded, toggle }) {
  const { title, thread, report, request: pending, log, canStop, spaceId } = matter;
  const status = matter.state;
  const [drafts] = useState(() => new Map());
  const [sending, setSending] = useState(false);
  const back = usePageBack(pending, pending?.requestId);
  const disabled = sending || state.offline || state.readOnly || state.loading;
  const label = progress(matter);
  const finished = ["done", "cancelled", "failed"].includes(status);
  async function send(params) {
    if (disabled) throw new DOMException("Unavailable", "AbortError");
    setSending(true);
    try {
      return await sendMatter(state, matter, params);
    } finally { setSending(false); }
  }
  const stop = canStop && <button disabled={disabled} onClick={e => run(e.currentTarget, () => send({ stop: true }))}>
    <Square aria-hidden />Stop</button>;
  if (!thread) return <article hidden={hidden} className="matter row wrap">
    <strong className="grow">{label}</strong>{stop}
    <button className="accent" onClick={e => run(e.currentTarget, () => cardAction(() => request("openSpace", { spaceId })))}>
      {t("Open", "Otwórz")}</button>
  </article>;
  const pages = matterPages(matter, state.threadTabs);
  const lost = !!pending && pageLost(pending);
  const tab = pending?.page ? pageTab(pending.page, pages) : lost ? undefined : pages?.[0];
  // An older question or an older home: Browser can't tell the helper that the page is back.
  const confirms = !!pending && !pending.requestId;
  const takeover = pending?.questions?.find(q => q.header === "Takeover")?.question;
  const { adopted } = matter;
  const editor = adopted ? agentEditor : helperEditor;
  const lastReply = log.findLast(line => !line.tet);
  const problem = log.some(line => line.status === "returned");
  const unconfirmed = log.some(line => line.status === "unconfirmed");
  const question = status === "question" && pending?.kind === "question" ? pending : editor;
  const liveQuestion = pending?.kind === "question" && !pending.dismissible;
  return <article hidden={hidden} className="matter stack" data-state={tone(matter)}>
    <button className="matter-heading row" aria-expanded={expanded} onClick={toggle}>
      <span className="grow"><strong dir="auto">{title}</strong>
        {adopted && <small><bdi>{adopted.agent}</bdi> {t("on", "na")} <bdi>{adopted.host}</bdi></small>}
        {problem && <small className="warning">{t("Message not delivered", "Wiadomość nie dotarła")}</small>}
        {unconfirmed && <small>{t("Delivery unconfirmed", "Brak potwierdzenia dostarczenia")}</small>}
      </span>
      <span role="status">{label}</span><ChevronDown />
    </button>
    {expanded && <div className="stack">
      {matter.stopping && !finished ? <p>{t("Stopping…", "Zatrzymywanie…")}</p> :
        status === "working" && <p>{t("Preparing the result…", "Przygotowuje wynik…")}</p>}
      {matter.missingReport && <p className="warning" role="status">{t("The helper finished without an answer. See the thread for details.",
        "Pomocnik skończył bez odpowiedzi. Szczegóły są w wątku.")}</p>}
      {report?.summary && <div><small>{t("Helper’s answer", "Odpowiedź pomocnika")}</small>
        <CollapsibleUserMessageBody focus={false}><p dir="auto">{report.summary}</p></CollapsibleUserMessageBody>
      </div>}
      {matter.files?.length > 0 && <div className="media row wrap">
        {matter.files.map(file => <Attachment key={file.id} file={file} links={links} />)}
      </div>}
      {status === "question" && !pending && report?.question && <p dir="auto">{report.question}</p>}
      {status === "approval" && pending && <ComposerPendingApprovalActions t={t} disabled={disabled}
        approval={{ ...pending, supportsFeedback: false, options: pending.options.map(o => ({ ...o,
          label: o.decision === "accept" ? t("Yes", "Tak") : t("No", "Nie") })) }}
        onRespondToApproval={({ decision }) => send({ decision }).catch(showError)} />}
      {status === "takeover" && pending && <>
        <p dir="auto">{takeover}</p>
        {pending.page && <small><bdi>{pending.page.origin}</bdi></small>}
        {back && <small role="status">{stillWaits}</small>}
        {lost ? <small>{pageLostText}</small> : back ? <div className="row wrap">
          <button className="primary" disabled={disabled}
            onClick={e => run(e.currentTarget, () => send({ text: pageBackText(t) }))}>{pageBackText(t)}</button>
        </div> : <div className="row wrap">
          <button className="primary" disabled={!tab || disabled}
            onClick={e => run(e.currentTarget, () => followMatter(matter, state.threadTabs, openTab))}>
            <Globe />{t("Take over page", "Przejmij stronę")}</button>
          {!tab && <small>{t("Page unavailable", "Strona niedostępna")}</small>}
          {tab && confirms && <button className="secondary" disabled={disabled}
            onClick={e => run(e.currentTarget, () => send({ text: t("The page is yours again.", "Oddaję stronę.") }))}>
            {adopted ? t("Hand back to agent", "Oddaj agentowi") : t("Hand back to helper", "Oddaj pomocnikowi")}</button>}
        </div>}
        {tab && confirms && <small>{t("When you’re done, choose Hand back on the page, then confirm it here.",
          "Gdy skończysz, wybierz na stronie „Oddaj stronę”, a potem potwierdź to tutaj.")}</small>}
      </>}
      {(!matter.added || needsReply(matter)) && !matter.stopping && status !== "cancelled" && <Pending key={question.id} expanded item={question}
        sendLabel={adopted ? t("Send to agent", "Wyślij do agenta") : t("Send to helper", "Wyślij do pomocnika")}
        answers={drafts} state={state} links={links}
        visible={!disabled} textOnly={liveQuestion} onReply={({ answers, files }) => {
          const text = answerText(question, answers) || files.map(f => f.name).join(", ");
          return send({ text, files, ...(question !== editor && { answers }) });
        }} />}
      {lastReply && <small className="last-reply" role="status">
        <strong>{t("You", "Ty")}</strong> · {lastReply.status === "delivered"
          ? t("Delivered", "Dostarczono") : lastReply.status === "returned"
            ? t("Not delivered", "Nie dostarczono") : t("Awaiting confirmation", "Brak potwierdzenia")}
        <bdi className="truncate">{lastReply.text}</bdi>
      </small>}
      {log.length > 0 && <details className="matter-log">
        <summary>{t("Sent from Tet’s conversation", "Wysłane z rozmowy z Tetem")} · {log.length}</summary>
        {log.map((line, index) => <div key={index}>
          <strong>{line.tet ? "Tet" : t("You", "Ty")}</strong>
          <bdi>{line.text}</bdi>{line.files && " · " + line.files.join(", ")}
          {line.status === "unconfirmed" && <small role="status">{t("Waiting for confirmation…", "Czekam na potwierdzenie…")}</small>}
          {line.status === "returned" && <div className="row">
            <small className="warning" role="status">{t("Message not delivered. You can copy it.",
              "Wiadomość nie dotarła. Możesz ją skopiować.")}</small>
            <CopyText text={line.text} />
          </div>}
        </div>)}
      </details>}
      <div className="matter-actions row wrap">
        <button className="accent" disabled={state.offline}
          onClick={e => run(e.currentTarget, () => cardAction(() => links.openThread(thread)))}>{t("Full thread", "Cały wątek")}</button>
        {!adopted && !matter.added && <button disabled={disabled}
          onClick={e => run(e.currentTarget, () => send({ addToChats: true }))}>{addToChatsLabel}</button>}
        {matter.canDismiss && <button disabled={disabled}
          onClick={e => run(e.currentTarget, () => send({ dismiss: true }))}><X aria-hidden />{t("Dismiss question", "Odrzuć pytanie")}</button>}
        {stop}
      </div>
    </div>}
  </article>;
}
