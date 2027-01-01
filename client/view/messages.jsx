// SPDX-License-Identifier: MPL-2.0
import { CollectionCard } from "./collection-card.jsx";
import { GuidanceCard } from "./guidance-cards.jsx";
import { memo } from "react";
import { Bell, Bookmark, FileText, GitFork, Layers, MapPin, Pencil, RotateCcw, Smile, TriangleAlert } from "lucide-react";
import { confirm, el, locale, request, run, t } from "./ui.js";
import { addWatch, files, note, react, result } from "./content.js";
import { oldReactions, originalReply, records } from "./history.js";
import { Record, Tool } from "./controls.jsx";
import { Markdown } from "./markdown.jsx";
import { ReplyQuote } from "./replies.jsx";
import { Consultation } from "./matters.jsx";
import { Attachment, fileKey, InlinePage } from "./artifacts.jsx";
import { Counts } from "./work.jsx";
import { UserTimelineRow } from "../t3/TimelineUserMessageRow.jsx";
import { AssistantTimelineRow } from "../t3/TimelineAssistantRows.jsx";
import { TimelineRowTimestamp } from "../t3/TimelineRowParts.jsx";
import { MessageCopyButton } from "../t3/MessageCopyButton.jsx";

function Historical({ message, save, links }) {
  const remaining = new Set(message.files);
  const root = el("div", "stack");
  records(root, message, (parent, image) => {
    if (!image?.artifactId) return;
    const file = message.files?.find(f => (f.ref?.fileId ?? f.id) === image.artifactId);
    if (image.alt) parent.append(el("small", "", image.alt));
    if (!file) parent.append(el("small", "", t("Image unavailable", "Obraz niedostępny")));
    else if (remaining.delete(file)) parent.append(...files([file], message.ref, save && links.messages));
  });
  root.append(...files([...remaining], message.ref, save && links.messages));
  if (!message.text?.trim() && !root.childElementCount) root.append(el("small", "no-content", t("Empty message", "Pusta wiadomość")));
  return root;
}

const plural = new Intl.PluralRules("pl");

function TurnChanges({ changes, time, links }) {
  const { count, runId } = changes;
  const files = t(count === 1 ? "file" : "files", { one: "plik", few: "pliki", many: "plików" }[plural.select(count)]);
  return <button className="result-row" onClick={() => links.openChanges(runId)}>
    <Layers /><span className="grow">{t("Changes this turn", "Zmiany w tej turze")}
      <small>{count} {files} · <TimelineRowTimestamp createdAt={time} /></small></span><Counts item={changes} />
  </button>;
}

// The engine explains a failed turn in its own words, so they stay behind a disclosure.
function Failure({ message, flags }) {
  const { id, text, createdAt, error: { cause, resetAt, retryMessageId } } = message;
  const label = cause === "usage_limit" ? t("Limit reached", "Limit osiągnięty") : t("Something went wrong", "Coś poszło nie tak");
  return <article className="system-card failure stack" tabIndex={-1} data-message={id} aria-label={label}>
    <div className="row wrap">
      <TriangleAlert size={16} aria-hidden="true" /><strong>{label}</strong><TimelineRowTimestamp createdAt={createdAt} />
    </div>
    {resetAt && <div>{t("Renews ", "Odnowi się: ") + new Date(resetAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</div>}
    <details><summary>{t("Details", "Szczegóły")}</summary><div dir="auto">{text}</div></details>
    {retryMessageId && !flags.readOnly && <button className="secondary" disabled={flags.offline}
      onClick={e => run(e.currentTarget, () => request("retryTet", { messageId: id }))}>{t("Try again", "Spróbuj ponownie")}</button>}
  </article>;
}

const editLabel = t("Edit from here", "Wróć i popraw");

function editFromHere(message, links) {
  const files = el("input");
  files.type = "checkbox";
  const children = [el("p", "", t("This message and everything after it will disappear from the thread. Files stay as they are.",
    "Ta wiadomość i wszystko po niej zniknie z wątku. Pliki pozostaną bez zmian."))];
  if (message.rewind.files) children.push(el("label", "row", files, t(
    "Also restore workspace files. This undoes your own later edits too.",
    "Przywróć też pliki w katalogu roboczym. Cofnie to również Twoje późniejsze zmiany.")));
  confirm(editLabel, children, editLabel, () => links.restore(message, { rewind: files.checked }), true);
}

export const Message = memo(function Message({ message, flags, links, focus }) {
  const { files, historical, quote, text, memory, citations, streaming, point } = message;
  const { reminder, update } = message;
  if (reminder || update) {
    const Icon = update ? TriangleAlert : Bell;
    const label = update ? t("Nostreka update", "Aktualizacja Nostreki") : t("Reminder", "Przypomnienie");
    const state = update && {
      failed: t("Failed", "Nieudane"),
      stalled: t("Unconfirmed after 30 min online", "Brak potwierdzenia po 30 min online"),
      offline: t("Offline for 24 h", "Offline od 24 godz."),
    }[update.state];
    return <article className="system-card" tabIndex={-1} data-message={message.id} aria-label={label}>
      <div className="row wrap">
        <Icon size={16} aria-hidden="true" /><strong>{label}</strong>
        {update?.build != null && <span>· {t("Build", "Wersja")} {update.build}</span>}
        {state && <span>· {state}</span>}
        {reminder?.late && <span>{t("· late", "· spóźnione")}</span>}
        <TimelineRowTimestamp createdAt={message.createdAt} />
      </div>
      <div dir="auto">{text}</div>
    </article>;
  }
  if (message.error) return <Failure message={message} flags={flags} />;
  const { group } = message;
  const active = !historical && !flags.isDocument;
  const kind = flags.isDocument ? "document-part" : group ? "participant" :
    active && (message.agent || message.scheduled) ? "peer" : message.role;
  const canReply = active && !message.queuedRunId && message.ref?.threadId === flags.threadId;
  const save = flags.libraryAvailable && !flags.offline && !streaming;
  const writable = !flags.readOnly && !flags.offline && !streaming && !historical;
  const canReact = writable && message.role === "assistant" && message.canReact !== false;
  const page = files?.length === 1 && files[0];
  const before = (group || (historical ? message.replyTo?.messageId : message.reply) || quote ||
    message.quoteSource || (point && active)) && <>
    {group && <strong className="speaker">{message.author}{message.ambiguousAuthor && t(" · Author uncertain", " · Autor niepewny")}</strong>}
    {historical && message.replyTo?.messageId &&
      <Record identity={JSON.stringify(message.replyTo)} render={() => originalReply(message)} />}
    {message.reply && !historical && <ReplyQuote reply={message.reply} jump={links.jump} />}
    {(quote || message.quoteSource) && <blockquote>{[quote, message.quoteSource].filter(Boolean).join("\n")}</blockquote>}
    {point && active && <button className="feedback" onClick={e => run(e.currentTarget, () => links.openPoint(point))}>
      <MapPin /><span className="truncate">{point.label}</span> ({point.x}, {point.y})
    </button>}
  </>;
  const media = historical ?
    <Record identity={JSON.stringify([message, save])} render={() => Historical({ message, save, links })} /> :
    files?.length > 0 && <div className="media row wrap">
      {files.map(file => <Attachment key={fileKey(file.ref)} file={file} links={links} save={save}
        reply={active && message.role === "assistant" && message.ref?.source === "seszat" &&
          <TimelineRowTimestamp createdAt={message.createdAt} />} />)}
    </div>;
  const pointed = message.selected?.filter(file => !file.attached);
  const after = (pointed?.length > 0 || message.turnChanges || (memory && !historical) || citations?.length > 0) && <>
    {pointed?.length > 0 && <div className="row wrap pointed-files" role="group" aria-label={t("Chosen files", "Wybrane pliki")}>
      {pointed.map((file, i) => <button key={i} className="accent" title={file.name} onClick={e => run(e.currentTarget, () => request("openSpace", { spaceId: file.space,
        show: { tab: "files", file: file.collection === "folder" ? { path: file.name } : { id: file.itemId, versionId: file.revisionId } } }))}>
        <FileText /><span className="truncate">{file.name.split("/").at(-1)}{file.version ? " · v" + file.version : ""}</span></button>)}
    </div>}
    {message.turnChanges && <TurnChanges changes={message.turnChanges} time={message.createdAt} links={links} />}
    {memory && !historical && <>
      {memory.answer && <details className="memory"><summary>{t("Memory answer", "Odpowiedź z pamięci")}</summary>
        <Markdown text={memory.answer} /></details>}
      {memory.gaps.map((gap, i) => <small className="warning" key={i}>{gap}</small>)}
    </>}
    {citations?.map((hit, i) => <Record key={i} identity={JSON.stringify(hit)} render={() => result(hit)} />)}
  </>;
  const status = <>
    {message.notificationId && <button className="accent" disabled={flags.offline}
      onClick={e => run(e.currentTarget, () => request("readNotification", { id: message.notificationId }))}>
      <Bell />{t("Mark as read", "Oznacz jako przeczytane")}</button>}
    {message.queuedRunId && <div className="queue-actions row wrap">
      <small>{message.held ? t("Not sent", "Nie wysłano") : t("Queued", "W kolejce")}</small>
      {writable && <>
        <button className="accent" onClick={e => run(e.currentTarget, () => links.restore(message))}>
          {t("Withdraw and edit", "Wycofaj i edytuj")}
        </button>
        <button onClick={e => run(e.currentTarget, () => links.restore(message, { withdrawOnly: true }))}>
          {t("Withdraw", "Wycofaj")}
        </button>
      </>}
    </div>}
    {writable && message.failed && (text || files?.length > 0 || message.reply || quote || message.quoteSource) &&
      <button className="accent" onClick={e => run(e.currentTarget, () => links.restore(message))}>
        {t("Restore to draft", "Przywróć do szkicu")}
      </button>}
  </>;
  const actions = <>
    {writable && flags.canFork && message.rewind && <Tool icon={Pencil} label={editLabel}
      action={() => editFromHere(message, links)} />}
    {writable && flags.canRetry && message.retryRunId && <Tool icon={RotateCcw}
      label={t("Try again", "Ponów")}
      action={() => request("retryMessage", { messageId: message.id, runId: message.retryRunId })} />}
    {writable && flags.canFork && message.forkRunId && <Tool icon={GitFork}
      label={t("Fork from this response", "Utwórz wątek od tej odpowiedzi")}
      action={() => request("forkThread", { messageId: message.id, runId: message.forkRunId })} />}
    {!group && kind !== "peer" && message.author && !["You", "Assistant"].includes(message.author) &&
      <small>{message.author}</small>}
    {historical && <Record identity={JSON.stringify(message.reactions)} render={() => oldReactions(message)} />}
    {canReact ? <Tool icon={!message.reaction && Smile}
      className={message.reaction ? "selected" : ""}
      label={message.reaction ? t("Change or remove reaction ", "Zmień lub usuń reakcję ") + message.reaction :
        t("React to message", "Zareaguj na wiadomość")}
      action={() => react(message)}>{message.reaction}</Tool> :
      message.reaction && !message.reactions?.length && <span className="selected">{message.reaction}</span>}
    {save && text && <Tool icon={Bookmark} label={t("Save as note", "Zapisz jako notatkę")} action={() => note(text, message.ref)} />}
    {save && writable && flags.feeds?.length > 0 &&
      <Tool icon={Bell} label={t("Ask Tet to watch a release", "Poproś Teta o śledzenie wydania")} action={() => addWatch(flags, message)} />}
  </>;

  let row;
  if (active && message.eventId?.startsWith("integration/")) {
    row = <><strong className="speaker">{text}</strong>{media}<TimelineRowTimestamp createdAt={message.createdAt} /></>;
  } else if (active && message.eventId?.startsWith("integration-setup/")) {
    const id = message.eventId.slice("integration-setup/".length);
    row = <section className="system-card stack">
      <strong dir="auto">{text}</strong>
      <button className="primary" disabled={flags.offline || flags.readOnly}
        onClick={e => run(e.currentTarget, () => request("openIntegrationSettings", { id }))}>
        {t("Open integrations", "Otwórz integracje")}</button>
      {status}
    </section>;
  } else if (active && message.eventId?.startsWith("collection/")) {
    const id = message.eventId.slice("collection/".length);
    row = <CollectionCard id={id} text={text} revision={flags.collections?.[id]} disabled={flags.offline || flags.readOnly} status={status} />;
  } else if (active && message.eventId?.startsWith("entrusted/")) {
    const id = message.eventId.slice("entrusted/".length);
    const split = text.indexOf("\n");
    const title = split < 0 ? text : text.slice(0, split);
    const scope = split < 0 ? "" : text.slice(split + 1);
    const live = flags.entrusted?.find(item => item.id === id);
    const ended = Array.isArray(flags.entrusted) && !live;
    row = <section className="system-card stack">
      <small>{t("Entrusted matter", "Powierzona sprawa")}</small>
      <strong dir="auto">{title}</strong>
      {scope && <p dir="auto">{scope}</p>}
      {ended ? <small>{t("Ended", "Zakończono pilnowanie")}</small> :
        <button className="danger" disabled={flags.offline || flags.readOnly}
          onClick={e => run(e.currentTarget, () => request("changeReminder", { id, action: "cancel", revision: live?.revision, spaceId: live?.spaceId }))}>
          {t("Stop watching", "Zakończ pilnowanie")}</button>}
      {status}
    </section>;
  } else if (active && /^sent-(ask|answer):/.test(message.eventId)) {
    const split = text.indexOf("\n");
    const question = message.eventId.startsWith("sent-ask:");
    row = <section className="person-receipt">
      <small>{question ? t("Question", "Pytanie") : t("Reply", "Odpowiedź")} → <bdi>{text.slice(0, split)}</bdi></small>
      <div dir="auto">{text.slice(split + 1)}</div>
    </section>;
  } else if (active && message.guidance) {
    row = <GuidanceCard change={message.guidance} state={links.guidanceState()} />;
  } else if (active && kind === "assistant" && page?.publishedHeight && !page.missing) {
    row = <InlinePage file={page} links={links} save={save} writable={writable} />;
  } else if (active && (kind === "user" || kind === "peer")) {
    row = <UserTimelineRow message={message} links={links} focus={focus} before={before} media={media}
      after={after} status={status} actions={actions} />;
  } else if (active && kind === "assistant") {
    row = <AssistantTimelineRow message={message} links={links} before={before} media={media} after={after}
      onReplyToResponse={canReply ? links.reply : undefined} status={status} actions={actions} />;
  } else {
    row = <>
      <div className={"body" + (streaming ? " streaming" : "")} dir="auto">
        {before}
        {text?.trim() && <Markdown text={text} streaming={streaming} links={active ? links : null} source={message.ref} />}
        {media}
        {after}
      </div>
      {status}
      {!streaming && <div className={"row meta" + (message.reaction || historical ? " marked" : "")}>
        <TimelineRowTimestamp createdAt={message.createdAt} />
        {historical && !flags.isDocument && <small>{t("History", "Historia")}</small>}
        {actions}
        {text && <MessageCopyButton text={text} />}
      </div>}
    </>;
  }
  return <>
    {message.freshContext && <p className="session-start" role="separator">
      {t("New session. The model doesn’t see earlier messages.", "Nowa sesja. Model nie widzi wcześniejszych wiadomości.")}</p>}
    <article className={kind} tabIndex={-1} data-message={message.id} aria-label={message.author}
      data-reply={canReply ? "" : undefined}>{row}</article>
    {message.consultations?.map(check => <Consultation key={check.id} check={check} links={links} />)}
  </>;
}, (a, b) => {
  if (a.links !== b.links || a.focus !== b.focus || a.signature !== b.signature) return false;
  if (a.message === b.message) return true;
  // Snapshots recreate rows. Compare long answers directly instead of serializing them on every token.
  const { text, ...before } = a.message;
  const { text: next, ...after } = b.message;
  return text === next && JSON.stringify(before) === JSON.stringify(after);
});
