const theme = document.querySelector("#theme");
const root = document.documentElement;
theme.setAttribute("aria-pressed", root.classList.contains("light"));
theme.addEventListener("click", () => {
  const light = root.classList.toggle("light");
  theme.setAttribute("aria-pressed", light);
  try {
    localStorage.setItem("theme", light ? "light" : "dark");
  } catch { /* Keep the selection for this page if storage is disabled. */ }
});

const tabs = [...document.querySelectorAll('[role="tab"]')];
const notice = document.querySelector('[role="status"]');
for (const tab of tabs) {
  tab.addEventListener("click", () => {
    notice.textContent = "";
    for (const item of tabs) {
      const selected = item === tab;
      item.setAttribute("aria-selected", selected);
      item.tabIndex = selected ? 0 : -1;
      document.getElementById(item.getAttribute("aria-controls")).hidden = !selected;
    }
  });
  tab.addEventListener("keydown", event => {
    const index = tabs.indexOf(tab);
    const next = {
      ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  });
}

for (const button of document.querySelectorAll(".copy")) {
  let reset;
  button.addEventListener("click", async () => {
    const code = button.previousElementSibling;
    clearTimeout(reset);
    try {
      await navigator.clipboard.writeText(code.textContent);
      notice.classList.add("copied");
      notice.textContent = "Command copied.";
      button.textContent = "Copied";
      reset = setTimeout(() => {
        button.textContent = "Copy";
        if (!button.closest("[hidden]")) notice.textContent = "";
      }, 2000);
    } catch {
      window.getSelection().selectAllChildren(code);
      button.textContent = "Copy";
      notice.classList.remove("copied");
      notice.textContent = "Clipboard unavailable. Copy the selected command manually.";
    }
  });
}
