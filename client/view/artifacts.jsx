// SPDX-License-Identifier: MPL-2.0
import { savedDownload } from "./saved-download.js";
import { unzipSync } from "fflate";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, Bookmark, ChevronDown, ChevronLeft, Crosshair, Download, Eye, FileCode2, FileText, FolderSearch, Image, Laptop, MapPin, MessageSquare, Maximize2, Pin, RefreshCw, X } from "lucide-react";
import { confirm, el, locale, request, run, t } from "./ui.js";
import { CopyText, Tool } from "./controls.jsx";
import { documentLink } from "./space-path.js";
import { attachmentPosition, Markdown, sourceLink, taskLink } from "./markdown.jsx";
import { ReplySelection } from "./replies.jsx";
import { canSave, currentVersion, fileBytes, fileType, inLibrary, isLost, olderVersion, readFile, readImage, sameBytes, versionsOf, watchLost } from "./file-links.js";
import { fileLabel, fileNote, hostFile, previewFile, savedVersion, saveVersion } from "./content.js";
import { sizeLabel } from "./size-label.js";
import { passageLine, pdfPosition } from "./file-passage.js";

export const imageType = mime => /^image\/(?:png|jpeg|gif|webp|avif|bmp)(?:;|$)/i.test(mime);
const vector = mime => /^image\/svg\+xml(?:;|$)/i.test(mime);
const htmlType = mime => /^text\/html(?:;|$)/i.test(mime);
const markdown = file => /^text\/(?:x-)?markdown\b/i.test(file.mime) || /\.(?:md|markdown)$/i.test(file.name);
const word = file => /\.docx$/i.test(file.name);
const readable = file => markdown(file) || /^(?:text\/|application\/json\b)/i.test(file.mime);
const visual = file => imageType(file.mime) || htmlType(file.mime);
const pdf = file => /^application\/pdf(?:;|$)/i.test(file.mime) || /\.pdf$/i.test(file.name);
const zip = file => /^application\/(?:x-)?zip(?:-compressed)?(?:;|$)/i.test(file.mime) || /\.zip$/i.test(file.name);
const fileIcon = file => imageType(file.mime) ? Image : htmlType(file.mime) ? FileCode2 : FileText;
export const canPreview = file => !file.missing && !file.fullSizeBytes && (visual(file) || vector(file.mime) || readable(file) || word(file) || pdf(file) || zip(file));
export const fileKey = ({ source, environmentId, threadId, messageId, fileId }) =>
  JSON.stringify([source, environmentId, threadId, messageId, fileId]);

export function decode(file) {
  if (file.separate) return { separate: true };
  const bytes = fileBytes(file);
  if (pdf(file)) return { pdf: true, url: URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })) };
  if (zip(file)) {
    const entries = [];
    try {
      unzipSync(bytes, { filter({ name, originalSize }) {
        if (!name.endsWith("/")) entries.push({ name, size: originalSize });
        return false;
      } });
    } catch { return { separate: true }; }
    return { entries, bytes };
  }
  if (word(file)) {
    // Read just the body as plain text. Never load external relationships or embedded objects.
    const path = "word/document.xml";
    try {
      const xml = unzipSync(bytes, { filter: entry => entry.name === path &&
        entry.originalSize <= 4 * 1024 * 1024 && entry.size <= 4 * 1024 * 1024 })[path];
      if (!xml) return { separate: true };
      const source = new TextDecoder().decode(xml);
      if (/<!DOCTYPE/i.test(source)) return { separate: true };
      const doc = new DOMParser().parseFromString(source, "application/xml");
      const lines = [];
      let remaining = 1024 * 1024;
      // A text box can contain paragraphs inside another paragraph. Each run
      // belongs only to its nearest paragraph, even when the outer one resumes.
      function visit(node, line) {
        if (node.localName === "p") {
          if (lines.length && --remaining < 0) return false;
          line = lines.push("") - 1;
        }
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child instanceof Text && node.localName === "t" && line !== undefined) {
            remaining -= child.length;
            if (remaining < 0) return false;
            lines[line] += child.data;
          } else if (child.nodeType === Node.ELEMENT_NODE && !visit(child, line)) return false;
        }
        return true;
      }
      return visit(doc.documentElement) && lines.length ? { text: lines.join("\n") } : { separate: true };
    } catch { return { separate: true }; }
  }
  if (htmlType(file.mime)) return { html: new TextDecoder().decode(bytes) };
  if (!imageType(file.mime) && readable(file)) {
    if (bytes.length > 1024 * 1024 || bytes.includes(0)) return { separate: true };
    return { text: new TextDecoder().decode(bytes) };
  }
  if (!imageType(file.mime) && !vector(file.mime)) throw new Error(t("Cannot preview this type of file.", "Ten typ pliku nie ma podglądu."));
  return { url: URL.createObjectURL(new Blob([bytes], { type: file.mime })) };
}

// A mounted attachment always represents a single revision. Defer the host
// round trip until an inline thumbnail actually approaches the viewport.
const openSeparately = file => readFile(file, ({ ref, fileRef }) => inLibrary(file) ?
  request("openSaved", savedVersion(fileRef)) : request("openFile", { ref }));
const useLost = file => useSyncExternalStore(watchLost, () => isLost(file));

function useFile(file, { inline, draft, load = previewFile, skip } = {}) {
  const node = useRef(null);
  const [result, setResult] = useState({});
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (skip) return;
    let disposed = false;
    let url;
    let observer;
    async function read() {
      observer?.disconnect();
      try {
        const data = file.file ? { url: URL.createObjectURL(file.file) } :
          decode(await (draft ? request("previewDraft", { id: file.id }) : readFile(file, load)));
        url = data.url;
        if (disposed && url) URL.revokeObjectURL(url);
        if (!disposed) setResult(data);
      } catch (error) {
        if (error.status === 413 && inLibrary(file)) {
          if (!disposed) setResult({ separate: true });
          return;
        }
        const gone = [403, 404, 410].includes(error.status);
        if (!disposed) setResult({ gone, error: gone ? t("This file is no longer available.", "Ten plik nie jest już dostępny.") :
          t("Couldn’t open this file. Its computer may be offline or the file may be gone.",
            "Nie udało się otworzyć pliku. Jego komputer może być offline albo pliku już nie ma.") });
      }
    }
    if (inline) {
      observer = new IntersectionObserver(entries => {
        if (entries.some(item => item.isIntersecting)) read();
      }, { rootMargin: "160px" });
      observer.observe(node.current);
    } else read();
    return () => {
      disposed = true;
      observer?.disconnect();
      if (url) URL.revokeObjectURL(url);
    };
  }, [attempt, file.fileRef?.delivery]);
  return { ...result, node, retry() { setResult({}); retry(attempt + 1); } };
}

export function Thumbnail({ file, draft = false }) {
  const { url, node, error } = useFile(file, { inline: !draft, draft });
  const [broken, setBroken] = useState(false);
  return <span ref={node} className={"thumbnail" + (!url || broken ? " placeholder" : "")}>
    {url && !broken ? <img src={url} alt={file.name} draggable={false} onError={() => setBroken(true)} /> :
      <><Image />{!draft && <span className="truncate">{error || file.name}</span>}</>}
  </span>;
}

// This button goes away once the retry is accepted. The reader or the card it stood in keeps the focus, and with it Escape.
const handOverFocus = node => () => {
  if (document.activeElement !== node) return;
  (node.closest(".result-file")?.querySelector(".open-result") ?? node.closest(".artifact")?.querySelector(".artifact-bar :is(button, select)"))
    ?.focus({ preventScroll: true });
};

function RetrySave({ file }) {
  if (!file.canRetryDelivery || file.delivery?.state !== "failed" || file.missing) return null;
  const label = t("Retry saving", "Ponów zapis");
  return <button type="button" ref={handOverFocus} className="accent retry-save" aria-label={label + " · " + fileLabel(file)}
    onClick={event => run(event.currentTarget, async () => {
      try {
        await request("retryFileDelivery", { ref: file.ref, operationId: file.delivery.operationId });
      } catch {
        throw new Error(t("Couldn’t retry saving. Check the connection to the source computer.",
          "Nie udało się ponowić zapisu. Sprawdź połączenie z komputerem źródłowym."));
      }
    })}>{label}</button>;
}

export function Attachment({ file, links, save, reply }) {
  const preview = canPreview(file);
  const picture = preview && imageType(file.mime);
  const Icon = fileIcon(file);
  const lost = useLost(file);
  const note = fileNote(lost ? { ...file, missing: true } : file);
  const label = [fileLabel(file), note].filter(Boolean).join(" · ");
  const type = /\.(\w{1,5})$/.exec(file.name)?.[1].toUpperCase();
  const facts = [type, file.version != null && "v" + file.version].filter(Boolean).join(" · ");
  return <div className={"result-file row" + (picture ? " picture" : "")}>
    <button className="open-result" type="button" disabled={file.missing} title={label}
      aria-label={(preview ? t("Preview ", "Podgląd ") : t("Open ", "Otwórz ")) + label}
      onClick={e => run(e.currentTarget, () => links.openFile(file, false,
        reply ? attachmentPosition(e.currentTarget, file, links) : undefined))}>
      {picture ? <><Thumbnail file={file} />{note && <small className="file-note">{note}</small>}</> : <>
        <span className="file-tile"><Icon aria-hidden /></span>
        <span className="grow"><span className="file-name">{file.name}</span>
          <small>{facts}{reply && <>{facts && " · "}{reply}</>}
            {note && <>{(facts || reply) && " · "}<strong className="file-note">{note}</strong></>}</small></span>
      </>}
    </button>
    {!lost && <RetrySave file={file} />}
    {reply && file.missing && links.askFile && <button className="accent" onClick={() => links.askFile(file.name)}>
      {t("Ask for file", "Poproś o plik")}</button>}
    {save && !lost && canSave(file) && <Tool icon={Bookmark} label={t("Save this version to Files", "Zapisz tę wersję w plikach")}
      action={() => saveVersion(file, file.ref, links.messages())} />}
  </div>;
}

export function Page({ file, html, frame, resize, close, ready, offset, openDocument, anchor }) {
  const sent = useRef(false);
  useLayoutEffect(() => {
    const node = frame.current;
    function update(event) {
      if (event.source !== node.contentWindow || !event.data) return;
      const { height, offsetY, link, escape } = event.data;
      if (event.data.ready === true) ready?.();
      if (Number.isSafeInteger(offsetY)) offset?.(Math.max(0, offsetY));
      if (Number.isFinite(height) && height > 0) resize?.(Math.min(20000, Math.max(80, Math.ceil(height))));
      if (document.activeElement !== node || document.querySelector("dialog[open]")) return;
      if (escape) close?.();
      if (typeof link !== "string" || link.length > 8192) return;
      const target = taskLink(link) ?? sourceLink(link);
      if (target) return run(node, target);
      if (openDocument) {
        const position = documentLink(link, file.path);
        if (position) return run(node, () => openDocument(position));
      }
      if (!URL.canParse(link)) return;
      const url = new URL(link);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
      confirm(t("Open link?", "Otworzyć link?"), [el("p", "", url.href)], t("Open", "Otwórz"), () => request("openLink", { url: url.href }));
    }
    window.addEventListener("message", update);
    return () => window.removeEventListener("message", update);
  }, [frame, resize, close, ready, offset, openDocument]);
  return <iframe ref={frame} title={file.name} src="./preview.html" sandbox="allow-scripts" referrerPolicy="no-referrer"
    onLoad={event => {
      if (sent.current) return;
      sent.current = true;
      event.currentTarget.contentWindow.postMessage({ html, anchor, interactive: !!openDocument || !!file.publishedHeight, project: !!openDocument, inline: !!resize }, "*");
    }} />;
}

export function InlinePage({ file, links, save, writable }) {
  const { node, html, error, gone, retry } = useFile(file, { inline: true });
  const lost = useLost(file);
  const note = fileNote(lost ? { ...file, missing: true } : file);
  const [height, resize] = useState(file.publishedHeight);
  const frame = useRef(null);
  return <section className="inline-page" ref={node} aria-label={fileLabel(file)}>
    <div className="inline-frame" style={{ height: error ? "auto" : height }}>
      {html != null ? <Page file={file} html={html} frame={frame} resize={resize} /> :
        <div className="preview-message" role="status">{error || t("Loading ", "Wczytywanie ") + fileLabel(file) + "…"}
          {error && !gone && <button className="secondary" onClick={retry}>{t("Retry", "Spróbuj ponownie")}</button>}</div>}
    </div>
    <div className="result-actions row">
      <small className="file-name">{fileLabel(file)}{note && <> · <strong className="file-note">{note}</strong></>}</small>
      {!lost && <RetrySave file={file} />}
      <button onClick={() => links.openFile(file)}><Eye />{t("Preview", "Podgląd")}</button>
      {writable && !lost && <button onClick={() => links.openFile(file, true)}><Crosshair />{t("Point out a change", "Wskaż zmianę")}</button>}
      {!lost && <Tool icon={Maximize2} label={t("Open file separately", "Otwórz plik osobno")} action={() => openSeparately(file)} />}
      {save && !lost && canSave(file) && <Tool icon={Bookmark} label={t("Save this version to Files", "Zapisz tę wersję w plikach")}
        action={() => saveVersion(file, file.ref, links.messages())} />}
    </div>
  </section>;
}

export function DocumentText({ file, text, truncated, position, links, comment }) {
  const article = useRef(null);
  const { endLine, anchor } = position || {};
  const line = position?.line ?? (position?.quote && word(file) ? passageLine(text, position) : undefined);
  const lines = line ? text.split("\n") : null;
  const highlight = lines && line <= lines.length;
  useLayoutEffect(() => {
    const node = line ? article.current.querySelector("mark") :
      anchor && [...article.current.querySelectorAll("[data-slug]")].find(node => node.dataset.slug === anchor);
    if (node) node.scrollIntoView({ block: line ? "center" : "start" });
  }, [line, anchor, text]);
  return <><article ref={article} className="scroll document-reader" tabIndex={0} aria-label={file.name}>
    <div className="column" dir="auto">
      {word(file) && <small>{links?.openDocument || file.ref?.currentPath ? t("Word text preview.", "Podgląd tekstu Word.") :
        t("Word text preview. Open separately to save the original.", "Podgląd tekstu Word. Otwórz osobno, żeby zapisać oryginał.")}</small>}
      {!text ? <small>{t("Empty file", "Pusty plik")}</small> : !line && markdown(file) ?
        <Markdown text={text} source={file.ref} links={links} /> :
        <pre>{highlight ? <>{lines.slice(0, line - 1).join("\n")}{line > 1 && "\n"}
          <mark>{lines.slice(line - 1, endLine || line).join("\n") || " "}</mark>
          {(endLine || line) < lines.length && "\n"}{lines.slice(endLine || line).join("\n")}</> : text}</pre>}
      {truncated && <small>{t("Showing the first 1 MiB.", "Pokazano pierwszy 1 MiB pliku.")}</small>}
    </div>
  </article>
    {comment && <ReplySelection scroll={article} comment={(text, line) =>
      comment(line ? position.path + ":" + line : position.path, text)} />}
  </>;
}

export function Pdf({ src, name, position }) {
  // Start without the page list, which takes half of a side panel. Firefox reads pagemode, Chrome navpanes.
  return navigator.pdfViewerEnabled ? src && <iframe className="pdf" src={src + "#" + pdfPosition(position) + "pagemode=none&navpanes=0"} title={name} /> :
    <p className="empty"><a href={src} download={name}>{t("Download PDF", "Pobierz PDF")}</a></p>;
}

function saveCopy(name, data) {
  const link = el("a");
  link.download = name;
  link.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([fileBytes(data)], { type: "application/octet-stream" }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

async function downloadVersion(file, load) {
  if (!file.fullSizeBytes || !inLibrary(file)) {
    try { return saveCopy(file.name, await readFile(file, load)); }
    catch (error) { if (error.status !== 413 || !inLibrary(file)) throw error; }
  }
  const version = savedVersion(file.fileRef);
  const blob = await readFile(file, () => savedDownload(offset => request("savedChunk", { ...version, offset })));
  saveCopy(file.name, blob);
}

const maxEntry = 16 * 1024 * 1024;
const maxEntries = 1000;

// Lists the archive without unpacking it. Opening an entry unpacks only that one.
function Archive({ entries, bytes }) {
  const [entry, open] = useState();
  const [failed, fail] = useState();
  useEffect(() => () => { if (entry?.url) URL.revokeObjectURL(entry.url); }, [entry]);
  const unpack = name => unzipSync(bytes, { filter: item => item.name === name && item.originalSize <= maxEntry })[name];
  function show({ name }) {
    fail();
    try {
      const file = { name, mime: fileType(name), bytes: unpack(name) };
      const data = zip(file) ? { separate: true } : decode(file);
      if (data.separate) saveCopy(name.split("/").at(-1), file);
      else open({ ...data, file });
    } catch { fail(name); }
  }
  if (entry) return <div className="archive-entry">
    <button className="row accent" onClick={() => open()}><ChevronLeft /><span className="truncate">{entry.file.name}</span></button>
    <div className="stage"><Opened data={entry} file={entry.file} /></div>
  </div>;
  return <div className="archive scroll" tabIndex={0}>
    {entries.slice(0, maxEntries).map((item, i) => <button key={i} className="row" onClick={() => show(item)} disabled={item.size > maxEntry}
      title={item.size > maxEntry ? t("Too large to open here. Save a copy of the archive.", "Za duży, żeby go tu otworzyć. Zapisz kopię archiwum.") : item.name}>
      {imageType(fileType(item.name)) ? <Image /> : <FileText />}<bdi className="grow truncate">{item.name}</bdi>
      <small>{failed === item.name ? t("Couldn’t open", "Nie udało się otworzyć") : sizeLabel(item.size)}</small></button>)}
    {!entries.length && <p className="preview-message">{t("Empty archive", "Puste archiwum")}</p>}
    {entries.length > maxEntries && <small>{t("Showing the first 1,000 files.", "Pokazano pierwsze 1000 plików.")}</small>}
  </div>;
}

// Decoded bytes in a reader. The caller handles files without a preview.
function Opened({ data, file, position, links, broken }) {
  return data.pdf ? <Pdf src={data.url} name={file.name} position={position} /> :
    data.entries ? <Archive {...data} /> :
    data.url ? <div className="image-canvas"><img src={data.url} alt={file.name} onError={broken} /></div> :
    <DocumentText file={file} text={data.text} position={position} links={links} />;
}

function Versions({ host, path, original, current }) {
  return <div className="views file-versions" role="group" aria-label={t("File version", "Wersja pliku")}>
    <button aria-pressed={!original} onClick={original}>{t("From reply", "Z odpowiedzi")}</button>
    <button aria-pressed={!current} title={path} onClick={current}>
      <span className="truncate">{t("On the computer", "Na komputerze")} · {host}</span></button>
  </div>;
}

// Only an explicit action opens this view. Never execute HTML from disk.
export function HostPreview({ position, revision, threadId, links, original, close, pin, pinned, comment }) {
  const { path } = position;
  const [result, setResult] = useState();
  const [attempt, retry] = useState(0);
  const name = path.split("/").at(-1);
  const file = { name, ref: { source: "seszat", environmentId: links.environmentId, threadId, currentPath: path } };
  const read = input => request("readThreadResource", { threadId, revision, path, ...input });
  const current = useRef();
  current.current = result;
  useEffect(() => {
    let active = true;
    const mime = fileType(name);
    async function load() {
      const data = await (imageType(mime) ? readImage(read, false) :
        read({ kind: mime === "text/plain" && !word(file) ? "file" : "download" }));
      if (!active) return;
      const readAt = new Date().toLocaleTimeString(locale, { timeStyle: "short" });
      const shown = current.current;
      // Every turn reads the file again. An unchanged PDF stays on the same page.
      if (data.kind === "download" && shown?.kind === "download" && sameBytes(shown, data)) return setResult({ ...shown, readAt });
      const opened = data.kind === "download" && decode({ name, mime, ...data });
      setResult({ ...data, ...opened, ...(opened.separate && { kind: "unavailable", reason: "binary" }), readAt });
    }
    // A turn that starts or ends stops this read, then its revision starts the next one.
    load().catch(() => setTimeout(() => { if (active) setResult({ kind: "unavailable" }); }, 1000));
    return () => { active = false; };
  }, [threadId, revision, path, attempt]);
  useEffect(() => () => { if (result?.url) URL.revokeObjectURL(result.url); }, [result?.url]);
  async function save() {
    const data = await read({ kind: "download" });
    if (data.kind !== "download") throw new Error(t("Couldn’t save this file.", "Nie udało się zapisać pliku."));
    saveCopy(name, data);
  }
  const shown = result && result.kind !== "unavailable";
  return <section className="artifact" aria-label={t("Current file", "Aktualny plik")}>
    <div className="row artifact-bar">
      {imageType(fileType(name)) ? <Image /> : <FileText />}
      <div className="grow" title={path} onDoubleClick={pin && !pinned ? pin : undefined}>
        <span className="truncate">{name}{position.line ? ":" + position.line : ""}</span>
        <small className="truncate" title={links.host}>
          {links.host}
          {shown && " · " + result.readAt}
        </small>
      </div>
      <CopyText text={path} label={t("Copy path", "Kopiuj ścieżkę")} />
      {pin && <Tool icon={Pin} label={pinned ? t("File pinned", "Plik przypięty") : t("Pin file", "Przypnij plik")}
        disabled={!!pinned} aria-pressed={!!pinned} action={pin} />}
      {shown && <Tool icon={Download} label={t("Save a copy", "Zapisz kopię")} action={save} />}
      <Tool icon={RefreshCw} label={t("Reload file", "Odśwież plik")} disabled={!result}
        action={() => { setResult(undefined); retry(attempt + 1); }} />
    </div>
    {original && <Versions host={links.host} path={path} original={original} />}
    <bdi className="file-path truncate" title={path}>{result?.path || path}</bdi>
    {!original && <div className="file-facts row wrap"><Laptop aria-hidden />{hostFile(links.host)}
      {shown && !position.fromDisk && links.askFile && <button className="accent" onClick={() => {
        if (links.askFile(path)) close();
      }}>{t("Ask for attachment", "Poproś o załącznik")}</button>}
    </div>}
    <div className="stage">
      {!result ? <div className="preview-message" role="status">{t("Opening file…", "Otwieranie pliku…")}</div> :
        result.kind === "download" ? <Opened data={result} file={file} position={position} links={links}
          broken={() => setResult({ kind: "unavailable", reason: "image" })} /> :
        result.kind === "file" ? <DocumentText file={file} text={result.contents} position={position} links={links}
          truncated={result.truncated} comment={comment} /> :
        <div className="preview-message" role="status">
          <p>{result.reason === "image" ? t("Couldn’t load this image.", "Nie udało się wczytać obrazu.") :
            result.reason === "binary" ? t("This file format has no preview.", "Brak podglądu tego formatu.") :
            result.reason === "too-large" ? t("This file is too large to preview.", "Ten plik jest za duży na podgląd.") :
              t("Couldn’t open this file on ", "Nie udało się otworzyć pliku na komputerze ") + links.host + "."}</p>
          {result.reason === "binary" ? <button className="secondary" onClick={e => run(e.currentTarget, save)}>
            <Download />{t("Save a copy", "Zapisz kopię")}</button> :
          links.askFile && <button className="accent" onClick={() => {
            if (links.askFile(path, position.fromDisk)) close();
          }}>{t("Ask for file", "Poproś o plik")}</button>}
        </div>}
    </div>
  </section>;
}

function Canvas({ file, marking, point, mark, cancel, close, links, position, load, save, lost }) {
  const { url, html, text, pdf, entries, bytes, separate, error, gone, retry } = useFile(file, { load, skip: !canPreview(file) });
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [dimensions, setDimensions] = useState({});
  const canvas = useRef(null);
  const frame = useRef(null);
  const scroll = useRef(0);
  useEffect(() => {
    if (loaded && point) frame.current?.contentWindow.postMessage({ scroll: point.offsetY }, "*");
  }, [loaded, point]);
  const target = useRef(null);
  useEffect(() => {
    if (marking && loaded) target.current?.focus({ preventScroll: true });
  }, [marking, loaded]);

  if (error || broken || lost) return <div className="preview-message">
    <p role="status">{error || (lost ? t("This file is no longer available.", "Ten plik nie jest już dostępny.") : t("Couldn’t load this image.", "Nie udało się wczytać obrazu."))}</p>
    {!gone && !lost && <button className="secondary" onClick={() => { setBroken(false); retry(); }}>{t("Retry", "Spróbuj ponownie")}</button>}
    {links.askFile && <button className="accent" onClick={() => {
      if (links.askFile(position?.path || file.name)) close();
    }}>{t("Ask for file", "Poproś o plik")}</button>}
  </div>;
  if (file.fullSizeBytes && !inLibrary(file)) return <div className="preview-message" role="status">
    {t("This large file will be available to download after saving.", "Ten duży plik będzie można pobrać po zapisaniu w Plikach.")}
  </div>;
  if (separate || !canPreview(file)) return <div className="preview-message">
    <p>{separate || file.fullSizeBytes ? t("This file is too large or can’t be shown here.", "Ten plik jest za duży albo nie da się go tu pokazać.") :
      t("This file format has no preview.", "Brak podglądu tego formatu.")}</p>
    <button className="secondary" onClick={e => run(e.currentTarget, save)}><Download />{t("Save a copy", "Zapisz kopię")}</button>
  </div>;
  if (text != null || pdf || entries) return <Opened data={{ url, text, pdf, entries, bytes }} file={file}
    position={position} links={links} />;
  if (!url && html == null) return <div className="preview-message" role="status">{t("Opening preview…", "Otwieranie podglądu…")}</div>;
  // Adapted from VisualResult (MIT, see seszat/T3-LICENSE).
  function pick(event) {
    const rect = event.currentTarget.getBoundingClientRect();
    mark({
      ref: file.ref, label: fileLabel(file), offsetY: scroll.current,
      x: Math.round(event.detail ? event.clientX - rect.left : rect.width / 2),
      y: Math.round(event.detail ? event.clientY - rect.top : rect.height / 2),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    });
  }

  return <div ref={canvas} className={url ? "image-canvas" : "page-canvas"} style={dimensions}>
    {url ? <img src={url} alt={file.name} draggable={false} onLoad={event => {
      const { naturalWidth: w, naturalHeight: h } = event.currentTarget;
      setDimensions({ width: "min(100cqw, " + w + "px, " + (100 * w / h) + "cqh)", aspectRatio: w / h });
      setLoaded(true);
    }} onError={() => setBroken(true)} /> :
      <Page file={file} html={html} frame={frame} ready={() => setLoaded(true)} close={close} offset={y => {
        scroll.current = y;
        canvas.current.style.setProperty("--scroll", y + "px");
      }} />}
    {marking && loaded && <button className="mark-target" aria-label={t("Select a point for feedback", "Wskaż miejsce, które chcesz skomentować")}
      ref={target} onClick={pick} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); cancel(); }
      }} />}
    {point && !marking && loaded && <span className="pin" aria-hidden="true"
      style={{ left: (100 * point.x / point.width) + "%", top: url ? (100 * point.y / point.height) + "%" :
        "calc(" + (point.y + point.offsetY) + "px - var(--scroll, 0px))" }}><MapPin /></span>}
  </div>;
}

// Which version this is, where it came from and whether it is stored.
function Facts({ file, files, change, source, lost, about }) {
  const older = olderVersion(file);
  const current = currentVersion(file, files);
  const delivery = lost ? t("This version is no longer available.", "Ta wersja nie jest już dostępna.") : { pending: file.delivery?.reason ? fileNote(file) : t("Saving to Files. Not confirmed yet.", "Zapisywanie w Plikach. Jeszcze bez potwierdzenia."),
    failed: fileNote(file),
    confirmed: t("Saved in Files.", "Zapisano w Plikach.") }[file.fileRef?.delivery];
  const version = older ? t("Older version. There is a newer one.", "Starsza wersja. Jest nowsza.") :
    !lost && versionsOf(file, files).length > 1 && t("Current version.", "Aktualna wersja.");
  if (!version && !delivery && !source && !about) return;
  return <div className="file-facts row wrap">
    {about}
    {(version || delivery) && <span role="status">
      {version && <span className={older ? "warning" : ""}>{version}</span>}{version && delivery && " "}
      {delivery && <span className={lost || file.fileRef.delivery === "failed" ? "warning" : ""}>{delivery}</span>}</span>}
    {!lost && <RetrySave file={file} />}
    {current && <button className="accent" onClick={event => {
      // This button goes away with the older version. The name of the file keeps the focus in the reader.
      event.currentTarget.closest(".artifact").querySelector(".file-switch select").focus();
      change(fileKey(current.ref));
    }}>{t("Open newer version", "Otwórz nowszą wersję")}</button>}
    {source && <button className="file-source" title={t("Show in conversation", "Pokaż w rozmowie")} onClick={source.open}>
      <MessageSquare aria-hidden />{source.label}</button>}
  </div>;
}

// The reader of one exact version. A list of files can use it too, with its own `load` and without the marking props.
export function Preview({ file, files = [file], change, point, mark, marking = false, setMarking, close, readOnly, links = {}, position,
  source, load = previewFile, separate = () => openSeparately(file), before, after, about, passage, inFiles = false,
  save = () => downloadVersion(file, load) }) {
  const key = fileKey(file.ref);
  const download = !file.fullSizeBytes || inLibrary(file);
  const Icon = fileIcon(file);
  const lost = useLost(file);
  return <section className="artifact" aria-label={t("File preview", "Podgląd pliku")}>
    <div className="row artifact-bar">
      {before}
      <Icon />
      <label className="file-switch">
        <span className="truncate">{fileLabel(file)}</span>
        {files.length > 1 && <><ChevronDown />
          <select aria-label={t("Choose a file or version", "Wybierz plik lub wersję")} value={key} onChange={event => {
            change(event.target.value);
          }}>{files.map(f => <option key={fileKey(f.ref)} value={fileKey(f.ref)}>{[fileLabel(f), fileNote(f)].filter(Boolean).join(" · ")}</option>)}</select>
        </>}
      </label>
      <span className="grow" />
      {!readOnly && !lost && setMarking && visual(file) && <button className="mark" aria-label={t("Point out a change", "Wskaż zmianę")} aria-pressed={marking}
        onClick={() => setMarking(!marking)}>
        {marking ? <X /> : <Crosshair />}<span>{marking ? t("Cancel", "Anuluj") : t("Point out a change", "Wskaż zmianę")}</span>
      </button>}
      {!lost && download && <Tool icon={Download} label={t("Save a copy", "Zapisz kopię")} action={save} />}
      {!lost && separate && canPreview(file) && <Tool icon={ArrowUpRight} label={t("Open file separately", "Otwórz plik osobno")} action={separate} />}
      {!lost && !inFiles && inLibrary(file) && <Tool icon={FolderSearch} label={t("Show in Files", "Pokaż w Plikach")} action={() =>
        request("openSpace", { spaceId: file.fileRef.spaceId, show: { tab: "files", file: { id: file.fileRef.itemId, versionId: file.fileRef.revisionId } } })} />}
      {after}
    </div>
    <Facts file={file} files={files} change={change} source={source} lost={lost} about={about} />
    {passage && !lost && <p className="file-facts file-passage">{passage}</p>}
    {position && links.canRead?.(file.ref) &&
      <Versions host={links.host} path={position.path} current={() => links.openCurrent(position, key)} />}
    <div className="stage">
      <Canvas key={key} file={file} links={links} position={position} point={point?.ref && fileKey(point.ref) === key ? point : undefined}
        marking={marking} mark={mark} cancel={() => setMarking(false)} close={close} load={load} save={save} lost={lost} />
      {marking && <div className="mark-hint" role="status">{t("Select a point to comment on", "Wskaż miejsce, które chcesz skomentować")}</div>}
    </div>
  </section>;
}
