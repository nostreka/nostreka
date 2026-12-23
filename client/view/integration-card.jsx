// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from "react";
import { describeAction, draftPreview } from "./integration.js";
import { locale, request, run, t } from "./ui.js";

export function IntegrationCard({ action, state }) {
  const [receipt, setReceipt] = useState();
  const [sending, setSending] = useState(false);
  const [expired, setExpired] = useState(false);
  const row = receipt && ["pending", "running"].includes(action.status) ? receipt : action;
  const { name, title, details, draft, sent, status, label, expiry, result, source, buttons } =
    describeAction(expired && row.status === "pending" ? { ...row, status: "expired" } : row, t, locale);
  const disabled = sending || state.offline || state.readOnly || state.loading;
  useEffect(() => {
    if (status !== "pending") return;
    const timer = setTimeout(() => setExpired(true), Date.parse(row.expiresAt) - Date.now());
    return () => clearTimeout(timer);
  }, [status, row.expiresAt]);
  async function choose(params) {
    if (disabled || Date.parse(row.expiresAt) <= Date.now()) return;
    setSending(true);
    try {
      setReceipt(await request("resolveIntegrationAction", params));
    } finally { setSending(false); }
  }
  if (sent) return <section className="person-receipt" role="status">
    <small><bdi>{sent.to}</bdi></small>
    <div dir="auto">{sent.subject}</div>
  </section>;
  return <article className="matter stack integration" tabIndex={-1} data-message={"integration/" + row.id} data-state={status === "pending" ? "waiting" : status}>
    <div className="matter-heading row">
      <strong className="grow"><bdi>{name}</bdi></strong>
      <span role="status">{label}</span>
    </div>
    {draft ? <>
      <dl className="mail-fields">
        {draft.fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd dir="auto">{value}</dd></div>)}
      </dl>
      <div className="mail-body" ref={draftPreview} key={row.id}>
        <p className="mail-clipped" dir="auto">{draft.body}
          {draft.htmlText && <>{ "\n\n" }<strong>{draft.note}</strong>{"\n"}{draft.htmlText}</>}
        </p>
        <button className="secondary">{t("Show all", "Pokaż całość")}</button>
      </div>
    </> : <>
      <p dir="auto">{title}</p>
      <p className="matter-log">{details}</p>
    </>}
    {row.input && <div><small>{source}</small><p className="passage" dir="auto">{row.input.message}</p></div>}
    {result && <p dir="auto">{result}</p>}
    {status === "pending" && <div className="row wrap">
      <small className="question-expiry">{expiry}</small>
      {buttons.map(({ text, params }, index) =>
        <button key={index} className={params.approve && !params.always ? "primary" : "secondary"} disabled={disabled}
          onClick={e => run(e.currentTarget, () => choose(params))}>{text}</button>)}
    </div>}
  </article>;
}
