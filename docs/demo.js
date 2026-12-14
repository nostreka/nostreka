const demo = document.querySelector("#demo");
const browser = demo.querySelector(".browser");
const source = document.querySelector("#source");
const thread = document.querySelector("#thread");
const model = document.querySelector("#model");
const pageTab = document.querySelector("#page-tab");
const threadTab = document.querySelector("#thread-tab");
const mapTab = document.querySelector("#map-tab");
const expand = document.querySelector("#expand");
const ask = document.querySelector("#ask");
const send = document.querySelector("#send");
const reply = document.querySelector("#reply");
const passage = document.querySelector(".passage");
const highlight = document.querySelector("#excerpt");
const quote = thread.querySelector("blockquote");
const ocean = document.querySelector(".ocean");
const landDescription = ocean.getAttribute("aria-label");
const tide = document.querySelector(".tide");
const slider = document.querySelector("#level");
const meters = document.querySelector("#meters");
const count = document.querySelector("#count");

const splitLevel = 12;
let animation;
let previousView = "page";

function setLevel(level) {
  slider.value = level;
  slider.style.setProperty("--progress", `${level / slider.max * 100}%`);
  meters.textContent = `${level ? "+" : ""}${level} m`;
  const split = level >= splitLevel;
  ocean.setAttribute("aria-label", split ? ocean.dataset.flooded : landDescription);
  demo.classList.toggle("split-island", split);
  const islands = split ? count.dataset.two : count.dataset.one;
  if (islands !== count.textContent) count.textContent = islands;
  slider.setAttribute("aria-valuetext", `${meters.textContent}, ${islands}`);

  // The dry landscape stays in place. Each of the 4 × 5 frames adds one metre of water.
  tide.style.visibility = level ? "visible" : "hidden";
  if (level) {
    const index = level - 1;
    tide.style.backgroundPosition = `${index % 4 * 100 / 3}% ${Math.floor(index / 4) * 25}%`;
  }
}

function showChange() {
  cancelAnimationFrame(animation);
  const start = slider.valueAsNumber;
  const end = start < splitLevel ? splitLevel : 0;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    setLevel(end);
    return;
  }

  const began = performance.now();
  function frame(now) {
    const progress = Math.min(1, (now - began) / 800);
    const level = Math.round(start + (end - start) * progress);
    if (level !== slider.valueAsNumber) setLevel(level);
    if (progress < 1) animation = requestAnimationFrame(frame);
  }
  animation = requestAnimationFrame(frame);
}

function view(pane) {
  cancelAnimationFrame(animation);
  const expanded = pane === "map";
  if (expanded) previousView = browser.dataset.view;
  browser.dataset.view = pane;
  source.hidden = pane === "reply" || expanded;
  thread.hidden = pane === "page" || expanded;
  model.hidden = pane === "draft";
  ask.hidden = pane === "draft";
  send.hidden = pane !== "draft";
  reply.hidden = pane !== "reply";
  pageTab.setAttribute("aria-pressed", pane === "page");
  threadTab.setAttribute("aria-pressed", !thread.hidden);
  mapTab.setAttribute("aria-pressed", expanded);
  expand.setAttribute("aria-pressed", expanded);
}

function toggleMap() {
  const opening = browser.dataset.view !== "map";
  view(opening ? "map" : previousView);
  if (opening) expand.focus({ preventScroll: true });
  else if (model.hidden) send.focus({ preventScroll: true });
  browser.scrollIntoView({ block: "nearest" });
}

// Use an actual text selection when present, with the marked excerpt ready for one tap.
document.addEventListener("selectionchange", () => {
  const selection = document.getSelection();
  const selected = !selection.isCollapsed && passage.contains(selection.anchorNode) &&
    passage.contains(selection.focusNode);
  passage.classList.toggle("selecting", selected);
  if (selected) {
    quote.textContent = selection.toString().trim() || highlight.textContent;
  }
});
passage.addEventListener("pointerdown", () => {
  if (browser.dataset.view === "page") quote.textContent = highlight.textContent;
});
highlight.addEventListener("click", () => {
  const selection = document.getSelection();
  if (selection.isCollapsed) selection.selectAllChildren(highlight);
});
ask.addEventListener("click", () => {
  view("draft");
  send.focus({ preventScroll: true });
  browser.scrollIntoView({ block: "nearest" });
});
send.addEventListener("click", () => {
  view("reply");
  setLevel(0);
  slider.focus({ preventScroll: true });
  browser.scrollIntoView({ block: "nearest" });
});
document.querySelector("#show").addEventListener("click", () => {
  showChange();
  browser.scrollIntoView({ block: "nearest" });
});
document.querySelector("#close").addEventListener("click", () => {
  view("page");
  ask.focus();
});
pageTab.addEventListener("click", () => view("page"));
threadTab.addEventListener("click", () => view("reply"));
mapTab.addEventListener("click", toggleMap);
expand.addEventListener("click", toggleMap);
browser.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  if (browser.dataset.view === "map") toggleMap();
  else if (!thread.hidden) {
    view("page");
    ask.focus();
  }
});
slider.addEventListener("pointerdown", () => cancelAnimationFrame(animation));
slider.addEventListener("input", () => {
  cancelAnimationFrame(animation);
  setLevel(slider.valueAsNumber);
});
document.querySelector("#reset").addEventListener("click", () => {
  cancelAnimationFrame(animation);
  setLevel(0);
});

quote.textContent = highlight.textContent;
setLevel(slider.valueAsNumber);
