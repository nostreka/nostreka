// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useState } from "react";
import { Reply } from "lucide-react";
import { run, t } from "./ui.js";

export function ReplySelection({ scroll, composer }) {
  const [reply, setReply] = useState(null);
  useLayoutEffect(() => {
    function selected() {
      const selection = document.getSelection();
      const node = selection?.anchorNode;
      const body = node && !selection.isCollapsed && selection.rangeCount === 1 &&
        (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest("article[data-reply] .body > .markdown");
      if (!body || !scroll.current.contains(body) || !body.contains(selection.focusNode)) {
        setReply(null);
        return;
      }
      const text = selection.toString().trim();
      setReply(text ? { messageId: body.closest("article").dataset.message, text } : null);
    }
    document.addEventListener("selectionchange", selected);
    return () => document.removeEventListener("selectionchange", selected);
  }, [scroll]);
  return reply && <button className="reply-selection" onPointerDown={event => event.preventDefault()}
    onClick={() => {
      document.getSelection()?.removeAllRanges();
      composer.current?.reply(reply);
    }}><Reply />{t("Reply with quote", "Odpowiedz z cytatem")}</button>;
}

export function ReplyQuote({ reply, jump }) {
  const label = t("Go to original message", "Przejdź do oryginalnej wiadomości");
  return <button className="reply-quote grow" title={label} aria-label={label + " · " + reply.text}
    onClick={event => run(event.currentTarget, () => jump(reply.messageId))}>
    <Reply aria-hidden="true" /><span dir="auto">{reply.text}</span>
  </button>;
}
