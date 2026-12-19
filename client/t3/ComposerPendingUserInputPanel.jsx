// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx.
// See seszat/T3-LICENSE.

import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import { Markdown } from "../view/markdown.jsx";
import { normalizeSelectedOptionValues } from "./pendingUserInput";

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

// Alt+numpad enters character codes on Windows. On macOS keep Option+digit
// available to type printable ASCII (UK '#', German '[').
function answerBoxShortcutDigit(event) {
  if (event.metaKey || event.shiftKey) return Number.NaN;
  const optionDigit = event.altKey && !event.ctrlKey;
  const controlDigit = event.ctrlKey && !event.altKey && isMac;
  if (!optionDigit && !controlDigit) return Number.NaN;
  if (optionDigit && isMac && /^[!-/:-~]$/.test(event.key)) return Number.NaN;
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? Number(match[1]) : Number.NaN;
}

function isEditableFocused(element) {
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element?.closest('input,textarea,select,[contenteditable]:not([contenteditable=false]),[role="textbox"]');
}

function measureOverflow(box) {
  const top = box.scrollTop;
  box.style.setProperty("--scroll-area-overflow-y-start", top + "px");
  box.style.setProperty("--scroll-area-overflow-y-end", box.scrollHeight - box.clientHeight - top + "px");
}

function observeOverflow(box) {
  if (!box) return;
  const observer = new ResizeObserver(() => measureOverflow(box));
  observer.observe(box);
  observer.observe(box.firstElementChild);
  return () => observer.disconnect();
}

export function ComposerPendingUserInputPanel({
  activeQuestion, field, disabled, panel, links, source, answerBoxFocused, inline,
  onToggleOption, onAdvance, hint,
}) {
  const autoAdvanceTimerRef = useRef(null);
  const selected = normalizeSelectedOptionValues(activeQuestion, field.selectedOptionValues);
  const shortcutBadgePrefix = answerBoxFocused ? (isMac ? "⌥" : "Alt+") : "";

  const advance = useEffectEvent(chosen => {
    if (chosen === field && !disabled) onAdvance();
  });
  useLayoutEffect(() => {
    return () => window.clearTimeout(autoAdvanceTimerRef.current);
  }, [activeQuestion.id, disabled]);

  function handleOptionSelection(optionValue) {
    if (disabled) return;
    const chosen = onToggleOption(optionValue);
    if (!chosen || activeQuestion.multiSelect) return;
    window.clearTimeout(autoAdvanceTimerRef.current);
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      advance(chosen);
    }, 200);
  }

  const selectOptionFromShortcut = useEffectEvent(handleOptionSelection);
  useEffect(() => {
    if (disabled || !activeQuestion.options.length) return;
    const ownerDocument = panel.current.ownerDocument;
    const handler = event => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const target = event.target;
      const box = panel.current;
      if (!box || (inline ? !box.contains(target) : target.closest?.(".matter"))) return;
      if (target.closest?.(".pro-panel")) return;
      if (target.closest?.('dialog,[role="dialog"],[aria-modal="true"],[role="menu"],[role="combobox"],[popover]')) return;
      let digit;
      if (box.contains(target) && target.matches?.(".answer-editor textarea")) {
        digit = answerBoxShortcutDigit(event);
      } else {
        if (event.metaKey || event.ctrlKey || event.altKey || isEditableFocused(target)) return;
        digit = Number.parseInt(event.key, 10);
      }
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const option = activeQuestion.options[digit - 1];
      if (!option || !box.getClientRects().length || box.closest("[inert]")) return;
      event.preventDefault();
      if (!event.repeat) selectOptionFromShortcut(option.value ?? option.label);
    };
    ownerDocument.addEventListener("keydown", handler);
    return () => ownerDocument.removeEventListener("keydown", handler);
  }, [activeQuestion, disabled, panel, inline]);

  return (
    <article className="question-reveal">
      <div className="question-scroll" ref={observeOverflow} onScroll={event => {
        field.scroll = event.currentTarget.scrollTop;
        measureOverflow(event.currentTarget);
      }}>
        <div className="question-body" dir="auto">
          <Markdown text={activeQuestion.question} links={links} source={source} />
          {hint && <small className="multi-hint">{hint}</small>}
          <div className="question-options">
            {activeQuestion.options.map((option, index) => {
              const optionValue = option.value ?? option.label;
              const isSelected = selected.includes(option.value ?? option.label.trim());
              return (
                <div key={activeQuestion.id + ":" + optionValue}>
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    aria-keyshortcuts={index < 9 ? (answerBoxFocused ? "Alt+" : "") + (index + 1) : undefined}
                    disabled={disabled}
                    onClick={() => handleOptionSelection(optionValue)}
                    className="question-option"
                  >
                    <span className="question-indicator" aria-hidden>
                      {activeQuestion.multiSelect ? (
                        <span className="check">{isSelected && <svg viewBox="0 0 24 24">
                          <path d="M5.252 12.7 10.2 18.63 18.748 5.37" />
                        </svg>}</span>
                      ) : (
                        <span className="radio">{isSelected && <span />}</span>
                      )}
                    </span>
                    <span className="option-content">
                      <span dir="auto">{option.label}</span>
                      {option.description && option.description !== option.label ? (
                        <small dir="auto">{option.description}</small>
                      ) : null}
                    </span>
                    {index < 9 ? (
                      <span className="option-shortcut" aria-hidden>
                        <kbd>{shortcutBadgePrefix}{index + 1}</kbd>
                      </span>
                    ) : null}
                  </button>
                  {/* Links in a preview must never trigger the option's single-click answer. */}
                  {option.preview ? (
                    <div className="option-preview">
                      <Markdown text={option.preview} links={links} source={source} />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </article>
  );
}
