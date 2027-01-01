// SPDX-License-Identifier: MPL-2.0
// The rule of shared/spaces.mjs. A project is always reachable from work in the Space that holds it.
export const sees = (reader, source) => (reader.parentId ?? reader.id) === (source.parentId ?? source.id) ||
  !!(reader.seesOthers && source.visibleToOthers);
// An archived Space says so wherever its name shows.
export const spaceLabel = ({ name, archived }, t) => archived ? name + " · " + t("Archived", "W archiwum") : name;

function attachmentSize(bytes, t, locale) {
  if (typeof bytes !== "number") return "";
  const units = ["B", "KB", "MB", "GB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
  return bytes.toLocaleString(locale, { maximumFractionDigits: bytes < 10 ? 1 : 0 }) + " " + units[unit];
}

function mailDraft(args, t, locale) {
  const addresses = list => list?.map(({ name, email }) => name ? name + " <" + email + ">" : email).join(", ");
  const files = args.attachments?.map(({ name, size }) => [name || t("Attachment", "Załącznik"),
    attachmentSize(size, t, locale)].filter(Boolean).join(" · ")).join("\n");
  const fields = [
    [t("From", "Od"), addresses(args.from)],
    [t("To", "Do"), addresses(args.to)],
    [t("Cc", "DW"), addresses(args.cc)],
    [t("Bcc", "UDW"), addresses(args.bcc)],
    [t("Subject", "Temat"), args.subject || t("No subject", "Bez tematu")],
    [t("Attachments", "Załączniki"), files],
  ].filter(([, value]) => value);
  const note = t("The HTML version has different text.", "Wersja HTML ma inną treść.");
  return { fields, body: args.body, htmlText: args.htmlText, note };
}

// The home appends compact JSON to the tool title and truncates long summaries.
// Always show the complete bound arguments, including nested values.
export function describeAction(action, t, locale = t("en", "pl")) {
  const { summary, args, integration, tool, expiresAt, outcome } = action;
  const [name, ...parts] = summary.split(" · ");
  // Mail the home sent without a card. A finished one is a quiet line; anything else needs the whole card.
  const { receipt, copiesTo } = action;
  const copy = typeof copiesTo === "string";
  const title = copy ? t("Save attachment", "Zapisz załącznik") : receipt ? t("Sending without asking", "Wysyłka bez pytania") : parts.join(" · ").split(" {")[0] || tool;
  const recipients = receipt?.recipients.join(", ");
  const subject = receipt && (receipt.subject || t("No subject", "Bez tematu"));
  const draft = tool === "send_mail" && typeof args.body === "string" && Array.isArray(args.from) ? mailDraft(args, t, locale) : null;
  const details = draft ? [] : receipt ? [t("To", "Do") + ": " + recipients, t("Subject", "Temat") + ": " + subject] : Object.entries(args).map(([key, value]) => key + ": " + JSON.stringify(value));
  if (copy) details.unshift(args.name + " → " + copiesTo,
    t("The copy stays in Files after you disconnect mail.", "Kopia zostanie w Plikach po odłączeniu poczty."));
  const deadline = new Date(expiresAt);
  const status = action.status === "pending" && !(deadline > Date.now()) ? "expired" : action.status;
  const label = {
    pending: t("Waiting for you", "Czeka na Ciebie"), running: t("Working…", "W toku…"),
    done: t("Finished", "Zakończone"), failed: t("Failed", "Nieudane"),
    declined: t("Declined", "Odrzucono"), expired: t("Expired", "Wygasło"),
    continued: t("Continued", "Kontynuowano"),
    unknown: t("Outcome unknown", "Wynik nieznany"),
  }[status];
  const result = status === "unknown" ? t("Check what happened before asking again.",
    "Sprawdź, co się stało, zanim poprosisz ponownie.") : outcome?.error ||
    (copy && status === "done" ? t("The copy is in the project.", "Kopia jest w projekcie.") : outcome?.text);
  const { id, input } = action;
  const yes = copy ? t("Save copy", "Zapisz kopię") : draft ? t("Send", "Wyślij") : t("Yes", "Tak"), no = t("No", "Nie");
  const buttons = input ? input.choices.map(({ label, value }) => ({
    text: label ?? (typeof value === "boolean" ? (value ? yes : no) : value),
    params: { id, approve: true, choice: value },
  })) : [{ text: yes, params: { id, approve: true } }];
  // The home names the one recipient a rule can cover. With others on the draft, "this person" would be unclear.
  if (action.always) {
    const only = draft && [args.to, args.cc, args.bcc].flatMap(list => list ?? []).length === 1;
    buttons.push({ text: only ? t("Send and always to this person", "Wyślij i zawsze do tej osoby") :
      t("Send and always to ", "Wyślij i zawsze do ") + action.always, params: { id, approve: true, always: action.always } });
  }
  buttons.push({ text: input ? t("Decline", "Odrzuć") : no, params: { id, approve: false } });
  const source = input && t("Question from the integration", "Pytanie od integracji");
  const sent = receipt && ["running", "done"].includes(status) && {
    to: (status === "done" ? t("Sent", "Wysłano") : t("Sending…", "Wysyłanie…")) + " → " + recipients, subject };
  return { name, title, status, label, result, source, buttons, draft, sent,
    details: (receipt ? details : [[integration, tool].join(" · "), ...details]).join("\n"),
    expiry: t("Expires ", "Wygasa ") + deadline.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }) };
}

// Stands for every Space at once where a function takes the ID of one.
export const allSpaces = "all";

// How much waits for the person in each Space, with what waits in its projects.
export function waitingBySpace(spaces, waiting) {
  const holders = new Map(spaces.map(s => [s.id, s.parentId ?? s.id])), counts = {};
  for (const { spaceId, action } of waiting) {
    if (action && (action.status !== "pending" || Date.parse(action.expiresAt) <= Date.now())) continue;
    const id = holders.get(spaceId);
    if (id) counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}

// A quiet catalog can outlive the deadline. Redraw once when the next decision expires.
export function waitingCount(rows, win, refresh) {
  const now = Date.now();
  let count = 0, next = Infinity;
  for (const { action } of rows) {
    if (!action) count++;
    else if (action.status === "pending" && Date.parse(action.expiresAt) > now) {
      count++;
      next = Math.min(next, Date.parse(action.expiresAt));
    }
  }
  return { count, timer: Number.isFinite(next) ? win.setTimeout(refresh, next - now) : undefined };
}

// The switches in Settings and in the web app. A finished run stays quiet until the person asks for it.
export const noticeKinds = t => [["question", t("Questions", "Pytania")], ["approval", t("Approvals", "Zgody")],
  ["failed", t("Failed runs", "Nieudane przebiegi")], ["finished", t("Finished runs", "Zakończone przebiegi")],
  ["tet-message", t("Messages from Tet", "Wiadomości od Teta")], ["tet-card", t("Tet’s cards", "Karty Teta")],
  ["tet-reminder", t("Reminders", "Przypomnienia")]];
export const noticeDefault = kind => kind !== "finished";

// What an agent needs a person for on a page. Fixed words, so neither the agent nor the page can put anything here.
const pageSteps = {
  code: ["Enter a code", "Wpisz kod"],
  password: ["Finish signing in", "Dokończ logowanie"],
  card: ["Enter card details", "Podaj dane karty"],
  field: ["Fill in a field", "Wypełnij pole"],
  page: ["An agent needs you on this page", "Agent potrzebuje Cię na tej stronie"],
};
export const pageStep = step => (pageSteps[step] ?? pageSteps.page)[0];
// The end of a host name says whose site it is, so a long one loses its beginning.
export function pageSite(origin) {
  const host = URL.parse(origin)?.hostname.replace(/^www\./, "") ?? "";
  return host.length > 40 ? "…" + host.slice(-39) : host;
}
// Why this device asks for the Fleet passphrase. The reasons come from Connect.phraseNeeds. Only an installed
// browser has tabs to share.
export function phraseReason(needs, t) {
  if (needs.includes("changed")) return t("The Fleet passphrase was changed on another device. Enter the new one.",
    "Fraza Floty została zmieniona na innym urządzeniu. Wpisz nową.");
  if (needs.includes("tabs")) return t("Nostreka was updated. Enter your Fleet passphrase once so agents can use the tabs you share.",
    "Nostreka się zaktualizowała. Wpisz raz frazę Floty, żeby agenci mogli korzystać z udostępnionych kart.");
  if (needs.length) return t("Your computers offer something new. Enter your Fleet passphrase once to use it here.",
    "Twoje komputery mają nowe funkcje. Wpisz raz frazę Floty, żeby korzystać z nich tutaj.");
  return "";
}

export function pageNeed({ step, site }, t) {
  if (step === "page" || !pageSteps[step]) return t("An agent needs you on " + site, "Agent potrzebuje Cię na " + site);
  const [en, pl] = pageSteps[step];
  return t(en + " on " + site, pl + " na " + site);
}

// The answer that hands a page back, as Seszat and Tet put it to the agent. The agent keeps these words, the
// person reads their own language.
export const pageBack = "The page is yours again";
// An app older than Seszat loses the page on the way. Nobody can then hand the page back here, so its ready answer
// would be untrue. Seszat's own words tell its question from one a helper wrote.
export const pageLost = ({ id, page, questions }) => !page && (!!id?.startsWith("page:") ||
  !!questions?.some(q => q.id === "takeover" && q.options?.some(o => o.label === pageBack)));
export const pageBackText = t => t("The page is yours again.", "Oddaję stronę.");
export const pageReply = text =>
  /^Page request for tab \S+\n([^]*)\nTake a fresh preview_snapshot before continuing\.$/.exec(text ?? "")?.[1];

// The home describes an event without its content in English. Translate that where the notification is shown.
const plainNotices = {
  "Waiting for your answer.": "Czeka na Twoją odpowiedź.",
  "Approval needed.": "Potrzebna jest Twoja zgoda.",
  "The agent run failed.": "Przebieg agenta się nie udał.",
  "The agent finished.": "Agent skończył pracę.",
  ...Object.fromEntries(Object.values(pageSteps)),
};
export const noticeText = (body, t) => t(body, plainNotices[body] ?? body);

// `rows` always lists everything current, so each notice counts once and only if it came up after `since`.
// Tet's messages that arrive together after a break end with the newest one.
export function freshNotices(rows, seen, since) {
  const fresh = rows.filter(row => !row.later && !seen.has(row.id));
  for (const { id } of fresh) seen.add(id);
  const last = Math.max(...fresh.filter(row => row.kind === "tet-message").map(row => row.at));
  return fresh.filter(row => row.at >= since && (row.kind !== "tet-message" || row.at === last));
}

// The conversation scrolls. Only offer expansion when wrapping actually hides text.
export function draftPreview(box) {
  const [body, button] = box.children;
  const measure = () => { button.hidden = body.scrollHeight <= body.clientHeight; };
  const observer = new box.ownerDocument.defaultView.ResizeObserver(measure);
  observer.observe(body);
  measure();
  button.onclick = () => {
    observer.disconnect();
    body.classList.remove("mail-clipped");
    button.hidden = true;
  };
  return () => observer.disconnect();
}

// Both conversation pickers rebuild their rows on catalog changes. Keep the receipt
// for a decision made in this list until the person leaves the waiting filter.
export function waitingAction(action, link, el, t, decide, selected, report, locale) {
  const box = el("div", "integration-row", link);
  const info = el("div", "integration-details");
  const controls = el("div", action.input || action.always ? "integration-buttons choices" : "integration-buttons");
  controls.setAttribute("role", "status");
  box.append(info, controls);
  function render(row) {
    const { name, title, status, label, details, expiry, result, source, buttons, draft } = describeAction(row, t, locale);
    if (draft) {
      const body = el("div", "mail-clipped", draft.body);
      if (draft.htmlText) body.append("\n\n", el("strong", "", draft.note), "\n", draft.htmlText);
      const preview = el("div", "mail-body", body, el("button", "secondary", t("Show all", "Pokaż całość")));
      info.replaceChildren(el("strong", "", name),
        ...draft.fields.map(([label, value]) => el("div", "", el("strong", "", label + ": "), value)), preview);
      draftPreview(preview);
    } else info.replaceChildren(el("strong", "", name + " · " + title), el("div", "", details));
    if (row.input) info.append(el("small", "", source), el("div", "", row.input.message));
    if (status !== "pending") {
      controls.replaceChildren([label, result].filter(Boolean).join(" · "));
      return;
    }
    info.append(el("small", "", expiry));
    const options = buttons.map(({ text, params }) => {
      const button = el("button", params.approve && !params.always ? "primary" : "secondary", text);
      button.disabled = selected.has(row.id);
      button.onclick = () => choose(params);
      return button;
    });
    controls.replaceChildren(...options);
    async function choose(params) {
      if (Date.parse(row.expiresAt) <= Date.now()) return render(row);
      selected.add(row.id);
      for (const button of options) button.disabled = true;
      try {
        render(await decide(params));
      } catch (error) {
        selected.delete(row.id);
        for (const button of options) button.disabled = false;
        report(error);
      }
    }
  }
  render(action);
  return box;
}

// The list of threads is for coming back to a conversation, so it shows only open ones. A settled thread returns when it
// works or waits for the person. One at rest in an archived Space leaves with the Space, unless the filter names that
// Space (`chosen`). Search with an empty field lists the rest. `test/thread-list.cases.mjs` holds the cases for every client.
export const isListedThread = (row, chosen = false) => !row.scheduledInBackground && !row.hiddenHelper && (!!(row.waiting || row.running || row.background) ||
  (!row.archived && !row.settled && (chosen || !row.space?.archived || !!row.pinned || !!row.unread)));

// Variant 2a: Spaces with at least two unpinned open threads get headings in catalog order;
// single-thread Spaces follow below a separator with inline names. A thread without a verified Space stays unlabelled.
// When every thread is in one Space, a heading names it once, except for Personal, the default.
export function groupOpenThreads(rows, spaces = [], {
  spaceOf = row => row.spaceId,
  waitingOf = row => !!row.waiting,
  pinnedOf = row => !!row.pinned,
} = {}) {
  const topSpaces = spaces.filter(s => !s.parentId);
  const allById = new Map(spaces.map(s => [s.id, s]));
  const topById = new Map(topSpaces.map(s => [s.id, s]));
  const fallback = topById.has("personal") ? "personal" : topSpaces[0]?.id;
  const waitingFirst = list => [...list].sort((a, b) => (waitingOf(b) ? 1 : 0) - (waitingOf(a) ? 1 : 0));
  const pinned = [], unpinned = [], spaceOfRow = new Map(), activeSpaceIds = new Set();
  for (const row of rows) {
    let space = null;
    if (topSpaces.length) {
      const rawId = spaceOf(row);
      if (rawId !== null) {
        const raw = allById.get(rawId);
        const target = topById.get(raw?.parentId || rawId) || (fallback && topById.get(fallback)) || null;
        if (target) space = target;
      }
    }
    spaceOfRow.set(row, space);
    if (space) activeSpaceIds.add(space.id);
    (pinnedOf(row) ? pinned : unpinned).push(row);
  }
  const multiSpace = topSpaces.length > 1 && activeSpaceIds.size > 1;
  const showPinnedSpace = row => {
    const space = spaceOfRow.get(row);
    return !!space && (multiSpace || (topSpaces.length > 1 && space.id !== "personal"));
  };
  const onlySpace = topSpaces.length > 1 && activeSpaceIds.size === 1 && !activeSpaceIds.has("personal");
  if (!topSpaces.length || (activeSpaceIds.size <= 1 && !onlySpace)) {
    return { topSpaces, pinned, groups: [], singles: waitingFirst(unpinned), spaceOfRow, showPinnedSpace, multiSpace, showSingleSpace: false };
  }
  const buckets = new Map(), unplaced = [];
  for (const row of unpinned) {
    const space = spaceOfRow.get(row);
    if (!space) { unplaced.push(row); continue; }
    const list = buckets.get(space.id);
    if (list) list.push(row);
    else buckets.set(space.id, [row]);
  }
  const openSpaces = topSpaces.filter(s => (buckets.get(s.id)?.length ?? 0) > 0);
  const grouped = s => onlySpace || buckets.get(s.id).length >= 2;
  const groups = openSpaces.filter(grouped)
    .map(space => ({ space, rows: waitingFirst(buckets.get(space.id)) }));
  const singles = waitingFirst([
    ...openSpaces.filter(s => !grouped(s)).flatMap(s => buckets.get(s.id)),
    ...unplaced,
  ]);
  return { topSpaces, pinned, groups, singles, spaceOfRow, showPinnedSpace, showSingleSpace: true, multiSpace };
}

export function spaceFoldSummary(rows, waitingOf, t) {
  const waiting = rows.filter(waitingOf).length;
  return { waiting, text: waiting ? t(waiting + " waiting", "czeka " + waiting) : String(rows.length) };
}

export const workingMoveNote = t => t("Wait for the thread to finish before moving it.", "Poczekaj, aż wątek skończy pracę, zanim go przeniesiesz.");
export const tetOfflineMoveNote = t => t("Tet must be online to move a thread.", "Tet musi być online, żeby przenieść wątek.");
export const isWorkingMoveError = error => error?.status === 409 && /finish before moving|not ready to move|aż wątek skończy pracę/i.test(error.message || "");

// Who else gains access when something moves to the Space with this name. Its own agents are what the person chose.
export const moveReaders = ({ readers = [] }, name) => readers.filter(reader => reader !== name);

// Tet's matter in a moved thread stays in the Space where the person agreed on it.
export const moveMatter = ({ matter }, t) => matter && t("Tet’s matter stays in ", "Sprawa Teta zostaje w ") + matter.space + "." +
  (matter.continues ? "" : t(" Tet won’t be able to continue it.", " Tet nie będzie mógł jej dalej prowadzić."));

// What a dragged thread's move to a Space changes, as sentences.
export function moveReviewLines(plan, name, t) {
  const readers = moveReaders(plan, name), { unavailable = [] } = plan;
  return [
    readers.length && t("New access to the full history, including quotes: ", "Nowy dostęp do pełnej historii wraz z cytatami: ") + readers.join(", "),
    unavailable.length && t("The thread loses access to: ", "Wątek straci dostęp do: ") + unavailable.join(", "),
    moveMatter(plan, t),
  ].filter(Boolean);
}

// Dropping a thread on a Space is the choice. The person has to see only what changes access or ends Tet's work.
export const moveChangesAccess = (plan, name) =>
  !!(moveReaders(plan, name).length || plan.unavailable?.length || (plan.matter && !plan.matter.continues));

// Two Spaces or items can share a name, so each name counts as often as it occurs.
function hasMore(next = [], seen = []) {
  const left = [...seen];
  return next.some(name => {
    const at = left.indexOf(name);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}
const moveGoesFurther = (next, seen) => hasMore(next.readers, seen.readers) || hasMore(next.unavailable, seen.unavailable) ||
  !!next.matter && (next.matter.space !== seen.matter?.space || (seen.matter.continues && !next.matter.continues));

// Carries out a plan the person has seen. A stale one is read again: when it does no more than they agreed to, it goes
// through, and otherwise it comes back as `changed` for them to decide.
export async function moveByPlan(plan, preview, move) {
  for (let again = false; ; again = true) {
    try { return { moved: await move(plan.preview) ?? {} }; }
    catch (error) {
      if (error?.status !== 409 || isWorkingMoveError(error)) throw error;
      const next = await preview();
      // Nothing about access changed, so something else refused it, such as a file with the same name.
      if (next.preview === plan.preview) throw error;
      if (again || moveGoesFurther(next, plan)) return { changed: next };
      plan = next;
    }
  }
}

export const movedNote = (name, { readers = [] }, t) => t("Moved to “", "Przeniesiono do „") + name + t("”.", "”.") + (readers.length ?
  t(" Undo changes who can see it from now on, but not what has already been read.",
    " Cofnięcie zmieni przyszłą widoczność, ale nie cofnie danych już przeczytanych.") : "");
export const moveChangedNote = t => t("Access has changed. Check it and choose again.", "Dostęp się zmienił. Sprawdź i wybierz ponownie.");

// The page request a listed thread waits with. The row can be older than the answer, so whoever opens it asks again.
export const pageRequestOf = row => row.notices?.find(notice => notice.tag)?.requestId;

// A row for a helper's question on a device that cannot see its thread. Two can have the same title, and the list can
// change before the click, so the row itself says which thread and which page request it is about.
export const jobKey = ({ environmentId, threadId, requestId }) => "tet/" + JSON.stringify([environmentId, threadId, requestId]);
export const jobRequest = key => JSON.parse(key.slice(4))[2] ?? undefined;

// What goes on in one Space or in `allSpaces`, for the page. `rows` describe threads the way the web list does, and
// `counts` is what waitingBySpace says about every Space.
export function spaceActivity(spaceId, spaces, rows, { decisions = [], waiting = [], loading = false, counts } = {}) {
  const inside = new Map(spaces.filter(s => spaceId === allSpaces || s.id === spaceId || s.parentId === spaceId).map(s => [s.id, s]));
  const holder = id => inside.get(id)?.parentId ?? id;
  // A project has the threads assigned to it, which stay in the Space that holds it.
  const project = !!inside.get(spaceId)?.parentId;
  const belongs = row => !row.scheduledInBackground && (project ? row.projectId === spaceId : inside.has(row.spaceId));
  // Tet's card shows its work in the conversation with Tet. In a project it is one of the project's conversations too.
  const own = rows.filter(row => belongs(row) && !row.unplaced && (!row.hiddenHelper || (row.hiddenHelper === true && row.projectId)));
  const order = ["waiting", "failed", "limit", "", "background", "running"];
  const threads = rows.flatMap(row => {
    const { environmentId, threadId, title, unread } = row;
    const status = row.waiting ? "waiting" : row.running ? "running" : row.outcome || (row.background ? "background" : "");
    // A settled thread is done, however its last run ended and whether or not anybody read the result.
    const over = row.settled && !row.waiting && !row.running && !row.background;
    // An unplaced one has left its Space, and the home has yet to say where it went.
    // What the caretaker does shows while it goes on. The result is on the task. Whatever asks the person shows.
    const helper = row.hiddenHelper && !(project && row.hiddenHelper === true) && status !== "waiting" && !(row.hiddenHelper === "caretaker" && ["running", "background"].includes(status));
    if (!threadId || !belongs(row) || row.unplaced || helper || row.archived || over) return [];
    // A second question on a thread that already waited has its own notice.
    const page = status === "waiting" ? row.page ?? row.notices?.find(notice => notice.page)?.page : undefined;
    const requestId = status === "waiting" ? pageRequestOf(row) : undefined;
    const ask = status === "waiting" ? row.notices?.find(notice => ["question", "approval"].includes(notice.kind))?.id : undefined;
    return [{ environmentId, threadId, spaceId: holder(row.spaceId), status, unread: !!unread, time: Date.parse(row.date) || 0,
      title, ...(page && { page }), ...(status === "background" && { line: row.backgroundDescription }), ...(ask && { ask }), ...(requestId && { requestId }),
      closable: ["", "failed", "limit"].includes(status) && !row.stoppable }];
  }).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || (!a.status && b.unread - a.unread) || b.time - a.time);
  const shown = new Set(threads.map(threadKey));
  return { loading, threads, ...(project ? { closed: own.filter(row => !row.threadId || !shown.has(threadKey(row)))
    .map(({ environmentId, threadId, originRef, title, date }) => ({ environmentId, threadId, originRef, title, time: Date.parse(date) || 0 })).sort((a, b) => b.time - a.time) } :
    { talked: own.reduce((latest, { projectId, date }) => projectId ? { ...latest, [projectId]: Math.max(latest[projectId] ?? 0, Date.parse(date) || 0) } : latest, {}) }), ...(counts && { counts }), waiting: waiting.filter(row => inside.has(row.spaceId)).map(({ key, title, page, spaceId }) => ({ key, title, spaceId: holder(spaceId), ...(page && { page }) })),
    decisions: decisions.flatMap(({ spaceId: project, issue, title, accept }) => {
      const space = inside.get(project);
      return space?.parentId ? [{ project, spaceId: space.parentId, issue, title, name: space.name, ...(space.archived && { archived: true }), ...(accept && { accept }) }] : [];
    }) };
}

// The Space and the projects it shows now, as heldProjects in shared/spaces.mjs. An answer of the ledger or of a folder
// may still name one that has left.
export const heldSpaces = (spaces, space) =>
  new Set([space.id, ...spaces.filter(s => s.parentId === space.id && (space.archived || !s.archived)).map(s => s.id)]);

// What the threads on the page of a Space do or ask. The list names a thread and its status, so the rest is read from
// the computer that runs it: once for each change, and again while it works.
export const threadKey = ({ environmentId, threadId }) => environmentId + "/" + threadId;
const versionOf = ({ status, ask, time }) => [status, ask, time].join();

// Each computer answers one read at a time. Whatever changes meanwhile waits for its next read, and a slow computer
// holds back only its own threads. Nothing is read while the page is hidden.
export function threadLines(read, changed, hidden) {
  let rows = [], known = new Map();
  const reading = new Set();
  const entryOf = row => known.get(threadKey(row));

  async function follow(environmentId) {
    reading.add(environmentId);
    try {
      while (!hidden()) {
        const wanted = rows.filter(row => row.environmentId === environmentId && entryOf(row).due).slice(0, 100)
          .map(row => [row.threadId, entryOf(row)]);
        if (!wanted.length) return;
        for (const [, entry] of wanted) entry.due = entry.failed = false;
        const answers = await read(environmentId, wanted.map(([threadId]) => threadId)).catch(() => []);
        for (const [threadId, entry] of wanted) {
          const answer = answers.find(row => row.threadId === threadId);
          if (!answer) entry.failed = true;
          else Object.assign(entry, { line: answer.line, said: answer.said, question: answer.question });
        }
        changed();
      }
    } finally { reading.delete(environmentId); }
  }

  function start() {
    for (const environmentId of new Set(rows.map(row => row.environmentId))) if (!reading.has(environmentId)) void follow(environmentId);
  }

  return {
    get: entryOf,
    // A list that shows only some of its rows keeps what is known about the others.
    sync(next, keep = false) {
      rows = next;
      const listed = new Set(rows.map(threadKey));
      if (!keep) for (const key of known.keys()) if (!listed.has(key)) known.delete(key);
      for (const row of rows) {
        const version = versionOf(row), old = entryOf(row);
        if (old?.version === version) continue;
        // Only the same request keeps its answers. Another one shows none until it is read.
        const same = row.ask && row.ask === old?.ask;
        known.set(threadKey(row), { version, ask: row.ask, line: old?.line, due: true, ...(same && { said: old.said, question: old.question }) });
      }
      start();
    },
    // Work goes on without the list changing. A read that failed gets another try.
    refresh() {
      for (const row of rows) if (row.status === "running" || entryOf(row).failed) entryOf(row).due = true;
      start();
    },
    forget(row) { known.delete(threadKey(row)); },
    // Hands over what was read, so a page that comes back shows it at once.
    stop() {
      rows = [];
      return known;
    },
    restart(saved = new Map()) {
      rows = [];
      known = saved;
    },
  };
}

// What a thread asks, or else what its agent said last.
export function saidLine({ question, line } = {}, t) {
  if (question?.page) return pageNeed({ step: question.page.step, site: pageSite(question.page.origin) }, t);
  return (question?.kind === "approval" ? question.prompt : question?.questions?.[0]?.question) ?? line;
}

export function snoozeChoices(presets, locale, pl) {
  const now = new Date();
  const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const choices = new Map();
  for (const { minutes, day, time } of presets) {
    const wake = new Date(now);
    let label;
    if (minutes) {
      wake.setTime(now.getTime() + minutes * 60000);
      const hours = minutes % 60 === 0;
      const unit = hours ? "hour" : "minute";
      label = new Intl.RelativeTimeFormat(locale).format(hours ? minutes / 60 : minutes, unit);
      label = label[0].toLocaleUpperCase(locale) + label.slice(1);
    } else {
      const ahead = day === "today" ? 0 : day === "tomorrow" ? 1 : (days.indexOf(day) - now.getDay() + 7) % 7 || 7;
      const [hour, minute] = time.split(":").map(Number);
      wake.setDate(now.getDate() + ahead);
      wake.setHours(hour, minute, 0, 0);
      if (wake <= now) continue;
      if (!ahead) label = hour < 12 ? (pl ? "Dziś rano" : "This morning")
        : hour < 17 ? (pl ? "Dziś po południu" : "This afternoon") : (pl ? "Dziś wieczorem" : "This evening");
      else if (ahead === 1) label = pl ? "Jutro" : "Tomorrow";
      else if (day === "monday") label = pl ? "W przyszłym tygodniu" : "Next week";
      else label = wake.toLocaleDateString(locale, { weekday: "long" });
    }
    const key = Math.floor(wake.getTime() / 60000);
    const when = wake.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
    if (!choices.has(key)) choices.set(key, { label: label + " · " + when, minutes, wake });
  }
  return [...choices.values()].sort((a, b) => a.wake - b.wake);
}

// A version chosen in Files is in a draft only once.
export const chosenKey = ({ spaceId, itemId, path, revisionId }) => JSON.stringify([spaceId, itemId ?? path, revisionId]);
export function addChosen(files = [], added) {
  const known = new Set(files.filter(file => file.revision).map(file => chosenKey(file.revision)));
  return [...files, ...added.filter(file => !known.has(chosenKey(file.revision)))];
}
