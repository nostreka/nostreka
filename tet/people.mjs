// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import { personLink } from "../connect/person.mjs";
import { fail, granted } from "../shared/seszat.mjs";
import { temporary, text } from "./skills.mjs";

const packet = z.strictObject({ type: z.enum(["ask", "answer"]), messageId: z.uuid(), text });
const reply = z.strictObject({ needsOwner: z.boolean(), answer: text });

export function createPeople(db, { home, memory, conversation, deliver, guidance, localTime, mixedHistory }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_people (
    pair TEXT, incoming INTEGER, messageId TEXT, space TEXT, thread TEXT, question TEXT,
    answer TEXT, ownerPrompt TEXT, notified INTEGER DEFAULT 0,
    PRIMARY KEY(pair,incoming,messageId));
    CREATE TABLE IF NOT EXISTS tet_people_sent (
      pair TEXT, incoming INTEGER, messageId TEXT, person TEXT, posted INTEGER DEFAULT 0,
      PRIMARY KEY(pair,incoming,messageId))`);
  const sql = db.createTagStore();
  const contacts = new Map();
  const tasks = new Set();
  const current = c => !!c && contacts.get(c.pair) === c && c.authorized() && granted(home);
  const active = () => [...contacts.values()].filter(current);
  const original = row => row.incoming || conversation.contact()?.threadId === row.thread;
  async function send(c, row) {
    const { messageId } = row;
    const incoming = row.incoming ? 1 : 0;
    const outgoing = { type: incoming ? "answer" : "ask", messageId, text: incoming ? row.answer : row.question };
    if (!await c.link.send(outgoing) || !current(c)) return;
    // An offline question can be retransmitted. Post the exact relay payload once.
    sql.run`INSERT OR IGNORE INTO tet_people_sent(pair,incoming,messageId,person)
      VALUES (${c.pair},${incoming},${messageId},${c.name})`;
    drain(c);
  }

  async function handle(c, row) {
    const { messageId, incoming, space } = row;
    const { signal } = c.stop;
    const live = () => current(c) && original(row);
    if (row.person) {
      const type = incoming ? "answer" : "ask";
      const text = incoming ? row.answer : row.question;
      await deliver(space, `sent-${type}:${row.rowid}`, `${row.person}\n${text}`, signal, live);
      sql.run`UPDATE tet_people_sent SET posted=1 WHERE pair=${c.pair} AND incoming=${incoming} AND messageId=${messageId}`;
      return;
    }
    if (incoming && !row.ownerPrompt) {
      // Only a tool-free answer can leave Personal. Never return the retrieval
      // object, transcripts, citations, model errors or an executable command.
      const { answer, gaps } = await memory.ask("personal", row.question, { signal, ...mixedHistory("personal") });
      if (!live()) return;
      const decision = await temporary(home, "people", `You are Tet answering another person’s Tet from your owner’s Personal context.
Answer the question directly in its language. Say when you do not know. Never disclose secrets, transcripts,
history listings or source references. Decline an intrusive question or consult your owner if necessary.
For any requested action on your owner’s side, set needsOwner to true. When needsOwner is true, use answer
to ask your owner what they authorize and what to reply, in their language. Only your owner will see that prompt.
Never perform, promise or confirm an action.`, { person: c.name, question: row.question, answer, gaps,
        localTime: localTime.format(Date.now()), instructions: guidance() }, reply, signal);
      if (!live()) return;
      if (!decision.needsOwner) {
        row.answer = decision.answer;
        sql.run`UPDATE tet_people SET answer=${row.answer} WHERE rowid=${row.rowid}`;
        return send(c, row);
      }
      row.ownerPrompt = decision.answer;
      sql.run`UPDATE tet_people SET ownerPrompt=${row.ownerPrompt} WHERE rowid=${row.rowid}`;
    }
    const notice = `${c.name} · ${messageId}\n` + (incoming ?
      `${row.question}\n\n${row.ownerPrompt}` : row.answer);
    await deliver(space, `person:${row.rowid}`, notice, signal, live);
    if (live()) sql.run`UPDATE tet_people SET notified=1 WHERE rowid=${row.rowid}`;
  }

  // One worker per contact. A restart or failed delivery resumes from SQLite.
  function drain(c) {
    if (c.processing || !current(c) || !home.ready) return;
    const row = sql.get`SELECT p.rowid,p.*,s.person FROM tet_people_sent s JOIN tet_people p USING(pair,incoming,messageId)
      WHERE pair=${c.pair} AND posted=0 ORDER BY s.rowid LIMIT 1` ??
      sql.all`SELECT rowid,* FROM tet_people WHERE pair=${c.pair} AND notified=0
        AND ((incoming=1 AND answer IS NULL) OR (incoming=0 AND answer IS NOT NULL)) ORDER BY rowid`.find(original);
    if (!row) return;
    c.processing = true;
    const task = handle(c, row).finally(() => { tasks.delete(task); c.processing = false; });
    tasks.add(task);
    void task.then(() => drain(c)).catch(() => {}); // Retry on the next verified directory snapshot.
  }

  function receive(c, data) {
    const { type, messageId, text } = packet.parse(data);
    if (type === "ask") {
      sql.run`INSERT OR IGNORE INTO tet_people(pair,incoming,messageId,space,question)
        VALUES(${c.pair},1,${messageId},'personal',${text})`;
      const row = sql.get`SELECT * FROM tet_people WHERE pair=${c.pair} AND incoming=1 AND messageId=${messageId}`;
      if (row.question !== text) fail(409, "Question changed.");
      if (row.answer) return send(c, row);
    } else {
      sql.run`UPDATE tet_people SET answer=${text} WHERE pair=${c.pair} AND incoming=0
        AND messageId=${messageId} AND answer IS NULL`;
    }
    drain(c);
  }

  function sync(grants, client, authorized) {
    for (const [pair, c] of contacts) if (!grants.some(g => g.pair === pair)) {
      contacts.delete(pair);
      c.stop.abort();
      c.link.close();
    }
    for (const grant of grants) {
      const { pair } = grant;
      const c = contacts.get(pair) ?? { ...grant, client, authorized, stop: new AbortController() };
      contacts.set(pair, c);
      if (!c.link || c.link.closed) {
        c.link = personLink(client, grant, () => current(c), async () => {
          for (const row of sql.all`SELECT * FROM tet_people WHERE pair=${pair} AND incoming=0 AND answer IS NULL`) {
            if (original(row)) await send(c, row);
          }
        }, data => receive(c, data));
      }
      drain(c);
    }
  }

  return {
    sync,
    async close() { sync([]); await Promise.allSettled(tasks); },
    list(space) {
      return active().map(c => ({ person: c.name, requests: sql.all`SELECT messageId, incoming,
        substr(question,1,160) AS question, answer IS NOT NULL AS answered FROM tet_people
        WHERE pair=${c.pair} AND space=${space}
          AND (incoming=0 OR (ownerPrompt IS NOT NULL AND answer IS NULL)) ORDER BY rowid DESC LIMIT 20` }));
    },
    request(space, thread, messageId) {
      const row = sql.get`SELECT pair,question,answer FROM tet_people WHERE space=${space} AND thread=${thread}
        AND incoming=0 AND messageId=${messageId}`;
      if (!row) fail(404, "No question here with this message ID.");
      return { messageId, question: row.question, answer: row.answer, grantActive: current(contacts.get(row.pair)) };
    },
    target(space, args) {
      const found = active().filter(c => c.name === args.person);
      if (found.length !== 1) fail(403, "Choose one active person.");
      const [c] = found;
      const row = args.messageId && sql.get`SELECT rowid,question FROM tet_people WHERE pair=${c.pair}
        AND space=${space} AND incoming=1 AND messageId=${args.messageId} AND ownerPrompt IS NOT NULL AND answer IS NULL`;
      if (args.messageId && !row) fail(404, "No pending question here.");
      return { person: c.name, question: row?.question,
        async check(signal) {
          const status = await c.client.status(signal);
          if (!current(c) || !status.people?.some(p => p.id === c.id && p.peer === c.peer.id && p.other)) {
            fail(403, "This contact is no longer available.");
          }
        },
        commit(thread, id) {
          if (!current(c)) fail(403, "This contact changed.");
          if (row) {
            const result = sql.run`UPDATE tet_people SET answer=${args.answer} WHERE rowid=${row.rowid} AND answer IS NULL`;
            if (!result.changes) fail(409, "Already answered.");
            void send(c, { ...args, incoming: 1 });
          } else {
            sql.run`INSERT OR IGNORE INTO tet_people(pair,incoming,messageId,space,thread,question)
              VALUES(${c.pair},0,${id},${space},${thread},${args.question})`;
            void send(c, { messageId: id, question: args.question });
          }
          return { messageId: args.messageId ?? id, queued: true };
        } };
    },
  };
}
