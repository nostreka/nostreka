// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Connect } from "../build/seszat/overlay/src/zen/urlbar/NostrekaConnect.sys.mjs";
import { createPeople } from "../build/seszat/tet/people.mjs";

const id = () => randomBytes(32).toString("base64url");
async function device() {
  const key = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const encode = async (type, key) => Buffer.from(await crypto.subtle.exportKey(type, key)).toString("base64url");
  return Connect.restore({ origin: "https://connect.invalid", access: id(),
    publicKey: await encode("raw", key.publicKey), privateKey: await encode("pkcs8", key.privateKey) });
}

// A restarted sender must recover the same question without exposing history or letting a peer act for the owner.
test("person questions survive offline delivery and actions wait for a local reply", { timeout: 5000 }, async t => {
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
  async function home(client, peer, local, other, name) {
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
      person = createPeople(db, {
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
      });
      person.sync(permissions, client, () => true);
    }, async send(args, space = "personal") {
      const target = person.target(space, { ...args, person: name });
      await target.check();
      return target.commit("original", randomUUID());
    } };
  }
  const sender = await home(a, b, left, right, "Bob");
  const receiver = await home(b, a, right, left, "Alice");
  await sender.start();
  const question = await sender.send({ question: "When?" }, "work");
  await sender.start();
  await receiver.start();
  const next = async list => { for (let i = 0; i < 100 && !list.length; i++) await delay(10); return list.shift(); };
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
