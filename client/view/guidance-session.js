// SPDX-License-Identifier: MPL-2.0
import { date, request, report, t } from "./ui.js";
import { contactSnapshot, draftQueue, sameEntry } from "./guidance-data.js";
import { guidanceDrafts } from "./bridge.js";

export const guidanceTitle = t("Rules & Skills", "Zasady i umiejętności");
export const pendingLabel = t("Local draft — waiting for connection", "Szkic lokalny — czeka na połączenie");
export const changedLabel = t("Entries changed. Review the current version.", "Wpisy się zmieniły. Sprawdź obecną wersję.");

export const cachedLabel = at => t("Using cached copy from ", "Korzystasz z wersji z ") + date(at);
const disconnected = state => state.offline || state.homeOffline || state.guidanceOffline;
const answers = state => state.messages.filter(row => row.role !== "user").length;
const unavailable = error => error.status === 503 || error.name === "TypeError" && !navigator.onLine;

export function createGuidance(state, target) {
  const { environmentId, threadId, guidanceHome, guidanceAccess } = state;
  // A thread follows the Rules & Skills of Personal, whichever open Space it is in.
  const spaceId = guidanceAccess?.spaceId ?? (state.mode === "thread" ? "personal" : state.spaceId);
  const remote = guidanceHome?.remote ?? state.contactOnly;
  const limited = !target;
  const context = {};
  const recipient = { environmentId, spaceId, instanceId: target?.instanceId, context };
  const contact = { targetThreadId: guidanceHome ? guidanceHome.threadId : threadId };
  const key = "nostreka.guidance." + JSON.stringify([guidanceHome?.environmentId ?? environmentId, spaceId,
    remote ? guidanceAccess?.grant : "local", guidanceAccess?.contactId]);
  const queue = draftQueue(guidanceDrafts, key);
  const subscribers = new Set();
  let current = { offline: !!disconnected(state), drafts: queue.read() };
  let closed = false, loading, syncing, retry, soon, offline = !!disconnected(state);
  function retryLater() {
    clearTimeout(retry);
    if (!closed && queue.read().length)
      retry = setTimeout(() => reconcile().catch(report), 15000);
  }

  function update(patch) {
    if (closed) return;
    current = { ...current, ...patch };
    current.drafts = current.denied ? [] : queue.read();
    for (const listener of subscribers) listener();
  }
  function checkAccess(error) {
    if (closed || ![401, 403].includes(error.status)) return;
    clearTimeout(retry);
    // A thread can lose access while other threads still use this Space's editor.
    update({ data: null, denied: true, conflict: null, at: null });
  }
  function accept(data) {
    if (current.data?.revision > data.revision || closed) return current.data;
    update({ data, at: Date.now(), offline, denied: false });
    return data;
  }
  async function load() {
    try {
      const data = limited ? contactSnapshot(await request("contactMemory", contact)) :
        await request("getGuidance", recipient);
      return accept(data);
    } catch (error) {
      if (!unavailable(error)) {
        checkAccess(error);
        throw error;
      }
      update({ offline: true });
      if (!current.data) throw error;
      return current.data;
    }
  }
  function refresh() {
    return loading ??= load().finally(() => { loading = null; });
  }
  // The answer is large, and on a slow connection it would hold up the message or reply that caused it.
  function refreshSoon() {
    clearTimeout(soon);
    soon = setTimeout(() => refresh().catch(() => {}), 2000);
  }
  async function send(edit) {
    if (closed || limited) throw new DOMException("Access ended", "AbortError");
    try {
      return accept(await request("editGuidance", { ...edit, ...recipient }));
    } catch (error) {
      checkAccess(error);
      throw error;
    }
  }
  async function reconcile() {
    if (closed || offline || limited || !queue.read().length || syncing) return;
    syncing = true;
    try {
      await refresh();
      if (current.offline || closed) return;
      const conflict = await queue.reconcile(send);
      if (conflict) await refresh();
      update({ conflict });
    } catch (error) {
      update({ offline: unavailable(error) });
      if (!current.offline) throw error;
    } finally {
      syncing = false;
      if (current.offline) retryLater();
    }
  }
  return {
    target, limited, remote,
    snapshot: () => current,
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); },
    close() {
      closed = true;
      clearTimeout(retry);
      clearTimeout(soon);
      subscribers.clear();
    },
    refresh, reconcile,
    async edit(edit, draft) {
      if (!current.offline) {
        try {
          await send(edit);
          if (draft) queue.drop(draft);
          update({ conflict: null });
          return true;
        } catch (error) {
          if (!unavailable(error)) throw error;
        }
      }
      if (closed || current.denied) throw new DOMException("Access ended", "AbortError");
      queue.add(edit);
      update({ offline: true, conflict: null });
      retryLater();
      return false;
    },
    discard(draft) {
      queue.drop(draft);
      update({ conflict: null });
      reconcile().catch(report);
    },
    async undo(revision) {
      try {
        if (remote && contact.targetThreadId) {
          const result = await request("contactMemory", { ...contact, undoRevision: revision });
          if (limited) accept(contactSnapshot(result));
        } else await request("undoGuidance", { ...recipient, expectedRevision: revision });
      } catch (error) {
        if (error.status !== 409) throw error;
        await refresh();
        throw new Error(changedLabel);
      }
      if (!limited) await refresh();
    },
    async resolve(proposal, approve) {
      try {
        await request("resolveGuidanceProposal", { proposalId: proposal.id, approve, workPreview: contact.workPreview });
      } catch (error) {
        if (![404, 409].includes(error.status)) throw error;
        throw new Error(changedLabel);
      } finally { await refresh(); }
    },
    observe(next, previous) {
      if (next.mode === "thread" && next.threadId) contact.workPreview = context;
      context.threadId = next.threadId;
      context.environmentId = next.environmentId;
      context.host = next.host;
      context.driver = next.currentModel?.driver;
      context.messageIds = next.messages.filter(row => !row.historical && row.role === "user" &&
        row.ref?.threadId === next.threadId).map(row => row.id);
      contact.messageIds = context.messageIds;
      offline = !!disconnected(next);
      if (offline) {
        if (!current.offline) update({ offline });
        return;
      }
      const reconnect = !previous || disconnected(previous);
      const changed = !previous || previous.loading !== next.loading || next.memoryRevision !== previous.memoryRevision ||
        previous.threadId !== next.threadId || previous.currentModel?.driver !== next.currentModel?.driver ||
        previous.running && !next.running ||
        answers(next) !== answers(previous);
      if (reconnect && !limited && queue.read().length) reconcile().catch(report);
      else if ((reconnect && current.data) || changed && (next.threadId || current.data) && !next.loading)
        refreshSoon();
    },
  };
}

export function canUndo(data, change) {
  return data?.revision === change.undoRevision && data.lastChange?.revision === change.undoRevision &&
    sameEntry(data.lastChange, change);
}
