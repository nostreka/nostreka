// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/
// useTimelineFollow.ts and MessagesTimeline.tsx. See seszat/T3-LICENSE.

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { CHAT_TIMELINE_ANCHOR_OFFSET, observeTimelineRun, readTimelinePosition, rememberTimelinePosition } from "./timelineScrollAnchoring";
import { createUpwardScrollDetector, isTimelineScrollTarget } from "./timelineScrollTarget";
import { createPageScrollController, getTimelinePageScrollKey } from "./pageScrollController";
import { report, request } from "../view/ui.js";
import { preserveReadingPosition } from "./preserveReadingPosition";

const rowSelector = "article[data-message], [data-step], [data-fold]";
const rowId = row => row.dataset.message ?? row.dataset.step ?? row.dataset.fold;
const findRow = (node, id) => node.querySelector(
  `[data-message="${CSS.escape(id)}"], [data-step="${CSS.escape(id)}"], [data-fold="${CSS.escape(id)}"]`);
const metrics = node => ({ top: node.scrollTop, height: node.scrollHeight });

// Each mounted conversation owns one scroll container, including the draft
// promoted to a new thread. Only persisted threads can be revisited.
export function useTimelineFollow(scroll, state, isDocument) {
  const key = state.mode === "thread" && state.threadId && !state.recordKind ?
    JSON.stringify([state.draftScope, state.environmentId, state.spaceId, state.threadId, state.accessRevision]) : null;
  const [initial] = useState(() => key && readTimelinePosition(key));
  const [details, showDetails] = useState(state.timelineDetails ?? false);
  const pickedInDraft = useRef(false);
  function setDetails(details) {
    showDetails(details);
    if (state.mode !== "thread" || state.recordKind) return;
    pickedInDraft.current = !state.threadId;
    request("timelineDetails", { details }).catch(report);
  }
  useLayoutEffect(() => {
    // A new conversation only gets its own preference key after the first send.
    if (!key || !pickedInDraft.current) return;
    pickedInDraft.current = false;
    request("timelineDetails", { details, threadOnly: true }).catch(report);
  }, [key, details]);
  const [open, setOpen] = useState(() => initial?.disclosures ?? new Set());
  const run = state.latestRun;
  const [previous, setPrevious] = useState(run);
  if (run && (previous?.id !== run.id || previous.status !== run.status)) {
    setPrevious(run);
    if (previous && details) {
      const id = "turn-" + previous.id;
      if (previous.id !== run.id && open.has(id)) {
        const next = new Set(open);
        next.delete(id);
        setOpen(next);
      } else if (previous.id === run.id && previous.status === "running" && run.status === "interrupted") {
        setOpen(new Set(open).add(id));
      }
    }
  }
  const restore = useRef(initial && !initial.atEnd && !state.focusId ? initial : null);
  const following = useRef(!restore.current && !isDocument);
  const [latest, setLatest] = useState(following.current);
  const observedRun = useRef(null);
  const anchor = useRef(null);
  const animateNext = useRef(false);
  const scrollingToEnd = useRef(false);
  const upward = useRef(null);
  const saved = useRef();
  const hydrated = !state.loading && !state.offline;
  const follow = useCallback(enabled => {
    if (!enabled) scrollingToEnd.current = false;
    following.current = enabled;
    setLatest(enabled);
  }, []);

  const scrolled = useCallback(event => {
    const node = scroll.current;
    if (!node.clientHeight) return;
    const movedUp = upward.current?.({ ...metrics(node), programmatic: !event });
    const atBottom = node.scrollHeight - node.clientHeight - node.scrollTop <= 1;
    if (!event || movedUp || atBottom) follow(atBottom);
  }, [follow]);

  const bottom = useCallback((animate = false) => {
    const node = scroll.current;
    follow(true);
    if (animate && "onscrollend" in node && node.scrollHeight - node.clientHeight - node.scrollTop > 1 &&
        !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      scrollingToEnd.current = true;
      node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
      return;
    }
    if (!scrollingToEnd.current) node.scrollTop = node.scrollHeight;
    upward.current?.({ ...metrics(node), programmatic: true });
  }, [follow]);

  // The margin is outside the measured lane. As the answer grows the margin
  // shrinks, then the end follows the stream with no extra blank screen.
  const layout = useCallback(() => {
    const node = scroll.current;
    if (!node.clientHeight || isDocument) return;
    const column = node.firstElementChild;
    if (anchor.current) {
      const row = findRow(node, anchor.current);
      const height = row && node.clientHeight - CHAT_TIMELINE_ANCHOR_OFFSET -
        (column.getBoundingClientRect().bottom - row.getBoundingClientRect().top);
      column.style.marginBottom = Math.max(0, height ?? 0) + "px";
      if (!row || height <= 0) anchor.current = null;
    }
    if (following.current) bottom(animateNext.current);
    animateNext.current = false;
  }, [bottom, isDocument]);

  useLayoutEffect(() => {
    const node = scroll.current;
    const unsubscribe = preserveReadingPosition(node, () => !following.current);
    upward.current = createUpwardScrollDetector(metrics(node));
    const wheel = event => {
      if (event.deltaY < 0 && node.scrollTop > 0 && isTimelineScrollTarget(event.target, node, event.deltaY, event)) follow(false);
    };
    const settled = () => {
      if (!scrollingToEnd.current) return;
      scrollingToEnd.current = false;
      if (following.current) bottom();
    };
    const pages = createPageScrollController({
      getContainer: () => node,
      getScrollPaddingBottomPx: () => 0,
      onScrollStart: key => { if (key === "PageUp") follow(false); },
    });
    function keydown(event) {
      if (event.key !== "PageUp" && event.key !== "PageDown") return;
      const draft = event.target.closest?.("#draft");
      if (!draft || node.closest("[inert]")) return;
      const { altKey, ctrlKey, metaKey, shiftKey, defaultPrevented, isComposing, key, keyCode } = event;
      const { clientHeight, scrollHeight, scrollTop } = draft;
      const page = getTimelinePageScrollKey({ altKey, ctrlKey, metaKey, shiftKey, defaultPrevented,
        isComposing, key, keyCode, clientHeight, scrollHeight, scrollTop });
      if (page) {
        event.preventDefault();
        pages.handleKeyDown(page);
      }
    }
    const keyup = event => pages.handleKeyUp(event.key);
    node.addEventListener("wheel", wheel, { passive: true });
    node.addEventListener("scrollend", settled);
    document.addEventListener("keydown", keydown);
    document.addEventListener("keyup", keyup);
    window.addEventListener("blur", pages.releaseActiveKey);
    return () => {
      node.removeEventListener("wheel", wheel);
      node.removeEventListener("scrollend", settled);
      document.removeEventListener("keydown", keydown);
      document.removeEventListener("keyup", keyup);
      window.removeEventListener("blur", pages.releaseActiveKey);
      pages.dispose();
      unsubscribe();
      if (!saved.current?.key || !node.clientHeight) return;
      const top = node.getBoundingClientRect().top;
      const row = [...node.querySelectorAll(rowSelector)].find(el => el.getBoundingClientRect().bottom > top);
      rememberTimelinePosition(saved.current.key, {
        rowId: row ? rowId(row) : "", offsetWithinRow: row ? top - row.getBoundingClientRect().top : 0,
        scrollOffset: node.scrollTop, atEnd: false, disclosures: saved.current.open,
      }, following.current);
    };
  }, [follow, bottom]);

  useLayoutEffect(() => {
    const node = scroll.current;
    if (hydrated) saved.current = { key, open };
    if (state.focusId) restore.current = null;
    if (restore.current && hydrated && node.clientHeight) {
      const position = restore.current;
      const row = findRow(node, position.rowId);
      node.scrollTop = row ? node.scrollTop + row.getBoundingClientRect().top -
        node.getBoundingClientRect().top + position.offsetWithinRow : position.scrollOffset;
      restore.current = null;
      scrolled();
    }
    const turn = state.activeTurn;
    const observation = observeTimelineRun(observedRun.current, {
      threadKey: state.environmentId, hydrated, runId: turn?.id ?? null,
      queued: state.activity === "queued", messageId: turn?.messageId ?? null,
    });
    observedRun.current = observation.observation;
    if (observation.anchorMessageId && following.current && !state.focusId) {
      anchor.current = observation.anchorMessageId;
      animateNext.current = true;
    }
  }, [state, key, hydrated, open, details, scrolled]);

  useLayoutEffect(() => {
    const node = scroll.current;
    const observer = new ResizeObserver(entries => {
      // Opening an output keeps its heading on screen, even for long diffs.
      if (entries.some(e => e.target.matches(".step-body")) && entries.every(e => e.target !== node)) scrolled();
      layout();
    });
    observer.observe(node);
    observer.observe(node.firstElementChild);
    node.querySelectorAll(".step-body").forEach(step => observer.observe(step));
    return () => observer.disconnect();
  }, [details, open, layout, scrolled]);

  return { details, setDetails, open, setOpen, latest, following, scrolled, bottom, layout };
}
