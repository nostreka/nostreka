// SPDX-License-Identifier: MPL-2.0
const types = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", bmp: "image/bmp", pdf: "application/pdf", zip: "application/zip" };
// Files on disk have no declared type. Anything else opens as text if it is text.
export const fileType = name => types[/\.(\w+)$/.exec(name)?.[1].toLowerCase()] ?? "text/plain";
export const fileBytes = file => file.bytes ?? Uint8Array.fromBase64(file.base64);

export function sameBytes(a, b) {
  if (a.base64 || b.base64) return a.base64 === b.base64;
  return !!a.bytes && a.bytes.length === b.bytes?.length && a.bytes.every((byte, i) => byte === b.bytes[i]);
}

export async function readImage(read, inline) {
  // A host that hasn't updated yet only sends images up to 1 MiB, and only browser screenshots before a click.
  const data = await read({ kind: "download", inline }).catch(() => read({ kind: "image", inline }));
  return data.base64 || data.bytes ? { ...data, kind: "download" } : data;
}

const sameItem = (a, b) => a.itemId === b.itemId && a.spaceId === b.spaceId;

// A reference keeps what was current when its message was sent. The last delivery of an item knows best.
export function withCurrentVersions(messages) {
  const latest = new Map();
  const key = ref => JSON.stringify([ref.spaceId, ref.itemId]);
  for (const { files } of messages) for (const { fileRef } of files ?? [])
    if (fileRef) latest.set(key(fileRef), fileRef.currentRevisionId);
  const stale = ({ fileRef }) => fileRef && latest.get(key(fileRef)) !== fileRef.currentRevisionId;
  return messages.map(message => !message.files?.some(stale) ? message : { ...message, files: message.files.map(file =>
    stale(file) ? { ...file, fileRef: { ...file.fileRef, currentRevisionId: latest.get(key(file.fileRef)) } } : file) });
}

export const olderVersion = ({ fileRef }) => !!fileRef && fileRef.revisionId !== fileRef.currentRevisionId;
export const versionsOf = (file, files) => files.filter(other => other.fileRef && file.fileRef && sameItem(other.fileRef, file.fileRef));
export const currentVersion = (file, files) => olderVersion(file) ? versionsOf(file, files).find(other =>
  !other.missing && other.fileRef.revisionId === file.fileRef.currentRevisionId) : undefined;
// An unconfirmed file has its own way into Files. A second copy would only hide that.
export const canSave = ({ missing, fileRef }) => !missing && !["pending", "failed"].includes(fileRef?.delivery);

// The library keeps a confirmed version, whatever happens to the computer it came from.
export const inLibrary = ({ fileRef }) => fileRef?.delivery === "confirmed";

// The versions this conversation delivered or received, for a search in it alone.
export const threadFiles = ({ threadId, environmentId, messages, hasOlder, recordKind }) => threadId && !recordKind ? { environmentId, threadId, more: !!hasOlder,
  revisionIds: [...new Set(messages.flatMap(message => message.files ?? []).filter(inLibrary).map(file => file.fileRef.revisionId))].slice(-100) } : undefined;

// Versions that answered "gone", so that nothing around them still promises or offers the file.
const lost = new Set(), watchers = new Set();
// Every message with the same library version shares its fate.
const lostKey = ({ ref, fileRef }) => fileRef?.delivery === "confirmed" ?
  JSON.stringify([fileRef.spaceId, fileRef.itemId, fileRef.revisionId]) : JSON.stringify([ref?.environmentId, ref?.threadId, ref?.messageId, ref?.fileId]);
const changed = () => { for (const watcher of watchers) watcher(); };
export const isLost = file => lost.has(lostKey(file));
export function watchLost(watcher) { watchers.add(watcher); return () => watchers.delete(watcher); }
export function forgetLost() { if (lost.size) { lost.clear(); changed(); } }
export async function readFile(file, read) {
  const key = lostKey(file);
  try {
    const result = await read(file);
    if (lost.delete(key)) changed();
    return result;
  } catch (error) {
    if ([403, 404, 410].includes(error.status) && !lost.has(key)) { lost.add(key); changed(); }
    throw error;
  }
}

// Only an explicit attachment ID can refer to a different message in the same thread.
export function linkedFile(messages, ref, path) {
  if (!ref) return;
  const id = path.replace(/^attachment:(?:\/\/)?/, "");
  const name = path.split(/[\\/]/).at(-1);
  let exact;
  for (const message of messages) {
    const source = message.ref;
    if (message.historical || !source || source.source !== ref.source ||
        source.environmentId !== ref.environmentId || source.threadId !== ref.threadId) continue;
    const files = message.files || [];
    exact = files.find(file => file.id === id) || exact;
    if (source.messageId !== ref.messageId) continue;
    if (exact || path.startsWith("attachment:")) return exact;
    const matches = files.filter(file => file.name === name);
    if (matches.length === 1) return matches[0];
    return;
  }
}
