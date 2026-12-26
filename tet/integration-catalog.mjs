// SPDX-License-Identifier: MPL-2.0
import { fail } from "../shared/seszat.mjs";

function google(service, name, scopes, tool, args = {}) {
  return {
    id: "google-" + service, name, provider: "Google", url: "https://" + service + "mcp.googleapis.com/mcp/v1",
    auth: { client: "own", issuer: "https://accounts.google.com", tokenEndpoint: "https://oauth2.googleapis.com/token",
      revocationEndpoint: "https://oauth2.googleapis.com/revoke",
      scopes: ["openid", "email", ...scopes.map(scope => "https://www.googleapis.com/auth/" + scope)],
      params: { access_type: "offline", prompt: "consent" }, guide: "https://nostreka.com/guides/google" },
    test: { tool, args }, manage: { grant: "https://myaccount.google.com/connections" },
  };
}

// `manage` is the provider's page where the person ends a sign-in or a token themselves.
export const catalog = [
  google("gmail", "Gmail", ["gmail.readonly", "gmail.compose", "gmail.modify"], "list_labels"),
  google("calendar", "Google Calendar", ["calendar.readonly", "calendar.events"], "list_calendars", { pageSize: 1 }),
  google("drive", "Google Drive", ["drive.readonly", "drive.file"], "list_recent_files", { pageSize: 1, excludeContentSnippets: true }),
  { id: "github", name: "GitHub", provider: "GitHub", url: "https://api.githubcopilot.com/mcp/",
    auth: { token: true, client: "own", issuer: "https://github.com/login/oauth" },
    test: { tool: "get_me", args: {} }, account: "login",
    manage: { grant: "https://github.com/settings/applications", token: "https://github.com/settings/tokens" } },
  { id: "todoist", name: "Todoist", provider: "Todoist", url: "https://ai.todoist.net/mcp",
    auth: { client: "auto" }, test: { tool: "user-info", args: {} }, account: "email",
    manage: { grant: "https://app.todoist.com/app/settings/integrations" } },
];

export const builtinTests = {
  weather: { tool: "forecast", args: { days: 1 } },
  calendar: { tool: "list_calendars", args: {} },
  mail: { tool: "list_mail_senders", args: {} },
  "home-assistant": { tool: "find_entities", args: { domain: "sun" } },
  microsoft: { tool: "list_folders", args: {} },
};

export const plainText = (value, limit) => typeof value === "string"
  ? value.replace(/<[^<>]*>/g, "").replace(/[\p{C}\s]+/gu, " ").trim().slice(0, limit) : "";

function https(value) {
  const url = typeof value === "string" && value.length <= 2048 && !/[{}]|%7[bd]/i.test(value) && URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url : null;
}

function listing({ server, _meta } = {}) {
  if (_meta?.["io.modelcontextprotocol.registry/official"]?.status !== "active" ||
      !Array.isArray(server?.remotes) || server.remotes.length !== 1 || typeof server.name !== "string" ||
      !/^[\w.-]+\/[\w.-]+$/.test(server.name) || server.name.length > 200) return;
  const [remote] = server.remotes;
  const url = https(remote?.url);
  if (!url || remote.type !== "streamable-http") return;
  const headers = remote.headers ?? [];
  if (!Array.isArray(headers) || headers.length > 1) return;
  const [header] = headers;
  if (headers.length && (!/^authorization$/i.test(header?.name) || !/^Bearer \{[\w.-]+\}$/i.test(header.value))) return;
  const repository = https(server.repository?.url)?.href;
  return { registryName: server.name, title: plainText(server.title, 150) || server.name,
    description: plainText(server.description, 300), url: url.href, host: url.host,
    publisher: server.name.split("/")[0].split(".").reverse().join("."),
    ...(repository && { repository }), needsToken: !!header, untrusted: true };
}

export async function searchRegistry({ query, cursor }, signal, request = fetch) {
  if (typeof query !== "string" || query.trim().length < 3 || query.length > 150 ||
      (cursor != null && (typeof cursor !== "string" || cursor.length > 2048))) {
    fail(400, "Search for at least three characters of a server name.");
  }
  const url = new URL("https://registry.modelcontextprotocol.io/v0.1/servers");
  url.search = new URLSearchParams({ search: query.trim(), version: "latest", limit: "20", cursor: cursor ?? "" });
  try {
    const timeout = AbortSignal.timeout(8000);
    const response = await request(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: "error" });
    if (!response.ok) throw new Error();
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 1024 * 1024) throw new Error();
      chunks.push(chunk);
    }
    const { servers, metadata } = JSON.parse(Buffer.concat(chunks).toString());
    const next = metadata?.nextCursor;
    return { servers: servers.slice(0, 20).filter(Boolean).map(listing).filter(Boolean),
      nextCursor: typeof next === "string" && next.length <= 2048 ? next : null };
  } catch {
    signal?.throwIfAborted();
    fail(502, "The MCP Registry could not answer this search.");
  }
}
