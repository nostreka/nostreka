// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/
// TimelineWorkGroupRows.tsx, TimelineWorkGroupRows.logic.ts and MessagesTimeline.tsx.
// See seszat/T3-LICENSE.

import { useEffect, useRef } from "react";
import { ChevronRight } from "lucide-react";
import { t } from "../view/ui.js";
import { WorkLogButton } from "./WorkLog.jsx";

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

export function TurnFoldTimelineRow({ row, expanded, toggle }) {
  const label = row.seconds == null ? t("Work details", "Szczegóły pracy") :
    row.continued ? t("Continued", "Dalsza praca") : t("Worked", "Praca");
  return <div className="turn-fold">
    <button type="button" aria-expanded={expanded} data-fold={row.id} data-scroll-anchor-ignore=""
      onClick={() => toggle(row.id)} className="turn-divider">
      <span>{label}{row.seconds > 0 && t(" for ", " · ") + formatDuration(row.seconds)}</span>
      <ChevronRight aria-hidden="true" />
    </button>
  </div>;
}

export function LiveWorkEntryTimelineRow({ row, label, icon, toggle }) {
  const action = row.expanded ? t("Hide work", "Ukryj przebieg pracy") : t("Show work", "Pokaż przebieg pracy");
  return <WorkLogButton icon={icon} label={label} data-fold={row.id} aria-expanded={row.expanded}
    title={action + " · " + row.steps} onClick={() => toggle(row.id)}
    trailing={<ChevronRight aria-hidden="true" />} />;
}
