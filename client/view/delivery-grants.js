// SPDX-License-Identifier: MPL-2.0
// The repositories where Nostreka may act on pull requests for the person, and what exactly it may do in each.
import { button, el, field, request, t, tool } from "./ui.js";

const actions = {
  merge: [t("Merge reviewed changes", "Scalaj przejrzane zmiany"), t("After a good review and passing checks.", "Po dobrym przeglądzie i zaliczonych testach.")],
  update: [t("Update the branch", "Odświeżaj gałąź PR-a"), t("When the base branch has changed the same files.", "Gdy gałąź docelowa zmieniła te same pliki.")],
  retry: [t("Retry failed checks", "Ponawiaj nieudane testy"), t("Once for each version of a change.", "Raz dla każdej wersji zmiany.")],
  timetable: [t("Start releases on schedule", "Uruchamiaj wydania według harmonogramu"), t("At the hours set on that computer. Turn it off to pause new releases.", "O godzinach ustawionych na tym komputerze. Wyłączenie wstrzymuje nowe wydania.")],
};
const nameOf = repository => repository.replace(/^github\.com\//, "").replace(/\/\*$/, t(" (all)", " (wszystkie)"));

function toggle(action, on, change) {
  const input = el("input");
  input.type = "checkbox";
  input.role = "switch";
  input.checked = on;
  input.onchange = () => change(input);
  const [label, hint] = actions[action];
  return el("label", "role-switch", el("span", "", label, el("small", "", hint)), input);
}

function pick(label, options, value) {
  const select = el("select");
  select.replaceChildren(...options.map(([key, name]) => new Option(name, key)));
  if (value !== undefined) select.value = value;
  return [select, el("label", "grant-field", el("span", "", label), select)];
}

// One named text input of a workflow. GitHub keeps these readable in the run, so they are no place for a secret.
function inputRow(name = "", value = "") {
  const fields = [field(t("Name", "Nazwa"), false, name), field(t("Value", "Wartość"), false, value)];
  const row = el("div", "row", ...fields, tool(t("Remove this input", "Usuń to pole"), "close", () => row.remove()));
  row.read = () => [fields[0].value.trim(), fields[1].value];
  return row;
}

// `ask` reads the consents of one Space and changes them.
export function deliveryGrants(ask = change => request("delivery", change)) {
  let state, form, setup, version = 0;
  const list = el("div", "");
  const status = el("p", "warning");
  status.role = "alert";
  const add = button(t("Add a repository", "Dodaj repozytorium"), () => openForm(), "accent", "add");
  const node = el("section", "delivery-grants", el("strong", "", t("Act on pull requests for me", "Działaj na PR-ach za mnie")),
    el("small", "", t("Only in these repositories, and only on pull requests handed over after you allow it.",
      "Tylko w tych repozytoriach i tylko na PR-ach oddanych po Twojej zgodzie.")), list, add, status);
  node.hidden = true;

  async function send(change) {
    const mine = ++version;
    status.textContent = "";
    try {
      const next = await ask(change);
      if (mine === version) state = next;
    } catch (error) {
      // The home may have taken a change whose answer got lost, so show what it says now.
      const now = await ask({}).catch(() => state);
      if (mine === version) {
        state = now;
        status.textContent = t("Couldn’t confirm the change. This is how it is now.", "Nie udało się potwierdzić zmiany. Tak jest teraz.");
      }
    }
    draw();
  }

  function card(grant) {
    const name = nameOf(grant.repository);
    // A consent stays in reach to take back, also when its computer is away or can no longer do it.
    const shown = Object.keys(actions).filter(key => grant.supported.includes(key) || grant.actions.includes(key));
    const problem = !grant.ready ? t(`${grant.host} is offline, so nothing happens until it is back.`, `${grant.host} jest offline, więc do jego powrotu nic się nie dzieje.`) :
      !grant.supported.length && t(`Update Nostreka AI on ${grant.host}. Until then this stays with you.`, `Zaktualizuj Nostreka AI na ${grant.host}. Do tego czasu robisz to ręcznie.`);
    const remove = button(t("Remove", "Usuń"), () => send({ remove: grant.id }));
    remove.ariaLabel = t("Remove", "Usuń") + " · " + name + " · " + grant.base;
    const group = el("div", "grant", el("div", "row", el("div", "grow", el("strong", "", name), el("small", "", `${grant.base} · ${grant.host} · @${grant.account}`)), remove),
      ...shown.map(key => {
        const row = toggle(key, grant.actions.includes(key), input => void send({ change: { id: grant.id, action: key, on: input.checked } }));
        row.lastChild.dataset.grant = grant.id + key;
        // Off can always be chosen. On needs a computer that can do it.
        row.lastChild.disabled = !grant.actions.includes(key) && !grant.ready;
        return row;
      }), problem && el("p", "muted", problem));
    const published = publication(grant);
    if (published) group.append(published);
    group.role = "group";
    group.ariaLabel = name + " · " + grant.base;
    return group;
  }

  // How Nostreka knows that a merged change is out. It can be taken back while the computer is away.
  function publication(grant) {
    const saved = grant.publication, can = grant.canPublish === true;
    if (setup?.id === grant.id) return setup.node;
    if (!saved && !can) return;
    const edit = button(saved ? t("Change", "Zmień") : t("Track the release", "Śledź wydanie"), () => openSetup(grant), "accent");
    edit.dataset.grant = grant.id + "publication";
    edit.disabled = !can || !grant.ready;
    if (!saved) return el("div", "grant-release", edit);
    edit.ariaLabel = t("Change how the release is tracked", "Zmień śledzenie wydania");
    const remove = button(t("Remove", "Usuń"), () => send({ publication: { id: grant.id, remove: true } }));
    remove.ariaLabel = t("Stop tracking the release", "Przestań śledzić wydanie");
    remove.dataset.grant = grant.id + "publication";
    return el("div", "grant-release row", el("div", "grow", el("span", "", t("Release: ", "Wydanie: ") + saved.name),
      el("small", "", [saved.job + " / " + saved.step, saved.asset, saved.environment].filter(Boolean).join(" · ")),
      el("small", "", saved.inputs ? t("Nostreka starts it after a merge.", "Nostreka uruchamia je po scaleniu.") : t("Nostreka only watches it.", "Nostreka tylko je obserwuje."))), edit, remove);
  }

  const focusOn = key => ([...list.querySelectorAll("input, button")].find(node => node.dataset.grant === key && !node.disabled) ?? add).focus({ preventScroll: true });

  // The person points at a run that already published, so nobody has to describe the workflow.
  async function openSetup(grant) {
    const { id, publication: saved } = grant;
    const blank = [["", t("Choose…", "Wybierz…")]];
    const hint = el("p", "muted", t("Checking…", "Sprawdzam…"));
    hint.role = "status";
    const body = el("div", "");
    body.hidden = true;
    const save = button(t("Save", "Zapisz"), async () => {
      await send({ publication: read() });
      if (setup !== mine || status.textContent) return;
      close();
    }, "primary");
    save.disabled = true;
    const close = () => {
      setup = undefined;
      draw();
      focusOn(id + "publication");
    };
    const node = el("div", "grant-release", el("strong", "", t("Track the release", "Śledź wydanie")),
      el("small", "", t("Pick an earlier run that published correctly. Nostreka will look for the same step and file after each merge.",
        "Wskaż wcześniejsze uruchomienie, które poprawnie opublikowało wydanie. Po każdym scaleniu Nostreka poszuka tego samego kroku i pliku.")),
      body, hint, el("div", "row end", button(t("Cancel", "Anuluj"), close), save));
    const mine = setup = { id, node };
    let read;
    draw();
    node.tabIndex = -1;
    node.focus({ preventScroll: true });

    let found;
    try { found = await ask({ examples: id }); } catch { /* Said below. */ }
    if (setup !== mine) return;
    hint.textContent = !found ? t("Couldn’t read the earlier runs. Close this and try again.", "Nie udało się odczytać wcześniejszych uruchomień. Zamknij to i spróbuj ponownie.") :
      found.runs.length ? "" : t("There is no earlier run to choose from yet.", "Nie ma jeszcze uruchomienia do wyboru.");
    if (!found?.runs.length) return;

    const [run, runField] = pick(t("Earlier run", "Wcześniejsze uruchomienie"),
      [...blank, ...found.runs.map(row => [row.runId, `${row.name} · ${row.sha.slice(0, 7)} · ${row.runId}`])]);
    const [step, stepField] = pick(t("Step that publishes", "Krok, który publikuje"), blank);
    const [asset, assetField] = pick(t("Published file", "Opublikowany plik"), blank);
    const environments = [...new Set([...found.environments, ...saved?.environment ? [saved.environment] : []])];
    const [environment, environmentField] = pick(t("Also check a deployment to", "Sprawdzaj też wdrożenie do"),
      [["", t("Don’t check", "Nie sprawdzaj")], ...environments.map(name => [name, name])], saved?.environment ?? "");
    environmentField.hidden = !environments.length;
    const inputs = el("div", "", ...Object.entries(saved?.inputs ?? {}).map(pair => inputRow(...pair)));
    const more = button(t("Add an input", "Dodaj pole"), () => {
      const row = inputRow();
      inputs.append(row);
      row.firstChild.focus();
    }, "accent", "add");
    const start = el("div", "grant-inputs", el("p", "muted", t(`It always runs on ${grant.base}.`, `Zawsze na gałęzi ${grant.base}.`)),
      el("small", "", t("Inputs of the workflow, if it needs any. Don’t put secrets here.", "Pola workflow, jeśli ich potrzebuje. Nie wpisuj tu sekretów.")), inputs, more);
    const dispatch = el("input");
    dispatch.type = "checkbox";
    dispatch.role = "switch";
    dispatch.checked = !!saved?.inputs;
    dispatch.onchange = () => { start.hidden = !dispatch.checked; };
    start.hidden = !dispatch.checked;

    const chosen = () => found.runs.find(row => String(row.runId) === run.value);
    const ready = () => { save.disabled = !step.value || !asset.value; };
    const fill = (select, rows, value) => {
      select.replaceChildren(...[...blank, ...rows].map(([key, name]) => new Option(name, key)));
      select.value = value;
    };
    const files = () => {
      const row = chosen()?.steps[step.value];
      const assets = row?.assets ?? (row ? chosen().assets : []);
      fill(asset, assets.map(name => [name, name]), assets.includes(saved?.asset) ? saved.asset : assets.length === 1 ? assets[0] : "");
      assetField.hidden = !row;
      ready();
    };
    const show = () => {
      const { steps = [], assets = [] } = chosen() ?? {};
      const before = steps.findIndex(row => row.job === saved?.job && row.step === saved.step);
      fill(step, steps.map((row, i) => [i, row.job + " / " + row.step]), before < 0 ? "" : String(before));
      stepField.hidden = !chosen();
      hint.textContent = chosen() && !(steps.length && assets.length) ? t("This run published no file. Choose another one.", "To uruchomienie nie opublikowało pliku. Wybierz inne.") : "";
      files();
    };
    run.onchange = show;
    step.onchange = files;
    asset.onchange = ready;
    read = () => ({ id, runId: chosen().runId, job: chosen().steps[step.value].job, step: chosen().steps[step.value].step, asset: asset.value,
      ...environment.value && { environment: environment.value },
      // Their presence, even without any, is what allows starting the workflow.
      ...dispatch.checked && { inputs: Object.fromEntries([...inputs.children].map(row => row.read()).filter(([name]) => name)) } });
    run.value = found.runs.some(row => row.runId === saved?.runId) ? String(saved.runId) : "";
    show();
    body.replaceChildren(runField, stepField, assetField, environmentField,
      el("label", "role-switch", el("span", "", t("Start this workflow after each merge", "Uruchamiaj ten workflow po każdym scaleniu"),
        el("small", "", t("Leave it off if it starts by itself.", "Zostaw wyłączone, jeśli rusza sam."))), dispatch), start);
    body.hidden = false;
    if (document.activeElement === node) run.focus({ preventScroll: true });
  }

  function closeForm() {
    form?.remove();
    form = undefined;
    add.hidden = !state?.hosts.length;
  }

  // Each choice narrows the next one, and nothing is allowed before the person has seen the account.
  function openForm() {
    if (form) return;
    add.hidden = true;
    const wanted = new Set(["merge"]);
    let target, step = 0;
    const [host, hostField] = pick(t("Computer", "Komputer"), state.hosts.map(row => [row.environmentId, row.name]));
    hostField.hidden = state.hosts.length < 2;
    const [repository, repositoryField] = pick(t("Repository", "Repozytorium"), []);
    const [base, baseField] = pick(t("Into the branch", "Do gałęzi"), []);
    const details = el("div", "");
    const hint = el("p", "muted");
    hint.role = "status";
    const save = button(t("Allow", "Zezwól"), async () => {
      const mine = form;
      await send({ add: { environmentId: host.value, repository: target.repository, base: base.value, accountId: target.accountId, actions: [...wanted] } });
      if (form !== mine) return;
      // The account may be another one by now, so the person sees it before they try again.
      if (status.textContent) return chosen();
      closeForm();
      add.focus();
    }, "primary");
    const selectedHost = () => state.hosts.find(row => row.environmentId === host.value);
    const ready = () => { save.disabled = !target || !base.value || (!wanted.size && (target.tool || !selectedHost()?.canPublish)); };
    async function look(fields, use, missing) {
      const mine = ++step;
      target = undefined;
      details.replaceChildren();
      baseField.hidden = true;
      hint.textContent = t("Checking…", "Sprawdzam…");
      ready();
      let found;
      try { found = await ask({ look: { environmentId: host.value, ...fields } }); } catch { /* Said below. */ }
      if (mine !== step || !form) return;
      hint.textContent = found ? "" : missing;
      if (found) await use(found);
      ready();
    }
    const chosen = () => look({ repository: repository.value }, found => {
      target = found;
      base.replaceChildren(...found.branches.map(name => new Option(name, name)));
      if (found.base) base.value = found.base;
      baseField.hidden = false;
      // The computer's own tool can do more than its GitHub account, and says so itself.
      const can = found.tool ? found.actions : selectedHost()?.actions ?? [];
      for (const key of wanted) if (!can.includes(key)) wanted.delete(key);
      details.replaceChildren(el("p", "muted", found.tool ?
        t(`The delivery tool on this computer will act as @${found.account}.`, `Narzędzie wydań na tym komputerze będzie działać jako @${found.account}.`) :
        t(`Nostreka will act as @${found.account} on GitHub.`, `Nostreka będzie działać na GitHubie jako @${found.account}.`)),
        ...Object.keys(actions).filter(key => can.includes(key)).map(key => toggle(key, wanted.has(key), input => {
          if (input.checked) wanted.add(key);
          else wanted.delete(key);
          ready();
        })), !found.tool && selectedHost()?.canPublish && el("small", "", t("To only watch releases, leave everything off and set up tracking next.",
          "By tylko obserwować wydania, wyłącz wszystkie opcje i ustaw śledzenie po dodaniu repozytorium.")));
    }, t("Couldn’t read this repository. Check that GitHub is signed in on that computer.", "Nie udało się odczytać repozytorium. Sprawdź, czy na tym komputerze jest zalogowany GitHub."));
    const computer = () => {
      repositoryField.hidden = true;
      return look({}, async ({ repositories }) => {
        repository.replaceChildren(...repositories.map(name => new Option(nameOf(name), name)));
        repositoryField.hidden = !repositories.length;
        if (repositories.length) await chosen();
        else hint.textContent = t("There is no GitHub repository on this computer.", "Na tym komputerze nie ma repozytorium z GitHuba.");
      }, t("Couldn’t reach this computer.", "Brak połączenia z tym komputerem."));
    };
    host.onchange = () => void computer();
    repository.onchange = () => void chosen();
    form = el("div", "grant", hostField, repositoryField, baseField, details, hint,
      el("div", "row end", button(t("Cancel", "Anuluj"), () => { closeForm(); add.focus(); }), save));
    list.after(form);
    (state.hosts.length < 2 ? repository : host).focus();
    void computer();
  }

  function draw() {
    node.hidden = !state || (!state.grants.length && !state.hosts.length);
    if (!state) return;
    if (setup && !state.grants.some(grant => grant.id === setup.id)) setup = undefined;
    const focused = list.contains(document.activeElement) && document.activeElement;
    list.replaceChildren(...state.grants.map(card));
    // An open setup stays the same node, with what the person has typed.
    if (focused && setup?.node.contains(focused)) focused.focus({ preventScroll: true });
    else if (focused) focusOn(focused.dataset.grant ?? "");
    if (!form) add.hidden = !state.hosts.length;
  }

  return { node,
    async load() {
      const mine = ++version;
      let next;
      // A home from before this setting refuses the request, and everything stays manual.
      try { next = await ask({}); } catch (error) { if (![400, 403, 404].includes(error.status)) return; }
      if (mine !== version) return;
      state = next;
      draw();
    },
    reset() {
      version++;
      state = setup = undefined;
      status.textContent = "";
      closeForm();
      draw();
    } };
}
