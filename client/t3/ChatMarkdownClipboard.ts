// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/markdown-clipboard.ts.
// See seszat/T3-LICENSE.
const ALERT_ATTRIBUTE = "data-markdown-alert";
const ALERT_LABEL = "data-markdown-alert-label";
const LIST_ITEM_CHECKBOX = ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]';
const footnoteLabel = (target: string | null | undefined) =>
  /^#?(?:user-content-)*fn-(.+)$/.exec(target ?? "")?.[1];

function wrapInlineMarker(content: string, marker: string): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(content);
  const core = match?.[2] ?? "";
  if (!core) return content;
  return `${match?.[1] ?? ""}${marker}${core}${marker}${match?.[3] ?? ""}`;
}

// Highlighter spans or newlines identify block code even when its pre wrapper was not copied.
function isBlockCodeElement(element: Element, content: string): boolean {
  if (content.includes("\n")) return true;
  for (const child of element.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE && (child as Element).classList.contains("line")) {
      return true;
    }
  }
  return false;
}

function wrapInlineCode(code: string): string {
  const longestRun = [...(code.match(/`+/g) ?? [])].reduce(
    (max, run) => Math.max(max, run.length),
    0,
  );
  const fence = "`".repeat(Math.max(1, longestRun + (longestRun > 0 ? 1 : 0)));
  // CommonMark strips one edge space from content that has both and isn't all spaces.
  const spaceEdges = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
  const pad = spaceEdges || code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

// Brackets copied code so tidyMarkdown leaves its whitespace alone. Code is
// copied as shown, without fences; DOM text from rendered markdown carries no NUL.
const CODE_BOUNDARY = "\u0000";
// An empty code part before a marker the serializer writes keeps escapeBlockStarts off it.
const BLOCK_GUARD = `${CODE_BOUNDARY}${CODE_BOUNDARY}`;
// CommonMark/GFM block starts: headings, quotes, lists, rules, setext, fences, table delimiters.
// Deeper indentation is indented code or a continuation line, where a backslash would show.
const BLOCK_START =
  /\u0000[\s\S]*?\u0000|^( {0,3})(?![ \t])(?:((?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|~{3,})|\d{1,9}(?=[.)](?:[ \t]|$))|(?=#{1,6}(?:[ \t]|$)|>|[-+*](?:[ \t]|$)|=+[ \t]*$|(?:-[ \t]*){2,}$|(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$))/gm;
const escapeBlockStart = (match: string, indent?: string, rule?: string) => {
  if (indent === undefined) return match;
  return rule ? `${indent}${rule.replace(/[*_~]/g, "\\$&")}` : `${match}\\`;
};
const escapeBlockStarts = (text: string) => text.replace(BLOCK_START, escapeBlockStart);
const protectVerbatim = (text: string) =>
  text ? CODE_BOUNDARY + text.replace(/(?<!\n)\n*$/, `${CODE_BOUNDARY}$&`) : "";

function verbatimBlock(code: string): string {
  return `${CODE_BOUNDARY}${code}${CODE_BOUNDARY}\n\n`;
}

// Odd parts are code and keep their markers, so outer passes still skip them.
function outsideCode(markdown: string, tidy: (prose: string) => string): string {
  return markdown
    .split(CODE_BOUNDARY)
    .map((part, index) =>
      index % 2 === 1 ? `${CODE_BOUNDARY}${part}${CODE_BOUNDARY}` : tidy(part),
    )
    .join("");
}

function serializeCodeBlock(pre: Element): string {
  return verbatimBlock((pre.textContent ?? "").replace(/\n$/, ""));
}

function serializeTableCell(cell: Element): string {
  return serializeChildren(cell, true).replace(/\n+/g, " ").trim();
}

function tableSeparatorFor(headerCells: Array<Element | undefined>): string {
  const markers = headerCells.map((cell) => {
    const align =
      (cell as HTMLElement | undefined)?.style?.textAlign ?? cell?.getAttribute("align") ?? "";
    if (align === "left") return ":---";
    if (align === "center") return ":---:";
    if (align === "right") return "---:";
    return "---";
  });
  return `| ${markers.join(" | ")} |`;
}

function serializeTable(table: Element): string {
  const rows = [...table.querySelectorAll("tr")].map(row => [...row.cells]);
  if (rows.length === 0) return "";
  const lines = rows.map(row => `| ${row.map(serializeTableCell).join(" | ")} |`);
  lines.splice(1, 0, tableSeparatorFor(rows[0]!));
  return `${BLOCK_GUARD}${lines.join(`\n${BLOCK_GUARD}`)}\n\n`;
}

function serializeListItem(
  item: Element,
  ordered: boolean,
  index: number,
  inTableCell: boolean,
): string {
  const checkbox = item.querySelector<HTMLInputElement>(LIST_ITEM_CHECKBOX);
  const task = checkbox ? `[${checkbox.checked ? "x" : " "}] ` : "";
  const bullet = ordered ? `${index}. ` : "- ";
  const marker = `${bullet}${task}`;
  let content = outsideCode(serializeChildren(item, inTableCell), (prose) =>
    prose.replace(/\n{3,}/g, "\n\n"),
  ).trim();
  if (!inTableCell) content = escapeBlockStarts(content);
  if (!item.querySelector(":scope > p")) {
    content = outsideCode(content, (prose) => prose.replace(/\n{2,}/g, "\n"));
  }
  // Continuations align after the bullet; task boxes belong to the item text.
  const continuationIndent = " ".repeat(bullet.length);
  const [first = "", ...rest] = content.split("\n");
  return [
    `${BLOCK_GUARD}${marker}${first}`,
    ...rest.map((line) => (line.length > 0 ? `${continuationIndent}${line}` : line)),
  ].join("\n");
}

/** A list's items with the numbers an ordered list shows: from `start`, reset by each `value`. */
function numberedListItems(list: Element): { item: Element; number: number }[] {
  const start = Number.parseInt(list.getAttribute("start") ?? "1", 10);
  let next = Number.isNaN(start) ? 1 : start;
  return [...list.children]
    .filter((child) => child.tagName === "LI")
    .map((item) => {
      const value = Number.parseInt(item.getAttribute("value") ?? "", 10);
      if (!Number.isNaN(value)) next = value;
      return { item, number: next++ };
    });
}

function serializeList(list: Element, ordered: boolean, inTableCell: boolean): string {
  const items = numberedListItems(list);
  if (items.length === 0) return "";
  // CommonMark markers stop at nine digits and only the first sets the numbering, so items
  // counted on from a valid marker stay at the limit instead of turning into paragraph text.
  let cap = Infinity;
  return `${items
    .map(({ item, number }, index) => {
      if (index === 0 || item.hasAttribute("value")) {
        cap = number <= 999_999_999 ? 999_999_999 : Infinity;
        return serializeListItem(item, ordered, number, inTableCell);
      }
      return serializeListItem(item, ordered, Math.min(number, cap), inTableCell);
    })
    .join("\n")}\n\n`;
}

function serializeQuoteBody(quote: Element, inTableCell: boolean): string {
  let content = "";
  for (const child of quote.childNodes) {
    // A callout's rendered label stands for the marker its serializer writes.
    if (child.nodeType === Node.ELEMENT_NODE && (child as Element).hasAttribute(ALERT_LABEL)) {
      continue;
    }
    const next = serializeNode(child, inTableCell);
    if (next && content && !content.endsWith("\n") && startsLine(child)) content += "\n\n";
    content += next;
  }
  if (!inTableCell) content = escapeBlockStarts(content);
  return outsideCode(content, (prose) => prose.replace(/\n{3,}/g, "\n\n")).trim();
}

function serializeBlockquote(quote: Element, inTableCell: boolean, marker = ""): string {
  const body = serializeQuoteBody(quote, inTableCell);
  const content = marker && body ? `${marker}\n${body}` : marker || body;
  if (!content) return "";
  const quoted = content
    .split("\n")
    .map((line) => (line.length > 0 ? `${BLOCK_GUARD}> ${line}` : `${BLOCK_GUARD}>`))
    .join("\n");
  return `${quoted}\n\n`;
}

function escapeTablePipes(text: string, inTableCell: boolean): string {
  return inTableCell ? text.replaceAll("|", "\\|") : text;
}

// Blocks whose Markdown must start on its own line. Compact raw HTML such as
// `<li>a<ul>` puts one right after text, with no line break between them.
const LINE_START_TAGS = new Set(["BLOCKQUOTE", "HR", "OL", "P", "PRE", "TABLE", "UL"]);
const startsLine = (node: Node) =>
  node.nodeType === Node.ELEMENT_NODE &&
  (LINE_START_TAGS.has(node.nodeName) || /^H[1-6]$/.test(node.nodeName));

function serializeChildren(node: Node, inTableCell = false): string {
  let out = "";
  for (const child of node.childNodes) {
    const next = serializeNode(child, inTableCell);
    if (next && out && !out.endsWith("\n") && startsLine(child)) out += "\n\n";
    // Text ending in an unescaped `!` would turn a following link into an image.
    if ((next.startsWith("[") || next.startsWith(`${CODE_BOUNDARY}[`)) && out.endsWith("!")) {
      let backslashes = 0;
      while (out[out.length - 2 - backslashes] === "\\") backslashes += 1;
      if (backslashes % 2 === 0) out = out.slice(0, -1) + "\\!";
    }
    out += next;
  }
  return out;
}

function serializeNode(node: Node, inTableCell = false): string {
  if (node.nodeType === Node.TEXT_NODE) {
    let text = node.textContent ?? "";
    // A <br> already wrote the line ending that follows it.
    if (node.previousSibling?.nodeName === "BR") text = text.replace(/^\n/, "");
    if (text.includes("\n") && text.trim().length === 0) return "\n";
    return escapeTablePipes(text, inTableCell);
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const element = node as Element;
  // A formula or diagram copies as what the message says, not as the glyphs it is drawn with.
  const source = element.getAttribute("data-source");
  if (source !== null) {
    if (element.tagName === "DIV") return verbatimBlock(source.replace(/\n$/, ""));
    return protectVerbatim(escapeTablePipes(source, inTableCell));
  }
  if (element.matches("button.md-link")) {
    const label = serializeChildren(element, inTableCell);
    const href = element.getAttribute("title");
    if (!href || !label || href === label) return label;
    const destination = escapeTablePipes(href.replace(/[\\()]/g, "\\$&"), inTableCell);
    return `[${label.replace(/\]/g, "\\]")}](${destination})`;
  }
  const alert = element.getAttribute(ALERT_ATTRIBUTE);
  if (alert !== null) return serializeBlockquote(element, inTableCell, `[!${alert.toUpperCase()}]`);

  const headingLevel = /^H([1-6])$/.exec(element.tagName)?.[1];
  if (headingLevel) {
    // An ATX heading is one line. Setext would keep the breaks, but the composer
    // reads a `---` underline as a rule, and the underline would absorb list text above it.
    const content = serializeChildren(element, inTableCell)
      .trim()
      .replace(/[ \t]*\n[ \t]*/g, " ")
      .replace(/(^|[ \t])(#+)$/, "$1\\$2");
    return `${BLOCK_GUARD}${"#".repeat(Number(headingLevel))} ${content}\n\n`;
  }

  switch (element.tagName) {
    case "BR":
      return "\n";
    case "HR":
      return `${BLOCK_GUARD}---\n\n`;
    case "P":
      return `${serializeChildren(element, inTableCell).trim()}\n\n`;
    case "PRE":
      return escapeTablePipes(serializeCodeBlock(element), inTableCell);
    case "CODE": {
      const content = escapeTablePipes(element.textContent ?? "", inTableCell);
      if (!content) return "";
      const code = isBlockCodeElement(element, content) ? content : wrapInlineCode(content);
      return protectVerbatim(code);
    }
    case "STRONG":
    case "B":
      return wrapInlineMarker(serializeChildren(element, inTableCell), "**");
    case "EM":
    case "I":
      return wrapInlineMarker(serializeChildren(element, inTableCell), "*");
    case "DEL":
    case "S":
      return wrapInlineMarker(serializeChildren(element, inTableCell), "~~");
    case "UL":
      return serializeList(element, false, inTableCell);
    case "OL":
      return serializeList(element, true, inTableCell);
    case "BLOCKQUOTE":
      return serializeBlockquote(element, inTableCell);
    case "TABLE":
      return escapeTablePipes(serializeTable(element), inTableCell);
    case "DIV":
    case "SECTION":
    case "ARTICLE": {
      if (element.hasAttribute("data-footnotes")) {
        return [...element.querySelectorAll(":scope > ol > li")]
          .map((item, index) => {
            const label = footnoteLabel(item.getAttribute("id")) ?? index + 1;
            const body = escapeBlockStarts(serializeChildren(item, inTableCell).trim());
            return `[^${label}]: ${body.replace(/\n(?=.)/g, "\n    ")}\n\n`;
          })
          .join("");
      }
      const content = serializeChildren(element, inTableCell);
      return content && !content.endsWith("\n") ? `${content}\n` : content;
    }
    default:
      return serializeChildren(element, inTableCell);
  }
}

function tidyMarkdown(markdown: string): string {
  // Odd parts are code, kept verbatim, so a selection that starts or ends inside
  // code keeps that code's leading and trailing whitespace.
  const parts = escapeBlockStarts(markdown).split(CODE_BOUNDARY);
  const last = parts.length - 1;
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return part;
      let prose = part.replace(/[ \t]+(?=\n)/g, "").replace(/\n{3,}/g, "\n\n");
      if (index === 0) prose = prose.trimStart();
      if (index === last) prose = prose.trimEnd();
      return prose;
    })
    .join("");
}

/** The selected text, with the source of every formula and diagram it touches. */
export function selectedText(selection: Selection): string {
  const range = selection.getRangeAt(0).cloneRange();
  const formulaAt = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest("[data-source]");
  const start = formulaAt(range.startContainer);
  const end = formulaAt(range.endContainer);
  if (start) range.setStartBefore(start);
  if (end) range.setEndAfter(end);
  const content = range.cloneContents();
  const drawn = content.querySelectorAll("[data-source]");
  if (!drawn.length) return selection.toString();
  for (const node of drawn) node.replaceWith(node.getAttribute("data-source") ?? "");
  const box = document.createElement("div");
  box.append(content);
  // Only a rendered element has line breaks between its paragraphs.
  box.className = "measure-text";
  document.body.append(box);
  const text = box.innerText;
  box.remove();
  return text;
}

export function copyMarkdown(event: ClipboardEvent) {
  const selection = document.getSelection();
  if (event.defaultPrevented || !selection || selection.isCollapsed || selection.rangeCount !== 1 || !event.clipboardData) return;
  const range = selection.getRangeAt(0).cloneRange();
  for (const [node, edge] of [[range.startContainer, "setStartBefore"], [range.endContainer, "setEndAfter"]] as const) {
    const drawn = (node instanceof Element ? node : node.parentElement)?.closest("[data-source]");
    if (drawn) range[edge](drawn);
  }
  const ancestor = range.commonAncestorContainer;
  if (!(ancestor instanceof Element) || ancestor.closest("pre, code") ||
      !(event.currentTarget instanceof Element) || !event.currentTarget.contains(ancestor)) return;
  const container = document.createElement("div");
  container.appendChild(range.cloneContents());
  if (ancestor.matches("ul, ol, table, tbody, thead")) {
    const wrapper = ancestor.matches("tbody, thead") ? document.createElement("table") : ancestor.cloneNode(false);
    while (container.firstChild) wrapper.appendChild(container.firstChild);
    container.appendChild(wrapper);
  }
  for (const node of container.querySelectorAll("button:not(.md-link), svg, [aria-hidden=true], [data-thread-find-ignore]")) node.remove();
  const text = tidyMarkdown(serializeChildren(container));
  if (!text) return;
  for (const node of container.querySelectorAll("[data-source]")) node.replaceChildren(node.getAttribute("data-source") ?? "");
  for (const node of container.querySelectorAll("input")) node.remove();
  for (const button of container.querySelectorAll("button.md-link")) {
    const href = button.getAttribute("title") ?? "";
    if (/^https?:\/\//i.test(href)) {
      const link = document.createElement("a");
      link.href = href;
      link.append(...button.childNodes);
      button.replaceWith(link);
    } else button.replaceWith(...button.childNodes);
  }
  event.preventDefault();
  event.clipboardData.setData("text/plain", text);
  event.clipboardData.setData("text/html", `<meta charset="utf-8">${container.innerHTML}`);
}
