// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChevronLeft, FileText, RefreshCw } from "lucide-react";
import { DocumentText, Page } from "./artifacts.jsx";
import { documentImage, imageSource } from "./markdown.jsx";
import { Tool } from "./controls.jsx";
import { storageView } from "./storage.js";
import { currentSpace } from "./spaces.js";
import { request, run, t } from "./ui.js";

async function loadDocument(name, revisionId) {
  const file = await request("projectDocuments", { name, revisionId });
  if (!/\.html$/i.test(name)) return file;
  const page = new DOMParser().parseFromString(file.text, "text/html");
  const images = [...page.querySelectorAll("img[src]")];
  await Promise.all(images.map(async image => {
    const position = documentImage(image.getAttribute("src"));
    if (!position) return;
    try { image.src = await imageSource(position); } catch { image.removeAttribute("src"); }
  }));
  if (images.length) file.text = (page.doctype ? "<!doctype html>" : "") + page.documentElement.outerHTML;
  return file;
}

function Pdf({ file }) {
  const [src, setSrc] = useState();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([Uint8Array.fromBase64(file.base64)], { type: "application/pdf" }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file.revisionId]);
  return navigator.pdfViewerEnabled ? <iframe src={src} title={file.name} /> :
    <p className="empty"><a href={src} download={file.name}>{t("Download PDF", "Pobierz PDF")}</a></p>;
}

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
      loadDocument(name, revisionId).then(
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
      file.mime === "application/pdf" ? <Pdf file={file} /> :
      file.mime ? <div className="image-canvas"><img src={"data:" + file.mime + ";base64," + file.base64} alt={name} /></div> :
      /\.html$/i.test(name) ? <Page key={file.revisionId + attempt} file={file} html={file.text} frame={frame} openDocument={openDocument} /> :
      <DocumentText key={file.revisionId + attempt} file={file} text={file.text} position={position} links={{ openDocument }} />}
  </>;
}

export function documentView(main) {
  const root = createRoot(main);
  const storage = storageView();
  const mount = node => { if (node) node.replaceChildren(storage.bar); };
  return {
    update(state) {
      storage.update(state);
      root.render(<><div className="document-storage" ref={mount} /><ProjectDocument key={state.accessRevision} state={state} /></>);
    },
    dispose() { storage.dispose(); root.unmount(); },
  };
}
