// The demo runs entirely in this page, including the three filter checks.
const browser = document.querySelector("#browser");
const agentTab = browser.querySelector(".agent-tab");
const filters = [...browser.querySelectorAll("[data-scene]")];
const rows = [...browser.querySelectorAll("[data-room]")];
const schedule = browser.querySelector(".showcase");
const pointer = browser.querySelector(".pointer");
const checks = browser.querySelector(".checks");
const count = checks.querySelector(".count");
const diffButton = browser.querySelector(".change-file");
const diff = browser.querySelector("#change");
const claim = browser.querySelector("[data-claim]");
const owner = browser.querySelector("[data-state]");
const play = document.querySelector(".watch");
const playLabel = play.querySelector("span");
const playText = playLabel.textContent;
const claimText = claim.textContent;
const agentName = owner.textContent;
const desktop = matchMedia("(min-width: 990px)");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

const curves = browser.querySelector(".curves");
for (let i = 0; i < 15; i++) {
  const ring = document.createElement("i");
  ring.style.setProperty("--z", i);
  curves.append(ring);
}

function selectStage(stage) {
  schedule.dataset.stage = stage;
  for (const button of filters) {
    button.setAttribute("aria-pressed", button.dataset.scene === stage);
  }
  for (const row of rows) {
    row.hidden = stage !== "all" && row.dataset.room !== stage;
  }
}

function showDiff(open) {
  diff.hidden = !open;
  diffButton.setAttribute("aria-expanded", open);
}

function showBrowser() {
  const target = browser.offsetHeight + 38 < innerHeight ? browser : agentTab;
  const bounds = target.getBoundingClientRect();
  if (bounds.bottom > innerHeight - 8 || bounds.top < 6) {
    target.scrollIntoView({ block: "nearest", behavior: reducedMotion.matches ? "instant" : "smooth" });
  }
}

function setOwner(user) {
  browser.classList.toggle("owned", user);
  owner.textContent = user ? owner.dataset.owner : agentName;
  claim.textContent = user ? claim.dataset.reset : claimText;
}

function report(passed) {
  count.textContent = passed + "/3";
  checks.classList.toggle("incomplete", passed < 3);
}

// Each test moves the pointer, then applies the filter and checks the visible rows.
const stages = ["hall", "garden", "all"];
let step = -1;
let timer;

function point() {
  if (step < 0 || step > stages.length * 2) return;
  const stage = step === 0 ? "all" : stages[Math.floor((step - 1) / 2)];
  const area = agentTab.getBoundingClientRect();
  const target = filters.find(button => button.dataset.scene === stage).getBoundingClientRect();
  const x = target.left - area.left + target.width * 0.6;
  const y = target.top - area.top + target.height * 0.75;
  pointer.style.transform = "translate(" + x + "px, " + y + "px)";
}

function stop(paused = false) {
  clearTimeout(timer);
  timer = undefined;
  browser.classList.remove("pointing");
  if (!paused) {
    step = -1;
    browser.classList.remove("before");
  }
  play.classList.remove("playing");
  playLabel.textContent = paused ? play.dataset.resume : playText;
}

function advance() {
  if (step > stages.length * 2) {
    stop();
    return;
  }
  browser.classList.toggle("before", step === 0);
  browser.classList.toggle("pointing", step > 0);
  point();
  if (step > 0 && step % 2 === 0) {
    const stage = stages[step / 2 - 1];
    selectStage(stage);
    const visible = rows.filter(row => !row.hidden);
    const expected = stage === "all" ? 4 : 2;
    if (visible.length === expected && visible.every(row => stage === "all" || row.dataset.room === stage)) {
      report(step / 2);
    }
  }
  timer = setTimeout(() => {
    step++;
    advance();
  }, step % 2 ? 705 : 1050);
}

play.addEventListener("click", () => {
  if (timer !== undefined) {
    stop(true);
    return;
  }
  if (step < 0) {
    step = 0;
    setOwner(false);
    showDiff(desktop.matches);
    selectStage("all");
    report(0);
  }
  play.classList.add("playing");
  playLabel.textContent = play.dataset.pause;
  showBrowser();
  advance();
});

claim.addEventListener("click", () => {
  stop();
  const reset = browser.classList.contains("owned");
  setOwner(!reset);
  if (reset) {
    selectStage("all");
    report(3);
    showDiff(desktop.matches);
  }
  showBrowser();
});

for (const button of filters) {
  button.addEventListener("click", () => {
    if (step >= 0) stop();
    selectStage(button.dataset.scene);
    showBrowser();
  });
}

const views = browser.querySelectorAll("[data-view]");
for (const button of views) {
  button.addEventListener("click", () => {
    for (const view of views) view.setAttribute("aria-pressed", view === button);
    browser.classList.toggle("chat-mode", button.dataset.view === "chat");
    point();
  });
}

diffButton.addEventListener("click", () => {
  showDiff(diff.hidden);
  point();
});
desktop.addEventListener("change", () => showDiff(desktop.matches));
window.addEventListener("resize", point);
showDiff(desktop.matches);
browser.inert = false;

function pause() {
  if (timer !== undefined) stop(true);
}

document.addEventListener("keydown", event => {
  if (event.key === "Escape") pause();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pause();
});

const downloads = document.querySelector("#downloads");
document.querySelector(".download").addEventListener("click", event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  pause();
  downloads.showModal();
});
downloads.querySelector(".close").addEventListener("click", () => downloads.close());
downloads.addEventListener("click", event => {
  if (event.target !== downloads) return;
  const rect = downloads.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom) downloads.close();
});

const theme = document.querySelector(".theme");
function setTheme(dark) {
  document.documentElement.classList.toggle("night", dark);
  theme.setAttribute("aria-pressed", dark);
  document.querySelector('meta[name="theme-color"]').content = dark ? "#090a0d" : "#fcfcfc";
}

// Keep the chosen theme when following the language link in this tab.
try {
  setTheme(sessionStorage.getItem("theme") !== "light");
} catch {
  // Storage may be disabled.
}
theme.addEventListener("click", () => {
  const dark = !document.documentElement.classList.contains("night");
  setTheme(dark);
  try {
    sessionStorage.setItem("theme", dark ? "dark" : "light");
  } catch {
    // Switching themes also works without storage.
  }
});
