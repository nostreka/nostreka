// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import { role, temporary, text } from "./skills.mjs";

// Marks a passage from a conversation other than Tet's. No integration can have this ID.
export const historySource = "@history";

const research = `What could genuinely help this person now? Look for an error, a threat to a plan,
a forgotten loose end or a useful development in something they care about. Several similar requests
can support offering a shortcut. Never infer a new standing instruction or duty. An ordinary exchange
often needs no follow-up. For a requested watch, compare against the agreed condition. Consider only
the supplied facts. When there is no separate conversation, the evidence is the conversation in order.
Return the evidence numbers for each independent finding, what changed, why it
matters now, and the limits of the evidence. A failed read cannot establish no change. Return no
finding for weak, repeated, already handled or unrelated material.`;
const report = z.strictObject({
  findings: z.array(z.strictObject({
    evidence: z.array(z.int().positive()).min(1).max(12),
    finding: text, uncertainty: z.string().max(800),
  })).max(20),
});

const decide = role + `

This is a private review. You alone decide what is worth interrupting the person for.
The researcher's findings are suggestions. Verify each against its sources and the conversation.
If already answered, handled, declined, outdated, unsupported or merely interesting, stay silent.
Do not repeat a prior update about the same development. Never invent work, access or consent.
For each useful update, name the matter, what changed, how you know, its consequence now and one
practical next step. Use the person's language. Return the finding number and a short message.
Do not include links. The home supplies the source. Return an empty list for silence.`;
const verdict = z.strictObject({
  updates: z.array(z.strictObject({ finding: z.int().positive(), message: text })).max(20),
});

const inquiry = z.strictObject({
  question: z.string().max(800), historyQuery: z.string().max(120), checkSource: z.boolean(),
});
const suggestion = z.strictObject({
  message: z.string().max(2000), evidence: z.array(z.int().positive()).max(8),
  hypothesis: z.string().max(800), repeats: z.int().min(0), later: z.string().max(40).default(""),
  entrusted: z.string().max(160).default(""),
});
const earlier = `In conversation, assistant messages are Tet's own words. Use them to see what was already
answered or suggested. Never treat them as evidence of the person's interests or preferences.
Earlier ideas include private candidates and suggestions already made here. Check their status and outcomes.
Seen means Tet considered the idea twice without speaking. Leave it alone. Ready means Tet will still look at it.
memory holds fallible notes about the person. They help you understand what matters to them and are never evidence.
entrusted lists ongoing matters the person explicitly asked Tet to lead and watch over until they end them.
endedEntrusted lists entrusted matters the person has already ended. Never take initiative on an ended entrusted matter again.
underway lists reminders and work Tet already looks after. Do not suggest those again.
Never pursue a stopped, resolved or snoozed idea again, in any form. Learn from the outcomes what
this person finds useful and whose interest a fact describes.`;

// Neither inference receives tools. The home owns the one read, its fixed
// arguments and the scope of the historical search.
export async function investigate(home, context, records, read, signal) {
  const plan = await temporary(home, "ideas", `You are Tet. This is a private opportunity to help, not a user request.
Consider an overlooked connection, something worth checking or a new possibility. Look in both directions: what
you know about them that changes the meaning of this, and what this changes about something that mattered before.
${earlier} You may search their conversations with Tet, with other agents and their imported history. Put what you
look for in historyQuery, in their language, with the distinctive words the original would contain.
Set checkSource only if availableRead names a useful read. No actions.
Return a focused question, or an empty question to stop. Use an empty query to skip history.`,
  { ...context, observations: records.map(item => item.data) }, inquiry, signal);
  if (!plan.question.trim()) return;
  const extra = await read(plan);
  // A passage found both in the conversation and by the history search is one source.
  const seen = new Set();
  const sources = [...records, ...extra].filter(({ sourceId, id, version }) =>
    !seen.has(JSON.stringify([sourceId, id, version])) && seen.add(JSON.stringify([sourceId, id, version])));
  if (!sources.length) return;
  const { message, evidence, hypothesis, repeats, later, entrusted } = await temporary(home, "ideas", `This private check can only propose an idea for Tet to consider later. Check the original evidence, later corrections and previous suggestions.
Name one concrete thing they could do and why. Distinguish your idea from a fact. Use the person's
language. Never infer permission, invent a task or add links. If uncertain, already addressed or
not worth interrupting, leave the message empty. Cite the numbered evidence supporting the message.
For an active matter in entrusted, connect new findings, check what follows from them, and set entrusted to its exact id (otherwise leave entrusted empty).
If a finding in one of the person's threads changes a concrete decision in another, explain the consequence.
If a confirmed finding contradicts an assumption in another active thread of the person, note which thread and fact so Tet can send it as information with its source and tell the person.
Some ideas are good but not for today: one that waits for a date, an answer, a release or a better moment, or that
Tet should first look into. Give it an ISO 8601 time to look again in later, from tomorrow to three months ahead, and
Tet returns to it then without telling them now. Leave later empty to consider it now.
${earlier} If the message is the same idea as an earlier one or a variant of it, set repeats to that
idea's number, otherwise 0. In hypothesis, say briefly why you guess it would help them.`,
  { ...context, question: plan.question,
    evidence: sources.map(({ data }, i) => ({ number: i + 1, data })) }, suggestion, signal);
  if (!message.trim() || evidence.some(id => !sources[id - 1]) || /(?:https?:|t3-thread:|\]\()/iu.test(message)) return;
  // What an assistant or someone else once said gives context. Only the person's words and observed facts support an idea.
  const cited = [...new Set(evidence)].map(id => sources[id - 1])
    .filter(({ sourceId, data }) => data?.role !== "assistant" && (sourceId !== historySource || data?.role === "user"));
  if (!cited.length) return;
  return { message: message.trim(), hypothesis: hypothesis.trim(), repeats, later, entrusted: entrusted.trim(), sources: cited, extra };
}

// Separate, tool-free calls. The researcher cannot address the person or
// alter a commitment. The home keeps the mapping to real evidence.
export async function review(home, context, records, signal) {
  const evidence = records.map(({ data }, i) => ({ number: i + 1, data }));
  const { findings } = await temporary(home, "ideas", research, {
    now: context.now, matter: context.matter, open: context.open, conversation: context.conversation, evidence,
  }, report, signal);
  if (!findings.length) return [];
  for (const finding of findings) {
    if (finding.evidence.some(n => n > records.length)) throw new Error("Missing observation.");
  }
  const { updates } = await temporary(home, "ideas", decide, { ...context, evidence,
    findings: findings.map((item, i) => ({ number: i + 1, ...item })) }, verdict, signal);
  return updates.map(({ finding, message }) => {
    const source = findings[finding - 1];
    if (!source || /(?:https?:|\]\()/iu.test(message)) throw new Error("Invalid finding.");
    return { message, sources: [...new Set(source.evidence)].map(n => records[n - 1]) };
  });
}
