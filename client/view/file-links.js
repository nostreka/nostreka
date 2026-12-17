// SPDX-License-Identifier: MPL-2.0
export function hostImageUrl(data) {
  if (data?.kind === "image" && /^image\/(?:png|jpeg|gif|webp)$/.test(data.mime) && data.base64)
    return "data:" + data.mime + ";base64," + data.base64;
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
