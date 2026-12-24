// SPDX-License-Identifier: MPL-2.0
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUp, ChevronDown, ChevronLeft, FileText, Globe, Plus, Shield, X } from "lucide-react";
import { ComposerPendingApprovalActions } from "../t3/ComposerPendingApprovalActions.jsx";
import { ComposerPendingUserInputPanel } from "../t3/ComposerPendingUserInputPanel.jsx";
import {
  buildPendingUserInputAnswers, setPendingUserInputCustomAnswer, togglePendingUserInputOptionSelection,
} from "../t3/pendingUserInput";
import { splitTransferredFiles } from "../t3/workspaceFileDrop";
import { fileError, submitOnEnter } from "./composer.jsx";
import { cardError, cards } from "./request-cards.jsx";
import { Tool } from "./controls.jsx";
import { answerAfter, pageBack, pageBackText, pageLost, pageNeed, pageSite } from "./integration.js";
import { confirmed } from "./page-request.js";
import { hostError, report, request, run, t } from "./ui.js";

// A web tab can switch conversations without unloading. Keep File objects in that
// tab only, separate from the persisted message and from any other request.
const localDrafts = new Map();
export function clearAnswers() { localDrafts.clear(); }

function start(item) {
  return { index: 0, feedback: "", fields: Object.fromEntries((item.questions || []).map(q => [q.id, {
    customAnswer: q.allowCustomAnswer === false ? "" : q.initialAnswer || "", files: [],
  }])) };
}

// Whether this client handed the page back a minute ago and its question still waits. Nothing else can know that the
// answer would be true.
export function usePageBack(card, id = card?.id) {
  const here = useSyncExternalStore(confirmed.subscribe, () => confirmed.at(id));
  const at = card?.page ? here ?? card.returnedAt : undefined;
  const [, look] = useState(0);
  useEffect(() => {
    const left = at + answerAfter - Date.now();
    if (!(left > 0)) return;
    const timer = setTimeout(() => look(value => value + 1), left + 50);
    return () => clearTimeout(timer);
  }, [at]);
  return at !== undefined && Date.now() >= at + answerAfter;
}
export const stillWaits = t("The page is back, but the agent hasn’t gone on yet.", "Strona jest oddana, ale agent jeszcze nie ruszył dalej.");

// Handing the page back there answers this question. Words are for everything else.
function PageCard({ page, instruction, disabled, follow, back, answer }) {
  return <div className="approval-body page-request">
    <p dir="auto">{instruction}</p>
    <small><bdi>{page.origin}</bdi></small>
    {back ? <>
      <small role="status">{stillWaits}</small>
      <button type="button" className="primary" disabled={disabled} onClick={answer}>{pageBackText(t)}</button>
    </> : <button type="button" className="primary" disabled={disabled} onClick={e => run(e.currentTarget, follow)}>
      <Globe aria-hidden />{t("Take over page", "Przejmij stronę")}</button>}
  </div>;
}

export const pageLostText = t("Update Nostreka to open this page from here. You can still answer in words.",
  "Zaktualizuj Nostrekę, żeby otworzyć stąd tę stronę. Możesz też odpowiedzieć słowami.");

export function Pending({ item, state, answers, expanded, show, hide, answered, links, visible, onReply, textOnly, sendLabel }) {
  const { questions = [] } = item;
  const back = usePageBack(item);
  const card = cards[item.kind];
  const approval = item.kind === "approval";
  const Icon = card?.icon ?? (approval && Shield);
  const [draft, setDraft] = useState(() => answers?.get(item.id) ?? start(item));
  const { index, fields } = draft;
  const q = questions[index];
  const field = fields[q?.id];
  const [answerBoxFocused, setAnswerBoxFocused] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const panel = useRef(null);
  const picker = useRef(null);
  const input = useRef(null);
  const blocked = state.offline || state.loading || state.readOnly || visible === false || sending;
  const files = questions.flatMap(question => fields[question.id].files);
  const header = q?.header || item.prompt;
  const question = (state.helper || (state.mode === "tet" && !item.job)) && header === "Question" ? t("Question", "Pytanie") : header;
  const lost = item.kind === "question" && pageLost(item);
  const heading = (item.job ? item.job + " · " : "") + (item.page ? pageNeed({ step: item.page.step, site: pageSite(item.page.origin) }, t) :
    lost ? t("An agent needs you on a page", "Agent potrzebuje Cię na stronie") : card?.heading ?? (approval ? t("Approval required", "Potrzebna zgoda") : question));
  const title = card ? card.title(item) : approval ? item.prompt : q?.question || item.prompt;
  const last = index === questions.length - 1;
  const selected = !!field?.selectedOptionValues?.length;
  const minimum = q?.multiSelect && q.minSelections > 0 && (q.required || selected);
  const custom = q?.allowCustomAnswer !== false && !(minimum && q.required);
  const canAdvance = q && (!minimum || field.selectedOptionValues?.length >= q.minSelections) &&
    buildPendingUserInputAnswers([q], fields) !== null;
  const hint = q?.multiSelect && (minimum ?
    t("Minimum selections", "Minimalna liczba odpowiedzi") + " · " + q.minSelections : custom ?
    t("Select several options or write your own answer.", "Wybierz kilka opcji lub wpisz własną odpowiedź.") :
    t("Select one or more options.", "Możesz wybrać kilka opcji."));
  function change(next) {
    setError("");
    answers?.set(item.id, next);
    setDraft(next);
  }
  function update(patch) {
    const next = { ...field, ...patch };
    next.attachmentCount = next.files.length;
    change({ ...draft, fields: { ...fields, [q.id]: next } });
    return next;
  }
  async function send(params) {
    if (busy.current || blocked) return;
    busy.current = true;
    setSending(true);
    setError("");
    try {
      if (onReply) {
        await onReply(params);
        change(start(item));
        busy.current = false;
        setSending(false);
        return;
      }
      await request("respond", { requestId: item.id, threadId: state.threadId, ...params });
      answered(item.id);
    } catch (reason) {
      busy.current = false;
      setSending(false);
      if (reason.name !== "AbortError") setError(card ? cardError(reason.message) : hostError(reason.message));
    }
  }
  function advance() {
    if (blocked || !q || confirm) return;
    if (!canAdvance) return setError(minimum ? hint : t("Answer this question.", "Odpowiedz na to pytanie."));
    if (!last) return change({ ...draft, index: index + 1 });
    const answers = buildPendingUserInputAnswers(questions, fields);
    if (!answers) return setError(t("Check your answers.", "Sprawdź odpowiedzi."));
    send({ answers, files, questionIds: questions.flatMap(question => fields[question.id].files.map(() => question.id)) });
  }
  function choose(value) {
    if (blocked || confirm) return;
    const next = togglePendingUserInputOptionSelection(q, field, value);
    if (next === field) return;
    const displaced = field.customAnswer || field.displaced;
    return update({ selectedOptionValues: next.selectedOptionValues,
      displaced: next.selectedOptionValues ? displaced : undefined,
      customAnswer: next.selectedOptionValues ? "" : displaced || "" });
  }
  function add(incoming) {
    if (!incoming.length || blocked || !q || confirm) return;
    if (textOnly) return setError(t("Send files in your next reply.", "Dołącz pliki do kolejnej odpowiedzi."));
    const warning = fileError([...files, ...incoming], state.platform === "web");
    if (warning) return setError(warning);
    update({ files: [...field.files, ...incoming] });
  }
  useLayoutEffect(() => {
    if (!expanded) { setConfirm(false); setAnswerBoxFocused(false); return; }
    const box = panel.current;
    const target = !q?.options.length && input.current ? input.current : box;
    if (!onReply || index || item.addressed) target.focus({ preventScroll: true });
    const list = box.querySelector(".question-scroll");
    if (list) list.scrollTop = field?.scroll ?? 0;
    if (input.current && field?.selection) input.current.setSelectionRange(...field.selection);
  }, [expanded, index, confirm]);
  function drag(event) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
  }
  function drop(event) {
    if (!event.dataTransfer.types.includes("Files")) return;
    drag(event);
    if (!q || blocked || confirm) return;
    if (!expanded) show();
    const { folders, files } = splitTransferredFiles(event.dataTransfer);
    if (folders.length || !files.length) report(new Error(t("Choose individual files.", "Wybierz pojedyncze pliki.")));
    else add(files);
  }
  function keydown(event) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (!onReply && event.key === "Escape") {
      event.preventDefault();
      if (confirm) setConfirm(false);
      else hide();
    }
  }
  const dirty = draft.feedback || Object.values(fields).some(f => f.files.length || f.selectedOptionValues?.length || f.customAnswer);
  const caption = last ? sendLabel || t("Send answer", "Wyślij odpowiedź") : t("Next", "Dalej");
  const count = questions.length > 1 && <span className="question-count">{index + 1}/{questions.length}</span>;
  return <>
    <button className="request-link" hidden={expanded}
      disabled={sending} onClick={show} aria-expanded={false} onDragEnter={drag} onDragOver={drag} onDrop={drop}
      data-pending-user-input-toggle={Icon ? undefined : "collapsed"}>
      {Icon && <Icon aria-hidden />}
      {heading !== title && <><span className="request-heading truncate" dir="auto">{heading}</span>
        <span aria-hidden>·</span></>}
      <span className="grow truncate" dir="auto">{title}</span>
      {dirty && <small>{t("Draft", "Szkic")}</small>}{count}<ChevronDown aria-hidden />
    </button>
    {expanded && <section className="answer-dock" data-slot="composer-shell" ref={panel} tabIndex={-1} aria-label={heading}
      onKeyDown={keydown} onDragEnter={drag} onDragOver={drag} onDrop={drop}>
      {!item.reply && <div className="question-card" data-composer-banner-surface={Icon || confirm ? "detached" : "attached"}>
        {!onReply && <div className="question-head row">
          <button type="button" className="grow" onClick={hide} aria-expanded={true}
            title={t("Hide", "Ukryj") + " (Esc)"} aria-keyshortcuts="Escape"
            data-pending-user-input-toggle={Icon ? undefined : "expanded"}>
            {Icon && <Icon aria-hidden />}
            <span className="grow" dir="auto">{heading}</span>{count}<ChevronDown aria-hidden />
          </button>
          {!Icon && item.dismissible && !confirm && <Tool icon={X} label={t("Dismiss question", "Odrzuć pytanie")}
            disabled={blocked} action={() => setConfirm(true)} />}
        </div>}
        {confirm ? <div className="discard-question" role="alert">
          <strong>{questions.length > 1 ? t("Dismiss all questions?", "Odrzucić całą serię?") :
            t("Dismiss without answering?", "Odrzucić bez odpowiedzi?")}</strong>
          <div className="row wrap"><button onClick={() => setConfirm(false)}>{t("Back", "Wróć")}</button>
            <button disabled={blocked} className="danger" onClick={() => send({ dismiss: true })}>
              {t("Dismiss", "Odrzuć")}</button></div>
        </div> : card ? <card.Body item={item} host={state.host} disabled={blocked} send={send} links={links} /> :
          approval ? <ComposerPendingApprovalActions approval={item} disabled={blocked}
          feedback={draft.feedback} onFeedback={feedback => change({ ...draft, feedback })} onRespondToApproval={send} t={t} /> :
          item.page ? <PageCard page={item.page} instruction={q.question} disabled={blocked} follow={() => links.followPage(item)}
            back={back} answer={() => send({ answers: { [q.id]: pageBack }, files: [], questionIds: [] })} /> :
          lost ? <div className="approval-body page-request"><p dir="auto">{q.question}</p><small>{pageLostText}</small></div> :
          q && <ComposerPendingUserInputPanel key={q.id} activeQuestion={q} field={field} disabled={blocked}
            panel={panel} links={links} answerBoxFocused={answerBoxFocused} inline={!!onReply}
            source={{ source: state.mode === "tet" ? "tet" : "seszat", environmentId: state.environmentId, threadId: state.threadId }}
            onToggleOption={choose} onAdvance={advance} hint={hint} />}
      </div>}
      {q && !confirm && <fieldset className="answer-editor" data-inline-composer="" data-slot="composer-host" disabled={blocked}>
        {field.files.length > 0 && <div className="answer-files" data-composer-attachments="">
          {field.files.map((file, i) => <div className="row" key={i}>
            <FileText /><span className="grow truncate">{file.name}</span>
            <Tool icon={X} label={t("Remove ", "Usuń ") + file.name}
              action={() => update({ files: field.files.filter((_, n) => i !== n) })} />
          </div>)}
        </div>}
        {custom && <textarea data-chat-composer-body="" ref={input} key={q.id} dir="auto" rows={1} aria-label={q.question}
          placeholder={item.reply || (item.page || lost ? t("Or answer in words, for example why it can’t be done…",
            "Albo odpowiedz słowami, na przykład dlaczego się nie da…") : selected ? t("Write an answer instead…", "Własna odpowiedź zamiast wyboru…") :
            t("Write your own answer…", "Wpisz własną odpowiedź…"))}
          value={field.customAnswer} onChange={event => update({
            selectedOptionValues: undefined, displaced: undefined,
            ...setPendingUserInputCustomAnswer(q, field, event.target.value),
          })}
          onFocus={() => setAnswerBoxFocused(true)} onBlur={() => setAnswerBoxFocused(false)}
          onSelect={e => { field.selection = [e.target.selectionStart, e.target.selectionEnd]; }}
          onPaste={e => {
            if (e.clipboardData.files.length) { e.preventDefault(); add([...e.clipboardData.files]); }
          }} onKeyDown={e => {
            if (submitOnEnter(e)) {
              e.preventDefault();
              if (!e.repeat) advance();
            }
          }} />}
        <div className="row answer-leading" data-composer-leading="">
          {index > 0 && <Tool icon={ChevronLeft} label={t("Previous question", "Poprzednie pytanie")}
            action={() => change({ ...draft, index: index - 1 })} />}
          {!textOnly && <>
            <input type="file" ref={picker} multiple hidden onChange={e => { add([...e.target.files]); e.target.value = ""; }} />
            <Tool icon={Plus} label={t("Attach to answer", "Dołącz do odpowiedzi")} action={() => picker.current.click()} />
          </>}
        </div>
        <div className="row answer-actions" data-chat-composer-actions="right">
          {selected && field.displaced && <button className="recover-answer" onClick={() =>
            update({ selectedOptionValues: undefined, customAnswer: field.displaced, displaced: undefined })}>
            {t("Restore draft", "Przywróć szkic")}</button>}
          <button className={item.page ? "secondary" : "primary"} disabled={!canAdvance} onClick={advance} aria-label={caption}>
            {item.addressed ? <ArrowUp aria-hidden /> : caption}
          </button>
        </div>
      </fieldset>}
      {error && <p role="alert" className="warning">{error}</p>}
    </section>}
  </>;
}

export function Requests({ ref, state, composer, preview = false, visible, showThread, links }) {
  const { requests, threadId, spaceId, environmentId, answerDrafts: drafts = localDrafts } = state;
  const scope = JSON.stringify([state.draftScope, environmentId, spaceId, threadId]);
  return <RequestList ref={ref} key={scope} {...{ requests, scope, drafts, state, composer, preview, visible, showThread, links }} />;
}

function RequestList({ ref, requests, scope, drafts, state, composer, preview, visible, showThread, links }) {
  // A reconnect can start with an empty loading snapshot. Only the next live
  // snapshot can tell us whether the same request is still waiting.
  const [saved] = useState(() => drafts.get(scope) ?? { active: null, answers: new Map(), hidden: new Set(), done: new Set() });
  const [active, setActive] = useState(saved.active);
  const [answered, setAnswered] = useState(null);
  const waiting = r => !saved.hidden.has(r.id) && !saved.done.has(r.id);
  const expanded = !preview && requests.some(r => r.id === active && waiting(r));
  const entering = useRef(!drafts.has(scope));
  function select(id) {
    if (id) saved.hidden.delete(id);
    saved.active = id;
    setActive(id);
  }
  useLayoutEffect(() => {
    if (visible === false && state.platform !== "web") entering.current = true;
    if (state.loading || state.offline) return;
    const ids = new Set(requests.map(r => r.id));
    const { answers } = saved;
    for (const id of answers.keys()) if (!ids.has(id)) {
      answers.delete(id);
      saved.hidden.delete(id);
      saved.done.delete(id);
    }
    if (answered && ids.has(answered)) {
      saved.done.add(answered);
      answers.set(answered, null);
    }
    const next = requests.find(r => !answers.has(r.id));
    for (const id of ids) if (!answers.has(id)) answers.set(id, null);
    if (ids.size) drafts.set(scope, saved);
    else drafts.delete(scope);
    // The host can remove the request before the response reaches this tab.
    if (active && (!ids.has(active) || saved.done.has(active))) {
      const first = requests.find(waiting);
      if (first) select(first.id);
      else hide();
      return;
    }
    // Reveal a waiting request once on entry, including after a lazy tab restore.
    // Ordinary updates must respect Hide and leave the message draft alone.
    if (visible && entering.current) {
      entering.current = false;
      const first = requests.find(waiting);
      // Even an empty editor can be about to receive a digit that chooses an option.
      const reveal = state.mode === "thread" || (state.mode === "tet" && document.activeElement === document.body);
      if (first && reveal && !state.readOnly && !state.focusId && !document.querySelector("dialog[open]")) {
        showThread();
        if (!ids.has(active)) select(first.id);
        return;
      }
    }
    if (!next || expanded || preview || visible === false) return;
    const d = composer?.current?.currentDraft() ?? state.draft;
    if (!d?.text && !d?.files?.length && !d?.reply && !d?.quote && !d?.source && !d?.point &&
        document.activeElement === document.body && !document.querySelector("dialog[open]")) select(next.id);
  }, [requests, state.loading, state.offline, visible, answered]);
  function hide(refocus = true) {
    if (saved.active && saved.answers.has(saved.active)) saved.hidden.add(saved.active);
    select(null);
    if (refocus) requestAnimationFrame(() => { if (!saved.active) composer.current?.focus(); });
  }
  useImperativeHandle(ref, () => ({ hide, show(id) { showThread?.(); select(id); } }));
  if (!requests.length) return null;
  return <div className={"request-stack" + (expanded ? " answering" : "")} aria-live="polite">
    {requests.map(item => item.id !== answered && !saved.done.has(item.id) && <Pending key={item.id} item={item} state={state} answers={saved.answers} links={links} visible={visible}
      expanded={expanded && active === item.id} show={() => { showThread?.(); select(item.id); }} hide={hide} answered={setAnswered} />)}
  </div>;
}
