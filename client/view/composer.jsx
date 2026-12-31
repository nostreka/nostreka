// SPDX-License-Identifier: MPL-2.0
import { useCallback, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { AppWindow, ChevronLeft, ChevronRight, FileText, Folder, Layers, MapPin, NotebookText, Trash2, X } from "lucide-react";
import { ComposerFrame } from "../t3/ComposerFrame.jsx";
import { ComposerPrimaryActions } from "../t3/ComposerPrimaryActions.jsx";
import { flash, hostError, noConfirmation, report, request, run, sendLater, t } from "./ui.js";
import { fileLabel, previewFile } from "./content.js";
import { readFile, threadFiles } from "./file-links.js";
import { chooseSpace, chooseThreadProject, currentSpace, onlySpaces, threadProject } from "./spaces.js";
import { addChosen, spaceLabel } from "./integration.js";
import { chosenDraft, fromSelected, splitChosen } from "../chosen-files.mjs";
import { chooseFiles } from "./file-picker.js";
import { guidanceAction } from "./guidance.js";
import { useDictation } from "./dictation.jsx";
import { useFiles } from "./files.js";
import { useSkills } from "./skills.js";
import { Tool } from "./controls.jsx";
import { imageType, Thumbnail } from "./artifacts.jsx";
import { Models } from "./models.jsx";
import { ContextUsage } from "./thread-status.jsx";
import { ReplyQuote } from "./replies.jsx";

export function submitOnEnter(event) {
  return event.key === "Enter" && !event.shiftKey && !event.altKey && !(event.nativeEvent ?? event).isComposing &&
    event.keyCode !== 229 && (event.ctrlKey || event.metaKey || !!event.code || !matchMedia("(pointer: coarse)").matches);
}

export function fileError(files, web) {
  const mb = 1024 * 1024;
  if (files.length > 100) return t("Attach up to 100 files at a time.", "Jednorazowo możesz załączyć do 100 plików.");
  const images = files.filter(f => /^image\/(?:gif|webp|jpeg|png)$/i.test(f.mime || f.type));
  const size = list => list.reduce((sum, f) => sum + (f.size || 0), 0);
  if (images.some(f => f.size > 10 * mb)) return t("Choose images up to 10 MiB each.", "Wybierz obrazy do 10 MiB każdy.");
  if (size(images) > 80 * mb) return t("Choose up to 80 MiB of images.", "Łączny rozmiar obrazów nie może przekraczać 80 MiB.");
  if (files.some(f => f.size > 50 * mb)) return t("Choose files up to 50 MiB each.", "Wybierz pliki do 50 MiB każdy.");
  if (web && size(files) > 56 * mb) return t("Choose up to 56 MiB of files for one web message.", "W wersji przeglądarkowej możesz załączyć do 56 MiB plików w jednej wiadomości.");
  if (files.some(f => f.missing)) return t("Remove unavailable attachments and choose them again.", "Usuń niedostępne załączniki i wybierz je ponownie.");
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

export function Queue({ messages, unread, state, composer }) {
  const [edit, setEdit] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const list = useRef(null);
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
    } catch (reason) { setError(hostError(reason.message)); }
    finally { setSaving(false); }
  }
  useLayoutEffect(() => {
    if (!messages.length || edit || disabled) return;
    function shortcut(event) {
      if (event.defaultPrevented || event.isComposing || event.repeat || !event.altKey ||
          event.ctrlKey || event.metaKey || event.shiftKey || event.key !== "ArrowUp" ||
          event.target !== list.current?.parentElement.querySelector("#draft")) return;
      event.preventDefault();
      list.current.querySelector("[data-edit-queued]")?.click();
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [messages.length, edit, disabled]);
  if (!messages.length && !unread.length && !edit && !state.waiting) return null;
  const queued = messages.some(m => m.queuedRunId === edit?.targetRunId);
  const held = messages.filter(m => m.held);
  return <section ref={list} className="outbox" aria-label={t("Queued messages", "Kolejka wiadomości")}>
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
          if (submitOnEnter(e)) { e.preventDefault(); if (queued && !e.repeat) save(); }
        }} />
      {!queued && <small className="warning">{t("No longer queued. Copy your edits before closing.",
        "Wiadomość opuściła kolejkę. Skopiuj zmiany przed zamknięciem.")}</small>}
      {error && <small role="alert" className="warning">{error}</small>}
    </> : <>{unread.map(m => {
      const title = m.text || m.files[0]?.name || m.quote || m.reply?.text;
      // The agent may already have it, so there is nothing to take back or edit.
      return <div key={m.id} className="row">
        <small className="truncate">{t("Waiting for the agent", "Czeka na agenta")}</small>
        <span className="grow truncate" title={title}>{title}</span>
      </div>;
    })}{messages.map(m => {
      const title = m.text || m.files[0]?.name || m.quote || m.reply?.text;
      const start = () => change({ messageId: m.id, targetRunId: m.queuedRunId, original: m.text, text: m.text, model: m.queuedModel });
      return <div key={m.id} className="row wrap">
        <small className="truncate">{[m.held ? t("Not sent", "Nie wysłano") : t("Queued", "W kolejce"), m.queuedModel].filter(Boolean).join(" · ")}</small>
        <button className="grow truncate" title={title} onClick={start} disabled={disabled}>{title}</button>
        {m.promoteToRunId && <button className="accent" disabled={disabled} onClick={e => run(e.currentTarget, () =>
          request("promoteQueued", { targetRunId: m.queuedRunId, messageId: m.id, activeRunId: m.promoteToRunId }))}>
          {t("Send now", "Wyślij teraz")}</button>}
        {m === held[0] && <button className="accent" disabled={disabled} onClick={e => run(e.currentTarget, () => request("resumeQueue"))}>
          {m.promoteToRunId ? t("Resume queue", "Wznów kolejkę") : held.length > 1 ? t("Send all", "Wyślij wszystkie") : t("Send", "Wyślij")}</button>}
        <button className="accent" data-edit-queued="" onClick={start} disabled={disabled}>{t("Edit", "Edytuj")}</button>
        <Tool icon={X} label={t("Withdraw", "Wycofaj")} disabled={disabled} action={() => composer.current?.restore(m, { withdrawOnly: true })} />
      </div>;
    })}</>}
    {!edit && state.waiting?.map(m => {
      const title = m.text || m.files[0]?.name || m.quote || m.reply?.text;
      const status = m.stopped ? [t("Not sent", "Nie wysłano"), m.error && hostError(m.error)].filter(Boolean).join(" · ") :
        t("Waiting for connection", "Czeka na połączenie");
      return <div key={m.id} className="row">
        <small className={"truncate" + (m.error ? " warning" : "")} title={status}>{status}</small>
        <span className="grow truncate">{title}</span>
        <button className="accent" disabled={state.readOnly} onClick={() => composer.current?.takeBack(m)}>{t("Edit", "Edytuj")}</button>
      </div>;
    })}
  </section>;
}

export function GuidanceButton({ state, disabled, editor = guidanceAction(state) }) {
  if (!editor) return null;
  return <button type="button" role={state.mode === "tet" ? undefined : "menuitem"} className="guidance-trigger" title={editor.label} aria-label={editor.label}
    disabled={disabled} onClick={event => run(event.currentTarget, editor.open)}>
    <NotebookText aria-hidden="true" /><span>{editor.label}</span>
  </button>;
}

export function Composer({ ref, state, pro, history, sent, preview, onPoint, jump }) {
  const prompt = useRef(null);
  const models = useRef(null);
  const [draft, showDraft] = useState(state.draft || { text: "" });
  // Enter or another edit can come before React renders the last one.
  const latest = useRef(draft);
  function setDraft(next) {
    latest.current = next;
    showDraft(next);
  }
  const [version, setVersion] = useState(0);
  const [include, setInclude] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [sending, setSending] = useState(false);
  const submitting = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const [withdrawn, setWithdrawn] = useState(null);
  const [restoring, setRestoring] = useState(false);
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
  const steer = !tet && !fresh && !state.queueNext && state.steerRunId || undefined;
  const next = canQueue && !steer;
  // Without a connection a message can wait. Everything else still needs the computer.
  const { offline, canWait } = state;
  const blocked = (offline && !canWait) || sending || state.readOnly;
  const unavailable = state.modelRequired && !state.currentModel?.available && !(offline && canWait);
  const disabled = blocked || (state.lost && !canWait) || choosing || !!adding || state.loading || (!steer && ((busy && !canQueue) || unavailable));
  const hasContext = !!(draft.reply || draft.quote || files.length || (draft.source && include));
  const empty = !draft.text.trim() && !hasContext;
  const destination = state.spaceMove ?? state;
  const { canAttachRevision, canChooseFiles } = destination;
  const composing = tet || (!state.threadId && !state.recordKind);
  const space = composing && currentSpace(state);
  const missingSpace = composing && destination.spaceId && destination.spaceId !== "personal" && !space;
  const showSpace = composing && (missingSpace || space && (space.archived || space.id !== "personal" ||
    onlySpaces(destination.spaces).filter(s => !s.archived).length > 1));
  const project = !tet && composing && threadProject(state);
  const problem = (missingSpace && t("Space unavailable. Choose another Space.", "Space niedostępny. Wybierz inny Space.")) ||
    fileError(files, web) ||
    !state.canReferenceFiles && splitChosen(files, destination).selected.some(row => !row.attached) &&
      t("Update Nostreka AI on this computer to ask about the chosen files.", "Zaktualizuj Nostreka AI na tym komputerze, żeby zapytać o wybrane pliki.") || (draft.text.length > 120000 && t("Shorten your message to 120,000 characters.", "Skróć wiadomość do 120 000 znaków."));
  const focus = useCallback(() => prompt.current?.focus(), []);
  const pending = useRef(null);
  // Only errors marked `offline` are out of date once the connection returns. An unknown outcome still needs checking.
  const dropped = !!(state.offline || state.away || state.reconnecting);
  useLayoutEffect(() => { if (!dropped) setError(e => e.offline ? "" : e); }, [dropped]);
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
    // A native attachment or quote can arrive while the editor has newer text. So can the news that
    // the message sent before it arrived, which clears the draft.
    if (pending.current && (next.files?.length || next.quote || next.source || !next.text)) {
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
    const next = { ...latest.current, ...patch };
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
  function attachRevision({ spaceId, itemId, revisionId, name }) {
    if (!canAttachRevision || spaceId !== destination.spaceId || !itemId || !revisionId || !name) return false;
    return attachChosen([chosenDraft({ spaceId, itemId, revisionId, name, collection: "delivery" })]);
  }
  function attachChosen(chosen) {
    if (blocked || submitting.current || adding) return false;
    change({ files: addChosen(latest.current.files, chosen) });
    focus();
    return true;
  }
  const chooseRevision = () => chooseFiles({ spaceId: destination.spaceId ?? "personal", spaces: destination.spaces ?? [],
    thread: threadFiles(state), everywhere: tet, searches: !!canChooseFiles,
    add(chosen) {
      if (!attachChosen(chosen)) flash(t("Couldn’t attach these files.", "Nie udało się dołączyć tych plików."));
    } });
  async function add(incoming) {
    if (blocked) return setError({ offline: t("Reconnect before attaching files.", "Połącz się ponownie, żeby dołączyć pliki.") });
    const warning = fileError([...files, ...incoming], web);
    if (warning) return setError(warning);
    setAdding(n => n + 1);
    setError("");
    try {
      flushDraft();
      await request("attachFiles", { files: incoming });
      focus();
    } catch (reason) {
      if (reason.name !== "AbortError") setError(hostError(reason.message));
    } finally { setAdding(n => n - 1); }
  }
  async function restore(message, { withdrawOnly, prepared, rewind } = {}) {
    const { id, queuedRunId, text, files: attachments = [], reply, quote, quoteSource, point } = message;
    if (blocked || adding || submitting.current) return;
    if (queuedRunId) flash();
    const occupied = t("Clear the current draft first.", "Najpierw wyczyść bieżący szkic.");
    if (!withdrawOnly && (draft.text || files.length || draft.reply || draft.quote || draft.source || draft.point))
      return setError(occupied);
    setError("");
    setAdding(n => n + 1);
    try {
      const incoming = prepared ?? [];
      // Fetch everything before cancelling. An unreadable file leaves the queue intact.
      for (const attachment of prepared ? [] : attachments) {
        const file = await readFile(attachment, previewFile);
        incoming.push(new File([Uint8Array.fromBase64(file.base64)], file.name, { type: file.mime }));
      }
      const warning = fileError(incoming, web);
      if (warning) return setError(warning);
      if (queuedRunId && !prepared) {
        try {
          await request("cancelQueued", { targetRunId: queuedRunId, messageId: id });
        } catch (reason) {
          if (reason.name === "AbortError") throw reason;
          return setError(tet ? t("Withdrawal not confirmed. Check the conversation before sending again.",
            "Brak potwierdzenia wycofania. Sprawdź rozmowę przed ponownym wysłaniem.") :
            t("Withdrawal not confirmed. Check the thread before sending again.",
              "Brak potwierdzenia wycofania. Sprawdź wątek przed ponownym wysłaniem."));
        }
        if (withdrawOnly) return setWithdrawn({ message, incoming });
      }
      // A newer draft wins even when it arrived during the cancellation.
      const restore = { text: text ?? "", reply, quote, source: quoteSource, point };
      let restored;
      try {
        setRestoring(true);
        flushDraft();
        restored = await request("attachFiles", { files: incoming, restore });
      } catch (reason) {
        if (!queuedRunId || reason.name === "AbortError") throw reason;
        return setError(t("Message withdrawn. Couldn’t restore the draft.",
          "Wiadomość wycofana. Nie udało się odtworzyć szkicu."));
      }
      if (!restored) return setError(queuedRunId ?
        t("Withdrawn. Your current draft was kept.", "Wycofano. Bieżący szkic pozostał bez zmian.") : occupied);
      const pointed = fromSelected(message.selected);
      if (pointed.length) change({ files: addChosen(latest.current.files, pointed) });
      // Save the complete draft before irreversibly discarding any history.
      if (rewind !== undefined) {
        const { runId, latestRunId, checkpointId } = message.rewind;
        let result;
        try {
          result = await request("rewindMessage", { messageId: id, runId, latestRunId, checkpointId, restoreFiles: rewind });
        } catch (reason) {
          if (reason.name === "AbortError") throw reason;
          return setError(hostError(reason.message) || t("Couldn’t rewind the thread. The message is in your draft.",
            "Nie udało się cofnąć wątku. Wiadomość jest w szkicu."));
        }
        if (result.changed) return setError(t("The thread changed meanwhile, so it didn’t go back. The message is in your draft.",
          "Wątek zmienił się w międzyczasie, więc nie został cofnięty. Wiadomość jest w szkicu."));
        if (result.failed) return setError(t("Couldn’t rewind the thread. The message is in your draft.",
          "Nie udało się cofnąć wątku. Wiadomość jest w szkicu."));
        if (result.unconfirmed) return setError(t("Rewind not confirmed. Check the thread before sending.",
          "Brak potwierdzenia cofnięcia. Sprawdź wątek przed wysłaniem."));
        if (result.skipped?.length) setError(t("Files left unchanged in ", "Pliki pozostały bez zmian w ") + result.skipped.join(", "));
      }
      if (prepared) setWithdrawn(null);
      if (queuedRunId) flash(t("Message withdrawn and ready to edit.",
        "Wiadomość wycofana. Możesz ją edytować."));
      requestAnimationFrame(focus);
    } finally { setRestoring(false); setAdding(n => n - 1); }
  }
  // One that came back returns by itself. A draft in progress stays, and the message waits above it.
  async function takeBack({ id, error, tried }, quiet) {
    if (blocked || adding || submitting.current) return;
    setAdding(n => n + 1);
    try {
      flushDraft();
      if (await request("takeWaiting", { id })) {
        setError(hostError(error ?? "") || (tried ? noConfirmation(tet) : ""));
        requestAnimationFrame(focus);
      } else if (!quiet) setError(t("Clear the current draft first.", "Najpierw wyczyść bieżący szkic."));
    } catch (reason) {
      if (!quiet) setError(hostError(reason.message));
    } finally { setAdding(n => n - 1); }
  }
  const returned = state.waiting?.find(m => m.error);
  useLayoutEffect(() => {
    if (returned && !latest.current.text && !hasContext) takeBack(returned, true);
  }, [returned?.id]);
  async function submit(text = latest.current.text, enqueue = false) {
    const queue = next || (canQueue && enqueue);
    if (queue && unavailable) return;
    if (submitting.current || (!text.trim() && !hasContext) || disabled || problem || text.length > 120000) return;
    // Only a message can start the session, so /clear waits for the next one.
    if (state.commands?.clear && !hasContext && /^\/clear\s*$/i.test(text)) {
      change({ text: "" });
      setVersion(v => v + 1);
      setFresh(true);
      return requestAnimationFrame(focus);
    }
    const sentDraft = latest.current;
    // The agent learns which version each chosen file is. Those that cannot travel again go along as references.
    const payload = { ...sentDraft, ...splitChosen(sentDraft.files, { canAttachRevision, spaceId: destination.spaceId }), text, queue, targetRunId: queue ? undefined : steer, freshContext: fresh };
    if (!include) delete payload.source;
    setError("");
    submitting.current = true;
    setSending(true);
    try {
      flushDraft();
      await request("send", payload);
      setWithdrawn(null);
      setVersion(v => v + 1);
      const { text: newer } = latest.current;
      if (latest.current === sentDraft) setDraft({ text: "" });
      else if (text && newer.startsWith(text)) {
        // A key pressed before the editor locked starts the next message.
        latest.current = { text: "" };
        change({ text: newer.slice(text.length) });
      }
      setInclude(false);
      setFresh(false);
      sent();
    } catch (reason) {
      const message = hostError(reason.message);
      // Refused while already away, so nothing was sent.
      if (reason.name !== "AbortError") setError(state.away && reason.status === 503 ? { offline: message } : message);
    } finally {
      submitting.current = false;
      setSending(false);
      requestAnimationFrame(focus);
    }
  }

  useImperativeHandle(ref, () => ({
    currentDraft: () => draft, replace, add, restore, takeBack, focus, flushDraft,
    switchComputer(environmentId) {
      if (submitting.current || choosing || adding) throw new Error(t("Wait for the draft to finish updating.", "Poczekaj na zapisanie szkicu."));
      flushDraft();
      return request("switchComputer", { environmentId });
    },
    attachRevision,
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
      return { canSend: !disabled && !problem, queue: next, targetRunId: steer, freshContext: fresh };
    },
    reply(reply) {
      if (submitting.current) return;
      if (draft.reply) return setError(t("Remove the current quote first.", "Najpierw usuń obecny cytat."));
      change({ reply });
      focus();
    },
    comment(path, line, pick) {
      if (submitting.current) return;
      const excerpt = [path, "> " + line].join("\n");
      if (draft.source || draft.quote && !pick) return setError(t("Remove the current quote first.", "Najpierw usuń obecny cytat."));
      change({ quote: draft.quote ? draft.quote + "\n\n" + excerpt : excerpt });
      if (pick?.thumbnail) {
        const bytes = Uint8Array.from(atob(pick.thumbnail.split(",")[1]), c => c.charCodeAt(0));
        add([new File([bytes], "Firefox.png", { type: "image/png" })]);
      }
      focus();
    },
    mark(point) { if (!sending) { change({ point }); focus(); } },
  }));
  const point = draft.point;
  const suggestion = !busy && !state.requests.length && !disabled && !draft.text && !hasContext && !draft.source && !point && !fresh
    ? state.promptSuggestion : null;
  useLayoutEffect(() => { onPoint(point); }, [point, onPoint]);
  const placeholder = tet ? t("Message Tet…", "Napisz do Teta…") :
    t("Ask anything…", "Zapytaj o cokolwiek…");
  const showModels = !tet && !!state.modelOptions && !state.modelLocked;
  const guidance = !tet && guidanceAction(state);
  const dictation = useDictation({ state, disabled: blocked || offline, focus, insert: text => prompt.current?.insert(text) });
  const commands = [];
  const [skills, loadSkills] = useSkills(state, blocked || offline);
  const [found, findFiles] = useFiles(state, blocked || offline);
  if (showModels && !blocked && !offline && !choosing && state.modelOptions.length) {
    commands.push({ command: "model", description: t("Switch response model for this thread", "Zmień model odpowiedzi w tym wątku"),
      run: () => models.current.open() });
    if (state.currentModel?.available && state.currentModel.controls?.some(c => c.reasoning && c.options?.length)) {
      commands.push({ command: "effort", description: t("Choose reasoning effort", "Wybierz poziom rozumowania"),
        run: () => models.current.open("effort") });
    }
    if (state.autoRouting || state.chatModes?.some(mode => mode.available)) {
      commands.push({ command: "modes", description: state.autoRouting ? t("Choose Auto tier", "Wybierz poziom Auto") : t("Choose mode", "Wybierz tryb"),
        run: () => models.current.open("modes") });
    }
  }
  if (!blocked && !offline && state.commands) {
    if (state.commands.compact) commands.push({ command: "compact", description: t("Summarize the thread to free up context", "Streść wątek, żeby zwolnić kontekst"),
      run: () => request("threadCommand", { command: "/compact" }).catch(report) });
    if (state.commands.clear) commands.push({ command: "clear", description: t("Start a new session with the next message", "Zacznij nową sesję od następnej wiadomości"),
      run: () => setFresh(true) });
    if (state.commands.goal) commands.push({ command: "goal", description: t("Set a goal to work toward", "Ustaw cel do osiągnięcia"),
      run: () => prompt.current.prefix("/goal ") });
    for (const { name, description } of skills) commands.push({ skill: true, command: name, description });
  }
  return <ComposerFrame running={busy} onBlur={flushDraft}
    error={problem || error.offline || error || (adding > 0 && t("Preparing…", "Przygotowuję…")) ||
      (state.unconfirmed && !sending && !empty && noConfirmation(tet))}
    attachments={
      <div className="context stack" data-composer-attachments="" inert={sending}>
        {withdrawn && <div className="row" role="status">
          <span className="grow">{t("Message withdrawn.", "Wiadomość wycofana.")}</span>
          <button type="button" className="accent" disabled={blocked || adding > 0}
            onClick={e => run(e.currentTarget, () => restore(withdrawn.message, { prepared: withdrawn.incoming }))}>
            {t("Undo", "Cofnij")}</button>
          <Tool icon={X} label={t("Dismiss", "Zamknij")} action={() => { setWithdrawn(null); focus(); }} />
        </div>}
        {dictation.strip}
        {fresh && <div className="row">
          <small className="grow">{t("New session. The model won’t see earlier messages.", "Nowa sesja. Model nie zobaczy wcześniejszych wiadomości.")}</small>
          <Tool icon={X} label={t("Keep the current session", "Zostań w obecnej sesji")} action={() => { setFresh(false); focus(); }} />
        </div>}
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
              <><FileText /><span className="grow truncate">{fileLabel(file)}{file.revision?.version ? " · v" + file.revision.version : ""}</span></>}
            <Tool icon={X} label={t("Remove ", "Usuń ") + file.name}
              action={() => { removeFile(file); focus(); }} />
          </div>)}
        </div>}
      </div>
    }
    version={version} editor={{
      ref: prompt, text: draft.text, cursor: state.draftCursor, placeholder, commands: commands.length || state.fileSearch ? commands.concat(found) : null,
      onCommands(trigger, opened) {
        if (opened && trigger && trigger.kind !== "@") loadSkills();
        findFiles(trigger?.kind === "@" ? trigger.query : null);
      },
      ariaLabel: state.title ? t("Message ", "Wiadomość · ") + state.title : placeholder,
      readOnly: sending || restoring, suggestion, edit: text => change({ text }), submit, add, files, offline: offline && !canWait,
      history: !tet && !hasContext && !point && !draft.source && !state.requests.length ? history : null,
    }}
    leading={{
      disabled: blocked || adding > 0,
      onOpenPicker: () => { flushDraft(); return request("attach"); },
      alternateSend: canQueue && steer && !empty && !disabled && !problem && !unavailable ?
        () => submit(undefined, true) : undefined,
      more: (canChooseFiles || canAttachRevision || guidance || (tet && !web)) ? <>
        {(canChooseFiles || canAttachRevision) && <Tool role="menuitem" icon={FileText} label={t("Choose from Files", "Wybierz z Plików")}
          action={chooseRevision}>{t("Choose from Files", "Wybierz z Plików")}</Tool>}
        {guidance ? <GuidanceButton state={state} editor={guidance} disabled={sending || choosing} /> :
        tet && !web ? <Tool role="menuitem" icon={AppWindow} label={t("Attach from this page", "Dołącz z tej strony")}
          action={() => { flushDraft(); return request("attachTab"); }}>
          {t("Attach from this page", "Dołącz z tej strony")}
        </Tool> : null}
      </> : null,
    }}
    onChooseModel={showModels ? () => models.current?.open(state.autoRouting ? "modes" : "model") : undefined}
    controls={<>
      {showSpace && <button type="button" className="draft-space" disabled={sending || choosing || !!adding || state.readOnly || state.unconfirmed}
        title={space ? spaceLabel(space, t) + t(" · Choose Space", " · Wybierz Space") : t("Choose Space", "Wybierz Space")}
        onClick={() => { flushDraft(); chooseSpace(state); }}>
        <Layers size={14} /><span className="truncate">{space ? spaceLabel(space, t) : t("Choose Space", "Wybierz Space")}</span>
      </button>}
      {project && <button type="button" className="draft-space" disabled={sending || choosing || !!adding || state.readOnly || state.unconfirmed}
        title={project.name + t(" · Change project", " · Zmień projekt")}
        onClick={() => { flushDraft(); chooseThreadProject(state); }}>
        <Folder size={14} /><span className="truncate">{project.name}</span>
      </button>}
      <ContextUsage context={state.context} pro={pro} />
      {(showModels || state.modelLocked) && <Models ref={models} state={state} disabled={blocked || offline} choosing={setChoosing} focus={focus} />}
    </>}
    actions={<>{dictation.button}<ComposerPrimaryActions isRunning={busy} canInterrupt={busy ? !state.contactOnly || !!state.steerRunId :
        !!state.backgroundWork && !state.contactOnly && !state.readOnly}
      runId={state.steerRunId ?? null} canOperateThread={!offline} canSteer={!!steer} canQueue={canQueue}
      hasSendableContent={!empty} isSendBusy={sending} reason={state.lost && !canWait && sendLater} disabled={!!(disabled || problem)} unavailable={unavailable}
      onSubmitMessage={queue => submit(undefined, queue)} onInterrupt={() => request("stop", { targetRunId: state.steerRunId })} /></>}>
    {dictation.panel}
    {index >= 0 && <DraftPreview images={images} index={index} select={setPreviewId} remove={removeFile} />}
  </ComposerFrame>;
}
