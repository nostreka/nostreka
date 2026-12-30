// SPDX-License-Identifier: MPL-2.0
import { canSave, inLibrary, olderVersion, readFile } from "./file-links.js";
import { button, confirm, date, dialog, el, field, icon, notice, request, t, tool } from "./ui.js";

export function saved(item) {
  const open = button(t("Open", "Otwórz"), () => request("openSaved", { id: item.id }));
  const undo = button(t("Undo", "Cofnij"), async () => {
    await request("undoSave", { id: item.id, revisionId: item.revisionId, from: item.spaceId });
    notice(t("Save undone", "Cofnięto zapis"));
  });
  notice(t("Saved “", "Zapisano „") + item.title + "”", open, undo);
}

export function note(text = "", ref) {
  const title = field(t("Note title", "Tytuł notatki"));
  const content = field(t("Note", "Notatka"), true, text);
  content.rows = 7;
  confirm(t("Save a note", "Zapisz notatkę"), [title, content], t("Save note", "Zapisz"), async () => {
    if (!title.value.trim() || !content.value.trim()) throw new Error(t("Enter a title and a note.", "Wpisz tytuł i treść notatki."));
    saved(await request("saveNote", { title: title.value.trim(), text: content.value, ref }));
  });
}

export function fileLabel(file) {
  return file.name + (file.version != null ? " · v" + file.version : "");
}

// A link to a path, unlike a file that came with a message.
export const hostFile = host => host ? t(`File on ${host}, not a copy in this conversation`, `Plik na komputerze ${host}, bez kopii w tej rozmowie`) :
  t("File on a computer, not a copy in this conversation", "Plik na komputerze, bez kopii w tej rozmowie");

// Only what is known. An older record has no delivery state, so nothing says that it was saved.
export function fileNote(file) {
  if (file.missing) return t("Unavailable", "Niedostępny");
  if (file.fileRef?.delivery === "pending") {
    if (file.delivery?.reason === "storage_full") return t("Waiting for space", "Brak miejsca na zapis");
    if (file.delivery?.reason === "unavailable") return t("Waiting for connection", "Zapis czeka na połączenie");
    return t("Saving…", "Zapisywanie…");
  }
  if (file.fileRef?.delivery === "failed" && file.delivery?.reason === "conflict")
    return t("Not saved · A newer version exists", "Nie zapisano · Istnieje nowsza wersja");
  if (file.fileRef?.delivery === "failed" && file.delivery?.reason === "missing_base")
    return t("Save the previous version first", "Najpierw zapisz poprzednią wersję");
  if (file.fileRef?.delivery === "failed") return t("Not saved", "Nie zapisano");
  return olderVersion(file) ? t("Newer version available", "Jest nowsza wersja") : "";
}

// The web page reads these from Tet itself, because a work computer has no library.
export const savedVersion = ({ spaceId, itemId, revisionId }) => ({ spaceId, id: itemId, versionId: revisionId });
export const previewFile = file => request("previewFile", { ref: file.ref, ...(inLibrary(file) && { saved: savedVersion(file.fileRef) }) });

export function saveVersion(file, ref, messages) {
  const statements = messages.filter(m => m.role === "user" && m.text).reverse();
  const select = el("select");
  select.ariaLabel = t("Keep a message with this version", "Zachowaj wiadomość razem z tą wersją");
  select.add(new Option(t("File only", "Sam plik")));
  for (const message of statements) {
    select.add(new Option(date(message.createdAt) + " · " + message.text.slice(0, 80)));
  }
  const selected = () => statements[select.selectedIndex - 1];
  const quote = el("blockquote");
  quote.hidden = true;
  select.addEventListener("change", () => {
    quote.hidden = !selected();
    quote.textContent = selected()?.text || "";
  });
  const fields = [el("p", "", fileLabel(file))];
  if (statements.length) fields.push(el("label", "stack", select.ariaLabel, select), quote);
  confirm(t("Save this version to Files", "Zapisz tę wersję w Plikach"), fields, t("Save", "Zapisz"), async () => {
    // A version that the library deleted or refused must not return to it from the message.
    if (inLibrary(file)) await readFile(file, previewFile);
    saved(await request("saveFile", { ref, statement: selected()?.ref }));
  });
}

export function files(items, parent, getMessages) {
  return (items || []).map(file => {
    const ref = file.ref || { ...parent, fileId: file.id };
    const open = button(fileLabel(file), () => request("openFile", { ref }), "file grow", "file");
    open.disabled = !!file.missing;
    const note = fileNote(file);
    if (note) open.append(" · " + note);
    if (!file.missing) open.append(icon("open"));
    const save = getMessages && canSave(file) && tool(t("Save this version to Files", "Zapisz tę wersję w Plikach"), "bookmark",
      () => saveVersion(file, ref, getMessages()));
    return el("div", "row attachment", open, save);
  });
}

export function result(hit) {
  const open = button("", () => request("openRef", { ref: hit.ref }), "result");
  open.append(el("strong", "", hit.title), el("span", "snippet", hit.text),
    el("small", "", [hit.author, date(hit.createdAt), hit.sourceLabel, hit.archivedSpace && t("Archived Space", "Space w archiwum")].filter(Boolean).join(" · ")));
  return el("div", "source", open, ...files(hit.files, hit.ref));
}

const reactions = [
  ["👍", t("I agree. This works for me.", "Zgoda. Pasuje mi to.")],
  ["👎", t("Let's skip this direction.", "Odpuśćmy ten kierunek.")],
  ["❤️", t("I love this idea.", "Świetny pomysł.")],
  ["👀", t("I've seen this and I'm looking into it.", "Widzę to i sprawdzam.")],
  ["🤔", t("I have doubts.", "Mam wątpliwości.")],
  ["😂", t("That made me laugh.", "Rozbawiło mnie to.")],
];

export function react(message) {
  const choices = reactions.map(([emoji, meaning]) => {
    const selected = message.reaction === emoji;
    const choice = button(meaning, async () => {
      await request("react", { ref: message.ref, reaction: selected ? null : emoji });
      box.close();
    }, "choice");
    choice.prepend(el("span", "emoji", emoji));
    choice.ariaPressed = String(selected);
    return choice;
  });
  const box = dialog(t("React to this message", "Zareaguj na tę wiadomość"), el("div", "choices", ...choices),
    el("small", "", t("Reactions give feedback. Approvals require a separate reply.", "Reakcja to tylko opinia. Zgoda wymaga osobnej odpowiedzi.")));
}

export function addWatch(state, message) {
  const feed = el("select");
  feed.ariaLabel = t("Release feed", "Źródło wydań");
  for (const source of state.feeds) feed.add(new Option(source.name, source.id));
  const reminder = field(t("Reminder text", "Treść przypomnienia"), true);
  reminder.rows = 4;
  const details = el("small", "", t("Tet checks recent GitHub releases. It may miss older drafts or prereleases that become stable outside that list.", "Tet sprawdza ostatnie wydania na GitHubie. Może pominąć starszy szkic lub wersję wstępną, która stanie się stabilna poza tą listą."));
  function fill() {
    const source = state.feeds[feed.selectedIndex];
    details.hidden = !source.github;
    reminder.value = source.github
      ? t(`Bring me back to this message when the next stable GitHub release of ${source.name} ships.`,
        `Wróć ze mną do tej wiadomości, gdy na GitHubie wyjdzie następne stabilne wydanie ${source.name}.`)
      : t(`Bring me back to this message when the next public release of ${source.name} ships.`,
        `Wróć ze mną do tej wiadomości, gdy wyjdzie następne publiczne wydanie ${source.name}.`);
  }
  feed.addEventListener("change", fill);
  fill();
  confirm(t("Watch the next release", "Obserwuj następne wydanie"), [
    el("p", "snippet", message.text), feed, reminder, details,
    el("p", "", t("You’ll get a reminder in your conversation with Tet, with a link to this message. If Tet’s computer sleeps, checks resume when it wakes.", "Przypomnienie z linkiem do tej wiadomości dostaniesz w rozmowie z Tetem. Gdy komputer Teta śpi, sprawdzanie wraca po wybudzeniu.")),
  ], t("Start watching", "Obserwuj"), async () => {
    if (!reminder.value.trim()) throw new Error(t("Enter the reminder text.", "Wpisz treść przypomnienia."));
    const watch = await request("watch", { ref: message.ref, feedId: feed.value, agreement: reminder.value, confirmed: true });
    notice(t("Watching for the next release. ", "Tet obserwuje następne wydanie. ") + watch.timing,
      button(t("Watches", "Obserwowane"), () => request("openSpaces", { spaceId: state.spaceId, section: "watches" })));
  });
}
