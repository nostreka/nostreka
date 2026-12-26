// SPDX-License-Identifier: MPL-2.0
import { el, t } from "./ui.js";

const sources = {
  builtin: t("Built-in", "Wbudowane"), catalog: t("Catalog", "Katalog"),
  url: t("Own URL", "Własny URL"), registry: t("MCP Registry", "Rejestr MCP"),
  managed: t("Managed", "Zarządzane"),
};
const states = {
  not_connected: t("Not connected", "Nie połączono"), needs_client: t("Client required", "Wymagany klient OAuth"),
  needs_sign_in: t("Sign in required", "Wymagane logowanie"), connected: t("Connected", "Połączono"),
  listed: t("Tools available", "Pobrano narzędzia"), working: t("Available", "Dostępne"), failed: t("Unavailable", "Niedostępne"),
};
const toolClasses = [
  ["read", t("Read", "Odczyt")], ["act", t("Run directly", "Od razu")],
  ["confirm", t("Ask first", "Z potwierdzeniem")], ["off", t("Off", "Wyłączone")],
];
// Sending mail asks unless a rule or a clear request covers it. The person can also make it ask every time.
const sendClasses = toolClasses.flatMap(([id, label]) => id === "confirm" ?
  [["default", label], ["confirm", t("Always ask", "Zawsze pytaj")]] : [[id, label]]);
// What the provider did with the access after Disconnect or Remove, and where to finish it there.
function revoked({ state, provider, url }) {
  if (state === "revoked") return el("span", "muted", t(`${provider} confirmed that Tet’s access is revoked.`,
    `Dostęp Teta cofnięty także u dostawcy (${provider}).`));
  const text = {
    failed: t(`${provider} didn’t confirm that the access is revoked. Remove the app you signed in with in your account settings there.`,
      `Dostawca (${provider}) nie potwierdził cofnięcia dostępu. Usuń aplikację użytą do logowania w ustawieniach swojego konta u niego.`),
    unsupported: t(`Tet no longer has access, but ${provider} can’t revoke it from here. Remove the app you signed in with in your account settings there.`,
      `Tet nie ma już dostępu, ale u dostawcy (${provider}) nie da się go stąd cofnąć. Usuń aplikację użytą do logowania w ustawieniach swojego konta u niego.`),
    kept: t(`Tet deleted the saved token, password or link, but it may still work at the provider (${provider}). If you don’t use it elsewhere, revoke it there.`,
      `Tet usunął zapisany token, hasło lub link, ale u dostawcy (${provider}) może nadal działać. Jeśli nie używasz go gdzie indziej, unieważnij go tam.`),
  }[state];
  return el("span", "", text, url && " ", url && Object.assign(el("a", "accent", t("Open settings", "Otwórz ustawienia")),
    { href: url, target: "_blank", rel: "noopener noreferrer" }));
}
const add = t("Add integration", "Dodaj integrację");
const connect = t("Connect", "Połącz");
const save = t("Save", "Zapisz");
const cancel = t("Cancel", "Anuluj");
const row = (...children) => el("div", "integration-row", ...children);
const stack = (...children) => el("div", "integration-stack", ...children);
const hint = text => el("small", "muted", text);

function input(type = "text", value = "") {
  const field = el("input");
  field.type = type;
  if (type === "number") field.step = "any";
  field.autocomplete = type === "password" ? "new-password" : "off";
  if (type === "checkbox") field.checked = !!value;
  else if (type !== "password") field.value = value;
  return field;
}

function select(options, value) {
  const field = el("select");
  for (const [id, label] of options) field.append(Object.assign(el("option", "", label), { value: id }));
  if (value != null) field.value = value;
  return field;
}

function fields(definition, entry) {
  const items = definition.fields.map(({ name, label, type, options, required }) => {
    const value = entry?.settings?.[name];
    const control = type === "select" ? select(options.map(o => [o, o]), value) :
      input(type === "boolean" ? "checkbox" : type === "secret" ? "password" : type, value);
    const stored = type === "secret" && entry?.secrets[name] === "set";
    control.required = !!required && !stored && type !== "boolean";
    if (stored) control.placeholder = t("Saved · leave blank to keep", "Zapisano · zostaw puste, aby zachować");
    return { name, type, control, label: el("label", "", t(label.en, label.pl), control) };
  });
  return {
    labels: items.map(item => item.label),
    read() {
      const settings = Object.create(null), secrets = Object.create(null);
      for (const { name, type, control } of items) {
        if (type === "boolean") settings[name] = control.checked;
        else if (type === "secret") {
          if (control.value) secrets[name] = control.value;
        } else if (control.value) settings[name] = type === "number" ? control.valueAsNumber : control.value;
      }
      return { settings, secrets };
    },
  };
}

export function integrations(root, { call, redirectUri, authorize, signal, focus, spaces }) {
  const orderedSpaces = spaces.slice()
    .sort((a, b) => Number(b.id === "personal") - Number(a.id === "personal") || Number(!!a.archived) - Number(!!b.archived));
  root.classList.add("integrations");
  const status = el("div", "muted");
  status.role = "status";
  const content = stack();
  root.replaceChildren(status, content);
  let data, busy = false;

  async function run(action) {
    if (busy || signal.aborted) return;
    busy = content.inert = true;
    status.className = "muted";
    status.textContent = t("Working…", "W toku…");
    try {
      const notice = await action();
      status.replaceChildren(notice ?? "");
      if (notice) {
        status.className = "warning";
        status.scrollIntoView({ block: "nearest" });
      }
    } catch (error) {
      if (signal.aborted) return;
      status.className = "warning";
      status.textContent = error.status === 409 ?
        t("Settings changed. Refresh and try again.", "Ustawienia zmieniły się. Odśwież i spróbuj ponownie.") :
        error.message;
      status.scrollIntoView({ block: "nearest" });
    } finally {
      busy = content.inert = false;
    }
  }

  function button(label, action, style = "secondary") {
    const node = el("button", style, label);
    node.type = "button";
    node.onclick = () => run(action);
    return node;
  }

  function form(label, action, ...children) {
    const submit = el("button", "primary", label);
    submit.type = "submit";
    const form = el("form", "integration-stack", ...children, row(submit));
    form.onsubmit = event => {
      event.preventDefault();
      run(action);
    };
    return form;
  }

  async function load(id) {
    data = await call({ op: "list" });
    if (signal.aborted) return;
    const editor = stack();
    const create = button(add, () => {
      editor.replaceChildren(addForm(), button(cancel, () => editor.replaceChildren()));
      requestAnimationFrame(() => editor.querySelector("select")?.focus());
    }, "primary");
    content.replaceChildren(row(create, refresh), editor);
    if (!data.entries.length) content.append(hint(t("No integrations yet.", "Nie masz jeszcze integracji.")));
    for (const entry of data.entries) {
      const item = details(entry);
      content.append(item);
      if (entry.id === id) {
        item.open = true;
        item.scrollIntoView({ block: "nearest" });
      }
    }
  }

  // The home has the secrets now. Until then they stay for another try.
  function forgetSecrets() {
    for (const field of content.querySelectorAll('input[type="password"]')) field.value = "";
  }

  async function create(params, token) {
    if (token?.value) params.token = token.value;
    const entry = await call({ op: "add", ...params });
    forgetSecrets();
    await load(entry.id);
  }

  function addForm() {
    const source = select(Object.entries(sources).filter(([id]) => id !== "managed"));
    const body = stack();
    function change() {
      const type = source.value;
      const token = input("password");
      const optional = el("label", "", t("Token (optional)", "Token (opcjonalnie)"), token);
      const submit = t("Add", "Dodaj");
      if (type === "url") {
        const url = input("url"), name = input();
        url.required = true;
        body.replaceChildren(form(submit, () => create({ source: type, url: url.value.trim(),
          ...(name.value.trim() && { name: name.value.trim() }) }, token),
        el("label", "", "URL", url), el("label", "", t("Name (optional)", "Nazwa (opcjonalnie)"), name), optional));
      } else if (type === "registry") {
        const query = input("search"), results = stack();
        query.required = true;
        query.minLength = 3;
        async function search(term, cursor) {
          const { servers, nextCursor } = await call({ op: "searchRegistry", query: term, cursor });
          results.replaceChildren(...servers.map(listing));
          if (!servers.length) results.append(hint(t("No results", "Brak wyników")));
          if (nextCursor) results.append(button(t("Next", "Dalej"), () => search(term, nextCursor)));
        }
        body.replaceChildren(form(t("Search", "Szukaj"), () => search(query.value.trim()),
          el("label", "", t("Server name (3+ characters)", "Nazwa serwera (min. 3 znaki)"), query)), results);
      } else {
        const builtin = type === "builtin";
        const options = builtin ? data.builtins : data.catalog;
        const choice = select(options.map(o => [builtin ? o.kind : o.id, o.name]));
        const config = stack();
        choice.onchange = () => {
          const item = options[choice.selectedIndex];
          if (!item) return;
          const controls = builtin && fields(item);
          config.replaceChildren(builtin ? form(submit, () => create({ source: type, kind: item.kind,
            ...controls.read() }), ...controls.labels) :
            form(submit, () => create({ source: type, catalogId: item.id }, token),
              hint(item.url), item.auth?.token && optional));
        };
        body.replaceChildren(el("label", "", t("Integration", "Integracja"), choice), config);
        choice.onchange();
      }
    }
    source.onchange = change;
    change();
    return stack(el("label", "", t("Source", "Źródło"), source), body);
  }

  function listing({ registryName, title, description, url, host, publisher, needsToken }) {
    const token = input("password");
    token.required = !!needsToken;
    return form(t("Add", "Dodaj"), () => create({ source: "registry", registryName, url, name: title }, token),
      el("strong", "", host), el("span", "warning", t("Not reviewed by Nostreka", "Nie sprawdzone przez Nostrekę")),
      el("span", "", title, hint(registryName)), hint(description),
      host !== publisher && el("span", "warning", t("Host differs from publisher · ", "Host inny niż wydawca · "), publisher),
      needsToken && el("label", "", "Token", token));
  }

  async function confirmAction(message, label, style) {
    const decision = Promise.withResolvers();
    const proceed = el("button", style, label);
    const stop = el("button", "secondary", cancel);
    proceed.onclick = () => decision.resolve(true);
    stop.onclick = () => decision.resolve(false);
    status.className = "integration-review";
    status.replaceChildren(el("strong", "", message), row(proceed, stop));
    status.scrollIntoView({ block: "nearest" });
    stop.focus();
    const approved = await decision.promise;
    signal.throwIfAborted();
    status.className = "muted";
    status.textContent = t("Working…", "W toku…");
    return approved;
  }

  async function signIn(entry, client) {
    let result = await authorize(async () => {
      if (client) {
        await call({ op: "update", id: entry.id, revision: entry.revision, client });
        forgetSecrets();
      }
      const start = await call({ op: "signIn", id: entry.id, redirectUri });
      if (start.authorizationUrl && entry.url && entry.source !== "catalog") {
        const host = new URL(entry.url).host;
        const issuerHost = new URL(start.authorizationUrl).host;
        if (issuerHost !== start.issuerHost) throw new Error(t("Invalid sign-in host", "Błędny host logowania"));
        // Release the blank popup before asking. Continue opens a fresh one from the click.
        if (issuerHost !== host) return { review: start, host };
      }
      return start;
    }, signal);
    if (result.review) {
      const { review, host } = result;
      const { issuerHost } = review;
      const approved = await confirmAction(t(
        "You'll sign in at " + issuerHost + ". " + host + " gets the access.",
        "Zalogujesz się w " + issuerHost + ". Dostęp otrzyma " + host + "."),
        t("Continue", "Kontynuuj"), "primary");
      if (!approved) return load(entry.id);
      result = await authorize(() => review, signal);
    }
    if (result.entry) return load(entry.id);
    await call({ op: "completeSignIn", ...result });
    await load(entry.id);
  }

  function details(entry) {
    const { id, revision, status, source, name, account, observer, observable, asks = {}, rules = [] } = entry;
    const tools = { ...entry.tools };
    for (const [tool, when] of Object.entries(asks)) if (tools[tool] === "confirm" && when === "first") tools[tool] = "default";
    const managed = entry.readOnly || source === "managed";
    const summary = el("summary", "", el("span", "", el("strong", "", name), " · ",
      el("span", status.state === "failed" ? "warning" : "", states[status.state]),
      hint([sources[source], account, entry.url].filter(Boolean).join(" · "))));
    const body = stack(status.detail && hint(status.detail), entry.setup && hint(t(
      "Review these settings and save or sign in to enable this integration.",
      "Sprawdź ustawienia i zapisz je lub zaloguj się, żeby włączyć integrację.")));
    const item = el("details", "", summary, body);
    async function update(params) {
      const { conflicts } = await call({ op: "update", id, revision, ...params }) ?? {};
      forgetSecrets();
      await load(id);
      if (conflicts) return t("Also changed in another window, so that choice stays: ",
        "Zmienione też w innym oknie, więc zostaje tamten wybór: ") +
        conflicts.map(({ field, name }) => name ?? (field === "spaces" ? "Spaces" : field)).join(", ") +
        t(". Your other changes are saved.", ". Pozostałe zmiany zapisano.");
    }
    const definition = data.builtins.find(o => o.kind === entry.kind);
    const remote = !entry.kind;
    const signsIn = remote || !!definition?.signIn;
    if (!managed) {
      const actions = row();
      if (signsIn && status.state !== "needs_client") {
        const connected = entry.secrets.grant === "set" || entry.secrets.token === "set";
        actions.append(button(connected ? t("Sign in again", "Zaloguj ponownie") : connect,
          () => signIn(entry), connected ? "secondary" : "primary"));
      }
      if (!entry.setup) actions.append(button("Test", () => call({ op: "test", id }).then(() => load(id))));
      for (const [op, label] of [["disconnect", t("Disconnect", "Rozłącz")], ["remove", t("Remove", "Usuń")]]) {
        const removing = op === "remove";
        const style = removing ? "danger" : "secondary";
        const action = button(label, async () => {
          const message = removing ? t(
            `Tet will remove “${name}”, its settings and saved credentials without deleting your data in the service.`,
            `Tet usunie integrację „${name}”, jej ustawienia i zapisane dane dostępowe, ale Twoje dane w serwisie pozostaną bez zmian.`) : t(
            `Tet will delete the saved credentials for “${name}” but keep the integration and its settings.`,
            `Tet usunie zapisane dane dostępowe do „${name}”, ale zachowa integrację i jej ustawienia.`);
          if (!await confirmAction(message, label, style)) {
            requestAnimationFrame(() => action.focus());
            return;
          }
          const { revocation } = await call({ op, id }) ?? {};
          await load(removing ? null : id);
          requestAnimationFrame(() => content.querySelector(removing ? "button" : "details[open] summary")?.focus());
          return revocation && revoked(revocation);
        }, style);
        actions.append(action);
      }
      body.append(actions);
      if (status.state === "needs_client") {
        const clientId = input(), secret = input("password");
        clientId.required = true;
        body.append(form(connect, () => {
          const client = { clientId: clientId.value.trim() };
          if (secret.value) client.clientSecret = secret.value;
          return signIn(entry, client);
        }, hint(t("Register this redirect URI", "Zarejestruj ten adres przekierowania")), el("code", "", redirectUri),
        el("label", "", "Client ID", clientId), el("label", "", "Client secret", secret)));
      }
    }
    const choices = row();
    const availableSpaces = orderedSpaces.filter(space => !space.parentId || entry.spaces.includes(space.id));
    const selected = availableSpaces.map(({ id, name, archived, parentId }) => {
      const check = input("checkbox", entry.spaces.includes(id));
      check.disabled = managed;
      choices.append(el("label", "integration-row", check,
        [name, parentId && t("Project", "Projekt"), archived && t("Archived", "W archiwum")].filter(Boolean).join(" · ")));
      return { id, check };
    });
    const observe = input("checkbox", observer);
    observe.disabled = managed || !observable;
    observe.role = "switch";
    const controls = stack(el("fieldset", "integration-spaces", el("legend", "", "Spaces"), choices),
      el("label", "integration-row", observe, t("Observe changes", "Obserwuj zmiany")));
    const classes = Object.entries(tools).map(([name, value]) => {
      const choice = select((asks[name] ? sendClasses : toolClasses)
        .filter(([id]) => id !== "read" || !entry.writes?.includes(name)), value);
      const description = entry.toolDescriptions?.[name];
      choice.disabled = managed;
      controls.append(el("label", "integration-tool",
        el("span", "", name, typeof description === "string" && hint(description)), choice));
      return [name, choice];
    });
    if (managed) body.append(controls);
    else {
      const config = definition && fields(definition, entry);
      const token = input("password");
      if (config) controls.append(...config.labels);
      if (remote && (source !== "catalog" || data.catalog.find(c => c.id === entry.catalogId)?.auth?.token)) {
        if (entry.secrets.token === "set") token.placeholder = t("Saved", "Zapisano");
        controls.append(el("label", "", t("New token (optional)", "Nowy token (opcjonalnie)"), token));
      }
      body.append(form(entry.setup && !signsIn ? connect : save, () => {
        const ids = selected.filter(item => item.check.checked).map(item => item.id);
        if (!ids.length) throw new Error(t("Select at least one Space.", "Wybierz przynajmniej jeden Space."));
        // Send only the permissions changed here, with the values this form started from. The rest may be out of date.
        const params = { base: { spaces: entry.spaces, tools, observer }, ...config?.read() };
        if (selected.some(({ id, check }) => check.checked !== entry.spaces.includes(id))) params.spaces = ids;
        if (classes.some(([name, field]) => field.value !== tools[name])) {
          params.tools = Object.fromEntries(classes.map(([name, field]) => [name, field.value]));
        }
        if (observable && observe.checked !== observer) params.observer = observe.checked;
        if (token.value) params.token = token.value;
        return update(params);
      }, controls));
    }
    // The person's own rules, for managed integrations too.
    if (rules.length || Object.keys(asks).length) {
      body.append(el("fieldset", "integration-rules", el("legend", "", t("Always send without asking", "Zawsze wysyłaj bez pytania")),
        ...rules.map(({ tool, recipient }) => row(el("bdi", "", recipient),
          button(t("Remove", "Usuń"), () => call({ op: "removeRule", id, tool, recipient }).then(() => load(id))))),
        !rules.length ? hint(t("Nobody yet. Choose “Send and always to this person” on a card.",
          "Na razie nikogo. Wybierz „Wyślij i zawsze do tej osoby” na karcie.")) :
          Object.values(asks).includes("always") && hint(t("Sending is set to always ask, so these don’t apply now.",
            "Wysyłanie ma ustawione „Zawsze pytaj”, więc teraz to nie działa."))));
    }
    return item;
  }

  const refresh = button(t("Refresh", "Odśwież"), () => load());
  content.append(row(refresh));
  run(() => load(focus));
}
