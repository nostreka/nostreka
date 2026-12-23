// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from "react";
import { RefreshCw, SquareTerminal, X } from "lucide-react";
import { subscribe } from "./bridge.js";
import { request, t } from "./ui.js";

function Command({ threadId, item, index, available, refresh }) {
  const { taskId, runId, name, awaited } = item;
  const [result, setResult] = useState({});
  const pending = useRef(false);
  const control = async action => {
    if (!available || pending.current || awaited) return;
    pending.current = true;
    setResult(previous => ({ ...previous, status: action === "inspect" ? "checking" : "stopping" }));
    try {
      const next = await request("backgroundCommand", { threadId, taskId, runId, action });
      setResult({ ...next, action });
    } catch { setResult({ status: "failed", action }); }
    finally { pending.current = false; }
  };
  useEffect(() => { void control("inspect"); }, [refresh, available, awaited]);
  const label = {
    checking: t("Checking…", "Sprawdzam…"),
    stopping: t("Stopping…", "Zatrzymuję…"),
    stopped: t("Stopped", "Zatrzymano"),
    finished: t("Already finished", "Już zakończone"),
    failed: result.action === "stop"
      ? t("Stop wasn’t confirmed. Refresh to check.", "Nie potwierdzono zatrzymania. Odśwież, żeby sprawdzić.")
      : t("Command unavailable. Refresh to retry.", "Polecenie niedostępne. Odśwież, aby ponowić próbę."),
    unsupported: t("Can’t stop separately. To stop all commands, settle the thread from its desktop tab menu.",
      "Nie można zatrzymać osobno. Aby zatrzymać wszystkie polecenia, dokończ wątek z menu karty na komputerze."),
    update: t("Update Nostreka AI on this computer to stop commands.", "Aby zatrzymać polecenia, zaktualizuj Nostreka AI na tym komputerze."),
  }[result.status];
  return <div className="command-row row">
    <SquareTerminal />
    <div className="grow">
      <strong>{name || t("Command", "Polecenie")} · {index + 1}</strong>
      <small aria-live="polite">{awaited ? t("The agent is waiting for this command", "Agent czeka na to polecenie") :
        !available ? null : label || (result.ports?.length ? t("Ports ", "Porty ") + result.ports.join(", ") :
          t("Running", "Działa"))}</small>
    </div>
    {available && !awaited && result.status === "running" &&
      <button className="secondary danger" onClick={() => control("stop")}>{t("Stop", "Zatrzymaj")}</button>}
  </div>;
}

export function BackgroundCommands({ state }) {
  const { threadId, host, commandAccess, backgroundCommands, offline } = state;
  const dialog = useRef();
  const [refresh, setRefresh] = useState(0);
  const open = () => {
    dialog.current.showModal();
    setRefresh(n => n + 1);
  };
  useEffect(() => subscribe(event => {
    if (event.type === "showCommands") open();
  }), []);
  useEffect(() => { if (state.showCommands) open(); }, [state.showCommands]);
  const available = commandAccess && !offline;
  const title = t("Background commands", "Polecenia w tle");
  return <>
    <button className="view-preview command-count" title={title} onClick={open}>
      <SquareTerminal />{backgroundCommands.length}<span>{t("in background", "w tle")}</span>
    </button>
    <dialog ref={dialog} className="command-list" aria-label={title} onClose={() => setRefresh(0)}>
      <div className="row">
        <div className="grow"><h2>{title}</h2><small>{host}</small></div>
        {available && <button aria-label={t("Refresh", "Odśwież")} onClick={() => setRefresh(n => n + 1)}><RefreshCw /></button>}
        <button aria-label={t("Close", "Zamknij")} onClick={() => dialog.current.close()}><X /></button>
      </div>
      {!available && <p className="warning">{offline ?
        t("Computer offline. Reconnect to check or stop commands.", "Komputer offline. Połącz się ponownie, żeby sprawdzić lub zatrzymać polecenia.") :
        t("Command controls are unavailable.", "Sterowanie poleceniami jest niedostępne.")}</p>}
      <div>{refresh > 0 && backgroundCommands.map((item, index) =>
        <Command key={JSON.stringify([item.runId, item.taskId])} {...{ threadId, item, index, available, refresh }} />)}</div>
      {available && <p className="muted">{state.requests?.length ? t("Answer the pending question before closing this tab.", "Odpowiedz na pytanie przed zamknięciem karty.") :
        t("The tab stays open while work is running.", "Karta pozostaje otwarta, dopóki trwa praca.")}</p>}
    </dialog>
  </>;
}
