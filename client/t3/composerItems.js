// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, components/chat/composerSlashCommandSearch.ts.
// See seszat/T3-LICENSE.
import { normalizeSearchQuery, scoreQueryMatch } from "./searchRanking.ts";

// A slash offers commands and then skills. A dollar, which is how a message names a skill, offers only those.
export function searchComposerItems(items, { kind, query }) {
  // The host matches and orders the files. Until it answers for this query, keep only what clearly still fits,
  // so Enter never picks a file for text that names something else.
  if (kind === "@") {
    return items.filter(item => item.file && (item.query === query || item.key.toLowerCase().includes(query.toLowerCase())));
  }
  const normalized = normalizeSearchQuery(query);
  const offered = items.filter(item => !item.file && (item.skill || kind === "/"))
    .map(item => ({ ...item, key: (item.skill ? "$" : "/") + item.command }));
  if (!normalized) return offered;
  // Dollars also start prices and variables, so there Enter must not pick a loose match.
  const loose = kind === "/" ? { includesBase: 6, fuzzyBase: 100 } : {};
  return offered.map(item => ({
    ...item, score: scoreQueryMatch({
      value: item.command.toLowerCase(), query: normalized, exactBase: 0, prefixBase: 2, boundaryBase: 4, ...loose,
    }),
  })).filter(item => item.score !== null).sort((a, b) => a.score - b.score);
}
