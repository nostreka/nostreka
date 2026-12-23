// SPDX-License-Identifier: MPL-2.0
import { useRef, useState } from "react";
import { request } from "./ui.js";
import { activeEntries, mergeSkills, previewEntries } from "./guidance-data.js";

// Rules & Skills compiles what this thread's next message gets. Without access to it, only the provider's skills show.
async function librarySkills({ guidance }) {
  if (!guidance || guidance.limited) return [];
  const data = await guidance.refresh();
  // Rules keep their kind in the preview. Skills are reduced to a name and a purpose.
  return previewEntries(data, false, activeEntries(data, false)).filter(row => !row.kind);
}

// Read when the menu opens, so a skill added or switched off a moment ago is already right.
export function useSkills(state, blocked) {
  const scope = JSON.stringify([state.environmentId, state.threadId, state.projectId, state.accessRevision,
    state.currentModel?.id]);
  const [found, setFound] = useState({ scope, skills: [] });
  const current = useRef(scope);
  current.current = scope;
  async function load() {
    if (!state.commands || blocked) return;
    const lists = await Promise.all([librarySkills(state), request("skills")].map(list => list.catch(() => [])));
    if (current.current === scope) setFound({ scope, skills: mergeSkills(...lists) });
  }
  return [found.scope === scope ? found.skills : [], load];
}
