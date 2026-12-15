// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, packages/client-runtime/src/modelSearch.ts.
// See seszat/T3-LICENSE.

import { normalizeSearchQuery, scoreQueryMatch } from "./searchRanking";

export type ModelPickerSearchableModel = {
  driverKind: string;
  providerDisplayName: string;
  name: string;
  slug?: string;
  shortName?: string;
  subProvider?: string;
};

const MODEL_PICKER_FAVORITE_SCORE_BOOST = 24;
const MODEL_PICKER_EXACT_NAME_SCORE = -1000;

function getModelPickerSearchFields(model: ModelPickerSearchableModel): string[] {
  return [
    normalizeSearchQuery(model.name),
    ...(model.shortName ? [normalizeSearchQuery(model.shortName)] : []),
    ...(model.subProvider ? [normalizeSearchQuery(model.subProvider)] : []),
    normalizeSearchQuery(model.driverKind),
    normalizeSearchQuery(model.providerDisplayName),
    buildModelPickerSearchText(model),
    ...(model.slug ? [normalizeSearchQuery(model.slug)] : []),
  ];
}

function scoreModelPickerSearchToken(
  field: string,
  token: string,
  fieldBase: number,
): number | null {
  return scoreQueryMatch({
    value: field,
    query: token,
    exactBase: fieldBase,
    prefixBase: fieldBase + 2,
    boundaryBase: fieldBase + 4,
    includesBase: fieldBase + 6,
    ...(token.length >= 3 ? { fuzzyBase: fieldBase + 100 } : {}),
    ignorePosition: true,
  });
}

function normalizeModelName(name: string): string {
  return normalizeSearchQuery(name).replace(/\s+/gu, " ");
}

function buildModelPickerSearchText(model: ModelPickerSearchableModel): string {
  return normalizeSearchQuery(
    [model.name, model.shortName, model.subProvider, model.driverKind, model.providerDisplayName]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .join(" "),
  );
}

export function prepareModelSearch(model: ModelPickerSearchableModel) {
  return {
    name: normalizeModelName(model.name),
    shortName: normalizeModelName(model.shortName ?? ""),
    fields: getModelPickerSearchFields(model),
  };
}

function scoreModelPickerSearch(
  model: ReturnType<typeof prepareModelSearch>,
  tokens: string[],
  isFavorite: boolean,
): number | null {
  if (tokens.length === 0) {
    return 0;
  }

  const normalizedQuery = tokens.join(" ");
  if (
    normalizedQuery === model.name ||
    normalizedQuery === model.shortName
  ) {
    return MODEL_PICKER_EXACT_NAME_SCORE;
  }

  const { fields } = model;
  let score = 0;

  for (const token of tokens) {
    const tokenScores: Array<number> = [];
    for (let index = 0; index < fields.length; index += 1) {
      const fieldScore = scoreModelPickerSearchToken(fields[index]!, token, index * 10);
      if (fieldScore !== null) {
        tokenScores.push(fieldScore);
      }
    }

    if (tokenScores.length === 0) {
      return null;
    }

    score += Math.min(...tokenScores);
  }

  return isFavorite ? score - MODEL_PICKER_FAVORITE_SCORE_BOOST : score;
}

export function rankModelPickerSearch<T extends { id: string; search: ReturnType<typeof prepareModelSearch> }>(
  items: ReadonlyArray<T>,
  query: string,
  favorites: ReadonlySet<string>,
): T[] {
  const tokens = normalizeSearchQuery(query).split(/\s+/u).filter(Boolean);
  const ranked: Array<{
    item: T;
    score: number;
    isFavorite: boolean;
    order: number;
  }> = [];
  items.forEach((item, order) => {
    const isFavorite = favorites.has(item.id);
    const score = scoreModelPickerSearch(item.search, tokens, isFavorite);
    if (score !== null) {
      ranked.push({
        item,
        score,
        isFavorite,
        order,
      });
    }
  });
  return ranked
    .sort(
      (a, b) =>
        a.score - b.score || Number(b.isFavorite) - Number(a.isFavorite) || a.order - b.order,
    )
    .map((entry) => entry.item);
}
