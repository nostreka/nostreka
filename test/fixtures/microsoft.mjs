// SPDX-License-Identifier: MPL-2.0
// A local stand-in for Microsoft: the sign-in endpoints, the part of Graph the OneDrive tools use, and the hosts that
// serve downloads and take uploads. File contents live in `dir`, so a file over 1 GB needs no memory. Requests arrive
// at /<hostname>/<path>, where microsoft-fetch.mjs sends them.
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { quickXor } from "../../build/seszat/tet/backup-points.mjs";

export const issuer = "https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0";
const graph = "https://graph.microsoft.com/v1.0", part = 320 * 1024;

export async function fakeMicrosoft(dir, { clientId, secret, now = Date.now, sub = "SUB-K", port = 0 }) {
  // Tokens, codes and addresses handed out. None may show up in a result, an error or a log.
  const secrets = new Set();
  const issue = prefix => {
    const value = `${prefix}-${randomBytes(12).toString("hex")}`;
    secrets.add(value);
    return value;
  };
  const codes = new Map(), refresh = new Map(), access = new Map(), downloads = new Map(), uploads = new Map(), monitors = new Map();
  const items = new Map(), requests = [];
  let count = 0, revision = 0;
  const fake = { items, requests, secrets, uploads, sub, revoked: false, granted: undefined, throttle: 0,
    // One-shot faults: cut a download or an upload part after so many bytes, or lose the answer to the last part.
    cutDownload: 0, cutUpload: 0, loseLast: false, beforeLast: undefined,
    // sameSecond is the time of every save in the history. onPart(from) runs before a part is stored, onSession() before a new session is answered. contentHost serves them.
    sameSecond: undefined, onPart: undefined, onSession: undefined, contentHost: undefined };
  let saved = 0; // Every save gets its own time in the version history.
  const save = item => (item.saves ??= []).push(saved = Math.max(saved + 1, now()));

  function add({ name, parent = "ROOT", content, folder = content === undefined, drive = "D1", remote, id = `${drive}!${++count}` }) {
    const item = { id, name, parent, folder, drive, remote, path: join(dir, id.replace("!", "-")), etag: `"{${id}},${++revision}"`, modified: new Date(now()).toISOString() };
    if (!folder && !remote) {
      fs.writeFileSync(item.path, content);
      save(item);
    }
    items.set(id, item);
    return item;
  }
  fake.add = add;
  fake.edit = (id, content) => {
    const item = items.get(id);
    fs.writeFileSync(item.path, content);
    save(item);
    item.etag = `"{${id}},${++revision}"`;
  };
  fake.content = id => fs.readFileSync(items.get(id).path);
  add({ id: "ROOT", name: "root", parent: null });
  add({ id: "ROOT2", name: "root", parent: null, drive: "D2" });
  const children = id => [...items.values()].filter(item => item.parent === id);
  const child = (parent, name) => children(parent).find(item => item.name.toLowerCase() === name.toLowerCase());
  const size = item => item.folder ? children(item.id).reduce((sum, next) => sum + size(next), 0) : item.remote ? 0 : fs.statSync(item.path).size;
  const where = item => item.parent?.startsWith("ROOT") ? "/drive/root:" : `${where(items.get(item.parent))}/${encodeURIComponent(items.get(item.parent).name)}`;
  const hashes = item => {
    if (size(item) > 1e7) return undefined;
    const hash = quickXor();
    hash.update(fs.readFileSync(item.path));
    return { quickXorHash: hash.digest() };
  };
  const view = item => ({ id: item.id, name: item.name, size: size(item), eTag: item.etag, webUrl: `https://onedrive.live.com/?id=${item.id}`,
    lastModifiedDateTime: item.modified, ...(!item.parent && { root: {} }), parentReference: { driveId: item.drive, ...(item.parent && { id: item.parent, path: where(item) }) },
    ...(item.remote ? { remoteItem: { id: item.remote, folder: items.get(item.remote).folder ? {} : undefined, parentReference: { driveId: items.get(item.remote).drive } } }
      : item.folder ? { folder: { childCount: children(item.id).length } } : { file: { mimeType: item.name.endsWith(".txt") ? "text/plain" : "application/octet-stream", hashes: hashes(item) } }) });

  const fail = (status, code, headers) => ({ status, body: { error: { code, message: `private detail about ${code}` } }, headers });
  function tokens(grant) {
    const accessToken = issue("AT"), refreshToken = issue("RT");
    access.set(accessToken, { ...grant, until: now() + 3600_000 });
    refresh.set(refreshToken, grant);
    const claims = { iss: issuer, aud: clientId, sub: grant.sub, exp: Math.floor(now() / 1000) + 3600 };
    return { body: { token_type: "Bearer", scope: grant.scope, expires_in: 3600, access_token: accessToken, refresh_token: refreshToken,
      id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` } };
  }

  function login(path, query, form) {
    if (path === "/consumers/oauth2/v2.0/authorize") {
      if (query.get("client_id") !== clientId || query.get("code_challenge_method") !== "S256") return fail(400, "invalid_request");
      const code = issue("CODE");
      codes.set(code, { challenge: query.get("code_challenge"), redirect: query.get("redirect_uri"),
        scope: fake.granted ?? query.get("scope").split(" ").filter(scope => scope !== "offline_access").join(" ") });
      const target = new URL(query.get("redirect_uri"));
      target.search = new URLSearchParams({ code, state: query.get("state") });
      return { status: 302, headers: { location: target.href } };
    }
    const refuse = error => ({ status: 400, body: { error, error_description: "private detail" } });
    // One app in two roles: a grant from the public sign-in never comes with the secret, a carried-over one always does.
    const known = refresh.get(form.get("refresh_token"));
    if (form.get("client_id") !== clientId || (form.get("client_secret") ?? undefined) !== (known?.confidential ? secret : undefined)) return { status: 401, body: { error: "invalid_client" } };
    if (form.get("grant_type") === "authorization_code") {
      const code = codes.get(form.get("code"));
      codes.delete(form.get("code"));
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!code || code.challenge !== challenge || code.redirect !== form.get("redirect_uri")) return refuse("invalid_grant");
      return tokens({ scope: code.scope, sub: fake.sub });
    }
    const grant = known;
    if (!grant || fake.revoked) return refuse("invalid_grant");
    // A scope the person never accepted is refused without spending the token. An accepted one retires it here.
    if (form.get("scope")?.includes("ReadWrite") && !grant.scope.includes("ReadWrite")) return refuse("consent_required");
    refresh.delete(form.get("refresh_token"));
    return tokens(grant);
  }
  fake.seed = (scope, who = fake.sub) => {
    const token = issue("RT");
    refresh.set(token, { scope, sub: who, confidential: !!secret });
    return token;
  };

  function listing(all, url) {
    const from = Number(url.searchParams.get("$skiptoken") ?? 0), top = Number(url.searchParams.get("$top") ?? 200);
    const next = new URL(url);
    next.searchParams.set("$skiptoken", from + top);
    return { body: { value: all.slice(from, from + top).map(view), ...(from + top < all.length && { "@odata.nextLink": next.href }) } };
  }

  async function api(method, url, headers, body) {
    const token = access.get(headers.authorization?.replace("Bearer ", ""));
    if (!token || token.until <= now() || fake.revoked) return fail(401, "InvalidAuthenticationToken");
    if (fake.throttle && fake.throttle--) return fail(429, "activityLimitReached", { "retry-after": "1" });
    if (method !== "GET" && !token.scope.includes("ReadWrite")) return fail(403, "accessDenied");
    const path = url.pathname.replace("/v1.0", "").replace(/^\/me\/drive(?=$|\/)/, "/drives/D1");
    if (path === "/drives/D1") return { body: { id: "D1", driveType: "personal", owner: { user: { displayName: "Test Person" } }, quota: { used: 1, remaining: 2, total: 3 } } };
    const [, drive, address, named, action = ""] = /^\/drives\/([^/]+)\/(root|items\/[^/:]+)(?::\/(.*?)(?::|$))?(\/.*)?$/.exec(path) ?? [];
    if (!drive) return fail(400, "invalidRequest");
    let item = items.get(address === "root" ? { D1: "ROOT", D2: "ROOT2" }[drive] : decodeURIComponent(address.slice(6)));
    if (item?.drive !== drive) return fail(404, "itemNotFound");
    const names = named?.split("/").map(decodeURIComponent) ?? [];
    let parent = item;
    for (const name of names) {
      parent = item;
      item = item && child(item.id, name);
    }
    const etag = headers["if-match"];
    if (etag && item?.etag !== etag) return fail(412, "resourceModified");
    if (action === "/createUploadSession" || (action === "/content" && method === "PUT")) {
      const behavior = body?.item?.["@microsoft.graph.conflictBehavior"] ?? url.searchParams.get("@microsoft.graph.conflictBehavior");
      if (item && names.length && behavior === "fail") return fail(409, "nameAlreadyExists");
      const name = names.at(-1);
      if (action === "/content") return { status: 201, body: view(item ?? add({ name, parent: parent.id, content: "", drive })) };
      if (body?.item?.fileSize !== undefined) return fail(400, "invalidRequest"); // As a real personal account does.
      const key = issue("UP");
      const file = join(dir, key);
      fs.writeFileSync(file, "");
      uploads.set(key, { file, received: 0, replaces: names.length ? undefined : item, name, parent: parent.id, drive });
      await fake.onSession?.();
      return { body: { uploadUrl: `https://${fake.contentHost ?? "api.onedrive.com"}/up/${key}?tempauth=1`, expirationDateTime: new Date(now() + 86400_000).toISOString() } };
    }
    if (!item) return fail(404, "itemNotFound");
    if (method === "DELETE") {
      items.delete(item.id);
      item.recycled = true;
      return { status: 204 };
    }
    if (method === "PATCH") {
      const target = body.parentReference?.id ?? item.parent, name = body.name ?? item.name;
      if (child(target, name) && child(target, name) !== item) return fail(409, "nameAlreadyExists");
      Object.assign(item, { parent: target, name, etag: `"{${item.id}},${++revision}"` });
      return { body: view(item) };
    }
    if (action === "/children" && method === "POST") {
      if (child(item.id, body.name)) return fail(409, "nameAlreadyExists");
      return { status: 201, body: view(add({ name: body.name, parent: item.id, drive })) };
    }
    if (action === "/copy") {
      const key = issue("MON"), target = body.parentReference.id, name = body.name ?? item.name;
      const copy = (source, to, as) => {
        const made = add({ name: as, parent: to, drive: body.parentReference.driveId, ...(!source.folder && { content: fs.readFileSync(source.path) }) });
        for (const next of children(source.id)) if (next !== made) copy(next, made.id, next.name);
        return made;
      };
      monitors.set(key, child(target, name) ? { status: "failed", error: { code: "nameAlreadyExists" } } : { status: "completed", resourceId: copy(item, target, name).id });
      return { status: 202, headers: { location: `https://api.onedrive.com/monitor/${key}` } };
    }
    if (action === "/versions") return { body: { value: item.saves.map(at => ({ id: String(at), lastModifiedDateTime: fake.sameSecond ?? new Date(at).toISOString() })).reverse() } };
    if (action === "/children") return listing(children(item.id), url);
    const search = /^\/search\(q='(.*)'\)$/.exec(action);
    if (search) {
      const query = decodeURIComponent(search[1]).replaceAll("''", "'").toLowerCase();
      return listing([...items.values()].filter(next => next.drive === drive && next.parent && (next.name.toLowerCase().includes(query) ||
        (!next.folder && !next.remote && size(next) < 1e6 && fs.readFileSync(next.path, "utf8").toLowerCase().includes(query)))), url);
    }
    // As on a real personal account, "$select" returns the item without its address.
    if (url.searchParams.get("select")?.includes("downloadUrl")) {
      const key = issue("DL");
      downloads.set(key, { path: item.path, uses: 0 });
      return { body: { id: item.id, "@microsoft.graph.downloadUrl": `https://${fake.contentHost ?? "my.microsoftpersonalcontent.com"}/dl/${key}?tempauth=1` } };
    }
    return { body: view(item) };
  }

  async function serveDownload(key, req, res) {
    const entry = downloads.get(key);
    // Every address serves one request, as if it had expired by the next one.
    if (!entry || entry.uses++) return res.writeHead(401).end();
    const total = fs.statSync(entry.path).size, from = Number(/^bytes=(\d+)-$/.exec(req.headers.range)?.[1] ?? 0);
    res.writeHead(from ? 206 : 200, { "content-length": total - from, ...(from && { "content-range": `bytes ${from}-${total - 1}/${total}` }) });
    if (total === from) return res.end();
    const cut = fake.cutDownload;
    fake.cutDownload = 0;
    await pipeline(fs.createReadStream(entry.path, { start: from, ...(cut && { end: from + cut - 1 }) }), res, { end: !cut });
    if (cut) setTimeout(() => res.destroy(), 100);
  }

  async function takeUpload(key, req, res) {
    const session = uploads.get(key);
    const reply = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const state = () => ({ nextExpectedRanges: [`${session.received}-`] });
    if (!session || req.headers.authorization) return reply(session ? 401 : 404, {});
    if (req.method === "GET") return reply(200, state());
    if (req.method === "DELETE") return uploads.delete(key) && res.writeHead(204).end();
    const [, from, to, size] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers["content-range"]).map(Number);
    session.size ??= size;
    const last = to + 1 === size;
    if (from !== session.received || size !== session.size || (!last && (to - from + 1) % part)) return reply(416, {});
    await fake.onPart?.(from);
    if (last) await fake.beforeLast?.();
    let taken = 0;
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
      taken += chunk.length;
      // Only once the upload is under way, so that there is something to resume.
      if (fake.cutUpload && from && taken >= fake.cutUpload) {
        fake.cutUpload = 0;
        return res.destroy();
      }
    }
    fs.appendFileSync(session.file, Buffer.concat(chunks));
    session.received = to + 1;
    if (!last) return reply(202, state());
    uploads.delete(key);
    let item = session.replaces;
    if (!item && child(session.parent, session.name)) return reply(409, { error: { code: "nameAlreadyExists" } });
    if (item) item.etag = `"{${item.id}},${++revision}"`;
    else item = add({ name: session.name, parent: session.parent, content: "", drive: session.drive });
    fs.renameSync(session.file, item.path);
    save(item);
    if (fake.loseLast) {
      fake.loseLast = false;
      return res.destroy();
    }
    reply(201, view(item));
  }

  const server = createServer(async (req, res) => {
    const [, host, rest] = /^\/([^/]+)(\/.*)$/.exec(req.url);
    const url = new URL(rest, `https://${host}`);
    requests.push({ method: req.method, url, authorization: req.headers.authorization });
    try {
      if (url.pathname.startsWith("/dl/")) return await serveDownload(url.pathname.slice(4), req, res);
      if (url.pathname.startsWith("/up/")) return await takeUpload(url.pathname.slice(4), req, res);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      const answer = url.pathname.startsWith("/monitor/") ? { body: monitors.get(url.pathname.slice(9)) }
        : url.origin === new URL(graph).origin ? await api(req.method, url, req.headers, text ? JSON.parse(text) : undefined)
        : login(url.pathname, url.searchParams, new URLSearchParams(text));
      const { status = 200, headers = {}, body } = answer;
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(body && JSON.stringify(body));
    } catch (error) {
      if (!res.destroyed && !res.headersSent) res.writeHead(500).end(String(error?.stack));
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.close = () => {
    server.closeAllConnections();
    server.close();
  };
  // The person's part of a sign-in: open the address, accept, and hand back what the redirect carries.
  fake.accept = async authorizationUrl => {
    const { hostname, pathname, search } = new URL(authorizationUrl);
    const response = await fetch(`${fake.url}/${hostname}${pathname}${search}`, { redirect: "manual" });
    return Object.fromEntries(new URL(response.headers.get("location")).searchParams);
  };
  return fake;
}
