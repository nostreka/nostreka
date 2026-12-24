// SPDX-License-Identifier: MPL-2.0
import { date, el, locale, t } from "./ui.js";

const row = (...children) => el("div", "integration-row", ...children);

// The sites one person's Browser stays signed in to. Everything here comes
// from that Browser and goes straight back to it. Nothing is stored.
export function signIns(root, { browsers, call, signal }) {
  root.classList.add("integrations");
  const title = el("h2", "", t("Kept sign-ins", "Zapamiętane logowania"));
  const lists = browsers.map(({ id, name }) => {
    const box = el("div", "integration-stack");
    async function show(action = "signIns", target) {
      box.inert = true;
      let state, failed;
      try {
        state = await call(id, action, target);
      } catch {
        failed = true;
        // The request may have worked anyway, so read the list again.
        if (action !== "signIns") state = await call(id, "signIns").catch(() => null);
      }
      if (signal.aborted) return;
      box.inert = false;
      box.replaceChildren();
      box.hidden = state?.available === false;
      title.hidden = lists.every(list => list.hidden);
      if (box.hidden) return;
      if (browsers.length > 1) box.append(el("strong", "", name));
      if (failed) {
        const status = el("div", "warning", state ? t("Couldn’t confirm the change. Check the list.", "Nie udało się potwierdzić zmiany. Sprawdź listę.") :
          t("Browser is unavailable.", "Usługa Browser jest niedostępna."));
        status.role = "status";
        box.append(status);
      }
      if (!state) return box.append(row(button(t("Try again", "Spróbuj ponownie"), () => show())));
      const keep = el("input");
      keep.type = "checkbox";
      keep.setAttribute("role", "switch");
      keep.checked = state.kept;
      keep.onchange = () => show("keepSignIns", { keep: keep.checked });
      box.append(el("label", "integration-row role-switch",
        t("Tet’s helpers use these sign-ins in new tabs", "Pomocnicy Teta korzystają z tych logowań w nowych kartach"), keep));
      if (!state.sites) return box.append(el("small", "muted",
        t("Update Browser to see the sites and sign out.", "Zaktualizuj usługę Browser, żeby zobaczyć strony i się wylogować.")));
      for (const site of state.sites) {
        const leave = button(t("Sign out", "Wyloguj"), () => show("signOut", { site }));
        leave.ariaLabel = leave.textContent + " · " + site;
        const label = el("bdi", "", site);
        box.append(el("div", "sign-in", label, leave));
      }
      box.append(state.sites.length ? row(button(t("Sign out everywhere", "Wyloguj ze wszystkich"), () => {
        if (window.confirm(t("Sign out of every kept site? Open pages will reload.",
          "Wylogować ze wszystkich zapamiętanych stron? Otwarte strony wczytają się na nowo."))) show("signOutAll");
      }, "danger")) : el("small", "muted", t("No sites yet. Take over a page and choose “Stay signed in here” before you sign in.",
        "Nie ma jeszcze żadnych stron. Przejmij stronę i przed zalogowaniem wybierz „Zostań tu zalogowany”.")));
    }
    box.hidden = true;
    return Object.assign(box, { show });
  });
  title.hidden = true;
  root.replaceChildren(...browsers.map(({ id, name }) => onePassword({ name: browsers.length > 1 && name, signal,
    call: target => call(id, "onePassword", target) })), title, ...lists);
  for (const list of lists) list.show();
}

const guide = "https://developer.1password.com/docs/service-accounts/get-started/";
const shownSites = 8;
const states = {
  key: t("Key refused", "Klucz odrzucony"), limit: t("Request limit reached", "Limit zapytań wyczerpany"),
  offline: t("No answer", "Brak odpowiedzi"), empty: t("No logins", "Brak loginów"),
};
const hint = (...children) => el("small", "muted", ...children);

function problemText({ problem, connected, pausedUntil, vaults }, connecting) {
  const unsaved = !connecting || connected ? "" : t(" The key wasn’t saved.", " Klucz nie został zapisany.");
  switch (problem) {
    case "key": return t("1Password refused the key. Check that you copied all of it, or create a new one.",
      "1Password odrzucił klucz. Sprawdź, czy jest skopiowany w całości, albo utwórz nowy.");
    case "limit": return (pausedUntil ? t(`The limit of requests to 1Password is reached until ${date(pausedUntil)}.`,
      `Limit zapytań do 1Password jest wyczerpany do ${date(pausedUntil)}.`) :
      t("The limit of requests to 1Password is reached.", "Limit zapytań do 1Password jest wyczerpany.")) + (!connected ? unsaved :
      t(" Until then the browser can’t sign in by itself.", " Do tego czasu przeglądarka nie zaloguje się sama."));
    case "offline": return t("1Password didn’t answer. Try again in a moment.",
      "1Password nie odpowiedział. Spróbuj ponownie za chwilę.") + unsaved;
    case "empty": return vaults.length ? t("There is no login with a website yet. Add one in 1Password, then read the list again.",
      "Nie ma jeszcze loginu ze stroną. Dodaj go w 1Password i odczytaj listę ponownie.") :
      t("This service account can’t read any vault. Connect one that can.",
        "To konto usługi nie może odczytać żadnego sejfu. Połącz takie, które może.");
  }
}

// One Browser's 1Password, as a row like the integrations above it. The key leaves with the click and stays nowhere here.
function onePassword({ name, call, signal }) {
  const box = el("div", "one-password"), summary = el("summary"), status = el("div", "warning"), content = el("div", "integration-stack");
  const item = el("details", "", summary, el("div", "integration-stack", status, content));
  status.role = "status";
  box.hidden = true;

  function head(label, warning) {
    summary.replaceChildren(el("span", "", el("strong", "", "1Password"), " · ", el("span", warning ? "warning" : "", label),
      name && hint(name)));
  }

  async function show(target) {
    content.inert = true;
    status.className = "muted";
    status.textContent = !target ? "" : { connect: t("Connecting…", "Łączę…"), refresh: t("Reading the list…", "Odczytuję listę…"),
      disconnect: t("Disconnecting…", "Rozłączam…") }[target.action];
    let state, failed;
    try {
      state = await call(target);
    } catch {
      failed = true;
      // The request may have worked anyway, so ask how things are now.
      if (target) state = await call().catch(() => null);
    }
    if (signal.aborted) return;
    content.inert = box.hidden = false;
    if (state?.available === false) return box.replaceChildren(el("strong", "", "1Password"), ...(name ? [hint(name)] : []),
      hint(t("Update Browser to connect 1Password.", "Zaktualizuj usługę Browser, żeby połączyć 1Password.")));
    if (!item.isConnected) box.replaceChildren(item);
    const problem = state && problemText(state, target?.action === "connect");
    status.className = "warning";
    status.textContent = !state ? t("Browser is unavailable.", "Usługa Browser jest niedostępna.") :
      [failed && t("Couldn’t confirm the change. This is how it is now.", "Nie udało się potwierdzić zmiany. Tak jest teraz."),
        problem].filter(Boolean).join(" ");
    head(!state ? t("Unavailable", "Niedostępne") : problem ? states[state.problem] :
      state.connected ? t("Connected", "Połączono") : t("Not connected", "Nie połączono"), !state || problem);
    const again = button(!state ? t("Try again", "Spróbuj ponownie") : t("Read again", "Odczytaj ponownie"),
      () => show(state && { action: "refresh" }));
    const form = state && (!state.connected || state.problem === "key" || state.problem === "empty" && !state.vaults.length) && connect(state);
    content.replaceChildren(...(!state ? [row(again)] : [form, ...(state.connected ? covered(state, again) : [])].filter(Boolean)));
    // The line above says how it ended, unless the person has to paste a key again.
    if (target) (target.action !== "disconnect" && form ? form.querySelector("input") : target.action === "refresh" ? again : summary).focus();
  }

  function connect({ connected }) {
    const key = el("input"), submit = el("button", "primary", t("Connect", "Połącz"));
    // Settings keep no logins, and a password field stays out of the saved session. A web page would offer the key to the
    // browser's logins, so there it is text drawn as dots.
    const web = location.protocol.startsWith("http");
    Object.assign(key, { type: web ? "text" : "password", className: web ? "masked" : "", required: true, spellcheck: false,
      autocomplete: "off", autocapitalize: "none", dir: "ltr" });
    for (const manager of ["1pIgnore", "lpignore", "bwignore"]) key.dataset[manager] = "true";
    submit.type = "submit";
    const link = Object.assign(el("a", "accent", t("How to create a service account", "Jak utworzyć konto usługi")),
      { href: guide, target: "_blank", rel: "noopener noreferrer" });
    const form = el("form", "integration-stack",
      !connected && el("p", "", t("When a site signs your agents’ browser out, the browser signs in again by itself with a login from 1Password. No model sees the password.",
        "Gdy strona wyloguje przeglądarkę Twoich agentów, przeglądarka sama zaloguje się ponownie loginem z 1Password. Żaden model nie widzi hasła.")),
      !connected && el("ol", "",
        el("li", "", t("In 1Password, create a vault with only the logins your agents may use.",
          "Utwórz w 1Password sejf tylko z loginami, których mogą używać Twoi agenci.")),
        el("li", "", t("Create a service account that can only read this vault. It’s an account for programs, separate from yours.",
          "Utwórz konto usługi (service account), które może tylko odczytywać ten sejf. To konto dla programów, oddzielne od Twojego.")),
        el("li", "", t("Paste its key here. 1Password calls it a token and shows it once.",
          "Wklej tu jego klucz. 1Password nazywa go tokenem i pokazuje tylko raz."))),
      el("div", "", link),
      el("label", "", t("Service account key", "Klucz konta usługi"), key), row(submit));
    form.onsubmit = event => {
      event.preventDefault();
      const value = key.value.trim();
      key.value = "";
      if (value) show({ action: "connect", key: value });
    };
    return form;
  }

  function covered({ vaults = [], sites = [], readAt, requests }, again) {
    const list = el("ul");
    const sorted = sites.toSorted((a, b) => a.title.localeCompare(b.title, locale, { numeric: true }));
    const line = ({ title, site }) => el("li", "", el("bdi", "", title), title !== site && el("small", "muted", el("bdi", "", site)));
    list.ariaLabel = t("Sites", "Strony");
    // Nobody scrolls past a hundred sites to reach what comes after them.
    const some = sorted.length > shownSites + 2 ? sorted.slice(0, shownSites) : sorted;
    list.append(...some.map(line));
    const all = some.length < sorted.length && button(t(`Show all ${sorted.length}`, `Pokaż wszystkie (${sorted.length})`), () => {
      const rest = sorted.slice(shownSites).map(line);
      all.remove();
      list.append(...rest);
      rest[0].tabIndex = -1;
      rest[0].focus();
    });
    return [
      vaults.length > 0 && el("div", "", vaults.length > 1 ? t("Vaults: ", "Sejfy: ") : t("Vault: ", "Sejf: "), el("bdi", "", vaults.join(", "))),
      some.length > 0 && list, all && row(all),
      readAt && vaults.length > 0 && hint(t(`List read ${date(readAt)}. Read it again after you add a login.`,
        `Lista z ${date(readAt)}. Odczytaj ją ponownie, gdy dodasz login.`)),
      row(again, button(t("Disconnect", "Rozłącz"), () => {
        if (window.confirm(t("Disconnect 1Password? Browser deletes the key and the list, but stays signed in to sites.",
          "Rozłączyć 1Password? Browser usunie klucz i listę, ale nie wyloguje się ze stron.")))
          show({ action: "disconnect" });
      })),
      requests && hint(t(`${requests.used} of ${requests.limit} requests to 1Password in the last 24 hours`,
        `Zapytania do 1Password z ostatnich 24 godzin: ${requests.used} z ${requests.limit}`)),
    ];
  }

  show();
  return box;
}

function button(label, action, style = "secondary") {
  const node = el("button", style, label);
  node.type = "button";
  node.onclick = action;
  return node;
}
