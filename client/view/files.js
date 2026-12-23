// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from "react";
import { request } from "./ui.js";

// Seszat takes a bare @src/index.ts for an npm package, so only a plain name goes without quotes.
export function fileItem(path, query) {
  const slash = path.lastIndexOf("/");
  const mention = /^[\w.-]*\w$/.test(path) ? "@" + path : '@"' + path.replace(/["\\]/g, "\\$&") + '"';
  return { file: true, query, key: "@" + path, label: path.slice(slash + 1), description: path.slice(0, Math.max(0, slash)), mention };
}

export function useFiles(state, blocked) {
  const { threadId, readRevision: revision } = state;
  const enabled = !!state.fileSearch && !blocked;
  const [found, setFound] = useState({ files: [] });
  const latest = useRef(0);
  const timer = useRef();
  useEffect(() => () => clearTimeout(timer.current), []);
  function find(query) {
    clearTimeout(timer.current);
    const search = ++latest.current;
    if (query === null || !enabled || query.length > 256) return setFound({ files: [] });
    timer.current = setTimeout(async () => {
      const result = await request("readThreadResource", { threadId, revision, kind: "search", query }).catch(() => null);
      // The previous matches stay until these arrive, so the menu does not blink on every key.
      if (latest.current === search) setFound({ revision, files: (result?.files ?? []).map(path => fileItem(path, query)) });
    }, 80);
  }
  return [enabled && found.revision === revision ? found.files : [], find];
}
