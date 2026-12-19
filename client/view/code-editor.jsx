// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { MergeView } from "@codemirror/merge";
import { tags } from "@lezer/highlight";
import { markdown } from "@codemirror/lang-markdown";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import { json } from "@codemirror/lang-json";
import { css } from "@codemirror/lang-css";
import { yaml } from "@codemirror/lang-yaml";
import { xml } from "@codemirror/lang-xml";
import { python } from "@codemirror/lang-python";
import { sql } from "@codemirror/lang-sql";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { rust } from "@codemirror/legacy-modes/mode/rust";
import { go } from "@codemirror/legacy-modes/mode/go";

const delimited = StreamLanguage.define({
  token(stream) {
    if (stream.match(/"(?:[^"]|"")*"/)) return "string";
    if (stream.eat(/[,\t]/)) return "meta";
    stream.eatWhile(/[^,\t]/);
    return null;
  },
});

function language(path) {
  const ext = path.split(".").pop().toLowerCase();
  switch (ext) {
    case "md": case "markdown": return markdown();
    case "js": case "mjs": case "cjs": case "jsx": case "ts": case "tsx":
      return javascript({ typescript: ext.startsWith("ts"), jsx: ext.endsWith("x") });
    case "html": case "htm": return html();
    case "json": return json();
    case "csv": case "tsv": return delimited;
    case "css": return css();
    case "yaml": case "yml": return yaml();
    case "xml": return xml();
    case "py": return python();
    case "sql": return sql();
    case "toml": return StreamLanguage.define(toml);
    case "sh": return StreamLanguage.define(shell);
    case "rs": return StreamLanguage.define(rust);
    case "go": return StreamLanguage.define(go);
    default: return [];
  }
}

const colors = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.heading, tags.strong], fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: [tags.keyword, tags.tagName, tags.link, tags.propertyName], color: "var(--blue)" },
  { tag: [tags.comment, tags.meta, tags.processingInstruction], color: "var(--muted)" },
  { tag: [tags.string, tags.url], color: "light-dark(#12714c, #90d9bc)" },
  { tag: [tags.number, tags.atom, tags.bool, tags.typeName], color: "light-dark(#8543a5, #dda8ff)" },
]));
const phrases = document.documentElement.lang === "pl" ? EditorState.phrases.of({
  Find: "Znajdź", Replace: "Zamień na", next: "Dalej", previous: "Wstecz", all: "Wszystkie",
  "match case": "Wielkość liter", regexp: "Wyrażenie regularne", "by word": "Całe słowa",
  replace: "Zamień", "replace all": "Zamień wszystko", close: "Zamknij",
  "current match": "Bieżący wynik", "on line": "w wierszu",
  "replaced match on line $": "Zamieniono wynik w wierszu $", "replaced $ matches": "Liczba zamian: $",
  "Go to line": "Przejdź do wiersza", go: "Przejdź",
}) : [];
const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--ink)", fontSize: "14px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "ui-monospace, monospace", lineHeight: "1.65", overflow: "auto" },
  ".cm-content": { padding: "16px 0", caretColor: "var(--ink)" },
  ".cm-line": { padding: "0 16px" },
  ".cm-gutters": { background: "transparent", color: "var(--muted)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { paddingLeft: "12px", fontSize: "12px" },
  ".cm-panels": { background: "var(--fog)", color: "var(--ink)", borderColor: "var(--line)" },
  ".cm-panel.cm-search": { padding: "8px 24px 8px 12px", font: "13px/1.5 system-ui" },
  ".cm-panel.cm-search input, .cm-panel.cm-search button": { color: "inherit", font: "inherit" },
  ".cm-panel.cm-search .cm-textfield, .cm-panel.cm-search .cm-button, .cm-panel.cm-search label": {
    display: "inline-block", boxSizing: "border-box", minWidth: 0, maxWidth: "calc(100% - .6em)", whiteSpace: "normal",
  },
  ".cm-textfield, .cm-button": { background: "var(--raised)", border: "1px solid var(--edge)", borderRadius: "6px", padding: "4px 8px" },
  ".cm-button": { cursor: "pointer", textTransform: "none" },
  ".cm-searchMatch": { backgroundColor: "var(--tint)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "light-dark(#ffdc90, #735016)" },
});

function side(doc, label, syntax, change) {
  // CodeMirror normalizes newlines by default. Keep the original separator,
  // including literal CRs in files with mixed LF and CRLF endings.
  const separator = !doc.includes("\n") && doc.includes("\r") ? "\r" :
    doc.includes("\r\n") && !/(?<!\r)\n/.test(doc) ? "\r\n" : "\n";
  return { doc, extensions: [
    EditorState.lineSeparator.of(separator), theme, colors, syntax,
    doc.length <= 1024 * 1024 ? EditorView.lineWrapping : [],
    EditorView.contentAttributes.of({ "aria-label": label, spellcheck: "false" }),
    phrases, search({ top: true }), keymap.of(searchKeymap),
    change ? [history(), keymap.of([...defaultKeymap, ...historyKeymap]),
      EditorView.updateListener.of(update => {
        if (update.docChanged) change(update.state.sliceDoc());
      })] : [EditorState.readOnly.of(true), EditorView.editable.of(false)],
  ] };
}

export default function CodeEditor({ path, text, other, left, right, onChange, hidden }) {
  const host = useRef();
  const view = useRef();
  const changed = useRef();
  changed.current = onChange;
  useLayoutEffect(() => {
    // style-mod uses adoptedStyleSheets in a shadow root. Both shells forbid inline styles.
    const root = host.current.shadowRoot ?? host.current.attachShadow({ mode: "open" });
    const syntax = language(path);
    const a = side(text, left || path, syntax, onChange && (value => changed.current(value)));
    const editor = other === undefined
      ? new EditorView({ parent: root, root, ...a, extensions: [...a.extensions, lineNumbers()] })
      : new MergeView({ parent: root, root, a, b: side(other, right, syntax), gutter: false });
    if (editor instanceof MergeView) editor.dom.style.height = "100%";
    view.current = editor.a || editor;
    return () => editor.destroy();
  }, [path, other, onChange ? null : text]);
  useLayoutEffect(() => {
    if (!hidden && onChange) view.current.focus();
  }, [hidden, other]);
  return <div ref={host} className="code-editor" hidden={hidden} />;
}
