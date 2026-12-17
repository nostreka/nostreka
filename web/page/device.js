// SPDX-License-Identifier: MPL-2.0
import { Connect } from "./connect.mjs";
import { button, el, t } from "./ui.js";
import { browserSlot, forgetDevice, loadDevice, saveDevice, signInSlot } from "./profile.js";

const service = document.querySelector('meta[name="public-service"]')?.content;

function signIn(gate, signal) {
  const error = el("p", "warning");
  error.role = "alert";
  const consent = service && sessionStorage.getItem("connect-terms") !== service;
  const adult = Object.assign(el("input"), { type: "checkbox", required: true });
  const start = button(consent ? t("Accept terms and sign in", "Akceptuję regulamin i loguję się")
    : t("Sign in", "Zaloguj się"), async () => {
    error.textContent = "";
    if (consent && !adult.reportValidity()) return;
    let client;
    try {
      if (localStorage.getItem(browserSlot)) return location.reload();
      if (consent) sessionStorage.setItem("connect-terms", service);
      client = await Connect.begin(location.origin, "Web", signal);
      await saveDevice(client, false, signal);
      location.replace("/login?app");
    } catch {
      if (client) void client.cancel().catch(() => {});
      error.textContent = client
        ? t("Allow this site to store data in your browser and try again.",
          "Zezwól tej stronie na zapis danych w przeglądarce i spróbuj ponownie.")
        : t("Couldn’t reach Connect. Please try again.", "Nie udało się połączyć z Connect. Spróbuj ponownie.");
    }
  }, "primary");
  gate(t("Open your conversations", "Otwórz swoje rozmowy"), consent
    ? t("Kacper Bąk runs this free alpha. Connect receives this browser’s public key. Clerk uses cookies and device data for sign-in and abuse prevention.",
      "Bezpłatną wersję alfa prowadzi Kacper Bąk. Connect otrzyma klucz publiczny przeglądarki. Clerk używa ciasteczek i danych urządzenia do logowania i wykrywania nadużyć.")
    : t("Sign in and unlock Fleet in this tab.", "Zaloguj się i odblokuj Fleet w tej karcie."),
    ...(consent ? [el("label", "row adult", adult, t("I am at least 18 years old.", "Mam ukończone 18 lat."))] : []),
    start, error);
  return null;
}

function chooseAccess(gate, client, signal) {
  const cancel = button(t("Cancel", "Anuluj"), () => {
    client.lock();
    void client.cancel().catch(() => {});
    void forgetDevice(client.id, false);
    location.replace("/app/");
  });
  const input = el("input");
  const label = t("Fleet passphrase", "Hasło Fleet");
  Object.assign(input, { type: "password", autocomplete: "off", placeholder: label, ariaLabel: label });
  const error = el("p", "warning");
  error.role = "alert";
  const ready = Promise.withResolvers();
  signal.addEventListener("abort", () => { input.value = ""; ready.reject(signal.reason); }, { once: true });
  const unlock = button(t("Unlock Fleet", "Odblokuj Fleet"), async () => {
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
          check.onchange = () => { error.textContent = ""; };
          const scope = service === "tet" ? t("Tet and its allowed tools", "Tet i jego dozwolone narzędzia")
            : t("Conversations and agents", "Wątki i agenci");
          choices.push({ node: el("label", "access", check, el("span", "", el("strong", "", name),
            el("small", "", scope)), el("code", "", id.slice(0, 12))),
            check, grant: { host: id, service, allowTools: service === "tet" } });
        }
      }
      function allow(trusted) {
        const services = choices.filter(c => c.check.checked).map(c => c.grant);
        if (!services.length) {
          error.textContent = t("Choose at least one computer.", "Wybierz przynajmniej jeden komputer.");
          return;
        }
        gate(t("Connecting…", "Łączenie…"), "");
        ready.resolve({ recipient, services, trusted, hosts });
      }
      gate(t("Choose access", "Wybierz dostęp"),
        t("If you remember access, anyone using this browser profile can open these conversations. On a shared computer, choose just this tab.",
          "Jeśli zapamiętasz dostęp, każdy, kto używa tego profilu, będzie mógł otworzyć te rozmowy. Na wspólnym komputerze wybierz „Tylko ta karta”."),
        ...choices.map(c => c.node), error,
        button(t("Allow and remember", "Zezwól i zapamiętaj"), () => allow(true), "primary"),
        button(t("Just this tab · 30 min", "Tylko ta karta · 30 min"), () => allow(false), "secondary"), cancel);
      choices[0]?.check.focus();
    } catch (e) {
      if (e.status !== 403) return ready.reject(e);
      error.textContent = t("Passphrase doesn’t match. Try again.", "Hasło nie pasuje. Spróbuj ponownie.");
      input.focus();
    }
  }, "primary");
  input.addEventListener("keydown", event => { if (!event.isComposing && event.key === "Enter") unlock.click(); });
  gate(t("Unlock Fleet", "Odblokuj Fleet"),
    t("Your passphrase stays here. You can remember access on this browser in the next step.",
      "Hasło zostaje w tej karcie. Za chwilę możesz zapamiętać dostęp w tej przeglądarce."), input, error, unlock,
    button(t("I forgot my passphrase", "Nie pamiętam hasła"), () => {
      error.textContent = t("We cannot retrieve or reset your passphrase or recover your encrypted data.",
        "Nie możemy przypomnieć ani zresetować hasła. Bez niego nie odzyskamy dla Ciebie zaszyfrowanych danych.");
    }), cancel);
  input.focus();
  return ready.promise;
}

async function finishSignOut() {
  const slot = "nostreka.sign-out";
  const id = localStorage.getItem(slot);
  if (!id) return;
  const profile = await loadDevice(id, true).catch(() => null);
  if (localStorage.getItem(slot) !== id) return;
  localStorage.removeItem(slot);
  await forgetDevice(id, true);
  if (profile?.credentials.origin === location.origin) {
    const client = await Connect.restore(profile.credentials);
    if (client.id === id) void client.leaveTab().catch(() => {});
  }
}

export async function device(gate, signal) {
  const documents = document.getElementById("documents");
  documents.append(Object.assign(el("a", "", t("Devices", "Urządzenia")), { href: "/login" }));
  if (service) {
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
  }
  await finishSignOut();
  signal.throwIfAborted();
  const remembered = localStorage.getItem(browserSlot);
  const id = remembered || sessionStorage.getItem(signInSlot);
  if (!id) return signIn(gate, signal);
  const profile = await loadDevice(id, !!remembered);
  signal.throwIfAborted();
  if (profile?.credentials.origin !== location.origin) {
    await forgetDevice(id, !!remembered);
    return signIn(gate, signal);
  }
  const client = await Connect.restore(profile.credentials);
  if (client.id !== id) throw new Error();
  let trusted = !!remembered;
  let approved = false;
  function close() {
    client.lock();
    if (approved && !trusted) {
      approved = false;
      void client.leaveTab().catch(() => {});
    }
  }
  signal.addEventListener("abort", close, { once: true });
  try {
    let hosts = profile.hosts;
    if (trusted) {
      await client.resumeWeb(hosts, signal);
    } else {
      const { status } = await client.status(signal);
      signal.throwIfAborted();
      if (status !== "pending") {
        await forgetDevice(id, false);
        if (localStorage.getItem(browserSlot)) return location.reload();
        // A lost approval response can leave the pending key paired. It
        // never acquired a saved scope, so a retry must not use that grant.
        if (status === "connected") void client.leaveTab().catch(() => {});
        else void client.cancel().catch(() => {});
        if (status === "first") {
          gate(t("Set up Fleet first", "Najpierw skonfiguruj Fleet"),
            t("Open Tools → Fleet in Nostreka on your computer to get started.",
              "W Nostrece na komputerze otwórz Narzędzia → Fleet i skonfiguruj dostęp."),
            button(t("Try again", "Spróbuj ponownie"), () => location.reload(), "primary"));
          return null;
        }
        return signIn(gate, signal);
      }
      const choice = await chooseAccess(gate, client, signal);
      signal.throwIfAborted();
      const { recipient, services } = choice;
      if (localStorage.getItem(browserSlot)) {
        void client.cancel().catch(() => {});
        await forgetDevice(id, false);
        return location.reload();
      }
      const state = await client.allowFleet({ recipient, services, web: true, temporary: !choice.trusted });
      approved = true;
      signal.throwIfAborted();
      const routes = await client.routes(state);
      if (routes.length !== services.length || !services.every(s =>
        routes.some(r => r.web && s.host === r.host && s.service === r.service))) {
        throw Object.assign(new Error(), { status: 403 });
      }
      if (choice.trusted) {
        await saveDevice(client, true, signal);
        trusted = true;
      }
      await forgetDevice(id, false);
      hosts = choice.hosts.filter(h => services.some(s => s.host === h.id));
    }
    signal.throwIfAborted();
    if (trusted && localStorage.getItem(browserSlot) !== id) throw Object.assign(new Error(), { status: 401 });
    return { client, trusted, names: new Map(hosts.map(h => [h.id, h.name])) };
  } catch (error) {
    if (approved && !trusted) void forgetDevice(id, false);
    close();
    if (!signal.aborted && [401, 403, 409, 410].includes(error.status)) await forgetDevice(id, trusted);
    throw error;
  }
}
