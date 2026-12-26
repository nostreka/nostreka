// SPDX-License-Identifier: MPL-2.0
import { permissionModes as modes } from "./permission-modes.js";
import { date, el, locale, size, t } from "./ui.js";

const pl = t(false, true);
const kinds = [
  { kind: "worktree", field: "worktreeAfterDays", label: t("Worktrees", "Worktree"),
    hint: t("Counted from the last activity in the thread.", "Liczone od ostatniej aktywności w wątku.") },
  { kind: "browser-artifacts", field: "browserArtifactsAfterDays", label: t("Browser artifacts", "Pliki z przeglądarki"),
    hint: t("Screenshots and recordings made by agents.", "Zrzuty ekranu i nagrania zrobione przez agentów.") },
  { kind: "logs", field: "logsAfterDays", label: t("Logs", "Logi"),
    hint: t("Files still being written to stay.", "Pliki, które są jeszcze zapisywane, zostają.") },
];

// The engine explains itself in English. A reason missing here stays in English.
const reasons = [
  [/^Thread is pinned$|^An owning Seszat thread is pinned\.$/, "Wątek jest przypięty"],
  [/^The workspace has not reached its inactivity threshold\.$/, "Od ostatniej aktywności minęło za mało czasu"],
  [/^The workspace still contains ignored files\.$/, "Katalog zawiera pliki ignorowane przez Git"],
  [/^The workspace contains modified or untracked source files\.$/, "Katalog zawiera zmiany lub nowe pliki"],
  [/^Oldest idle checkout above the managed budget\.$/, "Najdłużej nieużywany katalog ponad limitem"],
  [/^Oldest idle checkout eligible under disk pressure\.$/, "Przy braku miejsca ten katalog można usunąć jako pierwszy"],
  [/^The workspace is expired and would be removed by --apply\.$/, "Upłynął czas przechowywania katalogu"],
  [/^Source is retained; --apply would remove generated data: (.+)\.$/, "Kod zostaje. Do usunięcia są wygenerowane pliki z $1"],
  [/^Inactive for (\d+) of (\d+) days?$/, "Bez aktywności od $1 z $2 dni"],
  [/^Inactive for (\d+) days?$/, "Dni bez aktywności: $1"],
  [/^Has uncommitted changes \((\d+) files?\)$/, "Ma niezapisane w commicie zmiany (pliki: $1)"],
  [/^Has commits that are not merged or pushed$/, "Ma commity, których nie scalono ani nie wypchnięto"],
  [/^No rules apply$/, "Nie dotyczy go żadna reguła"],
  [/^No thread uses this (?:worktree|folder)(, and it isn't a git worktree)?$/, "Nie używa go żaden wątek"],
  [/^Workspace is in use$/, "Jest w użyciu"],
  [/^Shared by (\d+) threads$/, "Wspólny dla wątków: $1"],
  [/^Thread is running or has pending work$/, "Wątek działa albo ma zaległą pracę"],
  [/^Thread has no branch$/, "Wątek nie ma gałęzi"],
  [/^Open terminal$/, "Otwarty terminal"],
  [/^Provider session is still open$/, "Sesja agenta jest jeszcze otwarta"],
  [/^Repository or branch changed$/, "Zmieniło się repozytorium albo gałąź"],
  [/^Pull request was merged$/, "Pull request został scalony"],
  [/^Thread was deleted$/, "Wątek został usunięty"],
  [/^Not checked in time; a cleanup takes the time it needs$/, "Zabrakło czasu na sprawdzenie"],
  [/^The default branch has commits this computer has not fetched; a cleanup fetches them first$/,
    "Główna gałąź ma commity, których nie ma jeszcze na tym komputerze"],
  [/^Its commit is on no branch this computer knows; a cleanup fetches first$/, "Jego commita nie ma na żadnej znanej gałęzi"],
  [/^This computer lacks commits or files needed to compare the branches$/, "Na tym komputerze brakuje danych do porównania gałęzi"],
  [/^Has commits beyond the default branch$/, "Ma commity spoza głównej gałęzi"],
  [/^No commits beyond the default branch$/, "Nie ma własnych commitów"],
  [/^Not settled$/, "Wątek nie jest zakończony"],
  [/^Worktree could not be fully inspected$/, "Nie udało się go w pełni sprawdzić"],
  [/^Not every (?:worktree was listed|file was checked) in time$/, "Zabrakło czasu, żeby sprawdzić wszystko"],
  [/^Older than (\d+) days?$/, "Starsze niż (dni): $1"],
  [/^In a subfolder, or not older than (\d+) days?$/, "W podfolderze albo nie starsze niż (dni): $1"],
  [/^Rotated or from a deleted thread, and older than (\d+) days?$/, "Zamknięte albo z usuniętego wątku, starsze niż (dni): $1"],
  [/^Still written to, or not older than (\d+) days?$/, "Jeszcze zapisywane albo nie starsze niż (dni): $1"],
  [/^Cleanup is off$/, "Czyszczenie jest wyłączone"],
  [/^No expired files$/, "Nie ma wystarczająco starych plików"],
  [/^Removed (\d+) .+$/, "Usunięte pliki: $1"],
];
function why(reason) {
  if (reason === "Contains a project checkout") return t("Contains the repository's main folder", "Zawiera główny folder repozytorium");
  if (reason === "Project is unavailable") return t("The repository's main folder is unavailable", "Główny folder repozytorium jest niedostępny");
  if (reason === "Project branch is unavailable") return t("The branch in the main folder is unavailable", "Gałąź w głównym folderze jest niedostępna");
  if (reason === "Has commits beyond the project branch") return t("Has commits beyond the branch in the main folder", "Ma commity spoza gałęzi w głównym folderze");
  if (reason === "No commits beyond the project branch") return t("No commits beyond the branch in the main folder", "Nie ma commitów spoza gałęzi w głównym folderze");
  const known = pl && reasons.find(([pattern]) => pattern.test(reason));
  return known ? reason.replace(...known) : reason;
}

const failed = () => t("Couldn’t save. Check the connection and try again.",
  "Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.");
const space = ({ bytes, bytesComplete }) => (bytesComplete === false ? t("at least ", "co najmniej ") : "") + size(bytes);

function button(label, action, className = "") {
  const control = el("button", className, label);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}

function entryRow({ kind, reason, path, threadTitle, bytes, bytesComplete, files }) {
  const name = kind === "worktree" ? threadTitle || path?.split("/").pop() || kinds[0].label :
    kinds.find(k => k.kind === kind).label + (files ? t(" · files: ", " · pliki: ") + files.toLocaleString(locale) : "");
  return el("li", "", el("div", "row", el("strong", "", name), bytes !== null && el("small", "", space({ bytes, bytesComplete }))),
    path && el("code", "", path), el("small", "", why(reason)));
}

/** What a preview says, split by outcome. `more` is how many worktrees the engine left out of the list. */
export function previewGroups({ entries, categories }) {
  const counts = categories.find(c => c.kind === "worktree")?.counts;
  return Object.fromEntries(["remove", "unknown", "keep"].map(outcome => {
    const listed = entries.filter(entry => entry.outcome === outcome);
    const worktrees = listed.filter(entry => entry.kind === "worktree").length;
    return [outcome, { listed, more: Math.max(0, (counts?.[outcome] ?? 0) - worktrees) }];
  }));
}

const list = ({ listed, more }) => el("ul", "storage-list", ...listed.map(entryRow),
  more > 0 && el("li", "", t("More worktrees not listed here: ", "Pozostałe worktree, których tu nie widać: ") + more));

export function removalSummary(removals = []) {
  const listed = removals.slice(0, 50);
  let bytes = 0, bytesComplete = true;
  for (let i = listed.length; i < removals.length; i++) {
    const item = removals[i];
    bytes += item.bytes ?? 0;
    if (item.bytes === null || !item.bytesComplete) bytesComplete = false;
  }
  return { listed, more: removals.length - listed.length, bytes, bytesComplete };
}

function managedReport({ managedStorage, entries }) {
  if (!managedStorage) return el("p", "error", t("No storage estimate available.", "Brak danych o zajętym miejscu."));
  const { volumes, idleLogicalBytes, expiredBuildBytes, expiredDependencyBytes, protectedCount, largest, complete } = managedStorage;
  const removals = removalSummary(managedStorage.removals);
  const titles = new Map(entries.filter(e => e.threadTitle).map(e => [e.threadId, e.threadTitle]));
  const row = (label, value) => el("li", "row", el("span", "", label), el("strong", "", value));
  const measured = bytes => !complete && !bytes ? "—" : space({ bytes, bytesComplete: complete });
  return el("div", "box", el("h3", "", t("Agent storage", "Miejsce zajmowane przez agentów")),
    !complete && el("p", "", t("Incomplete scan. Some folders could not be measured.",
      "Nie udało się zmierzyć wszystkich folderów. Wyniki są częściowe.")),
    el("ul", "storage-list",
      row(t("Idle worktrees in budget", "Nieaktywne worktree objęte limitem"), measured(idleLogicalBytes)),
      row(t("Expired builds", "Wyniki kompilacji po terminie"), measured(expiredBuildBytes)),
      row(t("Expired dependencies", "Zależności po terminie"), measured(expiredDependencyBytes)),
      row(t("Protected folders", "Chronione foldery"), !complete && !protectedCount ? "—" : protectedCount),
      ...volumes.map(({ volume, active, reservedBytes }) => row(
        t("Volume ", "Wolumin ") + volume + t(" · active setups: ", " · w trakcie przygotowania: ") + active, size(reservedBytes))),
      !volumes.length && row(t("Reserved now", "Obecnie zarezerwowane"), size(0))),
    managedStorage.removals && el("h3", "", t("Would remove", "Do usunięcia") + " · " + managedStorage.removals.length),
    removals.listed.length > 0 && el("ul", "storage-list", ...removals.listed.map(item =>
      el("li", "", el("div", "row", el("strong", "", item.kind === "worktree" ? "Worktree" :
        item.kind === "scratch" ? t("Scratch folder", "Folder roboczy") : t("Builds and dependencies", "Wyniki kompilacji i zależności")),
          item.bytes === null ? t("Unknown", "Nie wiadomo") : space(item)),
        el("code", "", item.path), el("small", "", item.threads.map(thread => thread.title || thread.threadId).join(", ")),
        item.inactiveSince && el("small", "", t("Idle since ", "Bez aktywności od ") + date(item.inactiveSince)))),
      removals.more > 0 && row(t("Remaining items: ", "Pozostałe pozycje: ") + removals.more, space(removals))),
    largest.length > 0 && el("h3", "", t("Largest measured worktrees", "Największe zmierzone worktree")),
    largest.length > 0 && el("ul", "storage-list", ...largest.map(({ threadId, logicalBytes, reclaimableBytes, reason }) =>
      el("li", "", el("div", "row", el("strong", "", titles.get(threadId) || threadId), size(logicalBytes)),
        el("small", "", why(reason)), el("small", "", reclaimableBytes === null ?
          t("Space to reclaim unknown", "Nie wiadomo, ile miejsca można odzyskać") :
          t("Could reclaim ", "Można odzyskać ") + size(reclaimableBytes))))),
    el("small", "", t("Sizes count file contents. Copies and links can share disk space.",
      "Rozmiary wynikają z długości plików. Kopie i dowiązania mogą współdzielić miejsce na dysku.")));
}

function agentStorage({ call, check, cancelCheck, signal, setBusy, onSave }) {
  const section = el("section", "agent-storage"), report = el("div"), status = el("p"), hint = el("small");
  section.hidden = true;
  status.setAttribute("role", "status");
  let saved, busy = false;
  const fields = [
    ["managedBudgetGiB", t("Idle worktree budget", "Limit dla nieaktywnych worktree"), "GiB"],
    ["setupReserveGiB", t("Reserve per setup", "Rezerwa na przygotowanie worktree"), "GiB"],
    ["childTempMinutes", t("Subagent temporary files", "Pliki tymczasowe subagentów"), "min"],
    ["tempHours", t("Thread temporary files", "Pliki tymczasowe wątków"), "h"],
    ["buildHours", t("Build outputs", "Wyniki kompilacji"), "h"],
    ["dependencyHours", t("Installed dependencies", "Zainstalowane zależności"), "h"],
    ["finishedHours", t("Finished worktrees", "Worktree zakończonych wątków"), "h"],
    ["inactiveHours", t("Other idle worktrees", "Pozostałe nieaktywne worktree"), "h"],
    ["scratchHours", t("Idle scratch folders", "Nieaktywne foldery robocze"), "h"],
  ].map(([key, title, unit]) => {
    const input = el("input");
    input.type = "number";
    input.min = unit === "GiB" ? 0 : 1;
    input.max = unit === "GiB" ? 1048576 : unit === "min" ? 525600 : 8760;
    input.required = key !== "managedBudgetGiB" && key !== "scratchHours";
    if (!input.required) input.placeholder = t("No limit", "Bez limitu");
    input.ariaLabel = title + " (" + unit + ")";
    input.addEventListener("input", () => { report.replaceChildren(); status.textContent = ""; update(); });
    return { key, input, nested: unit !== "GiB", node: el("li", "storage-days",
      el("div", "", el("strong", "", title), key === "scratchHours" && el("small", "", t(
        "The whole folder is permanently deleted, but messages, attachments and files of pinned or running threads stay.",
        "Cały folder znika bezpowrotnie, ale wiadomości, załączniki i pliki przypiętych lub działających wątków zostają."))),
      el("span", "", input, unit)) };
  });
  const discard = el("input");
  discard.type = "checkbox";
  discard.setAttribute("role", "switch");
  discard.addEventListener("change", () => { report.replaceChildren(); status.textContent = ""; update(); });
  const toggle = el("label", "choice role-switch", el("span", "", t("Discard local changes at expiry", "Usuwaj lokalne zmiany po terminie"),
    el("small", "", t("Local edits, untracked and ignored files and commits on no branch are lost for good, but branches and files of pinned or running threads stay.",
      "Lokalne zmiany, nieśledzone i ignorowane pliki oraz commity poza gałęziami przepadają, ale gałęzie i pliki przypiętych lub działających wątków zostają."))), discard);
  const cancel = button(t("Cancel", "Anuluj"), () => cancelCheck(true));
  cancel.hidden = true;
  const preview = button(t("Preview agent storage", "Sprawdź zajęte miejsce"), () => submit(false));
  const save = button(t("Save limits", "Zapisz limity"), () => submit(true));
  section.append(el("h2", "", t("Agent workspaces", "Katalogi robocze agentów")),
    el("p", "", t("Only idle worktrees managed by this computer count toward the budget. Clear the budget to turn it off. Pin a thread to protect its files.",
      "Limit dotyczy tylko nieaktywnych worktree zarządzanych przez ten komputer. Puste pole wyłącza limit. Przypnij wątek, żeby chronić jego pliki.")),
    el("ul", "", ...fields.slice(0, 2).map(f => f.node)),
    el("details", "", el("summary", "", t("How long to keep files", "Jak długo przechowywać pliki")),
      el("p", "", t("These rules also apply without a budget.", "Te reguły obowiązują też bez limitu.")),
      el("ul", "", ...fields.slice(2, -1).map(f => f.node)), toggle, el("ul", "", fields.at(-1).node)),
    el("div", "actions", preview, cancel, save), hint, status, report);

  function patch() {
    const changes = {};
    if (!toggle.hidden && discard.checked !== saved.managedRetention.discardLocalChanges)
      changes.managedRetention = { discardLocalChanges: discard.checked };
    for (const { key, input, nested, node } of fields) {
      if (node.hidden) continue;
      const value = input.value === "" ? null : Number(input.value);
      if (value !== (nested ? saved.managedRetention[key] : saved[key])) {
        if (nested) (changes.managedRetention ??= {})[key] = value;
        else changes[key] = value;
      }
    }
    return changes;
  }
  function update() {
    if (!saved) return;
    discard.disabled = busy;
    for (const { input } of fields) input.disabled = busy;
    const invalid = fields.find(({ input }) => !input.validity.valid);
    save.hidden = !invalid && !Object.keys(patch()).length;
    save.disabled = preview.disabled = busy || !!invalid;
    hint.textContent = invalid ? invalid.input.ariaLabel + t(" · whole numbers ", " · liczby całkowite ") +
      invalid.input.min + "–" + invalid.input.max : save.hidden ? "" :
      t("Saving also starts regular cleanup with the rules already saved on this computer.",
        "Zapisanie uruchamia też zwykłe czyszczenie według reguł zapisanych na tym komputerze.");
  }
  async function submit(write) {
    const storageCleanup = patch();
    cancel.hidden = write;
    setBusy(true);
    status.className = "";
    status.textContent = write ? t("Saving…", "Zapisuję…") : t("Checking space…", "Sprawdzam miejsce…");
    report.replaceChildren();
    try {
      if (write) {
        await call("setHostSettings", { storageCleanup });
        saved = { ...saved, ...storageCleanup, managedRetention: { ...saved.managedRetention, ...storageCleanup.managedRetention } };
        onSave();
        status.textContent = t("Limits saved.", "Limity zapisane.");
      } else {
        const result = await check(storageCleanup, true);
        if (signal.aborted) return;
        status.textContent = "";
        if (!result) return;
        report.replaceChildren(managedReport(result));
        report.scrollIntoView({ block: "nearest" });
      }
    } catch {
      if (signal.aborted) return;
      status.className = "error";
      status.textContent = write ? failed() : t("Couldn’t check space. Try again.", "Nie udało się sprawdzić miejsca. Spróbuj ponownie.");
    } finally { cancel.hidden = true; setBusy(false); }
  }
  return { section, busy(value) { busy = value; update(); }, load(settings) {
    section.hidden = !settings;
    const edits = saved && patch();
    saved = settings;
    if (!saved) return;
    toggle.hidden = !Object.hasOwn(saved.managedRetention, "discardLocalChanges");
    if (edits?.managedRetention?.discardLocalChanges === undefined) discard.checked = saved.managedRetention.discardLocalChanges;
    for (const { key, input, nested, node } of fields) {
      node.hidden = nested && !Object.hasOwn(saved.managedRetention, key);
      if (!Object.hasOwn((nested ? edits?.managedRetention : edits) ?? {}, key))
        input.value = (nested ? saved.managedRetention[key] : saved[key]) ?? "";
    }
    report.replaceChildren();
    update();
  } };
}

/** One computer's thread defaults and storage. `call` reaches the management methods named in `methods`. */
export function threadsStorage(root, { call, methods, signal }) {
  const canPreview = methods.includes("server.previewStorageCleanup");
  const status = el("p"), cleanupStatus = el("p"), saveHint = el("small"), safety = el("p"), custom = el("p");
  for (const node of [status, cleanupStatus]) node.setAttribute("role", "status");
  const say = (node, text, error = false) => {
    node.className = error ? "error" : "";
    node.textContent = text;
  };
  let saved, checking, working = false, latest = 0;

  // Every choice above the cleanup saves as soon as it changes.
  async function save(control, patch, undo) {
    control.disabled = true;
    say(status, "");
    try {
      await call("setHostSettings", patch);
      Object.assign(saved, patch);
    } catch {
      if (signal.aborted) return;
      undo();
      say(status, failed(), true);
    } finally { control.disabled = false; }
  }

  const mode = el("select"), modeHint = el("small");
  const describeMode = () => { modeHint.textContent = modes[mode.value]?.[1] ?? ""; };
  mode.addEventListener("change", () => {
    describeMode();
    save(mode, { defaultRuntimeMode: mode.value }, () => { mode.value = saved.defaultRuntimeMode; describeMode(); });
  });

  function toggle(key, title, hint, on = true, off = false) {
    const input = el("input");
    input.type = "checkbox";
    input.setAttribute("role", "switch");
    input.addEventListener("change", () =>
      save(input, { [key]: input.checked ? on : off }, () => { input.checked = saved[key] === on; }));
    return { show: () => { input.checked = saved[key] === on; },
      node: el("label", "choice role-switch", el("span", "", title, el("small", "", hint)), input) };
  }
  const toggles = [
    toggle("autoResumeLimitedThreads", t("Resume after a limit", "Wznawiaj po limicie"),
      t("A thread stopped by a limit continues when the limit renews. When off, it waits for you.",
        "Wątek zatrzymany przez limit rusza dalej, gdy limit się odnowi. Po wyłączeniu czeka na Ciebie.")),
    // Off is the engine's default: it offers to compact when the person comes back.
    toggle("idleCompaction", t("Compact idle threads", "Kompaktuj nieużywane wątki"),
      t("Shortens the context of long Claude Code threads while you’re away. Uses your limit.",
        "Skraca kontekst długich wątków Claude Code, gdy z nich nie korzystasz. Zużywa Twój limit."), "beforeCacheExpires", "onReturn"),
    toggle("promptSuggestionsEnabled", t("Suggest the next message", "Podpowiadaj następną wiadomość"),
      t("Agents propose what to write next. Uses your limit.", "Agenci proponują, co napisać dalej. Zużywa Twój limit.")),
  ];

  const rows = kinds.map(({ kind, field, label, hint }) => {
    const input = el("input"), usage = el("small");
    input.type = "number";
    input.min = 1;
    input.max = 3650;
    input.placeholder = t("Never", "Nigdy");
    input.ariaLabel = label + t(": remove after days", ": usuń po dniach");
    input.addEventListener("input", edited);
    return { kind, field, input, usage, node: el("li", "storage-days",
      el("div", "", el("strong", "", label), usage, el("small", "", hint)), el("span", "", input, t("days", "dni"))) };
  });
  const saveDays = button(t("Save", "Zapisz"), storeDays);
  const cleanUp = button(t("Clean up now", "Wyczyść teraz"), showPreview);
  const preview = el("div"), last = el("div"), database = el("section");
  const cancel = button(t("Cancel", "Anuluj"), () => cancelCheck(false));
  cancel.hidden = true;
  const agents = agentStorage({ call, check, cancelCheck, signal, onSave: edited, setBusy(value) {
    working = value;
    preview.inert = value;
    update();
  } });
  root.classList.add("threads-storage");
  root.replaceChildren(
    el("section", "", el("h2", "", t("New threads", "Nowe wątki")),
      el("label", "", t("Permissions", "Uprawnienia"), mode), modeHint,
      el("p", "", t("Existing threads keep their permissions.", "Istniejące wątki zachowują swoje uprawnienia.")),
      ...toggles.map(item => item.node), status),
    el("section", "", el("h2", "", t("Cleanup", "Czyszczenie")),
      el("p", "", t("Remove after this many days. Leave empty to keep everything.",
        "Usuwaj po tylu dniach. Zostaw puste, żeby niczego nie usuwać.")), safety, custom,
      el("ul", "", ...rows.map(row => row.node)), el("div", "actions", saveDays, canPreview && cleanUp, cancel), saveHint,
      !canPreview && el("p", "", t("Update Nostreka AI on this computer to see the space used and clean up now.",
        "Zaktualizuj Nostreka AI na tym komputerze, żeby zobaczyć zajęte miejsce i wyczyścić je teraz.")),
      cleanupStatus, preview, last),
    agents.section, database);

  const typed = ({ input }) => input.validity.badInput ? NaN : input.value === "" ? null : Number(input.value);
  const values = () => Object.fromEntries(rows.map(row => [row.field, typed(row)]));
  const valid = () => rows.every(({ input }) => input.validity.valid);
  const changed = () => rows.some(row => typed(row) !== saved.storageCleanup[row.field]);
  // Removing earlier than before is what makes a save delete something.
  const stricter = () => rows.some(row => {
    const days = typed(row), before = saved.storageCleanup[row.field];
    return days !== null && (before === null || days < before);
  });

  function update() {
    agents.busy(working);
    const dirty = changed();
    saveDays.hidden = !dirty;
    saveDays.disabled = cleanUp.disabled = working || !valid();
    for (const { input } of rows) input.disabled = working;
    saveHint.textContent = !valid() ? t("Enter whole days from 1 to 3650.", "Wpisz pełne dni od 1 do 3650.") :
      dirty && stricter() ? t("Saving also cleans up right away. To see what goes first, use Clean up now.",
        "Zapisanie od razu uruchamia czyszczenie. Żeby najpierw zobaczyć, co zniknie, użyj Wyczyść teraz.") : "";
  }
  function edited() {
    preview.className = "";
    preview.replaceChildren();
    say(cleanupStatus, "");
    update();
  }

  async function busy(text, action) {
    working = true;
    update();
    say(cleanupStatus, text);
    try {
      return await action();
    } finally {
      working = false;
      if (!signal.aborted) update();
    }
  }

  async function storeDays() {
    const storageCleanup = values();
    await busy(t("Saving…", "Zapisuję…"), async () => {
      try {
        await call("setHostSettings", { storageCleanup });
        saved.storageCleanup = storageCleanup;
        preview.replaceChildren();
        preview.className = "";
        say(cleanupStatus, Object.values(storageCleanup).some(days => days !== null) ?
          t("Saved. Cleanup runs now and then every hour.", "Zapisano. Czyszczenie działa teraz, a potem co godzinę.") :
          t("Saved.", "Zapisano."));
      } catch { if (!signal.aborted) say(cleanupStatus, failed(), true); }
    });
  }

  // The space comes from the same check as the list, so an unfinished check for these days serves both.
  function cancelCheck(includeManagedStorage) {
    checking?.cancel(null);
    if (methods.includes("cancelStoragePreview")) call("cancelStoragePreview", { includeManagedStorage }).catch(() => {});
  }

  function check(storageCleanup, managed = false) {
    const input = { storageCleanup, ...(managed && { includeManagedStorage: true }) };
    const key = JSON.stringify(input);
    if (checking?.key === key) return checking.result;
    const { promise, resolve } = Promise.withResolvers();
    const current = checking = { key, cancel: resolve, result: Promise.race([call("server.previewStorageCleanup", input), promise]) };
    for (const { usage } of rows) usage.textContent ||= t("Checking space…", "Sprawdzam miejsce…");
    current.result.then(result => {
      if (checking !== current || signal.aborted) return;
      for (const { kind, usage } of rows) {
        if (!result) { usage.textContent = ""; continue; }
        const category = result.categories.find(c => c.kind === kind);
        usage.textContent = category ? t("Takes ", "Zajmuje ") + space(category) : "";
      }
    }, () => {
      if (checking !== current || signal.aborted) return;
      for (const { usage } of rows) usage.textContent = t("Couldn’t check the space.", "Nie udało się sprawdzić miejsca.");
    }).finally(() => { if (checking === current) checking = null; });
    return current.result;
  }

  async function showPreview() {
    const storageCleanup = values();
    preview.replaceChildren();
    preview.className = "";
    await busy(t("Checking what would go. This can take a few minutes. Nothing is removed yet.",
      "Sprawdzam, co zniknie. Może to potrwać kilka minut. Na razie nic nie jest usuwane."), async () => {
      try {
        cancel.hidden = false;
        const result = await check(storageCleanup);
        if (signal.aborted) return;
        say(cleanupStatus, "");
        if (result) renderPreview(result, storageCleanup);
      } catch {
        if (!signal.aborted) say(cleanupStatus, t("Couldn’t check. Nothing was removed. Try again.",
          "Nie udało się sprawdzić. Nic nie usunięto. Spróbuj ponownie."), true);
      } finally { cancel.hidden = true; }
    });
  }

  function renderPreview(result, storageCleanup) {
    const { remove, unknown, keep } = previewGroups(result);
    const some = group => group.listed.length + group.more > 0;
    const freed = result.categories.reduce((sum, { removable }) => ({ bytes: sum.bytes + removable.bytes,
      bytesComplete: sum.bytesComplete && removable.bytesComplete }), { bytes: 0, bytesComplete: true });
    const close = () => { preview.replaceChildren(); preview.className = ""; cleanUp.focus(); };
    const run = button(changed() ? t("Save and clean up", "Zapisz i wyczyść") : t("Clean up", "Wyczyść"),
      () => runCleanup(storageCleanup), "danger");
    const canRun = some(remove) || some(unknown);
    preview.className = "box";
    preview.replaceChildren(...[
      el("h3", "", some(remove) ? t("Will be removed · ", "Do usunięcia · ") + space(freed) : t("Nothing to remove", "Nie ma czego usunąć")),
      some(remove) && list(remove),
      some(unknown) && el("h3", "", t("Can’t tell yet", "Jeszcze nie wiadomo")),
      some(unknown) && el("p", "", t("The cleanup checks these again and may remove them.",
        "Czyszczenie sprawdzi to jeszcze raz i może to usunąć.")),
      some(unknown) && list(unknown),
      some(keep) && el("details", "", el("summary", "", t("Stays", "Zostaje")), list(keep)),
      canRun && changed() && el("p", "", t("These days are saved too. Cleanup then runs every hour.",
        "Zapisze to też podane dni. Potem czyszczenie działa co godzinę.")),
      el("div", "actions", canRun && run, button(canRun ? t("Cancel", "Anuluj") : t("Close", "Zamknij"), close)),
    ].filter(Boolean));
    preview.scrollIntoView({ block: "nearest" });
  }

  async function runCleanup(storageCleanup) {
    preview.inert = true;
    await busy(t("Cleaning up…", "Czyszczę…"), async () => {
      try {
        const report = await call("server.runStorageCleanup", { storageCleanup });
        if (signal.aborted) return;
        saved.storageCleanup = storageCleanup;
        preview.replaceChildren();
        preview.className = "";
        say(cleanupStatus, t("Cleaned up. Freed ", "Wyczyszczono. Zwolniono ") + size(report.bytesFreed) + ".");
        renderLast(report);
        check(storageCleanup).catch(() => {});
      } catch {
        if (!signal.aborted) say(cleanupStatus, t("Couldn’t confirm the cleanup. Check again to see what the last one did.",
          "Nie udało się potwierdzić czyszczenia. Sprawdź ponownie, żeby zobaczyć, co zrobiło ostatnie."), true);
      }
    });
    preview.inert = false;
  }

  function renderLast(report) {
    if (!report) return last.replaceChildren(el("p", "", t("No cleanup since this computer’s engine started.",
      "Od uruchomienia silnika na tym komputerze nie było czyszczenia.")));
    const { removed, failed: errors } = report.counts;
    const group = outcome => {
      const entries = report.entries.filter(entry => entry.outcome === outcome);
      return entries.length > 0 && el("div", "", el("strong", "", outcome === "removed" ? t("Removed", "Usunięto") :
        t("Couldn’t remove", "Nie udało się usunąć")), list({ listed: entries, more: 0 }));
    };
    const line = t("Last cleanup: ", "Ostatnie czyszczenie: ") + date(report.finishedAt) + " · " +
      (removed ? t("freed ", "zwolniono ") + size(report.bytesFreed) : t("nothing removed", "nic nie usunięto")) +
      (errors ? t(" · failed: ", " · nieudane: ") + errors : "");
    last.replaceChildren(removed || errors ? el("details", "", el("summary", "", line), group("failed"), group("removed")) :
      el("p", "", line));
  }

  function renderDatabase(state) {
    database.replaceChildren(el("h2", "", t("Thread database", "Baza wątków")),
      el("p", "", !state ? t("Its size isn’t known yet.", "Jej rozmiar nie jest jeszcze znany.") :
        t("Takes ", "Zajmuje ") + size(state.databaseBytes) + ". " + t("Could be reclaimed: ", "Można odzyskać: ") +
        size(state.reclaimableBytes) + "."),
      state?.incrementalVacuumEnabled ? el("p", "", t("Free space returns to the disk by itself.",
        "Wolne miejsce samo wraca na dysk.")) : "");
  }

  function renderSettings(dirty) {
    mode.replaceChildren(...Object.entries(modes)
      // The settings file can hold this one, but it is not offered.
      .filter(([id]) => id !== "auto-accept-edits" || id === saved.defaultRuntimeMode)
      .map(([id, [label]]) => Object.assign(el("option", "", label), { value: id })));
    mode.value = saved.defaultRuntimeMode;
    describeMode();
    for (const item of toggles) item.show();
    if (!dirty) for (const { field, input } of rows) input.value = saved.storageCleanup[field] ?? "";
    const { custom: other, removesUntracked } = saved.worktreeRules ?? {};
    safety.textContent = removesUntracked ?
      t("The settings file on this computer allows removing worktrees with new files Git doesn’t track.",
        "Plik ustawień na tym komputerze pozwala usuwać worktree z nowymi plikami, których Git nie śledzi.") :
      t("This cleanup keeps worktrees with uncommitted changes. Agent workspace limits apply separately. Files ignored by Git go with the worktree.",
        "To czyszczenie zachowuje worktree ze zmianami bez commita. Limity katalogów agentów działają osobno. Pliki ignorowane przez Gita znikają razem z worktree.");
    custom.textContent = other ? t("The settings file on this computer has more worktree rules. They can remove or keep worktrees regardless of the days here.",
      "Plik ustawień na tym komputerze ma dodatkowe reguły dla worktree. Mogą je usuwać lub zachowywać niezależnie od podanych tu dni.") : "";
    update();
  }

  async function load() {
    const read = ++latest;
    const settings = await call("getHostSettings", {});
    if (signal.aborted || read !== latest) return;
    // Days someone is still editing survive a refresh.
    const dirty = !!saved && changed();
    saved = settings;
    agents.load(canPreview && saved.managedStorage);
    renderSettings(dirty);
    const fresh = render => value => { if (!signal.aborted && read === latest) render(value); };
    const missing = node => fresh(() => node.replaceChildren(el("p", "", t("Couldn’t read this. Check again.",
      "Nie udało się tego odczytać. Sprawdź ponownie."))));
    call("server.getStorageCleanupReport", {}).then(fresh(renderLast), missing(last));
    call("server.getDatabaseStorage", {}).then(fresh(renderDatabase), missing(database));
    if (canPreview && !working) check(values()).catch(() => {});
  }

  return { load };
}
