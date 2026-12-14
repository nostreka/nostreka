// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Bookmark, ChevronDown, Crosshair, FileCode2, FileText, Image, MapPin, Maximize2, X } from "lucide-react";
import { request, run } from "./ui.js";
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
  if (!imageType(file.mime)) throw new Error("Cannot preview this type of file.");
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
        if (!disposed) setResult({ error: error.message || "Preview unavailable." });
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
      aria-label={(preview ? "Preview " : "Open ") + label}
      onClick={e => run(e.currentTarget, () => links.openFile(file))}>
      {picture ? <Thumbnail file={file} /> : <>
        <Icon /><span className="truncate">{label}{file.missing && " · Unavailable"}</span>
        {!file.missing && (preview ? <Maximize2 /> : <ArrowUpRight />)}
      </>}
    </button>
    {save && !file.missing && <Tool icon={Bookmark} label="Save this version to Files"
      action={() => saveVersion(file, file.ref, links.messages())} />}
  </div>;
}

function Canvas({ file, marking, point, mark, cancel }) {
  const { url, html, error, retry } = useFile(file);
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [dimensions, setDimensions] = useState({});
  const canvas = useRef(null);
  const frame = useRef(null);
  const scroll = useRef(0);
  useEffect(() => {
    function onScroll(event) {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      if (event.data?.ready === true) setLoaded(true);
      if (!Number.isSafeInteger(event.data?.offsetY)) return;
      scroll.current = Math.max(0, event.data.offsetY);
      canvas.current.style.setProperty("--scroll", scroll.current + "px");
    }
    window.addEventListener("message", onScroll);
    return () => window.removeEventListener("message", onScroll);
  }, []);
  useEffect(() => {
    if (loaded && point) frame.current?.contentWindow.postMessage({ scroll: point.offsetY }, "*");
  }, [loaded, point]);
  const target = useRef(null);
  useEffect(() => {
    if (marking && loaded) target.current?.focus({ preventScroll: true });
  }, [marking, loaded]);

  if (error || broken) return <div className="preview-message">
    <p>{error || "Couldn’t load this image."}</p>
    <button className="secondary" onClick={() => { setBroken(false); retry(); }}>Retry</button>
  </div>;
  if (!url && html == null) return <div className="preview-message" role="status">Opening preview…</div>;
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
      <iframe ref={frame} title={file.name} src="./preview.html" sandbox="allow-scripts" referrerPolicy="no-referrer"
        onLoad={event => {
          if (loaded) return;
          event.currentTarget.contentWindow.postMessage({ html, interactive: !file.historical && !!file.version }, "*");
        }} />}
    {marking && loaded && <button className="mark-target" aria-label="Select a point for feedback"
      ref={target} onClick={pick} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); cancel(); }
      }} />}
    {point && !marking && loaded && <span className="pin" aria-hidden="true"
      style={{ left: (100 * point.x / point.width) + "%", top: url ? (100 * point.y / point.height) + "%" :
        "calc(" + (point.y + point.offsetY) + "px - var(--scroll, 0px))" }}><MapPin /></span>}
  </div>;
}

export function Preview({ file, files, shown, change, point, mark, readOnly }) {
  const [marking, setMarking] = useState(false);
  useEffect(() => { if (!shown || readOnly) setMarking(false); }, [shown, readOnly]);
  const key = fileKey(file.ref);
  return <section className="artifact" aria-label="Artifact preview" inert={!shown} aria-hidden={!shown}>
    <div className="row artifact-bar">
      {imageType(file.mime) ? <Image /> : <FileCode2 />}
      <label className="file-switch">
        <span className="truncate">{fileLabel(file)}</span>
        {files.length > 1 && <><ChevronDown />
          <select aria-label="Choose an artifact or version" value={key} onChange={event => {
            setMarking(false);
            change(event.target.value);
          }}>{files.map(f => <option key={fileKey(f.ref)} value={fileKey(f.ref)}>{fileLabel(f)}</option>)}</select>
        </>}
      </label>
      <span className="grow" />
      {!readOnly && <button className="mark" aria-label="Point out a change" aria-pressed={marking}
        onClick={() => setMarking(!marking)}>
        {marking ? <X /> : <Crosshair />}<span>{marking ? "Cancel" : "Point out a change"}</span>
      </button>}
      <Tool icon={ArrowUpRight} label="Open file separately" action={() => request("openFile", { ref: file.ref })} />
    </div>
    <div className="stage">
      <Canvas key={key} file={file} point={point?.ref && fileKey(point.ref) === key ? point : undefined}
        marking={marking} mark={selection => { setMarking(false); mark(selection); }} cancel={() => setMarking(false)} />
      {marking && <div className="mark-hint" role="status">Select a point to comment on</div>}
    </div>
  </section>;
}
