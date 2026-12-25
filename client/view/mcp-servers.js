// SPDX-License-Identifier: MPL-2.0
import { el, t } from "./ui.js";

const namePattern = /^[a-z][a-z0-9_-]{0,47}$/;
const reservedName = /^seszat($|[-_]direct$|-profile-)/;
// Only a plain reference is safe to show. A default (`${TOKEN:-value}`) can hold the secret itself.
const reference = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_]\w*\}$/;
const secretName = /(?:key|token|secret|passw(?:or)?d|authorization|credentials?)$/i;
const knownKeys = ["type", "command", "args", "env", "environment", "url", "serverUrl", "httpUrl", "headers",
  "enabled", "disabled"];

const isObject = value => !!value && typeof value === "object" && !Array.isArray(value);
const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const summary = transport => !transport ? "" : transport.type === "http" ? transport.url :
  [transport.command, ...transport.args].join(" ");

/** A name the host accepts, as close to the given one as possible and not in use. */
export function suggestName(name, taken = []) {
  const base = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 44) || "server";
  let result = base;
  for (let i = 2; taken.includes(result) || reservedName.test(result); i++) result = base + "-" + i;
  return result;
}

function readServer(name, entry) {
  if (!isObject(entry)) return null;
  const [command, ...rest] = [entry.command].flat();
  const url = entry.url ?? entry.serverUrl ?? entry.httpUrl;
  const http = typeof command !== "string";
  if (http && typeof url !== "string") return null;
  const values = http ? entry.headers : entry.env ?? entry.environment;
  const variables = Object.entries(isObject(values) ? values : {}).map(([name, value]) => {
    // VS Code asks for `${input:…}` values. Here the person types them in.
    value = /^(?:\w+ )?\$\{input:/.test(value) ? "" : String(value ?? "");
    return { name, value, sensitive: !reference.test(value) };
  });
  return {
    name, unsupported: http && entry.type === "sse",
    dropped: Object.keys(entry).filter(key => !knownKeys.includes(key)),
    transport: http ? { type: "http", url, headers: variables } :
      { type: "stdio", command, args: [...rest, ...(Array.isArray(entry.args) ? entry.args : [])].map(String), env: variables },
  };
}

/** The servers in JSON copied from documentation. Reads only: every written value comes out marked secret. */
export function readPasted(text) {
  // Documentation often has comments, trailing commas, or an entry without its outer braces.
  const clean = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "$1")
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, "$1").trim().replace(/,$/, "");
  let json;
  for (const source of [clean, "{" + clean + "}"]) {
    try { json = JSON.parse(source); break; } catch { /* Try the next form. */ }
  }
  if (!isObject(json)) return [];
  const single = readServer("", json);
  if (single) return [single];
  const servers = json.mcpServers ?? json.servers ?? json.mcp?.servers ?? json.mcp ?? json;
  return isObject(servers) ? Object.entries(servers).map(([name, entry]) => readServer(name, entry)).filter(Boolean) : [];
}

/** Arguments and addresses are stored as plain text, so a secret there deserves a warning. */
export function exposesSecret({ type, args = [], url = "" }) {
  const literal = value => !!value && !value.includes("${");
  const inAddress = address => {
    const parsed = URL.parse(address);
    return !!parsed && (literal(parsed.password) ||
      Array.from(parsed.searchParams).some(([name, value]) => secretName.test(name) && literal(value)));
  };
  if (type === "http") return inAddress(url);
  return args.some((arg, i) => {
    if (inAddress(arg)) return true;
    const [, name, value] = /^-*([\w-]+)\s*[=:]\s*(.+)$/.exec(arg) ?? [];
    if (name) return secretName.test(name) && literal(value);
    return /^-/.test(arg) && secretName.test(arg) && literal(args[i + 1]) && !args[i + 1].startsWith("-");
  });
}

/** The first thing that stops a save, as `{ field, text }`, or `{ row, field, text }` in a variable's row. */
export function findProblem({ name, transport }, taken) {
  if (!namePattern.test(name)) return { field: "name", text: t("Use lowercase letters, digits, - and _, starting with a letter.",
    "Użyj małych liter bez polskich znaków, cyfr, - i _. Zacznij od litery.") };
  if (taken.includes(name) || reservedName.test(name)) return { field: "name", text: t("This name is taken.", "Ta nazwa jest zajęta.") };
  const http = transport.type === "http";
  if (!http && !transport.command) return { field: "command", text: t("Enter the command that starts the server.",
    "Wpisz polecenie, które uruchamia serwer.") };
  // A reference can supply any part of the address, so only the rest is checked.
  if (http && !/^\$\{/.test(transport.url) &&
      !["http:", "https:"].includes(URL.parse(transport.url.replace(/\$\{[^}]*\}/g, "1"))?.protocol)) {
    return { field: "url", text: t("Enter an address starting with https:// or http://.",
      "Wpisz adres zaczynający się od https:// lub http://.") };
  }
  const variables = http ? transport.headers : transport.env;
  const names = variables.map(v => http ? v.name.toLowerCase() : v.name);
  for (const [row, { name, value, sensitive, valueRedacted }] of variables.entries()) {
    if (!/^[^\s=:]+$/.test(name)) return { row, field: "name", text: t("Enter a name without spaces.", "Wpisz nazwę bez spacji.") };
    if (names.indexOf(names[row]) !== row) return { row, field: "name", text: t("This name is already used above.",
      "Ta nazwa jest już użyta wyżej.") };
    if (sensitive && !value && !valueRedacted) return { row, field: "value", text: t("Enter the value or remove this row.",
      "Wpisz wartość albo usuń ten wiersz.") };
  }
  return null;
}

function input(value = "", type = "text") {
  const field = el("input");
  field.type = type;
  field.value = value;
  field.autocomplete = type === "password" ? "new-password" : "off";
  field.spellcheck = false;
  return field;
}

function button(label, action, className = "") {
  const control = el("button", className, label);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}

const cancelLabel = t("Cancel", "Anuluj");
const userError = text => Object.assign(new Error(text), { userSafe: true });
const failed = () => t("Couldn’t save. Check the connection and try again.",
  "Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.");

// The causes the engine recognizes, `McpStartupReasonCode` in its contracts. It sends nothing the server wrote.
const causes = {
  "not-found": () => t("The command or a file it needs wasn’t found.", "Nie znaleziono polecenia albo potrzebnego mu pliku."),
  "permission-denied": () => t("Access was denied.", "Odmówiono dostępu."),
  "not-executable": () => t("The file can’t run on this computer.", "Tego pliku nie da się uruchomić na tym komputerze."),
  "variable-not-set": name => t(`The environment variable ${name} isn’t set.`, `Zmienna środowiskowa ${name} nie jest ustawiona.`),
  timeout: seconds => t(`The server didn’t answer within ${seconds} s.`, `Serwer nie odpowiedział w ciągu ${seconds} s.`),
  "connection-refused": () => t("The server refused the connection.", "Serwer odrzucił połączenie."),
  "address-not-found": () => t("The server’s address wasn’t found.", "Nie znaleziono adresu serwera."),
  unreachable: () => t("The server couldn’t be reached.", "Nie udało się połączyć z serwerem."),
  "connection-closed": () => t("The server closed the connection.", "Serwer zamknął połączenie."),
  "http-status": status => t(`The server answered with HTTP ${status}.`, `Serwer odpowiedział kodem HTTP ${status}.`),
  "server-error": code => t(`The server answered with error ${code}.`, `Serwer odpowiedział błędem ${code}.`),
};

/** What a person reads about a server an agent couldn’t use. An older host sends no reason, `hasMessage` or `signInExpired`. */
export function problemText({ provider, signIn, signInExpired, definedBy, reason, hasMessage }, shown = false) {
  if (signIn) {
    if (signInExpired === undefined) return t(provider + " needs a sign-in. There isn’t one yet, or it expired.",
      provider + " wymaga logowania. Jeszcze go nie było albo wygasło.");
    return signInExpired ? t("The sign-in expired. Sign in again so that " + provider + " can use it.",
      "Logowanie wygasło. Zaloguj się ponownie, żeby " + provider + " mógł z niego korzystać.") :
      t(provider + " needs a sign-in. Nobody has signed in yet.", provider + " wymaga logowania. Nikt się jeszcze nie zalogował.");
  }
  const cause = own(causes, reason?.code)?.(reason.value) ?? (reason === null ? t("It didn’t say why.", "Nie podał powodu.") :
    hasMessage && !shown && t("Its message is hidden, because it may contain private data.",
      "Jego komunikat jest ukryty, bo może zawierać prywatne dane."));
  return [t(provider + " couldn’t start it.", provider + " nie może go uruchomić."), cause, definedBy === "settings" ?
    t("Check the fields under Edit, then start a new thread.", "Sprawdź pola w edycji, a potem zacznij nowy wątek.") :
    t("Check its configuration on the selected computer.", "Sprawdź jego konfigurację na wybranym komputerze.")].filter(Boolean).join(" ");
}

const GATEWAY_METHODS = ["mcpGateway.servers", "mcpGateway.signIn.start", "mcpGateway.signIn.complete", "mcpGateway.signOut"];

const gatewayCopy = {
  signedIn: () => t("Signed in for every agent.", "Zalogowano dla wszystkich agentów."),
  serverOff: () => t("Signed in, but this server is off.", "Zalogowano, ale ten serwer jest wyłączony."),
  sharingOff: () => t("Signed in, but shared sign-in is off.", "Zalogowano, ale wspólne logowanie jest wyłączone."),
  signedOut: () => t("No shared sign-in yet.", "Brak wspólnego logowania."),
  turnOn: () => t("Turn this server on to sign in.", "Włącz ten serwer, żeby się zalogować."),
  runsLocally: () => t("This server starts with a command, so it can’t use shared sign-in.",
    "Ten serwer uruchamia polecenie, więc nie może korzystać ze wspólnego logowania."),
  insecureAddress: () => t("Shared sign-in needs an https:// address.", "Wspólne logowanie wymaga adresu https://."),
  noSignIn: () => t("This server doesn’t offer a shared sign-in.", "Ten serwer nie obsługuje wspólnego logowania."),
  unreachable: () => t("The server didn’t answer, so its sign-in couldn’t be checked.",
    "Serwer nie odpowiedział, więc nie udało się sprawdzić logowania."),
  turnOnSharing: () => t("Turn on shared sign-in above to sign in without a thread.",
    "Włącz wspólne logowanie powyżej, żeby zalogować się bez wątku."),
  sessionOnly: () => t("Signing in here works only while the agent’s session is active.",
    "Logowanie tutaj działa tylko, dopóki trwa sesja agenta."),
  projectServer: () => t("This server belongs to a project, so its sign-in isn’t managed here.",
    "Ten serwer należy do projektu, więc jego logowaniem nie zarządza się tutaj."),
};

function canShareAddress(url) {
  const parsed = URL.parse(url);
  if (!parsed) return false;
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
}

/** What a managed server row shows for shared sign-in. Uses live settings toggles, not stale gateway flags. */
export function gatewayServerState({ server, entry, gatewayEnabled, reported, hasNonSignInFailure = false }) {
  const { signIn, unavailable } = server;
  const withSession = text => `${text} ${gatewayCopy.sessionOnly()}`;
  if (signIn === "signed-in") {
    if (!entry.enabled) return { text: gatewayCopy.serverOff(), warning: false, sharedAction: null, signOut: true, threadSignIn: false, threadNote: "" };
    if (!gatewayEnabled) return { text: gatewayCopy.sharingOff(), warning: false, sharedAction: null, signOut: true, threadSignIn: reported, threadNote: "" };
    return reported
      ? { text: "", warning: false, sharedAction: "sign-in-again", signOut: true, threadSignIn: false, threadNote: "" }
      : { text: gatewayCopy.signedIn(), warning: false, sharedAction: null, signOut: true, threadSignIn: false, threadNote: "" };
  }
  if (!entry.enabled) {
    return reported ? { text: gatewayCopy.turnOn(), warning: true, sharedAction: null, signOut: false, threadSignIn: false, threadNote: "" } : null;
  }
  if (unavailable === "runs-locally" || entry.transport.type !== "http") {
    return reported ? { text: "", warning: false, sharedAction: null, signOut: false, threadSignIn: true, threadNote: withSession(gatewayCopy.runsLocally()) } : null;
  }
  if (unavailable === "insecure-address") {
    return reported ? { text: "", warning: false, sharedAction: null, signOut: false, threadSignIn: true, threadNote: withSession(gatewayCopy.insecureAddress()) } : null;
  }
  if (signIn === "no-sign-in") {
    return reported ? { text: "", warning: false, sharedAction: null, signOut: false, threadSignIn: true, threadNote: withSession(gatewayCopy.noSignIn()) } : null;
  }
  if (signIn === "unreachable") {
    if (reported) return { text: "", warning: false, sharedAction: null, signOut: false, threadSignIn: true, threadNote: withSession(gatewayCopy.unreachable()) };
    return gatewayEnabled && !hasNonSignInFailure
      ? { text: gatewayCopy.unreachable(), warning: false, sharedAction: null, signOut: false, threadSignIn: false, threadNote: "" } : null;
  }
  if (!gatewayEnabled) {
    return reported ? { text: "", warning: false, sharedAction: null, signOut: false, threadSignIn: true, threadNote: withSession(gatewayCopy.turnOnSharing()) } : null;
  }
  return reported
    ? { text: "", warning: false, sharedAction: "sign-in", signOut: false, threadSignIn: false, threadNote: "" }
    : { text: gatewayCopy.signedOut(), warning: false, sharedAction: "sign-in", signOut: false, threadSignIn: false, threadNote: "" };
}

/** Explanation appended to a sign-in failure on an agent-configured server when shared sign-in is available. */
export function agentSignInNote({ agent, transport, copied }) {
  if (!transport) return `${t("Uses SSE, which can’t be copied.", "Używa SSE, więc nie można go skopiować.")} ${gatewayCopy.sessionOnly()}`;
  if (transport.type !== "http") return `${gatewayCopy.runsLocally()} ${gatewayCopy.sessionOnly()}`;
  if (!canShareAddress(transport.url)) return `${gatewayCopy.insecureAddress()} ${gatewayCopy.sessionOnly()}`;
  if (copied) return t(`This is ${agent}’s own entry. The copy above has a separate sign-in.`,
    `To osobny wpis: ${agent}. Kopia powyżej ma oddzielne logowanie.`);
  return t(`This sign-in belongs to ${agent}. To sign in without a thread, copy the server and use shared sign-in.`,
    `To logowanie należy do: ${agent}. Żeby zalogować się bez wątku, skopiuj serwer i użyj wspólnego logowania.`);
}

/**
 * The MCP servers one computer gives its coding agents. `call` reaches that computer's management
 * methods, and `methods` lists them. `authorize(url, signal)` opens a sign-in page and resolves with the address
 * it returns to.
 */
export function mcpServers(root, { call, methods, authorize, openIntegrations, signal }) {
  const hasGateway = GATEWAY_METHODS.every(method => methods.includes(method));
  const status = el("p");
  status.setAttribute("role", "status");
  const gatewayStatus = el("p");
  gatewayStatus.setAttribute("role", "status");
  const editor = el("div"), list = el("ul"), empty = el("p"), found = el("ul"), foundStatus = el("p"), others = el("ul");
  const othersSection = el("section", "", el("h2", "", t("Problems with other servers", "Problemy z innymi serwerami")), others);
  const add = button(t("Add server", "Dodaj serwer"), () => openEditor({}), "primary");
  const shareToggle = input("", "checkbox");
  shareToggle.setAttribute("role", "switch");
  const shareRow = el("label", "choice role-switch", el("span", "",
    t("Shared sign-in", "Wspólne logowanie"),
    el("small", "", t("Sign in to a server here once, and every agent on the selected computer can use it. That computer keeps the sign-in and passes the agents’ requests to the server. Works for the servers below that have an https:// address.",
      "Zaloguj się tu do serwera raz, a skorzysta z tego każdy agent na wybranym komputerze. Ten komputer przechowuje logowanie i przekazuje zapytania agentów do serwera. Działa z serwerami poniżej, które mają adres https://."))),
    shareToggle);
  root.classList.add("mcp-servers");
  root.replaceChildren(
    ...(openIntegrations ? [el("p", "", t("These servers are for coding agents. Tet has its own in ", "Z tych serwerów korzystają agenci programujący. Tet ma własne w sekcji "),
      button(t("Integrations", "Integracje"), openIntegrations, "mcp-link"), ".")] : []),
    el("div", "row", el("h2", "", t("Servers for every agent", "Serwery dla wszystkich agentów")), add),
    ...(hasGateway ? [shareRow, gatewayStatus] : []),
    status, editor, empty, list, othersSection,
    el("section", "", el("h2", "", t("From the agents’ own configuration", "Z konfiguracji samych agentów")),
      el("p", "", t("Only that agent uses them. Copy one to give it to every agent. Nostreka never changes these files.",
        "Korzysta z nich tylko dany agent. Skopiuj serwer, żeby dostali go wszyscy. Nostreka nigdy nie zmienia tych plików.")),
      foundStatus, found));
  let servers = {}, providers = [], discovered = null, gateway = null, gatewayEnabled = false, signingIn, latest = 0;
  // Whole messages the person asked for, until the list is read again.
  const messages = new Map();

  function say(text, error = false) {
    status.className = error ? "error" : "";
    status.textContent = text;
  }

  function sayGateway(text, error = false) {
    gatewayStatus.className = error ? "error" : "";
    gatewayStatus.textContent = text;
  }

  shareToggle.addEventListener("change", async () => {
    const enabled = shareToggle.checked;
    shareToggle.disabled = true;
    say("");
    try {
      await call("setHostSettings", { mcpGatewayEnabled: enabled });
      if (signal.aborted) return;
      gatewayEnabled = enabled;
      say(enabled
        ? t("Shared sign-in is on.", "Wspólne logowanie jest włączone.")
        : t("Shared sign-in is off. Saved sign-ins stay on the computer until you sign out.",
          "Wspólne logowanie jest wyłączone. Zapisane logowania zostają na komputerze, dopóki się nie wylogujesz."));
      render();
      void loadGateway(latest);
    } catch {
      if (signal.aborted) return;
      shareToggle.checked = !enabled;
      say(failed(), true);
    } finally {
      if (!signal.aborted) shareToggle.disabled = false;
    }
  });

  function loadGateway(read) {
    if (!hasGateway) return;
    if (!gateway) sayGateway(t("Checking sign-ins…", "Sprawdzam logowania…"));
    void call("mcpGateway.servers", {}).then(result => {
      if (signal.aborted || read !== latest) return;
      gateway = new Map(result.servers.map(server => [server.name, server]));
      sayGateway("");
      if (!signingIn) render();
    }, () => {
      if (signal.aborted || read !== latest) return;
      sayGateway(t("Couldn’t check shared sign-ins. Refresh to try again.",
        "Nie udało się sprawdzić wspólnych logowań. Odśwież, aby spróbować ponownie."), true);
    });
  }

  async function load({ force = false } = {}) {
    const read = ++latest;
    const [settings, rows] = await Promise.all([call("getHostSettings", {}), call("listProviders", {})]);
    if (signal.aborted || read !== latest) return;
    servers = settings.mcpServers;
    gatewayEnabled = !!settings.mcpGatewayEnabled;
    shareToggle.checked = gatewayEnabled;
    providers = rows;
    messages.clear();
    if (force || !signingIn) render();
    loadGateway(read);
    // Reading the agents' files can wait on slow servers for their icons, so it never holds up the list.
    if (!discovered) foundStatus.textContent = t("Checking…", "Sprawdzam…");
    void call("tools.agentMcpServers", {}).then(result => {
      if (signal.aborted || read !== latest) return;
      discovered = result.servers;
      foundStatus.textContent = discovered.length ? "" : t("No servers found.", "Nie znaleziono serwerów.");
      if (!signingIn) render();
    }, () => {
      if (signal.aborted || read !== latest) return;
      discovered ??= [];
      if (!signingIn) render();
      foundStatus.textContent = t("Couldn’t read the agents’ configuration.",
        "Nie udało się odczytać konfiguracji agentów.");
    });
  }

  // Compares with the host's current entry, so a stale page can't undo a change made elsewhere.
  async function save(name, change) {
    const { mcpServers } = await call("getHostSettings", {});
    const next = change(own(mcpServers, name));
    signal.throwIfAborted();
    await call("setHostSettings", { mcpServers: { [name]: next } });
    // The change is saved even if reading it back fails.
    await load({ force: true }).catch(() => {});
  }

  function failures(match) {
    return providers.flatMap(({ instanceId, displayName, driver, mcpStartupFailures = [] }) => mcpStartupFailures
      .map(failure => ({ ...failure, instanceId, driver, provider: displayName })).filter(match));
  }

  function problem(failure, { showSignIn = true, note = "" } = {}) {
    const { name, instanceId, signIn, definedBy } = failure;
    const key = JSON.stringify([instanceId, name, definedBy, failure.projectId]);
    const text = [problemText(failure, messages.has(key)), note].filter(Boolean).join(" ");
    const row = el("div", "mcp-problem", el("p", "warning", text));
    if (failure.hasMessage && methods.includes("provider.mcpStartupMessage")) row.append(...wholeMessage(key, failure));
    if (showSignIn && signingIn?.key === key) row.append(signingIn.box);
    else if (showSignIn && signIn) {
      const signInButton = button(t("Sign in", "Zaloguj"), () => startSignIn(key, name, signIn));
      signInButton.ariaLabel = t("Sign in to ", "Zaloguj do ") + name;
      row.append(signInButton);
    }
    return row;
  }

  function wholeMessage(key, { instanceId, name, definedBy, projectId }) {
    if (!messages.has(key)) return [button(t("Show full message", "Pokaż cały komunikat"), async () => {
      let text;
      try {
        ({ message: text } = await call("provider.mcpStartupMessage", { instanceId, name, definedBy, projectId }));
      } catch {
        if (!signal.aborted) say(t("Couldn’t read the message. Check the connection and try again.",
          "Nie udało się odczytać komunikatu. Sprawdź połączenie i spróbuj ponownie."), true);
        return;
      }
      if (signal.aborted) return;
      say("");
      messages.set(key, text);
      render();
    }, "mcp-link")];
    const text = messages.get(key);
    return [button(t("Hide message", "Ukryj komunikat"), () => { messages.delete(key); render(); }, "mcp-link"),
      el("div", "mcp-message", ...(text === null ? [t("This message is gone. Refresh the list.", "Tego komunikatu już nie ma. Odśwież listę.")] :
        [el("small", "", t("It may contain private data.", "Może zawierać prywatne dane.")), el("pre", "", text)]))];
  }

  async function completeBrowserSignIn(box, active, close, authorizationUrl) {
    const returned = Promise.withResolvers();
    const address = input();
    address.maxLength = 16384;
    const form = el("form", "", el("p", "", t("Approve access in the tab that opened. If it ends on a page that doesn’t load, copy that page’s address and paste it here.",
      "Zatwierdź dostęp w otwartej karcie. Jeśli skończy się na stronie, która się nie wczytuje, skopiuj jej adres i wklej tutaj.")),
      el("label", "", t("Address of that page", "Adres tej strony"), address));
    const finish = el("button", "", t("Finish sign-in", "Dokończ logowanie"));
    form.append(el("div", "actions", finish, button(cancelLabel, close)));
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (address.value.trim()) returned.resolve(address.value.trim());
    });
    box.replaceChildren(form);
    active.addEventListener("abort", () => returned.reject(active.reason), { once: true });
    // Closing the tab leaves the field, so the sign-in can still finish from another browser.
    if (authorize) authorize(authorizationUrl, active).then(returned.resolve, () => {});
    else {
      const url = URL.parse(authorizationUrl);
      if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error();
      form.prepend(Object.assign(el("a", "", t("Open sign-in page", "Otwórz stronę logowania")),
        { href: url.href, target: "_blank", rel: "noopener noreferrer" }));
    }
    const callbackUrl = await returned.promise;
    address.value = "";
    box.replaceChildren(el("p", "", t("Finishing the sign-in…", "Kończę logowanie…")));
    return callbackUrl;
  }

  async function startSignIn(key, server, target) {
    signingIn?.stop.abort();
    const stop = new AbortController();
    const active = AbortSignal.any([signal, stop.signal]);
    const box = el("div", "mcp-sign-in", el("p", "", t("Opening the sign-in page…", "Otwieram stronę logowania…")));
    const current = signingIn = { key, box, stop };
    const attempt = { ...target, server };
    const close = () => {
      stop.abort();
      if (signingIn === current) signingIn = null;
      if (!signal.aborted) render();
    };
    say("");
    render();
    try {
      const { authorizationUrl } = await call("provider.mcpSignIn.start", attempt);
      active.throwIfAborted();
      if (authorizationUrl) {
        const callbackUrl = await completeBrowserSignIn(box, active, close, authorizationUrl);
        await call("provider.mcpSignIn.complete", { ...attempt, callbackUrl });
      }
      active.throwIfAborted();
      close();
      say(t("Signed in to ", "Zalogowano do ") + server + ".");
      await load().catch(() => {});
    } catch {
      if (active.aborted) return;
      close();
      say(t("Couldn’t sign in. The thread that reported this may have ended. Send a message in a thread with that agent, check again and sign in.",
        "Nie udało się zalogować. Wątek, który to zgłosił, mógł się zakończyć. Napisz w wątku z tym agentem, sprawdź ponownie i zaloguj się."), true);
    }
  }

  async function startGatewaySignIn(server, fallbackTarget) {
    signingIn?.stop.abort();
    const stop = new AbortController();
    const active = AbortSignal.any([signal, stop.signal]);
    const box = el("div", "mcp-sign-in", el("p", "", t("Opening the sign-in page…", "Otwieram stronę logowania…")));
    const current = signingIn = { key: "gateway:" + server, box, stop };
    const close = () => {
      stop.abort();
      if (signingIn === current) signingIn = null;
      if (!signal.aborted) render();
    };
    say("");
    render();
    let mode = "gateway", authorizationUrl, attempt;
    try {
      ({ authorizationUrl } = await call("mcpGateway.signIn.start", { server }));
    } catch {
      if (active.aborted) return;
      if (!fallbackTarget) {
        close();
        say(t("Couldn’t start the sign-in. The server may be unavailable or accept only apps registered with it.",
          "Nie udało się rozpocząć logowania. Serwer może być niedostępny albo przyjmować tylko zarejestrowane w nim aplikacje."), true);
        return;
      }
      mode = "thread";
      attempt = { ...fallbackTarget, server };
      try {
        ({ authorizationUrl } = await call("provider.mcpSignIn.start", attempt));
      } catch {
        if (active.aborted) return;
        close();
        say(t("Couldn’t start the sign-in. The server may be unavailable or accept only apps registered with it.",
          "Nie udało się rozpocząć logowania. Serwer może być niedostępny albo przyjmować tylko zarejestrowane w nim aplikacje."), true);
        return;
      }
    }
    try {
      active.throwIfAborted();
      if (authorizationUrl) {
        const callbackUrl = await completeBrowserSignIn(box, active, close, authorizationUrl);
        if (mode === "gateway") await call("mcpGateway.signIn.complete", { server, callbackUrl });
        else await call("provider.mcpSignIn.complete", { ...attempt, callbackUrl });
      }
      active.throwIfAborted();
      if (mode === "gateway") {
        // Update locally right away so a slow status refresh never leaves the old state visible.
        const existing = gateway?.get(server);
        if (existing) gateway.set(server, { ...existing, signIn: "signed-in" });
        providers = providers.map(p => ({ ...p,
          mcpStartupFailures: (p.mcpStartupFailures ?? []).filter(f => !(f.definedBy === "settings" && f.name === server && f.signIn)) }));
      }
      close();
      say(mode === "gateway"
        ? t(`Signed in to ${server} for every agent.`, `Zalogowano do ${server} dla wszystkich agentów.`)
        : t("Signed in to ", "Zalogowano do ") + server + ".");
      await load().catch(() => {});
    } catch {
      if (active.aborted) return;
      close();
      say(t("Couldn’t finish the sign-in. Start again and paste the whole address within 10 minutes.",
        "Nie udało się dokończyć logowania. Zacznij od nowa i wklej cały adres w ciągu 10 minut."), true);
    }
  }

  async function signOutGateway(server, trigger) {
    trigger.disabled = true;
    say("");
    try {
      await call("mcpGateway.signOut", { server });
      if (signal.aborted) return;
      const existing = gateway?.get(server);
      if (existing) gateway.set(server, { ...existing, signIn: "signed-out" });
      say(t(`Signed out of ${server}.`, `Wylogowano z ${server}.`));
      render();
      void load().catch(() => {});
    } catch {
      if (signal.aborted) return;
      trigger.disabled = false;
      say(t(`Couldn’t sign out of ${server}. Try again.`, `Nie udało się wylogować z ${server}. Spróbuj ponownie.`), true);
    }
  }

  function serverItem([name, entry]) {
    const toggle = input("", "checkbox");
    toggle.checked = entry.enabled;
    toggle.setAttribute("role", "switch");
    toggle.ariaLabel = name;
    toggle.addEventListener("change", async () => {
      const enabled = toggle.checked;
      toggle.disabled = true;
      say("");
      try {
        await save(name, current => {
          if (!current) throw userError(t("This server was removed elsewhere.", "Ten serwer usunięto gdzie indziej."));
          return { ...current, enabled };
        });
      } catch (error) {
        if (signal.aborted) return;
        toggle.checked = !enabled;
        toggle.disabled = false;
        say(error.userSafe ? error.message : failed(), true);
      }
    });
    const edit = button(t("Edit", "Edytuj"), () => openEditor({ name, entry }));
    edit.ariaLabel = t("Edit ", "Edytuj ") + name;
    const problems = failures(f => f.definedBy === "settings" && f.name === name);
    const gw = hasGateway && gateway?.get(name);
    if (!gw) {
      return el("li", "", el("div", "mcp-name", el("strong", "", name), el("code", "", summary(entry.transport))),
        edit, toggle, ...problems.map(f => problem(f)));
    }
    const reported = problems.filter(f => f.signIn);
    const nonSignIn = problems.filter(f => !f.signIn);
    const state = gatewayServerState({ server: gw, entry, gatewayEnabled, reported: reported.length > 0,
      hasNonSignInFailure: nonSignIn.length > 0 });
    const rows = [
      ...nonSignIn.map(f => problem(f)),
      ...reported.map(f => problem(f, { showSignIn: !!state?.threadSignIn, note: state?.threadNote ?? "" })),
    ];
    const gatewayKey = "gateway:" + name;
    if (signingIn?.key === gatewayKey) {
      rows.push(el("div", "mcp-problem", signingIn.box));
    } else if (state && (state.text || state.sharedAction || state.signOut)) {
      const line = el("div", "mcp-problem");
      if (state.text) line.append(state.warning ? el("p", "warning", state.text) : el("small", "", state.text));
      if (state.sharedAction) {
        const label = state.sharedAction === "sign-in-again" ? t("Sign in again", "Zaloguj ponownie") : t("Sign in", "Zaloguj");
        const act = button(label, () => startGatewaySignIn(name, reported[0]?.signIn));
        act.ariaLabel = state.sharedAction === "sign-in-again"
          ? t("Sign in again to ", "Zaloguj ponownie do ") + name
          : t("Sign in to ", "Zaloguj do ") + name;
        line.append(act);
      }
      if (state.signOut) {
        const out = button(t("Sign out", "Wyloguj"), event => signOutGateway(name, event.currentTarget));
        out.ariaLabel = t("Sign out of ", "Wyloguj z ") + name;
        line.append(out);
      }
      rows.push(line);
    }
    return el("li", "", el("div", "mcp-name", el("strong", "", name), el("code", "", summary(entry.transport))),
      edit, toggle, ...rows);
  }

  function foundItem(server) {
    const { name, transport, sources } = server;
    const copied = transport && Object.values(servers).some(s => summary(s.transport) === summary(transport));
    const problems = failures(f => f.definedBy === "agent" && f.name === name && sources.some(s => s.driver === f.driver));
    const item = el("li", "", el("div", "mcp-name", el("strong", "", name), transport && el("code", "", summary(transport)),
      ...sources.map(({ agent, file, project, disabled }) => el("small", "", [agent, file, project,
        disabled && t("off there", "tam wyłączony")].filter(Boolean).join(" · ")))));
    if (!transport) item.append(el("small", "", t("Uses SSE, which can’t be copied.", "Używa SSE, więc nie można go skopiować.")));
    else if (copied) item.append(el("small", "", t("Every agent has it", "Mają go wszyscy agenci")));
    else {
      const copy = button(t("Copy", "Kopiuj"), () => openEditor({ copy: server }));
      copy.ariaLabel = t("Copy ", "Kopiuj ") + name;
      item.append(copy);
    }
    item.append(...problems.map(f => problem(f, {
      note: hasGateway && f.signIn ? agentSignInNote({ agent: f.provider, transport, copied }) : "",
    })));
    return item;
  }

  function render() {
    const doc = root.ownerDocument;
    const active = signingIn?.box.contains(doc?.activeElement) ? doc.activeElement : null;
    const selection = active && "selectionStart" in active && active.selectionStart !== null
      ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
    const entries = Object.entries(servers).sort(([a], [b]) => a.localeCompare(b));
    list.replaceChildren(...entries.map(serverItem));
    empty.textContent = entries.length ? t("A problem shows up here after an agent has tried to start the server.",
      "Problem pojawi się tutaj, gdy agent spróbuje uruchomić serwer.") :
      t("No servers yet.", "Nie ma jeszcze serwerów.");
    found.replaceChildren(...(discovered ?? []).map(foundItem));
    // A project's or a person's own server, or one an agent gets from somewhere else, has no row above.
    const rest = failures(f => f.definedBy === "settings" ? !own(servers, f.name) : f.definedBy === "project" ||
      !!discovered && !discovered.some(s => s.name === f.name && s.sources.some(source => source.driver === f.driver)));
    others.replaceChildren(...rest.map(f => el("li", "", el("strong", "mcp-name", f.name), problem(f, {
      note: hasGateway && f.definedBy === "project" && f.signIn ? gatewayCopy.projectServer() : "",
    }))));
    othersSection.hidden = !rest.length;
    if (active?.isConnected) {
      active.focus({ preventScroll: true });
      if (selection) active.setSelectionRange(...selection);
    }
  }

  function openEditor({ name = "", entry, copy }) {
    const saved = entry?.transport;
    const taken = () => Object.keys(servers).filter(other => other !== (entry && name));
    const form = el("form", "box");
    const nameField = input(copy ? suggestName(copy.name, taken()) : name);
    nameField.disabled = !!entry;
    const command = input(), url = input();
    url.inputMode = "url";
    command.placeholder = "npx";
    url.placeholder = "https://";
    const args = el("textarea");
    args.rows = 3;
    args.spellcheck = false;
    const rows = el("div"), rowsTitle = el("h3"), addRow = button("", () => variableRow({ sensitive: true }).name.focus());
    const error = el("p", "error"), note = el("p"), risk = el("p"), exposed = el("p", "warning"), client = el("p");
    error.setAttribute("role", "alert");
    note.setAttribute("role", "status");
    let type, variables = [], keptArgs;

    const commandPart = el("div", "", el("label", "", t("Command", "Polecenie"), command),
      el("label", "", t("Arguments, one per line", "Argumenty, po jednym w wierszu"), args));
    const urlPart = el("label", "", t("Address", "Adres"), url);
    const kinds = [["stdio", t("Command", "Polecenie")], ["http", t("Address", "Adres")]].map(([id, label]) => {
      const chip = button(label, () => setType(id), "chip");
      return { id, chip };
    });

    function setType(next) {
      type = next;
      const http = type === "http";
      for (const { id, chip } of kinds) chip.setAttribute("aria-pressed", String(id === type));
      commandPart.hidden = http;
      urlPart.hidden = !http;
      rowsTitle.textContent = http ? t("Headers", "Nagłówki") : t("Environment variables", "Zmienne środowiskowe");
      addRow.textContent = http ? t("Add header", "Dodaj nagłówek") : t("Add variable", "Dodaj zmienną");
      risk.textContent = entry ? "" : http ?
        t("Every agent on the selected computer can use this server and sends it the headers you enter.",
          "Każdy agent na wybranym komputerze może używać tego serwera i wysyła mu podane nagłówki.") :
        t("This command runs on the selected computer for every agent, with your account’s access to files and the network. Add only servers you trust.",
          "To polecenie będzie uruchamiane na wybranym komputerze dla każdego agenta, z dostępem Twojego konta do plików i sieci. Dodawaj tylko zaufane serwery.");
      checkExposed();
    }

    function variableRow({ name = "", value = "", sensitive = false, valueRedacted = false }) {
      const row = { name: input(name), value: input(value, sensitive ? "password" : "text"), secret: input("", "checkbox"),
        savedAs: valueRedacted ? name : null };
      const { secret } = row;
      row.name.ariaLabel = t("Name", "Nazwa");
      row.name.placeholder = type === "http" ? "Authorization" : "API_KEY";
      row.value.ariaLabel = t("Value", "Wartość");
      row.value.placeholder = valueRedacted ? t("Saved · leave blank to keep", "Zapisano · zostaw puste, aby zachować") : t("Value", "Wartość");
      secret.checked = sensitive;
      // A saved secret can't be shown, so it can stop being one only with a new value.
      const update = () => {
        secret.disabled = row.savedAs !== null && !row.value.value;
        if (secret.disabled) secret.checked = true;
        row.value.type = secret.checked ? "password" : "text";
      };
      secret.addEventListener("change", update);
      row.value.addEventListener("input", update);
      update();
      const remove = button("×", () => {
        variables = variables.filter(v => v !== row);
        row.node.remove();
        addRow.focus();
      });
      remove.ariaLabel = t("Remove", "Usuń");
      row.node = el("div", "mcp-variable", row.name, row.value, el("label", "choice", secret, t("Secret", "Sekret")), remove);
      variables.push(row);
      rows.append(row.node);
      return row;
    }

    function fill(transport) {
      setType(transport?.type ?? "stdio");
      command.value = transport?.command ?? "";
      keptArgs = transport?.args ?? [];
      args.value = keptArgs.join("\n");
      url.value = transport?.url ?? "";
      variables = [];
      rows.replaceChildren();
      for (const variable of transport?.env ?? transport?.headers ?? []) variableRow(variable);
      checkExposed();
    }

    function read() {
      const list = variables.map(({ name, value, secret, savedAs }) => {
        const result = { name: name.value.trim(), value: value.value, sensitive: secret.checked };
        if (savedAs === null || value.value) return result;
        return { ...result, valueRedacted: true,
          // The host keeps a secret under its name and moves it after a rename.
          ...(savedAs !== result.name && { storedAs: { server: nameField.value.trim(), variable: savedAs } }) };
      });
      const transport = type === "http" ? { type, url: url.value.trim(), headers: list,
        ...(keepsClient() && { oauth: saved.oauth }) } :
        // Lines can't hold an empty argument or a line break, so untouched arguments stay as they were.
        { type, command: command.value.trim(), args: args.value === keptArgs.join("\n") ? keptArgs :
          args.value.split("\n").filter(line => line.trim()), env: list };
      return { name: nameField.value.trim(), transport };
    }

    // An OAuth client belongs to its server. Its secret must not follow the entry to a new address.
    const isSignedIn = !!entry && hasGateway && gateway?.get(name)?.signIn === "signed-in";
    const sameUrl = () => type === "http" && url.value.trim() === saved?.url;
    const keepsClient = () => !!saved?.oauth && sameUrl();
    function checkExposed() {
      if (!type) return;
      exposed.textContent = exposesSecret({ type, args: args.value.split("\n"), url: url.value }) ?
        t("This looks like a secret. Commands and addresses are saved as plain text. If the server can read it from a variable or a header, put it below.",
          "To wygląda na sekret. Polecenia i adresy zapisujemy zwykłym tekstem. Jeśli serwer może go odczytać ze zmiennej lub nagłówka, wpisz go niżej.") : "";
      const notes = [];
      if (saved?.oauth) {
        notes.push(keepsClient()
          ? t("Signs in with your OAuth client ", "Loguje się Twoim klientem OAuth ") + saved.oauth.clientId + "."
          : t("A new address removes the saved OAuth client.", "Nowy adres usuwa zapisanego klienta OAuth."));
      }
      if (isSignedIn && !sameUrl()) {
        notes.push(t("A new address requires signing in again.", "Nowy adres wymaga ponownego logowania."));
      }
      client.textContent = notes.join(" ");
    }
    args.addEventListener("input", checkExposed);
    url.addEventListener("input", checkExposed);

    function describe(dropped) {
      return dropped.length ? t("Left out because it isn’t supported: ", "Pominięto, bo nie jest obsługiwane: ") + dropped.join(", ") + "." : "";
    }

    function pastePart() {
      const paste = el("textarea");
      paste.rows = 3;
      paste.spellcheck = false;
      paste.autocomplete = "off";
      const choice = el("select");
      choice.ariaLabel = t("Server to fill in", "Serwer do wypełnienia");
      choice.hidden = true;
      let pasted = [];
      function use(server) {
        nameField.value = suggestName(server.name || server.transport.command?.split("/").pop() ||
          URL.parse(server.transport.url)?.hostname || "", taken());
        fill(server.transport);
        error.textContent = server.unsupported ? t("This server uses SSE, which isn’t supported. Look for its HTTP address.",
          "Ten serwer używa SSE, które nie jest obsługiwane. Poszukaj jego adresu HTTP.") : "";
        note.textContent = [t("Filled in. Nothing is saved yet.", "Wypełniono. Nic jeszcze nie zapisano."),
          describe(server.dropped)].filter(Boolean).join(" ");
      }
      paste.addEventListener("input", () => {
        if (!paste.value.trim()) return;
        const read = readPasted(paste.value);
        if (!read.length) {
          note.textContent = t("There’s no server in this JSON yet.", "W tym JSON-ie nie ma jeszcze serwera.");
          return;
        }
        // The pasted text can hold secrets in plain sight.
        paste.value = "";
        pasted = read;
        choice.replaceChildren(...pasted.map((server, i) => Object.assign(el("option", "", server.name), { value: i })));
        choice.hidden = pasted.length < 2;
        use(pasted[0]);
      });
      choice.addEventListener("change", () => use(pasted[choice.value]));
      return el("div", "", el("label", "", t("Paste JSON from the server’s documentation, or fill in the fields",
        "Wklej JSON z dokumentacji serwera albo wypełnij pola"), paste), choice);
    }

    function close() {
      form.remove();
      add.disabled = false;
    }

    async function submit(change, done) {
      form.inert = true;
      error.textContent = "";
      say("");
      try {
        await save(nameField.value.trim(), change);
        close();
        say(done);
      } catch (reason) {
        if (signal.aborted) return;
        error.textContent = reason.userSafe ? reason.message : failed();
      } finally { form.inert = false; }
    }

    // Someone else may have changed or removed it while this form was open.
    function unchanged(current) {
      if (JSON.stringify(current) !== JSON.stringify(entry)) {
        throw userError(t("This server changed elsewhere. Cancel, check again and edit the current version.",
          "Ten serwer zmieniono gdzie indziej. Anuluj, sprawdź ponownie i edytuj obecną wersję."));
      }
    }

    form.addEventListener("submit", event => {
      event.preventDefault();
      const next = read();
      const found = findProblem(next, taken());
      if (found) {
        error.textContent = found.text;
        (found.row === undefined ? { name: nameField, command, url } : variables[found.row])[found.field].focus();
        return;
      }
      const enabled = entry ? entry.enabled : !copy || copy.sources.some(source => !source.disabled);
      submit(current => {
        if (entry) unchanged(current);
        else if (current) throw userError(t("This name is taken.", "Ta nazwa jest zajęta."));
        return { enabled, transport: next.transport };
      }, t("Saved ", "Zapisano ") + next.name + t(". Agents get it with their next session.", ". Agenci dostaną go w następnej sesji."));
    });

    const remove = entry && button(t("Remove", "Usuń"), () => submit(current => {
      if (current) unchanged(current);
      return null;
    }, t("Removed ", "Usunięto ") + name + "."), "danger");
    form.append(el("h2", "", entry ? t("Edit ", "Edytuj ") + name : copy ? t("Copy ", "Kopiuj ") + copy.name : t("Add server", "Dodaj serwer")),
      ...(entry || copy ? [] : [pastePart()]), note,
      ...(entry || copy ? [] : [el("div", "actions", ...kinds.map(kind => kind.chip))]),
      el("label", "", t("Name", "Nazwa"), nameField), commandPart, urlPart, exposed, client,
      el("div", "row", rowsTitle, addRow), rows,
      el("small", "", t("${NAME} takes the value from the selected computer’s environment. If it isn’t set there, agents don’t get the server.",
        "${NAZWA} bierze wartość ze środowiska wybranego komputera. Jeśli nie jest tam ustawiona, agenci nie dostaną serwera.")),
      risk, error,
      el("div", "actions", el("button", "primary", entry ? t("Save", "Zapisz") : t("Add server", "Dodaj serwer")),
        button(cancelLabel, close), remove));
    fill(saved ?? copy?.transport);
    if (copy) note.textContent = [copy.valuesToEnter.length && t("Enter these values again: ", "Wpisz ponownie te wartości: ") +
      copy.valuesToEnter.join(", ") + ".", describe(copy.dropped)].filter(Boolean).join(" ");
    say("");
    add.disabled = true;
    editor.replaceChildren(form);
    form.scrollIntoView({ block: "nearest" });
    form.querySelector("textarea, input:not(:disabled)")?.focus();
  }

  return { load };
}
