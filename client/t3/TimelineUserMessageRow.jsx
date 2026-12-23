// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/TimelineUserMessageRow.tsx and useTallEnoughToFold.ts.
// See seszat/T3-LICENSE.
import { memo, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRightIcon, CalendarClockIcon, MessagesSquareIcon } from "lucide-react";
import tet from "../../overlay/src/zen/images/tet.svg";
import { useMessageFold } from "../view/message-fold.jsx";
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

// An answer to a question reads as the question asked and what the person said to it.
function MessageText({ message, links }) {
  const { answers, text, streaming, ref } = message;
  if (!answers) return <Markdown text={text} streaming={streaming} links={links} source={ref} user />;
  return <div className="stack">{answers.map(({ question, answer }, index) => <div className="stack" key={index}>
    <blockquote>{question}</blockquote>
    {answer && <Markdown text={answer} links={links} source={ref} user />}
  </div>)}</div>;
}

function PeerMessage({ message, links, focus, before, media, after }) {
  const { agentRef, fromTet, scheduled, text } = message;
  const author = scheduled ? t("Scheduled task", "Zadanie cykliczne") : message.author;
  const Icon = scheduled ? CalendarClockIcon : MessagesSquareIcon;
  const fold = useMessageFold(text, links, { peer: true, focus });
  return <div data-user-message-bubble="">
    <div className="peer-author row">
      {fromTet ? <img src={tet} alt="" width="18" height="18" /> : <Icon aria-hidden />}
      {agentRef ? <button type="button" title={author} onClick={e => run(e.currentTarget, () => openReference(agentRef))}>
        <span className="truncate">{author}</span><ArrowUpRightIcon aria-hidden />
      </button> : <strong className="truncate">{author}</strong>}
      <TimelineRowTimestamp createdAt={message.createdAt} />
      {fold.close}
    </div>
    <div className="body" dir="auto">
      {media}{before}
      {text && fold.body(<MessageText message={message} links={links} />)}
      {after}
    </div>
  </div>;
}

export function UserTimelineRow({ message, links, focus, before, media, after, status, actions }) {
  const text = message.text?.trim();
  const peer = message.agent || message.scheduled;
  return <>
    <MessageAuthorHeading>{message.author || t("You", "Ty")}</MessageAuthorHeading>
    {!peer && media}
    {peer ? <PeerMessage {...{ message, links, focus, before, media, after }} /> :
      (text || before || after) && <div className="body" data-user-message-bubble="" dir="auto">
        {before}
        {text && <CollapsibleUserMessageBody focus={focus}>
          <MessageText message={message} links={links} />
        </CollapsibleUserMessageBody>}
        {after}
      </div>}
    {status}
    {!message.streaming && <div className="row meta">
      {!peer && <TimelineRowTimestamp createdAt={message.createdAt} />}
      <div className="row message-actions">
        {text && <MessageCopyButton text={message.text} />}
        {actions}
      </div>
    </div>}
  </>;
}
