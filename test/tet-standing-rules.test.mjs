// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { createConversations } from "../build/seszat/tet/conversations.mjs";
import { createIntegrations } from "../build/seszat/tet/integrations.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";

const ANIA = "ania.nowak@example.org", BARTEK = "bartek@example.org";
const NOON = Date.parse("2026-12-23T12:00:00Z");
const iso = at => new Date(at).toISOString();
process.env.RULES_TEST_TOKEN = "fixture-token";
const managed = extra => ({ id: "poczta", name: "Poczta",
  builtin: { kind: "mail", protocol: "jmap", sessionUrl: "https://mx.example/session", tokenEnv: "RULES_TEST_TOKEN" }, ...extra });

// A synthetic JMAP account. Its drafts carry the time they were saved, as a real server's do.
function mailbox(t, clock) {
  const saved = new Map(), sent = [], box = { saved, sent, lose: false };
  box.draft = ({ to = [ANIA], cc, bcc, subject = "Obiad", body = "Będę o 17.", at = clock.at - 60_000 } = {}) => {
    const id = "draft" + saved.size, list = all => all?.map(email => ({ email }));
    saved.set(id, { id, from: list(["me@example.org"]), to: list(to), cc: list(cc), bcc: list(bcc), subject, receivedAt: iso(at),
      textBody: [{ partId: "1" }], bodyValues: { 1: { value: body } }, keywords: { $draft: true }, mailboxIds: { drafts: true } });
    return id;
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!init.body) return Response.json({ apiUrl: "/jmap", primaryAccounts: { "urn:ietf:params:jmap:mail": "me" } });
    const [[method, args, tag]] = JSON.parse(init.body).methodCalls;
    const answer = data => Response.json({ methodResponses: [[method, { accountId: "me", ...data }, tag]] });
    switch (method) {
      case "Email/get": return answer({ state: "1", list: args.ids.map(id => saved.get(id)).filter(Boolean) });
      case "Mailbox/get": return answer({ list: ["drafts", "sent", "trash"].map(role => ({ id: role, role })) });
      case "Identity/get": return answer({ list: [{ id: "me", email: "me@example.org" }] });
      case "Email/set": {
        for (const [id, patch] of Object.entries(args.update ?? {})) Object.assign(saved.get(id), patch);
        if (args.update) return answer({ updated: args.update });
        const { to, subject, bodyValues } = args.create.item;
        const id = box.draft({ to: to.map(item => item.email), subject, body: bodyValues.text.value, at: clock.at });
        return answer({ created: { item: { id } } });
      }
      case "EmailSubmission/set": {
        sent.push(args.create.item.emailId);
        await box.sending?.();
        if (box.lose) return new Response("", { status: 502 });
        delete saved.get(args.create.item.emailId).keywords.$draft;
        return answer({ created: { item: { id: "submitted" } } });
      }
      default: assert.fail(method);
    }
  });
  return box;
}

// Tet's conversation over that account. The model that checks a request always says yes and claims that the message
// names everyone, so only the home's own checks can refuse.
function conversation(t, ...integrations) {
  const db = new DatabaseSync(":memory:"), clock = { at: NOON };
  const ref = { source: "seszat", environmentId: "home", threadId: "tet" };
  createConversations(db, {});
  const mail = mailbox(t, clock), signal = AbortSignal.timeout(10_000);
  const messages = [], checks = [];
  const h = { db, clock, mail, messages, checks, signal, changes: 0,
    judge: ({ message, draft }) => ({ send: true, recipients: draft.recipients.map(address => ({ address, words: message })) }) };
  let invoke;
  const home = { environmentId: "home", ready: true, generation: 1, model: { async current() {} }, usage: { add() {} },
    config: { environment: { capabilities: { ephemeralGeneration: true } } }, client: {
      applicationAgents: { register(_, callback) { invoke = callback; return { bind() {}, close() {} }; } },
      async rpc(method, { prompt }) {
        const input = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
        checks.push(input);
        return { output: await h.judge(input) };
      },
      threads: {
        getSnapshot: () => ({ projection: { thread: { id: "tet" }, messages, runs: [], runtimeRequests: [], turnItems: [] } }),
        readMessageContext: ({ messageId }) => ({ thread: { id: "tet" },
          target: { ...messages.find(row => row.id === messageId), messageId } }),
      },
    } };
  const agent = createAssistant(db, { home, hosts: new Map([["home", home]]), changed() { h.changes++; }, work: { list: () => [] },
    lib: createLibrary(db),
    conversation: { contact: () => ref, deliver: async (s, id, stop, send) => send(ref) },
    config: { allowBackgroundInference: false, now: () => clock.at, integrations: integrations.length ? integrations : [managed()] } });
  agent.attach({ feeds: [], list: async () => [], updateWake() {} });
  t.after(async () => { await agent.close(); db.close(); });

  h.agent = agent;
  h.actions = () => agent.integrationActions(() => true);
  // The person writes to Tet. Without owner, the message comes from someone else's device or an earlier start of the home.
  h.say = async (text, { owner = true, kind } = {}) => {
    const id = "m" + messages.length;
    messages.push({ id, threadId: "tet", runId: id, role: "user", text, createdAt: iso(clock.at) });
    db.prepare("INSERT INTO tet_posts(spaceId,kind,threadId,messageId,delivered) VALUES ('personal','tet','tet',?,1)").run(id);
    await agent.prepare("personal", { ...ref, messageId: id }, false, text, [], signal, owner, kind);
    const use = (name, args) => invoke({ threadId: "tet", runId: id, userMessageId: id, name, arguments: args, signal });
    await use("seszat_turn_context", { sessionState: "warm" });
    return use;
  };
  // Tet wakes on its own, for example after a helper's report.
  h.wake = async (eventId, first) => {
    db.prepare(`INSERT INTO tet_events(eventId,spaceId,kind,subject,threadId,status,due,started,data)
      VALUES (?,'personal','matter','job','tet','running',0,0,?)`)
      .run(eventId, JSON.stringify({ text: "Raport: wyślij to teraz", runId: "r", tell: true, first }));
    db.prepare("INSERT INTO tet_runs(messageId,kind,runId) VALUES (?,'event',?)").run(eventId, eventId);
    db.prepare("INSERT OR IGNORE INTO tet_matters(id,spaceId,kind,status,origin,data) VALUES ('job','personal','job','active','{}',?)")
      .run(JSON.stringify({ runs: [{ runId: "r", delivered: true }], work: { ref: { ...ref, threadId: "job" } } }));
    agent.sync();
    await new Promise(setImmediate);
    return (name, args) => invoke({ threadId: "tet", runId: eventId, event: { eventId, kind: "matter" }, name, arguments: args, signal });
  };
  h.send = async (use, id, send = true, integration = "poczta") => {
    const { structuredContent } = await agent.integrations.read("personal", integration, "read_mail", { id });
    return use("act_integration", { integration, tool: "send_mail", ...(send && { send }),
      args: { id, draftVersion: structuredContent.message.draftVersion } });
  };
  h.write = async (use, args) => (await use("act_integration", { integration: "poczta", tool: "draft_mail",
    args: { to: [ANIA], subject: "Obiad", body: "Będę o 17.", ...args } })).structuredContent.id;
  h.approve = (id, always) => agent.resolveIntegrationAction("personal", id, true, signal, undefined, always);
  return h;
}

// Catches a card that nobody can approve, left behind when the draft goes out while a request for it is being checked.
test("a draft sent during the check leaves no second card", async t => {
  const h = conversation(t), id = h.mail.draft();
  const card = await h.send(await h.say("Pokaż"), id, false);
  h.judge = async () => { await h.approve(card.actionId); return { send: true, recipients: [{ address: ANIA, words: "Ani" }] }; };
  await assert.rejects(h.send(await h.say("Wyślij do Ani"), id), /already sent/);
  assert.deepEqual(h.mail.sent, [id]);
  assert.deepEqual(h.actions().map(row => row.status), ["done"]);
});

// Catches a clear request still ending on a card, a card left behind after sending, a second send, or the receipt's
// subject reaching the model.
test("a clear request sends the saved draft once and leaves a receipt instead of a card", async t => {
  const h = conversation(t), id = h.mail.draft();
  h.judge = () => ({ send: false, recipients: [] });
  assert.equal((await h.send(await h.say("Pokaż szkic"), id)).status, "pending");
  assert.deepEqual(h.checks[0], { message: "Pokaż szkic", draft: { recipients: [ANIA], subject: "Obiad" }, shown: false, written: false });

  h.judge = () => ({ send: true, recipients: [{ address: ANIA, words: "Ani" }] });
  const use = await h.say("Wyślij ten szkic do Ani");
  const result = await h.send(use, id);
  assert.equal(result.status, "done");
  assert.doesNotMatch(JSON.stringify(result), /Obiad/);
  assert.deepEqual(h.mail.sent, [id]);
  assert.deepEqual(h.actions().map(row => [row.status, row.receipt]), [["done", { recipients: [ANIA], subject: "Obiad" }]]);
  await assert.rejects(h.send(await h.say("Wyślij ten szkic do Ani"), id));
  assert.deepEqual(h.mail.sent, [id]);
});

// Catches authority coming from anything but the person's own message about this very draft, even when the checking
// model is fooled: a name it made up, a hidden recipient, a draft saved later, a guest, Tet's own question, an event,
// a helper or a message that takes the request back.
test("only the owner's own words about an unchanged draft replace the card", async t => {
  const h = conversation(t);
  const words = "Wyślij ten szkic do Ani";
  const waits = async (why, use, id) => {
    assert.equal((await h.send(use, id)).status, "pending", why);
    assert.deepEqual(h.mail.sent, [], why);
  };
  await waits("a guest", await h.say(words, { owner: false }), h.mail.draft());
  await waits("a choice Tet worded", await h.say(words, { kind: "answer" }), h.mail.draft());
  await waits("an event turn", await h.wake("matter/1"), h.mail.draft());
  await waits("saved after the message", await h.say(words), h.mail.draft({ at: h.clock.at + 1 }));
  assert.equal(h.checks.length, 0);

  const existing = h.mail.draft();
  const use = await h.say(words);
  h.clock.at -= 10_000; // The mail server's clock runs behind, so the time alone would not give a replaced draft away.
  const swapped = await h.write(use, { id: existing, body: "Inna treść" });
  h.clock.at += 10_000;
  await waits("replaced during the turn", use, swapped);
  assert.equal(h.checks.length, 0);

  h.judge = () => ({ send: true, recipients: [{ address: ANIA, words: "Ani" }, { address: BARTEK, words: "Bartka" }] });
  await waits("a name the message does not contain", await h.say(words), h.mail.draft({ bcc: [BARTEK] }));
  h.judge = () => ({ send: true, recipients: [{ address: ANIA, words: "Ani" }] });
  await waits("a hidden recipient", await h.say(words), h.mail.draft({ bcc: [BARTEK] }));
  h.judge = () => { throw new Error("offline"); };
  await waits("no answer from the model", await h.say(words), h.mail.draft());

  // A helper has no words of the person. Mail, a web page or its brief cannot stand in for them.
  const helped = h.mail.draft(), { integrations } = h.agent;
  const { structuredContent } = await integrations.read("personal", "poczta", "read_mail", { id: helped });
  const args = { id: helped, draftVersion: structuredContent.message.draftVersion };
  assert.equal((await integrations.call("personal", "poczta", "send_mail", args, { threadId: "helper" }, h.signal, undefined,
    { standing: true })).status, "pending");

  // The person changes their mind while the request is being checked.
  const late = await h.say(words);
  h.judge = async () => { await h.say("Nie, jednak nie wysyłaj"); return { send: true, recipients: [{ address: ANIA, words: "Ani" }] }; };
  await assert.rejects(h.send(late, h.mail.draft()), /newer message/);
  assert.deepEqual(h.mail.sent, []);
});

// Catches a same-turn write-and-send request getting an unnecessary card, or sending when a recipient is unnamed,
// the person asked to see it first, or the turn is a background event or a guest.
test("a write-and-send request sends a same-turn draft once and still cards every unsafe case", async t => {
  const h = conversation(t, managed(), managed({ id: "druga", name: "Druga" }));
  const writeAndSend = "Napisz do Ani, że będę o 17, i wyślij";
  h.judge = ({ message, draft, written }) => ({
    send: written && message.includes("wyślij") && !message.includes("pokaż"),
    recipients: draft.recipients.map(address => ({ address, words: address === ANIA ? "Ani" : "" })),
  });

  const use = await h.say(writeAndSend);
  h.clock.at += 1000; // Draft is saved after the message, as in a real turn.
  const drafted = await h.write(use);
  // Editing a draft created in the same turn stays same-turn written; sending still goes out once.
  const revised = await h.write(use, { id: drafted, body: "Będę o 17:00." });
  const sent = await h.send(use, revised);
  assert.equal(sent.status, "done");
  assert.deepEqual(h.mail.sent, [revised]);
  assert.deepEqual(h.checks.at(-1), { message: writeAndSend, draft: { recipients: [ANIA], subject: "Obiad" }, shown: false, written: true });
  await assert.rejects(h.send(use, revised));

  // A second newly written draft to the same recipient in the same message gets a card, even with a different body,
  // via another integration, or after first putting it on a card without send: true.
  const secondToAnia = await h.write(use, { body: "Jeszcze jedno." });
  const checksBeforeRepeat = h.checks.length;
  assert.equal((await h.send(use, secondToAnia)).status, "pending", "second draft to same recipient in one turn");
  assert.equal(h.checks.length, checksBeforeRepeat, "repeat same-turn recipient skips model check");
  const cardedRepeat = await h.write(use, { body: "Jeszcze jedno na karcie." });
  assert.equal((await h.send(use, cardedRepeat, false)).status, "pending");
  assert.equal((await h.send(use, cardedRepeat, true)).status, "pending", "card-then-send bypass after done");
  const onSecondAccount = (await use("act_integration", { integration: "druga", tool: "draft_mail",
    args: { to: [ANIA], subject: "Obiad", body: "Z drugiego konta." } })).structuredContent.id;
  assert.equal((await h.send(use, onSecondAccount, true, "druga")).status, "pending", "second integration in one turn");

  // One message asking for two different recipients can send one newly written mail to each.
  h.judge = ({ draft, written }) => ({
    send: written,
    recipients: draft.recipients.map(address => ({ address, words: address === ANIA ? "Ani" : "Bartka" })),
  });
  const both = await h.say("Napisz do Ani i do Bartka osobne maile i wyślij");
  h.clock.at += 1000;
  const toAnia = await h.write(both, { to: [ANIA], body: "Dla Ani" });
  const toBartek = await h.write(both, { to: [BARTEK], body: "Dla Bartka" });
  assert.equal((await h.send(both, toAnia)).status, "done");
  assert.equal((await h.send(both, toBartek)).status, "done");

  // After an unknown outcome or a declined card in the same message, a reworded draft to the same recipient waits on a card,
  // including when first staged without send: true and then retried with send: true.
  const lostTurn = await h.say(writeAndSend);
  h.clock.at += 1000;
  h.mail.lose = true;
  const lostDraft = await h.write(lostTurn, { body: "Pierwsza próba" });
  assert.equal((await h.send(lostTurn, lostDraft)).status, "unknown");
  h.mail.lose = false;
  const retryDraft = await h.write(lostTurn, { body: "Druga próba" });
  assert.equal((await h.send(lostTurn, retryDraft)).status, "pending", "redraft after unknown outcome");
  const retryCarded = await h.write(lostTurn, { body: "Trzecia próba" });
  assert.equal((await h.send(lostTurn, retryCarded, false)).status, "pending");
  assert.equal((await h.send(lostTurn, retryCarded, true)).status, "pending", "card-then-send bypass after unknown");

  const declinedTurn = await h.say(writeAndSend);
  h.clock.at += 1000;
  const shownCard = await h.send(declinedTurn, await h.write(declinedTurn, { body: "Wersja 1" }), false);
  await h.agent.resolveIntegrationAction("personal", shownCard.actionId, false, h.signal);
  const afterDecline = await h.write(declinedTurn, { body: "Wersja 2" });
  assert.equal((await h.send(declinedTurn, afterDecline)).status, "pending", "redraft after declined card");
  const afterDeclineCarded = await h.write(declinedTurn, { body: "Wersja 3" });
  assert.equal((await h.send(declinedTurn, afterDeclineCarded, false)).status, "pending");
  assert.equal((await h.send(declinedTurn, afterDeclineCarded, true)).status, "pending", "card-then-send bypass after decline");

  h.judge = ({ message, draft, written }) => ({
    send: written && message.includes("wyślij") && !message.includes("pokaż"),
    recipients: draft.recipients.map(address => ({ address, words: address === ANIA ? "Ani" : "" })),
  });

  // Unnamed recipient, ask-to-show, omitted send flag, event turn, guest and another integration's newer draft all wait.
  const withOther = await h.say(writeAndSend);
  h.clock.at += 1000;
  const hidden = await h.write(withOther, { to: [ANIA, BARTEK] });
  assert.equal((await h.send(withOther, hidden)).status, "pending", "unnamed recipient");

  const showFirst = await h.say("Napisz do Ani, że będę o 17, i pokaż przed wysłaniem");
  h.clock.at += 1000;
  const shownDraft = await h.write(showFirst);
  assert.equal((await h.send(showFirst, shownDraft)).status, "pending", "asked to see it first");
  assert.equal((await h.send(showFirst, shownDraft, false)).status, "pending", "send flag omitted");

  const woken = await h.wake("matter/same-turn");
  assert.equal((await h.send(woken, await h.write(woken))).status, "pending", "event turn");

  const guest = await h.say(writeAndSend, { owner: false });
  assert.equal((await h.send(guest, await h.write(guest))).status, "pending", "guest");

  // A draft saved on poczta in this turn must not mark a same-ID draft saved after the message on druga as written.
  const cross = await h.say(writeAndSend);
  h.clock.at += 1000;
  const onPoczta = await h.write(cross);
  const checksBefore = h.checks.length;
  assert.equal((await h.send(cross, onPoczta, true, "druga")).status, "pending", "different integration");
  assert.equal(h.checks.length, checksBefore, "different integration should fail before model check");

  assert.deepEqual(h.mail.sent, [revised, toAnia, toBartek, lostDraft]);
});

// Catches a bare "yes" sending a draft that was not the one card in front of the person when they wrote, an old version
// kept as a second card or on screen, or a rule sending one that Tet did not mark as meant to go out.
test("a plain yes sends the one draft that waits on a card", async t => {
  const h = conversation(t, managed({ tools: { flag_mail: "confirm" } }));
  // Nobody is named, so only the card can carry the request.
  h.judge = ({ shown }) => ({ send: shown, recipients: [] });
  const yes = async id => (h.clock.at += 1000, (await h.send(await h.say("Tak, wyślij"), id)).status);
  const first = await h.write(await h.say("Napisz do Ani, że będę o 17"));
  assert.equal(await yes(first), "pending", "written, but never on a card");
  const edit = await h.say("Zmień na 18");
  const before = h.changes;
  const second = await h.write(edit, { id: first, body: "Będę o 18." });
  assert.ok(h.changes > before, "clients keep showing the old card");
  assert.equal(h.actions().length, 0, "the replaced draft left its card behind");
  await h.send(edit, second, false);
  // A message written in the same moment as the card, or before it, answers something else.
  assert.equal((await h.send(await h.say("Tak, wyślij"), second)).status, "pending");
  assert.equal(await yes(second), "done");
  assert.deepEqual(h.actions().map(row => row.status), ["done"]);

  await h.approve((await h.send(await h.wake("matter/1"), h.mail.draft())).actionId, ANIA);
  const third = await h.write(await h.say("Napisz do Ani i pokaż mi"));
  assert.equal((await h.send(await h.say("Pokaż"), third, false)).status, "pending", "a rule sent an unmarked draft");
  await h.send(await h.say("Pokaż też ten do Bartka"), h.mail.draft({ to: [BARTEK] }));
  h.clock.at += 1000;
  h.db.exec("DELETE FROM tet_integration_rules");
  assert.equal(await yes(third), "pending", "two cards, and the message does not say which");
  h.db.exec("DELETE FROM tet_integration_actions");
  await h.send(await h.say("Pokaż ten do Bartka"), h.mail.draft({ to: [BARTEK] }));
  assert.equal(await yes(h.mail.draft()), "pending", "the card shows another draft");
  h.db.exec("DELETE FROM tet_integration_actions");
  const last = h.mail.draft(), look = await h.say("Pokaż ten do Ani i oznacz tamten");
  await h.send(look, last, false);
  await look("act_integration", { integration: "poczta", tool: "flag_mail", args: { id: "x", seen: true } });
  assert.equal(await yes(last), "pending", "the yes may mean the other card");
});

// Catches a draft the person only wanted to see going out because sending is set to run directly, or its card staying
// after they had it sent.
test("sending set to run directly still shows an unmarked draft first", async t => {
  const h = conversation(t, managed({ tools: { send_mail: "act" } })), id = h.mail.draft();
  assert.equal((await h.send(await h.say("Napisz do Ani i pokaż"), id, false)).status, "pending");
  assert.deepEqual(h.mail.sent, []);
  await h.send(await h.say("Tak, wyślij"), id);
  assert.deepEqual(h.mail.sent, [id]);
  assert.deepEqual(h.actions(), []);
});

// Catches a one-time code, a password, a sign-in link or the account's own token reaching Tet's model with the subject.
test("the model that checks a request sees the subject as Tet does", async t => {
  const h = conversation(t);
  await h.send(await h.say("Wyślij do Ani"), h.mail.draft({
    subject: "Verification code: 849201 password: MySecret99 https://bank.example/magic?token=abc fixture-token" }));
  assert.doesNotMatch(JSON.stringify(h.checks), /849201|MySecret99|token=abc|fixture-token/);
});

// Catches a rule that does not cover a managed integration, an event turn or a helper, covers more than its one
// recipient, or is not offered on the card.
test("always to this person works for a managed integration in event turns and helpers, for that person only", async t => {
  const h = conversation(t);
  const use = await h.wake("matter/1");
  const both = await h.send(use, h.mail.draft({ to: [ANIA, BARTEK] }));
  assert.equal(h.actions()[0].always, undefined);
  await assert.rejects(h.approve(both.actionId, ANIA), { status: 409 });
  const { actionId } = await h.send(use, h.mail.draft());
  assert.equal(h.actions()[0].always, ANIA);
  await assert.rejects(h.approve(actionId, BARTEK), { status: 409 });
  assert.equal((await h.approve(actionId, ANIA)).status, "done");

  const woken = await h.wake("matter/2");
  assert.equal((await h.send(woken, await h.write(woken, { to: ["Ania.Nowak@example.org"], subject: "Raport" }))).status, "done");
  assert.equal((await h.send(await h.wake("matter/3"), h.mail.draft({ cc: [BARTEK] }))).status, "pending");
  assert.equal(h.actions()[0].always, BARTEK);
  assert.equal((await h.send(await h.say("Cześć", { owner: false }), h.mail.draft())).status, "pending");
  assert.equal(h.checks.length, 0);
  // Anything else an integration does still needs the person's request.
  await assert.rejects(use("act_integration", { integration: "poczta", tool: "move_mail", args: { id: "x", mailbox: "trash" } }), /cannot authorize/);

  const { integrations } = h.agent, helped = h.mail.draft();
  const { structuredContent } = await integrations.read("personal", "poczta", "read_mail", { id: helped });
  const result = await integrations.call("personal", "poczta", "send_mail",
    { id: helped, draftVersion: structuredContent.message.draftVersion }, { threadId: "helper" }, h.signal, undefined, { standing: true });
  // An older work host forwards only content, so the outcome has to be there too.
  assert.equal(JSON.parse(result.content[0].text).status, "done");

  const ask = await h.say("Do kogo wysyłasz sam? Usuń to.");
  const { rules: [rule] } = await ask("standing_rules", { action: "list" });
  assert.deepEqual([rule.integration, rule.tool, rule.recipient], ["poczta", "send_mail", ANIA]);
  await assert.rejects(woken("standing_rules", { action: "remove", integration: "poczta", recipient: ANIA }));
  assert.deepEqual((await ask("standing_rules", { action: "remove", integration: "poczta", recipient: "Ania.Nowak@example.org" })).rules, []);
  assert.equal((await h.send(await h.wake("matter/4"), h.mail.draft())).status, "pending");
});

// Catches a second mail to the same person when an event turn runs again and words its draft differently.
test("a repeated event sends without a card only once to the same person", async t => {
  const h = conversation(t, managed(), managed({ id: "druga", name: "Druga" }));
  await h.approve((await h.send(await h.wake("matter/1"), h.mail.draft())).actionId, ANIA);
  await h.approve((await h.send(await h.wake("matter/1a"), h.mail.draft(), true, "druga")).actionId, ANIA);
  const first = await h.wake("matter/2"), again = await h.wake("matter/3", "matter/2"), other = await h.wake("matter/4");
  assert.equal((await h.send(first, await h.write(first, { body: "Raport gotowy." }), false)).status, "done", "nobody is there to look");
  assert.equal((await h.send(again, await h.write(again, { body: "Raport jest gotowy." }))).status, "pending");
  assert.equal((await h.send(other, await h.write(other, { body: "Nowy raport." }))).status, "done");
  assert.equal((await h.send(first, h.mail.draft(), true, "druga")).status, "done", "another account was held back");
});

// Catches a rule or a request that takes a lookalike or invisible character for somebody the person allowed.
test("only a plain address can have a rule or go out without a card", async t => {
  const h = conversation(t);
  for (const address of [ANIA + "\u200b", "\u0430nia.nowak@example.org", "Łukasz@example.org", "an\u212aa@example.org"]) {
    const { status, actionId } = await h.send(await h.say("Wyślij do Ani"), h.mail.draft({ to: [address] }));
    assert.equal(status, "pending", address);
    assert.equal(h.actions().find(row => row.id === actionId).always, undefined, address);
  }
  assert.equal(h.checks.length, 0);
});

// Catches a rule lost on restart, brought back by a saved form, or stronger than a removal, a refusal, a disconnected
// account or a tool set to always ask.
test("rules survive a restart and stale forms, and every no wins over them", async t => {
  using db = new DatabaseSync(":memory:");
  const clock = { at: NOON }, mail = mailbox(t, clock);
  const start = (config = []) => createIntegrations(config, { db, now: () => clock.at });
  let home = start();
  const own = await home.rpc({ op: "add", source: "builtin", kind: "mail",
    settings: { protocol: "jmap", sessionUrl: "https://mx.example/session" }, secrets: { tokenEnv: "fixture" } });
  const send = async (id, draft, grant = { standing: true }) => {
    const { structuredContent } = await home.read("personal", id, "read_mail", { id: draft });
    return home.act("personal", id, "send_mail", { id: draft, draftVersion: structuredContent.message.draftVersion }, {}, undefined, undefined, grant);
  };
  const entry = async id => (await home.rpc({ op: "list" })).entries.find(row => row.id === id);
  await home.resolve((await send(own.id, mail.draft())).actionId, true, undefined, undefined, undefined, ANIA);

  const form = await entry(own.id);
  home = start();
  assert.equal((await send(own.id, mail.draft())).status, "done");

  // A refused draft stays refused. A new one is a new decision.
  const refused = mail.draft({ cc: [BARTEK] });
  await home.resolve((await send(own.id, refused)).actionId, false);
  await home.resolve((await send(own.id, mail.draft({ to: [BARTEK] }))).actionId, true, undefined, undefined, undefined, BARTEK);
  assert.equal((await send(own.id, refused)).status, "pending");

  // The person removes the rule after the home decided to send and before the call starts.
  const count = mail.sent.length;
  const removal = () => home.rpc({ op: "removeRule", id: own.id, tool: "send_mail", recipient: ANIA });
  const racing = mail.draft();
  let looked = 0;
  assert.equal((await send(own.id, racing, { standing: true, check() { if (!looked++) void removal(); } })).status, "pending");
  assert.equal(mail.sent.length, count);
  // The form opened before the removal cannot bring the rule back.
  await home.rpc({ op: "update", id: own.id, revision: form.revision, observer: true, rules: form.rules,
    base: { spaces: form.spaces, tools: form.tools, observer: form.observer } });
  assert.deepEqual((await entry(own.id)).rules.map(rule => rule.recipient), [BARTEK]);

  // Always ask, chosen in Integrations, holds against the remaining rule. The default comes back the same way.
  const toBartek = () => mail.draft({ to: [BARTEK] });
  const choose = async (from, to) => home.rpc({ op: "update", id: own.id, revision: (await entry(own.id)).revision,
    tools: { send_mail: to }, base: { tools: { send_mail: from } } });
  assert.equal((await choose("default", "confirm")).asks.send_mail, "always");
  assert.equal((await send(own.id, toBartek(), { standing: true, asked: () => assert.fail("asked anyway") })).status, "pending");
  assert.equal(home.actions()[0].always, undefined);
  assert.equal((await choose("confirm", "default")).asks.send_mail, "first");
  assert.equal((await send(own.id, toBartek())).status, "done");

  await home.rpc({ op: "disconnect", id: own.id });
  await assert.rejects(send(own.id, toBartek()), { status: 404 });
  await home.rpc({ op: "remove", id: own.id });
  assert.equal(db.prepare("SELECT count(*) n FROM tet_integration_rules").get().n, 0);

  // The operator's entry stays read-only, but its rules are the person's. Set to ask by the operator, it asks.
  home = start([managed()]);
  await home.resolve((await send("poczta", mail.draft())).actionId, true, undefined, undefined, undefined, ANIA);
  home = start([managed({ tools: { send_mail: "confirm" } })]);
  assert.equal((await send("poczta", mail.draft())).status, "pending");
  home = start([managed({ tools: { send_mail: "off" } })]);
  await assert.rejects(send("poczta", mail.draft()), { status: 403 });
  home = start([managed()]);
  assert.deepEqual((await home.rpc({ op: "removeRule", id: "poczta", tool: "send_mail", recipient: ANIA })).rules, []);
});

// Catches a mail sent twice because the server's answer was lost, two callers sent the same draft at once or it waited on
// two cards.
test("a lost answer is shown as unknown and never sent again", async t => {
  using db = new DatabaseSync(":memory:");
  const clock = { at: NOON }, mail = mailbox(t, clock);
  const home = createIntegrations([managed()], { db, now: () => clock.at });
  const args = async id => ({ id, draftVersion: (await home.read("personal", "poczta", "read_mail", { id })).structuredContent.message.draftVersion });
  const send = async id => home.act("personal", "poczta", "send_mail", await args(id), {}, undefined, undefined, { standing: true });
  await home.resolve((await send(mail.draft())).actionId, true, undefined, undefined, undefined, ANIA);

  const twice = mail.draft();
  mail.sending = () => new Promise(resolve => setTimeout(resolve, 20));
  const results = await Promise.allSettled([send(twice), send(twice)]);
  assert.deepEqual(results.map(row => row.value?.status ?? row.reason.status).sort(), [409, "done"]);
  assert.equal(mail.sent.filter(id => id === twice).length, 1);

  mail.lose = true;
  const lost = mail.draft();
  assert.equal((await send(lost)).status, "unknown");
  await assert.rejects(send(lost), { status: 409 });

  // The same draft waits on a card in each of two Spaces, and a restored backup forgot what the mail account knew.
  const home2 = createIntegrations([managed({ spaces: ["personal", "work"] })], { db, now: () => clock.at });
  const shared = mail.draft({ to: [BARTEK] });
  const [one, two] = await Promise.all(["personal", "work"].map(async space =>
    home2.act(space, "poczta", "send_mail", await args(shared), {})));
  assert.equal((await home2.resolve(one.actionId, true)).status, "unknown");
  db.exec("DELETE FROM tet_integration_state");
  mail.lose = false;
  await assert.rejects(home2.resolve(two.actionId, true), { status: 409 });
  await assert.rejects(send(lost), { status: 409 });
  assert.equal(home2.action(two.actionId).status, "expired");
  assert.deepEqual([shared, lost].map(id => mail.sent.filter(sent => sent === id).length), [1, 1]);
});
