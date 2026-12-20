// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { z } from "zod";
import { clip, JmapError, provider, SignIn } from "./integration-jmap.mjs";
export { settings } from "./integration-jmap.mjs";

export const kind = "mail";
const id = z.string().min(1).max(255);
const offset = z.number().int().nonnegative().default(0);
const properties = ["id", "blobId", "threadId", "receivedAt", "from", "to", "cc", "bcc", "subject",
  "preview", "textBody", "htmlBody", "bodyValues", "attachments", "keywords", "mailboxIds"];

async function get(call, ids) {
  const result = await call("Email/get", {
    ids, properties, fetchTextBodyValues: true, fetchHTMLBodyValues: true,
  });
  const byId = new Map(result.list.map(email => [email.id, email]));
  return { state: result.state, list: ids.map(key => byId.get(key)).filter(Boolean) };
}

function plain(html) {
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&amp;/gi, "&");
}

// Scan both MIME alternatives, including link targets, before selecting or clipping any field.
function sensitive(email) {
  const values = Object.values(email.bodyValues ?? {});
  if (values.some(part => part.isTruncated || part.isEncodingProblem)) return true;
  const raw = [email.subject, email.preview, ...values.map(part => part.value)].join("\n")
    .replace(/&#(x[\da-f]+|\d+);/gi, (_, n) => String.fromCharCode(n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n)))
    .replace(/[\u200b-\u200d\ufeff]/g, "");
  const text = plain(raw).replace(/\s+/g, " ");
  return /\b(otp|2fa|passcode|one[- ]time|magic link|sign[- ]in link|login link|backup codes?|temporary password|hasło tymczasowe)\b/i.test(text)
    || /\b(code|pin|kod\w*)\b.{0,40}(verif|weryfik|jednoraz|log[ -]?in|logow|sign[- ]?in|security|bezpiecz|autoryz|authenticat|potwierdz)/i.test(text)
    || /(verif|weryfik|jednoraz|log[ -]?in|logow|sign[- ]?in|security|bezpiecz|autoryz|authenticat|potwierdz).{0,40}\b(code|pin|kod\w*)\b/i.test(text)
    || /\b(code|kod|pin)\b.{0,15}\d{4,8}\b|\b\d{4,8}\b.{0,15}\b(code|kod|pin)\b/i.test(text)
    || /\b(api key|access token|password|hasło)\s*(?:is|to|[:=])\s*\S+/i.test(text)
    || /https?:\/\/[^\s<>"']*(?:verif|confirm|magic|passwordless|reset|recover|activate|(?:sign-?in|log-?in|auth)[:/?#-][^\s<>"']+|[?&](?:token|code|key|sig|signature|access_token|reset_token|auth_token)=)/i.test(raw)
    || (/https?:\/\//i.test(raw) && /reset (?:your )?password|sign in (?:with|using|below)|click .{0,30}to (?:log|sign) in|zresetuj hasło|link do logowania/i.test(text));
}

function version(email) {
  return createHash("sha256").update(JSON.stringify([email.id, email.blobId, email.from,
    email.to, email.cc, email.bcc, email.subject, email.textBody, email.htmlBody, email.bodyValues, email.attachments])).digest("hex");
}

function message(email, full = false) {
  const result = { id: email.id, threadId: email.threadId, receivedAt: email.receivedAt,
    from: email.from, subject: clip(email.subject, 300), preview: clip(email.preview, 250),
    untrusted: ["from", "subject", "preview"] };
  if (full) {
    const body = parts => parts?.map(part => email.bodyValues?.[part.partId]?.value).join("\n\n");
    Object.assign(result, { to: email.to, cc: email.cc, bcc: email.bcc,
      body: clip(body(email.textBody) || plain(body(email.htmlBody) || ""), 18000),
      attachments: (email.attachments ?? []).map(({ blobId, name, type, size }) => ({ blobId, name, type, size })),
      ...(email.keywords?.$draft && { draftVersion: version(email) }) });
    result.untrusted.push("to", "cc", "bcc", "body", "attachments");
  }
  return result;
}

async function visible(call, ids) {
  const { list } = ids.length ? await get(call, ids) : { list: [] };
  const items = list.filter(email => !sensitive(email));
  return { items, withheld: list.length - items.length };
}

async function senders(call) {
  const { list } = await call("Identity/get", { properties: ["id", "email", "name", "maySend"] });
  return list.filter(sender => sender.maySend !== false);
}

async function boxes(call, ...roles) {
  const { list } = await call("Mailbox/get", { properties: ["id", "role"] });
  return Object.fromEntries(roles.map(role => {
    const box = list.find(entry => entry.role === role);
    if (!box) throw new JmapError("Required mailbox unavailable.");
    return [role, box.id];
  }));
}

export function createServer(config, ctx) {
  const { server, tool, feed } = provider(kind, config, ctx);
  tool("search_mail", "read", "Search all mail newest first. Omit text for recent mail.",
    { text: z.string().default(""), offset }, async (call, { text, offset }) => {
      const { ids, total } = await call("Email/query", { filter: text ? { text } : {},
        sort: [{ property: "receivedAt", isAscending: false }], position: offset, limit: 10, calculateTotal: true });
      const { items, withheld } = await visible(call, ids);
      return { messages: items.map(email => message(email)), withheld, total,
        ...(ids.length && offset + ids.length < total && { nextOffset: offset + ids.length }) };
    });
  tool("read_mail_thread", "read", "List messages in a thread newest first.", { id, offset }, async (call, { id, offset }) => {
    const { list } = await call("Thread/get", { ids: [id] });
    if (!list.length) throw new JmapError("Thread not found.");
    const ids = list[0].emailIds.reverse();
    const { items, withheld } = await visible(call, ids.slice(offset, offset + 10));
    return { messages: items.map(email => message(email)), withheld, total: ids.length,
      ...(offset + 10 < ids.length && { nextOffset: offset + 10 }) };
  });
  tool("read_mail", "read", "Read a message, attachment metadata and saved draft version.", { id }, async (call, { id }) => {
    const { items, withheld } = await visible(call, [id]);
    return { message: items.length ? message(items[0], true) : null, withheld };
  });
  tool("list_mail_senders", "read", "List authorized From addresses.", {}, async call =>
    ({ senders: (await senders(call)).map(({ email, name }) => ({ email, name })), untrusted: ["senders"] }));

  async function draft(call, id, drafts) {
    const { list: [email], state } = await get(call, [id]);
    if (!email?.keywords?.$draft || !email.mailboxIds[drafts] || ctx.state.get("send." + id)) {
      throw new JmapError("Expected an unsent draft in Drafts.");
    }
    return { email, state };
  }

  tool("draft_mail", "act", "Save a plain-text draft. Supply id to replace a draft and move the old one to Trash.", {
    id: id.optional(), from: z.email().optional(), to: z.array(z.email()).min(1),
    subject: z.string().max(998).regex(/^[^\r\n]*$/), body: z.string(),
  }, async (call, { id, from, to, subject, body }) => {
    const addresses = await senders(call);
    const sender = from ? addresses.find(item => item.email === from) : addresses[0];
    if (!sender) throw new JmapError("No matching sender.");
    const { drafts, trash } = await boxes(call, "drafts", ...(id ? ["trash"] : []));
    // RFC 8621 permits mailbox and keyword changes only. Replace immutable MIME content.
    const previous = id && await draft(call, id, drafts);
    const result = await call("Email/set", {
      ...(previous && { ifInState: previous.state }),
      create: { item: { mailboxIds: { [drafts]: true }, keywords: { $draft: true },
        from: [{ email: sender.email, name: sender.name }], to: to.map(email => ({ email })), subject,
        textBody: [{ partId: "text", type: "text/plain" }], bodyValues: { text: { value: body } } } },
    });
    const saved = result.created?.item?.id;
    if (!saved) throw new JmapError("Draft creation failed. Check Drafts.");
    const { email } = await draft(call, saved, drafts);
    // Email/set may partially succeed. Never trash the original before verifying its replacement.
    const data = sensitive(email) ? { withheld: 1 } : message(email, true);
    if (previous) {
      const moved = await call("Email/set", { ifInState: result.newState,
        update: { [id]: { mailboxIds: { [trash]: true } } } });
      data.replaced = Object.hasOwn(moved.updated ?? {}, id);
    }
    return data;
  });

  tool("send_mail", "confirm", "Send the exact saved draft using its id and draftVersion.", {
    id, draftVersion: z.string().length(64),
  }, async (call, { id, draftVersion }) => {
    const { drafts, sent } = await boxes(call, "drafts", "sent");
    const addresses = await senders(call);
    const { email } = await draft(call, id, drafts);
    if (version(email) !== draftVersion || sensitive(email)) throw new JmapError("Read and confirm the draft again.");
    const sender = addresses.find(item => item.email === email.from?.[0]?.email);
    if (!sender || email.from.length !== 1) throw new JmapError("No matching sender.");
    // A lost submission response must not make a retry send the same message twice.
    ctx.state.set("send." + id, true);
    let result;
    try {
      result = await call("EmailSubmission/set", { create: { item: { emailId: id, identityId: sender.id } },
        onSuccessUpdateEmail: { "#item": { mailboxIds: { [sent]: true }, "keywords/$draft": null } } });
    } catch (error) {
      if (error instanceof SignIn) ctx.state.set("send." + id, undefined);
      throw error;
    }
    if (result.notCreated?.item) ctx.state.set("send." + id, undefined);
    const submissionId = result.created?.item?.id;
    if (!submissionId) throw new JmapError("Submission failed. Check Sent.");
    return { submissionId };
  });
  tool("delete_draft", "act", "Move an unsent draft to Trash.", { id }, async (call, { id }) => {
    const { drafts, trash } = await boxes(call, "drafts", "trash");
    const { state } = await draft(call, id, drafts);
    const result = await call("Email/set", { ifInState: state, update: { [id]: { mailboxIds: { [trash]: true } } } });
    if (!Object.hasOwn(result.updated ?? {}, id)) throw new JmapError("Could not move draft to Trash.");
    return { id, movedTo: "Trash" };
  });
  feed("Email", async (call, ids) => {
    const { items, withheld } = await visible(call, ids);
    return { items: items.filter(email => !email.keywords?.$draft).map(email => message(email)), withheld };
  });
  return server;
}
