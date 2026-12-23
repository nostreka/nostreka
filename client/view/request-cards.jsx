// SPDX-License-Identifier: MPL-2.0
import { useId, useState } from "react";
import { ArrowUpRight, Eye, EyeOff, KeyRound, Link2, LockKeyhole, MonitorUp } from "lucide-react";
import { Markdown } from "./markdown.jsx";
import { Tool } from "./controls.jsx";
import { request, run, t } from "./ui.js";

const errors = new Map([
  ["This secret request was already answered.", "Na tę prośbę już odpowiedziano."],
  ["This secret request no longer exists.", "Tej prośby już nie ma."],
  ["The agent that asked has stopped, so this secret can't be used.", "Agent, który o to prosił, już nie pracuje."],
  ["This link request was already answered.", "Na tę prośbę już odpowiedziano."],
  ["This link request no longer exists.", "Tej prośby już nie ma."],
  ["This belongs to the environment's owner.", "Może to zrobić tylko właściciel tego komputera."],
  ["That computer is offline.", "Ten komputer jest offline."],
  ["Paste a pairing code from that computer.", "Wklej kod parowania z tamtego komputera."],
  ["Couldn’t send the answer. Try again.", "Nie udało się wysłać odpowiedzi. Spróbuj jeszcze raz."],
]);
export const cardError = message => t(message, errors.get(message) ?? message);

function Actions({ label, ready, decline, disabled, submit, send }) {
  return <div className="approval-actions row wrap">
    <button type="button" className="primary" disabled={disabled || !ready} onClick={submit}>{label}</button>
    <button type="button" className="secondary" disabled={disabled} onClick={() => send({ dismiss: true })}>{decline}</button>
  </div>;
}

function Choices({ label, rows, value, disabled, onChange }) {
  const name = useId();
  return <fieldset className="card-choices" disabled={disabled}>
    <legend>{label}</legend>
    {rows.map(row => <label key={row.id} className="row">
      <input type="radio" name={name} checked={row.id === value} disabled={!!row.reason} onChange={() => onChange(row.id)} />
      <span><bdi>{row.label}</bdi>{(row.reason || row.detail) && <small>{row.reason || row.detail}</small>}</span>
    </label>)}
  </fieldset>;
}

// Plain text inputs drawn as dots: a password field would offer the agent's secret to the browser's own logins.
function SecretInput({ label, hidden, ...props }) {
  const [shown, setShown] = useState(!hidden);
  return <label className="secret-field">
    <span>{label}</span>
    <span className="row">
      <input type="text" dir="ltr" autoComplete="off" autoCapitalize="none" spellCheck={false} className={shown ? "" : "masked"} {...props} />
      {hidden && <Tool icon={shown ? EyeOff : Eye} label={shown ? t("Hide value", "Ukryj wartość") : t("Show value", "Pokaż wartość")}
        action={() => setShown(!shown)} />}
    </span>
  </label>;
}

function SecretCard({ item, disabled, send, links }) {
  const [values, setValues] = useState({});
  const fields = item.fields ?? [{ name: "", label: item.prompt, placeholder: item.placeholder || t("Paste the secret", "Wklej sekret") }];
  const filled = Object.fromEntries(fields.map(field => [field.name, (values[field.name] ?? "").trim()]).filter(([, value]) => value));
  const ready = fields.every(field => field.optional || filled[field.name]) && Object.keys(filled).length > 0;
  const submit = () => { if (ready && !disabled) send({ values: filled }); };
  return <div className="approval-body">
    {item.reason?.trim() && <Markdown text={item.reason} links={links} />}
    {item.page && <button type="button" className="secondary" onClick={e => run(e.currentTarget, () => request("openLink", { url: item.page.url }))}>
      {t("Open ", "Otwórz ") + item.page.host}<ArrowUpRight aria-hidden /></button>}
    {fields.map(field => <SecretInput key={field.name} hidden={field.secret !== false} disabled={disabled}
      label={field.optional ? field.label + t(" (optional)", " (opcjonalnie)") : field.label} placeholder={field.placeholder}
      value={values[field.name] ?? ""} onChange={e => setValues({ ...values, [field.name]: e.target.value })}
      onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }} />)}
    <small className="row"><LockKeyhole aria-hidden />{item.shared ?
      t("Kept out of the conversation. This agent’s commands can read it for 24 hours.",
        "Nie trafi do rozmowy. Polecenia tego agenta mogą go odczytać przez 24 godziny.") :
      t("Stored securely. The agent never sees it.", "Zapisany bezpiecznie. Agent go nie zobaczy.")}</small>
    <Actions label={t("Save", "Zapisz")} decline={t("Decline", "Odrzuć")} {...{ ready, disabled, submit, send }} />
  </div>;
}

const access = [
  { id: "read-only", label: t("Read only", "Tylko odczyt") },
  { id: "approval-required", label: t("Supervised", "Z nadzorem") },
  { id: "auto-accept-edits", label: t("Auto-accept edits", "Akceptuj zmiany") },
  { id: "auto", label: "Auto" },
  { id: "full-access", label: t("Full access", "Pełny dostęp") },
];
const other = "other";

function LinkCard({ item, host, disabled, send, links }) {
  const { machines, hint } = item;
  const [picked, setPicked] = useState();
  const [draft, setDraft] = useState({ access: item.access, address: "", code: "" });
  if (!machines) return <Unavailable {...{ item, disabled, send }} />;
  const suggested = machines.find(row => row.environmentId === item.environmentId) ??
    (hint && machines.find(row => row.label.toLowerCase().includes(hint.toLowerCase())));
  const choice = item.url ? item.environmentId ?? other : picked ?? suggested?.environmentId;
  const machine = machines.find(row => row.environmentId === choice);
  const manual = choice === other;
  const address = item.url ?? draft.address.trim();
  const needsCode = manual || machine?.needsCode;
  const ready = !!choice && (machine?.linked || ((!manual || address) && (!needsCode || draft.code.trim())));
  const edit = patch => setDraft({ ...draft, ...patch });
  return <div className="approval-body">
    {item.reason?.trim() && <Markdown text={item.reason} links={links} />}
    <small>{t(`Agents on ${host} will be able to start and message threads there. You can revoke it on that computer.`,
      `Agenci na komputerze ${host} będą mogli zakładać tam wątki i do nich pisać. Możesz to cofnąć na tamtym komputerze.`)}</small>
    {!item.url && <Choices label={t("Computer", "Komputer")} value={choice} disabled={disabled} onChange={id => {
      setPicked(id);
      edit({ code: "" });
    }} rows={[...machines.map(row => ({ id: row.environmentId, label: row.label, detail: row.linked && t("Already linked", "Już połączony") })),
      { id: other, label: t("Another address…", "Inny adres…") }]} />}
    {manual && !item.url && <label className="secret-field"><span>{t("Address", "Adres")}</span>
      <input type="url" dir="ltr" placeholder="https://" value={draft.address} disabled={disabled}
        onChange={e => edit({ address: e.target.value, code: "" })} /></label>}
    {manual && address && <small className="warning">{t("This is not one of your known computers. The pairing code goes to ",
      "To nie jest żaden ze znanych komputerów. Kod parowania trafi na ")}<bdi>{URL.canParse(address) ? new URL(address).origin : address}</bdi></small>}
    {needsCode && <SecretInput label={t("Pairing code from that computer", "Kod parowania z tamtego komputera")} disabled={disabled}
      value={draft.code} onChange={e => edit({ code: e.target.value })} />}
    {choice && !machine?.linked && <label className="secret-field"><span>{t("What agents may do there", "Co agenci mogą tam robić")}</span>
      <select value={draft.access} disabled={disabled} onChange={e => edit({ access: e.target.value })}>
        {access.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>}
    <Actions label={machine?.linked ? t("Use this link", "Użyj tego połączenia") : t("Link", "Połącz")} decline={t("Decline", "Odrzuć")}
      {...{ ready, disabled, send }} submit={() => send({ environmentId: manual ? undefined : choice, url: address, access: draft.access,
        pairingCode: draft.code.trim() || undefined })} />
  </div>;
}

function HandoffCard({ item, disabled, send }) {
  const { machines } = item;
  const [picked, setPicked] = useState();
  const [project, setProject] = useState("");
  if (!machines) return <Unavailable {...{ item, disabled, send }} />;
  const usable = machines.filter(row => !row.reason);
  const machine = usable.find(row => row.environmentId === (picked ?? item.environmentId));
  const suggested = machine?.environmentId === item.environmentId ? item.projectId : undefined;
  const projectId = project || suggested;
  return <div className="approval-body">
    <small>{machines.length ? t("The conversation and its code move, including uncommitted changes. This copy becomes read-only.",
      "Przeniesie się rozmowa i kod, także niezacommitowane zmiany. Ta kopia będzie tylko do odczytu.") :
      t("This computer has no linked computers.", "Ten komputer nie ma połączonych komputerów.")}</small>
    {machines.length > 0 && <Choices label={t("Computer", "Komputer")} value={machine?.environmentId} disabled={disabled}
      rows={machines.map(row => ({ id: row.environmentId, label: row.label, reason: row.reason }))}
      onChange={id => { setPicked(id); setProject(""); }} />}
    {machine?.projects && !suggested && <label className="secret-field"><span>{t("Project", "Projekt")}</span>
      <select value={project} disabled={disabled} onChange={e => setProject(e.target.value)}>
        <option value="">{t("Choose a project", "Wybierz projekt")}</option>
        {machine.projects.map(row => <option key={row.id} value={row.id}>{row.title} · {row.workspaceRoot}</option>)}</select></label>}
    <Actions label={t("Move", "Przenieś")} decline={t("Not now", "Nie teraz")} ready={!!machine && (!machine.projects || !!projectId)}
      {...{ disabled, send }} submit={() => send({ environmentId: machine.environmentId, projectId })} />
  </div>;
}

function Unavailable({ item, disabled, send }) {
  return <div className="approval-body">
    <small role="status">{item.unavailable ? cardError(item.unavailable) : t("Checking your computers…", "Sprawdzam Twoje komputery…")}</small>
    <div className="approval-actions row wrap"><button type="button" className="secondary" disabled={disabled}
      onClick={() => send({ dismiss: true })}>{t("Decline", "Odrzuć")}</button></div>
  </div>;
}

// Seszat's own requests to the person. Everything a card sends goes to the host and never into the conversation.
export const cards = {
  secret: { icon: KeyRound, Body: SecretCard, heading: t("Secret needed", "Potrzebny sekret"), title: item => item.prompt },
  link: { icon: Link2, Body: LinkCard, heading: t("Link a computer", "Połączenie z komputerem"),
    title: item => item.prompt || t("Choose a computer", "Wybierz komputer") },
  handoff: { icon: MonitorUp, Body: HandoffCard, heading: t("Move this thread", "Przeniesienie wątku"),
    title: item => item.prompt || t("Choose a computer", "Wybierz komputer") },
};
