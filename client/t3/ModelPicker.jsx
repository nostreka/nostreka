// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/chat/{ModelPickerContent,ModelPickerSidebar,ProviderModelPicker,ComposerModelEffort}.tsx and providerIconUtils.ts.
// See seszat/T3-LICENSE.

import { useLayoutEffect, useRef, useState } from "react";
import { Star } from "lucide-react";
import { t } from "../view/ui.js";

export function adjacentModelPickerProvider({ entries, selectedInstanceId, direction }) {
  const providers = ["favorites", ...entries.map(entry => entry.providerId)];
  const index = providers.indexOf(selectedInstanceId);
  return providers[
    index < 0
      ? direction === 1
        ? 0
        : providers.length - 1
      : (index + direction + providers.length) % providers.length
  ];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function stripLeadingQualifier(value, qualifier) {
  const trimmedQualifier = qualifier?.trim();
  if (!trimmedQualifier) {
    return value;
  }

  const pattern = new RegExp(`^${escapeRegExp(trimmedQualifier)}(?:\\s*[.:/-]\\s*|\\s+)`, "iu");
  return value.replace(pattern, "").trim() || value;
}

export function ModelPickerSidebar({ entries, selectedInstanceId, onSelectInstance, onFocusSearch, Brand }) {
  const sidebarContentRef = useRef(null);
  const [selectedIndicatorTop, setSelectedIndicatorTop] = useState(null);
  useLayoutEffect(() => {
    const content = sidebarContentRef.current;
    if (!content) {
      return;
    }
    const selectedItem = Array.from(
      content.querySelectorAll("[data-model-picker-provider]"),
    ).find((item) => item.dataset.modelPickerProvider === selectedInstanceId);
    if (!selectedItem) {
      setSelectedIndicatorTop(null);
      return;
    }
    setSelectedIndicatorTop(selectedItem.offsetTop + selectedItem.offsetHeight / 2 - 10);
  }, [
    // Adding, removing or reordering providers moves the selected item, so the indicator re-measures.
    entries,
    selectedInstanceId,
  ]);

  const favorites = t("Favorites", "Ulubione");
  return <div className="provider-rail" role="toolbar" aria-orientation="vertical"
    aria-label={t("Providers", "Dostawcy")} data-model-picker-sidebar="true"
    onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        onFocusSearch();
        return;
      }
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      const buttons = [...event.currentTarget.querySelectorAll("button:enabled")];
      event.preventDefault();
      const direction = event.key === "ArrowUp" ? -1 : 1;
      buttons[(buttons.indexOf(event.target) + direction + buttons.length) % buttons.length]?.focus();
    }}>
    <div ref={sidebarContentRef}>
      {selectedIndicatorTop !== null &&
        <div data-model-picker-selected-indicator="true" style={{ top: selectedIndicatorTop }} />}
      <button data-model-picker-provider="favorites" aria-pressed={selectedInstanceId === "favorites"}
        tabIndex={selectedInstanceId === "favorites" ? 0 : -1} aria-label={favorites} title={favorites}
        onClick={() => onSelectInstance("favorites")}><Star aria-hidden="true" /></button>
      {entries.map(row => <button data-model-picker-provider={row.providerId} key={row.providerId}
        tabIndex={row.providerId === selectedInstanceId ? 0 : -1} aria-pressed={row.providerId === selectedInstanceId}
        aria-label={row.provider} title={row.provider} onClick={() => onSelectInstance(row.providerId)}>
        <Brand row={row} />
      </button>)}
    </div>
  </div>;
}

export function focusEffort(popup, rows = "levels") {
  const column = popup?.querySelector("[data-model-picker-effort]");
  const level =
    column?.querySelector('[data-effort-level][aria-checked="true"]:not(:disabled)') ??
    column?.querySelector("[data-effort-level]:not(:disabled)");
  const row = level ?? (rows === "any" ? column?.querySelector("[data-effort-row]:not(:disabled)") : null);
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: "nearest" });
  return row != null;
}

export function moveBetweenRows(event) {
  const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
  if (
    !arrow &&
    (event.key.length !== 1 ||
      event.key.trim() === "" ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.nativeEvent.isComposing)
  )
    return;
  // An option's side menu is a React child here, but it moves through its own items.
  if (!event.currentTarget.contains(event.target)) return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll("[data-effort-row]:not(:disabled)"),
  );
  const index = rows.findIndex((row) => row === document.activeElement);
  const next = arrow
    ? rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)))]
    : [...rows.slice(index + 1), ...rows.slice(0, index + 1)].find((row) =>
        row.dataset.effortLevel?.toLowerCase().startsWith(event.key.toLowerCase()),
      );
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
  next.scrollIntoView({ block: "nearest" });
}
