// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useState } from "react";
import { Hourglass, Target } from "lucide-react";
import { request, run, t } from "./ui.js";

const locale = t("en", "pl");
const number = new Intl.NumberFormat(locale);

function when(iso) {
  const date = new Date(iso);
  const today = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(locale, { ...(!today && { weekday: "short", day: "numeric", month: "short" }),
    hour: "numeric", minute: "2-digit" }).format(date);
}

function usePassed(iso) {
  const [, tick] = useState(0);
  const left = Date.parse(iso) - Date.now();
  useLayoutEffect(() => {
    if (left <= 0) return;
    // Browsers fire a longer timer at once.
    const timer = setTimeout(() => tick(n => n + 1), Math.min(left + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  });
  return left <= 0;
}

function Limit({ limit, disabled }) {
  const { runId, resetAt, resumesAt, snoozed } = limit;
  const passed = usePassed(resetAt);
  const due = usePassed(resumesAt ?? resetAt);
  const change = patch => event => run(event.currentTarget, () => request("limitRecovery", { runId, resetAt, ...patch }));
  const asleep = snoozed && !passed;
  return <div className="thread-notice row wrap" role="status">
    <Hourglass aria-hidden="true" />
    <span className="grow">{t("Usage limit reached. ", "Limit wykorzystany. ")}{
      resumesAt ? due ? t("Resuming…", "Wznawiam…") : t("Resumes ", "Wznowienie: ") + when(resumesAt) :
        (passed ? t("Renewed ", "Odnowił się: ") : t("Renews ", "Odnowi się: ")) + when(resetAt)}</span>
    <span className="row"><button className="accent" disabled={disabled} onClick={change({ autoResume: !resumesAt })}>
      {resumesAt ? t("Don’t resume", "Nie wznawiaj") : passed ? t("Resume now", "Wznów teraz") : t("Resume then", "Wznów wtedy")}</button>
    {!passed && <button className="accent" disabled={disabled} onClick={change({ snooze: !asleep })}>
      {asleep ? t("Wake now", "Wybudź") : t("Snooze until then", "Uśpij do tego czasu")}</button>}</span>
  </div>;
}

function Goal({ goal, running, disabled }) {
  const { objective, status, canPause, canResume, canClear } = goal;
  const [open, setOpen] = useState(false);
  const title = { active: running ? t("Working on the goal", "Realizuję cel") : t("Goal set", "Cel ustawiony"),
    paused: t("Goal paused", "Cel wstrzymany"), blocked: t("Goal blocked", "Cel zablokowany"),
    usage_limited: t("Goal stopped by a usage limit", "Cel zatrzymany przez limit"),
    budget_limited: t("Goal used its token budget", "Cel wykorzystał budżet tokenów"),
    complete: t("Goal complete", "Cel osiągnięty") }[status] ?? t("Goal", "Cel");
  const send = action => event => run(event.currentTarget, () => request("threadCommand", { command: "/goal " + action }));
  return <div className="thread-notice row wrap">
    <Target aria-hidden="true" />
    <button type="button" className="goal-text grow" aria-expanded={open} title={objective} onClick={() => setOpen(!open)}>
      <strong role="status">{title}</strong> <span dir="auto">{objective}</span></button>
    <span className="row">{canPause && <button className="accent" disabled={disabled} onClick={send("pause")}>{t("Pause", "Wstrzymaj")}</button>}
    {canResume && <button className="accent" disabled={disabled} onClick={send("resume")}>{t("Resume", "Wznów")}</button>}
    {canClear && <button className="accent" disabled={disabled} onClick={send("clear")}>{t("Clear", "Usuń cel")}</button>}</span>
  </div>;
}

export function ThreadStatus({ state }) {
  const { limit, goal, running, offline } = state;
  return <>
    {limit && <Limit key={limit.runId} limit={limit} disabled={offline} />}
    {goal && <Goal goal={goal} running={running} disabled={offline} />}
  </>;
}

export function ContextUsage({ context, pro }) {
  const [exact, setExact] = useState(false);
  if (!context || !(pro || context.nearlyFull)) return null;
  const { used, max, nearlyFull } = context;
  const tokens = number.format(used) + (max ? " / " + number.format(max) : "") + t(" tokens", " tokenów");
  const percent = max && Math.min(100, Math.round(used / max * 100)) + "%";
  const label = t("Context: ", "Kontekst: ") + [percent, tokens].filter(Boolean).join(" · ");
  return <button type="button" className={"context-usage" + (nearlyFull ? " warning" : "")} aria-expanded={exact}
    title={label} aria-label={label} onClick={() => setExact(!exact)}>
    {exact || !percent ? tokens : t("Context ", "Kontekst ") + percent}</button>;
}
