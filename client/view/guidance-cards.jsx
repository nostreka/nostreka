// SPDX-License-Identifier: MPL-2.0
import { useState, useSyncExternalStore } from "react";
import { Record, useOfflineGrace } from "./controls.jsx";
import { run, t } from "./ui.js";
import { changeText, guidanceAction } from "./guidance.js";
import { cachedLabel, canUndo, changedLabel, pendingLabel } from "./guidance-session.js";

function changeTitle({ kind, status, before }) {
  const skill = kind === "skill";
  const verb = {
    saved: before ? t("Updated", "Zmieniono") : t("Added", "Dodano"),
    enabled: t("Enabled", "Włączono"),
    disabled: t("Disabled", "Wyłączono"),
    removed: t("Removed", "Usunięto"),
  }[status];
  return verb + (skill ? t(" skill", " umiejętność") : t(" rule", " zasadę"));
}

function CardActions({ change, state }) {
  const session = state.guidance;
  const { data, offline } = useSyncExternalStore(session.subscribe, session.snapshot);
  const editor = guidanceAction(state);
  return <div className="row wrap">
    <button className="accent" disabled={offline || !canUndo(data, change)}
      onClick={e => run(e.currentTarget, () => session.undo(change.undoRevision))}>{t("Undo", "Cofnij")}</button>
    <button className="accent" onClick={e => run(e.currentTarget, editor.open)}>{editor.label}</button>
  </div>;
}

export function GuidanceCard({ change, state }) {
  return <section className="guidance-card">
    <strong>{changeTitle(change)} · <bdi>{change.name}</bdi></strong>
    <Record identity={change.revision} render={() => changeText(change)} />
    {state.guidance && <CardActions change={change} state={state} />}
  </section>;
}

function Proposal({ row, session, offline }) {
  const [busy, setBusy] = useState(false);
  const resolve = approve => async () => {
    setBusy(true);
    try { await session.resolve(row, approve); }
    finally { setBusy(false); }
  };
  const title = row.kind === "skill" ? t("Proposed skill", "Propozycja umiejętności") : t("Proposed rule", "Propozycja zasady");
  const after = row.action === "save" ? { ...row, files: row.files ?? row.before?.files } : undefined;
  return <details className="guidance-card" open>
    <summary>{title} · <bdi>{row.name}</bdi></summary>
    <Record identity={row.id} render={() => changeText({ ...row, after }, true)} />
    <div className="row end">
      <button disabled={busy || offline} onClick={e => run(e.currentTarget, resolve(false))}>{t("Skip", "Pomiń")}</button>
      <button disabled={busy || offline} className="primary" onClick={e => run(e.currentTarget, resolve(true))}>{t("Save", "Zapisz")}</button>
    </div>
  </details>;
}

export function GuidanceRequests({ state }) {
  const session = state.guidance;
  const { data, at, offline, conflict, drafts } = useSyncExternalStore(session.subscribe, session.snapshot);
  const proposals = data?.proposals?.filter(row => row.threadId === state.threadId) ?? [];
  const quiet = useOfflineGrace(offline);
  const showCache = offline && at && !quiet;
  if (!proposals.length && !drafts.length && !showCache) return null;
  return <div className="guidance-requests">
    {showCache && <small>{cachedLabel(at)}</small>}
    {drafts.length > 0 && <button className="accent" onClick={e => run(e.currentTarget, guidanceAction(state).open)}>
      {conflict ? changedLabel : pendingLabel}</button>}
    {proposals.map(row => <Proposal key={row.id} row={row} session={session} offline={offline} />)}
  </div>;
}
