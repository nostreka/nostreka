// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, composer-logic.ts and components/chat/
// {ComposerCommandMenu,composerCommandKey,composerSlashCommandSearch,useComposerTriggerState}.
// See seszat/T3-LICENSE.

import { useId, useLayoutEffect, useRef, useState } from "react";
import { normalizeSearchQuery, scoreQueryMatch } from "./searchRanking";
import { t } from "../view/ui.js";

function detectComposerTrigger(editor) {
  const { empty, $from } = editor.state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code) return null;
  const text = $from.parent.textContent;
  const cursor = $from.parentOffset;
  let start = cursor;
  while (start > 0 && !/\s/.test(text[start - 1])) start--;
  if (text[start] !== "/" || cursor === start || editor.isActive("code")) return null;
  // Look beyond the caret too, so editing the first segment of a path never opens the menu.
  let end = cursor;
  while (end < text.length && !/\s/.test(text[end])) end++;
  if (/[/\\]/.test(text.slice(start + 1, end))) return null;
  return { rangeStart: $from.start() + start, rangeEnd: $from.pos, query: text.slice(start + 1, cursor) };
}

function searchSlashCommandItems(items, query) {
  const normalized = normalizeSearchQuery(query);
  if (!normalized) return items;
  return items.map(item => ({
    ...item, score: scoreQueryMatch({
      value: item.command, query: normalized, exactBase: 0, prefixBase: 2, includesBase: 6, fuzzyBase: 100,
    }),
  })).filter(item => item.score !== null).sort((a, b) => a.score - b.score);
}

const sameTrigger = (a, b) => a && b && a.rangeStart === b.rangeStart;

export function useComposerCommandMenu(editor, commands) {
  const listId = useId();
  const [trigger, setTrigger] = useState(null);
  const [highlighted, highlight] = useState(null);
  const dismissed = useRef(null);
  const active = useRef(null);
  const optionId = command => listId + "-slash-" + command;
  const items = trigger && commands ? searchSlashCommandItems(commands, trigger.query) : [];
  const selected = items.find(item => item.command === highlighted) ?? items[0];

  function activate(next) {
    if (!next && !active.current) return;
    if (!sameTrigger(active.current, next) || active.current.query !== next.query) highlight(null);
    active.current = next;
    setTrigger(next);
  }

  // Text edits open the menu. Moving the caret can only follow an already active trigger.
  function update(edited) {
    if (!commands || !editor.isFocused || !editor.isEditable) return activate(null);
    if (!edited && !active.current && !dismissed.current) return;
    const next = detectComposerTrigger(editor);
    if (sameTrigger(dismissed.current, next)) return activate(null);
    dismissed.current = null;
    activate(edited || sameTrigger(active.current, next) ? next : null);
  }

  function select(item) {
    const current = detectComposerTrigger(editor);
    if (!sameTrigger(active.current, current) || current.query !== active.current.query) return;
    activate(null);
    editor.commands.deleteRange({ from: current.rangeStart, to: current.rangeEnd });
    item.run();
  }

  function keydown(event) {
    if (!active.current || !commands || !["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(event.key)) return false;
    const matches = searchSlashCommandItems(commands, active.current.query);
    if (!matches.length) return false;
    const index = Math.max(0, matches.findIndex(item => item.command === highlighted));
    if (event.key === "Escape") {
      dismissed.current = active.current;
      activate(null);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const delta = event.key === "ArrowUp" ? -1 : 1;
      highlight(matches[(index + delta + matches.length) % matches.length].command);
    } else if (!event.repeat) select(matches[index]);
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  useLayoutEffect(() => {
    if (!selected) return;
    const node = editor.view.dom;
    const id = optionId(selected.command);
    node.setAttribute("aria-controls", listId);
    node.setAttribute("aria-activedescendant", id);
    node.ownerDocument.getElementById(id)?.scrollIntoView({ block: "nearest" });
    return () => {
      node.removeAttribute("aria-controls");
      node.removeAttribute("aria-activedescendant");
    };
  }, [editor, listId, selected?.command]);

  const menu = selected && <div data-composer-command-drawer="true" data-composer-banner-surface="attached">
    <div id={listId} role="listbox" aria-label={t("Commands", "Polecenia")}>
      {items.map(item => <div key={item.command} role="option" id={optionId(item.command)}
        aria-selected={item === selected} data-composer-item-id={"slash:" + item.command}
        onMouseMove={() => highlight(item.command)} onMouseDown={event => event.preventDefault()}
        onClick={() => select(item)}>
        <span className="truncate">/{item.command}</span>
        <span className="truncate" title={item.description}>{item.description}</span>
      </div>)}
    </div>
  </div>;
  return { menu, keydown, update, close: () => activate(null) };
}
