// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/TimelineRowParts.tsx and timestampFormat.ts.
// See seszat/T3-LICENSE.
import { t } from "../view/ui.js";

export const MESSAGE_HEADING_LEVEL = 3;

export function MessageAuthorHeading({ children }) {
  return <h3 className="message-author">{children}</h3>;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const numericDateOptions = { month: "numeric", day: "numeric" };
const numericDate = new Intl.DateTimeFormat(undefined, numericDateOptions);
const numericDateWithYear = new Intl.DateTimeFormat(undefined, { ...numericDateOptions, year: "numeric" });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

function calendarDay(date) {
  const year = date.getFullYear();
  return { year, index: Date.UTC(year, date.getMonth(), date.getDate()) / 86_400_000 };
}

function formatDayAwareTimestamp(date, time) {
  const today = calendarDay(new Date());
  const messageDay = calendarDay(date);
  const dayDiff = today.index - messageDay.index;
  if (dayDiff <= 0) return time;
  if (dayDiff === 1) return t(`yesterday at ${time}`, `wczoraj o ${time}`);
  return `${(messageDay.year === today.year ? numericDate : numericDateWithYear).format(date)} ${time}`;
}

export function TimelineRowTimestamp({ createdAt }) {
  if (!createdAt) return null;
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return null;
  const time = clock.format(date);
  return <time dateTime={createdAt} title={`${time}, ${longDate.format(date)}`}>
    {formatDayAwareTimestamp(date, time)}
  </time>;
}
