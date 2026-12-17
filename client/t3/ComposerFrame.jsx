// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/chat/ChatComposer.tsx and ComposerAttachmentStrip.tsx.
// See seszat/T3-LICENSE.

import { useLayoutEffect, useRef, useState } from "react";
import { FileIcon, PlusIcon, SlidersHorizontal, ListPlus } from "lucide-react";
import { t } from "../view/ui.js";
import { Tool } from "../view/controls.jsx";
import { useComposerMultilinePrompt } from "./ComposerMultilinePrompt";
import { ComposerPromptEditorTiptap } from "./ComposerPromptEditorTiptap";

function ComposerAttachButton({ onOpenPicker, onChooseModel, alternateSend, disabled, more }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef(null);
  const menu = useRef(null);
  const hasMenu = !!(onChooseModel || alternateSend || more);
  useLayoutEffect(() => {
    if (!open || !hasMenu) return;
    const popup = menu.current;
    const outside = event => {
      if (!popup.contains(event.target) && !trigger.current?.contains(event.target)) setOpen(false);
    };
    popup.querySelector("button:enabled")?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open, hasMenu]);

  if (!hasMenu) {
    return <Tool icon={PlusIcon} label={t("Attach files", "Dołącz pliki")} disabled={disabled}
      onPointerDown={event => event.preventDefault()} action={onOpenPicker} />;
  }
  const label = t("More options", "Więcej opcji");
  return <>
    <button className="tool" type="button" ref={trigger} title={label} aria-label={label}
      aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen(!open)}>
      <PlusIcon aria-hidden="true" />
    </button>
    {open && <div className="compose-menu" ref={menu} role="menu" aria-label={label}
      onClick={event => { if (event.target.closest("button:enabled")) setOpen(false); }}
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current.focus({ preventScroll: true });
        }
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const items = [...event.currentTarget.querySelectorAll("button:enabled")];
        const delta = event.key === "ArrowUp" ? -1 : 1;
        items[(items.indexOf(event.target) + delta + items.length) % items.length]?.focus();
      }}>
      <Tool role="menuitem" action={onOpenPicker} label={t("Attach files", "Dołącz pliki")} icon={FileIcon}>
        {t("Files…", "Pliki…")}</Tool>
      {alternateSend && <button type="button" role="menuitem" onClick={alternateSend}>
        <ListPlus />{t("Queue message", "Dodaj do kolejki")}
      </button>}
      {onChooseModel && <button type="button" role="menuitem" onClick={onChooseModel}>
        <SlidersHorizontal />{t("Choose model", "Wybierz model")}
      </button>}
      {more}
    </div>}
  </>;
}

export function ComposerFrame({ attachments, editor, version, leading, controls, actions, error, onBlur,
  running, onChooseModel, children }) {
  const form = useRef(null);
  const [hasWrappedPrompt, observeWrappedPrompt] = useComposerMultilinePrompt();
  const multiline = editor.text.includes("\n") || hasWrappedPrompt;
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = form.current;
    const measure = () => setNarrow(node.clientWidth <= (running ? 560 : 445));
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [running]);
  const modelInMenu = narrow && !multiline && !!onChooseModel;
  return <section ref={form} className="composer" data-slot="composer-shell"
    aria-label={t("Message composer", "Pisanie wiadomości")} onBlur={onBlur}>
    <div data-slot="composer-host">
      <div data-chat-composer-main-surface="">
        <div className="compose-row" data-chat-composer-surface="true" data-inline-composer="true"
          data-multiline={multiline || undefined} data-model-in-menu={modelInMenu || undefined}>
          <span data-composer-inline-space="" aria-hidden="true" />
          {attachments}
          <div ref={observeWrappedPrompt} data-chat-composer-body="true">
            <ComposerPromptEditorTiptap key={version} {...editor} />
          </div>
          {error && <p data-chat-composer-validation="" role="alert" className="warning">{error}</p>}
          <div data-chat-composer-footer="true">
            <div className="compose-leading row" data-composer-leading="">
              <ComposerAttachButton {...leading} onChooseModel={modelInMenu ? onChooseModel : undefined} />
            </div>
            <div className="compose-actions row" data-chat-composer-actions="right">
              <div data-chat-composer-controls="footer">{controls}</div>
              {actions}
            </div>
          </div>
        </div>
      </div>
    </div>
    {children}
  </section>;
}
