// SPDX-License-Identifier: MPL-2.0
import { el, t } from "./ui.js";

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
  root.replaceChildren(title, ...lists);
  for (const list of lists) list.show();
}

function button(label, action, style = "secondary") {
  const node = el("button", style, label);
  node.type = "button";
  node.onclick = action;
  return node;
}
