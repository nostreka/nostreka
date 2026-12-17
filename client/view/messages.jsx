// SPDX-License-Identifier: MPL-2.0
import { memo, useLayoutEffect, useState } from "react";
import { ArrowUpRight, Bell, Bookmark, ChevronDown, Layers, MapPin, MessagesSquare, Smile } from "lucide-react";
import { date, el, request, run, t } from "./ui.js";
import { addWatch, files, note, react, result } from "./content.js";
import { oldReactions, originalReply, records } from "./history.js";
import { CopyText, openReference, Record, Tool } from "./controls.jsx";
import { Markdown } from "./markdown.jsx";
import { ReplyQuote } from "./replies.jsx";
import { Attachment, fileKey, InlinePage } from "./artifacts.jsx";
import { Counts } from "./work.jsx";

const clock = new Intl.DateTimeFormat(navigator.language, { hour: "2-digit", minute: "2-digit" });
const calendar = new Intl.DateTimeFormat(navigator.language,
  { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function Timestamp({ time }) {
  const full = date(time);
  if (!full) return null;
  const value = new Date(time);
  const recent = value.toDateString() === new Date().toDateString();
  return <time dateTime={time} title={full}>{(recent ? clock : calendar).format(value)}</time>;
}

// Adapted from TimelineUserMessageRow (MIT, see seszat/T3-LICENSE).
// Thread navigation and unfolding must stay two independent targets.
function AgentHeader({ message, expanded, toggleAgent }) {
  const senderRef = message.agentRef;
  const senderLabel = message.author;
  const foldSummary = (message.text || "").split(/\r?\n/).find(line => line.trim().length > 0)?.trim()
    || message.files?.[0]?.name || message.quote || "Message";
  return <>
    <div className="peer-author row">
      <MessagesSquare aria-hidden="true" />
      {senderLabel !== "Agent" && <span>{t("Agent from thread", "Agent z wątku")}</span>}
      {senderRef ? <button type="button" onClick={e => run(e.currentTarget, () => openReference(senderRef))}>
        <span className="truncate">{senderLabel}</span><ArrowUpRight aria-hidden="true" />
      </button> : <strong className="truncate">{senderLabel}</strong>}
    </div>
    <button type="button" aria-label={senderLabel + " · " + foldSummary.slice(0, 180)}
      aria-expanded={expanded} onClick={toggleAgent} className="peer-summary">
      <Timestamp time={message.createdAt} />
      <span className="grow truncate">{!expanded && foldSummary.normalize("NFC")}</span>
      <ChevronDown aria-hidden="true" />
    </button>
  </>;
}

function Historical({ message, save, links }) {
  const remaining = new Set(message.files);
  const root = el("div", "stack");
  records(root, message, (parent, image) => {
    if (!image?.artifactId) return;
    const file = message.files?.find(f => (f.ref?.fileId ?? f.id) === image.artifactId);
    if (image.alt) parent.append(el("small", "", image.alt));
    if (!file) parent.append(el("small", "", "Image unavailable"));
    else if (remaining.delete(file)) parent.append(...files([file], message.ref, save && links.messages));
  });
  root.append(...files([...remaining], message.ref, save && links.messages));
  if (!message.text?.trim() && !root.childElementCount) root.append(el("small", "no-content", "Empty message"));
  return root;
}

const plural = new Intl.PluralRules("pl");

function TurnChanges({ changes, time, links }) {
  const { count, runId } = changes;
  const files = t(count === 1 ? "file" : "files", { one: "plik", few: "pliki", many: "plików" }[plural.select(count)]);
  return <button className="result-row" onClick={() => links.openChanges(runId)}>
    <Layers /><span className="grow">{t("Changes this turn", "Zmiany w tej turze")}
      <small>{count} {files} · <Timestamp time={time} /></small></span><Counts item={changes} />
  </button>;
}

function MessageBody({ message, flags, links, group }) {
  const { files, historical, quote, text, memory, citations, streaming, point } = message;
  const save = flags.libraryAvailable && !flags.offline && !streaming;
  const writable = !flags.readOnly && !flags.offline && !streaming && !historical;
  const canReact = writable && message.role === "assistant" && message.canReact !== false;
  const active = !historical && !flags.isDocument;
  const page = files?.length === 1 && files[0];
  if (active && message.role === "assistant" && page?.publishedHeight && !page.missing) {
    return <InlinePage file={page} links={links} save={save} writable={writable} />;
  }
  return <>
    <div className={"body" + (streaming ? " streaming" : "")} dir="auto">
      {group && <strong className="speaker">{message.author}{message.ambiguousAuthor && " · Author uncertain"}</strong>}
      {historical && message.replyTo?.messageId &&
        <Record identity={JSON.stringify(message.replyTo)} render={() => originalReply(message)} />}
      {message.reply && !historical && <ReplyQuote reply={message.reply} jump={links.jump} />}
      {(quote || message.quoteSource) && <blockquote>{[quote, message.quoteSource].filter(Boolean).join("\n")}</blockquote>}
      {point && active && <button className="feedback" onClick={e => run(e.currentTarget, () => links.openPoint(point))}>
        <MapPin /><span className="truncate">{point.label}</span> ({point.x}, {point.y})
      </button>}
      {text?.trim() && <Markdown text={text} streaming={streaming} links={active ? links : null} source={message.ref} />}
      {historical ? <Record identity={JSON.stringify([message, save])} render={() => Historical({ message, save, links })} /> :
        files?.length > 0 && <div className="media row wrap">
          {files.map(file => <Attachment key={fileKey(file.ref)} file={file} links={links} save={save}
            reply={active && message.role === "assistant" && message.ref?.source === "seszat" &&
              <Timestamp time={message.createdAt} />} />)}
        </div>}
      {message.turnChanges && <TurnChanges changes={message.turnChanges} time={message.createdAt} links={links} />}
      {memory && !historical && <>
        {memory.answer && <details className="memory"><summary>Memory answer</summary>
          <Markdown text={memory.answer} /></details>}
        {memory.gaps.map((gap, i) => <small className="warning" key={i}>{gap}</small>)}
      </>}
      {citations?.map((hit, i) => <Record key={i} identity={JSON.stringify(hit)} render={() => result(hit)} />)}
    </div>
    {message.notificationId && <button className="accent" disabled={flags.offline}
      onClick={e => run(e.currentTarget, () => request("readNotification", { id: message.notificationId }))}>
      <Bell />{t("Mark as read", "Oznacz jako przeczytane")}</button>}
    {message.queuedRunId && <div className="queue-actions row wrap">
      <small>{t("Queued", "W kolejce")}</small>
      {writable && <>
        <button className="accent" onClick={e => run(e.currentTarget, () => links.restore(message))}>
          {t("Withdraw and edit", "Wycofaj i edytuj")}
        </button>
        <button onClick={e => run(e.currentTarget, () => links.restore(message, true))}>
          {t("Withdraw", "Wycofaj")}
        </button>
      </>}
    </div>}
    {writable && message.failed && (text || files?.length > 0 || message.reply || quote || message.quoteSource) &&
      <button className="accent" onClick={e => run(e.currentTarget, () => links.restore(message))}>
        {t("Restore to draft", "Przywróć do szkicu")}
      </button>}
    {!streaming && <div className={"row meta" + (message.reaction || historical ? " marked" : "")}>
      {!message.agent && <small>{!group && message.author && !["You", "Assistant"].includes(message.author) &&
        message.author + " · "}<Timestamp time={message.createdAt} />
        {historical && !flags.isDocument && " · History"}</small>}
      {historical && <Record identity={JSON.stringify(message.reactions)} render={() => oldReactions(message)} />}
      {canReact ? <Tool icon={!message.reaction && Smile}
        className={message.reaction ? "selected" : ""}
        label={message.reaction ? "Change or remove reaction " + message.reaction : "React to message"}
        action={() => react(message)}>{message.reaction}</Tool> :
        message.reaction && !message.reactions?.length && <span className="selected">{message.reaction}</span>}
      {text && <CopyText text={text} />}
      {save && text && <Tool icon={Bookmark} label="Save as note" action={() => note(text, message.ref)} />}
      {save && writable && flags.feeds?.length > 0 &&
        <Tool icon={Bell} label="Ask Tet to watch a release" action={() => addWatch(flags, message)} />}
    </div>}
  </>;
}

export const Message = memo(function Message({ message, flags, links, focus }) {
  const [expanded, setExpanded] = useState(focus);
  useLayoutEffect(() => { if (focus) setExpanded(true); }, [focus]);
  const group = message.historical && flags.recordKind === "group-chat";
  const peer = message.agent && !message.historical;
  const kind = flags.isDocument ? "document-part" : group ? "participant" : peer ? "peer" : message.role;
  return <article className={kind} tabIndex={-1} data-message={message.id} aria-label={message.author}
    data-reply={!message.historical && !message.queuedRunId &&
      message.ref?.threadId === flags.threadId ? "" : undefined}>
    {peer && <AgentHeader message={message} expanded={expanded} toggleAgent={() => setExpanded(!expanded)} />}
    {(!peer || expanded) && <MessageBody message={message} flags={flags} links={links} group={group} />}
  </article>;
}, (a, b) => {
  if (a.links !== b.links || a.focus !== b.focus || a.signature !== b.signature) return false;
  if (a.message === b.message) return true;
  // Snapshots recreate rows. Compare long answers directly instead of serializing them on every token.
  const { text, ...before } = a.message;
  const { text: next, ...after } = b.message;
  return text === next && JSON.stringify(before) === JSON.stringify(after);
});
