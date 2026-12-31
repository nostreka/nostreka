// SPDX-License-Identifier: MPL-2.0
// Dragging files onto a folder with a mouse. Firefox starts no drag of its own from a button, and every file is one.
import { el } from "./ui.js";

// `take(row)` tells what is dragged from a row as `{ label, drop(path), into(path) }`, or nothing. Folders carry
// `data-folder`. Fingers scroll the list, so they choose files and use Move.
export function dragFiles(area, { take, begin = () => {} }) {
  let from, load, ghost, target, scrolling;
  const scroller = () => area.closest(".scroll");
  function mark(node) {
    if (node === target) return;
    target?.classList.remove("folder-target");
    target = node;
    target?.classList.add("folder-target");
  }
  function end() {
    clearInterval(scrolling);
    ghost?.remove();
    mark();
    area.classList.remove("dragging");
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", end);
    window.removeEventListener("keydown", cancel, true);
    from = load = ghost = scrolling = undefined;
  }
  function follow({ x, y }) {
    ghost.style.transform = `translate(${x + 14}px, ${y + 10}px)`;
    const folder = document.elementFromPoint(x, y)?.closest?.("[data-folder]");
    mark(folder && area.contains(folder) && load.into(folder.dataset.folder) ? folder : undefined);
  }
  function move(event) {
    const point = { x: event.clientX, y: event.clientY };
    if (!load) {
      if (Math.hypot(point.x - from.x, point.y - from.y) < 6) return;
      load = take(from.row);
      if (!load) return end();
      ghost = el("div", "drag-ghost", load.label);
      document.body.append(ghost);
      area.classList.add("dragging");
      begin();
      scrolling = setInterval(() => {
        const list = scroller(), box = list?.getBoundingClientRect();
        if (!box) return;
        const step = from.at.y < box.top + 50 ? -14 : from.at.y > box.bottom - 50 ? 14 : 0;
        if (!step) return;
        list.scrollTop += step;
        follow(from.at);
      }, 16);
    }
    from.at = point;
    follow(point);
  }
  function up() {
    const drop = load && target && load.drop, path = target?.dataset.folder;
    if (load) {
      // The click that ends a drag opens nothing.
      const swallow = event => { event.preventDefault(); event.stopPropagation(); };
      window.addEventListener("click", swallow, true);
      setTimeout(() => window.removeEventListener("click", swallow, true));
    }
    end();
    drop?.(path);
  }
  function cancel(event) {
    if (event.key !== "Escape" || !load) return;
    event.preventDefault();
    event.stopPropagation();
    end();
  }
  area.addEventListener("pointerdown", event => {
    const row = event.target.closest(".file-row[data-file]");
    if (!row || event.button || event.pointerType === "touch" || event.target.closest("input, .tool, .file-pick")) return;
    from = { row, x: event.clientX, y: event.clientY };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", end);
    window.addEventListener("keydown", cancel, true);
  });
  return end;
}
