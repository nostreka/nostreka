// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowUpRight, Eye, EyeOff, KeyRound, Link2, LockKeyhole, MonitorUp } from "lucide-react";
import { Markdown } from "./markdown.jsx";
import { Tool } from "./controls.jsx";
import { dialog, el, request, run, t } from "./ui.js";

const errors = new Map([
  ["Update Nostreka AI on this computer.", "Zaktualizuj Nostreka AI na tym komputerze."],
  ["Update Nostreka AI on this computer and Tet’s computer.", "Zaktualizuj Nostreka AI na tym komputerze i komputerze Teta."],
  ["Tet must be online to keep this thread in its Space.", "Tet musi być online, żeby wątek pozostał w swoim Space."],
  ["This thread cannot move now.", "Teraz nie można przenieść tego wątku."],
  ["That environment is not linked.", "Te komputery nie są połączone."],
  ["The link expired.", "Połączenie wygasło."],
  ["Not answering right now.", "Komputer nie odpowiada."],
  ["This link is read-only, so nothing can be moved over it.", "Połączenie tylko do odczytu."],
  ["This secret request was already answered.", "Na tę prośbę już odpowiedziano."],
  ["This secret request no longer exists.", "Tej prośby już nie ma."],
  ["The agent that asked has stopped, so this secret can't be used.", "Agent, który o to prosił, już nie pracuje."],
  ["This link request was already answered.", "Na tę prośbę już odpowiedziano."],
  ["This link request no longer exists.", "Tej prośby już nie ma."],
  ["This belongs to the environment's owner.", "Może to zrobić tylko właściciel tego komputera."],
  ["Update Nostreka AI on this computer.", "Zaktualizuj Nostreka AI na tym komputerze."],
  ["Unlock Fleet on an installed computer to make a new link.", "Aby utworzyć połączenie, odblokuj Flotę w zainstalowanej aplikacji."],
  ["Check the link switches for both computers in Fleet.", "Sprawdź przełączniki połączeń obu komputerów we Flocie."],
  ["That computer is offline.", "Ten komputer jest offline."],
  ["Paste a pairing code from that computer.", "Wklej kod parowania z tamtego komputera."],
  ["Couldn’t send the answer. Try again.", "Nie udało się wysłać odpowiedzi. Spróbuj jeszcze raz."],
]);
export function cardError(message) {
  if (message === "Adding a project requires a full-access link.") return reasons.full_access_required;
  if (message === "Choose the destination project for this thread.") return reasons.choose_project;
  if (message === "The No project folder is unavailable.") {
    return t("This thread’s working folder is unavailable.", "Folder roboczy tego wątku jest niedostępny.");
  }
  if (message === "Update Seszat on the other machine before moving a No project thread.") {
    return t("Update Nostreka AI on the other computer to move a thread without a folder.",
      "Zaktualizuj Nostreka AI na drugim komputerze, żeby przenieść wątek bez folderu.");
  }
  const missing = /^No project there has this repository \((.+)\)\. Add it there first\.$/.exec(message);
  if (missing) return t(`No folder there contains this repository (${missing[1]}). Add it there first.`,
    `Na tym komputerze w żadnym folderze nie ma tego repozytorium (${missing[1]}). Najpierw je dodaj.`);
  const several = /^Several projects there have this repository; pick one: (.+)\.$/.exec(message);
  if (several) return t(`Choose one of the folders that contain this repository: ${several[1]}.`,
    `Wybierz jeden z folderów z tym repozytorium: ${several[1]}.`);
  return t(message, errors.get(message) ?? message);
}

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
      t("Kept out of the thread. This agent’s commands can read it for 24 hours.",
        "Nie trafi do wątku. Polecenia tego agenta mogą go odczytać przez 24 godziny.") :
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

function fleetHint(name, status) {
  if (status === "offline") return t(`${name} is offline.`, `${name} jest offline.`);
  if (status === "owner") return t(`Only the Seszat owner on ${name} can link this computer.`,
    `Tylko właściciel Seszata na komputerze ${name} może go połączyć.`);
  if (status === "unmanaged") return t(`Start Seszat through Nostreka AI on ${name} to use links.`,
    `Aby korzystać z połączeń, uruchom Seszata przez Nostreka AI na komputerze ${name}.`);
  if (status === "update") return t(`Update and restart Nostreka AI on ${name} to use links.`,
    `Aby korzystać z połączeń, zaktualizuj i uruchom ponownie Nostreka AI na komputerze ${name}.`);
}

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
  const ready = !!choice && !machine?.fleet && (machine?.linked || ((!manual || address) && (!needsCode || draft.code.trim())));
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
    {machine?.fleet && <small className="warning">{fleetHint(host, item.peerStatus) ??
      fleetHint(machine.label, machine.offline ? "offline" : machine.peerStatus) ??
      t("In Fleet, turn on links for both computers.", "We Flocie włącz połączenia na obu komputerach.")}</small>}
    {needsCode && <SecretInput label={t("Pairing code from that computer", "Kod parowania z tamtego komputera")} disabled={disabled}
      value={draft.code} onChange={e => edit({ code: e.target.value })} />}
    {choice && !machine?.fleet && !machine?.linked && <label className="secret-field"><span>{t("What agents may do there", "Co agenci mogą tam robić")}</span>
      <select value={draft.access} disabled={disabled} onChange={e => edit({ access: e.target.value })}>
        {access.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>}
    <Actions label={machine?.linked ? t("Use this link", "Użyj tego połączenia") : t("Link", "Połącz")} decline={t("Decline", "Odrzuć")}
      {...{ ready, disabled, send }} submit={() => send({ environmentId: manual ? undefined : choice, url: address, access: draft.access,
        pairingCode: draft.code.trim() || undefined })} />
  </div>;
}

const reasons = {
  link_expired: t("Link expired.", "Połączenie wygasło."),
  not_answering: t("Not answering right now.", "Komputer nie odpowiada."),
  read_only: t("Read-only link.", "Połączenie tylko do odczytu."),
  no_commit: t("The thread needs a Git repository with a commit.", "Wątek wymaga repozytorium Git z co najmniej jednym commitem."),
  project_missing: t("This repository is missing.", "Brakuje tego repozytorium."),
  several_projects: t("Several folders use this repository.", "To repozytorium jest w kilku folderach."),
  full_access_required: t("Adding a folder requires a full-access link.", "Dodanie folderu wymaga połączenia z pełnym dostępem."),
  choose_project: t("Choose a folder.", "Wybierz folder."),
};
export const moveTitle = t("Move to another computer", "Przenieś na inny komputer");
export function moveBlock(state) {
  if (state.moveAction?.blocked === "agents") return t("Subagents are working", "Podagenci pracują");
  if (state.moveAction?.blocked === "working") return t("Thread is busy", "Wątek pracuje");
  if (state.moveAction?.blocked === "home") return cardError("Tet must be online to keep this thread in its Space.");
  if (state.moveAction?.blocked === "update" || (state.spaceId && state.spaceId !== "personal" && !state.moveAction?.reservation))
    return cardError("Update Nostreka AI on this computer.");
}

function HandoffCard({ item, disabled, send }) {
  const { machines } = item;
  const [picked, setPicked] = useState();
  const [project, setProject] = useState("");
  if (!machines) return <Unavailable {...{ item, disabled, send }} />;
  const machine = machines.find(row => !row.reason && row.environmentId === (picked ?? item.environmentId));
  const suggested = machine?.environmentId === item.environmentId && machine?.projects?.find(p => p.id === item.projectId);
  const adding = machine?.addProject && (project === "+" || !machine.projects.length);
  const projectId = project || suggested?.id;
  return <div className="approval-body">
    <small>{machines.length
      ? t("The thread and code move together, including uncommitted changes. This copy becomes read-only.",
        "Przeniesiesz wątek i kod, także lokalne zmiany. Ta kopia będzie tylko do odczytu.")
      : t("In Fleet, confirm the list and turn on “Link to my other computers” for both computers.",
        "We Flocie potwierdź listę i włącz „Połącz z pozostałymi komputerami” na obu komputerach.")}</small>
    {machines.length ? <Choices label={t("Computer", "Komputer")} value={machine?.environmentId} disabled={disabled}
      rows={machines.map(row => ({ id: row.environmentId, label: row.label,
        reason: row.reason && (reasons[row.reasonCode] ?? cardError(row.reason)),
        detail: row.addProject ? reasons.project_missing : row.detail && (reasons[row.reasonCode] ?? cardError(row.detail)) }))}
      onChange={id => { setPicked(id); setProject(""); }} /> : <p>{t("No linked computers.", "Brak połączonych komputerów.")}</p>}
    {!!machine?.projects?.length && <label className="secret-field"><span>{t("Folder", "Folder")}</span>
      <select value={projectId ?? ""} disabled={disabled} onChange={e => setProject(e.target.value)}>
        <option value="" disabled>{t("Choose a folder", "Wybierz folder")}</option>
        {machine.addProject && <option value="+">{t("Add folder", "Dodaj folder")} · {machine.addProject.title}</option>}
        {machine.projects.map(row => <option key={row.id} value={row.id}>{row.title} · {row.workspaceRoot}</option>)}</select></label>}
    {adding && <p>{t("Add ", "Dodaj ")}<bdi>{machine.addProject.repository || machine.addProject.title}</bdi>
      {t(" on ", " na komputerze ")}<bdi>{machine.label}</bdi></p>}
    <Actions label={adding ? t("Add and move", "Dodaj i przenieś") : t("Move", "Przenieś")}
      decline={item.manual ? t("Cancel", "Anuluj") : t("Not now", "Nie teraz")}
      ready={!!machine && (!machine.projects || !!projectId || adding)} {...{ disabled, send }}
      submit={() => send({ handoff: true, environmentId: machine.environmentId, ...(adding ? { addProject: machine.addProject } : { projectId }) })} />
  </div>;
}

function MoveDialog({ state, close }) {
  const [item, setItem] = useState({ manual: true });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(moveBlock(state));
  const { threadId } = state;
  useEffect(() => {
    if (!moveBlock(state)) request("handoffOptions", { threadId }).then(setItem, e => setError(cardError(e.message)));
  }, [state, threadId]);
  async function send(params) {
    if (params.dismiss) return close();
    setBusy(true);
    setError("");
    try { await request("respond", { threadId, ...params }); close(); }
    catch (e) { setError(cardError(e.message)); setBusy(false); }
  }
  return <>
    {(item.machines || !error) && <HandoffCard item={item} disabled={busy} send={send} />}
    {error && <p className="warning" role="alert">{error}</p>}
  </>;
}

export function openHandoff(state) {
  const body = el("div", "move-thread");
  const box = dialog(moveTitle, body);
  const root = createRoot(body);
  box.addEventListener("close", () => root.unmount(), { once: true });
  root.render(<MoveDialog state={state} close={() => box.close()} />);
}

export function HandoffNotice({ state }) {
  const { label, state: phase, lastError } = state.handoff;
  if (phase === "failed") return <p className="warning">{t(`Couldn’t move to ${label}. `, `Nie udało się przenieść wątku na ${label}. `)}
    {cardError(lastError)}{" "}{state.moveAction && <button className="accent" disabled={!!moveBlock(state)}
      onClick={() => openHandoff(state)}>{t("Try again", "Spróbuj ponownie")}</button>}</p>;
  const draft = state.draft;
  if (phase === "departed") return <><p>{t(`This thread continues on ${label}. This copy is read-only.`,
    `Wątek jest teraz na komputerze ${label}. Ta kopia jest tylko do odczytu.`)}{" "}
    <button className="accent" onClick={e => run(e.currentTarget, () => request("openHandoff"))}>{t("Open thread", "Otwórz wątek")}</button></p>
    {(draft?.text || draft?.files?.length > 0 || draft?.quote) && <details>
      <summary>{t("Saved draft", "Zapisany szkic")}</summary>
      <p className="saved-draft">{[draft.quote, draft.text, ...draft.files?.map(f => f.name) ?? []].filter(Boolean).join("\n")}</p>
    </details>}</>;
  return <p className="working">{phase === "pending" ?
    t(`Moving to ${label} after this turn. Send a message to keep the thread here.`,
      `Wątek trafi na ${label} po tej odpowiedzi. Wyślij wiadomość, żeby został tutaj.`) :
    t(`Moving to ${label}…`, `Przenoszę na ${label}…`)}</p>;
}

function Unavailable({ item, disabled, send }) {
  return <div className="approval-body">
    <small role="status">{item.unavailable ? cardError(item.unavailable) : t("Checking your computers…", "Sprawdzam Twoje komputery…")}</small>
    <div className="approval-actions row wrap"><button type="button" className="secondary" disabled={disabled}
      onClick={() => send({ dismiss: true })}>{item.manual ? t("Cancel", "Anuluj") : t("Decline", "Odrzuć")}</button></div>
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
