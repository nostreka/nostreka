// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChevronLeft, FileText, RefreshCw } from "lucide-react";
import { DocumentText, Page } from "./artifacts.jsx";
import { Tool } from "./controls.jsx";
import { currentSpace } from "./spaces.js";
import { request, run, t } from "./ui.js";

function ProjectDocument({ state }) {
  const { spaceId, document: position } = state;
  const { name, revisionId } = position;
  const space = currentSpace(state);
  const frame = useRef(null);
  const [file, setFile] = useState();
  const [attempt, retry] = useState(0);
  const available = !!space?.kataProject && !space.archived && !state.offline;
  const openDocument = document => request("openSpace", { spaceId, document });
  useEffect(() => {
    if (!available) return;
    let active = true;
    const load = () => {
      if (document.hidden) return;
      request("projectDocuments", { name, revisionId }).then(
        data => { if (active) setFile(data); },
        () => { if (active) setFile(null); });
    };
    load();
    document.addEventListener("visibilitychange", load);
    return () => { active = false; document.removeEventListener("visibilitychange", load); };
  }, [available, name, revisionId, attempt]);
  return <>
    <header className="top row document-heading">
      <button className="accent" onClick={event => run(event.currentTarget, () => openDocument())}>
        <ChevronLeft /><span className="truncate">{space?.name || "Space"}</span>
      </button>
      <FileText /><span className="grow truncate">{name}</span>
      <Tool icon={RefreshCw} label={t("Reload file", "Odśwież plik")} action={() => retry(attempt + 1)} />
    </header>
    {!available || file === null ? <p className="empty">{t("Document unavailable.", "Dokument niedostępny.")}</p> :
      !file ? <p className="empty">{t("Loading…", "Wczytywanie…")}</p> :
      /\.html$/i.test(name) ? <Page key={file.revisionId} file={file} html={file.text} frame={frame} openDocument={openDocument} /> :
      <DocumentText file={file} text={file.text} position={position} links={{ openDocument }} />}
  </>;
}

export function documentView(main) {
  const root = createRoot(main);
  return {
    update(state) { root.render(<ProjectDocument key={state.accessRevision} state={state} />); },
    dispose() { root.unmount(); },
  };
}
