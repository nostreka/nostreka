// SPDX-License-Identifier: MPL-2.0
// A path in Markdown is a label, never a request to read a disk. Only an
// explicit attachment ID can refer to a different message in the same thread.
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
