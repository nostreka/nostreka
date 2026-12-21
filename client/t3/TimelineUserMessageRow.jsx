// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/TimelineUserMessageRow.tsx and useTallEnoughToFold.ts.
// See seszat/T3-LICENSE.
import { memo, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRightIcon, ChevronDownIcon, MessagesSquareIcon } from "lucide-react";
import { openReference } from "../view/controls.jsx";
import { Markdown } from "../view/markdown.jsx";
import { run, t } from "../view/ui.js";
import { MessageCopyButton } from "./MessageCopyButton.jsx";
import { MessageAuthorHeading, TimelineRowTimestamp } from "./TimelineRowParts.jsx";

// Measure the unclipped content. Opening the fold should at least double the visible text.
const FOLDED_HEIGHT_REM = 11;
function useTallEnoughToFold() {
  const ref = useRef(null);
  const [tallEnough, setTallEnough] = useState(false);
  useLayoutEffect(() => {
    const content = ref.current;
    const observer = new ResizeObserver(entries => {
      const height = entries.at(-1)?.borderBoxSize[0]?.blockSize ?? content.offsetHeight;
      const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setTallEnough(height >= FOLDED_HEIGHT_REM * 2 * remPx);
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  return { ref, tallEnough };
}

export const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody({ focus, children }) {
  const [expanded, setExpanded] = useState(focus);
  useLayoutEffect(() => { if (focus) setExpanded(true); }, [focus]);
  const { ref, tallEnough: canCollapse } = useTallEnoughToFold();
  const isCollapsed = canCollapse && !expanded;
  return <div>
    <div data-user-message-body="true" data-user-message-collapsed={isCollapsed}
      onFocusCapture={() => { if (isCollapsed) setExpanded(true); }}>
      <div ref={ref}>{children}</div>
    </div>
    {canCollapse && <div data-user-message-footer="true">
      <button type="button" aria-expanded={expanded} data-scroll-anchor-ignore=""
        onClick={() => setExpanded(value => !value)}>
        {expanded ? t("Show less", "Pokaż mniej") : t("Show full message", "Pokaż całą wiadomość")}
      </button>
    </div>}
  </div>;
});

function FoldedMessageHeader({ message, expanded, toggleAgent }) {
  const senderRef = message.agentRef;
  const senderLabel = message.author;
  const lines = (message.text || "").split(/\r?\n/);
  if (message.fromTet && lines.length > 1 && /^(Revision \d+ from Tet\. Keep the existing limits\.$|Tet delegated this matter\. This brief is revision 1 and the full scope\.)/.test(lines[0])) lines.shift();
  const foldSummary = lines.find(line => line.trim().length > 0)?.trim()
    || message.files?.[0]?.name || message.quote || t("Message", "Wiadomość");
  return <>
    <div className="peer-author row">
      <MessagesSquareIcon aria-hidden="true" />
      {!message.fromTet && senderLabel !== "Agent" && <span>{t("Agent from thread", "Agent z wątku")}</span>}
      {message.fromTet ? <strong>Tet → {message.adopted ? "agent" : t("helper", "pomocnik")}</strong> : senderRef ? <button type="button" onClick={e => run(e.currentTarget, () => openReference(senderRef))}>
        <span className="truncate">{senderLabel}</span><ArrowUpRightIcon aria-hidden="true" />
      </button> : <strong className="truncate">{senderLabel}</strong>}
    </div>
    <button type="button" aria-label={`${senderLabel} · ${foldSummary.slice(0, 180)}`}
      aria-expanded={expanded} data-scroll-anchor-ignore="" onClick={toggleAgent} className="peer-summary">
      <TimelineRowTimestamp createdAt={message.createdAt} />
      <span className="grow truncate">{!expanded && foldSummary.normalize("NFC")}</span>
      <ChevronDownIcon aria-hidden="true" />
    </button>
  </>;
}

export function UserTimelineRow({ message, links, focus, before, media, after, status, actions }) {
  const folded = message.agent;
  const [expanded, setExpanded] = useState(focus);
  useLayoutEffect(() => { if (focus) setExpanded(true); }, [focus]);
  const text = message.text?.trim() && <Markdown text={message.text} streaming={message.streaming}
    links={links} source={message.ref} user />;
  const showBody = text || before || after;
  return <>
    <MessageAuthorHeading>{message.author || t("You", "Ty")}</MessageAuthorHeading>
    {!folded && media}
    {folded ? <div data-user-message-bubble="">
      <FoldedMessageHeader message={message} expanded={expanded} toggleAgent={() => setExpanded(value => !value)} />
      {expanded && <div className="body" dir="auto">{media}{before}{text}{after}</div>}
    </div> : showBody && <div className="body" data-user-message-bubble="" dir="auto">
      {before}
      {text && <CollapsibleUserMessageBody focus={focus}>{text}</CollapsibleUserMessageBody>}
      {after}
    </div>}
    {status}
    {(!folded || expanded) && !message.streaming && <div className="row meta">
      {!folded && <TimelineRowTimestamp createdAt={message.createdAt} />}
      <div className="row message-actions">
        {text && <MessageCopyButton text={message.text} />}
        {actions}
      </div>
    </div>}
  </>;
}
