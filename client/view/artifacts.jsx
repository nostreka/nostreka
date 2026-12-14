// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, Bookmark, ChevronDown, Crosshair, Eye, FileCode2, FileText, Image, MapPin, Maximize2, X } from "lucide-react";
import { confirm, el, request, run, t } from "./ui.js";
import { Tool } from "./controls.jsx";
import { fileLabel, saveVersion } from "./content.js";

export const imageType = mime => /^image\/(?:png|jpeg|gif|webp|avif|bmp)(?:;|$)/i.test(mime);
const htmlType = mime => /^text\/html(?:;|$)/i.test(mime);
export const canPreview = file => !file.missing && (imageType(file.mime) || htmlType(file.mime));
export const fileKey = ({ source, environmentId, threadId, messageId, fileId }) =>
  JSON.stringify([source, environmentId, threadId, messageId, fileId]);

function decode(file) {
  const bytes = Uint8Array.fromBase64(file.base64);
  if (htmlType(file.mime)) return { html: new TextDecoder().decode(bytes) };
  if (!imageType(file.mime)) throw new Error(t("Cannot preview this type of file.", "Ten typ pliku nie ma podglądu."));
  return { url: URL.createObjectURL(new Blob([bytes], { type: file.mime })) };
}

// A mounted attachment always represents a single revision. Defer the host
// round trip until an inline thumbnail actually approaches the viewport.
function useFile(file, { inline, draft } = {}) {
  const node = useRef(null);
  const [result, setResult] = useState({});
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let disposed = false;
    let url;
    let observer;
    async function read() {
      observer?.disconnect();
      try {
        const data = file.file ? { url: URL.createObjectURL(file.file) } :
          decode(await (draft ? request("previewDraft", { id: file.id }) : request("previewFile", { ref: file.ref })));
        url = data.url;
        if (disposed && url) URL.revokeObjectURL(url);
        if (!disposed) setResult(data);
      } catch (error) {
        if (!disposed) setResult({ error: error.message || t("Preview unavailable.", "Podgląd niedostępny.") });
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
  }, [attempt]);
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

export function Attachment({ file, links, save }) {
  const preview = canPreview(file);
  const picture = preview && imageType(file.mime);
  const Icon = preview ? FileCode2 : FileText;
  const label = fileLabel(file);
  return <div className={"result-file row" + (picture ? " picture" : "")}>
    <button className="open-result" type="button" disabled={file.missing} title={label}
      aria-label={(preview ? t("Preview ", "Podgląd ") : t("Open ", "Otwórz ")) + label}
      onClick={e => run(e.currentTarget, () => links.openFile(file))}>
      {picture ? <Thumbnail file={file} /> : <>
        <Icon /><span className="truncate">{label}{file.missing && t(" · Unavailable", " · Niedostępny")}</span>
        {!file.missing && (preview ? <Maximize2 /> : <ArrowUpRight />)}
      </>}
    </button>
    {save && !file.missing && <Tool icon={Bookmark} label={t("Save this version to Files", "Zapisz tę wersję w plikach")}
      action={() => saveVersion(file, file.ref, links.messages())} />}
  </div>;
}

function Page({ file, html, frame, resize, close, ready, offset }) {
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
      if (typeof link !== "string" || link.length > 8192 || !URL.canParse(link)) return;
      const url = new URL(link);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
      confirm(t("Open link?", "Otworzyć link?"), [el("p", "", url.href)], t("Open", "Otwórz"), () => request("openLink", { url: url.href }));
    }
    window.addEventListener("message", update);
    return () => window.removeEventListener("message", update);
  }, [frame, resize, close, ready, offset]);
  return <iframe ref={frame} title={file.name} src="./preview.html" sandbox="allow-scripts" referrerPolicy="no-referrer"
    onLoad={event => {
      if (sent.current) return;
      sent.current = true;
      event.currentTarget.contentWindow.postMessage({ html, interactive: !!file.publishedHeight, inline: !!resize }, "*");
    }} />;
}

export function InlinePage({ file, links, save, writable }) {
  const { node, html, error, retry } = useFile(file, { inline: true });
  const [height, resize] = useState(file.publishedHeight);
  const frame = useRef(null);
  return <section className="inline-page" ref={node} aria-label={fileLabel(file)}>
    <div className="inline-frame" style={{ height: error ? "auto" : height }}>
      {html != null ? <Page file={file} html={html} frame={frame} resize={resize} /> :
        <div className="preview-message" role="status">{error || t("Loading ", "Wczytywanie ") + fileLabel(file) + "…"}
          {error && <button className="secondary" onClick={retry}>{t("Retry", "Spróbuj ponownie")}</button>}</div>}
    </div>
    <div className="result-actions row">
      <button onClick={() => links.openFile(file)}><Eye />{t("Preview", "Podgląd")}</button>
      {writable && <button onClick={() => links.openFile(file, true)}><Crosshair />{t("Point out a change", "Wskaż zmianę")}</button>}
      <Tool icon={Maximize2} label={t("Open file separately", "Otwórz plik osobno")} action={() => request("openFile", { ref: file.ref })} />
      {save && <Tool icon={Bookmark} label={t("Save this version to Files", "Zapisz tę wersję w plikach")}
        action={() => saveVersion(file, file.ref, links.messages())} />}
    </div>
  </section>;
}

function Canvas({ file, marking, point, mark, cancel, close }) {
  const { url, html, error, retry } = useFile(file);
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

  if (error || broken) return <div className="preview-message">
    <p>{error || t("Couldn’t load this image.", "Nie udało się wczytać obrazu.")}</p>
    <button className="secondary" onClick={() => { setBroken(false); retry(); }}>{t("Retry", "Spróbuj ponownie")}</button>
  </div>;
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

export function Preview({ file, files, shown, change, point, mark, marking, setMarking, close, readOnly }) {
  const key = fileKey(file.ref);
  return <section className="artifact" aria-label={t("File preview", "Podgląd pliku")} inert={!shown} aria-hidden={!shown}>
    <div className="row artifact-bar">
      {imageType(file.mime) ? <Image /> : <FileCode2 />}
      <label className="file-switch">
        <span className="truncate">{fileLabel(file)}</span>
        {files.length > 1 && <><ChevronDown />
          <select aria-label={t("Choose a file or version", "Wybierz plik lub wersję")} value={key} onChange={event => {
            change(event.target.value);
          }}>{files.map(f => <option key={fileKey(f.ref)} value={fileKey(f.ref)}>{fileLabel(f)}</option>)}</select>
        </>}
      </label>
      <span className="grow" />
      {!readOnly && <button className="mark" aria-label={t("Point out a change", "Wskaż zmianę")} aria-pressed={marking}
        onClick={() => setMarking(!marking)}>
        {marking ? <X /> : <Crosshair />}<span>{marking ? t("Cancel", "Anuluj") : t("Point out a change", "Wskaż zmianę")}</span>
      </button>}
      <Tool icon={ArrowUpRight} label={t("Open file separately", "Otwórz plik osobno")} action={() => request("openFile", { ref: file.ref })} />
    </div>
    <div className="stage">
      <Canvas key={key} file={file} point={point?.ref && fileKey(point.ref) === key ? point : undefined}
        marking={marking} mark={mark} cancel={() => setMarking(false)} close={close} />
      {marking && <div className="mark-hint" role="status">{t("Select a point to comment on", "Wskaż miejsce, które chcesz skomentować")}</div>}
    </div>
  </section>;
}
