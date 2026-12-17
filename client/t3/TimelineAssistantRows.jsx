// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/TimelineAssistantRows.tsx and lib/assistantTextSelection.ts.
// See seszat/T3-LICENSE.
import { ReplyIcon } from "lucide-react";
import { Tool } from "../view/controls.jsx";
import { Markdown } from "../view/markdown.jsx";
import { t } from "../view/ui.js";
import { MessageCopyButton } from "./MessageCopyButton.jsx";
import { MessageAuthorHeading, TimelineRowTimestamp } from "./TimelineRowParts.jsx";

const RESPONSE_OPENING_LENGTH = 300;

function readAssistantText(root) {
  const parts = [];
  let separator = false;
  function visit(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (separator && parts.length > 0) parts.push("\n");
      separator = false;
      parts.push(node.data);
      return;
    }
    if (!(node instanceof Element) || node.matches("[data-thread-find-ignore], svg, [hidden], [aria-hidden=true]")) return;
    const block = node.matches("blockquote, br, div, h1, h2, h3, h4, h5, h6, li, ol, p, pre, table, td, th, tr, ul");
    if (block) separator = true;
    for (const child of node.childNodes) visit(child);
    if (block) separator = true;
  }
  visit(root);
  return parts.join("").replace(/\n+/g, "\n").trim();
}

function captureAssistantMessageOpening(source, fallbackText) {
  const text = readAssistantText(source) || fallbackText.trim();
  let rawEnd = Math.min(text.length, RESPONSE_OPENING_LENGTH);
  if (/[\uD800-\uDBFF]/.test(text[rawEnd - 1])) rawEnd -= 1;
  return text.slice(0, rawEnd).trimEnd();
}

function AssistantReplyButton({ message, onReplyToResponse }) {
  if (!onReplyToResponse || !message.text?.trim()) return null;
  return <Tool icon={ReplyIcon} label={t("Reply to this response", "Odpowiedz na tę wiadomość")}
    onClick={event => {
      const source = event.currentTarget.closest("article").querySelector("[data-assistant-citation-source]");
      const text = captureAssistantMessageOpening(source, message.text);
      onReplyToResponse({ messageId: message.id, text });
    }} />;
}

function AssistantMessageMeta({ message, onReplyToResponse, actions }) {
  if (message.streaming) return null;
  return <div className={"row meta" + (message.reaction ? " marked" : "")}>
    {message.text?.trim() && <MessageCopyButton text={message.text} />}
    <AssistantReplyButton message={message} onReplyToResponse={onReplyToResponse} />
    {actions}
    <TimelineRowTimestamp createdAt={message.updatedAt ?? message.createdAt} />
  </div>;
}

export function AssistantTimelineRow({ message, links, onReplyToResponse, before, media, after, status, actions }) {
  const { text, streaming } = message;
  const messageText = !streaming && !media && !before && !after && !text?.trim()
    ? t("(empty response)", "(pusta odpowiedź)") : text;
  return <>
    <MessageAuthorHeading>{message.author || t("Assistant", "Asystent")}</MessageAuthorHeading>
    <div className={"body" + (streaming ? " streaming" : "")} dir="auto">
      {before}
      {messageText?.trim() && <Markdown text={messageText} streaming={streaming} streamingId={message.id}
        links={links} source={message.ref} previewMarkdownFences screenshots />}
      {media}
      {after}
    </div>
    {status}
    <AssistantMessageMeta message={message} onReplyToResponse={onReplyToResponse} actions={actions} />
  </>;
}
