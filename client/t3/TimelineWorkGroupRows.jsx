// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/
// TimelineWorkGroupRows.tsx, TimelineWorkGroupRows.logic.ts and MessagesTimeline.tsx.
// See seszat/T3-LICENSE.

import { useEffect, useRef } from "react";
import { Brain, ChevronRight, Wrench } from "lucide-react";
import { activityLabel, icons } from "../view/work.jsx";
import { t } from "../view/ui.js";
import { WorkLogLine } from "./WorkLog.jsx";
import { liveThoughtLine, summarizeToolGroup } from "./presentation.js";

function formatDuration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return [hours && hours + t("h", " godz."), minutes && minutes + t("m", " min"),
    (!hours || seconds % 60) && seconds % 60 + t("s", " s")].filter(Boolean).join(" ");
}

function WorkingTimer({ createdAt }) {
  const clock = useRef(null);
  useEffect(() => {
    const started = Date.parse(createdAt);
    const update = () => {
      clock.current.textContent = formatDuration(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    };
    update();
    const id = setInterval(update, 1000);
    return () => clearInterval(id);
  }, [createdAt]);
  return <span ref={clock} />;
}

export function WorkingTimelineRow({ row }) {
  return <div className="working-timeline-row">
    {Number.isFinite(Date.parse(row.createdAt)) ?
      <>{t("Working for ", "Pracuję od ")}<WorkingTimer createdAt={row.createdAt} /></> :
      t("Working…", "Pracuję…")}
  </div>;
}

function foldLabel(row) {
  if (row.superseded) return t("Superseded attempt", "Zastąpiona próba");
  if (row.stopped) {
    if (row.seconds == null) return t("You stopped this response", "Odpowiedź zatrzymana");
    const duration = formatDuration(row.seconds);
    return t(`You stopped after ${duration}`, `Zatrzymano po ${duration}`);
  }
  if (row.seconds == null) return t("Work details", "Szczegóły pracy");
  const label = row.continued ? t("Continued", "Dalsza praca") : t("Worked", "Praca");
  return row.seconds > 0 ? label + t(" for ", " · ") + formatDuration(row.seconds) : label;
}

export function TurnFoldTimelineRow({ row, expanded, toggle }) {
  const action = expanded ? t("Hide work", "Ukryj przebieg pracy") : t("Show work", "Pokaż przebieg pracy");
  return <section className="turn-fold" aria-label={t("Activity", "Aktywność")}>
    <button type="button" aria-expanded={expanded} data-fold={row.id} data-scroll-anchor-ignore=""
      title={action + " · " + row.steps} onClick={() => toggle(row.id)} className="turn-divider">
      <span>{foldLabel(row)}</span><ChevronRight aria-hidden="true" />
    </button>
  </section>;
}

export function WorkGroupTimelineRow({ row, toggle }) {
  const { type, label } = row.entry ? { type: row.entry.type, label: activityLabel(row.entry) } : summarizeToolGroup(row.entries, t);
  const Icon = type === "reasoning" ? Brain : icons[type] ?? Wrench;
  return <section className="work-log" aria-label={t("Activity", "Aktywność")}>
    <button type="button" className="work-log-row work-group" aria-expanded={row.expanded} data-fold={row.id}
      data-scroll-anchor-ignore="" onClick={() => toggle(row.id)} title={label}>
      {!row.expanded && row.thought && <WorkLogLine icon={<Brain />} wrapLabel
        label={<span className="live-summary">{liveThoughtLine(row.thought.label)}</span>} />}
      <WorkLogLine icon={<Icon />} label={label} trailing={<ChevronRight aria-hidden="true" />} />
    </button>
  </section>;
}
