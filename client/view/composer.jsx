// SPDX-License-Identifier: MPL-2.0
import { useCallback, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { AppWindow, CornerUpRight, FileText, ListPlus, MapPin, Plus, X } from "lucide-react";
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
import { report, request, t } from "./ui.js";
import { Tool } from "./controls.jsx";
import { imageType, Thumbnail } from "./artifacts.jsx";
import { Models } from "./models.jsx";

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

function Prompt({ ref, text, placeholder, readOnly, submit, edit, add, files, offline, suggestion }) {
  const [dismissed, setDismissed] = useState(null);
  const offered = suggestion && suggestion.runId !== dismissed ? suggestion : null;
  const pasteAsText = useRef(0);
  const editor = useEditor({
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
        const data = event.clipboardData;
        if (!data) return false;
        event.preventDefault();
        const text = data.getData("text/plain");
        const bypass = performance.now() < pasteAsText.current;
        pasteAsText.current = 0;
        const transfer = splitTransferredFiles(data);
        if (!bypass && transfer.files.length) {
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
    onUpdate({ editor }) { edit(value(editor)); },
  });
  useLayoutEffect(() => { editor.setEditable(!readOnly, false); }, [editor, readOnly]);
  useImperativeHandle(ref, () => ({
    focus() { editor.commands.focus(undefined, { scrollIntoView: false }); },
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
      else if (!event.repeat) submit(value(editor));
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

function fileError(files, web) {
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

export function Composer({ ref, state, details, sent, preview, onPoint }) {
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
  const files = draft.files || [];
  const web = state.platform === "web";
  const tet = state.mode === "tet";
  const busy = state.running || state.requests.length > 0;
  const steer = state.steerRunId;
  const canQueue = state.running && !!state.threadId && !state.requests.length;
  const blocked = state.offline || sending || state.readOnly;
  const unavailable = state.modelRequired && !state.currentModel?.available;
  const disabled = blocked || choosing || !!adding || state.loading || (!steer && ((busy && !canQueue) || unavailable));
  const hasContext = !!(draft.quote || files.length || (draft.source && include));
  const empty = !draft.text.trim() && !hasContext;
  const problem = fileError(files, web) || (draft.text.length > 120000 && "Shorten your message to 120,000 characters.");
  const focus = useCallback(() => prompt.current?.focus(), []);

  function replace(next) {
    if (draft.source !== next.source || draft.quote !== next.quote) setInclude(false);
    if (draft.text !== next.text) setVersion(v => v + 1);
    setDraft(next);
    setError("");
  }
  function change(patch) {
    const next = { ...draft, ...patch };
    setDraft(next);
    setError("");
    request("draft", next).catch(report);
  }
  function remove(patch) {
    if ("source" in patch) setInclude(false);
    change(patch);
    focus();
  }
  async function add(incoming) {
    if (blocked) return setError("Reconnect before attaching files.");
    const warning = fileError([...files, ...incoming], web);
    if (warning) return setError(warning);
    setAdding(n => n + 1);
    setError("");
    try {
      await request("attachFiles", { files: incoming });
      focus();
    } catch (reason) {
      if (reason.name !== "AbortError") setError(reason.message);
    } finally { setAdding(n => n - 1); }
  }
  async function restore({ text, files: attachments = [] }) {
    if (blocked || adding || submitting.current) return;
    const occupied = t("Clear the current draft first.", "Najpierw wyczyść bieżący szkic.");
    if (draft.text || files.length || draft.quote || draft.source || draft.point) return setError(occupied);
    setAdding(n => n + 1);
    try {
      const incoming = [];
      for (const { ref } of attachments) {
        const file = await request("previewFile", { ref });
        incoming.push(new File([Uint8Array.fromBase64(file.base64)], file.name, { type: file.mime }));
      }
      const warning = fileError(incoming, web);
      if (warning) return setError(warning);
      // The user may have started a draft while the files were downloading.
      if (!await request("attachFiles", { files: incoming, restoreText: text ?? "" })) return setError(occupied);
      requestAnimationFrame(focus);
    } finally { setAdding(n => n - 1); }
  }
  async function submit(text = draft.text, queue = canQueue && !steer) {
    if (submitting.current || (!text.trim() && !hasContext) || disabled || problem || text.length > 120000) return;
    const payload = { ...draft, text, queue, targetRunId: queue ? undefined : steer };
    if (!include) delete payload.source;
    setError("");
    submitting.current = true;
    setSending(true);
    try {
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
    currentDraft: () => draft, replace, add, restore, focus,
    mark(point) { if (!sending) { change({ point }); focus(); } },
  }));
  const point = draft.point;
  const suggestion = !busy && !disabled && !draft.text && !files.length && !draft.quote && !draft.source && !point
    ? state.promptSuggestion : null;
  useLayoutEffect(() => { onPoint(point); }, [point, onPoint]);
  // Measure the collapsed row even when the editor spans the full width.
  // Measuring the live editor would make it oscillate at the wrapping point.
  useLayoutEffect(() => {
    const node = row.current;
    const slot = node.querySelector(".inline-space");
    const sample = slot.firstElementChild;
    function fit() {
      node.classList.toggle("expanded", draft.text.includes("\n") ||
        sample.getBoundingClientRect().width > slot.getBoundingClientRect().width);
    }
    const observer = new ResizeObserver(fit);
    observer.observe(slot);
    observer.observe(sample);
    fit();
    return () => observer.disconnect();
  }, [draft.text.includes("\n")]);
  const placeholder = tet ? t("Message Tet…", "Napisz do Teta…") : t("Write a message…", "Napisz wiadomość…");
  return <section className="composer" aria-label="Message composer">
    <div className="compose-row" ref={row}>
      <div className="context stack" inert={sending}>
        {draft.quote && <div className="row"><blockquote className="grow">{draft.quote}</blockquote>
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
            {imageType(file.mime) && !file.missing ? <Thumbnail file={file} draft /> :
              <><FileText /><span className="grow truncate">{fileLabel(file)}</span></>}
            <Tool icon={X} label={t("Remove ", "Usuń ") + file.name}
              action={() => remove({ files: files.filter(f => f.id !== file.id) })} />
          </div>)}
        </div>}
      </div>
      <span className="inline-space" aria-hidden="true"><span>{draft.text.slice(0, 1000)}</span></span>
      <div className="compose-leading row">
        <Tool icon={Plus} label={t("Attach files", "Dołącz pliki")} disabled={blocked || adding > 0}
          onPointerDown={event => event.preventDefault()}
          action={() => request("attach")} />
        {tet && !web && <Tool icon={AppWindow} label="Attach from this page" disabled={blocked}
          action={() => request("attachTab")} />}
      </div>
      <Prompt key={version} ref={prompt} text={draft.text} placeholder={placeholder} readOnly={sending} suggestion={suggestion}
        edit={text => change({ text })} submit={submit} add={add} files={files} offline={state.offline} />
      <div className="compose-actions row">
        {!tet && <Models state={state} details={details} disabled={blocked || busy} choosing={setChoosing} focus={focus} />}
        {canQueue && steer && !empty && <Tool icon={ListPlus} label={t("Queue message", "Dodaj do kolejki")}
          disabled={!!(disabled || problem || unavailable)} action={() => submit(draft.text, true)} />}
        {(!busy || ((steer || canQueue) && !empty)) && <Tool className="primary"
          label={steer ? t("Steer", "Doprecyzuj") : canQueue ? t("Queue message", "Dodaj do kolejki") : t("Send", "Wyślij")}
          disabled={!!(disabled || empty || problem)} action={submit}>
          {steer ? <CornerUpRight aria-hidden="true" /> : canQueue ? <ListPlus aria-hidden="true" /> :
            <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M7 11.5V2.5M3 6.5l4-4 4 4" /></svg>}
        </Tool>}
        {busy && (!state.contactOnly || steer) && <Tool className="stop" label={t("Stop", "Zatrzymaj")} disabled={state.offline}
          action={() => request("stop", { targetRunId: steer })}>
          <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1.5" /></svg>
        </Tool>}
      </div>
      {(problem || error || adding > 0) && <p role="alert" className="warning">{problem || error || "Adding files…"}</p>}
    </div>
  </section>;
}
