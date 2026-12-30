// SPDX-License-Identifier: MPL-2.0
import { createGuidance } from "./guidance-session.js";
import { integrationDialog, signInsDialog } from "./integration-dialog.js";
import { scheduledTasksDialog } from "./scheduled-tasks-dialog.js";
import { refreshMemory, showMemory } from "./memory.js";
import { guidanceAction } from "./guidance.js";
import { subscribe } from "./bridge.js";
import { openHandoff } from "./request-cards.jsx";
import { deleteThread } from "./delete-thread.js";
import { clearAnswers } from "./requests.jsx";
import { conversation } from "./conversation.jsx";
import { clearFileTabs, tabTitle } from "./thread-tabs.jsx";
import { clearTimelinePositions } from "../t3/timelineScrollAnchoring";
import { limits } from "./usage.js";
import { tetModel } from "./tet-model.js";
import { autonomySettings, autonomyTitle } from "./autonomy-settings.js";
import { spacesView } from "./spaces.js";
import { projectView } from "./project.js";
import { forgetSpacePages, spacePage } from "./space-page.js";
import { documentView } from "./document.jsx";
import { forgetFileDrafts, warnBeforeLeaving } from "./space-edit-session.js";
import { button, dialog, el, report, request, reset, t } from "./ui.js";

// The web app draws Tet in its own navigation.
export { Tet } from "../../overlay/src/zen/urlbar/NostrekaTetAvatar.sys.mjs";

let main = document.querySelector("main");
let view;
let previous;
let cleared = false;
let pendingHandoff, pendingDelete, pendingState, pendingDraft, pendingComment, pendingHelp, pendingRequest;

document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.isComposing || !(previous?.tetPopover || previous?.backToTet) ||
      document.querySelector("dialog[open]")) return;
  // ProseMirror prevents Escape in the draft. Suggestions and previews stop propagation themselves.
  if (event.defaultPrevented && !(previous.backToTet && event.target.closest("#draft:not([aria-controls])"))) return;
  event.preventDefault();
  if (previous.backToTet) {
    view.flushDraft();
    request("openTet", { spaceId: previous.spaceId }).catch(report);
  } else request("dismiss").catch(report);
});

let guidance, resumeGuidance, pendingSettings;
function openGuidance(settings = true, intent) {
  const action = guidanceAction(previous, settings, intent);
  if (action) Promise.resolve(action.open()).catch(report);
  else report(new Error(t("Connect to access Rules & Skills.", "Połącz się, żeby otworzyć Zasady i umiejętności.")));
}

function replace(sameThread = false) {
  clearTimeout(gap?.timer);
  gap = null;
  guidance?.close();
  guidance = resumeGuidance = null;
  view?.dispose?.();
  reset(sameThread);
  const next = el("main");
  main.replaceWith(next);
  main = next;
  view = previous = null;
}

// A host restart or a dropped connection usually lasts seconds. Keep the last live view meanwhile, so
// nothing greys out. A conversation learns what is away, so it can say so and hold back sending.
// Another conversation, an error or changed access shows at once.
let gap;
function receive(state) {
  const away = state.offline || state.homeOffline || (gap && state.loading);
  if (away && previous && !previous.offline && !previous.homeOffline && !state.error &&
      ["mode", "environmentId", "spaceId", "threadId", "accessRevision", "readOnly"].every(key => previous[key] === state[key])) {
    gap ??= { timer: setTimeout(() => {
      const { state } = gap;
      gap = null;
      render(state);
    }, 45_000) };
    gap.state = state;
    if (["tet", "thread"].includes(state.mode) && !state.threadTab &&
        ["offline", "homeOffline", "remoteHost", "unconfirmed", "waiting"].some(key =>
          JSON.stringify(previous.away?.[key]) !== JSON.stringify(state[key])))
      render({ ...previous, away: state, unconfirmed: state.unconfirmed, waiting: state.waiting, focusId: undefined });
    return;
  }
  clearTimeout(gap?.timer);
  gap = null;
  render(state);
}

function render(state) {
  if (previous && state.accessRevision !== previous.accessRevision) {
    clearAnswers();
    clearFileTabs();
    forgetSpacePages();
  }
  const changed = !previous || previous.mode !== state.mode || (state.mode === "space" &&
    (previous.issue !== state.issue || !previous.all !== !state.all || JSON.stringify(previous.document) !== JSON.stringify(state.document))) ||
    previous.environmentId !== state.environmentId || previous.spaceId !== state.spaceId ||
    (previous.threadId && previous.threadId !== state.threadId);
  const sameThread = previous?.mode === "thread" && state.mode === "thread" &&
    previous.environmentId === state.environmentId && previous.threadId === state.threadId;
  // A move goes on through the redraw it causes, but never past the access it began with.
  const canMove = sameThread && !!state.threadId && previous.accessRevision === state.accessRevision && !state.offline && !state.readOnly;
  if (changed) {
    const draft = sameThread ? view.currentDraft() : null;
    replace(canMove);
    main.className = state.tetPopover ? "tet popover" : state.mode;
    view = state.mode === "space" ? (state.document ? documentView(main) : state.threadTasks ? projectView(main) : spacePage(main)) :
      state.mode === "spaces" ? spacesView(main, state) : conversation(main);
    if (draft && !state.draft && !state.readOnly) state = { ...state, draft };
  } else if (state.mode === "thread" && !canMove && document.querySelector("dialog.move[open]")) reset();
  document.title = state.mode === "space" ? state.document?.name || (state.all ? "Spaces" : state.spaces.find(s => s.id === state.spaceId)?.name) || "Space" :
    state.threadTab ? tabTitle(state.threadTab) : state.mode === "tet" ? "Tet" :
    state.mode === "spaces" ? "Spaces" : !state.threadId && !state.recordKind ?
      t("New thread", "Nowy wątek") : state.title || t("Untitled", "Bez tytułu");
  if (["tet", "thread"].includes(state.mode) && !state.threadTab) {
    const target = state.guidanceHome?.remote && !state.guidanceAccess?.grant ? undefined :
      state.guidanceTargets?.find(row => !row.unavailable);
    const available = !state.readOnly && (target || state.guidanceHome?.remote || state.memoryRevision !== undefined);
    const offline = state.offline || state.homeOffline || state.guidanceOffline;
    const grantChanged = previous?.guidanceAccess?.grant !== state.guidanceAccess?.grant;
    if (guidance && (grantChanged || previous?.guidanceAccess?.spaceId !== state.guidanceAccess?.spaceId ||
        previous?.accessRevision !== state.accessRevision || state.readOnly ||
        (!offline && (!available || JSON.stringify(guidance.target) !== JSON.stringify(target) ||
          JSON.stringify(previous?.guidanceHome) !== JSON.stringify(state.guidanceHome))))) {
      guidance.close();
      guidance = null;
      if (document.querySelector("dialog.guidance")) reset();
    }
    if (!guidance && available) guidance = createGuidance(state, target);
    if (guidance) {
      state = { ...state, guidance, unlockGuidance(settings, intent) { resumeGuidance = settings === undefined ? null : { settings, intent }; } };
      guidance.observe(state, previous?.guidance === guidance ? previous : null);
    }
  }
  if (refreshMemory && document.querySelector("dialog.memory-pages[open]")) {
    if (state.offline || state.readOnly || state.memoryRevision === undefined ||
        previous?.accessRevision !== state.accessRevision || JSON.stringify(previous?.spaces) !== JSON.stringify(state.spaces)) reset();
    else if (previous?.pageRevision !== state.pageRevision) refreshMemory();
  }
  if (state.handoff && state.readOnly && !previous?.readOnly) view.flushDraft?.();
  view.update(state);
  if (pendingHandoff && !state.loading) {
    pendingHandoff = false;
    if (state.moveAction) openHandoff(state);
  }
  if (pendingDelete && !state.loading) {
    pendingDelete = false;
    askToDelete(state);
  }
  if (changed && !state.focusId) view.focus?.();
  previous = state;
  if (pendingSettings && (guidance || !state.loading)) {
    pendingSettings = false;
    openGuidance();
  } else if (resumeGuidance && guidance && !guidance.limited) {
    const { settings, intent } = resumeGuidance;
    resumeGuidance = null;
    openGuidance(settings, intent);
  }
}

// The browser closes the tab of a deleted thread and says what stayed.
function askToDelete({ title }) {
  void deleteThread({ title, read: () => request("threadFiles"), remove: chosen => request("deleteThread", chosen) }).catch(report);
}

function reconnect() {
  if (!guidance || document.hidden || previous.offline || previous.homeOffline || previous.guidanceOffline) return;
  if (guidance.snapshot().drafts.length) guidance.reconcile().catch(report);
  else if (guidance.snapshot().data) guidance.refresh().catch(() => {});
}
window.addEventListener("online", reconnect);
window.addEventListener("beforeunload", warnBeforeLeaving);
window.addEventListener("focus", reconnect);
document.addEventListener("visibilitychange", reconnect);

export { showNewFleet, showHosts } from "./new-fleet.js";
export { remoteTab } from "./thread-media.jsx";
export { deletedNote, deleteThread } from "./delete-thread.js";

subscribe(event => {
  if (event.type === "forgetFileDrafts") return forgetFileDrafts(event.grant);
  if (event.type === "clear" && !event.temporary) forgetFileDrafts();
  if (event.type === "open") {
    cleared = false;
    pendingState = pendingDraft = pendingComment = pendingHelp = pendingRequest = null;
    previous = null;
    return render(event.state);
  }
  // Fleet also opens without a conversation, including just after switching Fleets.
  if (event.type === "fleetSettings") {
    return import("./web-fleet.js").then(({ webFleet }) => {
      if (!event.fleet.signal.aborted) webFleet(event);
    }).catch(report);
  }
  if (cleared) return;
  if (event.type === "clear") {
    cleared = true;
    pendingHandoff = pendingDelete = false;
    pendingSettings = false;
    clearAnswers();
    clearFileTabs();
    pendingState = pendingDraft = pendingComment = pendingHelp = pendingRequest = null;
    replace();
    forgetSpacePages();
    clearTimelinePositions();
    document.title = "Nostreka";
    main.append(el("p", "empty", t("Access ended. Reopen this view to continue.", "Dostęp wygasł. Otwórz ten widok ponownie.")));
  } else if (event.type === "handoff") {
    if (!view || previous?.loading) pendingHandoff = true;
    else if (previous?.moveAction) openHandoff(previous);
  } else if (event.type === "deleteThread") {
    if (!view || previous?.loading) pendingDelete = true;
    else askToDelete(previous);
  } else if (event.type === "keptSignIns") signInsDialog(event.signIns);
  else if (!view) {
    // The first push can race ready(), which also supplies the persisted draft.
    if (event.type === "guidanceSettings") pendingSettings = true;
    if (event.type === "state") pendingState = event.state;
    if (event.type === "draft") pendingDraft = event.draft;
    if (event.type === "threadTabComment") pendingComment = event;
    if (event.type === "pageHelp") pendingHelp = event.help;
    if (event.type === "followRequest") pendingRequest = event;
  } else if (event.type === "state") receive(event.state);
  else if (event.type === "helperUnavailable") report(new Error(t("Couldn’t open this thread.", "Nie udało się otworzyć wątku.")));
  else if (event.type === "computerSettings") {
    import("./web-computers.js").then(({ webComputers }) => {
      if (!cleared && !event.computers.signal.aborted) webComputers(event);
    }).catch(report);
  }
  else if (event.type === "usageSettings") {
    const root = el("div");
    const box = dialog(t("Limits & usage", "Limity i zużycie"), root);
    box.className = "usage-dialog";
    const controller = new AbortController();
    box.addEventListener("close", () => controller.abort(), { once: true });
    limits(root, () => request("usageLimits"), controller.signal, event.home && (() => request("openTetUsage")));
  }
  else if (event.type === "tetUsage") {
    const call = params => request("tetModel", params);
    call({}).then(settings => {
      const section = tetModel(settings, call);
      dialog(t("Tet’s model and tokens", "Model i tokeny Teta"), section);
      section.querySelector("details").open = true;
    }).catch(report);
  }
  else if (event.type === "back") view.back?.();
  else if (event.type === "tetMemory") showMemory();
  else if (event.type === "integrationSettings") integrationDialog(previous.spaces, event.id, event.signIns);
  else if (event.type === "scheduledTasks") scheduledTasksDialog(event);
  else if (event.type === "guidanceSettings") {
    if (!guidance && previous?.loading) pendingSettings = true;
    else openGuidance();
  }
  else if (event.type === "autonomySettings") {
    const box = dialog(autonomyTitle, autonomySettings({ call: request, spaces: previous?.spaces }));
    box.className = "autonomy-dialog";
  }
  else if (event.type === "threadTabComment" && previous?.nativeTabs === true && !previous.threadTab) view.comment?.(event);
  else if (event.type === "followRequest") view.followRequest?.(event.requestId, event.show);
  else if (event.type === "pageHelp" && previous?.threadTab) view.follow?.(event.help);
  else if (event.type === "draftHosts" && previous?.mode === "thread" && !previous.threadId)
    render({ ...previous, draftHosts: event.hosts });
  else if (event.type === "activity" && previous?.mode === "space") render({ ...previous, activity: event.activity });
  else if (event.type === "field" && previous?.mode === "space") render({ ...previous, sending: event.sending, unconfirmed: event.unconfirmed });
  else if (event.type === "guidanceAccess" && previous &&
      JSON.stringify(event.access) !== JSON.stringify(previous.guidanceAccess))
    render({ ...previous, guidanceAccess: event.access });
  else if (event.type === "draftStatus") {
    request("draftStatus", { token: event.token, status: view.draftStatus?.() }).catch(report);
  }
  else if (event.type === "show") view.show?.(event.show);
  else if (event.type === "flushDraft") view.flushDraft?.();
  else if (event.type === "draft") view?.draft?.(event.draft);
  else if (event.type === "focus") {
    if (previous?.tetPopover && "tetSplitBlocked" in event)
      render({ ...previous, tetSplitBlocked: event.tetSplitBlocked });
    view?.focus?.();
  }
});

async function ready() {
  try {
    const state = await request("ready");
    if (cleared) return;
    render({ ...(pendingState || state), draft: pendingDraft || state.draft });
    if (pendingRequest) view.followRequest?.(pendingRequest.requestId, pendingRequest.show);
    if (pendingHelp && previous.threadTab) view.follow?.(pendingHelp);
    if (pendingComment && previous.nativeTabs === true && !previous.threadTab) view.comment?.(pendingComment);
    pendingState = pendingDraft = pendingComment = pendingHelp = pendingRequest = null;
  } catch (error) {
    if (cleared || view) return;
    main.replaceChildren(el("section", "empty", el("p", "", t("Couldn’t open this view.", "Nie udało się otworzyć tego widoku.")), button(t("Retry", "Spróbuj ponownie"), ready, "secondary")));
    report(error);
  }
}
ready();
