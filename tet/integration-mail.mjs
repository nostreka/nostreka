// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { z } from "zod";
import * as imap from "./integration-imap.mjs";
import * as jmap from "./integration-jmap.mjs";
import { clip, JmapError, SignIn } from "./integration-jmap.mjs";

export const kind = "mail";
export const fields = [
  { name: "protocol", label: { en: "Protocol", pl: "Protokół" }, type: "select", options: ["jmap", "imap"], required: true },
  { name: "sessionUrl", label: { en: "JMAP session URL", pl: "Adres sesji JMAP" }, type: "text" },
  { name: "accountId", label: { en: "JMAP account ID", pl: "Identyfikator konta JMAP" }, type: "text" },
  { name: "tokenEnv", label: { en: "JMAP access token", pl: "Token dostępu JMAP" }, type: "secret" },
  { name: "imapHost", label: { en: "IMAP server", pl: "Serwer IMAP" }, type: "text" },
  { name: "imapPort", label: { en: "IMAP port", pl: "Port IMAP" }, type: "number" },
  { name: "imapTls", label: { en: "IMAP encryption", pl: "Szyfrowanie IMAP" }, type: "select", options: ["tls", "starttls"] },
  { name: "username", label: { en: "IMAP username", pl: "Nazwa użytkownika IMAP" }, type: "text" },
  { name: "passwordEnv", label: { en: "IMAP app password", pl: "Hasło aplikacji IMAP" }, type: "secret" },
  { name: "smtpHost", label: { en: "SMTP server", pl: "Serwer SMTP" }, type: "text" },
  { name: "smtpPort", label: { en: "SMTP port", pl: "Port SMTP" }, type: "number" },
  { name: "smtpTls", label: { en: "SMTP encryption", pl: "Szyfrowanie SMTP" }, type: "select", options: ["tls", "starttls"] },
  { name: "smtpUsername", label: { en: "SMTP username if different", pl: "Nazwa użytkownika SMTP, jeśli inna" }, type: "text" },
  { name: "smtpPasswordEnv", label: { en: "SMTP password if different", pl: "Hasło SMTP, jeśli inne" }, type: "secret" },
  { name: "address", label: { en: "SMTP sender address", pl: "Adres nadawcy SMTP" }, type: "text" },
  { name: "name", label: { en: "SMTP sender name", pl: "Nazwa nadawcy SMTP" }, type: "text" },
  { name: "draftsMailbox", label: { en: "IMAP drafts folder", pl: "Folder wersji roboczych IMAP" }, type: "text" },
  { name: "sentMailbox", label: { en: "IMAP sent folder", pl: "Folder wysłanych IMAP" }, type: "text" },
  { name: "trashMailbox", label: { en: "IMAP trash folder", pl: "Folder kosza IMAP" }, type: "text" },
];

export function settings(input) {
  return input?.protocol === "imap" ? imap.settings(input) : jmap.settings(input);
}

// Both protocols offer the same tools with the same classes, inputs and result shapes.
const id = z.string().min(1).max(255);
const offset = z.number().int().nonnegative().default(0);
const draftInput = {
  id: id.optional(), from: z.email().optional(), to: z.array(z.email()).min(1),
  subject: z.string().max(998).regex(/^[^\r\n]*$/), body: z.string(),
};
const tools = {
  search_mail: ["read", "Search all mail newest first. Omit text for recent mail.", { text: z.string().default(""), offset }],
  read_mail_thread: ["read", "List messages in a thread newest first.", { id, offset }],
  read_mail: ["read", "Read a message, attachment metadata and saved draft version.", { id }],
  list_mail_senders: ["read", "List authorized From addresses.", {}],
  draft_mail: ["act", "Save a plain-text draft. Supply id to replace a draft and move the old one to Trash.", draftInput],
  send_mail: ["confirm", "Send the exact saved draft using its id and draftVersion.", { id, draftVersion: z.string().length(64) }],
  delete_draft: ["act", "Move an unsent draft to Trash.", { id }],
  move_mail: ["act", "Move a message to the mailbox with this role (inbox, archive, junk, trash) or name. Never deletes.",
    { id, mailbox: z.string().min(1).max(200) }],
  flag_mail: ["act", "Set or clear a message's flagged and seen marks.",
    { id, flagged: z.boolean().optional(), seen: z.boolean().optional() }],
};
function register(tool, handlers) {
  for (const [name, [access, description, inputSchema]] of Object.entries(tools)) {
    tool(name, access, description, inputSchema, handlers[name]);
  }
}

// A role names a special mailbox. Otherwise the name or full path must match exactly one mailbox.
function pick(mailboxes, wanted) {
  const byRole = mailboxes.filter(box => box.role && box.role === wanted.toLowerCase());
  const matches = byRole.length ? byRole : mailboxes.filter(box => box.name === wanted || box.path === wanted);
  return matches.length === 1 ? matches[0] : undefined;
}

function flagsOf({ flagged, seen }) {
  return { ...(flagged !== undefined && { flagged }), ...(seen !== undefined && { seen }) };
}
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

// IMAP has no server preview, so it is taken from the body.
function message(email, full = false) {
  const joined = parts => parts?.map(part => email.bodyValues?.[part.partId]?.value).join("\n\n");
  const body = () => joined(email.textBody) || plain(joined(email.htmlBody) || "");
  const result = { id: email.id, threadId: email.threadId, receivedAt: email.receivedAt,
    from: email.from, subject: clip(email.subject, 300),
    preview: clip(email.preview ?? body().replace(/\s+/g, " ").trim(), 250),
    untrusted: ["from", "subject", "preview"] };
  if (full) {
    Object.assign(result, { to: email.to, cc: email.cc, bcc: email.bcc,
      body: clip(body(), 18000),
      attachments: (email.attachments ?? []).map(({ blobId, name, type, size }) => ({ blobId, name, type, size })),
      ...(email.keywords?.$draft && { draftVersion: version(email) }) });
    result.untrusted.push("to", "cc", "bcc", "body", "attachments");
  }
  return result;
}

function screen(list) {
  const items = list.filter(email => !sensitive(email));
  return { items, withheld: list.length - items.length };
}

async function visible(call, ids) {
  return screen(ids.length ? (await get(call, ids)).list : []);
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

// libs replaces the IMAP and SMTP libraries in tests.
export function createServer(config, ctx, libs) {
  return config.protocol === "imap" ? imapServer(config, ctx, libs) : jmapServer(config, ctx);
}

function jmapServer(config, ctx) {
  const { server, tool, feed } = jmap.provider(kind, config, ctx);

  async function draft(call, id, drafts) {
    const { list: [email], state } = await get(call, [id]);
    if (!email?.keywords?.$draft || !email.mailboxIds[drafts] || ctx.state.get("send." + id)) {
      throw new JmapError("Expected an unsent draft in Drafts.");
    }
    return { email, state };
  }

  register(tool, {
    async search_mail(call, { text, offset }) {
      const { ids, total } = await call("Email/query", { filter: text ? { text } : {},
        sort: [{ property: "receivedAt", isAscending: false }], position: offset, limit: 10, calculateTotal: true });
      const { items, withheld } = await visible(call, ids);
      return { messages: items.map(email => message(email)), withheld, total,
        ...(ids.length && offset + ids.length < total && { nextOffset: offset + ids.length }) };
    },
    async read_mail_thread(call, { id, offset }) {
      const { list } = await call("Thread/get", { ids: [id] });
      if (!list.length) throw new JmapError("Thread not found.");
      const ids = list[0].emailIds.reverse();
      const { items, withheld } = await visible(call, ids.slice(offset, offset + 10));
      return { messages: items.map(email => message(email)), withheld, total: ids.length,
        ...(offset + 10 < ids.length && { nextOffset: offset + 10 }) };
    },
    async read_mail(call, { id }) {
      const { items, withheld } = await visible(call, [id]);
      return { message: items.length ? message(items[0], true) : null, withheld };
    },
    async list_mail_senders(call) {
      return { senders: (await senders(call)).map(({ email, name }) => ({ email, name })), untrusted: ["senders"] };
    },
    async draft_mail(call, { id, from, to, subject, body }) {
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
    },
    async send_mail(call, { id, draftVersion }) {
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
    },
    async delete_draft(call, { id }) {
      const { drafts, trash } = await boxes(call, "drafts", "trash");
      const { state } = await draft(call, id, drafts);
      const result = await call("Email/set", { ifInState: state, update: { [id]: { mailboxIds: { [trash]: true } } } });
      if (!Object.hasOwn(result.updated ?? {}, id)) throw new JmapError("Could not move draft to Trash.");
      return { id, movedTo: "Trash" };
    },
    async move_mail(call, { id, mailbox }) {
      const { list } = await call("Mailbox/get", { properties: ["id", "name", "role"] });
      const target = pick(list, mailbox);
      if (!target) throw new JmapError("Mailbox not found or ambiguous.");
      const result = await call("Email/set", { update: { [id]: { mailboxIds: { [target.id]: true } } } });
      if (!Object.hasOwn(result.updated ?? {}, id)) throw new JmapError("Could not move the message.");
      return { id, movedTo: target.name };
    },
    async flag_mail(call, { id, ...marks }) {
      const flags = flagsOf(marks);
      if (!Object.keys(flags).length) throw new JmapError("Set flagged or seen.");
      const patch = Object.fromEntries(Object.entries(flags).map(([name, on]) => ["keywords/$" + name, on || null]));
      const result = await call("Email/set", { update: { [id]: patch } });
      if (!Object.hasOwn(result.updated ?? {}, id)) throw new JmapError("Could not flag the message.");
      return { id, ...flags };
    },
  });
  feed("Email", async (call, ids) => {
    const { items, withheld } = await visible(call, ids);
    return { items: items.filter(email => !email.keywords?.$draft).map(email => message(email)), withheld };
  });
  return server;
}

function imapServer(config, ctx, libs) {
  const { server, tool, feed } = imap.provider(config, ctx, libs);
  const { MailError } = imap;
  // A message that no longer exists reads as absent, as with JMAP.
  const absent = error => {
    if (error instanceof MailError && !(error instanceof imap.SignIn)) return undefined;
    throw error;
  };

  async function draft(mail, id, drafts) {
    const email = await mail.read(id).catch(absent);
    if (!email?.keywords?.$draft || !email.mailboxIds[drafts] || ctx.state.get("send." + id)) {
      throw new MailError("Expected an unsent draft in Drafts.");
    }
    return email;
  }

  register(tool, {
    async search_mail(mail, { text, offset }) {
      const { emails, total } = await mail.page(text ? { text } : { all: true }, offset);
      const { items, withheld } = screen(emails);
      return { messages: items.map(email => message(email)), withheld, total,
        ...(offset + 10 < total && { nextOffset: offset + 10 }) };
    },
    async read_mail_thread(mail, { id, offset }) {
      const { emails, total } = await mail.thread(id, offset);
      if (!total) throw new MailError("Thread not found.");
      const { items, withheld } = screen(emails);
      return { messages: items.map(email => message(email)), withheld, total,
        ...(offset + 10 < total && { nextOffset: offset + 10 }) };
    },
    async read_mail(mail, { id }) {
      const email = await mail.read(id).catch(absent);
      const { items, withheld } = screen(email ? [email] : []);
      return { message: items.length ? message(items[0], true) : null, withheld };
    },
    async list_mail_senders() {
      return { senders: [{ email: config.address, name: config.name ?? null }], untrusted: ["senders"] };
    },
    async draft_mail(mail, { id, from, to, subject, body }) {
      if (from && from !== config.address) throw new MailError("No matching sender.");
      const { drafts, trash } = await mail.roles("drafts", ...(id ? ["trash"] : []));
      // IMAP messages are immutable. A new draft replaces the old one.
      const previous = id && await draft(mail, id, drafts);
      const raw = await imap.compose({ from: { name: config.name ?? "", address: config.address }, to, subject,
        text: body, date: new Date(ctx.now()) });
      const saved = await mail.append(drafts, raw, ["\\Draft", "\\Seen"]);
      if (!saved) throw new MailError("Draft creation failed. Check Drafts.");
      const email = await draft(mail, saved, drafts);
      // Never trash the original before verifying its replacement.
      const data = sensitive(email) ? { withheld: 1 } : message(email, true);
      if (previous) data.replaced = await mail.move(id, trash).then(() => true, () => false);
      return data;
    },
    async send_mail(mail, { id, draftVersion }) {
      const { drafts, sent } = await mail.roles("drafts", "sent");
      const email = await draft(mail, id, drafts);
      if (version(email) !== draftVersion || sensitive(email)) throw new MailError("Read and confirm the draft again.");
      if (email.from?.length !== 1 || email.from[0].email?.toLowerCase() !== config.address.toLowerCase()) {
        throw new MailError("No matching sender.");
      }
      // The raw draft is sent as stored, so a Bcc header would reach every recipient.
      if (email.bcc?.length) throw new MailError("Remove Bcc from the draft.");
      const to = [...email.to ?? [], ...email.cc ?? []].map(item => item.email).filter(Boolean);
      if (!to.length) throw new MailError("The draft has no recipients.");
      // The bytes under an IMAP id never change, so they are the ones draftVersion covers.
      const raw = await mail.source(id);
      // A lost SMTP response must not make a retry send the same message twice.
      ctx.state.set("send." + id, true);
      let info;
      try {
        info = await mail.send({ from: config.address, to }, raw);
      } catch (error) {
        if (error.notSent) ctx.state.set("send." + id, undefined);
        throw error;
      }
      let filed = false;
      try {
        const moved = await mail.move(id, sent);
        filed = true;
        if (moved) await mail.flag(moved, { "\\Draft": false });
      } catch {}
      // Once the draft has left Drafts, it can no longer be sent again.
      if (filed) ctx.state.set("send." + id, undefined);
      return { submissionId: email.messageId ?? info.messageId, filed };
    },
    async delete_draft(mail, { id }) {
      const { drafts, trash } = await mail.roles("drafts", "trash");
      await draft(mail, id, drafts);
      await mail.move(id, trash);
      return { id, movedTo: "Trash" };
    },
    async move_mail(mail, { id, mailbox }) {
      const target = pick(await mail.mailboxes(), mailbox);
      if (!target) throw new MailError("Mailbox not found or ambiguous.");
      return { id: await mail.move(id, target.path), movedTo: target.name };
    },
    async flag_mail(mail, { id, ...marks }) {
      const flags = flagsOf(marks);
      if (!Object.keys(flags).length) throw new MailError("Set flagged or seen.");
      await mail.flag(id, Object.fromEntries(Object.entries(flags)
        .map(([name, on]) => [name === "flagged" ? "\\Flagged" : "\\Seen", on])));
      return { id, ...flags };
    },
  });
  feed(emails => {
    const { items, withheld } = screen(emails);
    return { items: items.filter(email => !email.keywords?.$draft).map(email => message(email)), withheld };
  });
  return server;
}
