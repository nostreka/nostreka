// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/chat/ComposerPrimaryActions.tsx.
// See seszat/T3-LICENSE.

import { useEffect, useState } from "react";
import { CornerUpRight, ListPlus, LoaderCircle } from "lucide-react";
import { report, t } from "../view/ui.js";

const STOP_PENDING_MAX_MS = 10_000;
// The action that takes Stop's place ignores clicks this long, so repeat Stop clicks can't resume.
const STOP_LANDED_CLICK_GUARD_MS = 500;

function useStopPhase(input) {
  const { runId, canInterrupt, canOperateThread } = input;
  const [stopPhase, setStopPhase] = useState(null);
  const [stopRunId, setStopRunId] = useState(runId);
  if (runId !== null && stopRunId !== runId) {
    setStopRunId(runId);
    setStopPhase(null);
  } else if (canOperateThread) {
    // Losing permission also clears canInterrupt; it does not acknowledge the stop.
    if ((stopPhase === "pending" || stopPhase === "timedOut") && !canInterrupt)
      setStopPhase("landed");
    else if (stopPhase === "landed" && canInterrupt) setStopPhase(null);
  }
  useEffect(() => {
    if (stopPhase === "pending") {
      const timeout = setTimeout(() => setStopPhase("timedOut"), STOP_PENDING_MAX_MS);
      return () => clearTimeout(timeout);
    }
    if (stopPhase === "landed") {
      const timeout = setTimeout(() => setStopPhase(null), STOP_LANDED_CLICK_GUARD_MS);
      return () => clearTimeout(timeout);
    }
  }, [stopPhase]);
  return [stopPhase, setStopPhase];
}

const preventPointerFocus = event => event.preventDefault();

export function ComposerPrimaryActions({ isRunning, canInterrupt, runId, canOperateThread,
  canSteer, canQueue, hasSendableContent, disabled, reason, unavailable, isSendBusy, onSubmitMessage, onInterrupt }) {
  const [stopPhase, setStopPhase] = useStopPhase({ runId, canInterrupt, canOperateThread });
  const [alternate, setAlternate] = useState(false);
  useEffect(() => {
    if (!canSteer || !canQueue) return;
    const update = event => setAlternate(event.metaKey || event.ctrlKey);
    const clear = () => setAlternate(false);
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
      window.removeEventListener("blur", clear);
      clear();
    };
  }, [canSteer, canQueue]);
  const isQueuing = canQueue && (!canSteer || alternate);
  const submitLabel = isSendBusy ? t("Submitting message", "Wysyłanie wiadomości") :
    isQueuing ? t("Queue message", "Dodaj do kolejki") : isRunning ? t("Steer message", "Doprecyzuj") : t("Send", "Wyślij");
  const mod = /Mac|iP(hone|ad)/.test(navigator.platform) ? "⌘" : "Ctrl";
  const submitTooltip = canSteer && canQueue ?
    t(`Click to steer, ${mod}-click or ${mod}+Enter to queue`, `Kliknij, aby doprecyzować. ${mod}+klik lub ${mod}+Enter doda do kolejki`) : submitLabel;
  const stopping = stopPhase === "pending";
  const stopLabel = stopping ? t("Stopping…", "Zatrzymuję…") : t("Stop", "Zatrzymaj");
  return <>
    {(!isRunning || (hasSendableContent && (canSteer || canQueue))) &&
      <button type="button" className="tool primary" data-composer-send=""
        disabled={disabled || !hasSendableContent || (isQueuing && unavailable)}
        aria-label={submitLabel} title={reason || submitTooltip} aria-busy={isSendBusy || undefined}
        onPointerDown={preventPointerFocus}
        onClick={event => {
          if (stopPhase !== "landed") onSubmitMessage(event.ctrlKey || event.metaKey);
        }}>
        {isSendBusy ? <LoaderCircle aria-hidden="true" /> : isQueuing ? <ListPlus aria-hidden="true" /> :
          isRunning ? <CornerUpRight aria-hidden="true" /> :
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>}
      </button>}
    {canInterrupt && <button type="button" className="tool stop" data-composer-stop=""
      disabled={!canOperateThread || stopping} onPointerDown={preventPointerFocus}
      title={stopLabel} aria-label={stopLabel} aria-busy={stopping || undefined}
      onClick={async () => {
        if (!canOperateThread || stopping) return;
        setStopPhase("pending");
        try { await onInterrupt(); }
        catch (error) { setStopPhase(null); report(error); }
      }}>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
        <rect x="2" y="2" width="8" height="8" rx="1.5" />
      </svg>
    </button>}
  </>;
}
