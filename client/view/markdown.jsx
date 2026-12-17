// SPDX-License-Identifier: MPL-2.0
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import highlight from "rehype-highlight";
import { ArrowUpRight, FileText, WrapText, X } from "lucide-react";
import { splitFilePathPosition } from "../t3/fileLinks";
import { githubHeadingSlug, splitMarkdownBlocks } from "../t3/markdownStreamBlocks";
import { request, run, t } from "./ui.js";
import { CopyText, openReference, Tool } from "./controls.jsx";

const Links = createContext(null);

function MissingFile({ position, links, close }) {
  const { path } = position;
  const current = !path.startsWith("attachment:") && links.canRead(links.source);
  const row = useRef(null);
  useEffect(() => {
    row.current.querySelector("button")?.focus({ preventScroll: true });
    row.current.scrollIntoView({ block: "nearest" });
  }, [path]);
  return <div ref={row} className="missing-file row wrap" onKeyDown={e => {
    if (e.key === "Escape") { e.preventDefault(); close(); }
  }}>
    <span className="grow" role="status">
      <strong className="truncate" title={path}>{path.split(/[\\/]/).at(-1)}</strong>
      <small>{links.offline ? t("Reconnect to open files.", "Połącz się ponownie, żeby otworzyć pliki.") :
        t("No copy in this reply.", "Brak kopii w odpowiedzi.")}</small>
    </span>
    {(current || links.askFile) && <div className="row file-actions">
      {links.askFile && <button className="accent" type="button" onClick={() => {
        if (links.askFile(path)) close(false);
      }}>{t("Ask for file", "Poproś o plik")}</button>}
      {current && <button className="secondary" type="button" title={path} onClick={() => {
        close();
        links.openCurrent(position);
      }}><span className="truncate">{t("Open on ", "Otwórz · ") + links.host}</span></button>}
    </div>}
    <div className="row file-tools">
      <CopyText text={path} label={t("Copy path", "Kopiuj ścieżkę")} />
      <Tool icon={X} label={t("Dismiss", "Zamknij")} action={() => close()} />
    </div>
  </div>;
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
  if (href.startsWith("#")) {
    let slug;
    try { slug = decodeURIComponent(href.slice(1)); } catch { return; }
    return { action: event => {
      const heading = [...event.currentTarget.closest("article").querySelectorAll("[data-slug]")]
        .find(node => node.dataset.slug === slug);
      heading?.scrollIntoView({ block: "start" });
    } };
  }
  const [path, hash] = href.replace(/^file:\/\/(?=\/)/, "").split("#");
  if (path.includes("?")) return;
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { return; }
  if (!decoded || /[\p{Cc}\p{Bidi_Control}]/u.test(decoded)) return;
  const position = splitFilePathPosition(decoded, "#" + hash);
  // A relative filename can be just LICENSE. Check for schemes after removing :line.
  if (!position.path || /^\.{1,2}$|^\/\//.test(position.path) ||
      (!position.path.startsWith("attachment:") && /^[^/]*:/.test(position.path))) return;
  if (hash && !position.line) {
    try { position.anchor = decodeURIComponent(hash); } catch { return; }
  }
  return { position, action: event => {
    if (links.source?.currentPath && !decoded.startsWith("attachment:") && links.canRead(links.source)) {
      const base = links.source.currentPath;
      const path = /^(?:\/|~\/)/.test(decoded) ? position.path : base.slice(0, base.lastIndexOf("/") + 1) + position.path;
      return links.openCurrent({ ...position, path, fromDisk: true });
    }
    const file = links.findFile(links.source, position.path);
    if (file && !file.missing && !links.offline) {
      const named = !decoded.startsWith("attachment:") && position.path !== file.id;
      return links.openFile(file, false, named ? position : undefined);
    }
    links.missing({ position, origin: event.currentTarget });
  } };
}

// Attachments have names, not paths. Use a unique, named link in this reply
// so its result row and the inline link can both offer the same host version.
export function attachmentPosition(button, file, links) {
  const paths = new Set();
  for (const link of button.closest(".body").querySelectorAll("[data-file-path]")) {
    const path = link.dataset.filePath;
    if (path && !path.startsWith("attachment:") && path !== file.id && links.findFile(file.ref, path)?.id === file.id)
      paths.add(path);
  }
  if (paths.size === 1) return { path: [...paths][0] };
}

function Link({ children, href }) {
  const link = target(href, useContext(Links));
  if (!link) return children;
  const Icon = link.position ? FileText : ArrowUpRight;
  return <button type="button" className="md-link" title={href} data-file-path={link.position?.path} onClick={event => {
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

export const Markdown = memo(function Markdown({ text, streaming, links, source }) {
  const root = useRef(null);
  const [unavailable, missing] = useState(null);
  const context = useMemo(() => links && { ...links, source, missing }, [links, source]);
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
  return <Links.Provider value={context}>
    <div ref={root} className="markdown">{blocks.map((source, i) =>
      <Block key={i} source={source} colorize={visible && hasCode(source) && (!streaming || i < blocks.length - 1)} />)}</div>
    {links && unavailable && <MissingFile position={unavailable.position} links={context} close={(restore = true) => {
      missing(null);
      if (restore) unavailable.origin.focus();
    }} />}
  </Links.Provider>;
});
