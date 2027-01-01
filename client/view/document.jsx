// SPDX-License-Identifier: MPL-2.0
import { memo, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChevronLeft, Download, FileText, RefreshCw } from "lucide-react";
import { decisionsPanel, scopeLabel } from "./document-decisions.js";
import { linksPanel } from "./document-links.js";
import { decode, DocumentText, Page, Pdf } from "./artifacts.jsx";
import { documentImage, parentPath } from "./space-path.js";
import { editable, LargeText, SpaceEditor } from "./space-editor.jsx";
import { reason } from "./file-finder.js";
import { download } from "./space-files.js";
import { imageSource, Markdown } from "./markdown.jsx";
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

export async function htmlPreview(text, name) {
  const page = new DOMParser().parseFromString(text, "text/html");
  const images = [...page.querySelectorAll("img[src]")];
  await Promise.all(images.map(async image => {
    const position = documentImage(image.getAttribute("src"), name);
    if (!position) return;
    try { image.src = await imageSource(position); } catch { image.removeAttribute("src"); }
  }));
  return images.length ? (page.doctype ? "<!doctype html>" : "") + page.documentElement.outerHTML : text;
}

function PdfDocument({ file, position }) {
  const [src, setSrc] = useState();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([Uint8Array.fromBase64(file.base64)], { type: "application/pdf" }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file.revisionId]);
  return <Pdf src={src} name={file.name} position={position} />;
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

// Applicable decisions for this document. An older home doesn't know this method, and then nothing shows.
function Decisions({ space, name, revisionId, attempt }) {
  const place = useRef(null);
  const isDecisionsFile = name.toLowerCase() === "decisions.md";
  useEffect(() => {
    if (isDecisionsFile) { place.current?.replaceChildren(); return; }
    let active = true;
    const show = data => {
      if (!active || !place.current) return;
      const panel = data && decisionsPanel(data, {
        openDecision: item => request("openSpace", {
          spaceId: item.spaceId,
          document: { name: "decisions.md", anchor: item.slug, returnTo: { type: "document", spaceId: space.id, name, revisionId } },
        }),
        openScope: scope => {
          if (scope.unparsed && !scope.count) {
            return request("openSpace", { spaceId: scope.spaceId, document: { name: "decisions.md", returnTo: { type: "document", spaceId: space.id, name, revisionId } } });
          }
          const parentSpaceId = space.parentId ?? space.id;
          return request("openSpace", {
            spaceId: parentSpaceId,
            show: { tab: "topics", view: "decisions", projectFilter: scope.kind === "space" ? "__space__" : scope.spaceId },
          });
        },
      });
      if (panel && place.current.firstChild?.open) panel.open = true;
      place.current.replaceChildren(...(panel ? [panel] : []));
    };
    request("documentDecisions", { name }).then(show, () => show());
    return () => { active = false; };
  }, [space?.id, space?.parentId, name, revisionId, attempt, isDecisionsFile]);
  return <div ref={place} />;
}

// What an answer cited can differ from what applies now.
function VersionNote({ cited, openCurrent }) {
  if (cited?.gone) return <p className="draft-bar">
    {t("The version the answer used is no longer kept. This is the current one.", "Wersji użytej w odpowiedzi już nie ma. To jest obecna.")}
  </p>;
  return cited?.isCurrent === false && <p className="draft-bar">
    <span className="grow">{t("This is the version the answer used. A newer one exists.", "To wersja użyta w odpowiedzi. Jest nowsza.")}</span>
    <button type="button" className="accent" onClick={event => run(event.currentTarget, openCurrent)}>{t("Open the newer version", "Otwórz nowszą wersję")}</button>
  </p>;
}

// Single decision reader view when opening `decisions.md#<slug>`.
function DecisionDetail({ decision, scope, space, source, note, backLabel, backAriaLabel, goBack, openDocument, openWholeFile, reload }) {
  const mdLinks = { openDocument, path: "decisions.md", project: space?.kataProject };
  const rows = [
    decision.conditions && [t("Applies to", "Zakres"), decision.conditions],
    decision.exceptions && [t("Exceptions", "Wyjątki"), decision.exceptions],
    decision.reason && [t("Why", "Powód"), decision.reason],
  ].filter(Boolean);
  const confirmationMd = decision.confirmation?.length
    ? decision.confirmation.map(c => c.href ? `[${c.label}](${c.href})` : c.label).join(" · ")
    : "";
  return <>
    <header className="top row document-heading">
      <button className="accent" aria-label={backAriaLabel} onClick={event => run(event.currentTarget, goBack)}>
        <ChevronLeft /><span className="truncate">{backLabel}</span>
      </button>
      <FileText /><span className="grow truncate" title={decision.title}>{decision.title}</span>
      <span className="document-context" data-document-space={space?.id} data-document-path="decisions.md" />
      <Tool icon={RefreshCw} label={t("Reload file", "Odśwież plik")} action={reload} />
    </header>
    {note}
    <article className="scroll document-reader decision-detail" tabIndex={0} aria-label={decision.title}>
      <div className="column" dir="auto">
        <header className="decision-header">
          <h1>{decision.title}</h1>
          {scope && <p className="muted decision-scope">{scopeLabel(scope)}</p>}
        </header>
        {decision.text && <Markdown text={decision.text} links={mdLinks} />}
        <dl className="decision-meta">
          {rows.map(([label, value]) => <div key={label} className="decision-meta-row">
            <dt>{label}</dt>
            <dd><Markdown text={value} links={mdLinks} /></dd>
          </div>)}
          <div className="decision-meta-row">
            <dt>{t("Source", "Źródło")}</dt>
            <dd>{confirmationMd
              ? <Markdown text={confirmationMd} links={mdLinks} />
              : <span className="muted">{t("Source not recorded. This decision is in force.", "Nie zapisano źródła. Decyzja obowiązuje.")}</span>}
            </dd>
          </div>
          {decision.documents?.length > 0 && <div className="decision-meta-row">
            <dt>{t("Documents", "Dokumenty")}</dt>
            <dd className="row wrap decision-docs">
              {decision.documents.map(doc => <button
                key={`${doc.name}#${doc.anchor ?? ""}`}
                type="button"
                className="task-thread"
                onClick={event => run(event.currentTarget, () => openDocument({
                  name: doc.name,
                  anchor: doc.anchor,
                  returnTo: { type: "document", spaceId: space.id, name: "decisions.md", anchor: decision.slug, cited: source },
                }))}
              >{doc.name}</button>)}
            </dd>
          </div>}
        </dl>
        <p className="decision-file-action">
          <button type="button" className="secondary" onClick={event => run(event.currentTarget, openWholeFile)}>
            {t("Open decisions.md", "Otwórz decisions.md")}
          </button>
        </p>
      </div>
    </article>
  </>;
}

// What the document comes from and what came from it. An older home knows neither, and then nothing shows.
function Links({ name, revisionId, attempt }) {
  const place = useRef(null);
  useEffect(() => {
    let active = true;
    const show = links => {
      if (!active) return;
      const panel = links && linksPanel(links);
      if (panel && place.current.firstChild?.open) panel.open = true;
      place.current.replaceChildren(...(panel ? [panel] : []));
    };
    request("documentLinks", { name }).then(show, () => show());
    return () => { active = false; };
  }, [name, revisionId, attempt]);
  return <div ref={place} />;
}

function ProjectDocument({ state }) {
  const { spaceId } = state;
  const source = state.document.cited;
  const [cited, setCited] = useState();
  // The home finds the entry in the version that was read, and checks access every time.
  const position = cited ? { ...state.document, name: cited.name, anchor: cited.anchor, revisionId: cited.revisionId } : state.document;
  const { name, revisionId, returnTo } = position;
  const space = currentSpace(state);
  const hold = useRef(false);
  const loadId = useRef(0);
  const [file, setFile] = useState();
  const [attempt, retry] = useState(0);
  const [raw, setRaw] = useState(false);
  const [decisionState, setDecisionState] = useState(null);
  const available = !!space && !state.offline && (!source || !!cited);
  // The list the file was opened from can show more than its folder.
  const from = state.fileList?.folder ?? parentPath(name);
  const openDocument = doc => request("openSpace", {
    spaceId,
    document: doc?.name && !doc.returnTo
      ? { ...doc, returnTo: { type: "document", spaceId, name, ...(position.anchor ? { anchor: position.anchor } : {}), ...(revisionId ? { revisionId } : {}), ...(source ? { cited: source } : {}) } }
      : doc,
  });
  const holder = state.spaces.find(s => s.id === space?.parentId)?.name;
  useEffect(() => {
    if (!source || !space || state.offline) return;
    let active = true;
    request("citedSource", source).then(found => { if (active) setCited(found); },
      () => { if (active) { setCited(null); setFile(null); } });
    return () => { active = false; };
  }, [!!space, state.offline, attempt]);
  const openCurrent = () => openDocument({ name, anchor: cited.decision?.slug ?? cited.anchor, returnTo });
  const note = source && <VersionNote cited={cited} openCurrent={openCurrent} />;
  const wantsDecision = available && name.toLowerCase() === "decisions.md" && !!position.anchor && !revisionId;
  useEffect(() => {
    if (!wantsDecision) { setDecisionState(null); return; }
    let active = true;
    setDecisionState({ loading: true });
    request("spaceDecisions", {}).then(
      data => {
        if (!active) return;
        const target = position.anchor.toLowerCase();
        const match = data?.decisions?.find(d => d.spaceId === spaceId && d.slug === target);
        const scope = data?.scopes?.find(s => s.spaceId === spaceId);
        if (match) setDecisionState({ match, scope });
        else if (scope) setDecisionState({ missing: true });
        else setDecisionState({ fallback: true });
      },
      () => { if (active) setDecisionState({ fallback: true }); },
    );
    return () => { active = false; };
  }, [wantsDecision, spaceId, position.anchor, attempt]);
  useEffect(() => {
    if (space) place([holder, space.name, ...name.split("/")].filter(Boolean), name.split("/").at(-1));
  }, [holder, space?.name, name]);
  useEffect(() => {
    if (!available) return;
    const load = () => {
      if (document.hidden || hold.current) return;
      const id = ++loadId.current;
      loadDocument(name, revisionId).then(
        data => { if (id === loadId.current && !hold.current) setFile(position.scanRevision && data.revisionId !== position.scanRevision ? null : data); },
        () => { if (id === loadId.current && !hold.current) setFile(null); });
    };
    load();
    document.addEventListener("visibilitychange", load);
    return () => { loadId.current++; document.removeEventListener("visibilitychange", load); };
  }, [available, name, revisionId, position.scanRevision, attempt]);
  const writable = available && file && !revisionId && !state.readOnly && !space.readOnly;
  const canEdit = writable && editable(file);
  function onUpdated(next) {
    // A read started before the write must not replace the acknowledged revision.
    loadId.current++;
    setFile(next);
  }
  const reload = () => retry(attempt + 1);
  const goBack = () => returnTo?.tab === "topics"
    ? request("openSpace", { spaceId: returnTo.spaceId, show: returnTo })
    : returnTo?.type === "document"
      ? request("openSpace", { spaceId: returnTo.spaceId, document: { name: returnTo.name, anchor: returnTo.anchor, revisionId: returnTo.revisionId, cited: returnTo.cited } })
      : openDocument({ folder: from, fileList: state.fileList });
  const backLabel = returnTo?.tab === "topics"
    ? (returnTo.view === "decisions" ? t("Decisions", "Decyzje") : t("Topics", "Tematy"))
    : returnTo?.type === "document"
      ? returnTo.name.split("/").at(-1)
      : from || t("Files", "Pliki");
  const backAriaLabel = returnTo?.tab === "topics"
    ? (returnTo.view === "decisions" ? t("Back to decisions", "Wróć do decyzji") : t("Back to topics", "Wróć do tematów"))
    : undefined;

  if (source && cited === undefined && space && !state.offline) return <p className="empty">{t("Loading…", "Wczytywanie…")}</p>;
  if (available && cited?.decision) {
    return <DecisionDetail
      decision={cited.decision}
      scope={{ kind: cited.project ? "project" : "space", name: cited.space }}
      space={space}
      source={source}
      note={note}
      backLabel={backLabel}
      backAriaLabel={backAriaLabel}
      goBack={goBack}
      openDocument={openDocument}
      openWholeFile={() => openDocument({ name, returnTo })}
      reload={reload}
    />;
  }
  if (wantsDecision && decisionState?.loading) {
    return <p className="empty">{t("Loading…", "Wczytywanie…")}</p>;
  }
  if (wantsDecision && decisionState?.match) {
    return <DecisionDetail
      decision={decisionState.match}
      scope={decisionState.scope}
      space={space}
      backLabel={backLabel}
      backAriaLabel={backAriaLabel}
      goBack={goBack}
      openDocument={openDocument}
      openWholeFile={() => openDocument({ name: "decisions.md", returnTo })}
      reload={reload}
    />;
  }

  const heading = (controls, busy) => <>
    <header className="top row document-heading">
      <button
        className="accent"
        aria-label={backAriaLabel}
        onClick={event => run(event.currentTarget, goBack)}
      >
        <ChevronLeft /><span className="truncate">{backLabel}</span>
      </button>
      <FileText /><span className="grow truncate" title={name}>{name.split("/").at(-1)}</span>
      <span className="document-context" data-document-space={spaceId} data-document-path={name} />
      {controls}
      {!canEdit && available && file?.mime === "text/html" && !file.separate && <button onClick={() => setRaw(!raw)}>
        {raw ? t("Preview", "Podgląd") : t("Source", "Źródło")}
      </button>}
      {available && file && !revisionId && state.canOpenLocally &&
        <button className="secondary" onClick={event => run(event.currentTarget, () => request("openSpaceFile"))}>
          {t("Open locally", "Otwórz lokalnie")}
        </button>}
      {available && file && !canEdit && !revisionId && !file.separate &&
        <Tool icon={Download} label={t("Download", "Pobierz")} action={() => download(file)} />}
      {!busy && <Tool icon={RefreshCw} label={t("Reload file", "Odśwież plik")} action={reload} />}
    </header>
    {note}
    {wantsDecision && decisionState?.missing && <p className="draft-bar">
      {t("This decision was renamed or removed. Here is the whole file.", "Tę decyzję usunięto lub zmieniono jej nazwę. Oto cały plik.")}
    </p>}
    {available && file && <Decisions space={space} name={name} revisionId={file.revisionId} attempt={attempt} />}
    {available && file && <Links name={name} revisionId={file.revisionId} attempt={attempt} />}
  </>;
  const preview = (text, current = file) => <Preview file={current} text={text} source={raw} position={position}
    project={space?.kataProject} openDocument={openDocument} />;
  if (canEdit) return <SpaceEditor key={JSON.stringify([spaceId, name])} doc={file} heading={heading} preview={preview}
    hold={hold} onUpdated={onUpdated} draftKey={JSON.stringify([state.draftScope, state.environmentId, spaceId, name])}
    onRestored={async () => onUpdated(await loadDocument(name))}
    grant={state.fileDraftGrant} />;
  return <>
    {heading()}
    {available && file && position.ocr && file.revisionId === position.scanRevision &&
      <p className="file-facts file-passage">{reason({ kind: "content", text: position.quote, ...position })}</p>}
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
      file.mime === "application/pdf" ? <PdfDocument file={file} position={position} /> :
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
