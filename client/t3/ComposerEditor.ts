// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/ComposerPromptEditorTiptap.tsx.
// See seszat/T3-LICENSE.

import { Extension, InputRule, wrappingInputRule, type Editor, type JSONContent } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { ComposerCodeBlockNodeView } from "./ComposerCodeBlockNodeView.jsx";
import { composerCodeBlockHighlight } from "./ComposerCodeBlockHighlight.js";
import { Paragraph } from "@tiptap/extension-paragraph";
import StarterKit from "@tiptap/starter-kit";
import { newlineInCode, splitBlockKeepMarks } from "@tiptap/pm/commands";
import { closeHistory } from "@tiptap/pm/history";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  Fragment, Slice, type Node as ProseMirrorNode, type NodeType, type ResolvedPos,
} from "@tiptap/pm/model";
import { caretLineDirection, ComposerTextDirectionExtension } from "./ComposerTextDirection";
import { collapseShownMarkdownSource, ComposerMarkdownSourceExtension } from "./ComposerMarkdownSource";
import { MARKDOWN_SOURCE_MARK } from "./ComposerRichText";
import {
  buildDocJson, buildTiptapContent, ComposerBlockExtensions, ComposerCodeBlockExtension,
  ComposerListExtensions, convertBulletItemToTask, ComposerCodeExtension, ComposerBoldExtension,
  ComposerItalicExtension, ComposerStrikeExtension, ComposerTaskItemExtension, ComposerTaskListExtension,
  flatToMarkdown, flatToPm, markdownToFlat, pmToFlat, serializeEditorDoc, serializedMarkdownOffset,
  splitOrLiftListItem, surroundSelectionWithMark, stepCaretAcrossStyledEdge,
} from "./ComposerRichTextDoc";
import {
  convertCodeFenceOnEnter, exitCodeBlockOnClosingFence, exitCodeBlockOnTrailingBlankLines,
  indentCodeBlock, indentedNewlineInCodeBlock, selectionInOneCodeBlock,
} from "./ComposerCodeBlock";
import { listContinuationForEnter, listIndentForTab, listOutdentForTab } from "./ComposerListContinuation";
import { COMPOSER_UNDO_GROUP_DELAY, type ComposerChangeKind, groupUndoByChangeKind } from "./undoGrouping";

const SURROUND_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "'": "'",
  '"': '"',
  "“": "”",
  "`": "`",
  "<": ">",
  "«": "»",
  "*": "*",
  _: "_",
};

function listMarkerInputRule(find: RegExp, listType: "bulletList" | "orderedList"): InputRule {
  return new InputRule({
    find,
    handler: ({ state, range, match, chain }) => {
      const marker = match.groups?.marker ?? "-";
      const space = match.groups?.space ?? " ";
      const carried = match.groups?.carried ?? "";
      // Nested lists would serialize flat, so accept only top-level paragraphs.
      const $from = state.doc.resolve(range.from);
      if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
      const command = chain()
        .deleteRange(range)
        .wrapInList(
          listType,
          listType === "orderedList" ? { start: Number.parseInt(marker, 10) || 1 } : {},
        )
        .updateAttributes("listItem", { marker, space });
      (carried ? command.insertContent(carried) : command).run();
      return undefined;
    },
  });
}

const bulletToTaskInputRule = new InputRule({
  find: /^\[([ xX])\] $/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    const item = $from.node(-1);
    if ($from.parent.type.name !== "paragraph" || item?.type.name !== "listItem") return null;
    if (!["-", "*", "+"].includes((item.attrs as { marker?: string }).marker ?? "")) return null;
    const checked = (match[1] ?? " ").toLowerCase() === "x";
    chain()
      .command(({ tr }) => {
        convertBulletItemToTask(tr, range.from, range.to, checked);
        return true;
      })
      .run();
    return undefined;
  },
});

function taskInputRule(type: NodeType): InputRule {
  const rule = wrappingInputRule({
    find: /^- \[([ xX])\] $/,
    type,
    getAttributes: (match) => ({ checked: match[1]?.toLowerCase() === "x" }),
  });
  return new InputRule({
    find: rule.find,
    handler: (props) =>
      props.state.doc.resolve(props.range.from).depth === 1 ? rule.handler(props) : null,
  });
}

function hasAncestor($pos: ResolvedPos, name: string): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if ($pos.node(depth).type.name === name) return true;
  }
  return false;
}

const blockquoteInputRule = new InputRule({
  find: /^>(\s)$/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .wrapIn("blockquote", { prefix: `>${match[1] ?? " "}` })
      .run();
    return undefined;
  },
});

/** Require a space after *** or ___ to preserve bold typing. Lists and quotes cannot serialize rules. */
const horizontalRuleInputRule = new InputRule({
  find: /^(---|\*\*\*|___)\s?$/,
  handler: ({ state, range, match, chain }) => {
    const source = match[0] ?? "---";
    if (!source.startsWith("---") && !/\s$/.test(source)) return null;
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .setHorizontalRule()
      .command(({ tr }) => {
        const $pos = tr.selection.$from;
        const index = $pos.index(0) - 1;
        if (index < 0) return true;
        const rulePos = $pos.posAtIndex(index, 0);
        const rule = tr.doc.nodeAt(rulePos);
        if (rule?.type.name === "horizontalRule") {
          tr.setNodeMarkup(rulePos, undefined, { ...rule.attrs, source });
        }
        return true;
      })
      .run();
    return undefined;
  },
});

/** Require a space to preserve PR references; lists and quotes cannot serialize headings. */
const headingInputRule = new InputRule({
  find: /^(#{1,6})(\s)$/,
  handler: ({ state, range, match, chain }) => {
    const $from = state.doc.resolve(range.from);
    if ($from.parent.type.name !== "paragraph" || $from.depth !== 1) return null;
    chain()
      .deleteRange(range)
      .setNode("heading", { level: match[1]?.length ?? 1, space: match[2] ?? " " })
      .run();
    return undefined;
  },
});

const ComposerUndoGroupingExtension = Extension.create<
  Record<string, never>,
  { previous: ComposerChangeKind | null }
>({
  name: "composer-undo-grouping",
  addStorage() {
    return { previous: null };
  },
  dispatchTransaction({ transaction, next }) {
    this.storage.previous = groupUndoByChangeKind(transaction, this.storage.previous);
    next(transaction);
  },
});

export const composerExtensions = [
  StarterKit.configure({
    blockquote: false,
    bulletList: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    listItem: false,
    link: false,
    orderedList: false,
    underline: false,
    dropcursor: false,
    gapcursor: false,
    trailingNode: false,
    code: false,
    listKeymap: false,
    undoRedo: { newGroupDelay: COMPOSER_UNDO_GROUP_DELAY },
    italic: false,
    bold: false,
    strike: false,
    paragraph: false,
  }),
  // Ctrl/Cmd+click would node-select and outline the whole line (Wispr Flow holds Ctrl to dictate).
  Paragraph.extend({ selectable: false }),
  ComposerUndoGroupingExtension,
  ComposerTextDirectionExtension,
  ComposerMarkdownSourceExtension,
  ComposerItalicExtension,
  ComposerBoldExtension,
  ComposerStrikeExtension,
  ComposerCodeExtension,
  composerCodeBlockHighlight,
  ComposerCodeBlockExtension.extend({
    addNodeView() {
      return ReactNodeViewRenderer(ComposerCodeBlockNodeView, {
        // Tiptap shields only the button; header clicks would move ProseMirror's selection.
        stopEvent: ({ event }) =>
          event.target instanceof Element &&
          event.target.closest(".chat-markdown-codeblock-header") !== null,
      });
    },
    // Tiptap's fence rule allows unserializable lists/quotes; use top-level Enter instead.
    addInputRules() {
      return [];
    },
  }),
  ...ComposerBlockExtensions.map((extension) =>
    extension.name === "blockquote"
      ? extension.extend({
          addInputRules() {
            return [blockquoteInputRule];
          },
        })
      : extension.name === "horizontalRule"
        ? extension.extend({
            addInputRules() {
              return [horizontalRuleInputRule];
            },
          })
        : extension.name === "heading"
          ? extension.extend({
              addInputRules() {
                return [headingInputRule];
              },
            })
          : extension,
  ),
  ...ComposerListExtensions.map((extension) =>
    extension.name === "listItem"
      ? extension
      : extension.extend({
          addInputRules() {
            return this.name === "bulletList"
              ? [
                  listMarkerInputRule(/^(?<marker>[*+])(?<space>\s)$/, "bulletList"),
                  listMarkerInputRule(
                    /^(?<marker>-)(?<space>[ \t]+)(?<carried>[^\s[])$/,
                    "bulletList",
                  ),
                ]
              : [
                  listMarkerInputRule(
                    /^(?<marker>\d{1,9}[.)])(?<space>\s)$/,
                    "orderedList",
                  ),
                ];
          },
        }),
  ),
  ComposerTaskListExtension,
  ComposerTaskItemExtension.extend({
    addInputRules() {
      return [taskInputRule(this.type), bulletToTaskInputRule];
    },
  }),
];

export function insertClipboardText(editor: Editor, text: string, literalText = false, newLineAt?: number) {
  if (!text) return false;
  const { view } = editor;
  const { $from, from, to } = view.state.selection;
  const onNewLine = newLineAt !== undefined;
  const sourceType = view.state.schema.marks[MARKDOWN_SOURCE_MARK];
  if (!onNewLine && ($from.parent.type.spec.code || (sourceType?.isInSet($from.marks()) && !text.includes("\n")))) {
    view.dispatch(view.state.tr.insertText(text, from, to).setMeta("uiEvent", "paste").scrollIntoView());
    return true;
  }
  const $paste = onNewLine ? view.state.doc.resolve(newLineAt) : $from;
  const nested = ["listItem", "taskItem", "blockquote"].some((name) => hasAncestor($paste, name));
  const blocks = buildTiptapContent(text, { blocks: !nested, literalText }) as JSONContent[];
  const content = blocks.length === 1 && blocks[0]?.type === "paragraph" ? blocks[0].content ?? [] : blocks;
  if (!content.length) return false;
  return editor
    .chain()
    .command(({ tr }) => {
      tr.setMeta("uiEvent", "paste");
      if (onNewLine) {
        tr.insert(newLineAt, tr.doc.type.schema.nodes.paragraph!.create());
        tr.setSelection(TextSelection.create(tr.doc, newLineAt + 1));
      }
      return true;
    })
    // Pasted lines would split shown Markdown, so parse it first.
    .command(collapseShownMarkdownSource)
    .command(({ tr, commands }) => {
      const nodes = content.map((json) => tr.doc.type.schema.nodeFromJSON(json));
      if (nodes.length < 2 || !nodes.every((node) => node.isBlock)) {
        return commands.insertContent(content);
      }
      // Open paragraph edges join the caret's line and the text after it, as typed lines do.
      const open = (node: ProseMirrorNode) => (node.type.name === "paragraph" ? 1 : 0);
      tr.replaceSelection(
        new Slice(Fragment.from(nodes), open(nodes[0]!), open(nodes.at(-1)!)),
      );
      return true;
    })
    .command(({ tr }) => {
      // Move after a pasted rule so the next keystroke cannot replace it; add a trailing line
      // if needed.
      const { selection } = tr;
      if (!(selection instanceof NodeSelection) || !selection.node.isBlock) {
        return true;
      }
      if (!tr.doc.resolve(selection.to).nodeAfter?.isTextblock) {
        tr.insert(selection.to, tr.doc.type.schema.nodes.paragraph!.create());
      }
      tr.setSelection(TextSelection.create(tr.doc, selection.to + 1));
      return true;
    })
    .scrollIntoView()
    .run();
}

export function dropText(editor: Editor, event: DragEvent, moved: boolean) {
  const view = editor.view;
  const data = event.dataTransfer;
  // Files and drags that start inside the editor keep ProseMirror's own drop.
  if (moved || view.dragging || !data || data.files.length > 0) return false;
  const target = view.posAtCoords({ left: event.clientX, top: event.clientY });
  const text = data.getData("text/plain").replace(/\r\n?/g, "\n");
  if (!target || !text) return false;
  let pos = target.pos;
  const $target = view.state.doc.resolve(pos);
  if (!$target.parent.inlineContent) {
    // Between blocks, fill an adjacent empty paragraph (the padding of an empty composer) or start
    // a new line at the drop point; a nearby selection would replace or join a block.
    const isEmptyParagraph = (node: typeof $target.nodeAfter) =>
      node?.type.name === "paragraph" && node.content.size === 0;
    if (isEmptyParagraph($target.nodeAfter)) pos += 1;
    else if (isEmptyParagraph($target.nodeBefore)) pos -= 1;
    else {
      const index = $target.index();
      const paragraph = view.state.schema.nodes.paragraph!;
      // Between list items a paragraph does not fit; ProseMirror's drop adds an item there.
      if (!$target.parent.canReplaceWith(index, index, paragraph)) return false;
      view.focus();
      return insertClipboardText(editor, text, false, pos);
    }
  }
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  // Handling the drop skips ProseMirror's own focus call.
  view.focus();
  return insertClipboardText(editor, text);
}

export function handleTextInput(view: EditorView, from: number, to: number, text: string) {
  if (view.composing || text.length !== 1) return false;
  const closer = SURROUND_CLOSE[text];
  const { selection } = view.state;
  // Compose preedit updates replace a range even without a user selection.
  if (
    !closer ||
    !(selection instanceof TextSelection) ||
    selection.empty ||
    selection.from !== from ||
    selection.to !== to
  ) {
    return false;
  }
  // Do not wrap atoms or styled text; default replacement preserves marks.
  // Shown Markdown source is plain text, so typed delimiters wrap it.
  let touchesSpecial = false;
  view.state.doc.nodesBetween(from, to, (node) => {
    if (
      (node.isAtom && node.isInline && !node.isText) ||
      (node.isText && node.marks.some((mark) => mark.type.name !== MARKDOWN_SOURCE_MARK))
    ) {
      touchesSpecial = true;
      return false;
    }
    return true;
  });
  if (touchesSpecial) return false;
  const markTr = surroundSelectionWithMark(view.state, from, to, text);
  if (markTr) {
    view.dispatch(markTr);
    return true;
  }
  const tr = view.state.tr.insertText(closer, to).insertText(text, from);
  tr.setSelection(TextSelection.create(tr.doc, from + text.length, to + text.length));
  view.dispatch(tr);
  return true;
}

/** Placing the caret can show Markdown markers, so place it again in the shown source. */
export function selectMarkdownOffset(editor: Editor, source: string, offset: number): void {
  for (let pass = 0; pass < 2; pass += 1) {
    const map = serializeEditorDoc(editor.state.doc);
    const pos = flatToPm(
      map,
      markdownToFlat(map, serializedMarkdownOffset(source, map.value, offset)),
    );
    const { selection } = editor.state;
    if (pass > 0 && selection.empty && selection.from === pos) return;
    editor.commands.setTextSelection(pos);
  }
}

export function replacePrompt(editor: Editor, value: string, cursor = value.length) {
  const { state, view } = editor;
  const doc = state.schema.nodeFromJSON(buildDocJson(value));
  view.dispatch(closeHistory(state.tr).replaceWith(0, state.doc.content.size, doc.content));
  selectMarkdownOffset(editor, value, cursor);
  view.dispatch(editor.state.tr.scrollIntoView());
}

function applyListEdit(editor: Editor, event: KeyboardEvent) {
  const { doc, selection } = editor.state;
  if (!selection.empty || event.ctrlKey || event.metaKey || event.altKey) return false;
  const map = serializeEditorDoc(doc);
  const cursor = flatToMarkdown(map, pmToFlat(map, selection.from));
  const edit = event.key === "Enter" ? listContinuationForEnter : event.shiftKey ? listOutdentForTab : listIndentForTab;
  const change = edit(map.value, cursor, cursor);
  if (!change) return false;
  const value = map.value.slice(0, change.start) + change.replacement + map.value.slice(change.end);
  replacePrompt(editor, value, change.cursorAfter);
  return true;
}

export function handleComposerKey(editor: Editor, event: KeyboardEvent, submit: (queue: boolean) => void) {
  const { view } = editor;
  // In a right-to-left line the start is on the right.
  const backArrow = caretLineDirection(view.state) === "rtl" ? "ArrowRight" : "ArrowLeft";
  const boundary = event.metaKey
    ? event.key === "ArrowLeft" || event.key === "ArrowRight"
      ? "lineboundary"
      : event.key === "ArrowUp" || event.key === "ArrowDown"
        ? "documentboundary"
        : null
    : event.key === "Home" || event.key === "End"
      ? "lineboundary"
      : null;
  if (
    /Mac|iP(hone|ad)/.test(navigator.platform) &&
    boundary &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.isComposing
  ) {
    const selection = window.getSelection();
    if (
      selection?.anchorNode &&
      view.dom.contains(selection.anchorNode) &&
      typeof selection.modify === "function"
    ) {
      event.preventDefault();
      event.stopPropagation();
      const backward =
        event.key === "Home" || event.key === "ArrowUp" || event.key === backArrow;
      selection.modify(
        event.shiftKey ? "extend" : "move",
        backward ? "backward" : "forward",
        boundary,
      );
      if (selection.anchorNode && selection.focusNode) {
        const tr = view.state.tr.setSelection(
          TextSelection.create(
            view.state.doc,
            view.posAtDOM(selection.anchorNode, selection.anchorOffset),
            view.posAtDOM(selection.focusNode, selection.focusOffset),
          ),
        );
        // A marker has two caret stops at one document position. Keep
        // the outer stop when native navigation reaches a boundary.
        if (tr.selection.empty) {
          const { $head } = tr.selection;
          tr.setStoredMarks((backward ? $head.nodeBefore : $head.nodeAfter)?.marks ?? []);
        }
        view.dispatch(tr.scrollIntoView());
      }
      return true;
    }
  }
  if (
    ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.isComposing &&
    view.state.selection.empty
  ) {
    const { $from } = view.state.selection;
    const direction = event.key === "ArrowUp" || event.key === backArrow ? -1 : 1;
    const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
    // At document edges, Up/Down may cross markers without changing position; record the stop to
    // preserve the caret.
    const atDocumentEdge =
      $from.pos ===
      (direction === -1
        ? TextSelection.atStart(view.state.doc).from
        : TextSelection.atEnd(view.state.doc).to);
    // Visit the styled edge's other stop so the plain stop stays reachable.
    const step =
      horizontal || atDocumentEdge
        ? stepCaretAcrossStyledEdge(view.state, direction)
        : null;
    if (step) {
      event.preventDefault();
      event.stopPropagation();
      view.dispatch(step);
      return true;
    }
  }
  if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
    event.preventDefault();
    return true;
  }
  if (
    event.key === "Tab" &&
    !event.metaKey &&
    !event.ctrlKey &&
    selectionInOneCodeBlock(view.state)
  ) {
    event.preventDefault();
    event.stopPropagation();
    return indentCodeBlock(view.state, event.shiftKey ? "out" : "in", (tr) =>
      view.dispatch(tr),
    );
  }
  if (
    event.key === "Enter" &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.isComposing
  ) {
    if (selectionInOneCodeBlock(view.state)) {
      event.preventDefault();
      event.stopPropagation();
      const dispatch = (tr: typeof view.state.tr) => view.dispatch(tr.scrollIntoView());
      return (
        exitCodeBlockOnClosingFence(view.state, dispatch) ||
        exitCodeBlockOnTrailingBlankLines(view) ||
        indentedNewlineInCodeBlock(view.state, dispatch) ||
        newlineInCode(view.state, dispatch)
      );
    }
    if (convertCodeFenceOnEnter(view.state, (tr) => view.dispatch(tr))) {
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
  }
  if (event.key === "Tab") return applyListEdit(editor, event);
  if (event.key !== "Enter") return false;
  event.preventDefault();
  event.stopPropagation();
  const list = editor.isActive("taskItem") || editor.isActive("listItem");
  // A software keyboard uses Enter for a newline. Ctrl/Cmd+Enter still dispatches.
  const newline = event.shiftKey || event.altKey ||
    (!(event.ctrlKey || event.metaKey) && !event.code && matchMedia("(pointer: coarse)").matches);
  if (!newline) {
    if (!event.repeat) submit(event.ctrlKey || event.metaKey);
    return true;
  }
  if (list && splitOrLiftListItem(editor, collapseShownMarkdownSource)) return true;
  if (!list && applyListEdit(editor, event)) return true;
  if (hasAncestor(view.state.selection.$from, "blockquote") &&
      view.state.selection.$from.parent.content.size === 0 && editor.commands.lift("blockquote")) {
    return true;
  }
  // Parse shown Markdown first, or the split leaves each half with one delimiter.
  return editor.chain()
    .command(collapseShownMarkdownSource)
    .command(({ state, dispatch }) => splitBlockKeepMarks(state, dispatch))
    .scrollIntoView()
    .run();
}

/** Scrolls only the editor's own box: a mounting composer must not move the timeline or page. */
export function revealCaretInEditor(editor: Editor): void {
  const scroller = editor.view.dom;
  const caret = editor.view.coordsAtPos(editor.state.selection.head);
  const box = scroller.getBoundingClientRect();
  // Padding can be reserved for controls drawn over the box, such as mobile pending-answer actions.
  const style = getComputedStyle(scroller);
  const bottom = box.bottom - parseFloat(style.paddingBottom);
  const top = box.top + parseFloat(style.paddingTop);
  if (caret.bottom > bottom) scroller.scrollTop += caret.bottom - bottom;
  else if (caret.top < top) scroller.scrollTop -= top - caret.top;
}
