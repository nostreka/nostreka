// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from "react";
import { describeAction } from "./integration.js";
import { request, run, t } from "./ui.js";

export function IntegrationCard({ action, state }) {
  const [receipt, setReceipt] = useState();
  const [sending, setSending] = useState(false);
  const [expired, setExpired] = useState(false);
  const row = receipt && ["pending", "running"].includes(action.status) ? receipt : action;
  const { name, title, details, status, label, expiry, result } =
    describeAction(expired && row.status === "pending" ? { ...row, status: "expired" } : row, t);
  const disabled = sending || state.offline || state.readOnly || state.loading;
  useEffect(() => {
    if (status !== "pending") return;
    const timer = setTimeout(() => setExpired(true), Date.parse(row.expiresAt) - Date.now());
    return () => clearTimeout(timer);
  }, [status, row.expiresAt]);
  async function choose(approve) {
    if (disabled || Date.parse(row.expiresAt) <= Date.now()) return;
    setSending(true);
    try {
      setReceipt(await request("resolveIntegrationAction", { id: row.id, approve }));
    } finally { setSending(false); }
  }
  return <article className="matter stack integration" data-state={status}>
    <div className="matter-heading row">
      <strong className="grow"><bdi>{name}</bdi></strong>
      <span role="status">{label}</span>
    </div>
    <p dir="auto">{title}</p>
    <p className="matter-log">{details}</p>
    {result && <p dir="auto">{result}</p>}
    {status === "pending" && <div className="row wrap">
      <small className="grow">{expiry}</small>
      <button className="primary" disabled={disabled} onClick={e => run(e.currentTarget, () => choose(true))}>{t("Yes", "Tak")}</button>
      <button className="secondary" disabled={disabled} onClick={e => run(e.currentTarget, () => choose(false))}>{t("No", "Nie")}</button>
    </div>}
  </article>;
}
