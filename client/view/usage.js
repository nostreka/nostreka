// SPDX-License-Identifier: MPL-2.0
import { button, el, t } from "./ui.js";
import { collectLimits, usageRange, usageTotals } from "./usage-data.js";

const locale = t("en", "pl");
const row = (...nodes) => el("div", "usage-row", ...nodes);
const note = text => el("small", "muted", text);
const heading = text => el("h2", "", text);
const join = (...parts) => [...new Set(parts.filter(Boolean))].join(" · ");
const unavailable = t("No reading", "Brak odczytu");
const refresh = t("Refresh", "Odśwież");
const stamp = date => new Date(date).toLocaleString(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const kind = { session: t("Session", "Sesja"), weekly: t("Weekly", "Tydzień"), monthly: t("Monthly", "Miesiąc") };

export function windowName(w) {
  const name = w.label?.toLowerCase();
  if (name === "week") return kind.weekly;
  if (name === "month") return kind.monthly;
  if (name === "daily" || name === "day") return t("Daily", "Dzień");
  if (name === "monthly spend") return t("Monthly spend", "Wydatki miesięczne");
  if (name === "monthly credit limit") return t("Monthly credit limit", "Miesięczny limit kredytów");
  return (Object.hasOwn(kind, name) && kind[name]) || w.label || kind[w.kind] || w.windowId;
}

function windowRow(w) {
  const title = el("span", "", join(windowName(w), w.model || (w.modelIds ?? w.models)?.join(", ")));
  if (w.remaining === null) return row(title, note(w.stale ? t("Out of date", "Nieaktualny odczyt") : unavailable));
  const percent = w.remaining > 0 && w.remaining < 1 ? "<1%" : Math.round(w.remaining) + "%";
  const bar = el("span", "usage-track", el("span"));
  bar.firstChild.style.width = w.remaining + "%";
  const reset = w.resetsAt ? t("Resets ", "Odnowienie ") + stamp(w.resetsAt) : t("Reset unknown", "Brak terminu odnowienia");
  return el("div", "usage-window", title, el("strong", "", t(percent + " left", "Zostało " + percent)), bar, note(reset));
}

function group(title, item) {
  return el("div", "usage-group", row(el("strong", "", title), note(item.hosts.join(", "))),
    ...item.windows.map(windowRow), item.zeroSpendCap && note(t("Monthly spending limit is $0.", "Miesięczny limit wydatków wynosi 0 USD.")),
    !item.windows.length && !item.zeroSpendCap && note(unavailable));
}

export function limits(root, read, signal, tet) {
  root.classList.add("usage-page");
  const content = el("div");
  let hosts = [], revision = 0, expanded;
  const reload = button(refresh, () => load(), "accent", "refresh");
  root.replaceChildren(row(heading(t("Remaining", "Pozostało")), reload), content);
  if (tet) root.append(button(t("Tet’s model and tokens", "Model i tokeny Teta"), tet, "accent", "open"));

  function render() {
    const { pools, accounts } = collectLimits(hosts);
    const groups = accounts.map(a => group(join(a.provider === "http" ? null : a.provider, a.label, a.plan, a.source), a));
    // A model-specific or standalone account limit can run out before any pool does.
    const least = items => items[0]?.windows[0]?.remaining ?? Infinity;
    const first = pools.length && least(accounts) < least(pools) ? groups.splice(0, 1) : [];
    const list = el("details", "usage-accounts", el("summary", "",
      (first.length ? t("Other accounts", "Pozostałe konta") : t("Accounts", "Konta")) + " (" + groups.length + ")"), ...groups);
    list.open = expanded ?? (groups.length <= 3);
    list.ontoggle = () => { if (list.isConnected) expanded = list.open; };
    content.replaceChildren(...first, ...pools.map(p => group(p.name, p)), ...(pools.length && groups.length ? [list] : groups),
      ...hosts.flatMap(h => {
        const issues = [...(h.missing ?? []).map(name => join(name, unavailable))];
        if (h.offline) issues.push(t("Offline", "Offline"));
        if (h.update) issues.push(t("Update Nostreka AI on this computer to see all limits.",
          "Zaktualizuj Nostreka AI na tym komputerze, żeby zobaczyć wszystkie limity."));
        return issues.map(issue => note(join(h.name, issue)));
      }));
    if (!content.childElementCount) content.append(note(t("No limits reported by connected computers.",
      "Połączone komputery nie zgłaszają limitów.")));
  }
  async function load() {
    const id = ++revision;
    if (!hosts.length) content.replaceChildren(note(t("Checking limits…", "Sprawdzam limity…")));
    try {
      const result = await read();
      if (signal.aborted || revision !== id) return;
      hosts = result;
      render();
    } catch {
      if (!signal.aborted && revision === id) content.replaceChildren(note(t("Can’t read limits. Check the connection and update Nostreka AI.",
        "Nie można odczytać limitów. Sprawdź połączenie i zaktualizuj Nostreka AI.")));
    }
  }
  void load();
  const timer = setInterval(() => { if (!document.hidden) void load(); }, 60000);
  signal.addEventListener("abort", () => { clearInterval(timer); root.replaceChildren(); }, { once: true });
  return load;
}

export function accessSwitch(provider, save) {
  const input = Object.assign(el("input"), { type: "checkbox", checked: provider.usageAccess === "allowed" });
  input.setAttribute("role", "switch");
  input.onchange = async () => {
    input.disabled = true;
    error.textContent = "";
    try {
      await save({ instanceId: provider.instanceId, usageAccess: input.checked ? "allowed" : "denied" });
    } catch {
      input.checked = !input.checked;
      error.textContent = t("Couldn’t change access.", "Nie udało się zmienić dostępu.");
    } finally { input.disabled = false; }
  };
  const error = el("small", "error");
  return el("label", "usage-access", input, t("Allow reading usage files and sign-in for ", "Zezwól na odczyt plików zużycia i danych logowania dla ") +
    provider.displayName, error);
}

const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 2 });
const count = new Intl.NumberFormat(locale);
function cost(item) {
  return item.unpriced && !item.cost ? "—" : money.format(item.cost) + (item.unpriced ? "+" : "");
}

function breakdown(models) {
  const sorted = [...models.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
  return el("div", "usage-models", ...sorted.map(item =>
    row(el("span", "", item.label), note(count.format(item.tokens) + t(" tokens", " tok.")), el("strong", "", cost(item)))));
}

function history({ sum, periods, models }, hourly) {
  if (!models.size) return note(t("No usage recorded in this period.", "Brak zużycia w tym okresie."));
  const format = key => new Date(hourly ? key : key + "T12:00:00").toLocaleString(locale,
    hourly ? { hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric" });
  const metric = sum.cost ? "cost" : "tokens";
  const max = Math.max(...periods.map(p => p[metric]));
  const peak = periods.find(p => p[metric] === max);
  const caption = note(join(t("Peak", "Maksimum"), format(peak.label), metric === "cost" ? cost(peak) : count.format(max) + t(" tokens", " tok.")));
  const chart = el("div", "usage-chart", ...periods.map(p => {
    const bar = el("span");
    bar.style.height = (max ? p[metric] / max * 100 : 0) + "%";
    bar.title = join(format(p.label), cost(p), count.format(p.tokens) + t(" tokens", " tok."));
    return bar;
  }));
  const detail = el("details", "", el("summary", "", hourly ? t("By hour", "Według godzin") : t("By day", "Według dni")),
    ...periods.filter(p => p.models.size).reverse().map(p =>
      el("details", "usage-period", el("summary", "", join(format(p.label), cost(p), count.format(p.tokens) + t(" tokens", " tok."))),
        breakdown(p.models))));
  return el("div", "", row(el("strong", "usage-total", cost(sum)), el("strong", "", count.format(sum.tokens) + t(" tokens", " tok."))),
    note(t("Estimated cost at API prices. This isn’t your bill.", "Szacunek według cen API. To nie jest rachunek.")),
    sum.unpriced && note(t("Some models have no price. Their tokens are included.", "Dla części modeli brakuje cen. Ich tokeny są wliczone.")),
    chart, el("div", "usage-axis", note(format(periods[0].label)), caption, note(format(periods.at(-1).label))),
    breakdown(models), detail);
}

function sourceEditor(id, source, save, cancel) {
  const input = (type, value) => Object.assign(el("input"), { type, value, autocomplete: type === "password" ? "new-password" : "off" });
  const label = input("text", source.label ?? "");
  const url = input("url", source.url ?? "");
  url.required = true;
  const key = input("password", "");
  const clear = input("checkbox", "");
  const enabled = Object.assign(input("checkbox", ""), { checked: source.enabled ?? true });
  const kind = el("select", "", Object.assign(el("option", "", "CLIProxyAPI"), { value: "cliproxy" }),
    Object.assign(el("option", "", "HTTP"), { value: "http" }));
  kind.value = source.kind ?? "cliproxy";
  const stored = source.managementKeySet;
  const error = el("small", "error");
  const submit = Object.assign(el("button", "primary", t("Save", "Zapisz")), { type: "submit" });
  const form = el("form", "usage-source", el("label", "", t("Type", "Typ"), kind), el("label", "", t("Name", "Nazwa"), label),
    el("label", "", "URL", url), el("label", "", t("Key", "Klucz"), key),
    stored && el("label", "usage-access", clear, t("Remove saved key", "Usuń zapisany klucz")),
    el("label", "usage-access", enabled, t("Enabled", "Włączone")), error,
    row(submit, button(t("Cancel", "Anuluj"), cancel)));
  function change() {
    const keep = stored && !clear.checked && source.url === url.value.trim() && kind.value === source.kind;
    key.placeholder = keep ? t("Saved · leave blank to keep", "Zapisano · zostaw puste, aby zachować") : "";
    key.disabled = clear.checked;
    key.required = !clear.checked && !keep && (stored || kind.value === "cliproxy");
  }
  url.oninput = kind.onchange = clear.onchange = change;
  change();
  form.onsubmit = async event => {
    event.preventDefault();
    const address = URL.parse(url.value);
    if (!address || !["http:", "https:"].includes(address.protocol) || address.username || address.password) {
      error.textContent = t("Enter an HTTP or HTTPS address without credentials.", "Podaj adres HTTP lub HTTPS bez danych logowania.");
      return;
    }
    const value = { url: url.value.trim(), kind: kind.value, enabled: enabled.checked };
    if (label.value.trim()) value.label = label.value.trim();
    if (clear.checked || key.value) value.managementKey = clear.checked ? "" : key.value;
    submit.disabled = true;
    try {
      await save(id ?? crypto.randomUUID(), value);
    }
    catch { error.textContent = t("Couldn’t save this source.", "Nie udało się zapisać źródła."); }
    finally { submit.disabled = false; }
  };
  return form;
}

export function managedUsage(root, { panel, others, signal, refreshLimits }) {
  root.classList.add("usage-page");
  const controls = el("div"), feedback = el("p"), output = el("div"), sources = el("div");
  feedback.role = "status";
  const period = el("select"), together = Object.assign(el("input"), { type: "checkbox" });
  period.ariaLabel = t("Period", "Okres");
  for (const days of [1, 7, 30, 90]) period.append(Object.assign(el("option", "", days === 1 ? "24 h" : days + t(" days", " dni")), { value: days }));
  period.value = "7";
  const scope = others.length && el("label", "usage-access", together, t("All managed computers", "Wszystkie zarządzane komputery"));
  root.replaceChildren(controls, feedback, row(heading(t("Usage", "Zużycie")), period, scope || null), output, sources);
  let snapshot, redeeming = false, historyId = 0, requests = [], reading = 0;
  const fail = t("Couldn’t read usage. Check again.", "Nie udało się odczytać zużycia. Sprawdź ponownie.");

  function renderControls() {
    if (!snapshot) return;
    controls.replaceChildren();
    for (const p of snapshot.providers) {
      if (p.usageLimits?.needsUsageAccess || p.usageAccess || requests.some(r => r.instanceId === p.instanceId)) {
        controls.append(accessSwitch(p, async input => {
          await panel.request("setProviderUsageAccess", input);
          if (!signal.aborted) await read(true);
        }));
      }
    }
    const seen = new Set();
    function credit(driver, name, limits, target, auth) {
      const credits = limits?.resetCredits;
      if (driver !== "codex" || !credits?.availableCount || limits.unavailable ||
          (target.sourceId && !credits.nextCreditId)) return;
      const account = auth.email && JSON.stringify([auth.email.toLowerCase(), auth.workspaceId]);
      const key = account || limits.credentialFingerprint || credits.nextCreditId;
      if (key && seen.has(key)) return;
      seen.add(key);
      const use = button(t("Use saved reset", "Użyj zapisanego resetu"), async () => {
        if (!window.confirm(name + "\n" + t("Use one saved reset to restore this account’s current Codex limits? This cannot be undone.",
          "Użyć jednego zapisanego resetu, żeby odnowić bieżące limity Codex na tym koncie? Tej operacji nie można cofnąć."))) return;
        redeeming = true;
        renderControls();
        try {
          const { outcome } = await panel.request("provider.consumeResetCredit", target);
          feedback.textContent = ({
            reset: t("Limits reset.", "Limity odnowione."),
            noCredit: t("No resets left.", "Nie ma już zapisanych resetów."),
            alreadyRedeemed: t("Reset already used.", "Ten reset został już użyty."),
            nothingToReset: t("No limits to reset.", "Nie ma limitów do odnowienia."),
          })[outcome];
        } catch {
          feedback.textContent = t("Couldn’t confirm the reset. Check the balance before trying again.",
            "Nie udało się potwierdzić resetu. Przed kolejną próbą sprawdź saldo.");
        }
        redeeming = false;
        snapshot = null;
        if (!signal.aborted) await read(true);
      });
      use.disabled = redeeming;
      controls.append(row(el("span", "", name), note(t("Saved resets", "Zapisane resety") + " · " + credits.availableCount), use));
    }
    for (const s of snapshot.sources) {
      for (const a of s.accounts) credit(a.driver, join("Codex", a.email || a.id, s.label), a.usageLimits,
        { sourceId: s.id, accountId: a.id, creditId: a.usageLimits.resetCredits?.nextCreditId }, a);
    }
    for (const p of snapshot.providers) {
      if (p.enabled) credit(p.driver, join(p.displayName, p.auth.email), p.usageLimits, { instanceId: p.instanceId }, p.auth);
    }
  }

  async function loadHistory() {
    const id = ++historyId;
    const range = usageRange(Number(period.value));
    output.replaceChildren(note(t("Reading usage…", "Odczytuję zużycie…")));
    const reads = [panel.request("server.getUsageSummary", range)];
    if (together.checked) reads.push(...others.map(h => h.read(range)));
    const results = await Promise.allSettled(reads);
    if (signal.aborted || id !== historyId) return;
    requests = results[0].value?.accessRequests ?? [];
    renderControls();
    const summaries = results.flatMap(r => r.value ? [r.value] : []);
    const partial = summaries.some(s => s.sources.some(f => ["partial", "failed"].includes(f.status)) || s.accessRequests?.length);
    const failed = results.flatMap((r, i) => r.status === "rejected" ? [i ? others[i - 1].name : t("Selected computer", "Wybrany komputer")] : []);
    output.replaceChildren(...(failed.length ? [note(join(failed.join(", "), fail))] : []),
      ...(partial ? [note(t("Some usage files were unavailable.", "Część plików zużycia była niedostępna."))] : []),
      ...(summaries.length ? [history(usageTotals(summaries, range), !!range.sinceTime)] : []));
  }
  period.onchange = together.onchange = loadHistory;

  async function loadSources(revision) {
    const { usageLimitSources } = await panel.request("getHostSettings");
    const typed = () => sources.querySelector('input[type="password"]');
    if (signal.aborted || revision !== reading || typed()?.value) return;
    async function save(id, source) {
      await panel.request("setHostSettings", { usageLimitSources: { [id]: source } });
      if (typed()) typed().value = "";
      if (!signal.aborted) await read(true);
    }
    const edit = (id, value = {}) => sources.replaceChildren(heading(t("Limit sources", "Źródła limitów")),
      sourceEditor(id, value, save, list));
    function list() {
      sources.replaceChildren(row(heading(t("Limit sources", "Źródła limitów")), button(t("Add source", "Dodaj źródło"), () => edit())));
      for (const [id, source] of Object.entries(usageLimitSources)) {
        const name = source.label || source.url;
        sources.append(row(el("div", "", name, note(join(source.kind === "http" ? "HTTP" : "CLIProxyAPI",
          !source.enabled && t("Disabled", "Wyłączone")))),
        button(t("Edit", "Edytuj"), () => edit(id, source)), button(t("Remove", "Usuń"), async () => {
          if (!window.confirm(t("Remove this source? ", "Usunąć to źródło? ") + name)) return;
          try { await save(id, null); }
          catch { feedback.textContent = t("Couldn’t remove the source.", "Nie udało się usunąć źródła."); }
        }, "danger")));
      }
    }
    list();
  }

  async function read(refresh) {
    if (signal.aborted) return;
    const id = ++reading;
    try {
      const result = await panel.request("getUsageLimits", { refresh });
      if (signal.aborted || id !== reading) return;
      snapshot = result;
      renderControls();
      if (refresh) void refreshLimits();
      await Promise.all([loadHistory(), loadSources(id)]);
    } catch {
      if (!signal.aborted && id === reading) feedback.textContent = fail;
    }
  }
  return read;
}
