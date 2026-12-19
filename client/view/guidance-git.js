// SPDX-License-Identifier: MPL-2.0
import { button, date, el, field, request, t } from "./ui.js";
import { repositoryAddress } from "./guidance-data.js";

const local = t("This computer only", "Tylko ten komputer");
const sync = t("All my computers", "Wszystkie moje komputery");
const detach = t("Detach", "Odłącz");
const attach = t("Attach Git repository", "Podłącz repozytorium Git");
const hostLabel = t("Source computer", "Komputer źródłowy");
const short = sha => sha?.slice(0, 8);
const errorText = message => message.replace(/\b([a-z][\w+.-]*:\/\/)[^\s/]+@/gi, "$1");

export function repository(row) {
  const { repoUrl, branch, subpath, commitSha } = row;
  const { href, text } = repositoryAddress(repoUrl);
  const link = href ? Object.assign(el("a", "accent", text), { href, target: "_blank", rel: "noopener noreferrer" }) :
    el("code", "", text);
  const host = row.sourceHostName || row.hostName || row.sourceHostEnvironmentId || row.hostEnvironmentId;
  return el("div", "guidance-repo", link,
    el("small", "", [host, branch, subpath, short(commitSha)].filter(Boolean).join(" · ")));
}

function confirmAction(controls, question, label, action, destructive = false) {
  controls.hidden = true;
  const cancel = button(t("Cancel", "Anuluj"), dismiss, "secondary");
  function dismiss() {
    prompt.remove();
    controls.hidden = false;
    controls.querySelector("button")?.focus();
  }
  const prompt = el("div", "stack", el("strong", "", question),
    el("div", "row wrap end", cancel, button(label, () => {
      dismiss();
      return action();
    }, destructive ? "danger" : "primary")));
  controls.after(prompt);
  cancel.focus();
}

function sourceError(source) {
  const { lastError, lastErrorSha, lastErrorFile } = source;
  if (!lastError) return;
  const failure = [short(lastErrorSha), lastErrorFile].filter(Boolean).join(" · ");
  return Object.assign(el("div", "warning", failure && el("strong", "", failure), el("p", "", errorText(lastError)),
    el("p", "", t("The last good version is still active. Fix the source and refresh.",
      "Nadal działa ostatnia poprawna wersja. Popraw źródło i odśwież."))), { ariaLive: "assertive" });
}

export function gitSources(state, spaceId) {
  const { guidance: session, environmentId, guidanceAccess } = state;
  const panel = el("details", "guidance-preview guidance-git", el("summary", "", t("Advanced", "Zaawansowane")));
  const body = el("fieldset", "stack");
  const status = Object.assign(el("p", "muted"), { role: "status" });
  panel.append(el("h3", "", t("Git sources", "Źródła Git")), status, body);
  const call = (method, params) => request(method, { environmentId, spaceId, ...params });
  const fleet = (method, params) => request(method, { spaceId, revision: session.snapshot().data.revision, ...params });
  const { hostEnvironmentId, hostName } = session.snapshot().data;
  const home = { environmentId: hostEnvironmentId, label: hostName || hostEnvironmentId };
  let hosts, grants;

  async function load() {
    const { data, offline } = session.snapshot();
    status.textContent = t("Loading…", "Wczytywanie…");
    const [sources, options] = offline ? [data.gitSources, {}] : await Promise.all([
      call("listGitSources"), guidanceAccess?.sharing ? fleet("guidanceOptions").catch(error => {
        if (error.status !== 503) throw error;
        return {};
      }) : {},
    ]);
    hosts = [home, ...(options.syncHosts ?? []).filter(host => host.gitSources && host.environmentId !== hostEnvironmentId)];
    grants = options.importGrants ?? [];
    body.replaceChildren(...sources.map(source => sourceRow(source, offline)));
    if (!offline) {
      // Failed attaches and sync upgrades can leave a grant without a synced source.
      for (const grant of grants) {
        if (sources.some(row => row.sourceId === grant.sourceId && row.scope === "sync")) continue;
        body.append(el("section", "stack guidance-source", el("small", "", grant.label, " · ", grant.sourceId),
          button(t("Revoke import access…", "Cofnij dostęp do importu…"), () => run(async () => {
            if (await fleet("revokeImportGuidance", { id: grant.id })) await load();
          }), "accent")));
      }
      body.append(attachForm());
    }
    status.textContent = "";
  }

  async function run(action) {
    body.disabled = true;
    status.className = "muted";
    status.textContent = "";
    try {
      await action();
    } catch (error) {
      if (error.name === "AbortError") return;
      status.className = "warning";
      status.textContent = errorText(error.message);
      status.scrollIntoView({ block: "nearest" });
    } finally { body.disabled = false; }
  }

  panel.ontoggle = () => {
    if (panel.open && !body.disabled) run(async () => {
      await load();
      panel.scrollIntoView({ block: "start" });
    });
  };

  async function mutate(method, params, host) {
    const { sourceId, repoUrl, scope } = params;
    const grant = grants.find(row => row.sourceId === sourceId && row.environmentId === params.hostEnvironmentId);
    const importing = scope === "sync" && host !== home;
    const revoking = grant && (scope === "local" || method === "detachGitSource");
    if (importing) {
      const { device, environmentId } = host;
      if (!await fleet("importGuidance", { target: { device, environmentId }, sourceId,
        repoUrl: repositoryAddress(repoUrl).text })) return;
    } else if (revoking) {
      if (!await fleet("revokeImportGuidance", { id: grant.id })) return;
    }
    status.textContent = t("Updating…", "Aktualizowanie…");
    let result;
    try {
      result = await call(method, params);
    } catch (error) {
      if (error.name === "AbortError") throw error;
      if (method === "refreshGitSource") {
        await load();
        const alert = body.querySelector("[data-source='" + sourceId + "'] .warning");
        if (alert) return alert.scrollIntoView({ block: "nearest" });
      }
      if (importing || revoking) await load();
      throw error;
    }
    await session.refresh();
    await load();
    status.textContent = result.deferred ? t("Waiting for the home computer.", "Oczekiwanie na komputer domowy.") :
      t("Updated.", "Zaktualizowano.");
    status.scrollIntoView({ block: "nearest" });
  }

  function publish(controls, host, method, params) {
    const action = () => run(() => mutate(method, params, host));
    // Fleet prompts only for a new grant. An existing grant still needs owner confirmation here.
    if (host !== home && !grants.some(row => row.sourceId === params.sourceId)) return action();
    const question = el("span", "", t("Sync Rules and Skills from this repository to all your computers?",
      "Synchronizować Zasady i Umiejętności z tego repozytorium na wszystkich komputerach?"),
    el("small", "", host.label, " · ", repositoryAddress(params.repoUrl).text));
    confirmAction(controls, question, t("Sync", "Synchronizuj"), action);
  }

  function sourceRow(source, offline) {
    const { sourceId, hostEnvironmentId, scope, entryCount, lastFetchedAt, repoUrl } = source;
    const host = hosts.find(host => host.environmentId === hostEnvironmentId);
    const synced = scope === "sync";
    const row = el("section", "stack guidance-source", repository(source),
      el("small", "", synced ? sync : local, " · ", t("Entries", "Liczba wpisów"), " ", entryCount,
        lastFetchedAt && el("small", "", t("Last fetched", "Ostatnio pobrano"), " ", date(lastFetchedAt))),
      sourceError(source));
    row.dataset.source = sourceId;
    if (offline) return row;
    const params = { sourceId, hostEnvironmentId };
    const controls = el("div", "row wrap",
      button(t("Refresh now", "Odśwież teraz"), () => run(() => mutate("refreshGitSource", params)), "accent", "refresh"));
    row.append(controls);
    if (synced && !host) {
      row.append(el("small", "", t("Connect the source computer and manage sync or detachment in the desktop app.",
        "Połącz komputer źródłowy, aby zmienić synchronizację lub odłączyć źródło w aplikacji komputerowej.")));
      return row;
    }
    if (synced) controls.append(button(local, () => run(() =>
      mutate("updateGitSourceScope", { ...params, scope: "local" })), "accent"));
    else if (host && !session.target.standalone) controls.append(button(sync, () =>
      publish(controls, host, "updateGitSourceScope", { ...params, repoUrl, scope: "sync" }), "accent"));
    controls.append(button(detach, () => confirmAction(controls,
      t("Detach this source and remove its entries?", "Odłączyć źródło i usunąć jego wpisy?"),
      detach, () => run(() => mutate("detachGitSource", params)), true), "danger"));
    return row;
  }

  function attachForm() {
    const url = field(t("Repository URL", "Adres repozytorium"));
    const warning = Object.assign(el("small", "warning"), { ariaLive: "polite" });
    const branch = field(t("Branch", "Gałąź"), false, "main");
    const subpath = field(t("Subpath (optional)", "Podkatalog (opcjonalnie)"));
    const select = el("select", "", ...hosts.map(host => el("option", "", host.label)));
    const scope = el("select", "", el("option", "", local), el("option", "", sync));
    const submit = button(attach, () => {
      const host = hosts[select.selectedIndex];
      const params = { repoUrl: url.value.trim(), branch: branch.value.trim() || "main", subpath: subpath.value.trim(),
        scope: scope.selectedIndex ? "sync" : "local", hostEnvironmentId: host.environmentId };
      if (!scope.selectedIndex) return run(() => mutate("attachGitSource", params));
      if (host !== home) params.sourceId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
        byte => byte.toString(16).padStart(2, "0")).join("");
      return publish(form, host, "attachGitSource", params);
    }, "primary");
    submit.disabled = true;
    url.oninput = () => {
      const { invalidCredentials } = repositoryAddress(url.value.trim());
      if (invalidCredentials) url.value = "";
      warning.textContent = invalidCredentials ? t("Enter a URL without credentials. Use the source computer’s Git credentials.",
        "Podaj adres bez danych logowania. Użyj danych Git zapisanych na komputerze źródłowym.") : "";
      submit.disabled = !url.value.trim();
    };
    const form = el("section", "stack guidance-source", el("h3", "", attach),
      ...[url, branch, subpath].map(input => {
        input.placeholder = "";
        return el("label", "stack", input.ariaLabel, input, input === url && warning);
      }),
      hosts.length > 1 ? el("label", "stack", hostLabel, select) : el("small", "", hostLabel, " · ", home.label),
      !session.target.standalone && el("label", "stack", t("Scope", "Zasięg"), scope),
      el("div", "row end", submit));
    return form;
  }
  return panel;
}
