// SPDX-License-Identifier: MPL-2.0
// IMAP and SMTP for the mail built-in. Messages come back as JMAP-style Email objects, so
// integration-mail.mjs shapes and filters both protocols with the same code.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ImapFlow } from "imapflow";
import { decode as unquote } from "libqp";
import { createTransport } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import { z } from "zod";

const host = z.string().max(253).regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i);
const port = z.number().int().min(1).max(65535).optional();
const tls = z.enum(["tls", "starttls"]).default("tls");
const user = z.string().min(1).max(255);
const env = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const box = z.string().min(1).max(200).optional();
const schema = z.strictObject({
  protocol: z.literal("imap"),
  imapHost: host, imapPort: port, imapTls: tls, username: user, passwordEnv: env,
  smtpHost: host, smtpPort: port, smtpTls: tls, smtpUsername: user.optional(), smtpPasswordEnv: env.optional(),
  address: z.email().optional(), name: z.string().max(200).regex(/^[^\r\n]*$/).optional(),
  draftsMailbox: box, sentMailbox: box, trashMailbox: box,
});

export function settings(input) {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error("Invalid IMAP settings.");
  const config = result.data;
  const address = config.address ?? config.username;
  if (!z.email().safeParse(address).success) throw new Error("Set address when the username is not an email address.");
  return {
    ...config, address,
    imapHost: config.imapHost.toLowerCase(), imapPort: config.imapPort ?? (config.imapTls === "tls" ? 993 : 143),
    smtpHost: config.smtpHost.toLowerCase(), smtpPort: config.smtpPort ?? (config.smtpTls === "tls" ? 465 : 587),
    smtpUsername: config.smtpUsername ?? config.username, smtpPasswordEnv: config.smtpPasswordEnv ?? config.passwordEnv,
  };
}

export class MailError extends Error {}
export class SignIn extends MailError {
  constructor() { super("Sign in to the mail account again."); }
}

const TEXT_LIMIT = 1 << 20; // Larger text parts cannot be scanned whole, so the filter withholds them.
const FEED_PAGE = 25;

// A message ID names the mailbox, its UIDVALIDITY and the UID, which IMAP keeps stable together.
const key = (path, validity, uid) => `${validity}:${uid}:${path}`;
function parse(id) {
  const match = /^(\d+):(\d+):(.+)$/s.exec(id);
  if (!match) throw new MailError("Message not found.");
  return { validity: match[1], uid: Number(match[2]), path: match[3] };
}

const addresses = list => list?.map(({ name, address }) => ({ name: name || null, email: address }));

function leaves(node, out = []) {
  if (node.childNodes?.length && node.type !== "message/rfc822") {
    for (const child of node.childNodes) leaves(child, out);
  } else {
    out.push({ ...node, part: node.part ?? "1" });
  }
  return out;
}

const isText = part => ["text/plain", "text/html"].includes(part.type) && part.disposition !== "attachment";
const describe = (id, part) => ({ blobId: id + "/" + part.part,
  name: part.dispositionParameters?.filename ?? part.parameters?.name ?? null, type: part.type,
  // The server counts encoded bytes. Base64 has 78 of them, with the line break, for every 57 of the file.
  size: part.encoding === "base64" && part.size ? Math.round(part.size * 57 / 78) : part.size });

// How many bytes one decoded byte can take in transit, line breaks included.
const EXPANSION = { "": 1, "7bit": 1, "8bit": 1, binary: 1, base64: 1.5, "quoted-printable": 3.2 };

function decode(content, charset) {
  try {
    return { value: new TextDecoder(charset || "utf-8", { fatal: true }).decode(content) };
  } catch {
    return { value: new TextDecoder().decode(content), isEncodingProblem: true };
  }
}

// The root of the conversation: the first References entry, else In-Reply-To, else the message itself.
function threadOf(item, id) {
  const references = /^references:([\s\S]*)/im.exec(item.headers?.toString() ?? "")?.[1];
  const ids = value => value?.match(/<[^<>\s]+>/g) ?? [];
  return [...ids(references), ...ids(item.envelope?.inReplyTo), ...ids(item.envelope?.messageId)]
    .find(value => value.length <= 255) ?? id;
}

// Loads messages of the selected mailbox as JMAP-style Email objects, in the order of uids.
async function load(client, uids) {
  if (!uids.length) return [];
  const { path, uidValidity } = client.mailbox;
  const fetched = await client.fetchAll(uids.join(","), {
    uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true, headers: ["references"],
  }, { uid: true });
  const emails = new Map();
  for (const item of fetched) {
    const id = key(path, uidValidity, item.uid);
    const parts = item.bodyStructure ? leaves(item.bodyStructure) : [];
    const text = parts.filter(isText);
    const downloaded = text.length ? await client.downloadMany(String(item.uid), text.map(part => part.part),
      { uid: true, maxBytes: TEXT_LIMIT }) : {};
    const bodyValues = {};
    for (const part of text) {
      const content = downloaded[part.part]?.content;
      bodyValues[part.part] = content
        ? { ...decode(content, downloaded[part.part].meta?.charset ?? part.parameters?.charset),
          ...(content.length >= TEXT_LIMIT && { isTruncated: true }) }
        : { value: "", isEncodingProblem: true };
    }
    const envelope = item.envelope ?? {};
    emails.set(item.uid, {
      id, threadId: threadOf(item, id), receivedAt: new Date(item.internalDate).toISOString(),
      from: addresses(envelope.from), to: addresses(envelope.to), cc: addresses(envelope.cc), bcc: addresses(envelope.bcc),
      subject: envelope.subject, messageId: envelope.messageId,
      textBody: text.filter(part => part.type === "text/plain").map(part => ({ partId: part.part })),
      htmlBody: text.filter(part => part.type === "text/html").map(part => ({ partId: part.part })),
      bodyValues,
      attachments: parts.filter(part => !isText(part)).map(part => describe(id, part)),
      keywords: { ...(item.flags?.has("\\Draft") && { $draft: true }) },
      mailboxIds: { [path]: true },
    });
  }
  return uids.map(uid => emails.get(uid)).filter(Boolean);
}

async function session(config, ctx, libs) {
  const pass = ctx.secret("passwordEnv");
  if (!pass) throw new SignIn();
  const client = new libs.ImapFlow({
    host: config.imapHost, port: config.imapPort, secure: config.imapTls === "tls",
    doSTARTTLS: config.imapTls === "starttls", auth: { user: config.username, pass },
    logger: false, disableAutoIdle: true, connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 30_000,
  });
  client.on("error", () => {});
  const abort = () => client.close();
  ctx.signal?.addEventListener("abort", abort, { once: true });
  const close = () => {
    ctx.signal?.removeEventListener("abort", abort);
    return client.logout().catch(() => client.close());
  };
  try {
    await client.connect();
  } catch (error) {
    await close();
    throw error;
  }

  async function open(path, readOnly, fn) {
    const lock = await client.getMailboxLock(path, { readOnly });
    try {
      return await fn(client.mailbox);
    } finally {
      lock.release();
    }
  }
  // Runs fn in the message's mailbox once its UIDVALIDITY and UID still name an existing message.
  async function at(id, readOnly, fn) {
    const { path, validity, uid } = parse(id);
    return open(path, readOnly, async mailbox => {
      const found = String(mailbox.uidValidity) === validity && await client.search({ uid: String(uid) }, { uid: true });
      if (!found?.includes(uid)) throw new MailError("Message not found.");
      return fn(uid, mailbox);
    });
  }

  let listed;
  async function mailboxes() {
    listed ??= (await client.list({ specialUseHints: {
      drafts: config.draftsMailbox, sent: config.sentMailbox, trash: config.trashMailbox,
    } })).filter(entry => !entry.flags.has("\\Noselect") && !entry.flags.has("\\NonExistent"))
      .map(entry => ({ path: entry.path, name: entry.name,
        role: entry.path === "INBOX" ? "inbox" : entry.specialUse?.slice(1).toLowerCase() }));
    return listed;
  }

  // Searches every mailbox, or only All Mail where the server has it (Gmail), newest first.
  // Each mailbox contributes its highest UIDs, which IMAP assigns in arrival order.
  async function page(query, offset) {
    const all = await mailboxes();
    const scope = all.some(entry => entry.role === "all") ? all.filter(entry => entry.role === "all") : all;
    const hits = [];
    let total = 0;
    for (const { path } of scope) {
      await open(path, true, async () => {
        const uids = (await client.search({ ...query, deleted: false }, { uid: true })) || [];
        total += uids.length;
        const top = uids.slice(-(offset + 10));
        if (!top.length) return;
        for (const item of await client.fetchAll(top.join(","), { uid: true, internalDate: true }, { uid: true })) {
          hits.push({ path, uid: item.uid, at: Date.parse(item.internalDate) });
        }
      });
    }
    const chosen = hits.sort((a, b) => b.at - a.at || b.uid - a.uid).slice(offset, offset + 10);
    const loaded = new Map();
    for (const path of new Set(chosen.map(hit => hit.path))) {
      await open(path, true, async () => {
        for (const email of await load(client, chosen.filter(hit => hit.path === path).map(hit => hit.uid))) {
          loaded.set(path + "\0" + parse(email.id).uid, email);
        }
      });
    }
    return { emails: chosen.map(hit => loaded.get(hit.path + "\0" + hit.uid)).filter(Boolean), total };
  }

  const read = id => at(id, true, async uid => (await load(client, [uid]))[0]);

  return {
    client, close, open, mailboxes, page, read,
    async roles(...roles) {
      const all = await mailboxes();
      return Object.fromEntries(roles.map(role => {
        const found = all.find(entry => entry.role === role);
        if (!found) throw new MailError("Required mailbox unavailable.");
        return [role, found.path];
      }));
    },
    // Thread IDs are root Message-IDs. A message without one is its own thread.
    async thread(id, offset) {
      if (!/^<[^<>\s]+>$/.test(id)) {
        const email = await read(id).catch(() => undefined);
        return { emails: email && offset === 0 ? [email] : [], total: email ? 1 : 0 };
      }
      return page({ or: [{ header: { "message-id": id } }, { header: { references: id } },
        { header: { "in-reply-to": id } }] }, offset);
    },
    async source(id) {
      const message = await at(id, true, uid => client.fetchOne(String(uid), { source: true }, { uid: true }));
      if (!message?.source) throw new MailError("Message not found.");
      return message.source;
    },
    // Downloads the one attachment that matches, decoded. ImapFlow's download() can end early without an error, so
    // this fetches the encoded part and compares it with the size the server declared.
    async attachment(id, matches, limit) {
      return at(id, true, async (uid, mailbox) => {
        const range = String(uid);
        const item = await client.fetchOne(range, { bodyStructure: true }, { uid: true });
        const own = key(mailbox.path, mailbox.uidValidity, uid);
        const part = item?.bodyStructure && leaves(item.bodyStructure)
          .find(part => !isText(part) && matches(describe(own, part)));
        if (!part) throw new MailError("Attachment not found. Read the message again.");
        const encoding = part.encoding ?? "";
        if (!Object.hasOwn(EXPANSION, encoding)) throw new MailError("Unsupported attachment encoding.");
        const most = Math.ceil(limit * EXPANSION[encoding]);
        if (!Number.isSafeInteger(part.size) || part.size < 0) throw new MailError("Unknown attachment size.");
        if (part.size > most) throw new MailError("The attachment is too large.");
        const fetched = await client.fetchOne(range,
          { bodyParts: [{ key: part.part, start: 0, maxLength: most + 1 }] }, { uid: true })
          .catch(() => { throw new MailError("The attachment download was interrupted. Try again."); });
        const raw = fetched?.bodyParts?.get(part.part);
        if (!raw || raw.length < part.size) {
          throw new MailError("The attachment download was incomplete.");
        }
        if (raw.length > part.size) throw new MailError("The attachment is too large.");
        const bytes = encoding === "base64" ? Buffer.from(raw.toString("latin1"), "base64")
          : encoding === "quoted-printable" ? unquote(raw) : raw;
        if (bytes.length > limit) throw new MailError("The attachment is too large.");
        return { type: part.type, bytes };
      });
    },
    async append(path, raw, flags) {
      return open(path, false, async mailbox => {
        const result = await client.append(path, raw, flags);
        return result?.uid ? key(path, result.uidValidity ?? mailbox.uidValidity, result.uid) : undefined;
      });
    },
    // Moves never expunge outside the move itself, so nothing is deleted permanently.
    async move(id, path) {
      return at(id, false, async uid => {
        const result = await client.messageMove(String(uid), path, { uid: true });
        if (!result) throw new MailError("Could not move the message.");
        const moved = result.uidMap?.get(uid);
        return moved && result.uidValidity ? key(path, result.uidValidity, moved) : null;
      });
    },
    async flag(id, flags) {
      return at(id, false, async uid => {
        const set = Object.keys(flags).filter(flag => flags[flag]);
        const unset = Object.keys(flags).filter(flag => !flags[flag]);
        if (set.length) await client.messageFlagsAdd(String(uid), set, { uid: true });
        if (unset.length) await client.messageFlagsRemove(String(uid), unset, { uid: true });
      });
    },
    // Sends the stored bytes unchanged. notSent marks failures where SMTP never accepted the message.
    async send(envelope, raw) {
      const pass = ctx.secret("smtpPasswordEnv");
      if (!pass) throw Object.assign(new SignIn(), { notSent: true });
      const transport = libs.createTransport({
        host: config.smtpHost, port: config.smtpPort, secure: config.smtpTls === "tls",
        requireTLS: config.smtpTls === "starttls", auth: { user: config.smtpUsername, pass },
        connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000, logger: false,
      });
      try {
        return await transport.sendMail({ envelope, raw });
      } catch (error) {
        if (error?.code === "EAUTH") throw Object.assign(new SignIn(), { notSent: true });
        if (["ECONNECTION", "EDNS", "ETLS", "EENVELOPE"].includes(error?.code)) {
          throw Object.assign(new MailError("Sending failed."), { notSent: true });
        }
        throw Object.assign(new MailError("Sending may have failed. Check Sent."), { unknown: true });
      } finally {
        transport.close();
      }
    },
  };
}

export function compose({ from, to, subject, text, date }) {
  return new MailComposer({ from, to, subject, text, date }).compile().build();
}

export function provider(config, ctx, libs = { ImapFlow, createTransport }) {
  const server = new McpServer({ name: "mail", version: "1" });
  function tool(name, access, description, inputSchema, handler) {
    server.registerTool(name, {
      description, inputSchema,
      ...(access === "read" ? { annotations: { readOnlyHint: true } } : { _meta: { "nostreka/class": access } }),
    }, async args => {
      let mail;
      try {
        mail = await session(config, ctx, libs);
        const data = await handler(mail, args);
        const text = JSON.stringify(data);
        return { content: [{ type: "text", text }], structuredContent: JSON.parse(text) };
      } catch (error) {
        const signIn = error instanceof SignIn || error?.authenticationFailed === true;
        const text = signIn ? new SignIn().message : error instanceof MailError ? error.message : "Mail operation failed.";
        return { isError: true, content: [{ type: "text", text }],
          ...((signIn || error?.unknown) && { _meta: { "nostreka/status": signIn ? "needs_sign_in" : "unknown" } }) };
      } finally {
        await mail?.close();
      }
    });
  }

  // IMAP keeps no history to read back by time, so change_token journals the INBOX UID ranges that
  // arrived since its last call. A new UIDVALIDITY invalidates every recorded UID and starts over.
  function feed(summarize) {
    const journalKey = "inbox.changes";
    tool("change_token", "read", "Read the current mail change token.", {}, async mail => {
      const status = await mail.client.status("INBOX", { uidNext: true, uidValidity: true });
      if (!status?.uidValidity || !status.uidNext) throw new MailError("INBOX status unavailable.");
      const validity = String(status.uidValidity);
      let journal = ctx.state.get(journalKey);
      if (journal?.validity !== validity) {
        journal = { validity, next: status.uidNext, pages: [] };
      } else {
        // Record at most four pages per call. The token then lags and the next call continues.
        const end = Math.min(status.uidNext, journal.next + 4 * FEED_PAGE);
        for (let from = journal.next; from < end; from += FEED_PAGE) {
          const to = Math.min(from + FEED_PAGE, end) - 1;
          journal.pages.push({ at: ctx.now(), version: `${validity}.${to}`, from, to });
        }
        journal.next = Math.max(journal.next, end);
      }
      while (Buffer.byteLength(JSON.stringify(journal)) > 64000) journal.pages.shift();
      ctx.state.set(journalKey, journal);
      return { token: `${journal.validity}.${journal.next}` };
    });
    tool("read_changes", "read", "Read one page of changes in the observation window.", {
      since: z.iso.datetime({ offset: true }), asOf: z.iso.datetime({ offset: true }),
      cursor: z.string().min(1).max(500).optional(),
    }, async (mail, { since, asOf, cursor }) => {
      const { validity, pages = [] } = ctx.state.get(journalKey) ?? {};
      const window = pages.filter(page => page.at > Date.parse(since) && page.at <= Date.parse(asOf));
      const index = cursor ? window.findIndex(page => page.version === cursor) : 0;
      if (index < 0) throw new MailError("Expired mail cursor.");
      if (!window.length) return { records: [] };
      const { from, to, version } = window[index];
      const emails = await mail.open("INBOX", true, async mailbox => String(mailbox.uidValidity) !== validity ? []
        : load(mail.client, (await mail.client.search({ uid: `${from}:${to}` }, { uid: true })) || []));
      const { items, withheld } = summarize(emails);
      return { records: items.map(data => ({ id: data.id, version, available: true, data })), withheld,
        nextCursor: window[index + 1]?.version };
    });
  }
  return { server, tool, feed };
}
