// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/
// TimelineMinimap.tsx and timelineMinimapItems.ts. See seszat/T3-LICENSE.

import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { t } from "../view/ui.js";
import { forwardWheelToTimeline } from "./timelineMinimapWheel";
import {
  resolveTimelineMinimapHasPersistentGutter, resolveTimelineMinimapHitStrip,
  resolveTimelineMinimapHeightStyle, resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapMarkCount, resolveTimelineMinimapMarkIndex,
  resolveTimelineMinimapNavigationInteractive, resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MIN_ITEMS, TIMELINE_MINIMAP_TARGET_OFFSET,
} from "./timelineMinimap";

export function TimelineMinimap({ scroll, rows }) {
  const items = [];
  for (const row of rows) {
    if (row.role === "user" && !row.agent) items.push({ id: row.id, userText: row.text });
    if (row.role === "assistant" && items.length && row.text?.trim()) items.at(-1).assistantText = row.text;
  }
  return items.length >= TIMELINE_MINIMAP_MIN_ITEMS && <Rail items={items} scroll={scroll} />;
}

function Rail({ items, scroll }) {
  const rail = useRef(null);
  const [activeIndex, setActiveIndex] = useState(null);
  const [gutter, setGutter] = useState(0);
  const [railHeight, setRailHeight] = useState(0);
  const [current, setCurrent] = useState(0);
  const markCount = resolveTimelineMinimapMarkCount(items.length, railHeight);
  const mark = index => resolveTimelineMinimapMarkIndex(index, items.length, markCount);
  const top = index => resolveTimelineMinimapTopPercent(index, items.length) + "%";
  const ids = JSON.stringify(items.map(item => item.id));
  const { left, width } = resolveTimelineMinimapHitStrip(gutter);
  const navigation = resolveTimelineMinimapNavigationInteractive(width);
  const active = items[activeIndex];
  const message = id => scroll.current.querySelector('article[data-message="' + CSS.escape(id) + '"]');

  useLayoutEffect(() => {
    const node = scroll.current;
    const strip = rail.current;
    const turns = items.map(item => message(item.id));
    const refresh = () => {
      const { top, bottom, left } = node.getBoundingClientRect();
      setGutter(node.firstElementChild.getBoundingClientRect().left - left);
      setRailHeight(strip.clientHeight);
      const marks = strip.querySelectorAll("[data-minimap-strip]");
      const visible = new Set();
      let first, previous = 0;
      for (const [index, turn] of turns.entries()) {
        if (!turn) continue;
        const y = turn.getBoundingClientRect().top;
        if (y >= bottom) break;
        if (y < top - 1) previous = index;
        else {
          first ??= index;
          visible.add(mark(index));
        }
      }
      visible.add(mark(previous));
      setCurrent(first ?? previous);
      marks.forEach((element, index) => element.toggleAttribute("data-in-view", visible.has(index)));
    };
    const wheel = event => forwardWheelToTimeline(event, node);
    const observer = new ResizeObserver(refresh);
    observer.observe(node);
    observer.observe(node.firstElementChild);
    observer.observe(strip);
    refresh();
    strip.addEventListener("wheel", wheel, { passive: false });
    node.addEventListener("scroll", refresh);
    return () => {
      observer.disconnect();
      strip.removeEventListener("wheel", wheel);
      node.removeEventListener("scroll", refresh);
    };
  }, [ids, markCount]);

  function fromPointer(event) {
    const rect = event.currentTarget.getBoundingClientRect();
    return resolveTimelineMinimapIndexFromPointer({
      itemCount: items.length, railTop: rect.top, railHeight: rect.height, pointerY: event.clientY,
    });
  }
  function select(index) {
    const target = items[index] && message(items[index].id);
    if (!target) return;
    const node = scroll.current;
    node.scrollTo({
      top: node.scrollTop + target.getBoundingClientRect().top - node.getBoundingClientRect().top - TIMELINE_MINIMAP_TARGET_OFFSET,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  }
  const prev = t("Previous turn", "Poprzednia tura");
  const next = t("Next turn", "Następna tura");
  return <div ref={rail} className="timeline-minimap" data-persistent={resolveTimelineMinimapHasPersistentGutter(gutter)}
    style={{ left, width, height: resolveTimelineMinimapHeightStyle(items.length) }}>
    {navigation && <button className="previous" title={prev} aria-label={prev} disabled={!current}
      onClick={() => select(current - 1)}><ChevronUp /></button>}
    <button className="strip" aria-label={t("Conversation timeline", "Przejdź do wiadomości")}
      onBlur={() => setActiveIndex(null)} onMouseLeave={() => setActiveIndex(null)}
      onMouseMove={event => { if (!event.buttons) setActiveIndex(fromPointer(event)); }}
      onMouseDown={event => event.preventDefault()} onClick={event => select(fromPointer(event))}
      onFocus={() => setActiveIndex(current)}
      onKeyDown={event => {
        const index = activeIndex ?? current;
        switch (event.key) {
          case "ArrowUp": setActiveIndex(Math.max(0, index - 1)); break;
          case "ArrowDown": setActiveIndex(Math.min(items.length - 1, index + 1)); break;
          case "Home": setActiveIndex(0); break;
          case "End": setActiveIndex(items.length - 1); break;
          case "Enter": case " ": select(index); break;
          case "Escape": setActiveIndex(null); break;
          default: return;
        }
        event.preventDefault();
        event.stopPropagation();
      }}>
      {Array.from({ length: markCount }, (_, index) => {
        const distance = active ? Math.abs(index - mark(activeIndex)) : Infinity;
        return <span aria-hidden="true" data-minimap-strip="" key={index} style={{
          top: resolveTimelineMinimapTopPercent(index, markCount) + "%",
          transform: "scaleX(" + ([1, .667, .417][distance] ?? .333) + ")",
        }} />;
      })}
      {active && <span className="turn-preview" style={{ top: top(activeIndex) }}>
        <span className="truncate">{active.userText || t("User message", "Wiadomość")}</span>
        {active.assistantText && <span>{active.assistantText}</span>}
      </span>}
    </button>
    {navigation && <button className="next" title={next} aria-label={next} disabled={!items[current + 1]}
      onClick={() => select(current + 1)}><ChevronDown /></button>}
  </div>;
}
