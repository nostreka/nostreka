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
