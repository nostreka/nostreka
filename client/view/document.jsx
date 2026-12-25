// SPDX-License-Identifier: MPL-2.0
import { memo, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChevronLeft, Download, FileText, RefreshCw } from "lucide-react";
import { decode, DocumentText, Page, Pdf } from "./artifacts.jsx";
import { documentImage, parentPath } from "./space-path.js";
import { editable, LargeText, SpaceEditor } from "./space-editor.jsx";
import { download } from "./space-files.js";
import { imageSource } from "./markdown.jsx";
import { Tool } from "./controls.jsx";
import { storageView } from "./storage.js";
import { currentSpace } from "./spaces.js";
import { place } from "./bridge.js";
import { request, run, t } from "./ui.js";

async function loadDocument(name, revisionId) {
  if (!revisionId) {
    const entry = await request("spaceFilesStat", { path: name });
    if (entry.dataless || entry.size > 16 * 1024 * 1024 ||
        !/^(text\/|image\/|application\/(json|xml|javascript|pdf))/.test(entry.mime) && !/\.docx$/i.test(name))
      return { ...entry, separate: true };
  }
  const file = await request("spaceFilesRead", { path: name, revisionId });
  if (/\.docx$/i.test(name)) return { ...file, ...decode(file) };
  if (file.text === undefined && !/^(image\/|application\/pdf)/.test(file.mime)) return { ...file, separate: true };
  return file;
}

async function htmlPreview(text, name) {
  const page = new DOMParser().parseFromString(text, "text/html");
  const images = [...page.querySelectorAll("img[src]")];
  await Promise.all(images.map(async image => {
    const position = documentImage(image.getAttribute("src"), name);
    if (!position) return;
    try { image.src = await imageSource(position); } catch { image.removeAttribute("src"); }
  }));
  return images.length ? (page.doctype ? "<!doctype html>" : "") + page.documentElement.outerHTML : text;
}

function PdfDocument({ file }) {
  const [src, setSrc] = useState();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([Uint8Array.fromBase64(file.base64)], { type: "application/pdf" }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file.revisionId]);
  return <Pdf src={src} name={file.name} />;
}

const Preview = memo(function Preview({ file, text, source, position, openDocument, project }) {
  const frame = useRef(null);
  const [html, setHtml] = useState();
  const page = file.mime === "text/html" && !source;
  useEffect(() => {
    if (!page) return;
    let active = true;
    htmlPreview(text, position.name).then(value => { if (active) setHtml({ text, value }); });
    return () => { active = false; };
  }, [text, page]);
  if (page) return html?.text === text && <Page file={file} html={html.value} frame={frame} anchor={position.anchor} openDocument={openDocument} />;
  // A multi-megabyte line can stall layout in a wrapping <pre>. Let
  // CodeMirror render only the visible range for large source previews.
  if (text.length > 1024 * 1024 && file.mime !== "text/markdown")
    return <LargeText path={position.name} text={text} />;
  return <DocumentText file={file} text={text} position={position} links={{ openDocument, path: position.name, project }} />;
});

function ProjectDocument({ state }) {
  const { spaceId, document: position } = state;
  const { name, revisionId } = position;
  const space = currentSpace(state);
  const hold = useRef(false);
  const loadId = useRef(0);
  const [file, setFile] = useState();
  const [attempt, retry] = useState(0);
  const [source, setSource] = useState(false);
  const available = !!space && !state.offline;
  const folder = parentPath(name);
  const openDocument = document => request("openSpace", { spaceId, document });
  const holder = state.spaces.find(s => s.id === space?.parentId)?.name;
  useEffect(() => {
    if (space) place([holder, space.name, ...name.split("/")].filter(Boolean), name.split("/").at(-1));
  }, [holder, space?.name, name]);
  useEffect(() => {
    if (!available) return;
    const load = () => {
      if (document.hidden || hold.current) return;
      const id = ++loadId.current;
      loadDocument(name, revisionId).then(
        data => { if (id === loadId.current && !hold.current) setFile(data); },
        () => { if (id === loadId.current && !hold.current) setFile(null); });
    };
    load();
    document.addEventListener("visibilitychange", load);
    return () => { loadId.current++; document.removeEventListener("visibilitychange", load); };
  }, [available, name, revisionId, attempt]);
  const writable = available && file && !revisionId && !state.readOnly && !space.readOnly && !space.archived;
  const canEdit = writable && editable(file);
  function onUpdated(next) {
    // A read started before the write must not replace the acknowledged revision.
    loadId.current++;
    setFile(next);
  }
  const reload = () => retry(attempt + 1);
  const heading = (controls, busy) =>
    <header className="top row document-heading">
      <button className="accent" onClick={event => run(event.currentTarget, () => openDocument({ folder, fileList: state.fileList }))}>
        <ChevronLeft /><span className="truncate">{folder || space?.name || "Space"}</span>
      </button>
      <FileText /><span className="grow truncate" title={name}>{name.split("/").at(-1)}</span>
      {controls}
      {!canEdit && available && file?.mime === "text/html" && !file.separate && <button onClick={() => setSource(!source)}>
        {source ? t("Preview", "Podgląd") : t("Source", "Źródło")}
      </button>}
      {available && file && !revisionId && state.canOpenLocally &&
        <button className="secondary" onClick={event => run(event.currentTarget, () => request("openSpaceFile"))}>
          {t("Open locally", "Otwórz lokalnie")}
        </button>}
      {available && file && !canEdit && !revisionId && !file.separate &&
        <Tool icon={Download} label={t("Download", "Pobierz")} action={() => download(file)} />}
      {!busy && <Tool icon={RefreshCw} label={t("Reload file", "Odśwież plik")} action={reload} />}
    </header>;
  const preview = (text, current = file) => <Preview file={current} text={text} source={source} position={position}
    project={space?.kataProject} openDocument={openDocument} />;
  if (canEdit) return <SpaceEditor key={JSON.stringify([spaceId, name])} doc={file} heading={heading} preview={preview}
    hold={hold} onUpdated={onUpdated} draftKey={JSON.stringify([state.draftScope, state.environmentId, spaceId, name])}
    onRestored={async () => onUpdated(await loadDocument(name))}
    grant={state.fileDraftGrant} />;
  return <>
    {heading()}
    {writable && file.renameRequired && typeof file.text === "string" && <p className="draft-bar">
      {t("Rename this file to edit", "Zmień nazwę pliku, żeby go edytować")}
    </p>}
    {!available || file === null ? <p className="empty">{t("Document unavailable.", "Dokument niedostępny.")}</p> :
      !file ? <p className="empty">{t("Loading…", "Wczytywanie…")}</p> :
      file.separate ? <div className="empty stack">
        {file.dataless ? t("Cloud only", "Tylko w chmurze") : t("No preview available", "Podgląd niedostępny")}
        <button className="secondary" onClick={event => run(event.currentTarget, () => download(file))}>
          <Download />{t("Download", "Pobierz")}
        </button>
      </div> :
      file.mime === "application/pdf" ? <PdfDocument file={file} /> :
      file.mime.startsWith("image/") ? <div className="image-canvas"><img src={"data:" + file.mime + ";base64," + file.base64} alt={name} /></div> :
      preview(file.text)}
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
