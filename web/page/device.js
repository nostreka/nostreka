// SPDX-License-Identifier: MPL-2.0
import { Connect } from "./connect.mjs";
import { button, el, t } from "./ui.js";

// A sign-in identifies the account only. The key stays in this tab, including
// while Clerk is open elsewhere. Never accept a recipient from a login callback.
export async function device(gate, signal) {
  if (document.querySelector('meta[name="public-service"]')) {
    const documents = document.getElementById("documents");
    const lang = t("en", "pl");
    for (const [label, href] of [
      [t("Terms", "Regulamin"), "/terms." + lang + ".html"],
      [t("Privacy", "Prywatność"), "/privacy." + lang + ".html"],
      [t("Contact", "Kontakt"), "mailto:hello@nostreka.com"],
    ]) {
      const link = el("a", "", label);
      Object.assign(link, { href, target: "_blank", rel: "noopener noreferrer" });
      documents.append(link);
    }
    const ready = Promise.withResolvers();
    signal.addEventListener("abort", () => ready.reject(signal.reason), { once: true });
    const start = button(t("Prepare sign-in", "Przygotuj logowanie"), () => {
      start.disabled = true;
      ready.resolve();
    }, "primary");
    gate(t("Connect this tab", "Połącz tę kartę"),
      t("For adults only. This tab will create a temporary key and send its public identifier to Connect. You’ll sign in with Clerk in a separate tab.",
        "Tylko dla pełnoletnich. Ta karta utworzy tymczasowy klucz i wyśle do Connect jego publiczny identyfikator. Zalogujesz się przez Clerk w osobnej karcie."), start);
    await ready.promise;
    signal.throwIfAborted();
  }
  const client = await Connect.begin(location.origin, "Web", signal);
  const link = el("a", "primary", t("Sign in", "Zaloguj się"));
  Object.assign(link, { href: client.signIn.url, target: "_blank", rel: "noopener noreferrer" });
  gate(t("Connect this tab", "Połącz tę kartę"),
    t("Sign in in a separate tab, then return here.", "Zaloguj się w osobnej karcie i wróć tutaj."),
    link, el("small", "", client.id));
  let approved = false;
  signal.addEventListener("abort", () => {
    client.lock();
    void (approved ? client.leaveTab() : client.cancel()).catch(() => {});
  }, { once: true });
  for (;;) {
    const status = await client.status(signal);
    if (status.status === "pending") break;
    if (status.status !== "sign-in") throw Object.assign(new Error(), { status: 403 });
    await new Promise(resolve => setTimeout(resolve, 1500));
    signal.throwIfAborted();
  }
  const input = el("input");
  const label = t("Encryption passphrase", "Fraza szyfrująca");
  Object.assign(input, { type: "password", autocomplete: "off", placeholder: label, ariaLabel: label });
  const error = el("p", "warning");
  error.role = "alert";
  const ready = Promise.withResolvers();
  signal.addEventListener("abort", () => ready.reject(signal.reason), { once: true });
  const unlock = button(t("Unlock data", "Odblokuj dane"), async () => {
    error.textContent = "";
    const pending = client.unlockFleet(input.value, signal);
    input.value = "";
    try {
      const { hosts, recipient } = await pending;
      signal.throwIfAborted();
      const choices = [];
      for (const { id, name, services } of hosts) {
        for (const service of services) {
          if (service !== "host" && service !== "tet") continue;
          const check = Object.assign(el("input"), { type: "checkbox" });
          const scope = service === "tet" ? t("Tet and its allowed tools", "Tet i jego dozwolone narzędzia")
            : t("Conversations and agents", "Wątki i agenci");
          choices.push({ node: el("label", "row", check, name + " · " + scope, el("small", "", id.slice(0, 12))),
            check, grant: { host: id, service, allowTools: service === "tet" } });
        }
      }
      const allow = button(t("Allow for this tab", "Zezwól tej karcie"), async () => {
        const services = choices.filter(c => c.check.checked).map(c => c.grant);
        if (!services.length) {
          error.textContent = t("Select a host and scope.", "Wybierz hosta i zakres.");
          return;
        }
        try {
          const status = await client.allowFleet({ recipient, services, temporary: true });
          approved = true;
          if (signal.aborted) return void client.leaveTab().catch(() => {});
          const routes = await client.routes(status);
          if (routes.length !== services.length || !routes.every(r => r.expires > Date.now() &&
            services.some(s => s.host === r.host && s.service === r.service))) throw new Error();
          ready.resolve({ client, names: new Map(hosts.filter(h => services.some(s => s.host === h.id))
            .map(h => [h.id, h.name])) });
        } catch {
          client.lock();
          ready.reject(Object.assign(new Error(), { status: 403 }));
        }
      }, "primary");
      gate(t("This browser tab", "Ta karta przeglądarki"),
        t("Choose what to allow for up to 30 minutes. Browser sync stays off.",
          "Wybierz dostęp na maksymalnie 30 minut. Synchronizacja pozostanie wyłączona."),
        el("small", "", recipient), ...choices.map(c => c.node), error, allow,
        button(t("Cancel", "Anuluj"), () => location.replace("/")));
    } catch (e) {
      if (e.status !== 403) return ready.reject(e);
      error.textContent = t("Passphrase doesn’t match. Check it and try again.",
        "Fraza nie pasuje. Sprawdź pisownię i spróbuj ponownie.");
      input.focus();
    }
  }, "primary");
  input.addEventListener("keydown", event => { if (event.key === "Enter") unlock.click(); });
  gate(t("Unlock data", "Odblokuj dane"),
    t("Your passphrase stays in this tab.", "Fraza zostaje w tej karcie."), input, error, unlock,
    button(t("I forgot my passphrase", "Nie pamiętam frazy"), () => {
      error.textContent = t("We cannot retrieve, reset or change your passphrase or recover your encrypted data.",
        "Nie znamy Twojej frazy. Nie możemy jej przypomnieć, zresetować ani zmienić. Jeśli ją stracisz, nie odzyskamy dla Ciebie zaszyfrowanych danych.");
    }));
  input.focus();
  return ready.promise;
}
