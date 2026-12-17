// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/chat/ComposerCodeBlockNodeView.tsx and composer-code-languages.ts.
// See seszat/T3-LICENSE.

import { NodeViewContent, NodeViewWrapper } from "@tiptap/react";
import { ChevronDown, WrapText } from "lucide-react";
import { useState } from "react";
import { t } from "../view/ui.js";
import { Tool } from "../view/controls.jsx";
import { MessageCopyButton } from "./MessageCopyButton.jsx";

const CODE_BLOCK_LANGUAGES = [
  { id: "", label: t("Plain text", "Zwykły tekst") },
  { id: "asm", label: t("Assembly", "Asembler") },
  { id: "bash", label: "Bash" },
  { id: "c", label: "C" },
  { id: "cpp", label: "C++" },
  { id: "csharp", label: "C#" },
  { id: "css", label: "CSS" },
  { id: "dart", label: "Dart" },
  { id: "diff", label: "Diff" },
  { id: "dockerfile", label: "Dockerfile" },
  { id: "elixir", label: "Elixir" },
  { id: "go", label: "Go" },
  { id: "graphql", label: "GraphQL" },
  { id: "haskell", label: "Haskell" },
  { id: "html", label: "HTML" },
  { id: "java", label: "Java" },
  { id: "javascript", label: "JavaScript" },
  { id: "json", label: "JSON" },
  { id: "jsx", label: "JSX" },
  { id: "kotlin", label: "Kotlin" },
  { id: "lua", label: "Lua" },
  { id: "markdown", label: "Markdown" },
  { id: "php", label: "PHP" },
  { id: "powershell", label: "PowerShell" },
  { id: "python", label: "Python" },
  { id: "r", label: "R" },
  { id: "ruby", label: "Ruby" },
  { id: "rust", label: "Rust" },
  { id: "scala", label: "Scala" },
  { id: "scss", label: "SCSS" },
  { id: "sql", label: "SQL" },
  { id: "svelte", label: "Svelte" },
  { id: "swift", label: "Swift" },
  { id: "systemverilog", label: "SystemVerilog" },
  { id: "toml", label: "TOML" },
  { id: "tsx", label: "TSX" },
  { id: "typescript", label: "TypeScript" },
  { id: "verilog", label: "Verilog" },
  { id: "vhdl", label: "VHDL" },
  { id: "vue", label: "Vue" },
  { id: "xml", label: "XML" },
  { id: "yaml", label: "YAML" },
  { id: "zig", label: "Zig" },
];


const LANGUAGE_ALIASES = {
  assembly: "asm",
  cs: "csharp",
  "c++": "cpp",
  js: "javascript",
  md: "markdown",
  plaintext: "",
  py: "python",
  rb: "ruby",
  rs: "rust",
  s: "asm",
  sh: "bash",
  shell: "bash",
  sv: "systemverilog",
  "system-verilog": "systemverilog",
  text: "",
  ts: "typescript",
  txt: "",
  yml: "yaml",
};

export function languageOfInfoString(info) {
  return info.trim().split(/\s+/, 1)[0] ?? "";
}

/** Plain text clears the language unless trailing metadata would be parsed as one. */
function withInfoStringLanguage(info, language) {
  const leading = /^\s*/.exec(info)[0];
  const rest = info.slice(leading.length + languageOfInfoString(info).length);
  if (language) return `${leading}${language}${rest}`;
  return rest.trim() ? `${leading}text${rest}` : "";
}

function codeLanguageEntry(language) {
  const key = language.toLowerCase();
  const id = (Object.hasOwn(LANGUAGE_ALIASES, key) ? LANGUAGE_ALIASES[key] : undefined) ?? key;
  return CODE_BLOCK_LANGUAGES.find((entry) => entry.id === id) ?? null;
}

export function ComposerCodeBlockNodeView({
  node,
  editor,
  getPos,
  updateAttributes,
}) {
  const [wrapped, setWrapped] = useState(true);
  const info = typeof node.attrs.language === "string" ? node.attrs.language : "";
  const language = languageOfInfoString(info);

  const changeLanguage = (next) => {
    updateAttributes({ language: withInfoStringLanguage(info, next) });
    const position = getPos();
    if (typeof position === "number") {
      editor
        .chain()
        .focus(position + 1 + node.content.size)
        .run();
    }
  };


  const current = codeLanguageEntry(language)?.id ?? language;
  const wrapLabel = wrapped ? t("Disable line wrap", "Wyłącz zawijanie wierszy") : t("Wrap lines", "Zawijaj wiersze");
  return <NodeViewWrapper dir="ltr" className="code-block chat-markdown-codeblock" data-wrap={wrapped}>
    <div className="row chat-markdown-codeblock-header" contentEditable={false}>
      <label className="row">
        <span className="truncate">{codeLanguageEntry(language)?.label ?? language}</span><ChevronDown />
        <select aria-label={t("Code language", "Język kodu")} disabled={!editor.isEditable} value={current}
          onChange={event => changeLanguage(event.target.value)}>
          {!codeLanguageEntry(language) && <option value={current}>{language}</option>}
          {CODE_BLOCK_LANGUAGES.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      <span className="grow" />
      <Tool icon={WrapText} label={wrapLabel} aria-pressed={wrapped} action={() => setWrapped(!wrapped)} />
      <MessageCopyButton label={t("Copy code", "Kopiuj kod")} timeout={1200} text={node.textContent} />
    </div>
    <pre><NodeViewContent as="code" /></pre>
  </NodeViewWrapper>;
}
