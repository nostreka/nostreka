// SPDX-License-Identifier: MPL-2.0
// AssistantSelectionToolbar from T3 Code v0.1.16 (MIT, see seszat/T3-LICENSE).
import { useLayoutEffect, useRef, useState } from "react";
import { QuoteIcon, Reply } from "lucide-react";
import { isSelectionRectVisible, observeSelectionActions, resolveSelectionToolbarPosition } from "../t3/MessageSelection";
import { selectedText } from "../t3/ChatMarkdownClipboard";
import { run, t } from "./ui.js";

export function ReplySelection({ scroll, reply, comment }) {
  const [selection, setSelection] = useState(null);
  const toolbarRef = useRef(null);
  const file = !!comment;
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar?.offsetParent || !selection) return;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    });
    const origin = toolbar.offsetParent.getBoundingClientRect();
    toolbar.style.left = `${position.x - origin.left}px`;
    toolbar.style.top = `${position.y - origin.top}px`;
  }, [selection]);

  useLayoutEffect(() => {
    const viewport = scroll.current;
    const clear = () => setSelection(null);
    const update = () => {
      const native = document.getSelection();
      if (!native || native.isCollapsed || native.rangeCount !== 1) return clear();
      const range = native.getRangeAt(0);
      const node = range.commonAncestorContainer;
      const source = (node instanceof Element ? node : node.parentElement)?.closest(
        file ? ".document-reader > .column" :
          "article[data-reply] .body > .markdown, article[data-reply] [data-user-message-body] .markdown",
      );
      if (!source || !viewport.contains(source)) return clear();
      const rect = range.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      const text = selectedText(native).trim();
      if (!text || !isSelectionRectVisible(rect, [bounds])) return clear();
      const code = file && source.querySelector(":scope > pre");
      let line;
      if (code && code.contains(range.startContainer)) {
        const before = range.cloneRange();
        before.selectNodeContents(code);
        before.setEnd(range.startContainer, range.startOffset);
        line = before.toString().split("\n").length;
      }
      setSelection({
        line,
        reply: { messageId: source.closest("article").dataset.message, text },
        placement: { bounds, selection: rect, anchorLeft: source.getBoundingClientRect().left },
      });
    };
    const actions = observeSelectionActions({
      element: viewport, getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true, immediateMultiClick: true, onSelection: update, onDismiss: clear,
    });
    const focusActions = event => {
      const toolbar = toolbarRef.current;
      if (!toolbar || toolbar.contains(event.target) || event.key !== "Tab" || event.shiftKey ||
        event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      toolbar.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", focusActions, true);
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("keydown", focusActions, true);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
    };
  }, [scroll, file]);
  return selection && <button type="button" ref={toolbarRef} className="reply-selection"
    onPointerDown={event => event.preventDefault()} onClick={() => {
      document.getSelection()?.removeAllRanges();
      setSelection(null);
      if (comment) comment(selection.reply.text, selection.line);
      else reply(selection.reply);
    }}><QuoteIcon aria-hidden="true" />{file ? t("Comment", "Skomentuj") : t("Reply with quote", "Odpowiedz z cytatem")}</button>;
}

export function ReplyQuote({ reply, jump }) {
  const label = t("Go to original message", "Przejdź do oryginalnej wiadomości");
  return <button className="reply-quote grow" title={label} aria-label={label + " · " + reply.text}
    onClick={event => run(event.currentTarget, () => jump(reply.messageId))}>
    <Reply aria-hidden="true" /><span dir="auto">{reply.text}</span>
  </button>;
}
