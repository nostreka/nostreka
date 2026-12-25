// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Connect } from "../build/seszat/overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { createAssistant } from "../build/seszat/tet/assistant.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { sourceThread } from "../build/seszat/tet/lineage.mjs";
import { createMemory } from "../build/seszat/tet/memory.mjs";
import { createPeople } from "../build/seszat/tet/people.mjs";

const id = () => randomBytes(32).toString("base64url");
async function device() {
  const key = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const encode = async (type, key) => Buffer.from(await crypto.subtle.exportKey(type, key)).toString("base64url");
  return Connect.restore({ origin: "https://connect.invalid", access: id(),
    publicKey: await encode("raw", key.publicKey), privateKey: await encode("pkcs8", key.privateKey) });
}

// Two homes whose owners approved each other. Everything they send meets in an in-memory relay.
async function contacts(t) {
  const frames = [];
  let waiting;
  t.mock.property(globalThis, "WebSocket", class {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 1;
    constructor() { queueMicrotask(() => { if (this.readyState === 1) this.onopen(); }); }
    close() { this.readyState = 3; if (waiting === this) waiting = null; }
    send(data) {
      frames.push(Buffer.from(data));
      if (typeof data === "string") {
        this.hello = JSON.parse(data);
        if (!waiting) { waiting = this; return; }
        this.other = waiting;
        waiting = null;
        this.other.other = this;
        this.onmessage({ data: this.other.hello.nonce });
        this.other.onmessage({ data: this.hello.nonce });
      } else void this.other.onmessage({ data: Uint8Array.from(data).buffer });
    }
  });
  const a = await device(), b = await device(), manager = await device();
  const left = id(), right = id();
  async function home(client, peer, local, other, name, open) {
    const grant = { home: client.id, peer: peer.id, id: local, other, publicKey: peer.credentials().publicKey,
      issuer: manager.id, sender: manager.credentials().publicKey,
      box: await manager.wrap({ id: client.id, publicKey: client.credentials().publicKey },
        `person/${local}/${client.id}/${peer.id}`, { name, token: id() }) };
    await assert.rejects(client.people({ people: [{ ...grant, peer: manager.id, publicKey: grant.sender }] }, manager.id));
    client.status = async () => ({ people: [grant] });
    const permissions = await client.people(await client.status(), manager.id);
    const db = new DatabaseSync(":memory:");
    const events = [];
    let person;
    t.after(async () => { await person?.close(); db.close(); });
    return { events, get app() { return person; }, async start() {
      await person?.close();
      person = open ? await open(events) : createPeople(db, {
        home: { ready: true, model: { async current() {} }, usage: { add() {} }, config: { environment: { capabilities: { ephemeralGeneration: true } } },
          client: { rpc: async (method, { prompt }) => {
            assert.equal(method, "server.runEphemeral");
            assert.ok(prompt.includes("local context") && !prompt.includes("secret citation"));
            return { output: { needsOwner: prompt.includes("Book it"), answer: "At noon" } };
          } } },
        deliver: async (space, id, text) => events.push({ space, id, text }),
        memory: { ask(space) {
          assert.equal(space, "personal");
          return { answer: "local context", citations: ["secret citation"] };
        } },
        conversation: { contact: () => ({ threadId: "original" }) }, guidance: () => [], localTime: new Intl.DateTimeFormat(),
        mixedHistory: () => ({}),
      });
      person.sync(permissions, client, () => true);
    }, async send(args, space = "personal") {
      const target = person.target(space, { ...args, person: name });
      await target.check();
      return target.commit("original", randomUUID());
    } };
  }
  const next = async list => { for (let i = 0; i < 100 && !list.length; i++) await delay(10); return list.shift(); };
  return { a, frames, next, sender: await home(a, b, left, right, "Bob"),
    receiver: open => home(b, a, right, left, "Alice", open) };
}

// A restarted sender must recover the same question without exposing history or letting a peer act for the owner.
test("person questions survive offline delivery and actions wait for a local reply", { timeout: 5000 }, async t => {
  const { a, frames, next, sender, ...pair } = await contacts(t);
  const receiver = await pair.receiver();
  await sender.start();
  const question = await sender.send({ question: "When?" }, "work");
  await sender.start();
  await receiver.start();
  // Offline retries and automatic answers must each show the actual packet text exactly once.
  assert.deepEqual(await next(sender.events), { space: "work", id: "sent-ask:1", text: "Bob\nWhen?" });
  assert.equal((await next(receiver.events)).text, "Alice\nAt noon");
  const answer = await next(sender.events);
  assert.equal(answer.space, "work");
  assert.equal(answer.text, `Bob · ${question.messageId}\nAt noon`);
  assert.equal(sender.app.request("work", "original", question.messageId).answer, "At noon");
  assert.throws(() => sender.app.request("personal", "original", question.messageId), { status: 404 });
  const { messageId } = await sender.send({ question: "Book it" });
  assert.ok((await next(receiver.events)).text.includes(messageId));
  assert.equal((await next(sender.events)).text, "Bob\nBook it");
  await receiver.send({ messageId, answer: "Declined" });
  assert.equal((await next(sender.events)).text, `Bob · ${messageId}\nDeclined`);
  assert.equal((await next(receiver.events)).text, "Alice\nDeclined");
  assert.doesNotMatch(Buffer.concat(frames).toString(), /When\?|At noon|Declined|secret citation/);
  a.status = async () => ({ people: [] });
  await assert.rejects(sender.send({ question: "Again?" }), { status: 403 });
});

// Catches a contact who learns about a hidden Space through Tet's one conversation, its restored copy or a thread there,
// or who gets history, an action or the owner's exception instead of an answer.
test("a contact is answered only from what Personal can see", { timeout: 10_000 }, async t => {
  const { next, sender, ...pair } = await contacts(t);
  const environmentId = "home", createdAt = new Date().toISOString(), prompts = [];
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tet_posts(spaceId, kind, threadId, messageId, delivered)");
  let lib, project, hidden;
  const rows = { tet: [], "project-talk": ["Project deposit is 200"], "hidden-talk": ["Secret deposit is 900"] };
  const messages = new Map();
  const say = (threadId, text, runId = randomUUID()) => {
    const list = messages.get(threadId) ?? messages.set(threadId, []).get(threadId);
    for (const [role, body] of [["user", text], ["assistant", "Noted: " + text]])
      list.push({ threadId, messageId: runId + "-" + role, turnItemId: runId, runId, role, text: body, createdAt });
    return runId + "-user";
  };
  const home = { environmentId, ready: true, name: "Home", generation: 1, model: { async current() {} }, usage: { add() {} },
    config: { environment: { capabilities: { scopedThreadSearch: true, ephemeralGeneration: true } } },
    client: {
      applicationAgents: { register: async () => ({ async bind() {}, close() {}, async notify(_, { text }) { events.push({ text }); } }) },
      // This model repeats everything it is given, so whatever reaches it reaches the contact.
      async rpc(_, { prompt, outputSchema }) {
        prompts.push(prompt);
        const input = JSON.parse(prompt.slice(prompt.indexOf("\n{") + 1));
        if (outputSchema.properties.queries) return { output: { queries: ["deposit"] } };
        if (outputSchema.properties.citations) return { output: { answer: input.evidence.map(row => row.text).join("; "),
          citations: input.evidence.map(row => row.id) } };
        return { output: { needsOwner: input.question.startsWith("Pay"), answer: input.answer || "I don't know" } };
      },
      threads: {
        list: async () => Object.keys(rows).map(id => ({ id, title: id, updatedAt: createdAt })),
        search: async ({ query, threadIds }) => ({ matches: threadIds.flatMap(id => messages.get(id) ?? [])
          .filter(row => row.text.toLowerCase().includes(query.toLowerCase())).map(row => ({ ...row, source: row.role, snippet: row.text })) }),
        async readMessageContext({ threadId, messageId }) {
          const list = messages.get(threadId), at = list.findIndex(row => row.messageId === messageId);
          return { thread: { id: threadId, title: threadId }, target: list[at], before: list.slice(Math.max(0, at - 3), at), after: list.slice(at + 1, at + 4) };
        },
      },
    } };
  let events;
  const contact = { source: "seszat", environmentId, threadId: "tet" };
  const hosts = new Map([[environmentId, home]]);
  lib = createLibrary(db, ref => sourceThread(hosts, ref));
  project = lib.createSpace({ name: "Project" }).id;
  hidden = lib.createSpace({ name: "Hidden", visibleToOthers: false }).id;
  lib.assign(contact, "personal");
  lib.assign({ ...contact, threadId: "project-talk" }, project);
  lib.assign({ ...contact, threadId: "hidden-talk" }, hidden);
  for (const [threadId, texts] of Object.entries(rows)) for (const text of texts) say(threadId, text);
  for (const [spaceId, text] of [["personal", "Rent deposit is 100"], [hidden, "Secret deposit for Tet is 901"], [project, "Tool deposit is 300"]])
    db.prepare("INSERT INTO tet_posts VALUES (?, 'tet', 'tet', ?, 1)").run(spaceId, say("tet", text));
  const signed = (id, text, spaceId) => ({ id, role: "user", author: "You", text, createdAt,
    post: { spaceId, length: text.length, digest: createHash("sha256").update(JSON.stringify(text)).digest("hex") } });
  lib.importConversation({ source: "backup", environmentId: "old", threadId: "tet", title: "Tet", messages: [
    signed("one", "Secret deposit before the move is 902", hidden), signed("two", "Garage deposit is 400", "personal")] });
  const receiver = await pair.receiver(async list => {
    events = list;
    const agent = createAssistant(db, { home, hosts, lib, memory: createMemory({ lib, hosts, home }), config: {}, changed() {},
      work: { list: () => [] }, conversation: { contact: () => contact, deliver: (s, id, signal, run) => run(contact) } });
    agent.attach({ feeds: [], list: async () => [], updateWake: async () => createdAt });
    t.after(async () => { await agent.close(); db.close(); });
    return agent.people;
  });
  await sender.start();
  await receiver.start();
  const ask = async question => {
    await sender.send({ question });
    assert.equal((await next(sender.events)).text, "Bob\n" + question);
    return (await next(sender.events)).text;
  };
  const answer = await ask("Which deposit is due, also in the Secret one?");
  for (const known of ["Rent deposit is 100", "Tool deposit is 300", "Project deposit is 200", "Garage deposit is 400"]) assert.ok(answer.includes(known), known);
  assert.doesNotMatch(prompts.join("\n"), /90[012]/);
  // The reply holds only the answer. Nothing in it opens or names the thread it came from.
  assert.doesNotMatch(prompts.at(-1) + answer, /project-talk|messageId|citations/);
  assert.equal((await next(events)).text, "Alice\n" + answer.split("\n").slice(1).join("\n"));

  lib.updateSpace("personal", { seesOthers: false });
  assert.doesNotMatch(await ask("Which deposit is due now?"), /Project|Tool|90[012]/);
  await next(events);

  // A request to act stops at the owner. The contact hears nothing until the owner replies.
  const { messageId } = await sender.send({ question: "Pay the deposit" });
  assert.equal((await next(sender.events)).text, "Bob\nPay the deposit");
  assert.match((await next(events)).text, new RegExp(messageId + "\nPay the deposit"));
  await delay(50);
  assert.deepEqual(sender.events, []);
  assert.equal(sender.app.request("personal", "original", messageId).answer, null);
});
