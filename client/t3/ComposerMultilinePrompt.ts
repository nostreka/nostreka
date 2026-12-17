// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/chat/useComposerMultilinePrompt.ts.
// See seszat/T3-LICENSE.

import { useCallback, useRef, useState } from "react";

function measureComposerMultilinePrompt(body: HTMLElement): boolean | null {
  const editor = body.querySelector<HTMLElement>('[data-testid="composer-editor"]');
  if (!editor || editor.clientWidth === 0) return null;

  // A paragraph box fills the editor even when it contains just one word. Measure its text.
  const paragraph = editor.firstElementChild;
  if (!paragraph) return false;
  if (editor.childElementCount > 1 || paragraph.tagName !== "P") return true;
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  const bounds = range.getBoundingClientRect();
  const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight);
  const slot = body.parentElement?.querySelector("[data-composer-inline-space]");
  const width = (slot ?? body).getBoundingClientRect().width;
  const style = getComputedStyle(body);
  const inlineWidth = width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  return bounds.height > lineHeight + 1 || bounds.width > inlineWidth;
}

/** Whether the prompt wraps, and the ref callback that measures it on the composer body. */
export function useComposerMultilinePrompt(): readonly [
  boolean,
  (body: HTMLElement | null) => (() => void) | undefined,
] {
  const [isMultiline, setIsMultiline] = useState(false);
  const measuredMultiline = useRef(false);
  const observeBody = useCallback((body: HTMLElement | null) => {
    if (!body) return;
    // Measuring reads layout, so one measurement per frame runs after all of the frame's DOM
    // writes instead of forcing a layout after each mutation.
    let frame: number | null = null;
    const measure = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const next = measureComposerMultilinePrompt(body);
        if (next === null || next === measuredMultiline.current) return;
        measuredMultiline.current = next;
        setIsMultiline(next);
      });
    };
    measure();
    const editor = body.querySelector<HTMLElement>('[data-testid="composer-editor"]');
    const slot = body.parentElement?.querySelector("[data-composer-inline-space]");
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    if (editor) observer.observe(editor);
    if (slot) observer.observe(slot);
    const mutationObserver = new MutationObserver(measure);
    mutationObserver.observe(body, { childList: true, characterData: true, subtree: true });
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      observer.disconnect();
      mutationObserver.disconnect();
    };
  }, []);
  return [isMultiline, observeBody] as const;
}
