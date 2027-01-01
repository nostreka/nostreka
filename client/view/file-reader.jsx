// SPDX-License-Identifier: MPL-2.0
// The reader beside the list of files. On a narrow page it covers the list.
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ChevronLeft, MoreHorizontal, SquareArrowOutUpRight, X } from "lucide-react";
import { fileKey, Preview } from "./artifacts.jsx";
import { Tool } from "./controls.jsx";
import { htmlPreview } from "./document.jsx";
import { readPreview } from "./file-passage.js";
import { reason } from "./file-finder.js";
import { date, request, t } from "./ui.js";

const maxPreview = 16 * 1024 * 1024;
const plain = /^application\/(?:json|xml|javascript)\b/;

function savedVersions({ item, spaceId, revisionId, versions }) {
  const numbered = versions.every(version => version.version != null);
  return versions.map(version => ({
    name: numbered || versions.length < 2 ? version.name : version.name + " · " + date(version.createdAt),
    mime: item.mime ?? mimeOf(version.name), ...(numbered && versions.length > 1 && { version: version.version }),
    ref: { source: "library", threadId: item.id, messageId: version.id, fileId: item.id },
    fileRef: { version: 1, spaceId, itemId: item.id, origin: "saved", delivery: "unknown", ...item.fileRef,
      revisionId: version.id, currentRevisionId: revisionId },
  }));
}

const types = { md: "text/markdown", markdown: "text/markdown", html: "text/html", htm: "text/html", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml", pdf: "application/pdf",
  zip: "application/zip", txt: "text/plain", csv: "text/plain", json: "text/plain", xml: "text/plain", js: "text/plain", ts: "text/plain",
  css: "text/plain", log: "text/plain", yaml: "text/plain", yml: "text/plain", toml: "text/plain", ics: "text/plain", eml: "text/plain" };
const mimeOf = name => types[/\.(\w+)$/.exec(name)?.[1].toLowerCase()] ?? "application/octet-stream";

async function readFolderFile(source, passage) {
  const { kind, path, entry } = source;
  if (entry?.dataless || entry?.size > maxPreview) return { separate: true };
  const data = await readPreview(request, source, passage);
  const file = { name: path, mime: entry?.mime && !plain.test(entry.mime) ? entry.mime : mimeOf(path) };
  if (data.text === undefined) return { ...file, base64: data.base64 };
  const text = file.mime === "text/html" && kind === "folder" ? await htmlPreview(data.text, path) : data.text;
  return { ...file, bytes: new TextEncoder().encode(text) };
}

function Reader({ file, copy, version, passage, change, close, openPage, more, save, links }) {
  const saved = file.kind === "saved";
  const mime = file.entry?.mime;
  const files = saved ? savedVersions(file) : [{ name: file.name, mime: mime && !plain.test(mime) ? mime : mimeOf(file.name),
    ref: { source: "space", threadId: file.spaceId, messageId: passage?.ocr ? passage.revisionId : file.revisionId, fileId: file.path } }];
  const shown = files.find(row => row.ref.messageId === version) ?? files.find(row => row.ref.messageId === file.revisionId) ?? files[0];
  // A preview opened by name may already hold newer bytes than the search result.
  return <Preview key={passage?.ocr ? passage.revisionId : undefined} file={shown} files={files} readOnly links={links} inFiles
    position={passage} passage={passage && reason({ kind: "content", text: passage.quote, ...passage })}
    change={key => change(files.find(row => fileKey(row.ref) === key).ref.messageId)} close={close} separate={null}
    load={saved ? row => request("previewSaved", { id: row.ref.threadId, versionId: row.ref.messageId }) : () => readFolderFile(file, passage)}
    save={saved ? undefined : save}
    about={copy && <><span>{copy.label}</span>{copy.original && <button className="accent" onClick={copy.original}>{t("Show the original", "Pokaż oryginał")}</button>}</>}
    before={<button className="tool reader-close" aria-label={t("Close preview", "Zamknij podgląd")} title={t("Close preview", "Zamknij podgląd")} onClick={close}>
      <ChevronLeft className="narrow" /><X className="wide" /></button>}
    after={<>
      {openPage && <Tool icon={SquareArrowOutUpRight} label={file.kind === "project" ? t("Open in the project", "Otwórz w projekcie") :
        t("Open full page to edit", "Otwórz na całej stronie, żeby edytować")} action={openPage} />}
      {more && <Tool icon={MoreHorizontal} label={t("Actions", "Opcje")} action={more} />}
    </>} />;
}

export function fileReader(node) {
  const root = createRoot(node);
  return {
    // Another file or revision starts a fresh reader. The same one keeps its page and scroll position.
    // It is there at once, so the focus can go to it.
    show: props => flushSync(() => root.render(<Reader key={props.file.key + "\n" + props.file.revisionId} {...props} />)),
    clear: () => root.render(null),
    dispose: () => root.unmount(),
  };
}
