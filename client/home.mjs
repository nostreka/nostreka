// SPDX-License-Identifier: MPL-2.0
import { pipeline } from "node:stream/promises";
import http from "node:http";
import https from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { chunkSize } from "./space-download.mjs";
import { endpoint, fail } from "../shared/seszat.mjs";

export const spaceFileReads = [
  "spaceFilesList", "spaceFilesStat", "spaceFilesRead", "spaceFilesUndoList", "spaceFilesUndoRead",
  "spaceFilesDeletedTexts", "spaceFilesDeletionStatus", "spaceFilesDownloadChunk",
  // Access can be taken back in an archived Space too.
  "spaceFilesLinks", "spaceFilesWithdrawLink",
];
export const spaceFileMethods = [...spaceFileReads, "spaceFilesWrite", "spaceFilesCreateLink", "spaceFilesMkdir", "spaceFilesMove",
  "spaceFilesRemove", "spaceFilesTrash", "spaceFilesDeletePreview", "spaceFilesDeletePermanently",
  "spaceFilesUndoRestore", "spaceFilesUploadStart", "spaceFilesUploadStatus",
  "spaceFilesUploadChunk", "spaceFilesUploadCommit", "spaceFilesUploadAbort"];
// The history, the trash and the copies of files kept from conversations.
export const deliveredFileMethods = ["fileHistory", "separateFile", "mergeFiles", "chooseFileVersion", "restoreFileVersion", "undoFileCorrection",
  "deletedFiles", "deleteFile", "restoreFile", "purgeFile", "copyFile", "fileCopies", "useFileCopy"];

// Only these two operations leave /call. Construct the authenticated route here,
// never from a caller-supplied URL, and bound each transfer independently.
function fileRoute({ method, spaceId, params }) {
  const { offset, length, path, uploadId, files } = params;
  const segment = value => {
    if (typeof value !== "string" || !value || value === "." || value === ".." || /[/\\\0]/.test(value))
      fail(400, "Invalid file path.");
    return encodeURIComponent(value);
  };
  const root = "/files/" + segment(spaceId);
  if (!Number.isSafeInteger(offset) || offset < 0) fail(400, "Invalid file offset.");
  if (method === "spaceFilesDownloadChunk") {
    if (typeof path !== "string" || !Number.isSafeInteger(length) || length < 1 || length > chunkSize)
      fail(400, "Invalid file range.");
    return { path: root + "/content/" + path.split("/").map(segment).join("/"), method: "GET",
      headers: { Range: `bytes=${offset}-${offset + length - 1}` }, length };
  }
  const file = files?.[0];
  if (files?.length !== 1 || !(file?.stream instanceof ReadableStream) || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > chunkSize)
    fail(400, "Invalid upload chunk.");
  return { path: root + "/uploads/" + segment(uploadId), method: "PATCH",
    headers: { "Content-Type": "application/octet-stream", "Upload-Offset": offset },
    body: file.stream };
}

export function tetRequest({ url, socket, token }) {
  if (!token || Boolean(url) === Boolean(socket)) fail(400, "Missing Tet connection.");
  const origin = url && new URL(endpoint(url));
  const transport = origin?.protocol === "https:" ? https : http;
  const target = socket ? { socketPath: socket } : { hostname: origin.hostname, port: origin.port || undefined };
  return async (call, signal) => {
    const file = call.method === "spaceFilesDownloadChunk" || call.method === "spaceFilesUploadChunk";
    const route = file ? fileRoute(call) :
      { path: "/call", method: "POST", headers: { "Content-Type": "application/json" } };
    const response = await new Promise((resolve, reject) => {
      const req = transport.request({ ...target, path: route.path, method: route.method, signal,
        headers: { ...route.headers, Authorization: "Bearer " + token },
      }, resolve);
      req.on("error", reject);
      if (route.body) void pipeline(route.body, req, { signal }).catch(reject);
      else req.end(file ? undefined : JSON.stringify(call));
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (file && size > chunkSize) fail(502, "Oversized file response.");
      chunks.push(chunk);
    }
    const status = response.statusCode;
    const bytes = Buffer.concat(chunks);
    if (route.length && status === 206) {
      if (size !== route.length) fail(409, "File size changed.");
      return { status: 200, data: { value: { bytes, size, etag: response.headers.etag } } };
    }
    const data = JSON.parse(bytes.toString());
    return { status, data: file && status === 200 ? { value: data } : data };
  };
}

// A remote home (shared/remote.mjs) supplies `request` instead of an address and token.
export function connectHome(spec, onChange) {
  const post = spec.request ?? tetRequest(spec);
  const stopped = new AbortController();

  async function request(method, spaceId, params, signal) {
    const deadline = AbortSignal.timeout(method === "changes" || method === "contact" ? 35000 : 180000);
    const combined = AbortSignal.any([stopped.signal, deadline, ...(signal ? [signal] : [])]);
    const { status, data } = await post({ method, spaceId, params }, combined);
    if (status !== 200) fail(status, data.error || "Tet is unavailable.");
    return data;
  }

  async function observe() {
    let after;
    let offline = false;
    while (!stopped.signal.aborted) {
      try {
        const { revision } = await request("changes", "personal", { after });
        if (after !== revision || offline) onChange({ ready: true });
        after = revision;
        offline = false;
      } catch (error) {
        if (stopped.signal.aborted) break;
        const denied = [401, 403].includes(error.status);
        if (!offline || denied) onChange({ ready: false, denied });
        if (denied) break;
        offline = true;
        await delay(4000, undefined, { signal: stopped.signal }).catch(() => {});
      }
    }
  }

  if (onChange) void observe();
  return {
    async call(method, spaceId, params = {}, signal) {
      const data = await request(method, spaceId, params, signal).catch(error => {
        if (error.status || signal?.aborted) throw error;
        fail(503, "Tet is offline. Your draft is still here.");
      });
      return data.value;
    },
    transport: () => spec.transport?.() ?? { mode: "local", relayLimited: false, retryAt: null },
    close: () => stopped.abort(),
  };
}

// Poll Tet even before its first message, without opening a session on the home's engine.
export function followContact(home, spaceId, focusId, update, denied) {
  let controller, first, hasOlder;
  function stop() { controller?.abort(); }
  async function watch(through, older = false) {
    let target = !older && through;
    stop();
    controller = new AbortController();
    const { signal } = controller;
    let after;
    while (!signal.aborted) {
      try {
        const page = await home.call("contact", spaceId, { after, through, older }, signal);
        if (signal.aborted) return;
        after = page.version;
        if (!page.messages) continue;
        first = page.messages[0]?.id;
        if (target) {
          if (page.messages.some(row => row.id === target)) page.focusId = target;
          else page.error = "The linked message is no longer available.";
          target = undefined;
        }
        hasOlder = page.hasOlder;
        through = first;
        older = false;
        update(page);
      } catch (error) {
        if (signal.aborted) return;
        if ([401, 403, 404].includes(error.status)) return denied();
        update(null);
        after = undefined;
        await delay(3500, undefined, { signal }).catch(() => {});
      }
    }
  }
  void watch(focusId);
  return { stop, focus: id => void watch(id), older() {
    if (!hasOlder || !first) return false;
    void watch(first, true);
    return true;
  } };
}
