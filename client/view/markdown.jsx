// SPDX-License-Identifier: MPL-2.0
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, FileText, Globe, Laptop, X } from "lucide-react";
import { splitFilePathPosition } from "../t3/fileLinks";
import { ChatMarkdown, CHAT_MARKDOWN_COMPONENTS } from "../t3/ChatMarkdown.jsx";
import { parseCheckBlock, parseSourcesBlock } from "../../shared/document-notes.mjs";
import { stageMark } from "./task-board.js";
import { request, run, t } from "./ui.js";
import { CopyText, openReference, Tool } from "./controls.jsx";
import { documentLink, documentImage } from "./space-path.js";
import { fileBytes, fileType, readImage } from "./file-links.js";
import { hostFile } from "./content.js";

const Links = createContext(null);

function MissingFile({ position, links, close }) {
  const { path } = position;
  const row = useRef(null);
  useEffect(() => {
    row.current.querySelector("button")?.focus({ preventScroll: true });
    row.current.scrollIntoView({ block: "nearest" });
  }, [path]);
  return <div ref={row} className="missing-file row wrap" onKeyDown={e => {
    if (e.key === "Escape") { e.preventDefault(); close(); }
  }}>
    <span className="grow" role="status">
      <strong className="truncate" title={path}>{path.split(/[\\/]/).at(-1)}</strong>
      <small>{links.offline ? t("Reconnect to open files.", "Połącz się ponownie, żeby otworzyć pliki.") :
        t("No copy in this reply.", "Brak kopii w odpowiedzi.")}</small>
    </span>
    {links.askFile && <div className="row file-actions">
      <button className="accent" type="button" onClick={() => {
        if (links.askFile(path)) close(false);
      }}>{t("Ask for file", "Poproś o plik")}</button>
    </div>}
    <div className="row file-tools">
      <CopyText text={path} label={t("Copy path", "Kopiuj ścieżkę")} />
      <Tool icon={X} label={t("Dismiss", "Zamknij")} action={() => close()} />
    </div>
  </div>;
}

export async function imageSource(position) {
  const entry = await request("spaceFilesStat", { path: position.name });
  if (entry.dataless || entry.size > 16 * 1024 * 1024) throw new Error(t("Image unavailable.", "Obraz niedostępny."));
  const { mime, base64 } = await request("spaceFilesRead", { path: position.name, asBase64: true });
  if (!mime.startsWith("image/")) throw new Error(t("Invalid image.", "Nieprawidłowy obraz."));
  return "data:" + mime + ";base64," + base64;
}

function taskUid(href) {
  let uid = /^nostreka:\/\/task\/([a-z0-9]{26})$/i.exec(href)?.[1];
  if (!uid && /^https:\/\//i.test(href) && URL.canParse(href)) {
    const url = new URL(href);
    if (url.host !== "work.nostreka.dev" || url.pathname !== "/kata" || url.username || url.password) return;
    uid = url.searchParams.get("issue");
  }
  if (uid && /^[a-z0-9]{26}$/i.test(uid)) return uid;
}

export function taskLink(href) {
  const uid = taskUid(href);
  if (!uid) return;
  return async () => {
    try {
      await request("openTask", { uid });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new Error(t("Task unavailable. Check your connection and try again.",
        "Zadanie niedostępne. Sprawdź połączenie i spróbuj ponownie."));
    }
  };
}

// An entry that an answer cites, in the version that was read.
export function sourceLink(href) {
  const [, space, itemId, revisionId, line] = /^nostreka:\/\/document\/([^/?#\s]+)\/([^/?#\s]+)\/([^/?#\s]+)(?:#L([1-9]\d{0,6}))?$/.exec(href) ?? [];
  if (!space) return;
  return async () => {
    try {
      await request("openSource", { space, itemId, revisionId, line: line && Number(line) });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new Error(error.status === 404 ?
        t("This source is no longer available here.", "To źródło nie jest już tu dostępne.") :
        t("Couldn’t open the source. Check your connection and try again.", "Nie udało się otworzyć źródła. Sprawdź połączenie i spróbuj ponownie."));
    }
  };
}

// Opens the friction reports section of a Space when a serious report has no task or conversation link.
export function spaceReportsLink(href) {
  const [, raw] = /^nostreka:\/\/space\/([^/?#\s]+)\/reports$/.exec(href) ?? [];
  if (!raw) return;
  let spaceId;
  try { spaceId = decodeURIComponent(raw); } catch { return; }
  if (!spaceId) return;
  return async () => {
    try {
      await request("openSpace", { spaceId, show: { tab: "", reports: true } });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new Error(t("Space unavailable. Check your connection and try again.",
        "Przestrzeń niedostępna. Sprawdź połączenie i spróbuj ponownie."));
    }
  };
}

function target(href, links) {
  if (!href) return;
  const task = links && taskLink(href);
  if (task) return { action: task };
  const source = links && sourceLink(href);
  if (source) return { icon: FileText, action: source };
  const reports = links && spaceReportsLink(href);
  if (reports) return { action: reports };
  // Older messages of an imported chat have no files or threads to open, but a web address still works.
  if (/^https?:\/\//i.test(href) && URL.canParse(href)) {
    const url = new URL(href);
    if (!url.username && !url.password) return { action: () => request("openLink", { url: url.href }) };
  }
  if (!links) return;
  if (links.openDocument && !href.startsWith("#")) {
    const position = documentLink(href, links.path, links.project);
    if (position) return { icon: FileText, action: () => links.openDocument(position) };
    return;
  }
  const preview = /^nostreka-preview:([^/?#\s]+)$/.exec(href);
  if (preview) return links.openPreview && { icon: Globe, action: () => links.openPreview(preview[1]) };
  const thread = /^t3-thread:\/\/(?:v1\/|v2\/([^/?#]+)\/)([^/?#]+)(?:#([^/?#]+))?$/.exec(href);
  if (thread && (thread[1] || !thread[3])) return { action: () => {
    const ref = { source: "seszat", environmentId: thread[1] || links.environmentId, threadId: thread[2], messageId: thread[3] };
    if (links.openThread) return links.openThread(ref);
    return openReference(ref);
  } };
  if (href.startsWith("#")) {
    let slug;
    try { slug = decodeURIComponent(href.slice(1)); } catch { return; }
    return { action: event => {
      const heading = [...event.currentTarget.closest("article").querySelectorAll("[data-slug]")]
        .find(node => node.dataset.slug === slug);
      heading?.scrollIntoView({ block: "start" });
    } };
  }
  const [path, hash] = href.replace(/^file:\/\/(?=\/)/, "").split("#");
  if (path.includes("?")) return;
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { return; }
  if (!decoded || /[\p{Cc}\p{Bidi_Control}]/u.test(decoded)) return;
  const position = splitFilePathPosition(decoded, "#" + hash);
  // A relative filename can be just LICENSE. Check for schemes after removing :line.
  if (!position.path || /^\.{1,2}$|^\/\//.test(position.path) ||
      (!position.path.startsWith("attachment:") && /^[^/]*:/.test(position.path))) return;
  if (hash && !position.line) {
    try { position.anchor = decodeURIComponent(hash); } catch { return; }
  }
  return { position, action: event => {
    const onHost = !decoded.startsWith("attachment:") && links.canRead(links.source);
    if (onHost && links.source.currentPath) {
      const base = links.source.currentPath;
      const path = /^(?:\/|~\/)/.test(decoded) ? position.path : base.slice(0, base.lastIndexOf("/") + 1) + position.path;
      return links.openCurrent({ ...position, path, fromDisk: true });
    }
    const file = links.findFile(links.source, position.path);
    if (file && !file.missing && (!links.offline || links.opensOffline?.(file))) {
      const named = !decoded.startsWith("attachment:") && position.path !== file.id;
      return links.openFile(file, false, named ? position : undefined);
    }
    if (onHost) return links.openCurrent(position);
    links.missing({ position, origin: event.currentTarget });
  } };
}

// Attachments have names, not paths. Use a unique, named link in this reply
// so its result row and the inline link can both offer the same host version.
export function attachmentPosition(button, file, links) {
  const paths = new Set();
  for (const link of button.closest(".body").querySelectorAll("[data-file-path]")) {
    const path = link.dataset.filePath;
    if (path && !path.startsWith("attachment:") && path !== file.id && links.findFile(file.ref, path)?.id === file.id)
      paths.add(path);
  }
  if (paths.size === 1) return { path: [...paths][0] };
}

// How the linked tasks stand now, whatever the message said when it was written. Only links on the screen are read.
const tasks = new Map(), taskReaders = new Set();
const FRESH = 30_000;
async function readTask(uid, change) {
  const known = tasks.get(uid);
  if (!change && known && Date.now() - known.at < FRESH) return;
  const at = Date.now();
  tasks.set(uid, { ...known, at });
  try {
    const task = await request("resolveTask", { uid, ...change });
    // An answer from before a later change says less than what is shown.
    if (tasks.get(uid)?.at === at) tasks.set(uid, { at, task });
  } catch (error) {
    if (change) {
      // Show how it really stands.
      tasks.delete(uid);
      void readTask(uid);
      throw error;
    }
  } finally { for (const read of taskReaders) read(); }
}

function TaskState({ uid }) {
  const node = useRef(null);
  const [task, show] = useState(tasks.get(uid)?.task);
  useEffect(() => {
    let seen = false;
    const read = () => { if (seen && !document.hidden) void readTask(uid); };
    const update = () => show(tasks.get(uid)?.task);
    const observer = new IntersectionObserver(([entry]) => { seen = entry.isIntersecting; read(); });
    observer.observe(node.current);
    taskReaders.add(update);
    document.addEventListener("visibilitychange", read);
    const timer = setInterval(read, 60_000);
    return () => {
      observer.disconnect();
      taskReaders.delete(update);
      document.removeEventListener("visibilitychange", read);
      clearInterval(timer);
    };
  }, [uid]);
  // A home from before this tells no stage. The link works as it did.
  const shown = task?.stage;
  return <span ref={node} className="md-task">
    {shown && <span ref={mark => mark?.replaceChildren(stageMark(task))} />}
    {shown && shown !== "done" && !task.inheritedPause && (task.go || task.paused) && <button type="button" className="md-link" onClick={event =>
      run(event.currentTarget, () => readTask(uid, { paused: !task.paused }))}>
      {task.paused ? t("Resume", "Wznów") : t("Pause", "Wstrzymaj")}</button>}
  </span>;
}

function Link({ children, href }) {
  const links = useContext(Links);
  const link = target(href, links);
  if (!link) return children;
  const uid = links && taskUid(href);
  const path = link.position?.path;
  // A file on a computer can change or go away. One that came with the message can't.
  const onHost = path && !path.startsWith("attachment:") && !links.findFile?.(links.source, path) &&
    hostFile(links.canRead?.(links.source) && links.host);
  const Icon = link.icon || (onHost ? Laptop : path ? FileText : ArrowUpRight);
  const button = <button type="button" className="md-link" title={uid || href.startsWith("nostreka://document/") || href.startsWith("nostreka://space/") ? undefined : onHost ? href + "\n" + onHost : href} aria-description={onHost || undefined} data-file-path={path} onClick={event => {
    const element = event.currentTarget;
    run(element, () => link.action(event));
  }}><Links.Provider value={null}>{children}</Links.Provider><Icon aria-hidden="true" /></button>;
  return uid ? <>{button}<TaskState key={uid} uid={uid} /></> : button;
}

function InlineImage({ links, position, alt, fallback }) {
  const node = useRef(null);
  const [url, show] = useState();
  const threadId = links.source?.threadId;
  const revision = links.readRevision;
  const { path, name } = position;
  useEffect(() => {
    // Every turn changes the revision. Keep an image that has loaded.
    if (url !== undefined) return;
    let active = true;
    async function hostImage() {
      const data = await readImage(input => request("readThreadResource", { threadId, revision, path, ...input }), true);
      if (active && data.kind === "download")
        return URL.createObjectURL(new Blob([fileBytes(data)], { type: fileType(path) }));
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting || !active) return;
      observer.disconnect();
      (name ? imageSource(position) : hostImage()).then(src => { if (active) show(src); }, () => {});
    }, { rootMargin: "160px" });
    observer.observe(node.current);
    return () => { active = false; observer.disconnect(); };
  }, [threadId, revision, path, name]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return <span ref={node}>{url ?
    <button className="md-screenshot" title={links.host} type="button" onClick={() => name ? links.openDocument(position) : links.openCurrent(position)}>
      <img src={url} alt={alt} onError={() => show(null)} />
    </button> : fallback}</span>;
}

function ImageLink({ src, alt }) {
  const links = useContext(Links);
  const label = alt || t("Image", "Obraz");
  if (!links) return label;
  const fallback = <Link href={src}>{label}</Link>;
  if (links.openDocument && src) {
    const position = links.images !== false && documentImage(src, links.path, links.project);
    return position ? <InlineImage key={src} position={position} links={links} alt={label} fallback={fallback} /> : fallback;
  }
  if (!links.images || !links.canRead(links.source)) return fallback;
  const position = target(src, links)?.position;
  if (!position || position.path.startsWith("attachment:") || !fileType(position.path).startsWith("image/") ||
      links.findFile(links.source, position.path)) return fallback;
  return <InlineImage key={position.path} position={position} links={links}
    alt={label} fallback={fallback} />;
}

const textOfNode = node => node?.value ?? node?.children?.map(textOfNode).join("") ?? "";

function CheckBlock({ parsed, links }) {
  const parts = [
    parsed.steps && [t("Steps", "Przebieg"), parsed.steps],
    parsed.sources && [t("Sources", "Źródła"), parsed.sources],
    parsed.versions && [t("Versions", "Wersje"), parsed.versions],
  ].filter(Boolean);
  return <aside className="doc-note doc-check">
    <p className="doc-note-label">{t("What was checked here", "Co tu sprawdzono")}</p>
    <div className="doc-note-body"><Markdown text={parsed.result} links={links} /></div>
    <div className="doc-note-uncertain">
      {parsed.uncertain ? <>
        <span className="doc-note-key">{t("Uncertain:", "Niepewne:")}</span>{" "}
        <Markdown text={parsed.uncertain} links={links} />
      </> : <p className="muted">{t("Limits of this check were not recorded.", "Nie zapisano ograniczeń tej próby.")}</p>}
    </div>
    {parts.length > 0 && <details className="doc-note-details">
      <summary>{parts.map(([label]) => label).join(" · ")}</summary>
      <div className="stack doc-note-expanded">
        {parts.map(([label, content]) => <div key={label} className="doc-note-section">
          <p className="doc-note-label">{label}</p>
          <Markdown text={content} links={links} />
        </div>)}
      </div>
    </details>}
  </aside>;
}

function SourcesBlock({ parsed, links }) {
  return <aside className="doc-note doc-sources">
    <details className="doc-note-details">
      <summary>{t(`Sources: ${parsed.count}`, `Źródła: ${parsed.count}`)}</summary>
      <div className="doc-note-expanded"><Markdown text={parsed.markdown} links={links} /></div>
    </details>
  </aside>;
}

function DocumentPre(props) {
  const links = useContext(Links);
  const DefaultPre = CHAT_MARKDOWN_COMPONENTS.pre;
  if (links?.openDocument && props.node?.position?.start?.column === 1) {
    const language = props.node.children?.[0]?.properties?.className?.find(c => c.startsWith("language-"))?.slice(9)?.toLowerCase();
    if (language === "check") {
      const parsed = parseCheckBlock(textOfNode(props.node));
      if (parsed) return <CheckBlock parsed={parsed} links={links} />;
    } else if (language === "sources") {
      const parsed = parseSourcesBlock(textOfNode(props.node));
      if (parsed) return <SourcesBlock parsed={parsed} links={links} />;
    }
  }
  return <DefaultPre {...props} />;
}

const components = {
  ...CHAT_MARKDOWN_COMPONENTS,
  a: Link,
  img: ImageLink,
  pre: DocumentPre,
};

export const Markdown = memo(function Markdown({ links, source, images, ...props }) {
  const [unavailable, missing] = useState(null);
  const context = useMemo(() => links && { ...links, source, missing, images }, [links, source, images]);
  return <Links.Provider value={context}>
    <ChatMarkdown {...props} components={components} />
    {links && unavailable && <MissingFile position={unavailable.position} links={context} close={(restore = true) => {
      missing(null);
      if (restore) unavailable.origin.focus();
    }} />}
  </Links.Provider>;
});
