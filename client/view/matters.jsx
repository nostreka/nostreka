// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronDown, Globe, Reply, Square } from "lucide-react";
import { CollapsibleUserMessageBody } from "../t3/TimelineUserMessageRow.jsx";
import { TimelineRowTimestamp } from "../t3/TimelineRowParts.jsx";
import { Attachment } from "./artifacts.jsx";
import { ComposerPendingApprovalActions } from "../t3/ComposerPendingApprovalActions.jsx";
import { needsReply } from "./details.js";
import { CopyText, Record } from "./controls.jsx";
import { work } from "./actions.js";
import { Pending } from "./requests.jsx";
import { report as showError, request, run, t } from "./ui.js";

const changed = "Sprawa się zmieniła. Spróbuj jeszcze raz.";
const cardErrors = new Map([
  ["This matter changed.", changed],
  ["Work changed.", changed],
  ["This conversation changed.", "Rozmowa się zmieniła. Spróbuj jeszcze raz."],
  ["Matter unavailable.", "Ta sprawa jest niedostępna."],
  ["Open the matter’s Space first.", "Najpierw otwórz przestrzeń tej sprawy."],
  ["Nothing is running in this matter.", "Pomocnik już nie pracuje nad tą sprawą."],
  ["Stop already requested.", "Prośba o zatrzymanie już została wysłana."],
  ["This approval changed.", "Prośba o zgodę się zmieniła. Sprawdź ją ponownie."],
  ["This job request changed.", "Prośba pomocnika się zmieniła. Sprawdź ją ponownie."],
  ["This matter was stopped. Start a new matter.", "Praca została przerwana. Zacznij nową sprawę."],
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
  idle: t("Idle", "Bezczynny"), working: t("Working", "Pracuje"), done: t("Done", "Gotowe"),
  failed: t("Failed", "Nie udało się"), cancelled: t("Interrupted", "Przerwane"),
};
const waiting = t("Waiting for you", "Czeka na Ciebie");
const replyEditor = reply => ({ id: "reply", reply, questions: [{ id: "text", question: reply, options: [] }] });
const helperEditor = replyEditor(t("Reply to the helper…", "Odpowiedz pomocnikowi…"));
const agentEditor = replyEditor(t("Reply to the agent…", "Odpowiedz agentowi…"));

export function HelperReply({ helper, reply, links }) {
  return <article className="assistant helper-reply" tabIndex={-1} data-message={reply.id}>
    <div className="row">
      <strong>{t("Helper → you", "Pomocnik → Ty")}</strong>
      <button className="grow" title={helper.title} disabled={links.offline}
        onClick={e => run(e.currentTarget, () => links.openThread(helper.thread))}>
        <bdi className="truncate">{helper.title}</bdi><ArrowUpRight aria-hidden />
      </button>
      <TimelineRowTimestamp createdAt={reply.at} />
    </div>
    {reply.text && <CollapsibleUserMessageBody focus={false}>
      <div dir="auto" className="helper-text">{reply.text}</div>
    </CollapsibleUserMessageBody>}
    {reply.question && <div dir="auto" className="helper-text">{reply.question}</div>}
    {reply.files?.length > 0 && <div className="media row wrap">
      {reply.files.map(file => <Attachment key={file.id} file={file} links={links} />)}
    </div>}
    <div className="row helper-actions">
      {helper.action !== "thread" && <button className="accent" disabled={links.offline}
        onClick={() => links.showHelper(helper.id)}>
        {helper.action === "reply" ? <><Reply aria-hidden />{t("Reply to helper", "Odpowiedz pomocnikowi")}</>
          : t("View current status", "Zobacz, co się dzieje")}</button>}
      {helper.action === "thread" && <button className="accent" disabled={links.offline}
        onClick={e => run(e.currentTarget, () => links.openThread(helper.thread))}>
        <ArrowUpRight aria-hidden />{t("Open conversation", "Zobacz rozmowę")}</button>}
      {reply.text && <CopyText text={[reply.text, reply.question].filter(Boolean).join("\n\n")} />}
    </div>
  </article>;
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
          onClick={() => setFilter(filter === "working" ? null : "working")}>{t("In progress", "W toku")} · {working}</button>}
        {waiting > 0 && <button className="accent" aria-pressed={filter === "waiting"}
          onClick={() => setFilter(filter === "waiting" ? null : "waiting")}>{t("Waiting for you", "Czekają na Ciebie")} · {waiting}</button>}
      </div>
      {state.libraryAvailable && state.jobsPartial && <small className="warning" role="status">{t("Some computers couldn’t report their jobs.",
        "Nie udało się pobrać zadań ze wszystkich komputerów.")}</small>}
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
  const { id, title, thread, report, request: pending, log, canStop, runId, spaceId } = matter;
  const status = matter.state;
  const [drafts] = useState(() => new Map());
  const [sending, setSending] = useState(false);
  const disabled = sending || state.offline || state.readOnly || state.loading;
  const label = labels[status] ?? waiting;
  const finished = ["done", "cancelled", "failed"].includes(status);
  async function send(params) {
    if (disabled) throw new DOMException("Unavailable", "AbortError");
    setSending(true);
    try {
      return await cardAction(() => request("respond", { matterId: id, threadId: state.threadId, runId,
        requestId: pending?.id, commandId: crypto.randomUUID(), ...params }));
    } finally { setSending(false); }
  }
  const stop = canStop && <button disabled={disabled} onClick={e => run(e.currentTarget, () => send({ stop: true }))}>
    <Square aria-hidden />Stop</button>;
  if (!thread) return <article hidden={hidden} className="matter row wrap">
    <strong className="grow">{label}</strong>{stop}
    <button className="accent" onClick={e => run(e.currentTarget, () => cardAction(() => request("openSpace", { spaceId })))}>
      {t("Open", "Otwórz")}</button>
  </article>;
  const tab = state.threadTabs?.find(t => t.job?.threadId === thread.threadId && t.job.environmentId === thread.environmentId);
  const { adopted } = matter;
  const editor = adopted ? agentEditor : helperEditor;
  const lastReply = log.findLast(line => !line.tet);
  const problem = log.some(line => line.status === "returned");
  const unconfirmed = log.some(line => line.status === "unconfirmed");
  const recipient = adopted ? "agent" : t("helper", "pomocnik");
  const question = status === "question" && pending?.kind === "question" ? pending : editor;
  const liveQuestion = pending?.kind === "question" && !pending.dismissible;
  return <article hidden={hidden} className="matter stack" data-state={status}>
    <button className="matter-heading row" aria-expanded={expanded} onClick={toggle}>
      <span className="grow"><strong dir="auto">{title}</strong>
        <small>{matter.driver === "person" ? t("You lead", "Ty prowadzisz") : t("Tet leads", "Prowadzi Tet")}
          {adopted && <> · <bdi>{adopted.agent}</bdi> {t("on", "na")} <bdi>{adopted.host}</bdi></>}
          {problem && <span className="warning"> · {t("Message not delivered", "Wiadomość nie dotarła")}</span>}
          {unconfirmed && <> · {t("Delivery unconfirmed", "Brak potwierdzenia dostarczenia")}</>}</small>
      </span>
      <span role="status">{label}</span><ChevronDown />
    </button>
    {expanded && <div className="stack">
      {needsReply(matter) && <strong>{adopted ? t("Agent → you", "Agent → Ty") : t("Helper → you", "Pomocnik → Ty")}</strong>}
      {matter.stopping && !finished ? <p>{t("Stopping…", "Zatrzymywanie…")}</p> :
        status === "working" && <p>{t("Preparing the result…", "Przygotowuje wynik…")}</p>}
      {matter.missingReport && <p className="warning" role="status">{t("The helper did not provide the required report. Check the result in the thread.",
        "Pomocnik nie przekazał wymaganego raportu. Sprawdź wynik w wątku.")}</p>}
      {report?.summary && <div><small>{t("Helper’s report", "Raport pomocnika")}</small>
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
        <p dir="auto">{pending.questions.find(q => q.header === "Takeover")?.question}</p>
        <div className="row wrap">
          <button className="primary" disabled={!tab || disabled} onClick={() => openTab(tab, { beside: true })}>
            <Globe />{t("Take over page", "Przejmij stronę")}</button>
          {!tab && <small>{t("Page unavailable", "Strona niedostępna")}</small>}
          {tab && <button className="secondary" disabled={disabled}
            onClick={e => run(e.currentTarget, () => send({ text: t("The page is yours again.", "Oddaję stronę.") }))}>
            {adopted ? t("Hand back to agent", "Oddaj agentowi") : t("Hand back to helper", "Oddaj pomocnikowi")}</button>}
        </div>
        {tab && <small>{t("Release control on the page first, then hand it back here.",
          "Najpierw oddaj sterowanie na stronie, potem wróć tutaj i przekaż ją z powrotem.")}</small>}
      </>}
      {!matter.stopping && status !== "cancelled" && <Pending key={question.id} expanded item={question}
        sendLabel={adopted ? t("Send to agent", "Wyślij do agenta") : t("Send to helper", "Wyślij do pomocnika")}
        answers={drafts} state={state} links={links}
        visible={!disabled} textOnly={liveQuestion} onReply={({ answers, files }) => {
          const text = answerText(question, answers) || files.map(f => f.name).join(", ");
          return send({ text, files, ...(question !== editor && { answers }) });
        }} />}
      {matter.driver !== "person" && !matter.stopping && status !== "cancelled" &&
        <small>{t("Your reply goes to the helper. Tet keeps leading.", "Odpowiedź trafi do pomocnika. Dalej prowadzi Tet.")}</small>}
      {lastReply && <small className="last-reply" role="status">
        <strong>{t("You", "Ty")} → {recipient}</strong> · {lastReply.status === "delivered"
          ? t("Delivered", "Dostarczono") : lastReply.status === "returned"
            ? t("Not delivered", "Nie dostarczono") : t("Awaiting confirmation", "Brak potwierdzenia")}
        <bdi className="truncate">{lastReply.text}</bdi>
      </small>}
      {log.length > 0 && <details className="matter-log">
        <summary>{t("Sent from Tet’s conversation", "Wysłane z rozmowy z Tetem")} · {log.length}</summary>
        {log.map((line, index) => <div key={index}>
          <strong>{line.tet ? "Tet" : t("You", "Ty")} → {recipient}</strong>
          <bdi>{line.text}</bdi>{line.files && " · " + line.files.join(", ")}
          {line.status === "unconfirmed" && <small role="status">{t("Waiting for confirmation…", "Czekam na potwierdzenie…")}</small>}
          {line.status === "returned" && <div className="row">
            <small className="warning" role="status">{t("Message not delivered. You can copy it.",
              "Wiadomość nie dotarła. Możesz ją skopiować.")}</small>
            <CopyText text={line.text} />
          </div>}
        </div>)}
      </details>}
      <div className="matter-actions row">
        <button className="accent" disabled={state.offline}
          onClick={e => run(e.currentTarget, () => cardAction(() => links.openThread(thread)))}>{t("Full conversation", "Pełna rozmowa")}</button>
        {stop}
      </div>
    </div>}
  </article>;
}
