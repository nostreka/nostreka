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
// Every word of a typed query must match, in any of its forms.
export const searchTerms = query => [...new Set(query.split(/\s+/u).filter(Boolean).map(stem))];

// Archive hits carry the entire message. Match the library's accent folding,
// keeping enough of the original text to recognize a passage deep in a reply.
// Show the whole phrase where it occurs, otherwise the first word found.
export function excerpt(text, query) {
  const body = text.normalize("NFC").replace(/\s+/gu, " ").trim();
  const folded = fold(body);
  let at = folded.indexOf(fold(query.replace(/\s+/gu, " "))), length = query.length;
  if (at < 0) {
    for (const term of searchTerms(query)) {
      const index = folded.indexOf(term);
      if (index >= 0 && (at < 0 || index < at)) [at, length] = [index, term.length];
    }
  }
  if (at < 0) return;
  const start = Math.max(0, at - 70);
  const end = at + length + 120;
  return (start ? "…" : "") + body.slice(start, end) + (end < body.length ? "…" : "");
}

export async function searchThreads(host, threadIds, query) {
  if (!threadIds.length) return [];
  if (!host.ready || !host.config?.environment.capabilities.scopedThreadSearch) {
    fail(503, "Scoped conversation search is unavailable.");
  }
  const allowed = new Set(threadIds);
  const { matches } = await host.client.threads.search({ query: searchTerms(query).join(" "), threadIds, limit: 50 });
  return matches.filter(m => allowed.has(m.threadId) && m.messageId).map(({ threadId, messageId, snippet }) =>
    ({ ref: { ...liveRef(host.environmentId, threadId), messageId }, text: answerSnippet(messageId, snippet) }));
}
