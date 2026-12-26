// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isContentAddress } from "../shared/onedrive.mjs";
import { Failure, fileTools, result } from "./integration-onedrive.mjs";

// Built-in Microsoft account integration: files, folders and photos in a personal account's OneDrive.
export const kind = "microsoft";
export const title = "OneDrive";
export const fields = []; // Signing in is all a person needs.

// The application (client) ID of the Nostreka AI app for personal Microsoft accounts. It is not a secret. A sign-in here
// uses it as a public client, with PKCE and no secret, and so does every refresh of that grant. A managed entry may name
// the same app with its secret. Each grant is refreshed the way it was issued. HOST.md describes the registration.
const CLIENT_ID = "38a2b526-fc7b-4e6e-be13-7f215aad9a5c";

const login = "https://login.microsoftonline.com/consumers/oauth2/v2.0";
const tokenUrl = `${login}/token`;
// Issuer of ID tokens for personal Microsoft accounts (the consumers tenant).
const consumersIssuer = "https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0";
const graph = "https://graph.microsoft.com";
const graphApi = `${graph}/v1.0`;
const readScope = "https://graph.microsoft.com/Files.Read", writeScope = "https://graph.microsoft.com/Files.ReadWrite";
const photoFields = "id,name,webUrl,folder,image,photo,file,remoteItem";
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const pageBudget = 60, scanMillis = 20_000, maxPhotos = 12, maxPreviews = 3, maxImageBytes = 256 * 1024;
const signInAgain = "Sign in to the Microsoft account again.";
const differentAccount = "This Microsoft grant belongs to a different account than the one connected here.";

export const signIn = {
  clientId: CLIENT_ID,
  issuer: consumersIssuer,
  authorizationEndpoint: `${login}/authorize`,
  tokenEndpoint: tokenUrl,
  scopes: [writeScope, "offline_access", "openid"],
  params: { prompt: "select_account" },
  profile: { tool: "file_details", args: {}, account: "owner" },
  provider: "Microsoft",
  manage: { grant: "https://account.live.com/consent/Manage" },
};
// Tools whose result is an address for a file's contents. Only a host's own command receives it.
export const transfers = ["download_file", "upload_file"];

const envName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/);
const settingsSchema = z.strictObject({
  clientId: z.guid(),
  clientSecretEnv: envName.optional(),
  tenant: z.literal("consumers").default("consumers"),
  initialGrantEnv: envName.optional(),
});

// A person's own entry has no settings: it signs in with Nostreka's client. A managed entry brings its own.
export function settings(input) {
  if (!Object.keys(input).length) return {};
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success)
    throw new Error('Microsoft settings take clientId and optional clientSecretEnv, tenant "consumers" and initialGrantEnv.');
  return parsed.data;
}

const id = z.string().min(1).max(500);
const item = z.object({
  id,
  name: z.string(),
  webUrl: z.url().optional(),
  folder: z.object({}).optional(),
  image: z.object({}).optional(),
  file: z.object({ mimeType: z.string().optional() }).optional(),
  photo: z.object({ takenDateTime: z.string().optional() }).optional(),
  remoteItem: z.unknown().optional(),
});
const page = z.object({ value: z.array(item), "@odata.nextLink": z.url().optional() });
const located = z.object({ parentReference: z.object({ driveId: z.string().optional(), id: z.string().optional() }).optional() });
const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  id_token: z.string().min(1).optional(),
  expires_in: z.coerce.number().positive(),
  scope: z.string().optional(),
});
// The old Tet's vault entry, which the operator may copy as the initial grant.
const oldGrant = z.object({
  refreshToken: z.string().min(1),
  subject: z.string().min(1).optional(),
  folder: z.object({ driveId: id, id, name: z.string() }).optional(),
});

const enc = encodeURIComponent;
const fingerprint = value => createHash("sha256").update(value).digest("base64url");
const lower = value => value?.toLowerCase();

function failure(error) {
  const known = error instanceof Failure;
  return {
    isError: true,
    content: [{ type: "text", text: known ? error.message : "Microsoft OneDrive is unavailable right now." }],
    _meta: { ...(known && error.signIn && { "nostreka/status": "needs_sign_in" }),
      "nostreka/error": known && (error.signIn ? 401 : error.status) || 502 },
  };
}

// The ID token comes straight from the token endpoint over TLS, so issuer, audience and expiry
// are checked without a signature (OpenID Connect Core 3.1.3.7).
function idSubject(token, clientId, now) {
  let claims;
  try {
    claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  } catch {}
  if (claims?.iss !== consumersIssuer || claims.aud !== clientId || !(claims.exp * 1000 > now) ||
      typeof claims.sub !== "string" || !claims.sub)
    throw new Failure("Microsoft returned an invalid account identity.");
  return claims.sub;
}

function parseSeed(value) {
  if (!value.startsWith("{")) return /^\S+$/.test(value) ? { refreshToken: value } : undefined;
  try {
    const grant = oldGrant.parse(JSON.parse(value));
    return {
      refreshToken: grant.refreshToken,
      subject: grant.subject,
      folder: grant.folder && { driveId: grant.folder.driveId, folderId: grant.folder.id, name: grant.folder.name },
    };
  } catch {}
}

const grants = (scope, name) => !!scope?.split(/\s+/).some(entry => name.test(entry));
const reads = /(^|\/)Files\.(Read|ReadWrite)(\.All)?$/, writes = /(^|\/)Files\.ReadWrite(\.All)?$/;
const refusals = ["invalid_grant", "interaction_required", "consent_required", "login_required"];

// State keys of a managed entry: grant { refreshToken, accessToken?, expiresAt?, write? }, subject (bound ID token `sub`),
// seed (fingerprint of the last consumed initial grant) and folder { driveId, folderId, name }.
function account(config, ctx) {
  // Seed only when no grant is stored, and never twice from the same value: the variable stays set
  // after the switch window while the stored grant rotates away from it.
  function seed() {
    const value = config.initialGrantEnv && ctx.secret("initialGrantEnv");
    if (!value || ctx.state.get("seed") === fingerprint(value)) return undefined;
    ctx.state.set("seed", fingerprint(value));
    const seeded = parseSeed(value);
    if (!seeded) throw new Failure(`The initial Microsoft grant is malformed. ${signInAgain}`, { signIn: true });
    const bound = ctx.state.get("subject");
    if (seeded.subject && bound && seeded.subject !== bound) throw new Failure(differentAccount, { signIn: true });
    if (seeded.subject && !bound) ctx.state.set("subject", seeded.subject);
    if (seeded.folder && !ctx.state.get("folder")) ctx.state.set("folder", seeded.folder);
    const grant = { refreshToken: seeded.refreshToken };
    ctx.state.set("grant", grant);
    return grant;
  }

  // Neither token of a stored grant may come back in a result, whatever Microsoft echoes.
  function hidden(grant) {
    for (const token of [grant?.refreshToken, grant?.accessToken]) if (token) ctx.hide(token);
    return grant;
  }

  async function refresh(grant) {
    if (!config.clientId) throw new Failure("This managed Microsoft entry has no clientId.");
    const secret = config.clientSecretEnv && ctx.secret("clientSecretEnv");
    if (config.clientSecretEnv && !secret) throw new Failure("The Microsoft client secret is not configured on the home.");
    const ask = async scope => {
      const response = await ctx.fetch(tokenUrl, {
        method: "POST",
        redirect: "error",
        body: new URLSearchParams({
          client_id: config.clientId,
          ...(secret && { client_secret: secret }),
          grant_type: "refresh_token",
          refresh_token: grant.refreshToken,
          scope: `openid offline_access ${scope}`,
        }),
      });
      const payload = await response.json().catch(() => undefined);
      return { response, payload, code: typeof payload?.error === "string" ? payload.error : "" };
    };
    // Older grants allow only reading, and Microsoft refuses a scope the person never accepted. That refusal doesn't
    // spend the refresh token, so only a refused read means that the grant is gone.
    let answer = await ask(grant.write === false ? readScope : writeScope);
    const readOnly = grant.write === false || [...refusals, "invalid_scope"].includes(answer.code);
    if (readOnly && grant.write !== false) answer = await ask(readScope);
    const { response, payload, code } = answer;
    if (!response.ok) {
      if (refusals.includes(code)) {
        ctx.state.set("grant", undefined);
        throw new Failure(`Microsoft revoked or expired the grant. ${signInAgain}`, { signIn: true });
      }
      throw new Failure(`Microsoft sign-in returned HTTP ${response.status}${/^[a-z_]{1,60}$/.test(code) ? ` (${code})` : ""}.`);
    }
    const token = tokenResponse.safeParse(payload);
    if (!token.success) throw new Failure("Microsoft sign-in returned an unexpected response.");
    const bound = ctx.state.get("subject");
    const subject = token.data.id_token ? idSubject(token.data.id_token, config.clientId, ctx.now()) : bound;
    if (!subject) throw new Failure(`Microsoft returned no account identity. ${signInAgain}`, { signIn: true });
    if (bound && subject !== bound) {
      ctx.state.set("grant", undefined);
      throw new Failure(differentAccount, { signIn: true });
    }
    if (!bound) ctx.state.set("subject", subject);
    // Persist the rotated refresh token before anything else can fail.
    const next = {
      refreshToken: token.data.refresh_token ?? grant.refreshToken,
      accessToken: token.data.access_token,
      expiresAt: ctx.now() + token.data.expires_in * 1000,
      ...(readOnly ? { write: false } : grants(token.data.scope, writes) && { write: true }),
    };
    ctx.state.set("grant", hidden(next));
    if (token.data.scope && !grants(token.data.scope, reads))
      throw new Failure("The Microsoft grant does not allow reading files. Sign in again and allow it.", { signIn: true });
    return next.accessToken;
  }

  // Refreshes run one at a time and recheck the stored grant, so concurrent operations never spend the same
  // rotating refresh token: a waiter uses the access token the refresh before it stored.
  async function accessToken(rejected) {
    if (ctx.signIn) {
      try {
        return await ctx.signIn.token(rejected);
      } catch (error) {
        if (error.status === 401) throw new Failure(signInAgain, { signIn: true });
        throw new Failure("Microsoft sign-in is unavailable right now.");
      }
    }
    const fresh = grant => grant?.accessToken && grant.accessToken !== rejected && grant.expiresAt > ctx.now() + 60_000;
    const stored = hidden(ctx.state.get("grant"));
    if (fresh(stored)) return stored.accessToken;
    return ctx.lock("grant", async () => {
      const grant = hidden(ctx.state.get("grant") ?? seed());
      if (!grant?.refreshToken) throw new Failure(signInAgain, { signIn: true });
      return fresh(grant) ? grant.accessToken : refresh(grant);
    });
  }

  async function requireWrite() {
    await accessToken();
    if (ctx.signIn ? grants(ctx.signIn.scope(), writes) : ctx.state.get("grant")?.write) return;
    throw new Failure(ctx.signIn
      ? "This sign-in can only read OneDrive. Sign in again in Integrations for full access."
      : "This connection can only read OneDrive. For full access, add OneDrive in Integrations and sign in again there.", { status: 403 });
  }

  // Sends the Graph credential to Graph only. One 401 forces a refresh and a single retry. A 403 speaks of the grant,
  // unless `items` says that the caller explains it as a refusal for this one file or folder.
  async function request(target, redirect = "error", { items, headers, ...init } = {}) {
    const url = new URL(target);
    if (url.origin !== graph || !url.pathname.startsWith("/v1.0/") || url.username || url.password)
      throw new Failure("Microsoft Graph returned an unexpected address.");
    let token;
    for (let attempt = 0; ; attempt++) {
      token = await accessToken(attempt > 0 ? token : undefined);
      const response = await ctx.fetch(url, { ...init, headers: { ...headers, authorization: `Bearer ${token}` }, redirect });
      if (response.status !== 401 && (response.status !== 403 || items)) return response;
      await response.body?.cancel();
      if (response.status === 403 || attempt > 0) throw new Failure(`Microsoft refused the grant. ${signInAgain}`, { signIn: true });
    }
  }

  async function read(target, schema) {
    const response = await request(target);
    if (!response.ok) {
      await response.body?.cancel();
      const retry = response.status === 429 && response.headers.get("retry-after");
      throw new Failure(
        `Microsoft Graph returned HTTP ${response.status}${/^\d{1,6}$/.test(retry) ? `, retry after ${retry} seconds` : ""}.`,
        { status: response.status },
      );
    }
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new Failure("Microsoft Graph returned an unexpected response.");
    return parsed.data;
  }

  // Whose OneDrive this is, so that nothing remembered for one account is used for another.
  const subject = () => (ctx.signIn ? ctx.signIn.subject() : ctx.state.get("subject")) ?? null;

  return { accessToken, requireWrite, request, read, subject };
}

export function createServer(config, ctx) {
  const access = account(config, ctx);
  const { accessToken, request, read } = access;
  const server = new McpServer({ name: "nostreka-microsoft", version: "1" });
  const tool = (name, spec, run) =>
    server.registerTool(name, spec, async args => {
      try {
        return await run(args);
      } catch (error) {
        return failure(error);
      }
    });

  const children = (driveId, folderId) =>
    `${graphApi}/drives/${enc(driveId)}/${folderId ? `items/${enc(folderId)}` : "root"}/children`;

  async function personalDrive() {
    const drive = await read(`${graphApi}/me/drive?$select=id,driveType`, z.object({ id, driveType: z.string() }));
    if (drive.driveType !== "personal") throw new Failure("Connect a personal Microsoft account with a personal OneDrive.");
    return drive.id;
  }

  // Previews are fetched by ID, and IDs survive moves, so the item's parent must still be a folder
  // of the selected subtree. The Graph credential never follows a redirect to the content host.
  async function thumbnail(folder, itemId, inside) {
    const base = `${graphApi}/drives/${enc(folder.driveId)}/items/${enc(itemId)}`;
    const { parentReference: parent } = await read(`${base}?$select=id,parentReference`, located);
    if (lower(parent?.driveId) !== lower(folder.driveId) || !inside.has(lower(parent?.id))) return undefined;
    let response = await request(`${base}/thumbnails/0/medium/content`, "manual");
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      // Graph answers a thumbnail with the bytes or a redirect to Microsoft's content hosts.
      if (!isContentAddress(location)) return undefined;
      response = await ctx.fetch(new URL(location), { redirect: "error" });
    }
    const mimeType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!response.ok || !imageTypes.has(mimeType)) {
      await response.body?.cancel();
      return undefined;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > maxImageBytes) return undefined;
    return { type: "image", data: bytes.toString("base64"), mimeType };
  }

  tool("list_folders", {
    title: "List OneDrive folders",
    description: "List folders in the owner's personal OneDrive, at the top level or inside folderId. Use a returned folderId to browse further.",
    inputSchema: {
      folderId: id.optional().describe("Folder to list; omit for the top level."),
      cursor: z.url().max(4000).optional().describe("nextCursor from the previous page of the same folder."),
    },
    annotations: { readOnlyHint: true },
  }, async ({ folderId, cursor }) => {
    const address = children(await personalDrive(), folderId);
    if (cursor && new URL(cursor).pathname !== new URL(address).pathname)
      throw new Failure("This page cursor belongs to a different folder.");
    const listed = await read(cursor ?? `${address}?$select=${photoFields}&$top=100`, page);
    const selected = ctx.state.get("folder");
    return result({
      folders: listed.value.filter(entry => entry.folder && !entry.remoteItem).map(entry => ({ folderId: entry.id, name: entry.name })),
      ...(listed["@odata.nextLink"] && { nextCursor: listed["@odata.nextLink"] }),
      ...(selected && { selected: { folderId: selected.folderId, name: selected.name } }),
    });
  });

  tool("select_photo_folder", {
    title: "Select the OneDrive photo folder",
    description: "Remember the folder the owner chose for photo searches. Pass its exact folderId from list_folders.",
    inputSchema: { folderId: id },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { "nostreka/class": "act" },
  }, async ({ folderId }) => {
    const driveId = await personalDrive();
    const folder = await read(`${graphApi}/drives/${enc(driveId)}/items/${enc(folderId)}?$select=${photoFields}`, item);
    if (!folder.folder || folder.remoteItem) throw new Failure("Choose a normal folder in your own OneDrive.");
    ctx.state.set("folder", { driveId, folderId: folder.id, name: folder.name });
    return result({ folder: folder.name, folderId: folder.id });
  });

  tool("find_photos", {
    title: "Find OneDrive photos",
    description: "Find photos in the selected OneDrive folder and its subfolders by a name fragment and/or inclusive capture dates (YYYY-MM-DD, home time zone). Returns up to 12 OneDrive links and up to 3 previews.",
    inputSchema: {
      query: z.string().trim().min(1).max(200).optional().describe("Part of the file name."),
      from: z.iso.date().optional().describe("First capture date."),
      through: z.iso.date().optional().describe("Last capture date."),
    },
    annotations: { readOnlyHint: true },
  }, async ({ query, from, through }) => {
    if ((!query && !from && !through) || (from && through && from > through))
      throw new Failure("Give a photo name or a valid date range.");
    await accessToken(); // a seeded grant can carry the folder selected in the old Tet
    const folder = ctx.state.get("folder");
    if (!folder) throw new Failure("Ask which OneDrive folder to use, then select it before searching.");
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: ctx.timeZone, dateStyle: "short" });
    const name = query?.toLowerCase();
    const matchesFilter = entry => {
      if (!(entry.image || entry.photo || entry.file?.mimeType?.startsWith("image/"))) return false;
      if (name && !entry.name.toLowerCase().includes(name)) return false;
      if (!from && !through) return true;
      const taken = Date.parse(entry.photo?.takenDateTime ?? "");
      if (!Number.isFinite(taken)) return false;
      const date = day.format(taken);
      return !(from && date < from) && !(through && date > through);
    };

    const queue = [folder.folderId], inside = new Set([lower(folder.folderId)]), matches = [];
    const started = ctx.now();
    let requests = 0, stoppedBy;
    scan: while (queue.length) {
      const folderId = queue.shift();
      let next = `${children(folder.driveId, folderId)}?$select=${photoFields}&$top=100`;
      while (next) {
        if (requests++ === pageBudget || ctx.now() - started > scanMillis) {
          stoppedBy = "budget";
          break scan;
        }
        let listed;
        try {
          listed = await read(next, page);
        } catch (error) {
          if ([429, 503, 504].includes(error.status)) {
            stoppedBy = "throttled";
            break scan;
          }
          if (error.status === 404 && folderId === folder.folderId)
            throw new Failure("The selected OneDrive folder no longer exists. Select a folder again.");
          if (error.status === 404) break; // a subfolder removed during the scan
          throw error;
        }
        next = listed["@odata.nextLink"];
        for (const entry of listed.value) {
          if (entry.remoteItem) continue; // shortcuts lead outside the selected subtree
          if (entry.folder) {
            if (!inside.has(lower(entry.id))) {
              inside.add(lower(entry.id));
              queue.push(entry.id);
            }
            continue;
          }
          if (!matchesFilter(entry)) continue;
          if (matches.length === maxPhotos) {
            stoppedBy = "limit";
            break scan;
          }
          matches.push(entry);
        }
      }
    }

    const previews = await Promise.all(
      matches.slice(0, maxPreviews).map(match => thumbnail(folder, match.id, inside).catch(() => undefined)),
    );
    const images = [];
    const photos = matches.map((match, index) => {
      if (previews[index]) images.push(previews[index]);
      return {
        name: match.name,
        ...(match.photo?.takenDateTime && { takenAt: match.photo.takenDateTime }),
        ...(match.webUrl && { url: match.webUrl }),
        ...(previews[index] && { preview: images.length }),
      };
    });
    // partial: the scan stopped early (more matches, request budget or throttling), so more photos may exist.
    return result({ folder: folder.name, photos, partial: Boolean(stoppedBy), ...(stoppedBy && { stoppedBy }) }, images);
  });

  fileTools(tool, access, ctx);
  return server;
}
