// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/ComposerPromptEditorTiptap.tsx.
// See seszat/T3-LICENSE.

import { useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { useComposerCommandMenu } from "./ComposerCommandMenu.jsx";
import { composerExtensions, dropText, handleComposerKey, handleTextInput,
  insertClipboardText, replacePrompt, revealCaretInEditor, selectMarkdownOffset } from "./ComposerEditor";
import { buildDocJson, flatToMarkdown, flatToPm, markdownToFlat, pmToFlat,
  serializeEditorDoc, serializeSelection } from "./ComposerRichTextDoc";
import { isPasteAsTextShortcut, nextPastedTextFileName, pastedTextDisposition } from "./textPaste";
import { splitTransferredFiles } from "./workspaceFileDrop";
import { report, t } from "../view/ui.js";

function value(editor) {
  return serializeEditorDoc(editor.state.doc).value;
}

// From components/chat/composerPromptHistory.ts. The host already returns visible user text.
function buildComposerPromptHistoryEntries(messages) {
  const entries = [];
  for (const message of messages) {
    if (message.role !== "user" || message.author !== "You" || message.agent || message.queuedRunId) continue;
    const prompt = message.text?.trim();
    if (!prompt) continue;
    const entry = { id: message.id, prompt };
    if (entries.at(-1)?.prompt === prompt) entries.pop();
    entries.push(entry);
  }
  return entries;
}

function findActive(
  entries,
  position,
) {
  const byId = entries.findIndex((entry) => entry.id === position.entryId);
  if (byId >= 0) return byId;
  return entries.findLastIndex((entry) => entry.prompt === position.recalled);
}

function stepComposerPromptHistory(input) {
  const { entries, position, currentPrompt } = input;
  const activeIndex =
    position && position.recalled === currentPrompt ? findActive(entries, position) : -1;

  if (input.direction === "backward") {
    if (activeIndex < 0 && currentPrompt.length > 0) return null;
    const entry = entries[activeIndex < 0 ? entries.length - 1 : activeIndex - 1];
    if (!entry) return null;
    return entry;
  }

  if (activeIndex < 0) return null;
  const entry = entries[activeIndex + 1];
  if (!entry) return { prompt: "" };
  return entry;
}

function isCaretOnVisualEdge(editor, edge) {
  if (editor.isEmpty) return true;
  const { selection, doc } = editor.state;
  if (!selection.empty) return false;
  const map = serializeEditorDoc(doc);
  const cursor = flatToMarkdown(map, pmToFlat(map, selection.head));
  if ((edge === "start" ? map.value.slice(0, cursor) : map.value.slice(cursor)).includes("\n")) return false;
  const root = editor.view.dom;
  const caret = editor.view.coordsAtPos(selection.head);
  const element = edge === "start" ? root.firstElementChild : root.lastElementChild;
  const bounds = (element ?? root).getBoundingClientRect();
  const threshold = (caret.bottom - caret.top) / 2;
  return edge === "start" ? caret.top - bounds.top < threshold : bounds.bottom - caret.bottom < threshold;
}

export function ComposerPromptEditorTiptap({ ref, text, cursor, placeholder, readOnly, submit, edit,
  add, files, offline, suggestion, history, ariaLabel, commands, onCommands }) {
  const [dismissed, setDismissed] = useState(null);
  const offered = suggestion && suggestion.runId !== dismissed ? suggestion : null;
  const pasteAsText = useRef(0);
  const lastKeydownCode = useRef("");
  const recalled = useRef(null);
  const handlers = useRef(null);

  function accept(editor) {
    const { offered } = handlers.current;
    if (!offered || !editor.isEditable || editor.view.composing || value(editor)) return;
    setDismissed(offered.runId);
    replacePrompt(editor, offered.text);
    editor.commands.focus();
  }

  function recall(editor, key) {
    const { history } = handlers.current;
    const currentPrompt = value(editor);
    const position = recalled.current;
    if (!history || (currentPrompt && position?.recalled !== currentPrompt)) return false;
    const backward = key === "ArrowUp";
    if (!isCaretOnVisualEdge(editor, backward ? "start" : "end")) return false;
    const step = stepComposerPromptHistory({
      currentPrompt, position, direction: backward ? "backward" : "forward",
      entries: buildComposerPromptHistoryEntries(history),
    });
    if (!step) return false;
    replacePrompt(editor, step.prompt);
    recalled.current = step.id ? { entryId: step.id, recalled: value(editor) } : null;
    return true;
  }

  // The host remounts on draft replacement. Keep transactions and history in Tiptap between edits.
  const [options] = useState(() => ({
    content: buildDocJson(text),
    injectCSS: false,
    extensions: composerExtensions,
    enablePasteRules: false,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: {
        id: "draft", class: "composer-tiptap", role: "textbox", "data-testid": "composer-editor",
        "data-composer-rich-text": "true", "aria-multiline": "true", "aria-label": ariaLabel || placeholder,
        "aria-placeholder": placeholder,
      },
      handleDOMEvents: {
        keydown(_view, event) {
          lastKeydownCode.current = event.code;
          return false;
        },
      },
      handleKeyDown(view, event) {
        const editor = view.dom.editor;
        if (!editor.isEditable || event.defaultPrevented || view.composing || event.isComposing || event.keyCode === 229) return false;
        pasteAsText.current = isPasteAsTextShortcut(event, /Mac|iP(hone|ad)/.test(navigator.platform))
          ? performance.now() + 1000 : 0;
        if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
          if (handlers.current.commandMenu.keydown(event)) return true;
          const { offered } = handlers.current;
          if (offered && (event.key === "Escape" || event.key === "Tab") && !value(editor)) {
            if (event.key === "Tab") accept(editor);
            else setDismissed(offered.runId);
            event.stopPropagation();
            return true;
          }
          if ((event.key === "ArrowUp" || event.key === "ArrowDown") && recall(editor, event.key)) return true;
        }
        // ProseMirror replays mobile Enter with "Enter" instead of the software keyboard's empty code.
        if (event.key === "Enter" && !(event instanceof view.dom.ownerDocument.defaultView.KeyboardEvent)) {
          Object.assign(event, { code: lastKeydownCode.current });
        }
        // Enter may immediately follow an edit, before React has rendered the new draft.
        return handleComposerKey(editor, event, queue => handlers.current.submit(value(editor), queue));
      },
      handleTextInput,
      handleDrop: (view, event, _slice, moved) => dropText(view.dom.editor, event, moved),
      handlePaste(view, event) {
        const { add, files, offline } = handlers.current;
        const data = event.clipboardData;
        if (!data) return false;
        event.preventDefault();
        const text = data.getData("text/plain").replace(/\r\n?/g, "\n");
        const bypass = performance.now() < pasteAsText.current;
        pasteAsText.current = 0;
        const transfer = splitTransferredFiles(data);
        if (transfer.unreadyImages && (!bypass || !text)) {
          report(new Error(t("Wait for all images to load and paste again.", "Poczekaj na załadowanie zdjęć i wklej ponownie.")));
        } else if ((!bypass || !text) && transfer.files.length) {
          add(transfer.files);
        } else if (pastedTextDisposition({ text, canAttach: !offline, bypassAutoAttachment: bypass,
          wouldExceedInputLimit: value(view.dom.editor).length + text.length > 120000 }) === "attachment") {
          add([new File([text], nextPastedTextFileName(files.map(f => f.name)), { type: "text/plain" })]);
        } else if (text) {
          insertClipboardText(view.dom.editor, text, bypass);
        }
        return true;
      },
    },
    onUpdate({ editor }) {
      handlers.current.commandMenu.update(true);
      handlers.current.edit(value(editor));
    },
    onSelectionUpdate({ transaction }) {
      if (!transaction.docChanged) handlers.current.commandMenu.update(false);
    },
    onBlur() { handlers.current.commandMenu.close(); },
  }));
  const editor = useEditor(options);
  const commandMenu = useComposerCommandMenu(editor, commands, onCommands);
  handlers.current = { add, files, offline, edit, submit, offered, history, commandMenu };
  useLayoutEffect(() => {
    // Markdown markers are visible only at the caret. Restore by source offsets.
    if (cursor?.text !== text) {
      if (text) selectMarkdownOffset(editor, text, text.length);
    } else if (cursor.anchor === cursor.head) {
      selectMarkdownOffset(editor, text, cursor.head);
    } else {
      const map = serializeEditorDoc(editor.state.doc);
      const position = offset => flatToPm(map, markdownToFlat(map, offset));
      editor.commands.setTextSelection({ from: position(cursor.anchor), to: position(cursor.head) });
    }
    if (!cursor) return;
    return () => {
      const { selection, doc } = editor.state;
      const map = serializeEditorDoc(doc);
      cursor.text = map.value;
      cursor.anchor = flatToMarkdown(map, pmToFlat(map, selection.anchor));
      cursor.head = flatToMarkdown(map, pmToFlat(map, selection.head));
    };
  }, [editor, cursor]);
  useLayoutEffect(() => { editor.setEditable(!readOnly, false); }, [editor, readOnly]);
  useImperativeHandle(ref, () => ({
    focus() {
      editor.commands.focus(undefined, { scrollIntoView: false });
      revealCaretInEditor(editor);
    },
    prefix(text) {
      replacePrompt(editor, text + value(editor));
      editor.commands.focus("end");
    },
    // Dictated words are text, never Markdown, and get the spaces a person would type.
    insert(text) {
      if (!editor.isEditable || editor.view.composing || value(editor).length + text.length + 2 > 120000) return false;
      const { $from, $to } = editor.state.selection;
      const before = $from.parent.textBetween(0, $from.parentOffset, undefined, " ").at(-1);
      const after = $to.parent.textBetween($to.parentOffset, $to.parent.content.size, undefined, " ")[0];
      insertClipboardText(editor, (before && !/[\s([{"„«]/.test(before) ? " " : "") + text + (after && /[\p{L}\p{N}]/u.test(after) ? " " : ""), true);
      return editor.commands.focus();
    },
    append(text) {
      if (!editor.isEditable || editor.view.composing) return false;
      const before = value(editor);
      if (before.endsWith(text)) return editor.commands.focus("end");
      if (before.length + text.length + 2 > 120000) return false;
      replacePrompt(editor, before ? before + "\n" + text : text);
      return editor.commands.focus("end");
    },
  }));

  function handleCopyCut(event, cut) {
    if (cut && !editor.isEditable) return;
    const { from, to } = editor.state.selection;
    if (from === to) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", serializeSelection(editor.state.doc, from, to));
    if (cut) {
      editor.view.dispatch(editor.state.tr.deleteSelection().setMeta("uiEvent", "cut").scrollIntoView());
    }
  }

  return <>{commandMenu.menu}<div className="prompt">
    <EditorContent editor={editor} onCopyCapture={event => handleCopyCut(event, false)}
      onCutCapture={event => handleCopyCut(event, true)} />
    {!text && <div className={"text-placeholder" + (offered ? " suggestion" : "")}>
      <span className="truncate" dir="auto" role={offered ? "status" : undefined} title={offered?.text}>
        {offered?.text ?? placeholder}
      </span>
      {offered && <button type="button" tabIndex={-1} onClick={() => accept(editor)}
        aria-label={t("Use suggestion", "Wstaw podpowiedź")} onPointerDown={event => event.preventDefault()}
        title={t("Use suggestion (Tab) · Dismiss (Esc)", "Wstaw (Tab) · Odrzuć (Esc)")}>
        <kbd>⇥ Tab</kbd><span>{t("Use", "Wstaw")}</span>
      </button>}
    </div>}
  </div></>;
}
