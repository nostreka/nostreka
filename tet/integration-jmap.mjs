// SPDX-License-Identifier: MPL-2.0
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const schema = z.strictObject({
  protocol: z.literal("jmap"),
  sessionUrl: z.url({ protocol: /^https$/ }),
  tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  accountId: z.string().min(1).optional(),
});

export function settings(input) {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error("Invalid JMAP settings.");
  const url = new URL(result.data.sessionUrl);
  if (url.username || url.password || url.search || url.hash) throw new Error("Invalid JMAP session URL.");
  return { ...result.data, sessionUrl: url.href };
}

export class JmapError extends Error {}
export class SignIn extends JmapError {
  constructor() { super("Sign in to JMAP again."); }
}

const core = "urn:ietf:params:jmap:core";
const submission = "urn:ietf:params:jmap:submission";

async function connect(config, ctx, kind) {
  const token = ctx.secret("tokenEnv");
  if (!token) throw new SignIn();
  const origin = new URL(config.sessionUrl).origin;
  async function send(target, body, options) {
    const url = new URL(target, config.sessionUrl);
    if (url.origin !== origin || url.username || url.password) throw new JmapError("Unexpected JMAP origin.");
    const response = await ctx.fetch(url.href, {
      method: body ? "POST" : "GET", redirect: "manual",
      headers: { Authorization: "Bearer " + token, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body), ...options,
    });
    if ([401, 403].includes(response.status)) throw new SignIn();
    return { url, response };
  }
  async function request(target, body, redirects = 0) {
    const { url, response } = await send(target, body);
    const location = response.headers.get("location");
    if (!body && location && response.status >= 300 && response.status < 400 && redirects < 3) {
      return request(new URL(location, url), undefined, redirects + 1);
    }
    if (!response.ok) throw new JmapError("JMAP request failed.");
    return response.json();
  }
  const session = await request(config.sessionUrl);
  const capability = "urn:ietf:params:jmap:" + (kind === "mail" ? "mail" : "calendars");
  const accountId = config.accountId ?? session.primaryAccounts?.[capability];
  if (!accountId || !session.apiUrl) throw new JmapError("JMAP account unavailable.");
  async function call(method, args = {}) {
    const using = [core, capability];
    if (/^(Identity|EmailSubmission)\//.test(method)) using.push(submission);
    const result = await request(session.apiUrl, { using, methodCalls: [[method, { accountId, ...args }, "0"]] });
    const [name, data] = result.methodResponses[0];
    if (name !== method || data.accountId !== accountId) throw new JmapError(method + " failed.");
    return data;
  }
  // Downloads one blob of exactly this size. The sender chose the attachment's name and type, so neither goes in the URL.
  call.download = async (blobId, size) => {
    if (!session.downloadUrl) throw new JmapError("JMAP downloads unavailable.");
    const values = { accountId, blobId, name: "attachment", type: "application/octet-stream" };
    const target = session.downloadUrl.replace(/\{(\w+)\}/g, (_, name) => encodeURIComponent(values[name] ?? ""));
    const { response } = await send(target, undefined, { maxBytes: size });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new JmapError("Could not download the attachment.");
    }
    const bytes = await response.arrayBuffer().then(Buffer.from, () => undefined);
    if (bytes?.length !== size) throw new JmapError("The attachment download was incomplete or too large.");
    return bytes;
  };
  return call;
}

export function clip(value, limit) {
  return value?.length > limit ? value.slice(0, limit) + "… [truncated]" : value;
}

export function provider(kind, config, ctx) {
  const server = new McpServer({ name: kind, version: "1" });
  function tool(name, access, description, inputSchema, handler) {
    server.registerTool(name, {
      description, inputSchema,
      ...(access === "read" ? { annotations: { readOnlyHint: true } } : { _meta: { "nostreka/class": access } }),
    }, async args => {
      try {
        const data = await handler(await connect(config, ctx, kind), args);
        const text = JSON.stringify(data);
        return { content: [{ type: "text", text }], structuredContent: JSON.parse(text) };
      } catch (error) {
        const text = error instanceof JmapError ? error.message : "JMAP operation failed.";
        const status = error instanceof SignIn ? "needs_sign_in" : error?.unknown && "unknown";
        return { isError: true, content: [{ type: "text", text }], ...(status && { _meta: { "nostreka/status": status } }) };
      }
    });
  }

  // Journal compact change IDs when observing the token. Fetching /changes only
  // at read time would include edits made after asOf, and break page retries.
  function feed(type, summarize) {
    const key = type + ".changes";
    tool("change_token", "read", "Read the current JMAP change token.", {}, async call => {
      const journal = ctx.state.get(key) ?? { pages: [] };
      if (!journal.state) {
        const { state } = await call(type + "/get", { ids: [], properties: ["id"] });
        if (!state || state.length > 500) throw new JmapError("Invalid JMAP state.");
        journal.state = state;
      } else {
        for (let i = 0; i < 5; i++) {
          const page = await call(type + "/changes", { sinceState: journal.state, maxChanges: 10 });
          const version = page.newState;
          if (!version || version.length > 500 || (page.hasMoreChanges && version === journal.state)) {
            throw new JmapError("Invalid JMAP change page.");
          }
          journal.state = version;
          const ids = type === "Email" ? page.created : [...page.created, ...page.updated];
          const deleted = type === "Email" ? [] : page.destroyed;
          if (ids.length || deleted.length) journal.pages.push({ at: ctx.now(), version, ids, deleted });
          if (!page.hasMoreChanges) break;
        }
      }
      while (Buffer.byteLength(JSON.stringify(journal)) > 64000) journal.pages.shift();
      ctx.state.set(key, journal);
      return { token: journal.state };
    });
    tool("read_changes", "read", "Read one page of changes in the observation window.", {
      since: z.iso.datetime({ offset: true }), asOf: z.iso.datetime({ offset: true }),
      cursor: z.string().min(1).max(500).optional(),
    }, async (call, { since, asOf, cursor }) => {
      const { pages = [] } = ctx.state.get(key) ?? {};
      const window = pages.filter(page => page.at > Date.parse(since) && page.at <= Date.parse(asOf));
      const index = cursor ? window.findIndex(page => page.version === cursor) : 0;
      if (index < 0) throw new JmapError("Expired JMAP cursor.");
      if (!window.length) return { records: [] };
      const { ids, deleted, version } = window[index];
      const { items, withheld } = ids.length ? await summarize(call, ids) : { items: [] };
      const records = items.map(data => ({ id: data.id, version, available: true, data }));
      for (const id of deleted) records.push({ id, version, available: false, data: null });
      return { records, withheld, nextCursor: window[index + 1]?.version };
    });
  }
  return { server, tool, feed };
}
