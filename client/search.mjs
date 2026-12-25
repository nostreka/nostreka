// SPDX-License-Identifier: MPL-2.0
import { fail, liveRef } from "../shared/seszat.mjs";

// An older host can match inside the stored provider path, with no prefix in its snippet.
const answerSnippet = (id, snippet) => id.startsWith("async-answer:") &&
  (snippet.includes("Attached file ") || snippet.includes("Attached image ") || /[/\\]attachments[/\\]/.test(snippet))
  ? "Attachment" : snippet;

export function searchQuery(query) {
  if (typeof query !== "string" || query.trim().length < 2 || query.length > 200 || query.includes("\0")) {
    fail(400, "Invalid query.");
  }
  return query.trim();
}

const fold = text => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("ł", "l");
// Fold like the library and drop a final Polish case vowel on longer words (światłowodu → światłowod).
export const stem = word => fold(word).replace(/^(\p{L}{5,})[auiey]$/u, "$1");
// Every word of a typed query must match, also in a form with another final vowel.
export const searchTerms = query => [...new Set(query.split(/\s+/u).filter(Boolean).map(stem))];

function matches(text, query) {
  const folded = fold(text);
  return folded.includes(fold(query.replace(/\s+/gu, " "))) ||
    searchTerms(query).every(term => folded.includes(term));
}

function clean(text) {
  return text
    .replace(/```[^\s`]*/g, "")
    .replace(/(^|\s)(?:>|#{1,6})\s+/g, "$1")
    .replace(/!?\[([^[\]]+)\]\([^()\s]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*|__|~~/g, "")
    .replace(/\s+/gu, " ")
    .trim();
}

// Archive hits carry the entire message. Match the library's accent folding,
// keeping enough of the original text to recognize a passage deep in a reply.
// Show the whole phrase where it occurs. Otherwise the text must hold every word;
// a match in an author or attachment name alone has no excerpt.
export function excerpt(text, query) {
  const body = text.normalize("NFC").replace(/\s+/gu, " ").trim();
  const folded = fold(body);
  let at = folded.indexOf(fold(query.replace(/\s+/gu, " "))), length = query.length;
  if (at < 0) {
    const terms = searchTerms(query);
    if (!terms.every(term => folded.includes(term))) return;
    for (const term of terms) {
      const index = folded.indexOf(term);
      if (at < 0 || index < at) [at, length] = [index, term.length];
    }
  }
  if (at < 0) return;
  const start = Math.max(0, at - 70);
  const end = at + length + 120;
  const raw = (start ? "…" : "") + body.slice(start, end) + (end < body.length ? "…" : "");
  const cleaned = clean(raw);
  return matches(cleaned, query) ? cleaned : raw;
}

// Show every conversation once before any repeats, so a long one such as Tet cannot bury the rest.
export function threadsFirst(hits) {
  const seen = new Set(), first = [], more = [];
  for (const hit of hits) {
    const { source, environmentId, threadId } = hit.ref;
    const key = hit.contact ? "tet" : JSON.stringify([source, environmentId, threadId]);
    (seen.has(key) ? more : first).push(hit);
    seen.add(key);
  }
  return [...first, ...more];
}

export async function searchThreads(host, threadIds, query) {
  if (!threadIds.length) return [];
  if (!host.ready || !host.config?.environment.capabilities.scopedThreadSearch) {
    fail(503, "Thread search is unavailable in this Space.");
  }
  const allowed = new Set(threadIds);
  const includeQuestionAnswers = host.config?.environment.capabilities.questionAnswerSearch === true;
  const { matches: rows } = await host.client.threads.search({
    query: searchTerms(query).join(" "),
    threadIds,
    limit: 50,
    ...(includeQuestionAnswers && { includeQuestionAnswers: true }),
  });
  return rows.filter(m => allowed.has(m.threadId) && m.messageId).map(({ threadId, messageId, snippet }) => {
    const raw = answerSnippet(messageId, snippet).normalize("NFC").replace(/\s+/gu, " ").trim();
    const cleaned = clean(raw);
    return {
      ref: { ...liveRef(host.environmentId, threadId), messageId },
      text: matches(raw, query) && !matches(cleaned, query) ? raw : cleaned,
    };
  });
}
