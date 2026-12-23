// SPDX-License-Identifier: MPL-2.0
// The contact route exposes the preview and Undo, never the full editor.
export function contactSnapshot({ entries, preview, revision, change, proposals, writes }) {
  const { instructions, skills } = JSON.parse(preview);
  const rows = entries.map(row => {
    if (!row.active) return row;
    const visible = deliveryMode(row) === "skill" ? skills : instructions;
    return { ...row, ...visible.find(item => item.name === row.name) };
  });
  return { entries: rows, preview, revision, lastChange: change, proposals, writes, limited: true };
}

function deliveryMode(row) {
  return row.why?.deliveryMode ?? (row.kind === "skill" ? "skill" : "always");
}

// The compiled preview can deliver a skill as a standing rule (and vice versa).
export function previewEntries(data, tet, active) {
  if (!tet && !data.limited) return active.map(row => {
    const why = data.workPreview.why?.[row.id];
    const mode = why?.deliveryMode ?? row.forRoles?.work ?? deliveryMode(row);
    return mode === "skill" ? { name: row.name, purpose: row.purpose || row.name, why } : { ...row, why };
  });
  const { instructions, skills } = JSON.parse(data.preview);
  const explanations = new Map();
  for (const entry of active) {
    const why = entry.why ?? data.tetWhy?.[entry.id];
    if (why) explanations.set(why.deliveryMode + ":" + entry.name, why);
  }
  const explain = (row, mode) => {
    const why = explanations.get(mode + ":" + row.name);
    // Tet also includes its immutable procedures, which have no library ID.
    if (!why && tet && mode === "skill") return { ...row, why: { role: "tet", sourceKind: "bundled", deliveryMode: mode } };
    return { ...row, why };
  };
  return [...instructions.map(row => explain(row, "always")), ...skills.map(row => explain(row, "skill"))];
}

export function repositoryAddress(value) {
  if (!URL.canParse(value)) return { text: value };
  const url = new URL(value);
  if (url.username || url.password) {
    const invalidCredentials = url.protocol !== "ssh:" || !!url.password;
    url.username = url.password = "";
    return { text: url.href, invalidCredentials };
  }
  const link = /^https?:\/\/[^/\s]/i.test(value) && !/[\s\\]/.test(value);
  return { text: value, href: link ? url.href : undefined };
}

export function shareableWith(row, target) {
  return row.sourceKind !== "repo" || row.repoScope !== "local" ||
    row.sourceHostEnvironmentId === target.environmentId;
}

export function sameEntry(a, b) {
  return a.kind === b.kind && a.name === b.name;
}

export function activeEntries(data, tet) {
  if (data.limited) return data.entries.filter(row => row.active);
  if (tet) return data.entries.filter(entry => entry.enabled &&
    (entry.forRoles === "all" || entry.forRoles === "tet" || entry.forRoles?.tet));
  if (Array.isArray(data.workPreview?.entries)) return data.workPreview.entries;
  const ids = new Set(data.workPreview.activeIds);
  return data.entries.filter(entry => ids.has(entry.id));
}

// Drafts contain only owner-entered fields. Rebuild the recipient from the live
// view and never advance a draft's base until the owner has reviewed a conflict.
export function draftQueue(storage, key) {
  const read = () => JSON.parse(storage.getItem(key) || "[]");
  function write(rows) {
    if (rows.length) storage.setItem(key, JSON.stringify(rows));
    else storage.removeItem(key);
  }
  function drop(draft) {
    write(read().filter(row => row.id !== draft.id));
  }
  function add(edit) {
    const rows = read();
    const previous = rows.find(row => sameEntry(row, edit));
    const toggle = edit.action === "enable" || edit.action === "disable";
    if (previous?.action === "save" && toggle) {
      edit = { ...previous, enabled: edit.action === "enable" };
    } else if (previous && edit.action === "save" && previous.action !== "remove") {
      const enabled = previous.action === "save" ? previous.enabled : previous.action === "enable";
      edit = { enabled, ...edit };
    }
    write([...rows.filter(row => !sameEntry(row, edit)), { ...edit, id: crypto.randomUUID() }]);
  }
  async function reconcile(send) {
    for (const draft of read()) {
      const { action, kind, name, instructions, purpose, files, enabled, forRoles, baseRevision } = draft;
      try {
        await send({ action, kind, name, instructions, purpose, files, enabled, forRoles, baseRevision });
      } catch (error) {
        if (error.status === 409) return draft;
        throw error;
      }
      drop(draft);
    }
  }
  return { read, add, drop, reconcile };
}

// A provider can omit private tool output. Place the home's confirmed receipt
// after its owner message only when there isn't already a native timeline item.
export function withGuidance(messages, writes) {
  if (!writes?.length) return messages;
  const shown = new Set(messages.map(row => row.guidance?.revision));
  const result = [];
  for (const message of messages) {
    result.push(message);
    if (message.role !== "user" || message.historical) continue;
    for (const change of writes) {
      if (change.messageId !== message.id || shown.has(change.revision)) continue;
      const id = "guidance:" + change.revision;
      result.push({ id, role: "assistant", text: "", guidance: change, files: [],
        ref: { ...message.ref, messageId: id }, createdAt: message.createdAt, canReact: false });
    }
  }
  return result;
}

// A message names a skill as $name, so one whose name has other characters cannot be offered.
export function mergeSkills(...lists) {
  const skills = new Map();
  for (const { name, purpose, description = purpose } of lists.flat()) {
    if (/^[a-z0-9][\w-]*(?::[\w-]+)*$/i.test(name) && /[a-z]/i.test(name) && !skills.has(name)) skills.set(name, { name, description });
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
}
