// SPDX-License-Identifier: MPL-2.0
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import highlight from "rehype-highlight";
import { ArrowUpRight, FileText, WrapText } from "lucide-react";
import { formatFilePathPosition, splitFilePathPosition } from "../t3/fileLinks";
import { githubHeadingSlug, splitMarkdownBlocks } from "../t3/markdownStreamBlocks";
import { button, dialog, el, request, run, t } from "./ui.js";
import { CopyText, openReference, Tool } from "./controls.jsx";

const Links = createContext(null);

function pathDialog(host, position) {
  const full = formatFilePathPosition(position) + (position.endLine ? "-" + position.endLine : "");
  const copy = button(t("Copy path", "Kopiuj ścieżkę"), async () => {
    await navigator.clipboard.writeText(position.path);
    box.close();
  }, "primary");
  const box = dialog(t("File on ", "Plik na ") + host, el("code", "path", full),
    el("small", "", t("This connection doesn’t include file access.", "To połączenie nie daje dostępu do plików.")), el("div", "row end", copy));
}

function target(href, links) {
  if (!href || !links) return;
  if (/^https?:\/\//i.test(href) && URL.canParse(href)) {
    const url = new URL(href);
    if (!url.username && !url.password) return { action: () => request("openLink", { url: url.href }) };
  }
  const thread = /^t3-thread:\/\/(?:v1\/|v2\/([^/?#]+)\/)([^/?#]+)(?:#([^/?#]+))?$/.exec(href);
  if (thread && (thread[1] || !thread[3])) return { action: () => openReference({ source: "seszat",
    environmentId: thread[1] || links.environmentId, threadId: thread[2], messageId: thread[3] }) };
  if (href.startsWith("#")) return { action: event => {
    const heading = [...event.target.closest("article").querySelectorAll("[data-slug]")]
      .find(node => node.dataset.slug === decodeURIComponent(href.slice(1)));
    heading?.scrollIntoView({ block: "start" });
  } };
  if (/^(?:\/(?!\/)|\.{1,2}\/|~\/|file:\/\/\/|attachment:|[^\s/:?#]+(?:\/|\.))/.test(href)) {
    const [path, hash] = href.replace(/^file:\/\//, "").split("#");
    let decoded;
    try { decoded = decodeURIComponent(path); } catch { return; }
    const position = splitFilePathPosition(decoded, "#" + hash);
    return { file: true, action: () => {
      const file = links.findFile(position.path);
      if (file) return links.openFile(file);
      pathDialog(links.host, position);
    } };
  }
}

function Link({ children, href }) {
  const link = target(href, useContext(Links));
  if (!link) return children;
  const Icon = link.file ? FileText : ArrowUpRight;
  return <button type="button" className="md-link" title={href} onClick={event => {
    const element = event.currentTarget;
    run(element, () => link.action(event));
  }}>{children}<Icon aria-hidden="true" /></button>;
}

const textOf = node => node.value ?? node.children?.map(textOf).join("") ?? "";

function Code({ node, children }) {
  const [wrap, setWrap] = useState(() => matchMedia("(max-width: 580px)").matches);
  const language = node.children[0]?.properties?.className?.find(c => c.startsWith("language-"))?.slice(9);
  return <div className="code-block">
    <div className="row"><span className="grow truncate">{language || t("Code", "Kod")}</span>
      <Tool icon={WrapText} label={t("Wrap lines", "Zawijaj wiersze")} aria-pressed={wrap} action={() => setWrap(!wrap)} />
      <CopyText label={t("Copy code", "Kopiuj kod")} text={textOf(node).replace(/\n$/, "")} /></div>
    <pre tabIndex={0} className={wrap ? "wrapped" : undefined}>{children}</pre>
  </div>;
}

const headings = Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => ["h" + n, function Heading({ node, children }) {
  const Tag = "h" + Math.min(n + 1, 6);
  return <Tag data-slug={githubHeadingSlug(textOf(node))}>{children}</Tag>;
}]));

const components = {
  ...headings, a: Link, pre: Code,
  img: ({ src, alt }) => <Link href={src}>{alt || t("Image", "Obraz")}</Link>,
  table: ({ children }) => <div className="md-table" role="region" aria-label={t("Table", "Tabela")} tabIndex={0}>
    <table>{children}</table></div>,
};
const remarkPlugins = [remarkGfm];
const highlighting = [highlight];
const noPlugins = [];
const identityUrlTransform = url => url;
const Block = memo(function Block({ source, colorize }) {
  // The stream splitter includes the blank line that terminates a paragraph.
  if (/^\p{L}[\p{L}\p{N}\p{Pd} ,.!?…]*\n*$/u.test(source) && !/www\./i.test(source)) return <p>{source.trimEnd()}</p>;
  return <ReactMarkdown remarkPlugins={remarkPlugins} components={components}
    rehypePlugins={colorize ? highlighting : noPlugins}
    urlTransform={identityUrlTransform}>{source}</ReactMarkdown>;
});

function hasCode(source) {
  return source.length <= 64 * 1024 && (source.includes("```") || source.includes("~~~"));
}

export const Markdown = memo(function Markdown({ text, streaming, links }) {
  const root = useRef(null);
  const [visible, setVisible] = useState(false);
  const blocks = useMemo(() => {
    if (streaming) return splitMarkdownBlocks(text) ?? [text];
    // Isolate long paragraphs and code fences, but avoid starting a parser per short paragraph.
    if (text.length < 8192 || !text.includes("\n")) return [text];
    const parts = splitMarkdownBlocks(text);
    return parts && parts.length * 1024 <= text.length ? parts : [text];
  }, [text, streaming]);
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
  return <Links.Provider value={links}>
    <div ref={root} className="markdown">{blocks.map((source, i) =>
      <Block key={i} source={source} colorize={visible && hasCode(source) && (!streaming || i < blocks.length - 1)} />)}</div>
  </Links.Provider>;
});
