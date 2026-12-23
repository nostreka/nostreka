// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/ChatMarkdown.tsx and components/chat/MarkdownCodeBlock.tsx.
// See seszat/T3-LICENSE.
// List numbering from markdown/wordsHast.ts, frontmatter masking from packages/shared/src/markdownFrontmatter.ts.
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import highlight from "rehype-highlight";
import { Code2Icon, EyeIcon, InfoIcon, LightbulbIcon, MessageSquareWarningIcon, OctagonAlertIcon, TriangleAlertIcon, WorkflowIcon, WrapTextIcon } from "lucide-react";
import { t } from "../view/ui.js";
import { Tool } from "../view/controls.jsx";
import { FORMULA, formula, markFormulas } from "../view/math-source.js";
import { Diagram, Formula, useDiagram } from "../view/rich-blocks.jsx";
import { githubHeadingSlug, splitMarkdownBlocks } from "./markdownStreamBlocks";
import { MESSAGE_HEADING_LEVEL } from "./TimelineRowParts.jsx";
import { MessageCopyButton } from "./MessageCopyButton.jsx";
import { copyMarkdown } from "./ChatMarkdownClipboard";

const ChatMarkdownRendererContext = createContext(null);
const shownStreamingIds = new Set();
const textOf = node => node.value ?? node.children?.map(textOf).join("") ?? "";

const LEADING_FRONTMATTER =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)(?:[\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?=\r\n|\r|\n|$)/;

/**
 * Blanks a leading YAML frontmatter block so rendered previews skip it instead
 * of showing a rule and a setext heading. Masked characters become spaces and
 * line breaks stay, so source offsets (task checkbox edits) stay valid.
 */
function maskMarkdownFrontmatter(markdown) {
  return markdown.replace(LEADING_FRONTMATTER, (block) => block.replace(/[^\r\n]/g, " "));
}

const FENCE_TITLE_ATTR_REGEX = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|(\S+))/i;
const FENCE_FILENAME_TOKEN_REGEX = /^[\w@][\w@./-]*\.[A-Za-z0-9]+$/;

function extractFenceTitle(meta) {
  if (!meta) return null;
  const attrMatch = FENCE_TITLE_ATTR_REGEX.exec(meta);
  const attrTitle = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
  if (attrTitle) return attrTitle;
  return meta.split(/\s+/).find((candidate) => FENCE_FILENAME_TOKEN_REGEX.test(candidate)) ?? null;
}

function orderedListGutterStyle(itemValues, start) {
  const parsedStart = Number.parseInt(String(start ?? 1), 10);
  let number = Number.isNaN(parsedStart) ? 1 : parsedStart;
  let markerWidth = String(number).length;
  for (const value of itemValues) {
    const written = Number.parseInt(String(value ?? ""), 10);
    if (!Number.isNaN(written)) number = written;
    markerWidth = Math.max(markerWidth, String(number).length);
    number += 1;
  }
  if (markerWidth <= 1) return undefined;
  return { "--list-gutter": `${markerWidth + 2}ch` };
}

function MarkdownCode({ node, children, ...props }) {
  const { isStreaming } = useContext(ChatMarkdownRendererContext);
  const text = typeof children === "string" && children.startsWith(FORMULA) && children.slice(1).trimEnd();
  if (!text) return <code {...props}>{children}</code>;
  return isStreaming ? <span className="formula tex">{formula(text).source}</span> : <Formula {...formula(text)} />;
}

function MarkdownPre(props) {
  const { isStreaming } = useContext(ChatMarkdownRendererContext);
  const language = props.node.children[0]?.properties?.className?.find(c => c.startsWith("language-"))?.slice(9);
  if (!isStreaming && /^math$/i.test(language)) {
    const tex = textOf(props.node).trim();
    if (tex) return <p><Formula tex={tex} display source={"$$\n" + tex + "\n$$"} /></p>;
  }
  return !isStreaming && /^mermaid$/i.test(language) ? <MermaidBlock {...props} /> : <MarkdownCodeBlock {...props} />;
}

function MermaidBlock(props) {
  return <MarkdownCodeBlock {...props} diagram={useDiagram(textOf(props.node))} />;
}

function MarkdownCodeBlock({ node, children, diagram }) {
  const { components, isStreaming, previewMarkdownFences } = useContext(ChatMarkdownRendererContext);
  const [wrapped, setWrapped] = useState(() => matchMedia("(max-width: 580px)").matches);
  const [showPreview, setShowPreview] = useState(false);
  const element = node.children[0];
  const language = element?.properties?.className?.find(c => c.startsWith("language-"))?.slice(9) || "text";
  const fenceTitle = extractFenceTitle(element?.data?.meta);
  const code = textOf(node);
  const canPreview = previewMarkdownFences && /^(?:markdown|md)$/i.test(language) && !isStreaming;
  const rendered = showPreview && canPreview;
  const [showSource, setShowSource] = useState(false);
  const drawn = diagram && !showSource;
  const diagramLabel = drawn ? t("Show source", "Pokaż źródło") : t("Show diagram", "Pokaż diagram");
  const label = rendered ? t("Show markdown source", "Pokaż źródło Markdown") : t("Show rendered markdown", "Pokaż podgląd Markdown");
  const wrapLabel = wrapped ? t("Disable line wrap", "Wyłącz zawijanie wierszy") : t("Wrap lines", "Zawijaj wiersze");
  return <div dir="ltr" className="code-block chat-markdown-codeblock" data-language={language} data-wrap={wrapped && !rendered}>
    <div className="row chat-markdown-codeblock-header" data-thread-find-ignore="">
      <span className="grow truncate" title={fenceTitle || language}>{fenceTitle || language}</span>
      <span className="row" role="toolbar" aria-label={t("Code block actions", "Akcje bloku kodu")}>
        {diagram && <Tool icon={drawn ? Code2Icon : WorkflowIcon} label={diagramLabel} action={() => setShowSource(drawn)} />}
        {!rendered && !drawn && <Tool icon={WrapTextIcon} label={wrapLabel} aria-pressed={wrapped} action={() => setWrapped(!wrapped)} />}
        {canPreview && <Tool icon={rendered ? Code2Icon : EyeIcon} label={label} aria-pressed={rendered}
          action={() => setShowPreview(!showPreview)} />}
        <MessageCopyButton label={t("Copy code", "Kopiuj kod")} timeout={1200}
          text={code.endsWith("\n") ? code.slice(0, -1) : code} />
      </span>
    </div>
    {drawn ? <div data-source={code}><Diagram diagram={diagram} /></div> : rendered ? <ChatMarkdown text={maskMarkdownFrontmatter(code)} components={components} /> :
      <pre tabIndex={0}>{children}</pre>}
  </div>;
}

function markdownHeadingRenderer(level) {
  const Tag = `h${level}`;
  return function MarkdownHeading({ node, children }) {
    return <Tag data-slug={githubHeadingSlug(textOf(node))} aria-level={Math.min(level + MESSAGE_HEADING_LEVEL, 6)}>
      {children}
    </Tag>;
  };
}

const GITHUB_ALERT_PRESENTATIONS = {
  note: { label: t("Note", "Uwaga"), Icon: InfoIcon },
  tip: { label: t("Tip", "Wskazówka"), Icon: LightbulbIcon },
  important: { label: t("Important", "Ważne"), Icon: MessageSquareWarningIcon },
  warning: { label: t("Warning", "Ostrzeżenie"), Icon: TriangleAlertIcon },
  caution: { label: t("Caution", "Ostrożnie"), Icon: OctagonAlertIcon },
};

// Recognise the marker only in the opening text node, never in quoted code.
function remarkAlerts() {
  return tree => {
    for (const quote of tree.children) {
      if (quote.type !== "blockquote") continue;
      const paragraph = quote.children[0];
      const first = paragraph?.children?.[0];
      if (paragraph?.type !== "paragraph" || first?.type !== "text") continue;
      const marker = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i.exec(first.value);
      if (!marker) continue;
      quote.data = { hProperties: { "data-alert": marker[1].toLowerCase() } };
      first.value = first.value.slice(marker[0].length);
      if (!first.value && paragraph.children.length === 1) quote.children.shift();
    }
  };
}

export const CHAT_MARKDOWN_COMPONENTS = {
  h1: markdownHeadingRenderer(1),
  h2: markdownHeadingRenderer(2),
  h3: markdownHeadingRenderer(3),
  h4: markdownHeadingRenderer(4),
  h5: markdownHeadingRenderer(5),
  h6: markdownHeadingRenderer(6),
  blockquote: function MarkdownBlockquote({ node, children, ...props }) {
    const alertKind = props["data-alert"];
    const alert = GITHUB_ALERT_PRESENTATIONS[alertKind];
    if (!alert) return <blockquote {...props}>{children}</blockquote>;
    return <div role="note" data-markdown-alert={alertKind}>
      <p className="row" data-thread-find-ignore="" data-markdown-alert-label="">
        <alert.Icon aria-hidden="true" />{alert.label}
      </p>
      {children}
    </div>;
  },
  ol: function MarkdownOrderedList({ node, start, ...props }) {
    const itemValues = node.children.flatMap(child => child.tagName === "li" ? [child.properties.value] : []);
    return <ol {...props} start={start} style={orderedListGutterStyle(itemValues, start)} />;
  },
  pre: MarkdownPre,
  code: MarkdownCode,
  table: MarkdownTable,
};

function MarkdownTable({ children }) {
  const box = useRef(null);
  useEffect(() => {
    const node = box.current;
    const update = () => {
      node.classList.toggle("more-left", node.scrollLeft > 1);
      node.classList.toggle("more-right", node.scrollWidth - node.clientWidth - node.scrollLeft > 1);
    };
    const observer = new ResizeObserver(update);
    observer.observe(node);
    observer.observe(node.firstChild);
    node.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", update);
    };
  }, []);
  return <div ref={box} className="md-table chat-markdown-table-container" role="region"
    aria-label={t("Table", "Tabela")} tabIndex={0}><table>{children}</table></div>;
}

const WRITTEN_NUMBER = /[ \t]*(\d{1,9})[.)]/y;
function keepListNumbers() {
  function visit(node, source) {
    if (node.type === "list" && node.ordered) {
      let expected = node.start ?? 1;
      for (const item of node.children) {
        WRITTEN_NUMBER.lastIndex = item.position.start.offset;
        const digits = WRITTEN_NUMBER.exec(source)?.[1];
        const value = digits === undefined ? expected : Number(digits);
        if (value !== expected) item.data = { hProperties: { value } };
        expected = value + 1;
      }
    }
    if (node.children) for (const child of node.children) visit(child, source);
  }
  return (tree, file) => visit(tree, file.value);
}

const remarkPlugins = [remarkGfm, remarkAlerts];
const userPlugins = [[remarkGfm, { singleTilde: false }], keepListNumbers];
const highlighting = [highlight];
const noPlugins = [];
// The host resolves every link, including images and references, through its own allowlist.
const identityUrlTransform = url => url;
const MarkdownSource = memo(function MarkdownSource({ text, components, user, colorize }) {
  if (/^\p{L}[\p{L}\p{N}\p{Pd} ,.!?…]*\n*$/u.test(text) && !/www\./i.test(text)) return <p>{text.trimEnd()}</p>;
  return <ReactMarkdown remarkPlugins={user ? userPlugins : remarkPlugins} components={components}
    rehypePlugins={colorize ? highlighting : noPlugins} urlTransform={identityUrlTransform}>
    {text}
  </ReactMarkdown>;
});

function hasCode(source) {
  return source.length <= 64 * 1024 && (source.includes("```") || source.includes("~~~"));
}

export const ChatMarkdown = memo(function ChatMarkdown({
  text: message, components, streaming: isStreaming, streamingId, user, previewMarkdownFences,
}) {
  // People type dollars for prices and variables. Only replies and documents have formulas.
  const text = useMemo(() => user ? message : markFormulas(message), [message, user]);
  const root = useRef(null);
  const [textAtMount] = useState(() => isStreaming ? text : null);
  const [remounted] = useState(() => streamingId !== undefined && shownStreamingIds.has(streamingId));
  useEffect(() => {
    if (streamingId === undefined) return;
    if (isStreaming) shownStreamingIds.add(streamingId);
    else shownStreamingIds.delete(streamingId);
  }, [isStreaming, streamingId]);
  const componentState = useMemo(() => ({ components, isStreaming, previewMarkdownFences }),
    [components, isStreaming, previewMarkdownFences]);
  const [visible, setVisible] = useState(false);
  const blocks = useMemo(() => {
    if (isStreaming) return splitMarkdownBlocks(text) ?? [text];
    if (text.length < 8192 || !text.includes("\n")) return [text];
    const parts = splitMarkdownBlocks(text);
    return parts && parts.length * 1024 <= text.length ? parts : [text];
  }, [text, isStreaming]);
  const fenced = blocks.some(hasCode);
  // Keep the text searchable. Only build syntax spans for code near the reader.
  useEffect(() => {
    if (!fenced || visible) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true);
    }, { root: root.current.closest(".scroll"), rootMargin: "320px" });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [fenced, visible]);

  return <div ref={root} onCopy={copyMarkdown} className={"markdown chat-markdown" + (user ? " user-message-markdown" : "")}
    data-assistant-citation-source={streamingId} data-thread-find-text="true"
    data-streaming={isStreaming && (!remounted || text !== textAtMount) ? "" : undefined}>
    <ChatMarkdownRendererContext value={componentState}>
      {blocks.map((source, index) => <MarkdownSource key={index} text={source} components={components} user={user}
        colorize={visible && hasCode(source) && (!isStreaming || index < blocks.length - 1)} />)}
    </ChatMarkdownRendererContext>
  </div>;
});
