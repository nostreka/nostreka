// SPDX-License-Identifier: MPL-2.0
// Marks a formula inside a code span, so Markdown leaves its TeX alone. Private use, never typed.
export const FORMULA = "\uE000";
// A code span is one line, so the line breaks of a formula wait under their own mark.
const BREAK = "\uE001";

// Code comes first: a dollar or \( inside it is text. Then display and inline TeX delimiters.
const TOKENS = new RegExp([
  /(?<fence>^(?<indent>[ \t]*(?:(?:>|[-*+]|\d{1,9}[.)])[ \t]+)*)(?<ticks>`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:^[ \t>]*\k<ticks>[`~]*[ \t]*$|(?![\s\S]))|$))/,
  /(?<code>(?<!`)(?<run>`+)(?!`)[\s\S]*?(?<!`)\k<run>(?!`))/,
  /(?<!\\)\$\$(?<dollars>(?:(?!\$\$|\n[ \t>]*\n)[\s\S])+?)(?<!\\)\$\$/,
  /(?<!\\)\\\[(?<brackets>(?:(?!\\\]|\n[ \t>]*\n)[\s\S])+?)\\\]/,
  /(?<!\\)\\\((?<parens>(?:(?!\\\)|\n[ \t>]*\n)[\s\S])+?)\\\)/,
  /(?<![\\$\w])\$(?<dollar>(?![\s$])(?:\\[^\n]|[^$\\\n`])*?(?<!\s))\$(?![\w$({])/,
].map(part => part.source).join("|"), "gm");

// Prices, shell variables and paths also sit between dollars. Take only what reads as a formula.
function readsAsFormula(tex) {
  if (/^[\d.,]+\s*(?:[a-z]{2,}|[-–/+])/i.test(tex) && !/[\\^_=]/.test(tex)) return false;
  if (/^[A-Z_][A-Z0-9_]+\b/.test(tex) || /^(?:\{\w+\}|\()\S*[/:]/.test(tex) || /\/\w*$/.test(tex)) return false;
  return /[\\^_=<>+*|]|\d\s*[-/]|[)\]]$/.test(tex) || /^-?(?:[\d.,]+|\d*[a-zA-Z]'*)$/.test(tex) ||
    /^[a-zA-Z0-9]\s*[-/,]\s*[a-zA-Z0-9]$/.test(tex);
}

export function markFormulas(text) {
  if (!/\$|\\[([]/.test(text)) return text;
  return text.replace(TOKENS, (match, ...rest) => {
    const { fence, code, dollar, dollars, brackets, parens } = rest.at(-1);
    if (fence !== undefined || code !== undefined || match.includes(FORMULA)) return match;
    const tex = dollar ?? dollars ?? brackets ?? parens;
    if (!tex.trim() || (dollar !== undefined && !readsAsFormula(tex))) return match;
    const [offset, source] = rest.slice(-3);
    const line = source.slice(source.lastIndexOf("\n", offset) + 1, offset);
    let body = match.replace(/^[ \t]*>/.test(line) ? /[ \t]*\n[ \t>]*/g : /[ \t]*\n[ \t]*/g, BREAK);
    if (/^\s*\|/.test(line)) body = body.replace(/(?<!\\)\|/g, "\\|");
    const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map(run => run[0].length));
    const ticks = "`".repeat(longest + 1);
    return ticks + FORMULA + body + (body.endsWith("`") ? " " : "") + ticks;
  });
}

export function formula(marked) {
  const source = marked.replaceAll(BREAK, "\n");
  const display = /^(?:\$\$|\\\[)/.test(source);
  return { source, display, tex: source.startsWith("$") && !display ? source.slice(1, -1) : source.slice(2, -2) };
}
