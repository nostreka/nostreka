// SPDX-License-Identifier: MPL-2.0
// What one app knows and does about the tabs of the owner's Browser and the requests that lead a
// person to them. It has no imports. The phone keeps a copy of this file and of its table of cases,
// test/remote-pages.cases.mjs.
//
// Seszat says which requests wait and when they were made, and a newer one for a tab replaces the
// one before it. Browser's record says who has a tab and for which request it went back. `step`
// combines the two. Of its own it only remembers, for each request, whether the person left and
// whether control was taken once.

export const NO_PAGES = {
  tabs: new Map(),
  waiting: new Map(),
  newest: new Map(),
  moved: new Map(),
  listed: new Map(),
  operations: 0,
};

const CARD = "card:";
const MAX_TABS = 50;

const keys = new WeakMap();

export function tabKey(remote) {
  if (!remote) return null;
  if (!keys.has(remote)) {
    const parts = [remote.browser, remote.worker, remote.peer, remote.thread, remote.tab];
    keys.set(remote, parts.every(Boolean) ? JSON.stringify(parts) : null);
  }
  return keys.get(remote);
}

/** The tab that took the place of this one, or this one. */
export function placeOf(state, remote) {
  let place = remote;
  for (let next; (next = state.moved.get(tabKey(place)));) place = next;
  return place;
}

const isYours = ({ holder }) => holder?.controller === "you" && holder.canOperate;
/** Whether the person works on the page in private: as asked, or because they chose to. */
const isPrivate = (tab, request) => request.page.private || tab.hidden;
// Private is the stricter mode, so it does for any request.
const isExposed = (tab, request) =>
  isYours(tab) && tab.holder.private === false && isPrivate(tab, request);
/** Only Seszat's own ID can go with a page. */
const isKnown = (request) => request !== null && !request.startsWith(CARD);
/** Only a request that says when it was made has its place in the order of a tab. */
const isDated = (request) => request?.at !== undefined;
const isNewer = (a, b) => a.at > b.at || (a.at === b.at && a.id > b.id);

/** A hand-back whose reply got lost can still arrive as long as its control period lasts. */
const isUnsettled = ({ lost, holder }) => !!lost && holder?.generation === lost.epoch;

const fits = (tab, shown) =>
  !!tab?.live &&
  !tab.operation &&
  !isUnsettled(tab) &&
  tab.holder !== null &&
  tab.holder.generation === shown.epoch &&
  tab.request === shown.request;

/** Whether the request was handed back, replaced or withdrawn, whatever still names it. */
export function isOver(state, asked) {
  const { id } = asked;
  // Its page can have got another tab since it went back.
  for (const { holder, back } of state.tabs.values())
    if (holder?.returned === id || back?.request === id) return true;
  const key = tabKey(placeOf(state, asked.page.remoteBrowser));
  const newest = state.newest.get(key);
  if (newest?.id === id) return newest.over;
  return isDated(asked) && !!newest && isNewer(newest, asked);
}

/** The request that waits under this ID, on the tab where it waits now. */
export const requestOf = (state, id) =>
  [...state.waiting.values()].find((asked) => asked.id === id);

/** What the tab shows. A list that is behind can name another tab for it for a while. */
function onScreen({ tabs, waiting }, key) {
  const { request } = tabs.get(key) ?? {};
  if (!request) return undefined;
  const here = waiting.get(key);
  return here?.id === request ? here : requestOf({ waiting }, request);
}

class Draft {
  effects = [];
  changed = false;
  #from;

  constructor(from) {
    this.#from = from;
    Object.assign(this, from);
  }

  /** Most events say nothing new, so only what really changes is copied. */
  write(name) {
    this.changed = true;
    if (this[name] === this.#from[name]) this[name] = new Map(this[name]);
    return this[name];
  }

  /** The tabs about which something has changed, also only what waits there. */
  touched() {
    const from = this.#from;
    return [...this.tabs.keys()].filter(
      (key) =>
        this.tabs.get(key) !== from.tabs.get(key) ||
        this.waiting.get(key) !== from.waiting.get(key) ||
        onScreen(this, key) !== onScreen(from, key),
    );
  }

  state() {
    if (!this.changed) return this.#from;
    // A tab whose request waits stays. Otherwise many of them would take turns.
    for (const [key, tab] of this.tabs) {
      if (this.tabs.size <= MAX_TABS) break;
      if (!tab.live && !tab.operation && !tab.lost && !this.waiting.has(key))
        this.write("tabs").delete(key);
    }
    const { tabs, waiting, newest, moved, listed, operations } = this;
    return { tabs, waiting, newest, moved, listed, operations };
  }

  /** The tab's state, new if nobody has looked at it yet. */
  ensure({ environmentId, remote }) {
    const key = tabKey(remote);
    if (key === null) return null;
    if (!this.tabs.has(key)) {
      this.write("tabs").set(key, {
        environmentId,
        remote,
        holder: null,
        live: false,
        request: null,
        visit: 0,
        hidden: false,
        missed: null,
        found: null,
        sought: null,
        granted: null,
        operation: null,
        lost: null,
        back: null,
        failed: false,
      });
    }
    return key;
  }

  patch(key, next) {
    const tab = this.tabs.get(key);
    // Browser repeats its record often. The same one again changes nothing.
    if (tab && next.holder && JSON.stringify(next.holder) === JSON.stringify(tab.holder))
      next = { ...next, holder: tab.holder };
    if (!tab || Object.entries(next).every(([name, value]) => tab[name] === value)) return;
    this.write("tabs").set(key, { ...tab, ...next });
  }

  /** No view hears from Browser. The next one can find out what became of a lost reply. */
  close(key) {
    const { lost, operation } = this.tabs.get(key) ?? {};
    this.patch(key, {
      live: false,
      granted: null,
      sought: null,
      ...(lost?.tried && { lost: { ...lost, tried: false } }),
      ...(operation?.kind === "release" &&
        !operation.closed && { operation: { ...operation, closed: true } }),
    });
  }

  /** Remembers for a request that the person left, or that control was taken. */
  mark(id, next) {
    for (const [key, request] of this.waiting) {
      if (request.id !== id) continue;
      if (Object.entries(next).every(([name, value]) => request[name] === value)) continue;
      this.write("waiting").set(key, { ...request, ...next });
    }
  }

  /** Another request, or none, comes on screen. The person chose nothing about it yet. */
  show(key, request) {
    this.patch(key, { request, hidden: false, missed: null, found: null, sought: null });
  }

  /** The request does not wait any more. Everything older on its tab is over with it. */
  end(id) {
    for (const [key, request] of this.waiting)
      if (request.id === id) this.write("waiting").delete(key);
    for (const [key, newest] of this.newest)
      if (newest.id === id && !newest.over)
        this.write("newest").set(key, { ...newest, over: true });
  }

  /** Seszat does not name the request any more, so nothing is left to confirm either. */
  gone(id) {
    this.end(id);
    for (const [key, { back, holder }] of this.tabs)
      if (back?.request === id && holder.returned !== id) this.patch(key, { back: null });
  }

  /** Another tab took the place of this one, with everything that waits there. */
  move(from, remote) {
    const key = tabKey(remote);
    if (from === key) return;
    this.write("moved").set(from, remote);
    const request = this.waiting.get(from);
    const newest = this.newest.get(from);
    this.write("waiting").delete(from);
    this.write("newest").delete(from);
    const there = this.newest.get(key);
    if (newest && (!there || isNewer(newest, there))) this.write("newest").set(key, newest);
    else if (newest?.id === there?.id && newest?.over) this.end(newest.id);
    if (request) this.wait(key, remote, request);
    const tab = this.tabs.get(from);
    if (!tab) return;
    this.ensure({ environmentId: tab.environmentId, remote });
    // What waits is decided anew, because either tab can have got a newer request meanwhile.
    const next = this.waiting.get(key)?.id ?? null;
    const same = next !== null && next === tab.request;
    if (tab.request && next !== this.tabs.get(key).request) this.show(key, next);
    if (same && tab.hidden) this.patch(key, { hidden: true });
    this.show(from, null);
  }

  /** Lets a request wait on its tab, unless a newer one does or did. */
  wait(key, remote, request) {
    const old = this.waiting.get(key);
    const page = { ...request.page, tabId: remote.tab, remoteBrowser: remote };
    const next = { ...request, page };
    if (old?.id !== next.id && isOver(this, next)) return;
    if (old && old.id !== next.id && !(isDated(old) && isDated(next))) {
      // Nobody can tell which of the two is newer, so the dated one stays and the stricter mode.
      page.private ||= old.page.private;
      if (isDated(old)) {
        if (page.private !== old.page.private)
          this.write("waiting").set(key, { ...old, page: { ...old.page, private: true } });
        return;
      }
    }
    if (old?.id === next.id) {
      page.private ||= old.page.private;
      // A card is never better informed than the thread.
      if (isDated(old) && !isDated(next)) return;
    }
    if (old && JSON.stringify(old) === JSON.stringify(next)) return;
    this.write("waiting").set(key, next);
    const { at, id } = next;
    if (isDated(next)) this.write("newest").set(key, { at, id, over: false });
  }

  /** `own` says that the request's thread itself names it, which can also move it to another tab. */
  learn(asked, own) {
    const remote = placeOf(this, asked.page.remoteBrowser);
    const key = tabKey(remote);
    if (key === null) return;
    const { at, id } = asked;
    const here = this.waiting.get(key);
    const [from, old] =
      here?.id === id
        ? [key, here]
        : ([...this.waiting].find(([, request]) => request.id === id) ?? []);
    const ended = !old && [...this.newest.values()].some((one) => one.id === id && one.over);
    // What waits is not over, or it would not wait any more.
    if (ended || (!old && isOver(this, asked))) {
      const newest = this.newest.get(key);
      if (isDated(asked) && (!newest || isNewer(asked, newest)))
        this.write("newest").set(key, { at, id, over: true });
      return;
    }
    const { left = true, taken = false } = old ?? {};
    // Only the thread itself can name another tab for it. That is no word about the tabs.
    if (old && from !== key) {
      if (old.own && !own) return;
      this.write("waiting").delete(from);
    }
    this.wait(key, remote, { ...asked, left, taken, own: own || !!old?.own });
  }

  take(key, hidden, auto) {
    const { holder, request } = this.tabs.get(key);
    const id = ++this.operations;
    const epoch = holder.generation;
    this.mark(request, { taken: true });
    this.patch(key, {
      operation: { id, kind: "take", epoch, private: hidden, auto, request },
    });
    this.effects.push({
      type: "change",
      tab: key,
      operation: id,
      change: { take: true, private: hidden, epoch },
    });
  }

  /**
   * Takes the page again, which starts a new period. Then the lost hand-back can no longer happen
   * after the person was told that it didn't. Until that is sure, Browser would drop their input.
   */
  fence(key) {
    const { holder, lost } = this.tabs.get(key);
    const id = ++this.operations;
    const { generation: epoch } = holder;
    const hidden = holder.private === true;
    this.patch(key, {
      lost: { ...lost, tried: true },
      operation: { id, kind: "fence", epoch, private: hidden, request: null },
    });
    this.effects.push({
      type: "change",
      tab: key,
      operation: id,
      fence: true,
      change: { take: true, private: hidden, epoch },
    });
  }

  problem(key, problem) {
    this.patch(key, { operation: null });
    this.effects.push({ type: "problem", tab: key, problem });
  }

  /** This app's own hand-back worked. */
  handedBack(key, { epoch, request }) {
    this.patch(key, { operation: null });
    if (request === null) return;
    this.effects.push({ type: "check", tab: key });
    const { holder } = this.tabs.get(key);
    // Without Browser's note the person still confirms it, unless somebody has answered meanwhile.
    const counts = holder.returned === request || requestOf(this, request);
    this.patch(key, { back: counts ? { request, generation: epoch + 1 } : null });
    this.end(request);
  }

  /** A request that Browser names is over, whichever device handed the page back. */
  hear(key) {
    const { holder, operation } = this.tabs.get(key);
    if (!holder?.returned) return;
    if (operation?.kind === "release" && operation.sent && operation.request === holder.returned)
      this.handedBack(key, operation);
    this.end(holder.returned);
  }

  /** What follows from the state itself, after every event. */
  advance(key) {
    const here = this.waiting.get(key);
    const { request: shown } = this.tabs.get(key);
    // A tab from the list stays passive until the person has it. What is on screen gives way to
    // what waits there now, before anybody can answer it.
    if (
      shown
        ? here
          ? here.id !== shown
          : !onScreen(this, key)
        : isDated(here) && isYours(this.tabs.get(key))
    )
      this.show(key, here?.id ?? null);
    const tab = this.tabs.get(key);
    const waiting = onScreen(this, key);
    const { holder, operation, live, lost } = tab;
    if (lost && !isUnsettled(tab)) this.patch(key, { lost: null });
    else if (lost) {
      if (isYours(tab) && live && !operation && !lost.tried) this.fence(key);
      return;
    }
    if (!waiting || !holder || !live) return;
    if (isYours(tab) && !isExposed(tab, waiting)) {
      this.mark(waiting.id, { taken: true });
      // A refusal that comes only now is no reason to ask again.
      if (operation?.kind === "take" && operation.auto)
        this.patch(key, { operation: { ...operation, auto: false } });
      const { generation } = holder;
      const { field } = waiting.page;
      // A reply can be faster than the view, which looks only at the page of its own period.
      if (!field || operation || tab.granted !== generation) return;
      if (tab.sought === generation) return;
      this.patch(key, { sought: generation });
      this.effects.push({ type: "reveal", tab: key, field });
      return;
    }
    // By itself it is taken only where it waits, not on a tab that still shows it.
    if (waiting !== here || waiting.left || waiting.taken || operation) return;
    // Taking it from another device is a choice of its own.
    if (holder.controller === "another-viewer") return this.mark(waiting.id, { left: true });
    if (holder.canOperate && holder.generation !== tab.missed)
      this.take(key, isPrivate(tab, waiting), true);
  }
}

function apply(draft, event) {
  switch (event.type) {
    case "follow": {
      const { asked, environmentId } = event;
      draft.learn(asked, false);
      const key = draft.ensure({
        environmentId,
        remote: placeOf(draft, asked.page.remoteBrowser),
      });
      const request = draft.waiting.get(key);
      if (!request) return;
      const { request: shown, visit } = draft.tabs.get(key);
      if (shown !== request.id) draft.show(key, request.id);
      // Another request can wait there by now. The person has not decided about that one.
      const chosen = request.id === asked.id;
      // What another document already knows about it, when a page was opened again.
      draft.mark(
        request.id,
        chosen ? { left: false, taken: event.taken === true } : { left: true },
      );
      if (chosen && event.private) draft.patch(key, { hidden: true });
      return draft.patch(key, { missed: null, visit: visit + 1 });
    }
    case "viewed": {
      const key = draft.ensure(event.tab);
      if (key !== null) draft.close(key);
      return;
    }
    case "record": {
      const key = draft.ensure(event.tab);
      const known = draft.tabs.get(key)?.holder;
      if (!known || event.holder.generation >= known.generation)
        draft.patch(key, { holder: event.holder });
      return;
    }
    case "leave": {
      const tab = draft.tabs.get(event.tab);
      if (tab?.request && tab.visit === event.visit) draft.mark(tab.request, { left: true });
      return;
    }
    case "holder": {
      const { tab: key, holder } = event;
      const known = draft.tabs.get(key)?.holder;
      if (!holder) return draft.close(key);
      // A view can still tell about a period that a reply has already ended.
      const newer = !known || holder.generation >= known.generation;
      const granted = holder.generation;
      return draft.patch(key, { live: true, granted, ...(newer && { holder }) });
    }
    case "thread":
      for (const asked of event.asked) draft.learn(asked, true);
      return;
    case "ended":
      for (const id of event.requests) draft.gone(id);
      return;
    case "listed": {
      const ids = new Set(event.asked.map(({ id }) => id));
      const before = draft.listed.get(event.source) ?? new Set();
      if (ids.size !== before.size || [...ids].some((id) => !before.has(id)))
        draft.write("listed").set(event.source, ids);
      // Only what this very list named before is gone from it. Of the rest it may not know yet.
      for (const id of before) if (!ids.has(id)) draft.gone(id);
      for (const asked of event.asked) if (isDated(asked)) draft.learn(asked, false);
      return;
    }
    case "take": {
      if (!fits(draft.tabs.get(event.tab), event.shown)) return;
      // Taking over a page that has a waiting request means following that request.
      const waiting = draft.waiting.get(event.tab);
      if (!event.shown.request && isDated(waiting)) draft.show(event.tab, waiting.id);
      const request = onScreen(draft, event.tab);
      if (request && event.private) draft.patch(event.tab, { hidden: true });
      const tab = draft.tabs.get(event.tab);
      return draft.take(event.tab, request ? isPrivate(tab, request) : event.private, false);
    }
    case "release": {
      const tab = draft.tabs.get(event.tab);
      if (!fits(tab, event.shown) || !canRelease(draft, event.tab, event.shown)) return;
      const id = ++draft.operations;
      const { request, epoch } = event.shown;
      draft.patch(event.tab, { operation: { id, kind: "release", epoch, sent: false, request } });
      // Browser drops what still waits when a page changes hands, and an agent must find in it
      // what the person typed. Without a yes nothing is released, now or later.
      draft.effects.push({ type: "settle", tab: event.tab, operation: id });
      return;
    }
    case "settled": {
      const { operation, holder } = draft.tabs.get(event.tab) ?? {};
      if (operation?.id !== event.operation || operation.kind !== "release" || operation.sent)
        return;
      // The page changed hands meanwhile, which also takes its view away. No input got lost here.
      if (holder.generation !== operation.epoch) return draft.problem(event.tab, "not-released");
      // Another view cannot know what the one that was asked still held.
      if (!event.ok || operation.closed) return draft.problem(event.tab, "unsent");
      // That can take seconds, and the person decided about what was on screen before.
      if (!canRelease(draft, event.tab, operation)) return draft.problem(event.tab, "not-released");
      const { id, epoch, request } = operation;
      draft.patch(event.tab, { operation: { ...operation, sent: true } });
      draft.effects.push({
        type: "change",
        tab: event.tab,
        operation: id,
        change: { take: false, epoch, ...(isKnown(request) && { request }) },
      });
      return;
    }
    case "replied":
      return replied(draft, event);
    case "reopen": {
      const key = draft.ensure(event.tab);
      if (key === null || draft.moved.has(key)) return;
      const { operation, request } = draft.tabs.get(key);
      if (operation || request !== event.shown.request) return;
      const id = ++draft.operations;
      draft.patch(key, { failed: false, operation: { id, kind: "reopen", request } });
      draft.effects.push({ type: "reopen", tab: key, operation: id });
      return;
    }
    case "reopened": {
      const { tab: from, remote } = event;
      const tab = draft.tabs.get(from);
      const operation = tab?.operation;
      if (operation?.id !== event.operation || operation.kind !== "reopen") return;
      draft.patch(from, { operation: null, failed: remote === null });
      if (!remote) return;
      return draft.move(from, placeOf(draft, remote));
    }
    case "reload": {
      // The next look has to wait for the period that begins with the new page.
      const sought = draft.tabs.get(event.tab)?.holder?.generation ?? null;
      return draft.patch(event.tab, { found: null, sought });
    }
    case "revealed": {
      const { sought, granted, found } = draft.tabs.get(event.tab) ?? {};
      // Only the view that was asked can answer.
      if (granted === null || sought !== granted) return;
      // Once it was there, a later miss only says that the person has moved on.
      if (onScreen(draft, event.tab)?.page.field === event.field)
        draft.patch(event.tab, { found: found || event.found });
    }
  }
}

/** Whether the page is still as the person decided to hand it back. */
function canRelease(draft, key, { epoch, request }) {
  const tab = draft.tabs.get(key);
  return (
    isYours(tab) &&
    tab.holder.generation === epoch &&
    tab.request === request &&
    !(request && isExposed(tab, onScreen(draft, key)))
  );
}

function replied(draft, { tab: key, operation: id, result }) {
  const tab = draft.tabs.get(key);
  const operation = tab?.operation;
  if (operation?.id !== id || operation.kind === "reopen") return;
  const { epoch, request, kind } = operation;
  const { holder } = tab;
  const next = epoch + 1;
  if (result?.changed && holder.generation < next)
    draft.patch(key, {
      holder: {
        canOperate: true,
        controller: kind === "release" ? "agent" : "you",
        generation: next,
        private: kind !== "release" && (operation.private || holder.private === true),
        // Browser confirmed this very release, so its record names the request too.
        ...(holder.returned !== undefined && {
          returned: kind === "release" && isKnown(request) ? request : holder.returned,
        }),
      },
    });
  if (kind === "fence") {
    draft.patch(key, { operation: null });
    if (result?.changed) return draft.problem(key, "not-released");
    if (result || tab.lost?.told) return;
    draft.patch(key, { lost: { ...tab.lost, told: true } });
    return draft.problem(key, "unknown");
  }
  if (kind === "take") {
    draft.patch(key, { operation: null });
    // Somebody else changed who has the page first. That is a reason to ask again only while the
    // person is still on their way.
    if (result?.changed === false) {
      draft.patch(key, { missed: epoch });
      if (operation.auto) draft.mark(request, { taken: false });
    }
    return;
  }
  if (result?.changed) return draft.handedBack(key, operation);
  if (!result) {
    // A view that has come back meanwhile finds out at once, so there is nothing to say yet.
    const finds = tab.live && operation.closed === true;
    draft.patch(key, { operation: null, lost: { epoch, tried: !finds, told: !finds } });
    if (finds) return;
  }
  draft.problem(
    key,
    !result ? "unknown" : result.unsent ? "unsent" : result.kept ? "kept" : "not-released",
  );
}

export function step(state, event) {
  const draft = new Draft(state);
  apply(draft, event);
  // What follows from the state has already happened, unless the event changed something.
  if (!draft.changed) return { state, effects: draft.effects };
  for (const key of draft.touched()) draft.hear(key);
  for (const key of draft.touched()) draft.advance(key);
  return { state: draft.state(), effects: draft.effects };
}

const NOTHING_KNOWN = {
  holder: null,
  live: false,
  pending: null,
  mine: false,
  exposed: false,
  missing: false,
  request: null,
  private: false,
  answered: null,
  visit: 0,
  again: null,
  shown: { request: null, epoch: null },
};

export function viewOf(state, key) {
  const tab = key === null ? undefined : state.tabs.get(key);
  if (!tab) return NOTHING_KNOWN;
  const request = onScreen(state, key) ?? null;
  const { operation, holder, live, back, visit } = tab;
  const exposed = !!request && isExposed(tab, request);
  const unsettled = isUnsettled(tab);
  const pending = unsettled
    ? "release"
    : operation?.kind === "take" && operation.private
      ? "private"
      : operation?.kind;
  return {
    holder,
    live,
    pending: pending === "reopen" || !pending ? null : pending,
    mine: isYours(tab) && !exposed && !unsettled,
    exposed,
    missing: tab.found === false,
    request,
    private: !!request && isPrivate(tab, request),
    answered: back?.generation === holder?.generation ? (back?.request ?? null) : null,
    visit,
    again:
      operation?.kind === "reopen"
        ? "opening"
        : (state.moved.get(key) ?? (tab.failed ? "failed" : null)),
    shown: { request: tab.request, epoch: holder?.generation ?? null },
  };
}

export function returnedPage(state, request) {
  for (const { holder, back } of state.tabs.values()) {
    if (holder?.returned === request)
      return ["you", "another-viewer"].includes(holder.controller) ? "changed" : "answered";
    if (back?.request === request)
      return holder.generation === back.generation ? "confirm" : "changed";
  }
  return null;
}

export const askedInThread = (id, createdAt, page, instruction) => ({
  id,
  known: true,
  ...(createdAt !== undefined && { at: Date.parse(createdAt) }),
  page,
  instruction,
});

export const cardRequestId = (card) => card.requestId ?? CARD + card.id;

export const askedOnCard = (card, page, instruction) => ({
  ...askedInThread(cardRequestId(card), card.requestId && card.requestedAt, page, instruction),
  known: !!card.requestId,
});

export const lostItsPage = (request) =>
  !request.page &&
  (request.id.startsWith("page:") || request.questions.some(({ id }) => id === "takeover"));

export const instructionOf = (questions) => questions[0]?.question ?? "";
