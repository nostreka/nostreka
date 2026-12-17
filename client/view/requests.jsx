// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, ChevronLeft, ChevronUp, FileText, MessageCircleQuestion, Plus, ShieldCheck, X } from "lucide-react";
import { splitTransferredFiles } from "../t3/workspaceFileDrop";
import { fileError } from "./composer.jsx";
import { Tool } from "./controls.jsx";
import { report, request, t } from "./ui.js";

// A web tab can switch conversations without unloading. Keep File objects in that
// tab only, separate from the persisted message and from any other request.
const localDrafts = new Map();
export function clearAnswers() { localDrafts.clear(); }

function Approval({ item, send }) {
  const [feedback, setFeedback] = useState("");
  return <div className="approval-body stack">
    <strong>{item.prompt}</strong>
    {item.detail && <pre>{item.detail}</pre>}
    {item.supportsFeedback !== false && item.options.some(o => o.decision === "decline") &&
      <textarea aria-label={t("Reason for declining", "Powód odmowy")}
        placeholder={t("Feedback if you decline (optional)", "Powód odmowy (opcjonalnie)")}
        value={feedback} onChange={event => setFeedback(event.target.value)} />}
    <div className="row wrap">{item.options.map(option => <div key={option.decision}>
      <button className="secondary" onClick={() => send({ decision: option.decision,
        feedback: option.decision === "decline" ? feedback.trim() || undefined : undefined })}>{option.label}</button>
      {option.warning && <small className="warning">{option.warning}</small>}
    </div>)}</div>
  </div>;
}

function start(item) {
  return { index: 0, fields: (item.questions || []).map(q => ({
    text: q.allowCustomAnswer === false ? "" : q.initialAnswer || "", selected: [], files: [],
  })) };
}

function answer(q, field) {
  const choices = field.selected.map(i => q.options[i].value ?? q.options[i].label);
  const text = field.text.trim();
  if (text && !choices.length) choices.push(text);
  return q.multiSelect ? choices : choices[0] ?? "";
}

function problem(q, field) {
  if (field.selected.length && field.selected.length < q.minSelections)
    return t("Minimum selections", "Minimalna liczba odpowiedzi") + " · " + q.minSelections;
  if (!field.files.length && !answer(q, field).length && q.required !== false && (!q.multiSelect || q.required))
    return t("Answer this question.", "Odpowiedz na to pytanie.");
}

function Pending({ item, state, answers, expanded, show, hide, child }) {
  const { questions = [] } = item;
  const approval = item.kind === "approval";
  const [draft, setDraft] = useState(() => answers.get(item.id) ?? start(item));
  const { index, fields } = draft;
  const q = questions[index];
  const field = fields[index];
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const panel = useRef(null);
  const picker = useRef(null);
  const input = useRef(null);
  const blocked = state.offline || state.readOnly || sending;
  const files = fields.flatMap(f => f.files);
  const heading = approval ? t("Approval required", "Potrzebna zgoda") : q?.header || item.prompt;
  const title = approval ? item.prompt : q?.question || item.prompt;
  const last = index === questions.length - 1;
  const selected = !!field?.selected.length;
  const custom = q?.allowCustomAnswer !== false;
  function change(next) {
    setError("");
    answers.set(item.id, next);
    setDraft(next);
  }
  function update(patch) {
    const next = { ...draft, fields: fields.with(index, { ...field, ...patch }) };
    change(next);
    return next;
  }
  async function send(params) {
    if (busy.current || blocked) return;
    busy.current = true;
    setSending(true);
    setError("");
    try {
      await request("respond", { requestId: item.id, threadId: state.threadId, parentThreadId: state.parentThreadId, ...params });
      answers.set(item.id, null);
      // Stay disabled until the host removes the request, even on a delayed poll.
      if (panel.current?.isConnected && expanded) hide();
    } catch (reason) {
      busy.current = false;
      setSending(false);
      if (reason.name !== "AbortError") setError(reason.message);
    }
  }
  function advance(next) {
    if (blocked || !q) return;
    const warning = problem(q, next.fields[index]);
    if (warning) return setError(warning);
    if (!last) return change({ ...next, index: index + 1 });
    const answers = Object.fromEntries(questions.map((question, i) => [question.id, answer(question, next.fields[i])]));
    send({ answers, files, questionIds: questions.flatMap((question, i) => fields[i].files.map(() => question.id)) });
  }
  function choose(i) {
    if (!q?.options[i] || blocked || confirm) return;
    if (q.multiSelect) {
      const current = field.selected;
      update({ selected: current.includes(i) ? current.filter(n => n !== i) : [...current, i] });
    } else advance(update({ selected: [i] }));
  }
  function add(incoming) {
    if (!incoming.length || blocked || !q || confirm) return;
    const warning = fileError([...files, ...incoming], state.platform === "web");
    if (warning) return setError(warning);
    update({ files: [...field.files, ...incoming] });
  }
  useLayoutEffect(() => {
    if (!expanded) { setConfirm(false); return; }
    const box = panel.current;
    if (!child || box.parentElement.contains(document.activeElement))
      box.focus({ preventScroll: true });
    const list = box.querySelector(".question-scroll");
    if (list) list.scrollTop = field?.scroll ?? 0;
    if (input.current && field?.selection) input.current.setSelectionRange(...field.selection);
  }, [expanded, index]);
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
    if (event.key === "Escape") {
      event.preventDefault();
      if (confirm) setConfirm(false);
      else hide();
    } else if (!event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey &&
        /^[1-9]$/.test(event.key) && !event.target.closest("input,textarea,select,[contenteditable=true]")) {
      event.preventDefault();
      choose(Number(event.key) - 1);
    }
  }
  const dirty = fields.some(f => f.files.length || f.selected.length || f.text);
  const caption = last ? child ? t("Answer subagent", "Odpowiedz subagentowi") :
    t("Send answer", "Wyślij odpowiedź") : t("Next", "Dalej");
  return <>
    <button className={approval ? "request-link approval" : "request-link"} hidden={expanded}
      disabled={sending} onClick={show} aria-expanded={false} onDragEnter={drag} onDragOver={drag} onDrop={drop}>
      {approval ? <ShieldCheck /> : <MessageCircleQuestion />}
      <span className="truncate">{approval && heading + " · "}{title}</span>
      {dirty && <small>{t("Draft", "Szkic")}</small>}<ChevronUp />
    </button>
    <section className="answer-dock" ref={panel} tabIndex={-1} aria-label={heading} hidden={!expanded}
      onKeyDown={keydown} onDragEnter={drag} onDragOver={drag} onDrop={drop}>
      <div className="question-card">
        <div className="question-head row">
          <span className="grow truncate" title={heading}>{heading}</span>
          {questions.length > 1 && <span>{index + 1} / {questions.length}</span>}
          {state.mode !== "quick" && <button onClick={hide}>{t("Hide", "Ukryj")} <ChevronDown /></button>}
          {state.mode !== "quick" && !approval && item.dismissible && <Tool icon={X} label={t("Dismiss question", "Odrzuć pytanie")}
            disabled={blocked} action={() => setConfirm(true)} />}
        </div>
        {confirm ? <div className="discard-question" role="alert">
          <strong>{questions.length > 1 ? t("Dismiss all questions?", "Odrzucić całą serię?") :
            t("Dismiss without answering?", "Odrzucić bez odpowiedzi?")}</strong>
          <div className="row wrap"><button onClick={() => setConfirm(false)}>{t("Back", "Wróć")}</button>
            <button disabled={blocked} className="danger" onClick={() => send({ dismiss: true })}>
              {t("Dismiss", "Odrzuć")}</button></div>
        </div> : <fieldset disabled={blocked} className="question-scroll" onScroll={e => {
          if (field) field.scroll = e.currentTarget.scrollTop;
        }}>
          {approval ? <Approval item={item} send={send} /> : q && <>
            <h3>{q.question}</h3>
            {q.multiSelect && <small className="multi-hint">{custom ?
              t("Select several options or write your own answer.", "Wybierz kilka opcji lub wpisz własną odpowiedź.") :
              t("Select one or more options.", "Możesz wybrać kilka opcji.")}</small>}
            {q.options.map((option, i) => <button key={i} className="question-option"
              aria-pressed={field.selected.includes(i)} aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
              onClick={() => choose(i)}>
              <span className={q.multiSelect ? "check" : "radio"}>{field.selected.includes(i) && <Check />}</span>
              <span className="grow">{option.label}
                {option.description !== option.label && <small>{option.description}</small>}
                {option.preview && <pre>{option.preview}</pre>}</span>
              {i < 9 && <kbd>{i + 1}</kbd>}
            </button>)}
          </>}
        </fieldset>}
      </div>
      {q && !confirm && <fieldset className="answer-editor" disabled={blocked}>
        {field.files.length > 0 && <div className="answer-files">
          {field.files.map((file, i) => <div className="row" key={i}>
            <FileText /><span className="grow truncate">{file.name}</span>
            <Tool icon={X} label={t("Remove ", "Usuń ") + file.name}
              action={() => update({ files: field.files.filter((_, n) => i !== n) })} />
          </div>)}
        </div>}
        {custom && <textarea ref={input} key={q.id} dir="auto" rows={1} aria-label={q.question}
          placeholder={selected ? t("Write an answer instead…", "Własna odpowiedź zamiast wyboru…") :
            t("Write your own answer…", "Wpisz własną odpowiedź…")}
          value={selected ? "" : field.text} onChange={e => update({ text: e.target.value, selected: [] })}
          onSelect={e => { field.selection = [e.target.selectionStart, e.target.selectionEnd]; }}
          onPaste={e => {
            if (e.clipboardData.files.length) { e.preventDefault(); add([...e.clipboardData.files]); }
          }} onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              if (!e.repeat) advance(draft);
            }
          }} />}
        <div className="row">
          {index > 0 && <Tool icon={ChevronLeft} label={t("Previous question", "Poprzednie pytanie")}
            action={() => change({ ...draft, index: index - 1 })} />}
          <input type="file" ref={picker} multiple hidden onChange={e => { add([...e.target.files]); e.target.value = ""; }} />
          <Tool icon={Plus} label={t("Attach to answer", "Dołącz do odpowiedzi")} action={() => picker.current.click()} />
          {selected && field.text && <button className="recover-answer" onClick={() => update({ selected: [] })}>
            {t("Restore draft", "Przywróć szkic")}</button>}
          <button className="primary" disabled={!!problem(q, field)} onClick={() => advance(draft)}>{caption}</button>
        </div>
      </fieldset>}
      {error && <p role="alert" className="warning">{error}</p>}
    </section>
  </>;
}

export function QuickAnswer({ state }) {
  const [answers] = useState(() => new Map());
  const item = state.requests[0];
  const hide = () => request("dismiss").catch(report);
  return <section className="quick-answer" onKeyDown={e => {
    if (!e.defaultPrevented && !e.nativeEvent.isComposing && e.key === "Escape") hide();
  }}>
    <div className="row">
      <button className="grow" onClick={() => request("openThread").catch(report)}
        title={t("Open thread", "Otwórz wątek")}>
        <span className="truncate">{state.title} · {state.host}</span><ArrowUpRight />
      </button>
      <Tool icon={X} label={t("Close", "Zamknij")} action={hide} />
    </div>
    {state.previous && <details>
      <summary>{t("Previous message", "Wcześniejsza wiadomość")}</summary>
      <p dir="auto">{state.previous}</p>
    </details>}
    {item ? <Pending key={item.id} item={item} state={state} answers={answers} expanded hide={hide} /> :
      <p role="status">{t("Opening question…", "Otwieram pytanie…")}</p>}
  </section>;
}

export function Requests({ state, composer, child = false, preview = false, leavePreview }) {
  const { requests, threadId, spaceId, environmentId, answerDrafts: drafts = localDrafts } = state;
  const scope = JSON.stringify([state.draftScope, environmentId, spaceId, threadId]);
  return <RequestList key={scope} {...{ requests, scope, drafts, state, child, composer, preview, leavePreview }} />;
}

function RequestList({ requests, scope, drafts, state, child, composer, preview, leavePreview }) {
  // A reconnect can start with an empty loading snapshot. Only the next live
  // snapshot can tell us whether the same request is still waiting.
  const [saved] = useState(() => drafts.get(scope) ?? { active: null, answers: new Map() });
  const [active, setActive] = useState(saved.active);
  const expanded = !preview && requests.some(r => r.id === active);
  function select(id) {
    saved.active = id;
    setActive(id);
  }
  useEffect(() => {
    if (state.loading || state.offline) return;
    const ids = new Set(requests.map(r => r.id));
    const { answers } = saved;
    for (const id of answers.keys()) if (!ids.has(id)) answers.delete(id);
    const next = requests.find(r => !answers.has(r.id));
    for (const id of ids) if (!answers.has(id)) answers.set(id, null);
    if (ids.size) drafts.set(scope, saved);
    else drafts.delete(scope);
    if (active && !ids.has(active)) select(null);
    if (!next || expanded || preview) return;
    const d = composer?.current?.currentDraft() ?? state.draft;
    if (child || (!d?.text && !d?.files?.length && !d?.reply && !d?.quote && !d?.source && !d?.point &&
        document.activeElement === document.body && !document.querySelector("dialog[open]"))) select(next.id);
  }, [requests, state.loading, state.offline]);
  function hide() {
    select(null);
    if (!child) requestAnimationFrame(() => composer.current?.focus());
  }
  if (!requests.length) return null;
  return <div className={"request-stack" + (expanded ? " answering" : "")} aria-live="polite">
    {requests.map(item => <Pending key={item.id} item={item} state={state} answers={saved.answers} child={child}
      expanded={expanded && active === item.id} show={() => { if (preview) leavePreview(); select(item.id); }} hide={hide} />)}
  </div>;
}
