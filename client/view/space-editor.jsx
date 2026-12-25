// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Download, History, X } from "lucide-react";
import { Tool } from "./controls.jsx";
import { download, sizeLabel } from "./space-files.js";
import { readDraft, saveShortcut, writeDraft } from "./space-edit-session.js";
import { hostError, locale, report, request, run, t } from "./ui.js";

const CodeEditor = lazy(() => import("./code-editor.jsx"));
const loading = <p className="empty">{t("Loading…", "Wczytywanie…")}</p>;
const limit = 10 * 1024 * 1024;
const latestLabel = t("Latest on disk", "Na dysku");
const yours = t("Your edits", "Twoje zmiany");
const versionTime = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" });
const versionDate = iso => versionTime.format(new Date(iso));
const versionsLabel = t("Text history", "Historia tekstu");

export function editable(file) {
  return typeof file.text === "string" && !file.text.includes("\0") && !file.readOnly && !file.dataless && file.size <= limit &&
    /^(text\/|application\/(json|xml|javascript))/.test(file.mime);
}

export function LargeText({ path, text }) {
  return <Suspense fallback={loading}><CodeEditor path={path} text={text} /></Suspense>;
}

function Versions({ file, dirty, close, restore, saving }) {
  const { path } = file;
  const [rows, setRows] = useState();
  const [selected, select] = useState();
  const [version, setVersion] = useState();
  const [error, setError] = useState();
  useEffect(() => {
    let active = true;
    request("spaceFilesUndoList", { path }).then(result => {
      if (!active) return;
      setRows(result);
      select(current => current ?? result.find(row => row.revisionId !== file.revisionId)?.revisionId ?? result[0]?.revisionId);
    }, error => { if (active) setError(hostError(error.message)); });
    return () => { active = false; };
  }, [file.revisionId]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    setError(null);
    request("spaceFilesUndoRead", { path, revisionId: selected }).then(
      result => { if (active) setVersion(result); },
      error => { if (active) setError(hostError(error.message)); });
    return () => { active = false; };
  }, [selected]);
  const ready = version && version.revisionId === selected;
  return <section className="file-history">
    <div className="row">
      <strong className="grow">{versionsLabel}</strong>
      {dirty && <small>{t("Save or discard your draft before restoring.", "Przed przywróceniem zapisz lub odrzuć szkic.")}</small>}
      <button className="primary" disabled={!!error || !ready || dirty || saving || version.text === file.text}
        onClick={() => restore(version)}>{t("Restore", "Przywróć")}</button>
      <Tool icon={X} label={t("Close", "Zamknij")} action={close} disabled={saving} />
    </div>
    {error ? <p className="warning">{error}</p> : !rows ? loading :
      !rows.length ? <p className="empty">{t("No saved versions yet.", "Brak zapisanych wersji.")}</p> :
      <div className="version-body">
        <div className="version-list scroll">
          {rows.map(row => <button key={row.revisionId} aria-pressed={selected === row.revisionId} disabled={saving}
            onClick={() => select(row.revisionId)}>
            {versionDate(row.createdAt)}
            <small>{sizeLabel(row.size)}{row.revisionId === file.revisionId && t(" · Current", " · Aktualna")}</small>
          </button>)}
        </div>
        {!ready ? loading : version.binary ? <p className="empty">
          {t("No preview available for this binary version.", "Podgląd tej wersji binarnej jest niedostępny.")}
        </p> : <div className="version-diff">
          <div className="diff-labels"><span>{versionDate(version.createdAt)}</span><span>{t("Current file", "Bieżący plik")}</span></div>
          <Suspense fallback={loading}>
            <CodeEditor key={selected} path={path} text={version.text} other={file.text}
              left={versionDate(version.createdAt)} right={t("Current file", "Bieżący plik")} />
          </Suspense>
        </div>}
      </div>}
  </section>;
}

export function SpaceEditor({ doc, heading, preview, hold, onUpdated, onRestored, draftKey, grant }) {
  const [file, setFile] = useState(doc);
  const [draft, setDraft] = useState();
  // Keep the mounted editor and its selection when switching back to Preview.
  const [editing, edit] = useState(null);
  const [versions, showVersions] = useState(false);
  const [restored, setRestored] = useState(false);
  const [saving, setSaving] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [restoreConflict, setRestoreConflict] = useState(false);
  const [reset, setReset] = useState(0);
  const pending = useRef();
  const current = useRef();
  const { path } = file;
  const rendered = file.mime === "text/markdown" || file.mime === "text/html";
  const conflict = draft && draft.baseRevisionId !== file.revisionId;
  const dirty = !!draft;
  // Clean editors can reload. Conflicts keep a draft and restores keep Versions open.
  const busy = dirty || versions || saving;
  useLayoutEffect(() => {
    hold.current = busy;
    return () => { hold.current = false; };
  }, [busy]);
  useEffect(() => {
    if (busy || doc.revisionId === file.revisionId) return;
    setFile(doc);
    setReset(value => value + 1);
  }, [busy, doc, file.revisionId]);

  function updateFile(next) {
    setFile(next);
    onUpdated(next);
  }

  function persist(value) {
    current.current = value;
    setDraft(value);
    const write = pending.current = writeDraft(draftKey, grant, value, () => request("spaceFileDraft", { value }));
    write.then(() => {
      if (pending.current === write) { pending.current = null; setStorageError(false); }
    }, () => { if (pending.current === write) setStorageError(true); });
  }
  useEffect(() => {
    let active = true;
    readDraft(draftKey, () => request("spaceFileDraft")).then(({ value: saved, temporary }) => {
      if (!active) return;
      setStorageError(temporary);
      if (!rendered) edit(true);
      if (saved && saved.text !== file.text) {
        current.current = saved;
        setDraft(saved);
        edit(true);
        setRestored(true);
      } else if (saved) persist(null);
      else setDraft(null);
    });
    return () => { active = false; };
  }, []);

  function change(text) {
    if (text === file.text && !conflict && !saving) {
      persist(null);
      setRestored(false);
    } else persist({ text, baseRevisionId: draft?.baseRevisionId ?? file.revisionId, updatedAt: Date.now() });
  }
  function discard() {
    persist(null);
    setRestored(false);
    setReset(reset + 1);
  }
  async function save(version) {
    if (saving || (!version && !draft)) return;
    setSaving(true);
    try {
      const baseRevisionId = file.revisionId;
      if (version) {
        await request("spaceFilesUndoRestore", { path, revisionId: version.revisionId, baseRevisionId });
        await onRestored();
        showVersions(false);
        return;
      }
      const { text } = draft;
      if (text.includes("\0")) return report(new Error(t("Remove null characters before saving.", "Usuń znaki NUL przed zapisem.")));
      if (new TextEncoder().encode(text).length > limit)
        return report(new Error(t("Text files can be up to 10 MiB.", "Plik tekstowy może mieć do 10 MiB.")));
      const result = await request("spaceFilesWrite", { path, text, baseRevisionId });
      updateFile({ ...result, text });
      setRestored(false);
      // Typing can continue while the storage host acknowledges the previous edit.
      const next = current.current;
      persist(next && next.text !== text ? { ...next, baseRevisionId: result.revisionId } : null);
    } catch (error) {
      if (error.status !== 409) return report(error);
      const latest = await request("spaceFilesRead", { path });
      if (!editable(latest)) return report(error);
      updateFile(latest);
      if (version) { setRestoreConflict(true); setReset(reset + 1); }
      else edit(true);
    } finally { setSaving(false); }
  }
  useEffect(() => {
    function key(event) {
      if (!versions && (editing || dirty) && saveShortcut(event, conflict)) void save().catch(report);
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });

  const text = draft?.text ?? file.text;
  const hidden = editing || versions;
  return <>
    {heading(<>
      {rendered && !versions && !conflict && <div className="views">
        <button aria-pressed={!editing} onClick={() => editing && edit(false)}>{t("Preview", "Podgląd")}</button>
        <button aria-pressed={!!editing} disabled={draft === undefined} onClick={() => edit(true)}>{t("Edit", "Edytuj")}</button>
      </div>}
      {!versions && (editing || dirty) && <button className="primary" disabled={!dirty || saving}
        onClick={() => save().catch(report)}>
        {dirty && <span className="dirty-dot" aria-hidden="true" />}
        {saving ? t("Saving…", "Zapisywanie…") : conflict ? t("Save left side", "Zapisz tekst z lewej") : t("Save", "Zapisz")}
      </button>}
      {!conflict && !versions && <Tool icon={History} label={versionsLabel} disabled={saving || draft === undefined}
        action={() => { setRestoreConflict(false); showVersions(true); }} />}
      {(!dirty || versions) && <Tool icon={Download} label={t("Download saved version", "Pobierz zapisaną wersję")}
        action={() => download(file, file.text)} />}
    </>, busy)}
    {storageError && <p className="draft-bar warning" role="alert">
      {t("Drafts stay in this tab only. Save before closing or reloading.",
        "Szkice są tylko w tej karcie. Zapisz plik przed jej zamknięciem lub odświeżeniem.")}
    </p>}
    {dirty && !versions && <div className="draft-bar row">
      <strong className="grow">{conflict ? t("File changed on disk", "Plik zmienił się na dysku") :
        restored ? t("Unsaved draft restored", "Przywrócono niezapisany szkic") : t("Unsaved draft", "Niezapisany szkic")}</strong>
      <button className="accent" onClick={event => run(event.currentTarget, () => download(file, text))}>
        <Download />{t("Download draft", "Pobierz szkic")}
      </button>
      <button className="accent" onClick={event => run(event.currentTarget, () => download(file, file.text))}>
        <Download />{t("Download saved version", "Pobierz zapisaną wersję")}
      </button>
      <button className="secondary" disabled={saving} onClick={discard}>
        {conflict ? t("Take the latest", "Wczytaj najnowszą wersję") : t("Discard", "Odrzuć")}
      </button>
    </div>}
    {versions && <>
      {restoreConflict && <p className="draft-bar warning" role="alert">
        {t("File changed on disk. Review the latest changes before restoring.", "Plik zmienił się na dysku. Sprawdź zmiany przed przywróceniem.")}
      </p>}
      <Versions file={file} dirty={dirty} close={() => showVersions(false)} saving={saving}
        restore={version => save(version).catch(report)} />
    </>}
    {conflict && <div className="diff-labels"><span>{yours}</span><span>{latestLabel}</span></div>}
    {editing !== null && <Suspense fallback={loading}>
      <CodeEditor key={reset} path={path} text={text} hidden={!editing || versions} onChange={change}
        other={conflict ? file.text : undefined} left={conflict ? yours : path} right={latestLabel} />
    </Suspense>}
    {rendered ? <div className="file-preview" hidden={hidden}>{preview(hidden ? file.text : text, file)}</div> : draft === undefined && loading}
  </>;
}
