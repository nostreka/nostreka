// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import { role, temporary, text } from "./skills.mjs";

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

// Separate, tool-free calls. The researcher cannot address the person or
// alter a commitment. The home keeps the mapping to real evidence.
export async function review(home, context, records, signal) {
  const evidence = records.map(({ data }, i) => ({ number: i + 1, data }));
  const { findings } = await temporary(home, research, {
    now: context.now, matter: context.matter, open: context.open, conversation: context.conversation, evidence,
  }, report, signal);
  if (!findings.length) return [];
  for (const finding of findings) {
    if (finding.evidence.some(n => n > records.length)) throw new Error("Missing observation.");
  }
  const { updates } = await temporary(home, decide, { ...context, evidence,
    findings: findings.map((item, i) => ({ number: i + 1, ...item })) }, verdict, signal);
  return updates.map(({ finding, message }) => {
    const source = findings[finding - 1];
    if (!source || /(?:https?:|\]\()/iu.test(message)) throw new Error("Invalid finding.");
    return { message, sources: [...new Set(source.evidence)].map(n => records[n - 1]) };
  });
}
