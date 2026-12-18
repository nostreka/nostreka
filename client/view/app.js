// SPDX-License-Identifier: MPL-2.0
import { subscribe } from "./bridge.js";
import { clearAnswers } from "./requests.jsx";
import { conversation } from "./conversation.jsx";
import { clearFileTabs, tabTitle } from "./thread-tabs.jsx";
import { clearTimelinePositions } from "../t3/timelineScrollAnchoring";
import { spacesView } from "./spaces.js";
import { projectView } from "./project.js";
import { documentView } from "./document.jsx";
import { button, el, report, request, reset, t } from "./ui.js";

let main = document.querySelector("main");
let view;
let previous;
let cleared = false;
let pendingState, pendingDraft, pendingComment;

document.addEventListener("keydown", event => {
  if (!event.defaultPrevented && previous?.mode === "tet" && previous.platform !== "web" && event.key === "Escape" && !event.isComposing && !document.querySelector("dialog[open]")) {
    event.preventDefault();
    request("dismiss").catch(report);
  }
});

function replace() {
  view?.dispose?.();
  reset();
  const next = el("main");
  main.replaceWith(next);
  main = next;
  view = previous = null;
}

function render(state) {
  if (previous && state.accessRevision !== previous.accessRevision) {
    clearAnswers();
    clearFileTabs();
  }
  if (previous && document.querySelector("dialog.guidance") && (state.offline ||
      state.accessRevision !== previous.accessRevision ||
      JSON.stringify(previous.guidanceAccess) !== JSON.stringify(state.guidanceAccess) ||
      JSON.stringify(previous.guidanceTargets) !== JSON.stringify(state.guidanceTargets))) reset();
  const changed = !previous || previous.mode !== state.mode || (state.mode === "space" &&
    (previous.issue !== state.issue || JSON.stringify(previous.document) !== JSON.stringify(state.document))) ||
    previous.environmentId !== state.environmentId || previous.spaceId !== state.spaceId ||
    (previous.threadId && previous.threadId !== state.threadId);
  if (changed) {
    const sameThread = previous?.mode === "thread" && state.mode === "thread" &&
      previous.environmentId === state.environmentId && previous.threadId === state.threadId;
    const draft = sameThread ? view.currentDraft() : null;
    replace();
    main.className = state.mode;
    view = state.mode === "space" ? (state.document ? documentView(main) : projectView(main)) :
      state.mode === "spaces" ? spacesView(main, state) : conversation(main);
    if (draft && !state.draft && !state.readOnly) state = { ...state, draft };
  }
  document.title = state.mode === "space" ? state.document?.name || state.spaces.find(s => s.id === state.spaceId)?.name || "Space" :
    state.threadTab ? tabTitle(state.threadTab) : state.mode === "tet" ? "Tet" :
    state.mode === "spaces" ? "Spaces" : !state.threadId && !state.recordKind ?
      t("New thread", "Nowy wątek") : state.title || t("Untitled", "Bez tytułu");
  document.querySelector("dialog.guidance[open]")?.memoryChanged?.(state.memoryRevision);
  view.update(state);
  if (changed && !state.focusId) view.focus?.();
  previous = state;
}

subscribe(event => {
  if (event.type === "open") {
    cleared = false;
    pendingState = pendingDraft = pendingComment = null;
    previous = null;
    return render(event.state);
  }
  if (cleared) return;
  if (event.type === "clear") {
    cleared = true;
    clearAnswers();
    clearFileTabs();
    pendingState = pendingDraft = pendingComment = null;
    replace();
    clearTimelinePositions();
    document.title = "Nostreka";
    main.append(el("p", "empty", "Access ended. Reopen this view to continue."));
  } else if (!view) {
    // The first push can race ready(), which also supplies the persisted draft.
    if (event.type === "state") pendingState = event.state;
    if (event.type === "draft") pendingDraft = event.draft;
    if (event.type === "threadTabComment") pendingComment = event;
  } else if (event.type === "state") render(event.state);
  else if (event.type === "threadTabComment" && previous?.nativeTabs === true && !previous.threadTab) view.comment?.(event);
  else if (event.type === "draftHosts" && previous?.mode === "thread" && !previous.threadId)
    render({ ...previous, draftHosts: event.hosts });
  else if (event.type === "guidanceAccess" && previous?.mode === "tet" &&
      JSON.stringify(event.access) !== JSON.stringify(previous.guidanceAccess))
    render({ ...previous, guidanceAccess: event.access });
  else if (event.type === "draftStatus") {
    request("draftStatus", { token: event.token, status: view.draftStatus?.() }).catch(report);
  }
  else if (event.type === "flushDraft") view.flushDraft?.();
  else if (event.type === "draft") view?.draft?.(event.draft);
  else if (event.type === "focus") view?.focus?.();
});

async function ready() {
  try {
    const state = await request("ready");
    if (cleared) return;
    render({ ...(pendingState || state), draft: pendingDraft || state.draft });
    if (pendingComment && previous.nativeTabs === true && !previous.threadTab) view.comment?.(pendingComment);
    pendingState = pendingDraft = pendingComment = null;
  } catch (error) {
    if (cleared || view) return;
    main.replaceChildren(el("section", "empty", el("p", "", "Couldn’t open this view."), button("Retry", ready, "secondary")));
    report(error);
  }
}
ready();
