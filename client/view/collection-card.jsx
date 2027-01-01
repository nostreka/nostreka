// SPDX-License-Identifier: MPL-2.0
// What Tet gathered for a project. The person reviews it once, and the same card then takes it back.
import { useEffect, useRef, useState } from "react";
import { filesCount, plural } from "./file-count.js";
import { request, run, t } from "./ui.js";

const talks = n => plural(n, ["conversation", "conversations"], ["rozmowa", "rozmowy", "rozmów"]);
const items = n => plural(n, ["item", "items"], ["element", "elementy", "elementów"]);
// What Tet can no longer reach has no title and cannot go in.
const open = row => row.title !== undefined && ["proposed", "failed"].includes(row.state);
const entriesOf = view => view.groups.flatMap(group => group.entries);
// What a person would expect to go in: everything Tet was sure of.
export const suggested = view => view.state === "proposed" ? entriesOf(view).filter(row => open(row) && !row.uncertain).map(row => row.key) : [];

// A project made for a review in which everything failed is still there to take back.
export const canUndo = view => view.state === "done" &&
  (entriesOf(view).some(row => row.state === "added") || (view.project.isNew && !!view.project.id && !view.project.archived));

export function tally(rows) {
  const threads = rows.filter(row => row.kind === "thread"), files = rows.filter(row => row.kind === "file").length;
  const along = threads.reduce((sum, row) => sum + (row.files ?? 0), 0);
  return [threads.length && talks(threads.length) + (along ? t(` with ${filesCount(along)}`, ` (${threads.length === 1 ? "w niej" : "w nich"} ${filesCount(along)})`) : ""), files && filesCount(files)].filter(Boolean).join(", ");
}

const reasons = {
  gone: ["no longer available", "już niedostępne"],
  moved: ["moved to another Space since", "przeniesione w międzyczasie do innego Space"],
  other_project: ["put into another project since", "trafiło w międzyczasie do innego projektu"],
  offline: ["its computer is off", "komputer z tym plikiem jest wyłączony"],
  changed: ["changed since, so it stays as it is", "zmienione w międzyczasie, więc zostaje bez zmian"],
};
const reason = row => row.reason && t(...reasons[row.reason] ?? ["didn’t work", "nie udało się"]);
const marks = { added: ["In the project", "W projekcie"], present: ["Was already there", "Już tam było"], undone: ["Taken back", "Cofnięte"] };

function Entry({ row, chosen, choose, locked, takeBack }) {
  const title = row.title === undefined ? t("No longer available", "Już niedostępne") : row.title || t("Untitled", "Bez tytułu");
  const about = [row.kind === "thread" ? t("Conversation", "Rozmowa") + (row.files ? " · " + filesCount(row.files) : "") : t("File", "Plik"),
    row.source && t("from ", "z: ") + row.source, row.inProject && open(row) && t("now in the project ", "teraz w projekcie ") + row.inProject,
    marks[row.state] && t(...marks[row.state]), reason(row)].filter(Boolean).join(" · ");
  const text = <span className="grow"><span dir="auto">{title}</span><small>{about}</small></span>;
  return <li>
    {open(row) && choose ?
      <label className="row"><input type="checkbox" checked={chosen.has(row.key)} disabled={locked} onChange={e => choose([row.key], e.target.checked)} />{text}</label> :
      <div className="row">{text}{row.state === "added" && takeBack &&
        <button className="accent" disabled={locked} aria-label={t("Take out of the project: ", "Wyjmij z projektu: ") + title}
          onClick={e => run(e.currentTarget, () => takeBack(row.key))}>{t("Take out", "Wyjmij")}</button>}</div>}
  </li>;
}

function Group({ group, chosen, choose, locked, takeBack, unfolded }) {
  const box = useRef(null), free = group.entries.filter(row => open(row)).map(row => row.key);
  const picked = free.filter(key => chosen.has(key)).length, unsure = group.entries.every(row => row.uncertain);
  useEffect(() => { if (box.current) box.current.indeterminate = picked > 0 && picked < free.length; });
  return <section className="collection-group">
    <div className="row">
      {choose && free.length > 0 && <input ref={box} type="checkbox" checked={picked === free.length} disabled={locked}
        aria-label={group.title} onChange={() => choose(free, picked < free.length)} />}
      <details className="grow" open={unfolded}>
        <summary><strong dir="auto">{group.title}</strong>{unsure && <span className="collection-unsure">{t("Uncertain", "Niepewne")}</span>}<small>{tally(group.entries)}</small></summary>
        {group.why && <p className="muted" dir="auto">{group.why}</p>}
        <ul>{group.entries.map(row => <Entry key={row.key} {...{ row, chosen, choose, locked, takeBack }} />)}</ul>
      </details>
    </div>
  </section>;
}

function Outside({ view }) {
  const missing = [view.unavailable > 0 && t(`${items(view.unavailable)} unavailable to Tet`, `${items(view.unavailable)}: brak dostępu dla Teta`),
    view.offline > 0 && t(`${items(view.offline)} on a computer that is off`, `${items(view.offline)} na wyłączonym komputerze`),
    view.already > 0 && t(`${items(view.already)} already in the project`, `${items(view.already)} już w projekcie`)].filter(Boolean).join(" · ");
  return <>
    {view.outside.length > 0 && <details className="collection-outside">
      <summary>{t(`${items(view.outside.length)} in other Spaces, left there`, `${items(view.outside.length)} w innych Spaces, zostaje tam`)}</summary>
      <ul>{view.outside.map((row, index) => <li key={index}><span dir="auto">{row.title || t("Untitled", "Bez tytułu")}</span> <small>{row.space}</small></li>)}</ul>
    </details>}
    {missing && <small>{missing}</small>}
  </>;
}

export function CollectionCard({ id, text, revision, disabled, status }) {
  const [view, setView] = useState(), [chosen, setChosen] = useState(new Set()), [failed, setFailed] = useState(false), [busy, setBusy] = useState(false);
  const held = useRef(undefined);
  function show(next) {
    const before = held.current;
    // An answer that was overtaken by a newer one would bring old states back.
    if (before && before.revision > next.revision) return;
    held.current = next;
    setView(next);
    if (before?.state !== next.state) setChosen(new Set(suggested(next)));
  }
  async function load() {
    try {
      show(await request("collection", { id }));
      setFailed(false);
    } catch (error) { if (error.name !== "AbortError") setFailed(true); }
  }
  useEffect(() => {
    if (disabled) return;
    if (!held.current || (revision && held.current.revision < revision)) void load();
    // What Tet may reach can change without a new revision, so coming back to the window reads the card again.
    const back = () => void load();
    addEventListener("focus", back);
    return () => removeEventListener("focus", back);
  }, [id, revision, disabled]);
  async function act(action, keys) {
    setBusy(true);
    try { show(await request("collection", { id, action, ...(keys && { keys }) })); } finally { setBusy(false); }
  }
  const choose = (keys, on) => setChosen(now => { const next = new Set(now); for (const key of keys) next[on ? "add" : "delete"](key); return next; });
  const split = text.indexOf("\n"), name = view?.project.name ?? (split < 0 ? text : text.slice(0, split));
  const note = view?.note ?? (split < 0 ? "" : text.slice(split + 1));
  const rows = view ? entriesOf(view) : [], locked = disabled || busy;
  const picked = rows.filter(row => open(row) && chosen.has(row.key)), of = state => rows.filter(row => row.state === state);
  const proposed = view?.state === "proposed", done = view?.state === "done", closed = ["dismissed", "replaced"].includes(view?.state);
  const label = view && { proposed: t("Waiting for you", "Czeka na Ciebie"), done: t("Gathered", "Zebrane"), undone: t("Taken back", "Cofnięte"),
    dismissed: t("Declined", "Odrzucone"), replaced: t("A newer review is below", "Nowsza wersja jest niżej") }[view.state];
  const readers = view && [...view.readers, ...(view.hiddenReaders ? [t(`${view.hiddenReaders} hidden`, `ukryte: ${view.hiddenReaders}`)] : [])].join(", ");
  return <section className="matter stack collection" data-state={proposed ? "waiting" : done ? "done" : "cancelled"}>
    <div className="matter-heading row"><strong className="grow">{t("Gather into a project", "Zebranie do projektu")}</strong><span role="status">{label}</span></div>
    <h3><bdi>{name}</bdi>{proposed && view.project.isNew && <small>{t("new project", "nowy projekt")}</small>}</h3>
    {note && !done && view?.state !== "undone" && <p dir="auto">{note}</p>}
    {failed && !view && <div className="row wrap"><small className="warning">{t("Couldn’t load what was gathered.", "Nie udało się wczytać zebranych rzeczy.")}</small>
      <button className="accent" onClick={e => run(e.currentTarget, load)}>{t("Retry", "Spróbuj ponownie")}</button></div>}
    {done && <p>{of("added").length ? t("In the project now: ", "W projekcie są teraz: ") + tally(of("added")) + "." : t("Nothing was added.", "Nic nie zostało dodane.")}
      {of("failed").length > 0 && " " + t(`Didn’t go in: ${items(of("failed").length)}.`, `Nie weszło: ${items(of("failed").length)}.`)}</p>}
    {view?.state === "undone" && <p>{of("undone").length > 0 ? t(`Taken back: ${items(of("undone").length)}.`, `Cofnięto: ${items(of("undone").length)}.`) :
      !of("kept").length && t("Nothing was added.", "Nic nie zostało dodane.")}
      {of("kept").length > 0 && " " + t(`Left as they are because they changed since: ${items(of("kept").length)}.`, `Zostało, bo zmieniło się w międzyczasie: ${items(of("kept").length)}.`)}
      {view.project.archived && view.project.isNew && " " + t("The empty project is in the archive.", "Pusty projekt jest w archiwum.")}</p>}
    {view && !closed && view.groups.map((group, index) => <Group key={index} {...{ group, chosen, locked }} unfolded={rows.length <= 6}
      choose={proposed || done ? choose : undefined} takeBack={done ? key => act("undo", [key]) : undefined} />)}
    {proposed && <>
      <Outside view={view} />
      <small>{t(`In the Space ${view.space}. Nothing is copied or moved, and nobody gains access.`, `W Space ${view.space}. Nic nie jest kopiowane ani przenoszone i nikt nie zyskuje dostępu.`)}
        {readers && " " + t(`Agents in these Spaces can see it, as before: ${readers}.`, `Widzą to, jak dotąd, także agenci w: ${readers}.`)}</small>
    </>}
    {proposed && <div className="row wrap end">
      <button className="secondary" disabled={locked} onClick={e => run(e.currentTarget, () => act("dismiss"))}>{t("Not now", "Nie teraz")}</button>
      <button className="primary" disabled={locked || !picked.length} onClick={e => run(e.currentTarget, () => act("apply", picked.map(row => row.key)))}>
        {picked.length ? t("Gather ", "Zbierz ") + items(picked.length) : t("Choose something", "Wybierz coś")}</button>
    </div>}
    {done && <div className="row wrap">
      {view.project.id && <button className="secondary" disabled={disabled} onClick={e => run(e.currentTarget, () => request("openSpace", { spaceId: view.project.id }))}>{t("Open project", "Otwórz projekt")}</button>}
      {picked.length > 0 && <button className="accent" disabled={locked} onClick={e => run(e.currentTarget, () => act("apply", picked.map(row => row.key)))}>{t("Add ", "Dodaj ") + items(picked.length)}</button>}
      {canUndo(view) && <button className="accent" disabled={locked} onClick={e => run(e.currentTarget, () => act("undo"))}>{t("Undo", "Cofnij")}</button>}
    </div>}
    {status}
  </section>;
}
