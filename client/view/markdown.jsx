// SPDX-License-Identifier: MPL-2.0
import { createContext, memo, useContext, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import highlight from "rehype-highlight";
import { ArrowUpRight, FileText } from "lucide-react";
import { formatFilePathPosition, splitFilePathPosition } from "../t3/fileLinks";
import { githubHeadingSlug, splitMarkdownBlocks } from "../t3/markdownStreamBlocks";
import { button, dialog, el, request, run } from "./ui.js";
import { CopyText, openReference } from "./controls.jsx";

const Links = createContext(null);

function pathDialog(host, position) {
  const full = formatFilePathPosition(position) + (position.endLine ? "-" + position.endLine : "");
  const copy = button("Copy path", async () => {
    await navigator.clipboard.writeText(position.path);
    box.close();
  }, "primary");
  const box = dialog("File on " + host, el("code", "path", full),
    el("small", "", "This connection doesn’t include file access."), el("div", "row end", copy));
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
  const language = node.children[0]?.properties?.className?.find(c => c.startsWith("language-"))?.slice(9);
  return <div className="code-block">
    <div className="row"><span className="grow truncate">{language || "Code"}</span>
      <CopyText label="Copy code" text={textOf(node).replace(/\n$/, "")} /></div>
    <pre tabIndex={0}>{children}</pre>
  </div>;
}

const headings = Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => ["h" + n, function Heading({ node, children }) {
  const Tag = "h" + Math.min(n + 1, 6);
  return <Tag data-slug={githubHeadingSlug(textOf(node))}>{children}</Tag>;
}]));

const components = {
  ...headings, a: Link, pre: Code,
  img: ({ src, alt }) => <Link href={src}>{alt || "Image"}</Link>,
  table: ({ children }) => <div className="md-table" tabIndex={0}><table>{children}</table></div>,
};
const Block = memo(function Block({ source, partial }) {
  // A single plain paragraph needs neither Markdown parsing nor syntax highlighting.
  if (/^\p{L}[\p{L}\p{N} ,.!?…]*$/u.test(source) && !/www\./i.test(source)) return <p>{source}</p>;
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}
    rehypePlugins={partial || source.length > 64 * 1024 ? [] : [highlight]}
    urlTransform={url => url}>{source}</ReactMarkdown>;
});

export const Markdown = memo(function Markdown({ text, streaming, links }) {
  const blocks = useMemo(() => streaming ? splitMarkdownBlocks(text) ?? [text] : [text], [text, streaming]);
  return <Links.Provider value={links}>
    <div className="markdown">{blocks.map((source, i) =>
      <Block key={i} source={source} partial={!!streaming && i === blocks.length - 1} />)}</div>
  </Links.Provider>;
});
