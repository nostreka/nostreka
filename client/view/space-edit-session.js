// SPDX-License-Identifier: MPL-2.0
// Keep unacknowledged edits outside React so reconnects and folder navigation
// can remount the editor even when the browser can't persist anything.
const pending = new Map();

export async function writeDraft(key, grant, value, write) {
  const entry = { grant, value };
  pending.set(key, entry);
  await write();
  if (pending.get(key) === entry) pending.delete(key);
}

export async function readDraft(key, read) {
  let saved, temporary = false;
  try { saved = await read(); }
  catch { temporary = true; }
  const local = pending.get(key);
  return { value: local ? local.value : saved, temporary: temporary || !!local };
}

export function forgetFileDrafts(grant) {
  for (const [key, entry] of pending) if (!grant || grant === entry.grant) pending.delete(key);
}

export function warnBeforeLeaving(event) {
  for (const entry of pending.values()) {
    if (!entry.value) continue;
    event.preventDefault();
    event.returnValue = true;
    return;
  }
}

export function saveShortcut(event, conflict) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || event.key.toLowerCase() !== "s") return false;
  event.preventDefault();
  // Only an explicit choice in Compare can authorize replacing the new disk revision.
  return !event.repeat && !conflict;
}
