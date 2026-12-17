// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/composerCodeBlockHighlight.ts.
// See seszat/T3-LICENSE.

import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { common, createLowlight } from "lowlight";
import { languageOfInfoString } from "./ComposerCodeBlockNodeView.jsx";

const highlighter = createLowlight(common);
const composerCodeBlockHighlightKey = new PluginKey("composerCodeBlockHighlight");
const MAX_HIGHLIGHTED_CODE_BLOCK_LENGTH = 20_000;
const DEFERRED_HIGHLIGHT_CODE_BLOCK_LENGTH = 2_000;
const DEFERRED_HIGHLIGHT_DELAY_MS = 300;

// Lowlight produces the same tokens as the transcript. Only their classes enter the editor.
function tokenizeBlock(node, language) {
  const tokens = [];
  let pos = 0;
  function collect(part) {
    if (part.type === "text") {
      pos += part.value.length;
      return;
    }
    const start = pos;
    part.children.forEach(collect);
    const classes = part.properties?.className;
    if (classes?.length && start < pos) tokens.push({ start, end: pos, class: classes.join(" ") });
  }
  collect(highlighter.highlight(language, node.textContent));
  return tokens;
}

export const composerCodeBlockHighlight = Extension.create({
  name: "composerCodeBlockHighlight",
  addProseMirrorPlugins() {
    const cache = new WeakMap();
    let pending = false;
    function buildDecorations(doc, defer, previous) {
      const decorations = [];
      pending = false;
      doc.forEach((node, pos) => {
        if (node.type.name !== "codeBlock" || node.content.size > MAX_HIGHLIGHTED_CODE_BLOCK_LENGTH) return;
        const language = languageOfInfoString(node.attrs.language ?? "").toLowerCase();
        if (!language || !highlighter.registered(language)) return;
        if (!cache.has(node)) {
          if (defer && node.content.size > DEFERRED_HIGHLIGHT_CODE_BLOCK_LENGTH) {
            pending = true;
            decorations.push(...previous.find(pos + 1, pos + node.nodeSize - 1));
            return;
          }
          cache.set(node, tokenizeBlock(node, language));
        }
        for (const token of cache.get(node)) {
          decorations.push(Decoration.inline(pos + 1 + token.start, pos + 1 + token.end, { class: token.class }));
        }
      });
      return DecorationSet.create(doc, decorations);
    }
    return [new Plugin({
      key: composerCodeBlockHighlightKey,
      state: {
        init: (_, state) => buildDecorations(state.doc, false),
        apply(tr, previous) {
          if (tr.getMeta(composerCodeBlockHighlightKey)) return buildDecorations(tr.doc, false);
          if (!tr.docChanged) return previous;
          return buildDecorations(tr.doc, true, previous.map(tr.mapping, tr.doc));
        },
      },
      props: { decorations: state => composerCodeBlockHighlightKey.getState(state) },
      view() {
        let timer;
        return {
          update(view, previous) {
            if (previous.doc === view.state.doc) return;
            clearTimeout(timer);
            if (pending) timer = setTimeout(() => {
              view.dispatch(view.state.tr.setMeta(composerCodeBlockHighlightKey, true));
            }, DEFERRED_HIGHLIGHT_DELAY_MS);
          },
          destroy() { clearTimeout(timer); },
        };
      },
    })];
  },
});
