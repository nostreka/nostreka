// SPDX-License-Identifier: MPL-2.0
// What a person needs on coming back to a project: where things stand, its threads, decisions and files. Every line leads to its source.
import { button, date, el, relTime, request, t, tool } from "./ui.js";

// The document people and agents keep with the current state, when somebody writes one.
const statusFile = "status.md";
const pageSize = 100, shownFiles = 6, shownDecisions = 5;
const fileKey = ({ collection, spaceId, itemId, path }) => itemId ?? collection + "/" + spaceId + "/" + path;

// The first paragraph under the headings, as plain words.
export function firstParagraph(text) {
  const body = text.replace(/^---\n[\s\S]*?\n---\n/, "").split(/\n\s*\n/).map(part => part.split("\n").filter(line => !/^\s*(#|<!--)/.test(line)).join(" ").trim()).find(Boolean) ?? "";
  return body.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]+/g, "").replace(/^\s*(?:[-*>]|\d+\.)\s+/, "").slice(0, 600);
}

// `section` and `keyed` are those of the page, so rows look and keep the focus as everywhere on it.
export function projectHome({ keyed, section, browse }) {
  const openFile = file => request("openSpace", { spaceId: file.collection === "folder" ? file.spaceId : space.id, ...(file.collection === "folder" ?
    { document: { name: file.path } } : { show: { tab: "files", file: { id: file.itemId, versionId: file.revisionId } } }) });
  const openThread = ({ environmentId, threadId, originRef, requestId }) =>
    request("openListedThread", threadId ? { environmentId, threadId, requestId } : { originRef });
  let space, files, decisions, written, problems = new Set(), activity, openThreads = 0, generation = 0, readOnly, tasks;

  const now = section(t("Where things stand", "Stan")), nowBody = el("div", "project-state");
  now.node.append(nowBody);
  const empty = el("p", "muted project-empty", t("Nothing here yet. Write above to start the first conversation, or add a file in Files.",
    "Jeszcze nic tu nie ma. Napisz powyżej, żeby zacząć pierwszą rozmowę, albo dodaj plik w Plikach."));

  const decided = section(t("Decisions", "Decyzje"));
  const decisionRows = keyed(({ title, slug, excerpt }) => {
    const row = button(el("span", "grow", title), () => request("openSpace", { spaceId: space.id, document: { name: "decisions.md", ...(slug && { anchor: slug }) } }), "space-row");
    if (excerpt) row.title = excerpt;
    return row;
  });
  const allDecisions = button(t("All decisions", "Wszystkie decyzje"), () => request("openSpace", { spaceId: space.id, document: { name: "decisions.md" } }), "space-more", "file");
  decided.node.append(decisionRows.list, allDecisions);

  const papers = section(t("Documents", "Dokumenty"));
  const fileRows = keyed(({ file, pinned }) => {
    const open = button(el("span", "truncate grow", file.name), () => openFile(file), "space-row");
    open.append(el("small", "", date(file.updatedAt)));
    open.title = file.path ?? file.name;
    if (readOnly || !file.itemId) return open;
    const pin = tool((pinned ? t("Unpin ", "Odepnij ") : t("Pin as important: ", "Przypnij jako ważny: ")) + file.name, "bookmark", () => {
      // What was deleted since leaves the list with the next change.
      const now = (space.pinnedFiles ?? []).filter(id => !files.gone.includes(id));
      return request("editSpace", { id: space.id, pinnedFiles: pinned ? now.filter(id => id !== file.itemId) : [...now, file.itemId] });
    });
    pin.ariaPressed = String(pinned);
    return el("div", "project-row", open, pin);
  });
  const noFiles = el("p", "muted", "");
  noFiles.role = "status";
  papers.node.append(fileRows.list, noFiles, button(t("All files", "Wszystkie pliki"), () => browse("files"), "space-more", "folder"));

  const over = el("details", "project-closed");
  const overCount = el("small", "");
  const overRows = keyed(({ thread }) => {
    const row = button(el("span", "truncate grow", thread.title || t("Untitled", "Bez tytułu")), () => openThread(thread), "space-row");
    row.append(el("small", "", thread.time ? date(thread.time) : ""));
    return row;
  });
  const more = button(t("Show more", "Pokaż więcej"), () => { limit += 50; drawClosed(); }, "space-more");
  let limit = 20;
  over.append(el("summary", "", t("Closed conversations", "Zakończone rozmowy"), overCount), overRows.list, more);
  const nodes = [now.node, empty, decided.node, papers.node, over];
  for (const node of nodes) node.hidden = true;

  function drawClosed() {
    const rows = activity?.closed ?? [];
    over.hidden = !rows.length;
    overCount.textContent = String(rows.length);
    overRows.sync(rows.slice(0, limit).map(thread => ({ key: (thread.threadId ? thread.environmentId + "/" + thread.threadId : JSON.stringify(thread.originRef)), thread })));
    more.hidden = rows.length <= limit;
  }
  const fact = (label, name, when, go) => el("p", "project-fact", el("small", "", label), button(el("span", "truncate", name), go, "space-link"), when && el("small", "", when));
  // Only what the sources say. A written summary shows with its date, so an old one is not taken for today's.
  function drawState() {
    const talk = [...activity?.threads ?? [], ...activity?.closed ?? []].sort((a, b) => b.time - a.time)[0];
    const file = files?.items.find(row => ![statusFile, "decisions.md"].includes(row.path));
    const facts = [
      written?.text && el("div", "project-written", el("p", "", written.text), el("p", "project-fact", button(statusFile, () => openFile(written.file), "space-link", "file"),
        el("small", "", t("changed ", "zmieniony ") + relTime(Date.parse(written.file.updatedAt))))),
      talk && fact(t("Last conversation", "Ostatnia rozmowa"), talk.title || t("Untitled", "Bez tytułu"), talk.time && relTime(talk.time), () => openThread(talk)),
      file && fact(t("Last file", "Ostatni plik"), file.name, relTime(Date.parse(file.updatedAt)), () => openFile(file)),
      tasks > 0 && fact(t("Open tasks", "Otwarte zadania"), String(tasks), "", () => browse("tasks")),
      problems.size > 0 && el("p", "warning", t("Some of this project couldn’t be loaded, so something can be missing here. ", "Części projektu nie udało się wczytać, więc czegoś może tu brakować. "),
        button(t("Retry", "Spróbuj ponownie"), () => load(), "accent")),
    ].filter(Boolean);
    const focused = [...nowBody.querySelectorAll("button")].indexOf(document.activeElement);
    nowBody.replaceChildren(...facts);
    if (focused >= 0) nowBody.querySelectorAll("button")[focused]?.focus({ preventScroll: true });
    now.node.hidden = !facts.length;
    empty.hidden = facts.length > 0 || !files || !activity || activity.loading || openThreads > 0;
  }
  function drawFiles() {
    const pinned = space.pinnedFiles ?? [], known = new Map((files?.items ?? []).map(file => [file.itemId, file]));
    const first = pinned.map(id => known.get(id)).filter(Boolean);
    // The state and the decisions have their own place above.
    const rest = (files?.items ?? []).filter(file => !first.includes(file) && ![statusFile, "decisions.md"].includes(file.path)).slice(0, Math.max(shownFiles - first.length, 3));
    fileRows.sync([...first.map(file => ({ key: fileKey(file), file, pinned: true })), ...rest.map(file => ({ key: fileKey(file), file, pinned: false }))]);
    papers.node.hidden = !first.length && !rest.length;
    noFiles.textContent = files && !files.incomplete && files.gone.length ? t("A pinned file is no longer here.", "Przypiętego pliku już tu nie ma.") : "";
    noFiles.hidden = !noFiles.textContent;
  }
  function drawDecisions() {
    const rows = decisions?.rows ?? [];
    decided.node.hidden = !rows.length && !decisions?.unparsed;
    decided.count(rows.length ? String(rows.length) : "");
    // New ones are written at the end of their section or of the file.
    decisionRows.sync(rows.slice(-shownDecisions).reverse().map(({ title, slug, excerpt }) => ({ key: slug ?? title, title, slug, excerpt })));
  }

  async function readFiles() {
    const items = [], wanted = new Set(space.pinnedFiles);
    let offset = 0, incomplete = false;
    // A pinned file can be older than the first page.
    do {
      const page = await request("fileSearch", { space: space.id, projectId: space.id, offset, limit: pageSize });
      items.push(...page.items.filter(item => item.kind !== "note"));
      for (const item of page.items) wanted.delete(item.itemId);
      incomplete ||= !!page.incomplete;
      offset = page.nextOffset;
    } while (wanted.size && offset && items.length < 1000);
    return { items: items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), incomplete: incomplete || !!offset && wanted.size > 0,
      gone: incomplete || offset ? [] : [...wanted] };
  }
  async function load() {
    const current = ++generation;
    const settle = async (name, read, use) => {
      try {
        const value = await read();
        if (current !== generation) return;
        problems.delete(name);
        use(value);
      } catch (error) {
        if (current !== generation || error.name === "AbortError") return;
        problems.add(name);
      }
      drawState();
    };
    await Promise.all([
      settle("files", readFiles, async value => {
        files = value;
        if (value.incomplete) problems.add("files");
        drawFiles();
        const file = value.items.find(row => row.collection === "folder" && row.spaceId === space.id && row.path === statusFile);
        if (!file) written = undefined;
        else if (written?.file.revisionId !== file.revisionId) await settle("state", () => request("spaceFilesRead", { path: statusFile }),
          ({ text }) => { written = { file, text: firstParagraph(text ?? "") }; });
      }),
      settle("decisions", () => request("spaceDecisions"), value => {
        decisions = { rows: value.decisions.filter(row => row.spaceId === space.id), unparsed: value.scopes.some(scope => scope.spaceId === space.id && scope.unparsed) };
        if (value.partial) problems.add("decisions");
        drawDecisions();
      }),
    ]);
  }
  return { state: now.node, empty, decisions: decided.node, documents: papers.node, closed: over, load,
    threads(next, open) {
      if (!space) return;
      [activity, openThreads] = [next, open];
      drawState();
      drawClosed();
    },
    tasks(count) { if (space && tasks !== count) { tasks = count; drawState(); } },
    update(next, locked) {
      const before = space;
      [space, readOnly] = [next, locked];
      if (before && JSON.stringify(before.pinnedFiles) !== JSON.stringify(next.pinnedFiles)) {
        drawFiles();
        void load();
      }
    },
    reset() {
      generation++;
      space = files = decisions = written = activity = tasks = undefined;
      problems = new Set();
      limit = 20;
      for (const node of nodes) node.hidden = true;
    },
  };
}
