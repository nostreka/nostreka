// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useRef, useState } from "react";
import { GitPullRequest, RefreshCw, SquareArrowOutUpRight } from "lucide-react";
import { locale, request, run, t } from "./ui.js";

function status(pr) {
  const state = pr.state === "merged" ? t("Merged", "Scalony") : pr.state === "closed" ? t("Closed", "Zamknięty") :
    !pr.state ? t("Unknown", "Brak danych") : pr.isDraft ? t("Draft", "Szkic") : t("Open", "Otwarty");
  const checks = { failing: t("Failed", "Nieudane"), passing: t("Passed", "OK"), pending: t("Running", "W toku") };
  return [state, pr.state === "open" && pr.conflict && t("Conflict", "Konflikt"),
    checks[pr.checksState] && "CI " + checks[pr.checksState]].filter(Boolean).join(" · ");
}

const priority = pr => pr.attention ? 0 : pr.state !== "open" ? 3 : pr.checksState === "pending" ? 1 : 2;

export function PullRequests({ state: { threadId, pullRequests } }) {
  const id = useId();
  const anchor = useRef();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const rows = [...pullRequests].sort((a, b) => priority(a) - priority(b));
  const first = rows[0];
  const title = rows.length > 1 ? rows.length + " PR" : "#" + first.number;
  const refresh = async (manual = false) => {
    setLoading(true);
    try { setFailed(!await request("refreshPullRequests", { threadId, manual })); }
    catch { setFailed(true); }
    finally { setLoading(false); }
  };
  useEffect(() => { if (!document.hidden) void refresh(); }, [threadId]);
  return <>
    <button className="view-preview pr-summary" ref={anchor} popoverTarget={id}
      data-attention={!!first.attention} title={title + " · " + status(first)}>
      <GitPullRequest />{title}<span>{status(first)}</span>
    </button>
    <div popover="auto" id={id} className="pr-list" onBeforeToggle={e => {
      if (e.newState !== "open") return;
      const rect = anchor.current.getBoundingClientRect();
      e.currentTarget.style.right = Math.max(8, Math.min(innerWidth - 368, innerWidth - rect.right)) + "px";
      e.currentTarget.style.top = rect.bottom + 6 + "px";
    }}>
      <div className="row"><strong>Pull requests</strong>
        <button disabled={loading} onClick={() => refresh(true)}><RefreshCw />{t("Refresh", "Odśwież")}</button>
      </div>
      {failed && <p className="warning">{t("Some results couldn’t be refreshed.", "Nie udało się odświeżyć części wyników.")}</p>}
      {rows.map(pr => <button key={pr.url} data-attention={!!pr.attention}
        onClick={e => run(e.currentTarget, () => request("openLink", { url: pr.url }))}>
        <span className="row"><b className="truncate">{pr.repository} #{pr.number}</b><SquareArrowOutUpRight /></span>
        {pr.title && <span className="truncate">{pr.title}</span>}
        <span className="row"><strong>{status(pr)}</strong>
          <time title={pr.readAt ? new Date(pr.readAt).toLocaleString(locale) : undefined}>
            {pr.readAt ? t("Read ", "Odczyt ") + new Date(pr.readAt).toLocaleTimeString(locale) : t("Not read yet", "Brak odczytu")}
          </time></span>
      </button>)}
    </div>
  </>;
}
