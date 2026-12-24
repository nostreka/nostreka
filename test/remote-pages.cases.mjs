// SPDX-License-Identifier: MPL-2.0
// The table of cases for shared/remote-pages.mjs. Every client that uses that file can run it: `play`
// a row and compare the result with the row's `does`, `shows` and `answers`.
import {
  askedInThread,
  askedOnCard,
  instructionOf,
  isOver,
  NO_PAGES,
  placeOf,
  requestOf,
  returnedPage,
  step,
  tabKey,
  viewOf,
} from "../shared/remote-pages.mjs";

const environmentId = "work";
const remote = { browser: "browser", worker: "w", peer: "peer", thread: "thread", tab: "tab" };
const reopened = { ...remote, tab: "again" };
const TAB = tabKey(remote);
const AGAIN = tabKey(reopened);
const pageOf = (hidden, on = remote) => ({
  tabId: on.tab,
  remoteBrowser: on,
  origin: "https://example.org",
  step: "code",
  field: "field",
  private: hidden,
});

// Requests of a thread for one tab, each newer than the one before it.
const at = (minute) => new Date(Date.UTC(2026, 11, 24, 1, minute)).toISOString();
const A = askedInThread("A", at(1), pageOf(false), "Fill in the name");
const B = askedInThread("B", at(2), pageOf(true), "Enter the code");
const C = askedInThread("C", at(3), pageOf(false), "Pick a date");
// What Tet's home sends for a helper: the card has its own ID, and Seszat only knows `requestId`.
const card = (id, requestId, hidden = false) => ({
  id,
  requestId,
  requestedAt: at(requestId === "A" ? 1 : 2),
  page: pageOf(hidden),
  questions: [{ id: "takeover", question: "Go on here" }],
});
const onCard = (question) =>
  askedOnCard(question, question.page, instructionOf(question.questions));

const onAgain = (asked) => ({ ...asked, page: pageOf(asked.page.private, reopened) });

const follow = (asked) => ({ type: "follow", environmentId, asked });
const thread = (...asked) => ({ type: "thread", asked });
const cards = (...asked) => ({ type: "listed", source: "helpers", asked });
/** What the thread itself says about requests that do not wait any more. That is final. */
const ended = (...requests) => ({ type: "ended", requests });
const viewed = { type: "viewed", tab: { environmentId, remote } };
/** What Browser's record says. `returned` names the request that the last hand-back answered. */
const holder = (controller, generation, hidden = false, { tab = TAB, returned = null } = {}) => ({
  type: "holder",
  tab,
  holder: { canOperate: true, controller, generation, private: hidden, returned },
});
const agent = (generation, record) => holder("agent", generation, false, record);
const you = (generation, hidden, record) => holder("you", generation, hidden, record);
/** The same from a Browser that does not note any request. */
const older = (controller, generation, hidden = false) => ({
  type: "holder",
  tab: TAB,
  holder: { canOperate: true, controller, generation, private: hidden },
});
const closed = { type: "holder", tab: TAB, holder: null };
/** The same from Browser itself, to a window that shows only the question. */
const record = (controller, generation, returned = null) => ({
  type: "record",
  tab: { environmentId, remote },
  holder: { canOperate: true, controller, generation, private: false, returned },
});
const leave = (visit) => ({ type: "leave", tab: TAB, visit });
const take = (request, epoch, hidden = false) => ({
  type: "take",
  tab: TAB,
  shown: { request, epoch },
  private: hidden,
});
const release = (request, epoch) => ({ type: "release", tab: TAB, shown: { request, epoch } });
const settled = (operation, ok = true) => ({ type: "settled", tab: TAB, operation, ok });
const replied = (operation, changed, more) => ({
  type: "replied",
  tab: TAB,
  operation,
  result: changed === null ? null : { changed, ...more },
});
const reopen = (request) => ({
  type: "reopen",
  tab: { environmentId, remote },
  shown: { request },
});
const opened = (operation) => ({ type: "reopened", tab: TAB, operation, remote: reopened });
/** The whole of an undisturbed hand-back. */
const handBack = (request, epoch, operation) => [
  release(request, epoch),
  settled(operation),
  replied(operation, true),
];

const taking = [
  {
    name: "a followed page is taken once, in its mode and for the period on screen",
    events: [
      follow(B),
      viewed,
      agent(4),
      replied(1, true),
      you(5, true),
      agent(6),
      viewed,
      agent(6),
    ],
    does: ["take private 4"],
    shows: { request: "B", mine: false, pending: null },
  },
  {
    name: "a refusal is a reason to ask again, but not for the same period",
    events: [follow(B), viewed, agent(4), replied(1, false), viewed, agent(4), agent(5)],
    does: ["take private 4", "take private 5"],
  },
  {
    name: "a refusal after the person left takes nothing",
    events: [follow(B), viewed, agent(4), leave(1), replied(1, false), agent(5)],
    does: ["take private 4"],
  },
  {
    name: "a refusal after this phone had the page takes nothing",
    events: [follow(B), viewed, agent(4), you(5, true), agent(6), replied(1, false), agent(7)],
    does: ["take private 4"],
  },
  {
    name: "following it again is a new choice",
    events: [follow(B), viewed, agent(4), replied(1, true), agent(6), follow(B)],
    does: ["take private 4", "take private 6"],
  },
  {
    name: "a take whose reply got lost is not repeated",
    events: [follow(B), viewed, agent(4), replied(1, null), agent(5)],
    does: ["take private 4"],
  },
  {
    name: "a card's request stays followed when the thread itself names it",
    events: [follow(onCard(card("c1", "B", true))), thread(B), viewed, agent(4)],
    does: ["take private 4"],
    shows: { request: "B", pending: "private" },
  },
  {
    name: "a request that ended before the page showed takes nothing, wherever it was seen first",
    events: [follow(onCard(card("c1", "B", true))), ended("B"), viewed, agent(4)],
    does: [],
    shows: { request: null },
  },
  {
    name: "leaving before Browser answers ends the way to the page",
    events: [follow(B), leave(1), viewed, agent(4)],
    does: [],
  },
  {
    name: "an earlier view that closes does not end a later choice",
    events: [follow(B), leave(1), follow(B), leave(1), viewed, agent(4)],
    does: ["take private 4"],
  },
  {
    name: "another device keeps the page until the person decides",
    events: [follow(B), viewed, holder("another-viewer", 4), agent(5)],
    does: [],
  },
  {
    name: "a route that comes back after a restart knows no request",
    events: [viewed, agent(4)],
    does: [],
    shows: { request: null },
  },
  {
    name: "a tab from the list stays passive, and taking it follows what waits there in its mode",
    events: [viewed, agent(4), thread(B), take(null, 4)],
    does: ["take private 4"],
    shows: { request: "B", pending: "private" },
  },
  {
    name: "a listed tab stays passive as long as nobody takes it",
    events: [viewed, agent(4), thread(B), agent(5)],
    does: [],
    shows: { request: null },
  },
  {
    name: "a private request covers a page that is in shared control",
    events: [viewed, you(4), thread(B)],
    does: [],
    shows: { request: "B", mine: false, exposed: true },
  },
  {
    name: "a shared request does in private control",
    events: [follow(A), viewed, you(4, true)],
    does: [],
    shows: { request: "A", mine: true, exposed: false },
  },
  {
    name: "a take for an earlier period or another request does nothing",
    events: [follow(B), viewed, holder("another-viewer", 4), take("B", 3), take("A", 4)],
    does: [],
  },
  {
    name: "a tab without an ID is no tab",
    events: [follow({ ...B, page: pageOf(true, { ...remote, tab: "" }) }), viewed, you(4)],
    does: [],
    shows: { request: null, mine: true },
  },
];

const replacing = [
  {
    name: "a newer request takes the place of the one on screen, and never the page by itself",
    events: [follow(A), viewed, you(5), thread(B)],
    does: [],
    shows: { request: "B", exposed: true, shown: { request: "B", epoch: 5 } },
  },
  {
    name: "a press meant for the earlier request does nothing",
    events: [follow(A), viewed, you(5), thread(B), release("A", 5)],
    does: [],
  },
  {
    name: "the creation time decides, not the order of arrival",
    events: [follow(B), viewed, you(5, true), thread(A), follow(A)],
    does: [],
    shows: { request: "B", mine: true },
  },
  {
    name: "Tet's older snapshot does not bring back a shared request over a private one",
    events: [
      cards(onCard(card("c1", "A"))),
      follow(B),
      viewed,
      you(5),
      cards(onCard(card("c1", "A"))),
    ],
    does: ["take private 5"],
    shows: { request: "B", exposed: true },
  },
  {
    name: "nor once the private one is over",
    events: [
      follow(B),
      viewed,
      you(5, true),
      ...handBack("B", 5, 1),
      agent(6, { returned: "B" }),
      cards(onCard(card("c1", "A"))),
      take(null, 6),
      replied(2, true),
      ...handBack(null, 7, 3),
    ],
    does: ["settle", "release 5 for B", "take 6", "settle", "release 7"],
    shows: { request: null },
  },
  {
    name: "a request that is over stays over",
    events: [
      follow(A),
      viewed,
      you(5),
      ...handBack("A", 5, 1),
      thread(A),
      cards(onCard(card("c1", "A"))),
      follow(A),
      agent(6, { returned: "A" }),
      you(7, false, { returned: "A" }),
    ],
    does: ["settle", "release 5 for A"],
    shows: { request: null },
  },
  {
    name: "a thread that is behind does not replace a newer private card",
    events: [
      follow(onCard(card("c2", "B", true))),
      viewed,
      agent(4),
      replied(1, true),
      thread(A),
      you(5, true),
      cards(onCard(card("c2", "B", true))),
    ],
    does: ["take private 4"],
    shows: { request: "B", mine: true },
  },
  {
    name: "a card still waits on a listed tab after the thread's older request ended",
    events: [
      viewed,
      agent(4),
      thread(A),
      cards(onCard(card("c2", "B", true))),
      ended("A"),
      take(null, 4),
    ],
    does: ["take private 4"],
    shows: { request: "B" },
  },
  {
    name: "a hidden Space takes nothing from a request that its thread names",
    events: [
      cards(onCard(card("c2", "B", true))),
      thread(B),
      cards(),
      follow(onCard(card("c2", "B", true))),
      viewed,
      agent(4),
    ],
    does: ["take private 4"],
    shows: { request: "B" },
  },
  {
    name: "what only a list knew is not offered while the list leaves it out",
    events: [cards(onCard(card("c2", "B", true))), cards(), viewed, you(4)],
    does: [],
    shows: { request: null, mine: true },
  },
  {
    name: "and is back once it is listed again",
    events: [
      cards(onCard(card("c2", "B", true))),
      cards(),
      viewed,
      you(4),
      cards(onCard(card("c2", "B", true))),
    ],
    does: [],
    shows: { request: "B", exposed: true },
  },
  {
    name: "a request that the person has taken stays when the list leaves it out",
    events: [
      cards(onCard(card("c2", "B", true))),
      follow(onCard(card("c2", "B", true))),
      viewed,
      agent(4),
      replied(1, true),
      you(5, true),
      cards(),
      ...handBack("B", 5, 2),
    ],
    does: ["take private 4", "settle", "release 5 for B"],
    answers: { B: "answered" },
  },
  {
    name: "until its thread ends it",
    events: [
      follow(onCard(card("c2", "B", true))),
      viewed,
      you(5, true),
      cards(),
      ended("B"),
      cards(onCard(card("c2", "B", true))),
    ],
    does: [],
    shows: { request: null, mine: true },
  },
  {
    name: "an end counts also for a request that is learned later",
    events: [
      ended("B"),
      cards(onCard(card("c2", "B", true))),
      follow(onCard(card("c2", "B", true))),
      viewed,
      agent(4),
    ],
    does: [],
    shows: { request: null },
  },
  {
    name: "and for what is older on the tab",
    events: [ended("B"), thread(B), thread(A), viewed, you(4)],
    does: [],
    shows: { request: null, mine: true },
  },
  {
    name: "whatever is older on the tab is over, also if nobody has named it yet",
    events: [thread(A), thread(B)],
    does: [],
    over: ["A"],
  },
  {
    name: "of two requests made at the same time, the ID decides in any order",
    events: [thread({ ...B, at: A.at }), thread(A), viewed, you(4)],
    does: [],
    shows: { request: "B", exposed: true },
  },
  {
    name: "nothing is forgotten after hundreds of other requests",
    events: [
      thread(A),
      ended("A"),
      ...Array.from({ length: 600 }, (_, n) => {
        const page = pageOf(false, { ...remote, tab: `other ${n}` });
        return [thread(askedInThread(`other ${n}`, at(3), page, "")), ended(`other ${n}`)];
      }).flat(),
      thread(A),
      follow(A),
      viewed,
      agent(4),
    ],
    does: [],
    shows: { request: null },
  },
  {
    name: "a withdrawn request uncovers the page",
    events: [viewed, you(4), thread(B), take("B", 4, true), replied(1, false), ended("B")],
    does: ["take private 4"],
    shows: { request: null, mine: true, exposed: false },
  },
  {
    name: "a card's request makes room when its own list names the next one",
    events: [
      cards(onCard(card("c1", "A"))),
      follow(onCard(card("c1", "A"))),
      viewed,
      you(4),
      cards(onCard(card("c2", "B", true))),
    ],
    does: [],
    shows: { request: "B", exposed: true },
  },
];

const handing = [
  {
    name: "the request goes with the page, only after everything typed has arrived",
    events: [follow(B), viewed, you(5, true), ...handBack("B", 5, 1)],
    does: ["settle", "release 5 for B"],
    shows: { request: null, answered: "B", pending: null },
    answers: { B: "answered" },
  },
  {
    name: "lost input releases nothing, and a second attempt goes through",
    events: [
      follow(B),
      viewed,
      you(5, true),
      release("B", 5),
      settled(1, false),
      settled(1),
      release("B", 5),
      settled(1),
      settled(2),
    ],
    does: ["settle", "unsent", "settle", "release 5 for B"],
    shows: { pending: "release" },
  },
  {
    name: "a question about sharing cannot release a later period",
    events: [follow(B), viewed, you(4, true), you(6, true), release("B", 4)],
    does: [],
  },
  {
    name: "a request that takes the place meanwhile keeps the page from going back",
    events: [follow(A), viewed, you(5), release("A", 5), thread(B), settled(1)],
    does: ["settle", "not-released"],
    shows: { request: "B", exposed: true, pending: null },
  },
  {
    name: "a yes of a view that was replaced meanwhile releases nothing",
    events: [follow(A), viewed, you(5), release("A", 5), closed, viewed, you(5), settled(1)],
    does: ["settle", "unsent"],
    shows: { request: "A", mine: true, pending: null },
  },
  {
    name: "a private request never goes back out of shared control",
    events: [viewed, you(5), thread(B), release("B", 5)],
    does: [],
    shows: { request: "B", exposed: true },
  },
  {
    name: "Browser can leave the page with the person",
    events: [
      follow(B),
      viewed,
      you(5, true),
      release("B", 5),
      settled(1),
      replied(1, false, { kept: true }),
    ],
    does: ["settle", "release 5 for B", "kept"],
    shows: { request: "B", mine: true },
    answers: { B: null },
  },
  {
    name: "a lost reply claims nothing",
    events: [follow(B), viewed, you(5, true), release("B", 5), settled(1), replied(1, null)],
    does: ["settle", "release 5 for B", "unknown"],
    answers: { B: null },
  },
  {
    name: "another device's hand-back is not this phone's",
    events: [
      follow(A),
      viewed,
      you(5),
      release("A", 5),
      settled(1),
      holder("another-viewer", 6),
      take("A", 6),
      agent(7),
      replied(1, false),
    ],
    does: ["settle", "release 5 for A", "not-released"],
    shows: { request: "A" },
    answers: { A: null },
  },
  {
    name: "a new view of a page that is going back does not hand it back again",
    events: [
      follow(A),
      viewed,
      you(5),
      release("A", 5),
      settled(1),
      closed,
      viewed,
      you(5),
      release("A", 5),
      replied(1, true),
      agent(6, { returned: "A" }),
      take(null, 6),
      replied(2, true),
      ...handBack(null, 7, 3),
    ],
    does: ["settle", "release 5 for A", "take 6", "settle", "release 7"],
    shows: { request: null },
  },
  {
    name: "a lost reply counts as worked once Browser names the request",
    events: [
      follow(B),
      viewed,
      you(5, true),
      release("B", 5),
      settled(1),
      agent(6, { returned: "B" }),
      replied(1, null),
    ],
    does: ["settle", "release 5 for B"],
    shows: { request: null, answered: "B", pending: null },
    answers: { B: "answered" },
  },
  {
    name: "also when the person has already read that nobody could tell",
    events: [
      follow(B),
      viewed,
      you(5, true),
      release("B", 5),
      settled(1),
      replied(1, null),
      agent(6, { returned: "B" }),
      thread(B),
    ],
    does: ["settle", "release 5 for B", "unknown"],
    shows: { request: null, answered: null },
    answers: { B: "answered" },
  },
  {
    name: "a request that another device handed back is over here too",
    events: [
      follow(B),
      viewed,
      holder("another-viewer", 5, true),
      agent(6, { returned: "B" }),
      thread(B),
      follow(B),
    ],
    does: [],
    shows: { request: null, answered: null },
    answers: { B: "answered" },
  },
  {
    name: "Browser's note about an earlier request says nothing about the next one",
    events: [viewed, agent(6, { returned: "A" }), follow(B)],
    does: ["take private 6"],
    shows: { request: "B" },
    answers: { A: "answered", B: null },
  },
  {
    name: "a new request for the same page shows at once",
    events: [follow(A), viewed, you(5), ...handBack("A", 5, 1), thread(B), take(null, 6)],
    does: ["settle", "release 5 for A", "take private 6"],
    shows: { request: "B" },
  },
  {
    name: "a card without an ID has no page that went back, whatever is unknown about a tab",
    events: [viewed],
    does: [],
    answers: { "": null },
  },
  {
    name: "nor with an older Browser, which names no request either",
    events: [viewed, older("agent", 4)],
    does: [],
    answers: { "": null },
  },
  {
    name: "a request chosen while the page goes back is taken once after that, in its own mode",
    events: [
      follow(A),
      viewed,
      you(5, true),
      release("A", 5),
      settled(1),
      follow(B),
      you(5, true),
      replied(1, true),
      replied(2, true),
      you(7, true, { returned: "A" }),
      agent(8, { returned: "A" }),
    ],
    does: ["settle", "release 5 for A", "take private 6"],
    shows: { request: "B", mine: false },
    answers: { A: "answered", B: null },
  },
  {
    name: "also when only Browser's record tells that the page went back",
    events: [
      follow(A),
      viewed,
      you(5),
      release("A", 5),
      settled(1),
      follow(B),
      agent(6, { returned: "A" }),
      replied(1, null),
    ],
    does: ["settle", "release 5 for A", "take private 6"],
    shows: { request: "B", pending: "private" },
  },
  {
    name: "if the page does not go back, the person has it for the new request",
    events: [
      follow(A),
      viewed,
      you(5, true),
      release("A", 5),
      settled(1),
      follow(B),
      replied(1, false, { kept: true }),
      agent(6),
    ],
    does: ["settle", "release 5 for A", "kept"],
    shows: { request: "B", mine: false },
  },
  {
    name: "and in shared control it is taken in private, as the new request asks",
    events: [
      follow(A),
      viewed,
      you(5),
      release("A", 5),
      settled(1),
      follow(B),
      replied(1, false, { kept: true }),
      replied(2, true),
      agent(7),
    ],
    does: ["settle", "release 5 for A", "kept", "take private 5"],
    shows: { request: "B", mine: false },
  },
  {
    name: "lost input keeps the page here, for the new request too",
    events: [
      follow(A),
      viewed,
      you(5, true),
      release("A", 5),
      follow(B),
      settled(1, false),
      agent(6),
    ],
    does: ["settle", "unsent"],
    shows: { request: "B", mine: false },
  },
  {
    name: "a request that nobody chose meanwhile is not taken",
    events: [follow(A), viewed, you(5), release("A", 5), settled(1), thread(B), replied(1, true)],
    does: ["settle", "release 5 for A"],
    shows: { request: "B", mine: false, pending: null },
  },
  {
    name: "a silent host leaves nothing to confirm, because Browser keeps the note",
    events: [
      follow(A),
      viewed,
      you(5),
      ...handBack("A", 5, 1),
      agent(6, { returned: "A" }),
      closed,
      viewed,
      agent(6, { returned: "A" }),
    ],
    does: ["settle", "release 5 for A"],
    answers: { A: "answered" },
  },
  {
    name: "nothing says that the page is back while the phone has it again",
    events: [
      follow(A),
      viewed,
      you(5),
      ...handBack("A", 5, 1),
      take(null, 6, true),
      replied(2, true),
    ],
    does: ["settle", "release 5 for A", "take private 6"],
    shows: { mine: true, answered: null },
    answers: { A: "changed" },
  },
  {
    name: "an older Browser leaves the ready answer to the person",
    events: [follow(B), viewed, older("you", 5, true), ...handBack("B", 5, 1), older("agent", 6)],
    does: ["settle", "release 5 for B"],
    shows: { answered: "B" },
    answers: { B: "confirm" },
  },
  {
    name: "but not once another device had the page",
    events: [
      follow(B),
      viewed,
      older("you", 5, true),
      ...handBack("B", 5, 1),
      older("another-viewer", 7),
      older("agent", 8),
    ],
    does: ["settle", "release 5 for B"],
    answers: { B: "changed" },
  },
  {
    name: "nor after somebody has answered",
    events: [follow(B), viewed, older("you", 5, true), ...handBack("B", 5, 1), ended("B")],
    does: ["settle", "release 5 for B"],
    shows: { answered: null },
    answers: { B: null },
  },
];

const reopening = [
  {
    name: "a page opened again goes on with its request",
    events: [follow(B), leave(0), reopen("B"), opened(1), agent(1, { tab: AGAIN })],
    does: ["reopen", "take private 1 again"],
    tab: AGAIN,
    shows: { request: "B" },
  },
  {
    name: "after the person left, it takes nothing",
    events: [thread(B), follow(B), reopen("B"), leave(1), opened(1), agent(1, { tab: AGAIN })],
    does: ["reopen"],
    tab: AGAIN,
    shows: { request: "B", mine: false },
  },
  {
    name: "after control was taken once, another time is the person's own choice",
    events: [
      follow(B),
      viewed,
      agent(4),
      replied(1, true),
      closed,
      reopen("B"),
      opened(2),
      agent(1, { tab: AGAIN }),
    ],
    does: ["take private 4", "reopen"],
    tab: AGAIN,
    shows: { request: "B", mine: false },
  },
  {
    name: "it goes on with the request that is on screen, not with the one the person came for",
    events: [follow(A), viewed, you(5), thread(B), closed, reopen("A"), reopen("B"), opened(1)],
    does: ["reopen"],
    tab: AGAIN,
    shows: { request: "B", private: true },
  },
  {
    name: "a request that is over does not come along",
    events: [
      follow(A),
      viewed,
      you(5),
      ...handBack("A", 5, 1),
      reopen(null),
      opened(2),
      agent(1, { tab: AGAIN }),
    ],
    does: ["settle", "release 5 for A", "reopen"],
    tab: AGAIN,
    shows: { request: null },
  },
  {
    name: "an older snapshot does not move it back to the lost tab",
    events: [follow(B), reopen("B"), opened(1), thread(B), viewed, you(9)],
    does: ["reopen"],
    shows: { request: null },
  },
  {
    name: "a newer request that already waits on the new tab stays there",
    events: [follow(A), reopen("A"), thread(onAgain(B)), opened(1), agent(1, { tab: AGAIN })],
    does: ["reopen"],
    tab: AGAIN,
    shows: { request: "B", private: true, mine: false },
  },
  {
    name: "a newer request that came to the lost tab meanwhile moves along, not the older one",
    events: [follow(A), reopen("A"), thread(B), opened(1), agent(1, { tab: AGAIN })],
    does: ["reopen"],
    tab: AGAIN,
    shows: { request: "B", private: true, mine: false },
  },
  {
    name: "following it by its old tab leads to the new one",
    events: [
      follow(B),
      reopen("B"),
      opened(1),
      { ...leave(0), tab: AGAIN },
      follow(B),
      agent(1, { tab: AGAIN }),
    ],
    does: ["reopen", "take private 1 again"],
    tab: AGAIN,
    shows: { request: "B", visit: 1 },
  },
  {
    name: "a page that another device opened again keeps its request until this one goes there",
    events: [
      follow(B),
      viewed,
      thread(onAgain(B)),
      reopen("B"),
      opened(1),
      agent(1, { tab: AGAIN }),
    ],
    does: ["reopen", "take private 1 again"],
    tab: AGAIN,
    shows: { request: "B", pending: "private" },
  },
  {
    name: "a thread that names a tab in between leads nowhere for good",
    events: [
      follow(B),
      reopen("B"),
      opened(1),
      thread({ ...B, page: pageOf(true, { ...remote, tab: "between" }) }),
      agent(1, { tab: AGAIN }),
      thread(onAgain(B)),
    ],
    does: ["reopen", "take private 1 again"],
    tab: AGAIN,
    shows: { request: "B", pending: "private" },
  },
  {
    name: "following it to its new tab takes nothing on the old one",
    events: [cards(onCard(card("c2", "B", true))), viewed, you(4), follow(onAgain(B)), agent(5)],
    does: [],
  },
  {
    name: "a card that still names the old tab leads to where its request waits",
    events: [thread(onAgain(B)), follow(onCard(card("c2", "B", true))), agent(1, { tab: AGAIN })],
    does: ["take private 1 again"],
    tab: AGAIN,
    shows: { request: "B", visit: 1, private: true },
  },
  {
    name: "a newer request on the old tab leaves the one that moved alone",
    events: [
      thread(B),
      thread(onAgain(B)),
      follow(onAgain(B)),
      thread(C),
      agent(1, { tab: AGAIN }),
    ],
    does: ["take private 1 again"],
    over: ["A"],
    tab: AGAIN,
    shows: { request: "B" },
  },
  {
    name: "what is older than a request that is over stays over on the new tab",
    events: [
      thread(B),
      ended("B"),
      reopen(null),
      opened(1),
      thread(A),
      holder("you", 1, false, { tab: AGAIN }),
    ],
    does: ["reopen"],
    over: ["A", "B"],
    tab: AGAIN,
    shows: { request: null, mine: true },
  },
  {
    name: "a request that was replaced on the new tab does not come back on the old one",
    events: [thread(onAgain(B)), thread(onAgain(C)), thread(B), viewed, you(4)],
    does: [],
    over: ["A", "B"],
    shows: { request: null, mine: true },
  },
  {
    name: "it leaves both tabs when it is over",
    events: [follow(B), viewed, thread(onAgain(B)), ended("B")],
    does: [],
    shows: { request: null, shown: { request: null, epoch: null } },
  },
  {
    name: "a list that is behind does not bring it back",
    events: [thread(onAgain(B)), cards(onCard(card("c2", "B", true))), viewed, you(4)],
    does: [],
    shows: { request: null, mine: true },
  },
];

/** A reply to a hand-back that got lost, and what the next view finds. */
const lost = [
  follow(B),
  viewed,
  you(5, true),
  release("B", 5),
  settled(1),
  replied(1, null),
  closed,
  viewed,
];
const recovering = [
  {
    name: "a lost hand-back is ruled out before the person goes on",
    events: [...lost, you(5, true)],
    does: ["settle", "release 5 for B", "unknown", "fence private 5"],
    shows: { request: "B", mine: false, pending: "release" },
  },
  {
    name: "then the page is theirs again, in the same mode",
    events: [...lost, you(5, true), replied(2, true)],
    does: ["settle", "release 5 for B", "unknown", "fence private 5", "not-released"],
    shows: { request: "B", mine: true, pending: null, shown: { request: "B", epoch: 6 } },
  },
  {
    name: "nothing goes back or is taken before that",
    events: [...lost, you(5, true), release("B", 5), take("B", 5)],
    does: ["settle", "release 5 for B", "unknown", "fence private 5"],
  },
  {
    name: "the view that lost the reply does not try by itself",
    events: [...lost.slice(0, -2), you(5, true)],
    does: ["settle", "release 5 for B", "unknown"],
    shows: { mine: false, pending: "release" },
  },
  {
    name: "a try that got lost too waits for the next view",
    events: [...lost, you(5, true), replied(2, null), you(5, true), closed, viewed, you(5, true)],
    does: ["settle", "release 5 for B", "unknown", "fence private 5", "fence private 5"],
  },
  {
    name: "the hand-back came first after all",
    events: [...lost, you(5, true), agent(6, { returned: "B" }), replied(2, false)],
    does: ["settle", "release 5 for B", "unknown", "fence private 5"],
    shows: { request: null, pending: null },
    answers: { B: "answered" },
  },
  {
    name: "another device's hand-back for another request does not make it this one's",
    events: [...lost, agent(7, { returned: "A" })],
    does: ["settle", "release 5 for B", "unknown"],
    shows: { request: "B", mine: false, pending: null },
    answers: { A: "answered", B: null },
  },
  {
    name: "a page that changed hands while the view settled lost no input",
    events: [
      follow(A),
      viewed,
      you(5),
      release("A", 5),
      holder("another-viewer", 6),
      settled(1, false),
    ],
    does: ["settle", "not-released"],
    shows: { request: "A", pending: null },
  },
  {
    name: "a view that is back before the reply counts as lost asks at once",
    events: [...lost.slice(0, 5), closed, viewed, you(5, true), replied(1, null), replied(2, true)],
    does: ["settle", "release 5 for B", "fence private 5", "not-released"],
    shows: { request: "B", mine: true },
  },
  {
    name: "a Browser that leaves the page here ends the hand-back like any other",
    events: [
      ...lost.slice(0, 5),
      closed,
      viewed,
      you(5, true),
      replied(1, null),
      replied(2, false, { kept: true }),
    ],
    does: ["settle", "release 5 for B", "fence private 5", "kept"],
    shows: { request: "B", mine: true, pending: null },
  },
  {
    name: "and says that nobody knows only if that got lost too",
    events: [...lost.slice(0, 5), closed, viewed, you(5, true), replied(1, null), replied(2, null)],
    does: ["settle", "release 5 for B", "fence private 5", "unknown"],
    shows: { mine: false, pending: "release" },
  },
];

/** `looks` are the periods in which a view was asked for the field. */
const revealed = (found) => ({ type: "revealed", tab: TAB, field: "field", found });
const reload = { type: "reload", tab: TAB };
const outlining = [
  {
    name: "a reply is faster than the view, which still shows the page of the period before",
    events: [follow(B), viewed, agent(4), replied(1, true)],
    does: ["take private 4"],
    looks: [],
  },
  {
    name: "the view of the new period is asked, once",
    events: [follow(B), viewed, agent(4), replied(1, true), agent(4), you(5, true), you(5, true)],
    does: ["take private 4"],
    looks: [5],
  },
  {
    name: "a view that takes its place within the period is asked again",
    events: [follow(B), viewed, you(5, true), closed, viewed, you(5, true)],
    does: [],
    looks: [5, 5],
  },
  {
    name: "a field that was there once is not missing when the person has moved on",
    events: [
      follow(B),
      viewed,
      you(5, true),
      revealed(true),
      viewed,
      you(5, true),
      revealed(false),
    ],
    does: [],
    looks: [5, 5],
    shows: { missing: false },
  },
  {
    name: "a field that nobody finds is missing",
    events: [follow(B), viewed, you(5, true), revealed(false)],
    does: [],
    looks: [5],
    shows: { missing: true },
  },
  {
    name: "the answer of a view that is gone does not count",
    events: [follow(B), viewed, you(5, true), closed, viewed, revealed(false)],
    does: [],
    looks: [5],
    shows: { missing: false },
  },
  {
    name: "after the page opened anew, the next period is asked",
    events: [follow(B), viewed, you(5, true), reload, you(5, true), you(6, true)],
    does: [],
    looks: [5, 6],
  },
];

const apart = [
  {
    name: "a window with only the question takes nothing",
    events: [thread(B), record("agent", 4), follow(B), record("agent", 5)],
    does: [],
    answers: { B: null },
  },
  {
    name: "it learns from Browser's record that the page is back",
    events: [thread(B), record("you", 5), record("agent", 6, "B")],
    does: [],
    answers: { B: "answered" },
  },
  {
    name: "and that somebody has it again",
    events: [thread(B), record("agent", 6, "B"), record("you", 7, "B")],
    does: [],
    answers: { B: "changed" },
  },
  {
    name: "a record that arrives late changes nothing",
    events: [thread(B), record("agent", 6, "B"), record("you", 5)],
    does: [],
    answers: { B: "answered" },
  },
  {
    name: "a view that opens only after another one handed the page back follows nothing",
    events: [follow(A), viewed, agent(6, { returned: "A" }), you(7, false, { returned: "A" })],
    does: [],
    shows: { request: null, mine: true },
  },
  {
    name: "a new document knows that control was taken before the page was opened again",
    events: [{ ...follow(B), taken: true }, viewed, agent(1)],
    does: [],
    shows: { request: "B", mine: false },
  },
  {
    name: "and that the person chose private sign-in",
    events: [{ ...follow(A), private: true }, viewed, agent(1)],
    does: ["take private 1"],
  },
];

export const CASES = { taking, outlining, replacing, handing, reopening, recovering, apart };

/** Effects as short words. The outline and the look at Browser follow from these. */
const words = (effect) => {
  switch (effect.type) {
    case "settle":
    case "reopen":
      return [effect.type];
    case "problem":
      return [effect.problem];
    case "change": {
      const { take: takes, private: hidden, epoch, request } = effect.change;
      const where = effect.tab === AGAIN ? " again" : "";
      return takes
        ? [`${effect.fence ? "fence" : "take"}${hidden ? " private" : ""} ${epoch}${where}`]
        : [`release ${epoch}${request ? ` for ${request}` : ""}`];
    }
    default:
      return [];
  }
};

export function play({ events, tab = TAB, answers = {} }) {
  let state = NO_PAGES;
  const does = [];
  const looks = [];
  for (const event of events) {
    const next = step(state, event);
    state = next.state;
    does.push(...next.effects.flatMap(words));
    for (const { type, tab: at } of next.effects)
      if (type === "reveal") looks.push(state.tabs.get(at).holder.generation);
  }
  const view = viewOf(state, tab);
  return {
    does,
    looks,
    shows: { ...view, request: view.request?.id ?? null },
    over: [A, B, C].filter((asked) => isOver(state, asked)).map(({ id }) => id),
    answers: Object.fromEntries(
      Object.keys(answers).map((id) => [id, returnedPage(state, id || undefined)]),
    ),
  };
}

/** What holds in every order of events. `explore` checks it from outside, with its own books. */
export const RULES = {
  chosen:
    "Control is taken by itself only for the very request that the person followed, once, and never after they left.",
  covered:
    "The person works only on the newest request that anybody named, and never in shared control on a private one.",
  named:
    "A hand-back names the request that is on screen, in the period that is on screen, and never leaves shared control of a private one.",
  counted: "At most one hand-back of this app counts for a request.",
  honest:
    "A hand-back does not happen any more once the person was told that it failed, or works on the page again.",
  over: "What its thread ended, Browser named as handed back or a newer request replaced is over for good, also if it is learned only later.",
  kept: "A request that still waits is never over because a list leaves it out.",
  outlined: "Every view of the page is asked for the field of a request once, in its own period.",
  answered: "What a view answers counts only for that view.",
  next: "When everything has arrived, the person can take over what waits and hand it back.",
};

const isNewer = (a, b) => a.at > b.at || (a.at === b.at && a.id > b.id);
const HOLD = { you: "you", other: "another-viewer", agent: "agent" };

/** Two pages, a second device, late and lost messages, driven by one seed. */
class World {
  state = NO_PAGES;
  pages = [];
  requests = [];
  broken = null;
  trace = [];
  // Each channel keeps its own order. Among channels any order is possible.
  channels = { thread: [], list: [], view: [], viewer: [] };
  wire = [];
  viewer = null;
  connection = 0;
  settling = null;
  look = null;
  way = null;
  told = new Map();
  own = new Set();
  named = [];
  dead = new Set();
  listed = new Set();
  accepted = new Set();
  failed = new Set();

  constructor(seed) {
    let n = seed;
    this.random = () => {
      n = (n + 0x6d2b79f5) | 0;
      let t = Math.imul(n ^ (n >>> 15), 1 | n);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (const name of ["one", "two"])
      this.pages.push({ name, tabs: 0, waits: null, hidden: false });
    for (const page of this.pages) this.openTab(page);
  }

  pick(list) {
    return list[Math.floor(this.random() * list.length)];
  }

  chance(share) {
    return this.random() < share;
  }

  fail(rule, detail) {
    this.broken ??= { rule, detail, trace: this.trace };
  }

  openTab(page) {
    page.remote = { ...remote, tab: `${page.name} ${++page.tabs}` };
    page.record = { controller: "agent", generation: 1, private: false, returned: null };
  }

  asked(request) {
    const { id, minute, hidden, page } = request;
    return askedInThread(id, at(minute), pageOf(hidden, page.remote), id);
  }

  pageOfTab(key) {
    return this.pages.find((page) => tabKey(page.remote) === key);
  }

  /** Browser's record as an open view of the tab hears it. */
  publish(page) {
    if (this.viewer?.key !== tabKey(page.remote)) return;
    const { controller, ...rest } = page.record;
    const holder = { canOperate: true, controller: HOLD[controller], ...rest };
    this.channels.view.push({ type: "holder", tab: this.viewer.key, holder });
  }

  tellHost(ended, named) {
    if (ended) this.channels.thread.push({ type: "ended", requests: [ended.id] });
    if (named) this.channels.thread.push({ type: "thread", asked: [this.asked(named)] });
    // Tet leaves out what belongs to a hidden Space. The thread itself goes on naming it.
    const waiting = this.pages.flatMap(({ waits, hidden }) =>
      waits && !hidden ? [this.asked(waits)] : [],
    );
    this.channels.list.push({ type: "listed", source: "helpers", asked: waiting });
  }

  ask(page) {
    const n = this.requests.length + 1;
    // Some are made at the very same time. Their IDs still say which one is newer.
    const minute = Math.floor(n / 2);
    const id = `R${String(n).padStart(3, "0")}`;
    const request = { id, minute, hidden: this.chance(0.5), page };
    this.requests.push(request);
    const before = page.waits;
    page.waits = request;
    this.tellHost(before, request);
  }

  end(page) {
    const { waits } = page;
    page.waits = null;
    if (waits) this.tellHost(waits, null);
  }

  /** The host reads Browser's note. */
  read(page) {
    if (page.waits && page.record.returned === page.waits.id) this.end(page);
  }

  change(page, controller, more = {}) {
    // Browser keeps only the last note, so the host has to read each one in time.
    this.read(page);
    const { generation, returned } = page.record;
    page.record = { controller, generation: generation + 1, private: false, returned, ...more };
    this.publish(page);
  }

  close() {
    if (!this.viewer) return;
    const { key } = this.viewer;
    this.channels.view = [];
    this.connection++;
    this.send({ type: "holder", tab: key, holder: null });
  }

  connect(key) {
    const page = this.pageOfTab(key);
    this.connection++;
    this.frame = null;
    const of = page?.remote ?? this.state.tabs.get(key).remote;
    this.send({ type: "viewed", tab: { environmentId, remote: of } });
    if (page) this.publish(page);
  }

  leave() {
    if (!this.viewer) return;
    const { key: tab, visit } = this.viewer;
    if (this.way?.visit === visit && this.way.key === tab) this.way = null;
    this.send({ type: "leave", tab, visit });
  }

  open(key, before) {
    // The old screen can leave before or after the new one has been chosen.
    const late = this.chance(0.5);
    if (!late) this.leave();
    before?.();
    const old = this.viewer;
    if (late && old) this.leave();
    this.close();
    const to = typeof key === "function" ? key() : key;
    this.viewer = { key: to, visit: viewOf(this.state, to).visit };
    this.connect(to);
  }

  follow(asked) {
    // The function says where the request waits, also if the card names another tab.
    const place = () => {
      const { page } = requestOf(this.state, asked.id) ?? asked;
      return tabKey(placeOf(this.state, page.remoteBrowser));
    };
    this.open(place, () => {
      // A view that is already open can take the page at once.
      this.way = { id: asked.id, used: false };
      this.send({ type: "follow", environmentId, asked });
      const { visit } = viewOf(this.state, place());
      Object.assign(this.way, { key: place(), visit });
    });
  }

  press(kind, shown = viewOf(this.state, this.viewer.key).shown) {
    const { key } = this.viewer;
    this.pressed = viewOf(this.state, key).shown;
    if (kind === "release") this.send({ type: "release", tab: key, shown });
    else this.send({ type: "take", tab: key, shown, private: this.chance(0.3) });
    this.pressed = null;
  }

  /** A newer request for the same tab is the end of the one before it. */
  replace() {
    const place = ({ page }) => tabKey(placeOf(this.state, page.remoteBrowser));
    const told = [...this.told.values()];
    for (const one of told)
      if (told.some((other) => place(other) === place(one) && isNewer(other, one)))
        this.dead.add(one.id);
  }

  /** Keeps the books about what the app was told, then lets it act. */
  send(event) {
    if (this.broken) return;
    this.trace.push(event);
    // The thread itself knows best on which tab a request waits.
    const name = (asked) => {
      this.named.push(asked);
      if (!this.own.has(asked.id)) this.told.set(asked.id, asked);
    };
    if (event.type === "thread")
      for (const asked of event.asked) {
        this.named.push(asked);
        this.own.add(asked.id);
        this.told.set(asked.id, asked);
      }
    if (event.type === "follow") name(event.asked);
    if (event.type === "ended") event.requests.forEach((id) => this.dead.add(id));
    this.replace();
    if (event.type === "listed") {
      this.listed = new Set(event.asked.map(({ id }) => id));
      event.asked.forEach(name);
      this.replace();
    }
    if (event.type === "replied" && event.result?.changed) {
      const { operation, change } = this.released ?? {};
      if (operation === event.operation && change.request) this.dead.add(change.request);
    }
    if (event.type === "holder" && event.holder) {
      if (event.holder.returned) this.dead.add(event.holder.returned);
      this.frame = event.holder.generation;
    }
    const before = this.state;
    const { state, effects } = step(before, event);
    this.state = state;
    for (const effect of effects) this.act(effect, before);
    this.check();
    // The screen follows a page to the tab that took its place.
    const { again } = this.viewer ? viewOf(this.state, this.viewer.key) : {};
    if (again && typeof again === "object") {
      const { key: from, visit } = this.viewer;
      const key = tabKey(again);
      this.viewer = { key, visit: viewOf(this.state, key).visit };
      if (this.way?.key === from) this.way = { ...this.way, key, visit: this.viewer.visit };
      this.channels.view = [];
      this.send({ type: "leave", tab: from, visit });
      this.connect(key);
    }
  }

  act(effect, before) {
    const { type, tab, operation } = effect;
    const view = viewOf(this.state, tab);
    if (type === "settle") {
      this.settling = this.connection;
      this.channels.viewer.push({ type: "settled", tab, operation, ok: this.chance(0.85) });
    } else if (type === "reveal") {
      const look = `${this.connection} ${this.frame} ${view.request?.id}`;
      if (this.frame !== view.holder.generation || this.look === look)
        this.fail("outlined", effect);
      this.look = look;
    } else if (type === "reopen") {
      this.wire.push({ ...effect, connection: 0 });
    } else if (type === "problem") {
      const release = this.released?.tab === tab ? this.released : null;
      if (release && effect.problem !== "unknown") this.failed.add(release.operation);
    } else if (type === "change") {
      const { change } = effect;
      const { request } = view;
      if (!change.take) {
        this.released = effect;
        if (this.settling !== this.connection) this.fail("answered", effect);
        const shown = viewOf(before, tab).request;
        if ((change.request ?? null) !== (shown?.id ?? null)) this.fail("named", effect);
        if (change.epoch !== viewOf(before, tab).shown.epoch) this.fail("named", effect);
        if (shown?.page.private && !viewOf(before, tab).holder.private) this.fail("named", effect);
      } else if (!effect.fence && !this.pressed) {
        const { way } = this;
        if (!way || way.used || (way.key && way.key !== tab) || way.id !== request?.id)
          this.fail("chosen", { effect, way });
        if (request?.page.private && !change.private) this.fail("chosen", effect);
      }
      this.wire.push({ ...effect, connection: this.connection });
    }
  }

  /** The newest request of a tab, unless it is over, waits elsewhere or only a list knew it. */
  newestAt(key) {
    const place = (asked) => tabKey(placeOf(this.state, asked.page.remoteBrowser));
    const [newest] = this.named
      .filter((asked) => place(asked) === key)
      .sort((a, b) => (isNewer(a, b) ? -1 : 1));
    if (!newest || this.dead.has(newest.id)) return null;
    if (!this.own.has(newest.id) && !this.listed.has(newest.id)) return null;
    return place(this.told.get(newest.id)) === key ? newest : null;
  }

  check() {
    for (const [key, { live }] of this.state.tabs) {
      const view = viewOf(this.state, key);
      if (view.request && this.dead.has(view.request.id)) this.fail("over", view.request.id);
      if (!live || !view.mine) continue;
      // Having the page counts as control for the request, unless it is just going back.
      if (view.pending !== "release" && this.way?.key === key && this.way.id === view.request?.id)
        this.way.used = true;
      const newest = this.newestAt(key);
      if (newest && view.request?.id !== newest.id) this.fail("covered", newest);
      if (view.request?.page.private && !view.holder.private) this.fail("covered", newest);
    }
    for (const [id, asked] of this.told)
      if (this.dead.has(id) && !isOver(this.state, asked)) this.fail("over", id);
    for (const { waits, record } of this.pages) {
      const asked = waits && record.returned !== waits.id && this.told.get(waits.id);
      if (asked && isOver(this.state, asked)) this.fail("kept", waits.id);
    }
  }

  /** Browser handles one message. Only messages of the same connection keep their order. */
  arrive(lossy) {
    const ready = this.wire.filter(
      (one, n) => !this.wire.slice(0, n).some(({ connection }) => connection === one.connection),
    );
    if (!ready.length) return;
    const one = this.pick(ready);
    const { type, tab, operation, change } = one;
    const page = this.pageOfTab(tab);
    if (type === "reopen") {
      this.wire.splice(this.wire.indexOf(one), 1);
      const found = this.pages.find(({ name }) => JSON.parse(tab)[4].startsWith(name));
      if (page) this.reopen(page);
      return this.send({ type: "reopened", tab, operation, remote: found.remote });
    }
    const reply = (result) => {
      if (one.lost) return;
      one.lost = true;
      this.send({ type: "replied", tab, operation, result });
    };
    // The reply can get lost although the message itself still arrives, now or much later.
    if (lossy && this.chance(0.25)) {
      reply(null);
      if (this.chance(0.5)) return;
    }
    this.wire.splice(this.wire.indexOf(one), 1);
    // During an update Browser leaves every page where it is, whatever is still on its way.
    if (lossy && this.chance(0.05)) {
      this.wire = this.wire.filter((other) => other.tab !== tab || !other.lost);
      return reply({ changed: false, kept: true });
    }
    const { record } = page ?? {};
    const fits =
      record?.generation === change.epoch && (change.take || record.controller === "you");
    if (fits && change.take) this.change(page, "you", { private: change.private });
    if (fits && !change.take) {
      if (this.failed.has(operation) || (one.lost && viewOf(this.state, tab).mine))
        this.fail("honest", one);
      if (change.request && this.accepted.has(change.request)) this.fail("counted", one);
      this.accepted.add(change.request);
      this.change(page, "agent", { returned: change.request ?? record.returned });
    }
    reply({ changed: fits });
  }

  reopen(page) {
    this.read(page);
    this.openTab(page);
    // The host moves the question along with the page.
    if (page.waits) this.tellHost(null, page.waits);
  }

  deliver() {
    const [name, channel] =
      this.pick(Object.entries(this.channels).filter(([, { length }]) => length)) ?? [];
    if (name) this.send(channel.shift());
    return !!name;
  }

  move() {
    const page = this.pick(this.pages);
    const { viewer } = this;
    const moves = [
      () => this.deliver(),
      () => this.deliver(),
      () => this.deliver(),
      () => this.arrive(true),
      () => this.arrive(true),
      () => this.ask(page),
      () => this.chance(0.3) && this.end(page),
      () => this.read(page),
      () => {
        page.hidden = !page.hidden;
        this.tellHost();
      },
      () => this.change(page, "other", { private: this.chance(0.3) }),
      () =>
        page.record.controller === "other" &&
        this.change(page, "agent", page.waits && { returned: page.waits.id }),
      () => this.told.size && this.follow(this.pick([...this.told.values()])),
      () => page.waits && this.follow(this.asked(page.waits)),
      () => this.open(tabKey(page.remote)),
      () => viewer && this.press("take"),
      () => viewer && this.press("release"),
      () => viewer && this.press("release"),
      // A press that was meant for what was on screen a moment ago.
      () => viewer && this.stale && this.press(this.pick(["take", "release"]), this.stale),
      () => viewer && (this.close(), this.connect(viewer.key)),
      () => viewer && (this.leave(), this.close(), (this.viewer = null)),
      () => this.chance(0.3) && this.reopen(page),
      () => {
        if (!viewer || this.pageOfTab(viewer.key)) return;
        const { remote: lost } = this.state.tabs.get(viewer.key) ?? {};
        const { shown } = viewOf(this.state, viewer.key);
        if (lost) this.send({ type: "reopen", tab: { environmentId, remote: lost }, shown });
      },
    ];
    if (viewer && this.chance(0.2)) this.stale = viewOf(this.state, viewer.key).shown;
    this.pick(moves)();
  }

  drain() {
    for (let n = 0; n < 500 && !this.broken; n++) {
      if (this.deliver()) continue;
      if (!this.wire.length) return;
      this.arrive(false);
    }
  }

  /** Everybody else keeps still. Is there always a way to go on? */
  finish(page) {
    this.drain();
    for (const one of this.pages) this.read(one);
    this.drain();
    const { waits } = page;
    if (waits) this.follow(this.asked(waits));
    else this.open(tabKey(page.remote));
    this.drain();
    const now = () => viewOf(this.state, this.viewer.key);
    if (!now().mine && !now().pending) this.press("take");
    this.drain();
    if (this.broken) return;
    if (!now().mine || (now().request?.id ?? null) !== (waits?.id ?? null))
      return this.fail("next", { step: "take", view: now(), waits: waits?.id });
    if (waits && this.look !== `${this.connection} ${page.record.generation} ${waits.id}`)
      return this.fail("outlined", { look: this.look, view: now() });
    // The viewer may say no. The person can always try again.
    for (let n = 0; n < 20 && now().mine; n++) {
      this.press("release");
      this.drain();
    }
    if (this.broken) return;
    if (page.record.controller !== "agent" || (waits && page.record.returned !== waits.id))
      this.fail("next", { step: "release", view: now(), record: page.record });
  }
}

/** Plays random sequences, each from its own seed, and returns the first one that breaks a rule, or null. */
export function explore({ seed = 1, runs, moves }) {
  for (let run = 0; run < runs; run++) {
    const world = new World(seed + run);
    for (let n = 0; n < moves && !world.broken; n++) world.move();
    if (!world.broken) world.finish(world.pick(world.pages));
    if (world.broken) return { seed: seed + run, says: RULES[world.broken.rule], ...world.broken };
  }
  return null;
}
