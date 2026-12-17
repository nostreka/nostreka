// SPDX-License-Identifier: MPL-2.0
import { useCallback, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { AppWindow, ChevronLeft, ChevronRight, CornerUpRight, FileText, ListPlus, MapPin, NotebookText, Plus, Trash2, X } from "lucide-react";
import { EditorContent, useEditor } from "@tiptap/react";
import { Extension } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import { Fragment, Slice } from "@tiptap/pm/model";
import { COMPOSER_UNDO_GROUP_DELAY, groupUndoByChangeKind } from "../t3/undoGrouping";
import { isPasteAsTextShortcut, nextPastedTextFileName, pastedTextDisposition } from "../t3/textPaste";
import { splitTransferredFiles } from "../t3/workspaceFileDrop";
import { fileLabel } from "./content.js";
import { flash, report, request, run, t } from "./ui.js";
import { guidanceAction } from "./guidance.js";
import { Tool } from "./controls.jsx";
import { imageType, Thumbnail } from "./artifacts.jsx";
import { Models } from "./models.jsx";
import { ReplyQuote } from "./replies.jsx";

// T3 Code's ComposerPromptEditorTiptap dispatch middleware (MIT, see seszat/T3-LICENSE).
const grouping = Extension.create({
  name: "composer-undo-grouping",
  addStorage() { return { previous: null }; },
  dispatchTransaction({ transaction, next }) {
    this.storage.previous = groupUndoByChangeKind(transaction, this.storage.previous);
    next(transaction);
  },
});

function content(text) {
  return { type: "doc", content: text.split(/\r\n?|\n/).map(line => ({
    type: "paragraph", content: line ? [{ type: "text", text: line }] : [],
  })) };
}

function value(editor) {
  const lines = [];
  editor.state.doc.forEach(node => lines.push(node.textContent));
  return lines.join("\n");
}

function Prompt({ ref, text, cursor, placeholder, readOnly, submit, edit, add, files, offline, suggestion }) {
  const [dismissed, setDismissed] = useState(null);
  const offered = suggestion && suggestion.runId !== dismissed ? suggestion : null;
  const pasteAsText = useRef(0);
  const handlers = useRef();
  handlers.current = { add, files, offline, edit };
  // Prompt is keyed by draft version. Typing updates the editor's own document.
  const [options] = useState(() => ({
    content: content(text),
    injectCSS: false,
    extensions: [Document, Paragraph, Text, UndoRedo.configure({ newGroupDelay: COMPOSER_UNDO_GROUP_DELAY }),
      grouping, Placeholder.configure({ placeholder })],
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { id: "draft", role: "textbox", "aria-label": placeholder, "aria-multiline": "true", dir: "auto" },
      handleKeyDown(view, event) {
        if (view.composing || event.isComposing || event.keyCode === 229) return false;
        pasteAsText.current = isPasteAsTextShortcut(event, /Mac|iP(hone|ad)/.test(navigator.platform))
          ? performance.now() + 1000 : 0;
        return false;
      },
      handlePaste(view, event) {
        const { add, files, offline } = handlers.current;
        const data = event.clipboardData;
        if (!data) return false;
        event.preventDefault();
        const text = data.getData("text/plain");
        const bypass = performance.now() < pasteAsText.current;
        pasteAsText.current = 0;
        const transfer = splitTransferredFiles(data);
        if (!bypass && transfer.unreadyImages) {
          report(new Error(t("Wait for all images to load and paste again.", "Poczekaj na załadowanie zdjęć i wklej ponownie.")));
        } else if (!bypass && transfer.files.length) {
          add(transfer.files);
        } else if (transfer.unreadyImages && !text) {
          report(new Error("The image is still loading. Paste it again in a moment."));
        } else if (pastedTextDisposition({ text, canAttach: !offline, bypassAutoAttachment: bypass,
          wouldExceedInputLimit: view.state.doc.textContent.length + text.length > 120000 }) === "attachment") {
          add([new File([text], nextPastedTextFileName(files.map(f => f.name)), { type: "text/plain" })]);
        } else if (text) {
          // Parse neither HTML nor Markdown on input. A paste is one undoable edit.
          const paragraphs = content(text).content.map(node => view.state.schema.nodeFromJSON(node));
          const slice = new Slice(Fragment.fromArray(paragraphs), 1, 1);
          view.dispatch(view.state.tr.replaceSelection(slice).setMeta("uiEvent", "paste").scrollIntoView());
        }
        return true;
      },
    },
    onUpdate({ editor }) { handlers.current.edit(value(editor)); },
  }));
  const editor = useEditor(options);
  // Keep the selection in this tab only. Restore once on remount, before focus,
  // so later clicks, keyboard navigation and edits always win.
  useLayoutEffect(() => {
    if (!cursor) return;
    if (cursor.text === text) {
      const { state, view } = editor;
      view.dispatch(state.tr.setSelection(cursor.bookmark.resolve(state.doc)));
    }
    return () => {
      cursor.text = value(editor);
      cursor.bookmark = editor.state.selection.getBookmark();
    };
  }, [editor, cursor]);
  useLayoutEffect(() => { editor.setEditable(!readOnly, false); }, [editor, readOnly]);
  useImperativeHandle(ref, () => ({
    focus() { editor.commands.focus(undefined, { scrollIntoView: false }); },
    append(text) {
      if (!editor.isEditable || editor.view.composing) return false;
      const before = value(editor);
      if (before.endsWith(text)) return editor.commands.focus("end");
      if (before.length + text.length + 2 > 120000) return false;
      return editor.chain().focus("end").insertContent(content((before ? "\n" : "") + text).content).run();
    },
  }));

  function accept() {
    if (!offered || !editor.isEditable || editor.view.composing || value(editor)) return;
    setDismissed(offered.runId);
    editor.chain().focus().insertContent(content(offered.text).content).run();
  }
  function shortcut(event) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        editor.view.composing || !editor.isEditable || !editor.view.dom.contains(event.target)) return;
    // ProseMirror can still hold the previous render's editorProps when Enter
    // follows the first keystroke. Submit the editor's current document once.
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey || event.altKey) editor.commands.splitBlock();
      else if (!event.repeat) submit(value(editor), event.metaKey || event.ctrlKey);
      return;
    }
    if (!offered || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || value(editor)) return;
    if (event.key === "Escape") setDismissed(offered.runId);
    else if (event.key === "Tab") accept();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  return <div className="prompt" onKeyDownCapture={shortcut}>
    <EditorContent editor={editor} />
    {offered && <div className="suggestion">
      <span className="truncate" dir="auto" role="status" title={offered.text}>{offered.text}</span>
      <button type="button" tabIndex={-1} onClick={accept} aria-label={"Use suggestion: " + offered.text}
        onPointerDown={event => event.preventDefault()}
        title="Use suggestion (Tab) · Dismiss (Esc)"><kbd>⇥ Tab</kbd><span>{t("Use", "Wstaw")}</span></button>
    </div>}
  </div>;
}

export function fileError(files, web) {
  const mb = 1024 * 1024;
  if (files.length > 100) return "Attach up to 100 files at a time.";
  const images = files.filter(f => /^image\/(?:gif|webp|jpeg|png)$/i.test(f.mime || f.type));
  const size = list => list.reduce((sum, f) => sum + (f.size || 0), 0);
  if (images.some(f => f.size > 10 * mb)) return "Choose images up to 10 MiB each.";
  if (size(images) > 80 * mb) return "Choose up to 80 MiB of images.";
  if (files.some(f => f.size > 50 * mb)) return "Choose files up to 50 MiB each.";
  if (web && size(files) > 56 * mb) return "Choose up to 56 MiB of files for one web message.";
  if (files.some(f => f.missing)) return "Remove unavailable attachments and choose them again.";
}

function DraftPreview({ images, index, select, remove }) {
  const dialog = useRef(null);
  const file = images[index];
  useLayoutEffect(() => { dialog.current.showModal(); }, []);
  function move(delta) {
    select(images[(index + delta + images.length) % images.length].id);
  }
  return <dialog className="draft-preview" ref={dialog} aria-label={file.name} onClose={() => select(null)}
    onKeyDown={event => {
      if (event.key === "ArrowLeft") move(-1);
      if (event.key === "ArrowRight") move(1);
    }}>
    <div className="row">
      <strong className="grow truncate" dir="auto">{file.name}</strong>
      <Tool icon={X} label={t("Close preview", "Zamknij podgląd")} action={() => dialog.current.close()} />
    </div>
    <Thumbnail key={file.id} file={file} draft />
    <div className="row">
      {images.length > 1 && <>
        <Tool icon={ChevronLeft} label={t("Previous image", "Poprzednie zdjęcie")} action={() => move(-1)} />
        <span aria-live="polite">{index + 1} / {images.length}</span>
        <Tool icon={ChevronRight} label={t("Next image", "Następne zdjęcie")} action={() => move(1)} />
      </>}
      <span className="grow" />
      <button className="danger" onClick={() => {
        if (images.length > 1) move(1);
        else dialog.current.close();
        remove(file);
      }}><Trash2 />{t("Remove", "Usuń")}</button>
    </div>
  </dialog>;
}

export function Queue({ messages, state, composer }) {
  const [edit, setEdit] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const disabled = saving || state.offline || state.archived || state.readOnly;
  function change(next) {
    setEdit(next);
    setError("");
  }
  async function save() {
    if (disabled || !edit?.text.trim()) return;
    setSaving(true);
    try {
      await request("editQueued", edit);
      change(null);
    } catch (reason) { setError(reason.message); }
    finally { setSaving(false); }
  }
  if (!messages.length && !edit) return null;
  const queued = messages.some(m => m.queuedRunId === edit?.targetRunId);
  return <section className="outbox" aria-label={t("Queued messages", "Kolejka wiadomości")}>
    {edit ? <>
      <div className="row">
        <small className="grow truncate">{[t("Editing", "Edytujesz"), edit.model].filter(Boolean).join(" · ")}</small>
        <button onClick={() => change(null)} disabled={saving}>{t("Cancel", "Anuluj")}</button>
        <button className="accent" disabled={disabled || !edit.text.trim() || !queued} onClick={save}>{t("Save", "Zapisz")}</button>
      </div>
      <textarea autoFocus value={edit.text} maxLength={120000} disabled={saving} aria-label={t("Queued message", "Wiadomość w kolejce")}
        onChange={e => change({ ...edit, text: e.target.value })} onKeyDown={e => {
          if (e.nativeEvent.isComposing || saving) return;
          if (e.key === "Escape") { e.preventDefault(); change(null); }
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (queued) save(); }
        }} />
      {!queued && <small className="warning">{t("No longer queued. Copy your edits before closing.",
        "Wiadomość opuściła kolejkę. Skopiuj zmiany przed zamknięciem.")}</small>}
      {error && <small role="alert" className="warning">{error}</small>}
    </> : messages.map(m => {
      const title = m.text || m.files[0]?.name || m.quote || m.reply?.text;
      const start = () => change({ messageId: m.id, targetRunId: m.queuedRunId, original: m.text, text: m.text, model: m.queuedModel });
      return <div key={m.id} className="row">
        <small className="truncate">{[t("Queued", "W kolejce"), m.queuedModel].filter(Boolean).join(" · ")}</small>
        <button className="grow truncate" title={title} onClick={start} disabled={disabled}>{title}</button>
        <button className="accent" onClick={start} disabled={disabled}>{t("Edit", "Edytuj")}</button>
        <Tool icon={X} label={t("Withdraw", "Wycofaj")} disabled={disabled} action={() => composer.current?.restore(m, true)} />
      </div>;
    })}
  </section>;
}

export function GuidanceButton({ state, disabled }) {
  const editor = guidanceAction(state);
  if (!editor) return null;
  return <button type="button" className="guidance-trigger" title={editor.label} aria-label={editor.label}
    disabled={disabled} onClick={event => run(event.currentTarget, editor.open)}>
    <NotebookText aria-hidden="true" /><span>{state.mode === "tet" ? editor.label : t("Instructions", "Instrukcje")}</span>
  </button>;
}

export function Composer({ ref, state, sent, preview, onPoint, jump }) {
  const prompt = useRef(null);
  const row = useRef(null);
  const [draft, setDraft] = useState(state.draft || { text: "" });
  const [version, setVersion] = useState(0);
  const [include, setInclude] = useState(false);
  const [sending, setSending] = useState(false);
  const submitting = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const [adding, setAdding] = useState(0);
  const [error, setError] = useState("");
  const [previewId, setPreviewId] = useState(null);
  const files = draft.files || [];
  const images = previewId ? files.filter(f => imageType(f.mime) && !f.missing) : [];
  const index = images.findIndex(f => f.id === previewId);
  const web = state.platform === "web";
  const tet = state.mode === "tet";
  const busy = state.running;
  const canQueue = busy && !!state.threadId;
  const steer = !state.queueNext && state.steerRunId || undefined;
  const next = canQueue && !steer;
  const blocked = state.offline || sending || state.readOnly;
  const unavailable = state.modelRequired && !state.currentModel?.available;
  const disabled = blocked || choosing || !!adding || state.loading || (!steer && ((busy && !canQueue) || unavailable));
  const hasContext = !!(draft.reply || draft.quote || files.length || (draft.source && include));
  const empty = !draft.text.trim() && !hasContext;
  const problem = fileError(files, web) || (draft.text.length > 120000 && "Shorten your message to 120,000 characters.");
  const focus = useCallback(() => prompt.current?.focus(), []);
  const pending = useRef(null);
  const flushDraft = useCallback(() => {
    if (!pending.current) return;
    const { timer, next } = pending.current;
    pending.current = null;
    clearTimeout(timer);
    request("draft", next).catch(report);
  }, []);
  useLayoutEffect(() => {
    window.addEventListener("pagehide", flushDraft, true);
    return () => {
      window.removeEventListener("pagehide", flushDraft, true);
      flushDraft();
    };
  }, [flushDraft]);

  function replace(next) {
    // A native attachment or quote can arrive while the editor has newer text.
    if (pending.current && (next.files?.length || next.quote || next.source)) {
      next = { ...next, text: pending.current.next.text };
      pending.current.next = next;
    }
    flushDraft();
    if (draft.source !== next.source || draft.quote !== next.quote) setInclude(false);
    if (draft.text !== next.text) setVersion(v => v + 1);
    setDraft(next);
    setError("");
  }
  function change(patch) {
    const next = { ...draft, ...patch };
    setDraft(next);
    setError("");
    clearTimeout(pending.current?.timer);
    pending.current = { next, timer: patch.text ? setTimeout(flushDraft, 250) : undefined };
    if (!patch.text) flushDraft();
  }
  function remove(patch) {
    if ("source" in patch) setInclude(false);
    change(patch);
    focus();
  }
  function removeFile(file) {
    change({ files: files.filter(f => f.id !== file.id) });
  }
  async function add(incoming) {
    if (blocked) return setError("Reconnect before attaching files.");
    const warning = fileError([...files, ...incoming], web);
    if (warning) return setError(warning);
    setAdding(n => n + 1);
    setError("");
    try {
      flushDraft();
      await request("attachFiles", { files: incoming });
      focus();
    } catch (reason) {
      if (reason.name !== "AbortError") setError(reason.message);
    } finally { setAdding(n => n - 1); }
  }
  async function restore(message, withdrawOnly = false) {
    const { id, queuedRunId, text, files: attachments = [], reply, quote, quoteSource, point } = message;
    if (blocked || adding || submitting.current) return;
    if (queuedRunId) flash();
    const occupied = t("Clear the current draft first.", "Najpierw wyczyść bieżący szkic.");
    if (!withdrawOnly && (draft.text || files.length || draft.reply || draft.quote || draft.source || draft.point))
      return setError(occupied);
    setError("");
    setAdding(n => n + 1);
    try {
      const incoming = [];
      // Fetch everything before cancelling. An unreadable file leaves the queue intact.
      for (const { ref } of withdrawOnly ? [] : attachments) {
        const file = await request("previewFile", { ref });
        incoming.push(new File([Uint8Array.fromBase64(file.base64)], file.name, { type: file.mime }));
      }
      const warning = fileError(incoming, web);
      if (warning) return setError(warning);
      if (queuedRunId) {
        try {
          await request("cancelQueued", { targetRunId: queuedRunId, messageId: id });
        } catch (reason) {
          if (reason.name === "AbortError") throw reason;
          return setError(t("Withdrawal not confirmed. Check the conversation before sending again.",
            "Brak potwierdzenia wycofania. Sprawdź rozmowę przed ponownym wysłaniem."));
        }
        if (withdrawOnly) return flash(t("Message withdrawn.", "Wiadomość wycofana."));
      }
      // A newer draft wins even when it arrived during the cancellation.
      const restore = { text: text ?? "", reply, quote, source: quoteSource, point };
      let restored;
      try {
        flushDraft();
        restored = await request("attachFiles", { files: incoming, restore });
      } catch (reason) {
        if (!queuedRunId || reason.name === "AbortError") throw reason;
        return setError(t("Message withdrawn. Couldn’t restore the draft.",
          "Wiadomość wycofana. Nie udało się odtworzyć szkicu."));
      }
      if (!restored) return setError(queuedRunId ?
        t("Withdrawn. Your current draft was kept.", "Wycofano. Bieżący szkic pozostał bez zmian.") : occupied);
      if (queuedRunId) flash(t("Message withdrawn and ready to edit.",
        "Wiadomość wycofana. Możesz ją edytować."));
      requestAnimationFrame(focus);
    } finally { setAdding(n => n - 1); }
  }
  async function submit(text = draft.text, enqueue = false) {
    const queue = next || (canQueue && enqueue);
    if (queue && unavailable) return;
    if (submitting.current || (!text.trim() && !hasContext) || disabled || problem || text.length > 120000) return;
    const payload = { ...draft, text, queue, targetRunId: queue ? undefined : steer };
    if (!include) delete payload.source;
    setError("");
    submitting.current = true;
    setSending(true);
    try {
      flushDraft();
      await request("send", payload);
      setVersion(v => v + 1);
      setDraft({ text: "" });
      setInclude(false);
      sent();
    } catch (reason) {
      if (reason.name !== "AbortError") setError(reason.message);
    } finally {
      submitting.current = false;
      setSending(false);
      requestAnimationFrame(focus);
    }
  }

  useImperativeHandle(ref, () => ({
    currentDraft: () => draft, replace, add, restore, focus, flushDraft,
    switchComputer(environmentId) {
      if (submitting.current || choosing || adding) throw new Error(t("Wait for the draft to finish updating.", "Poczekaj na zapisanie szkicu."));
      flushDraft();
      return request("switchComputer", { environmentId });
    },
    askFile(path, fromDisk) {
      const file = JSON.stringify(path);
      const message = fromDisk ? t("Please attach the current version of " + file + ".",
        "Dołącz proszę aktualną wersję pliku " + file + ".") :
        t("Please attach the version of " + file + " from your reply.",
          "Dołącz proszę plik " + file + " w wersji z Twojej odpowiedzi.");
      if (blocked || submitting.current || adding || !prompt.current?.append(message)) {
        setError(t("Couldn’t add the request to this draft.", "Nie udało się dodać prośby do szkicu."));
        return false;
      }
      return true;
    },
    draftStatus() {
      flushDraft();
      if (blocked || submitting.current || choosing || adding) return null;
      return { canSend: !disabled && !problem, queue: next, targetRunId: steer };
    },
    reply(reply) {
      if (submitting.current) return;
      if (draft.reply) return setError(t("Remove the current quote first.", "Najpierw usuń obecny cytat."));
      change({ reply });
      focus();
    },
    comment(path, line) {
      if (submitting.current) return;
      const excerpt = [path, "> " + line].join("\n");
      if (draft.quote || draft.source) return setError(t("Remove the current quote first.", "Najpierw usuń obecny cytat."));
      change({ quote: excerpt });
      focus();
    },
    mark(point) { if (!sending) { change({ point }); focus(); } },
  }));
  const point = draft.point;
  const suggestion = !busy && !state.requests.length && !disabled && !draft.text && !hasContext && !draft.source && !point
    ? state.promptSuggestion : null;
  useLayoutEffect(() => { onPoint(point); }, [point, onPoint]);
  // Measure the collapsed row even when the editor spans the full width.
  // Measuring the live editor would make it oscillate at the wrapping point.
  useLayoutEffect(() => {
    const node = row.current;
    const slot = node.querySelector(".inline-space");
    const sample = slot.firstElementChild;
    function fit() {
      node.classList.toggle("expanded", draft.text.includes("\n") || slot.clientWidth < 106 ||
        sample.getBoundingClientRect().width > slot.getBoundingClientRect().width);
    }
    const observer = new ResizeObserver(fit);
    observer.observe(slot);
    observer.observe(sample);
    fit();
    return () => observer.disconnect();
  }, [draft.text.includes("\n")]);
  const placeholder = tet ? t("Message Tet…", "Napisz do Teta…") : t("Write a message…", "Napisz wiadomość…");
  return <section className="composer" aria-label="Message composer" onBlur={flushDraft}>
    <div className="compose-row" ref={row}>
      <div className="context stack" inert={sending}>
        {draft.reply && <div className="row">
          <ReplyQuote reply={draft.reply} jump={jump} />
          <Tool icon={X} label={t("Remove quote", "Usuń cytat")} action={() => remove({ reply: undefined })} />
        </div>}
        {(draft.quote || draft.source) && <div className="row"><blockquote className="grow">{draft.quote || draft.source}</blockquote>
          <Tool icon={X} label={t("Remove selection", "Usuń zaznaczenie")} action={() => remove({ quote: undefined, source: undefined })} /></div>}
        {draft.source && <label className="row"><input type="checkbox" checked={include}
          onChange={event => setInclude(event.target.checked)} />{t("Include ", "Dołącz ")}{draft.source}</label>}
        {point && <div className="row point">
          <button onClick={() => preview(point.ref)}><MapPin />
            <span className="truncate">{point.label}</span> ({point.x}, {point.y})</button>
          <Tool label={t("Remove feedback point", "Usuń zaznaczenie")} icon={X} action={() => remove({ point: undefined })} />
        </div>}
        {files.length > 0 && <div className="draft-files row wrap">
          {files.map(file => <div key={file.id} className={"draft-file row" + (file.missing ? " warning" : "")} title={fileLabel(file)}>
            {imageType(file.mime) && !file.missing ? <button className="preview-draft" onClick={() => setPreviewId(file.id)}
              aria-label={t("Preview ", "Podgląd ") + file.name}><Thumbnail file={file} draft /></button> :
              <><FileText /><span className="grow truncate">{fileLabel(file)}</span></>}
            <Tool icon={X} label={t("Remove ", "Usuń ") + file.name}
              action={() => { removeFile(file); focus(); }} />
          </div>)}
        </div>}
      </div>
      <span className="inline-space" aria-hidden="true"><span>{draft.text.slice(0, 1000)}</span></span>
      <div className="compose-leading row">
        <Tool icon={Plus} label={t("Attach files", "Dołącz pliki")} disabled={blocked || adding > 0}
          onPointerDown={event => event.preventDefault()}
          action={() => { flushDraft(); return request("attach"); }} />
        {tet && !web && <Tool icon={AppWindow} label="Attach from this page" disabled={blocked}
          action={() => { flushDraft(); return request("attachTab"); }} />}
      </div>
      <Prompt key={version} ref={prompt} text={draft.text} cursor={state.draftCursor} placeholder={placeholder} readOnly={sending} suggestion={suggestion}
        edit={text => change({ text })} submit={submit} add={add} files={files} offline={state.offline} />
      <div className="compose-actions row">
        {!tet && <GuidanceButton state={state} disabled={sending || choosing} />}
        {!tet && <Models state={state} disabled={blocked} choosing={setChoosing} focus={focus} />}
        {canQueue && steer && !empty && <Tool icon={ListPlus} label={t("Queue message", "Dodaj do kolejki") + " (Ctrl / ⌘ + Enter)"}
          disabled={!!(disabled || problem || unavailable)} action={() => submit(draft.text, true)} />}
        {(!busy || ((steer || canQueue) && !empty)) && <Tool className={next ? "primary next-turn" : "primary"}
          label={steer ? t("Steer", "Doprecyzuj") : canQueue ? t("Queue message", "Dodaj do kolejki") : t("Send", "Wyślij")}
          disabled={!!(disabled || empty || problem)} action={submit}
          onClick={event => submit(draft.text, event.ctrlKey || event.metaKey)}>
          {steer ? <CornerUpRight aria-hidden="true" /> : canQueue ? <><ListPlus aria-hidden="true" /><span>{t("Queue", "Do kolejki")}</span></> :
            <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M7 11.5V2.5M3 6.5l4-4 4 4" /></svg>}
        </Tool>}
        {busy && (!state.contactOnly || steer) && <Tool className="stop" label={t("Stop", "Zatrzymaj")} disabled={state.offline}
          action={() => request("stop", { targetRunId: steer })}>
          <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1.5" /></svg>
        </Tool>}
      </div>
      {(problem || error || adding > 0) && <p role="alert" className="warning">{problem || error || t("Preparing…", "Przygotowuję…")}</p>}
    </div>
    {index >= 0 && <DraftPreview images={images} index={index} select={setPreviewId} remove={removeFile} />}
  </section>;
}
