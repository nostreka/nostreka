// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Globe, Square } from "lucide-react";
import { Attachment } from "./artifacts.jsx";
import { ComposerPendingApprovalActions } from "../t3/ComposerPendingApprovalActions.jsx";
import { CopyText } from "./controls.jsx";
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

// The home dates attention changes, not polls. Keep the previous position while
// writing or streaming, but always show the current contents and request ID.
export function useMatterRows(rows, matters = [], actions = [], hold) {
  const positions = useRef(new Map());
  const lastUserAt = Date.parse(rows.findLast(row => row.role === "user")?.createdAt);
  const cards = matters.map(matter => ({
    id: "matter/" + matter.id, matter, older: lastUserAt > (matter.cardAt ?? 0),
    at: (hold && positions.current.get("matter/" + matter.id)) || matter.cardAt || 0,
  }));
  for (const action of actions) {
    cards.push({ id: "integration/" + action.id, action, at: Date.parse(action.createdAt) });
  }
  useLayoutEffect(() => {
    positions.current = new Map(cards.map(c => [c.id, c.at]));
  });
  if (!cards.length) return rows;
  const result = [...rows];
  for (const card of cards.sort((a, b) => a.at - b.at)) {
    const after = result.findLastIndex(row => row.matter || row.action || Date.parse(row.createdAt) <= card.at);
    result.splice(after + 1, 0, card);
  }
  return result;
}

function answerText(item, answers) {
  return item.questions.filter(q => answers[q.id] !== undefined).map(q => {
    const value = answers[q.id];
    const parts = Array.isArray(value) ? value : [value];
    return parts.map(v => v && (q.options.find(o => o.value === v)?.label ?? v)).join(", ");
  }).join("\n");
}

export function MatterCard({ row: { matter, older }, state, links, openTab }) {
  const { id, title, thread, report, request: pending, log, canStop, runId, spaceId } = matter;
  const status = matter.state;
  const [drafts] = useState(() => new Map());
  const [toggle, setToggle] = useState();
  const [sending, setSending] = useState(false);
  const disabled = sending || state.offline || state.readOnly || state.loading;
  const label = labels[status] ?? waiting;
  const finished = ["done", "cancelled", "failed"].includes(status);
  const collapsed = finished && (toggle && toggle.at === matter.cardAt ? toggle.closed : older);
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
  if (!thread) return <article className="matter row wrap">
    <strong className="grow">{label}</strong>{stop}
    <button className="accent" onClick={e => run(e.currentTarget, () => cardAction(() => request("openSpace", { spaceId })))}>
      {t("Open", "Otwórz")}</button>
  </article>;
  const tab = state.threadTabs?.find(t => t.job?.threadId === thread.threadId && t.job.environmentId === thread.environmentId);
  const { adopted } = matter;
  const editor = matter.driver === "person" ? agentEditor : helperEditor;
  const heading = <><strong className="grow">
    {adopted && <><bdi>{adopted.agent}</bdi> {t("on", "na")} <bdi>{adopted.host}</bdi> · </>}
    {matter.driver === "person" ? t("You lead", "Ty prowadzisz") : t("Tet’s helper", "Pomocnik Teta")} · <bdi>{title}</bdi></strong>
    <span role="status">{label}</span></>;
  const question = status === "question" && pending?.kind === "question" ? pending : editor;
  const liveQuestion = pending?.kind === "question" && !pending.dismissible;
  return <article className="matter stack" data-state={status}>
    {finished ? <button className="matter-heading row" aria-expanded={!collapsed}
      onClick={() => setToggle({ at: matter.cardAt, closed: !collapsed })}>{heading}<ChevronDown /></button> :
      <div className="matter-heading row">{heading}</div>}
    <div hidden={collapsed} className="stack">
      {log.length > 0 && <div className="matter-log">
        {log.map((line, index) => <div key={index}>
          <strong>{line.tet ? t("Tet passed on: ", "Tet przekazał: ") : t("You: ", "Ty: ")}</strong>
          <bdi>{line.text}</bdi>{line.files && " · " + line.files.join(", ")}
          {line.status === "unconfirmed" && <small role="status">{t("Waiting for confirmation…", "Czekam na potwierdzenie…")}</small>}
          {line.status === "returned" && <div className="row">
            <small className="warning" role="status">{t("Message not delivered. You can copy it.",
              "Wiadomość nie dotarła. Możesz ją skopiować.")}</small>
            <CopyText text={line.text} />
          </div>}
        </div>)}
      </div>}
      {matter.stopping && !finished ? <p>{t("Stopping…", "Zatrzymywanie…")}</p> :
        status === "working" && <p>{t("Preparing the result…", "Przygotowuje wynik…")}</p>}
      {matter.missingReport && <p className="warning" role="status">{t("The helper did not provide the required report. Open Details to check the result.",
        "Pomocnik nie przekazał wymaganego raportu. Sprawdź wynik w szczegółach.")}</p>}
      {report?.summary && <p dir="auto">{report.summary}</p>}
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
        answers={question === editor ? drafts : undefined} state={state} links={links}
        visible={!disabled} textOnly={liveQuestion} onReply={({ answers, files }) => {
          const text = answerText(question, answers) || files.map(f => f.name).join(", ");
          return send({ text, files, ...(question !== editor && { answers }) });
        }} />}
      <div className="matter-actions row">
        <button className="accent" disabled={state.offline}
          onClick={e => run(e.currentTarget, () => cardAction(() => links.openThread(thread)))}>{t("Details", "Szczegóły")}</button>
        {stop}
      </div>
    </div>
  </article>;
}
