// SPDX-License-Identifier: MPL-2.0
import { button, confirm, dialog, el, field, report, request, tool } from "./ui.js";
import { fileLabel, messageRow } from "./content.js";
import { withAnswerLabels } from "./history.js";
import { chooseSpace, currentSpace, notifications } from "./spaces.js";
import { pendingRequest } from "./requests.js";
import { switchView, withWorkLog, workLog } from "./details.js";

function task(title, label, method, ref) {
  const input = field(method === "askMemory" ? "What should I look up?" : "Instructions", true);
  input.rows = 4;
  confirm(title, [input], label, async () => {
    const text = input.value.trim();
    if (!text) throw new Error("Write a message first.");
    await request(method, method === "askMemory" ? { question: text } : { ref, text });
  });
}

function work(job, offline) {
  const row = el("section", "job row wrap",
    button(job.title, () => request("openRef", { ref: job.ref }), "file grow", "open"),
    el("small", "", job.status));
  if (job.running && !offline) {
    row.append(button("Redirect", () => task(job.title, "Send", "steerWork", job.ref)),
      button("Stop", () => request("stopWork", { ref: job.ref }), "secondary", "stop"));
  }
  return row;
}

function menu(state) {
  const actions = el("div", "choices");
  const { spaceId } = state;
  const tet = state.mode === "tet";
  const active = state.running || state.requests.length;
  const add = (name, symbol, fn) => actions.append(button(name, () => {
    box.close();
    return fn();
  }, "choice", symbol));
  add("New thread", "add", () => request("newThread", { spaceId }));
  if (state.libraryAvailable) {
    add("History and files", "search", () => request("openSpaces", { spaceId }));
    if (!tet) add("Open Tet", "panel", () => request("openTet", { spaceId }));
    if (state.feeds?.length) add("Watches", "watch", () => request("openSpaces", { spaceId, section: "watches" }));
    if (!state.offline && !state.readOnly) {
      if (!active && state.threadId) add("Ask memory", "search", () => task("Ask memory", "Search", "askMemory"));
      if (tet) add("Start a task in a thread", "add", () => task("New task", "Start task", "startWork"));
      if (tet || !state.threadId || !active) {
        add(tet || !state.threadId ? "Choose or create a Space" : "Move to…", "spaces", () => chooseSpace(state));
      }
    }
  }
  const box = dialog(tet ? "Tet" : "Conversation", actions);
}

function rowId(item) {
  const ref = item.ref;
  return ref ? JSON.stringify([ref.source, ref.environmentId, ref.threadId, item.id]) : item.id;
}

// Keep focus, selection and unfinished answers when a different row changes.
function updateRows(parent, rows, items, render, context) {
  const next = new Map();
  for (const item of items) {
    const id = rowId(item);
    const key = JSON.stringify([item, context]);
    const previous = rows.get(id);
    next.set(id, previous?.key === key ? previous : { key, node: render(item) });
  }
  for (const [id, row] of rows) {
    if (row !== next.get(id)) row.node.remove();
  }
  let cursor = parent.firstChild;
  for (const { node } of next.values()) {
    if (node === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(node, cursor);
  }
  return next;
}

export function conversation(main, initial) {
  const tet = initial.mode === "tet";
  const web = initial.platform === "web";
  const title = el("h1", "truncate");
  const subtitle = el("small", "truncate");
  const header = el("header", "row top", el("div", "grow", title, subtitle));
  const model = el("select", "model");
  model.ariaLabel = "Model for new conversation";
  model.hidden = true;
  header.append(model);
  const chat = button("Chat", () => selectView(false));
  const details = button("Details", () => selectView(true));
  const views = el("div", "views", chat, details);
  views.role = "group";
  views.ariaLabel = "Conversation view";
  chat.ariaPressed = "true";
  details.ariaPressed = "false";
  if (!tet) header.append(views);
  const older = button("Load earlier messages", () => request("older"), "older");
  const messages = el("div", "messages");
  const updates = el("div", "updates");
  const pending = el("fieldset", "pending");
  const empty = el("div", "empty");
  const scroll = el("div", "scroll", el("div", "column", older, messages, empty, updates, pending));
  scroll.tabIndex = 0;
  scroll.ariaLabel = "Conversation";
  const latest = tool("Jump to latest", "down", bottom);
  latest.classList.add("latest");
  const status = el("div", "status");
  status.role = "status";
  const context = el("div", "context stack");
  const sendError = el("p", "warning");
  sendError.role = "alert";
  const input = field(tet ? "Message Tet…" : "Write a message…", true);
  input.rows = 2;
  input.id = "draft";
  const attach = tool("Attach a file", "attach", () => request("attach"));
  const tab = tool("Attach from this page", "tab", () => request("attachTab"));
  tab.hidden = web;
  const project = button("", () => request("chooseProject"), "project", "folder");
  const projectName = el("span", "truncate");
  project.append(projectName);
  const space = button("", () => chooseSpace(state), "space", "spaces");
  const spaceName = el("span", "truncate");
  space.append(spaceName);
  const stop = button("Stop", () => request("stop"), "secondary", "stop");
  const send = tool("Send", "send", submit);
  send.classList.add("primary");
  const toolbar = el("div", "row controls", attach, tet ? tab : project, el("span", "grow"), space, stop, send);
  const composer = el("section", "composer", context, input, toolbar);
  const workspace = el("small", "workspace truncate");
  const foot = el("footer", "column", latest, workspace, status, sendError, composer);
  main.replaceChildren(header, scroll, foot);

  let state = initial;
  let draft = initial.draft || { text: "" };
  let includeSource = false;
  let sending = false;
  let choosing = false;
  let following = true;
  let questions = new Map();
  let lastStatus;
  let lastUpdates = "";
  let pendingFocus;
  let pin;
  let rows = new Map();
  const collapsed = new Set();
  let detailed = false;
  let position;

  header.append(tool("Conversation actions", "more", () => menu(state)));
  if (tet && !web) {
    pin = tool("Pin beside page", "panel", () => request("pin", { pinned: !state.pinned }));
    const close = tool("Close Tet", "close", () => request("dismiss"));
    header.append(pin, close);
  }

  function selectView(show) {
    if (show === detailed) return;
    position = switchView(scroll, position, () => {
      detailed = show;
      chat.ariaPressed = String(!show);
      details.ariaPressed = String(show);
      renderMessages();
    });
    scrolled();
  }

  function bottom() {
    following = true;
    scroll.scrollTop = scroll.scrollHeight;
    latest.hidden = true;
  }

  function showRequest() {
    pending.scrollIntoView({ block: "start" });
    pending.querySelector("input,textarea,button")?.focus({ preventScroll: true });
  }

  function scrolled() {
    following = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 32;
    latest.hidden = following;
  }
  scroll.addEventListener("scroll", scrolled);

  function controls() {
    const busy = state.running || state.requests.length > 0;
    const canSend = draft.text.trim() || draft.quote || draft.files?.length || (draft.source && includeSource);
    send.disabled = !canSend || state.offline || sending || choosing || busy || draft.files?.some(f => f.missing);
    model.disabled = sending || choosing || state.offline || busy;
    input.readOnly = sending;
    attach.disabled = tab.disabled = sending || state.offline;
    project.disabled = sending || state.offline || busy;
    space.disabled = sending || state.offline || (!tet && state.threadId && busy);
    stop.hidden = !busy;
    stop.disabled = state.offline;
    send.hidden = !!busy;
    context.inert = sending;
  }

  model.addEventListener("change", async () => {
    const focused = document.activeElement === model;
    choosing = true;
    controls();
    try {
      await request("chooseModel", { id: model.value });
    } catch (error) {
      model.value = state.modelId || "";
      report(error);
    } finally {
      choosing = false;
      controls();
      if (focused && document.activeElement === document.body) model.focus();
    }
  });

  function edit() {
    draft.text = input.value;
    request("draft", draft).catch(report);
    controls();
  }

  function resize() {
    input.rows = 2;
    input.rows = Math.max(2, Math.round(input.scrollHeight / parseFloat(getComputedStyle(input).lineHeight)));
    if (following) bottom();
  }

  function showDraft(next) {
    if (draft.source !== next.source) includeSource = false;
    draft = next;
    if (input.value !== draft.text) input.value = draft.text;
    context.replaceChildren();
    function remove(props) {
      showDraft({ ...draft, ...props });
      edit();
      input.focus();
    }
    if (draft.quote) {
      context.append(el("div", "row", el("blockquote", "grow", draft.quote),
        tool("Remove selection", "close", () => remove({ quote: undefined, source: undefined }))));
    }
    if (draft.source) {
      const check = el("input");
      check.type = "checkbox";
      check.checked = includeSource;
      check.addEventListener("change", () => {
        includeSource = check.checked;
        controls();
      });
      context.append(el("label", "row", check, "Include " + draft.source));
    }
    for (const file of draft.files || []) {
      context.append(el("div", "row", el("span", "grow", fileLabel(file), file.missing ? " · Unavailable" : ""),
        tool("Remove " + file.name, "close", () => remove({ files: draft.files.filter(f => f !== file) }))));
    }
    controls();
    resize();
  }

  async function submit() {
    if (sending || send.disabled || state.readOnly) return;
    const payload = { ...draft };
    if (!includeSource) delete payload.source;
    sending = true;
    sendError.textContent = "";
    controls();
    try {
      await request("send", payload);
      showDraft({ text: "" });
      bottom();
      input.focus();
    } catch (error) {
      if (error.name !== "AbortError") sendError.textContent = error.message;
    } finally {
      sending = false;
      controls();
    }
  }

  input.addEventListener("input", () => {
    edit();
    resize();
  });
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send.click();
    }
  });

  function renderMessages() {
    const { offline, readOnly, libraryAvailable, feeds, spaceId, recordKind } = state;
    const flags = { offline, readOnly, libraryAvailable, feeds, spaceId, spaceName: spaceName.textContent, recordKind };
    const history = withAnswerLabels(state.messages);
    const show = detailed && !views.hidden;
    const { branch, root, runtimeMode } = state.workspace ?? {};
    workspace.textContent = workspace.title = show ? [branch, runtimeMode, root].filter(Boolean).join(" · ") : "";
    const items = show ? withWorkLog(history, state.workLog) : history;
    rows = updateRows(messages, rows, items, m => m.entries && !m.ref
      ? workLog(m, collapsed) : messageRow(m, flags, () => state.messages), flags);
    empty.hidden = !!(items.length || state.requests.length || state.running || state.notifications?.length || state.jobs?.length);
  }

  function update(next) {
    // Older pages can extend the leading work log, changing its key and height.
    const leading = rows.keys().next().value;
    const first = state.messages.length ? rowId(state.messages[0]) : leading;
    const top = rows.get(first)?.node.getBoundingClientRect().top;
    state = next;
    const { offline, requests, running, readOnly, recordKind } = state;
    const isDocument = recordKind === "page" || recordKind === "library";
    const source = recordKind === "group-chat" ? "ChatGPT group chat" :
      recordKind === "page" ? "ChatGPT page" : recordKind === "library" ? "ChatGPT library" : "";
    main.classList.toggle("document", isDocument);
    scroll.ariaLabel = isDocument ? "Document" : "Conversation";
    title.textContent = title.title = tet ? "Tet" : state.title || "New conversation";
    model.hidden = tet || !!state.threadId || !!readOnly || (!state.modelOptions?.length && !state.modelId);
    if (!model.hidden) {
      model.replaceChildren(new Option("Host decides", ""),
        ...state.modelOptions.filter(o => o.id).map(o => new Option(o.label, o.id)));
      model.value = state.modelId || "";
      if (model.selectedIndex < 0) {
        const stale = new Option("Model unavailable", state.modelId, false, true);
        stale.disabled = true;
        model.add(stale);
      }
      model.title = model.selectedOptions[0].text;
    }
    subtitle.textContent = [source || state.host, model.hidden && !isDocument && state.model,
      state.archived && "Archived"].filter(Boolean).join(" · ");
    if (pin) {
      pin.ariaPressed = String(!!state.pinned);
      pin.title = pin.ariaLabel = state.pinned ? "Return to small panel" : "Pin beside page";
    }
    older.hidden = !state.hasOlder;
    older.disabled = offline;
    composer.hidden = !!readOnly;
    views.hidden = tet || !!recordKind || !!state.messages[0]?.historical;
    projectName.textContent = state.project || "Choose project";
    project.title = state.project || "Choose project";
    space.hidden = !state.libraryAvailable || state.spaces.filter(s => !s.archived).length <= 1;
    spaceName.textContent = currentSpace(state)?.name || "";
    space.title = spaceName.textContent + (!tet && state.threadId ? " · Move to…" : " · Choose Space");
    const statusKey = JSON.stringify([offline, state.homeOffline, state.host, state.error, readOnly, recordKind, requests.length, running, state.activity]);
    if (lastStatus !== statusKey) {
      status.replaceChildren();
      if (state.error) status.append(el("p", "warning", state.error));
      if (offline) status.append(el("p", "warning", (state.homeOffline ? "Tet" : state.host) + " is offline." + (readOnly ? "" : " Your draft stays here.")));
      else if (readOnly) status.append(el("p", "muted", isDocument ? "Read-only document" : "Read-only history"));
      else if (requests.length) status.append(button("Waiting for your reply", showRequest, "accent"));
      else if (running) status.append(el("p", "working", state.activity || "Working…"));
      lastStatus = statusKey;
    }
    controls();
    renderMessages();
    empty.textContent = isDocument ? "Empty document" : readOnly ? "No messages available." :
      tet ? "What’s on your mind?" : "What would you like to work on?";
    const extra = JSON.stringify([state.jobs, state.notifications, offline, state.libraryAvailable]);
    if (lastUpdates !== extra) {
      updates.replaceChildren();
      if (state.libraryAvailable) updates.append(...notifications(state), ...(state.jobs || []).map(job => work(job, offline)));
      lastUpdates = extra;
    }
    pending.disabled = offline || readOnly;
    const newRequest = requests.some(item => !questions.has(item.id));
    questions = updateRows(pending, questions, requests, pendingRequest);
    // A linked message may arrive several pages after the view opens.
    pendingFocus = state.focusId ?? pendingFocus;
    const jump = pendingFocus && state.messages.find(m => m.id === pendingFocus);
    if (jump) {
      pendingFocus = undefined;
      messages.querySelector(".target")?.classList.remove("target");
      const target = rows.get(rowId(jump)).node;
      target.classList.add("target");
      target.scrollIntoView({ block: "center" });
      target.focus({ preventScroll: true });
      following = false;
    } else if (top != null && leading !== rows.keys().next().value && rows.has(first)) {
      scroll.scrollTop += rows.get(first).node.getBoundingClientRect().top - top;
    } else if (following && !isDocument) {
      if (newRequest && requests.length) pending.scrollIntoView({ block: "start" });
      else bottom();
    }
  }
  showDraft(draft);
  return { update, draft: showDraft, currentDraft: () => draft, focus: () => (state.readOnly ? scroll : input).focus() };
}
