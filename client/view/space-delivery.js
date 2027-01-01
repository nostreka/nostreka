// SPDX-License-Identifier: MPL-2.0
import { button, dialog, el, icon, locale, request, t } from "./ui.js";
import { deliveryData, merged, plannedStarts } from "./space-delivery-data.js";
import { taskKey } from "./task-list.js";

const review = { started: t("In review", "W toku"), ok: t("Approved", "Pozytywny"), faults: t("Issues", "Usterka"),
  skipped: t("Skipped", "Pominięty"), unavailable: t("Unavailable", "Niedostępny") };
const ci = { passed: t("Passed", "Zaliczone"), pending: t("Pending", "W toku"), failed: t("Failed", "Błąd") };
const unknown = t("No data", "Brak danych");
const train = t("Release train", "Pociąg");
const nightly = t("Public browser", "Przeglądarka publiczna");
const scheduleTitle = t("Schedule", "Rozkład");
const releasesTitle = t("Releases", "Wydania");
const full = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
const short = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
const hour = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const plural = new Intl.PluralRules(locale);
const count = n => t(n + (n === 1 ? " task" : " tasks"), n + " " + ({ one: "zadanie", few: "zadania" }[plural.select(n)] ?? "zadań"));
const noSchedule = t("No release schedule was reported for these tasks.", "Brak rozkładu wydań dla tych zadań.");
const noReleases = t("No confirmed releases for these tasks yet.", "Brak potwierdzonych wydań dla tych zadań.");
const incomplete = t("Some projects couldn’t be loaded.", "Nie udało się wczytać części projektów.");

function status(pull) {
  if (pull.reason === "published" && pull.releasedAt) return [t("Published", "Opublikowano"), "green", "closed"];
  if (pull.reason === "installed" && pull.releasedAt) return [t("Installed", "Zainstalowano"), "green", "closed"];
  if (pull.reason === "deployed" && pull.releasedAt) return [t("Deployed", "Wdrożono"), "green", "closed"];
  if (pull.reason === "superseded") return [t("Reverted", "Wycofano"), "", "stop"];
  if (pull.reason === "deployment_waiting") return [t("Published", "Opublikowano"), "green", "closed", t("Awaiting deployment", "Czeka na wdrożenie")];
  if (pull.reason === "publication_failed") return [t("Publication failed", "Błąd publikacji"), "red", "failed"];
  if (merged(pull) && pull.releasedAt) return [t("Released", "Wydano"), "green", "closed"];
  if (pull.state === "stopped") return [t("Stopped", "Wstrzymano"), "red", "pause"];
  if (pull.state === "cancelled") return [t("Cancelled", "Anulowano"), "", "stop"];
  if (pull.reason === "main_ci_failed") return [t("CI failed on main", "Błąd CI na main"), "red", "failed"];
  if (pull.reason === "deployment_slow") return [t("Delayed", "Opóźnienie"), "orange", "background"];
  if (pull.state === "merged") return [t("Merged", "Scalono"), "green", "closed", t("Awaiting release", "Czeka na wydanie")];
  if (merged(pull)) return [t("Merged", "Scalono"), "green", "closed"];
  if (pull.review === "faults") return [t("Needs changes", "Do poprawy"), "red", "failed", t("Author", "Autor")];
  if (pull.ci === "failed") return [t("CI failed", "Błąd CI"), "red", "failed"];
  if (pull.review === "started") return [t("In review", "W przeglądzie"), "purple", "preview", t("Reviewer", "Recenzent")];
  if (pull.ci === "pending") return [t("Waiting for CI", "Czeka na CI"), "orange", "background"];
  return [t("Queued", "W kolejce"), "orange", "background"];
}

function badge(pull) {
  const [label, tone, symbol] = status(pull);
  return el("span", "task-stage " + tone, icon(symbol), label);
}

function pullName(pull) {
  const parts = pull.url.replace("/-/merge_requests/", "/merge_requests/").split("/");
  return parts.at(-3) + "#" + parts.at(-1);
}

function stamp(at, date = false) {
  const value = new Date(at);
  const label = date && value.toDateString() !== new Date().toDateString() ? short.format(value) : hour.format(value);
  return Object.assign(el("time", "", label), { dateTime: value.toISOString(), title: full.format(value) });
}

function action(key, label, run, cls) {
  const control = button(label, run, cls);
  control.dataset.delivery = key;
  return control;
}

function replace(node, ...children) {
  const active = node.contains(document.activeElement) && document.activeElement.dataset.delivery;
  node.replaceChildren(...children.filter(Boolean));
  if (active) [...node.querySelectorAll("[data-delivery]")].find(b => b.dataset.delivery === active)?.focus({ preventScroll: true });
}

function heading(title, end) {
  return el("div", "delivery-heading row", el("h2", "grow", title), end);
}

function timeline(pull) {
  const rows = [[pull.at, t("Status recorded", "Zapisano stan"), pull.head?.slice(0, 8)],
    [pull.reviewedAt, t("Review", "Przegląd") + " · " + (review[pull.review] ?? unknown)],
    [pull.mergedAt, t("Merged", "Scalono")], [pull.releasedAt, t("Released", "Wydano"), pull.version]];
  return el("div", "delivery-log", ...rows.filter(([at]) => at).sort(([a], [b]) => Date.parse(a) - Date.parse(b))
    .map(([at, text, note]) => el("div", "", el("time", "", full.format(new Date(at))), el("span", "", [text, note].filter(Boolean).join(" · ")))));
}

const places = { web: "Web", browser: t("Browser", "Przeglądarka"), tet: "Tet", phone: "TestFlight",
  computer: t("Computer", "Komputer"), deployment: t("Deployment", "Wdrożenie") };
const placeName = key => Object.hasOwn(places, key) ? places[key] : key;
const reasons = {
  publication_waiting: t("Waiting for the release file on GitHub.", "Czeka na plik wydania na GitHubie."),
  release_checks: t("Waiting for checks and holds on the release branch.", "Czeka na wynik CI i wyjaśnienie blokad na gałęzi wydania."),
  dispatch_refused: t("The release workflow did not start. Check its inputs and permissions.", "Workflow wydania nie wystartował. Sprawdź jego pola i uprawnienia."),
  publication_failed: t("Check the publishing step in GitHub Actions.", "Sprawdź krok publikacji w GitHub Actions."),
  release_unavailable: t("Check the computer and GitHub account.", "Sprawdź komputer i konto GitHub."),
  release_unknown: t("Couldn’t confirm the source and file.", "Nie udało się potwierdzić źródła i pliku."),
  dispatch_unknown: t("Check GitHub Actions. Nostreka won’t start the workflow again.", "Sprawdź GitHub Actions. Nostreka nie uruchomi workflow ponownie."),
  release_revoked: t("Release tracking was turned off.", "Śledzenie wydania zostało wyłączone."),
  deployment_waiting: t("Published on GitHub. Waiting for deployment.", "Opublikowano na GitHubie. Czeka na wdrożenie."),
  superseded: t("Reverted before release.", "Wycofano przed wydaniem."),
  task_paused: t("The task is paused.", "Zadanie jest wstrzymane."),
  needs_decision: t("Waiting for your decision.", "Czeka na Twoją decyzję."),
  awaiting_answer: t("Waiting for your answer.", "Czeka na Twoją odpowiedź."),
  held_by_other_task: t("Another task is blocking this PR.", "PR czeka na inne zadanie."),
  tasks_unavailable: t("Tasks is unavailable.", "Brak połączenia z Tasks."),
  prerequisite_stopped: t("An earlier PR is on hold.", "Wcześniejszy PR jest wstrzymany."),
  prerequisite_not_live: t("Waiting for an earlier change to go live.", "Czeka na wdrożenie wcześniejszej zmiany."),
  waiting_for_prerequisite: t("Waiting for an earlier PR.", "Czeka na wcześniejszy PR."),
  prerequisite_cancelled: t("An earlier PR was cancelled.", "Wcześniejszy PR anulowano."),
  prerequisite_superseded: t("An earlier PR was reverted before release.", "Wcześniejszy PR wycofano przed wydaniem."),
  prerequisite_no_rollout: t("An earlier PR will not reach the required destination.", "Wcześniejszy PR nie trafi do wymaganego miejsca."),
  review_requested_from_author: t("The author arranges a review.", "Autor ma zlecić przegląd."),
  ci_retrying: t("Retrying checks.", "Ponowne sprawdzanie przez CI."),
  ci_overdue: t("Checks are taking longer than usual.", "CI trwa dłużej niż zwykle."),
  ci_failed: t("The author needs to fix the failed checks.", "Autor musi poprawić błędy z CI."),
  ci_not_started: t("Checks have not started.", "CI nie wystartowało."),
  ci_timed_out: t("Checks timed out.", "Minął czas na CI."),
  merge_conflict: t("The author needs to resolve a merge conflict.", "Autor musi rozwiązać konflikt scalania."),
  review_faults: t("The author needs to address the review.", "Autor musi odnieść się do uwag z przeglądu."),
  review_timed_out: t("The review timed out.", "Minął czas na przegląd."),
  wrong_base: t("Check the target branch.", "Sprawdź gałąź docelową."),
  fork_changed: t("The source repository changed.", "Zmieniło się repozytorium źródłowe."),
  fork_needs_rebase: t("The author needs to rebase the branch.", "Autor musi zaktualizować gałąź."),
  closed: t("The PR is closed.", "PR jest zamknięty."),
  missing_task: t("The linked task is missing.", "Brakuje powiązanego zadania."),
  forge_error: t("Couldn’t check the PR.", "Nie udało się sprawdzić PR-a."),
  main_ci_failed: t("Checks failed on main.", "Błąd CI na main."),
  main_ci_retrying: t("Retrying checks on main.", "Ponowne sprawdzanie main przez CI."),
  unreviewed_commit_merged: t("The merged commit has no review.", "Scalony commit nie ma przeglądu."),
  late_overlap: t("Another change to the same files got in at the same moment.", "W tej samej chwili weszła inna zmiana w tych samych plikach."),
  head_changed: t("The author needs to hand over the newest commit.", "Autor musi oddać najnowszy commit."),
  manual: t("Reviewed changes here wait for you to merge them.", "Przejrzane zmiany czekają tu na Twoje scalenie."),
  merge_queue: t("Merge it through GitHub’s queue.", "Scal przez kolejkę GitHuba."),
  merge_blocked: t("GitHub asks for something more before the merge.", "GitHub wymaga jeszcze czegoś przed scaleniem."),
  deployment_slow: t("Deployment is taking longer than usual.", "Wdrożenie trwa dłużej niż zwykle."),
};

function nextStep(pull) {
  if (merged(pull) && pull.releasedAt) return [status(pull)[0], pull.version, ...(pull.places ?? []).map(placeName)].filter(Boolean).join(" · ");
  if (Object.hasOwn(reasons, pull.reason)) return reasons[pull.reason];
  if (pull.state === "stopped" || pull.state === "cancelled") return status(pull)[0];
  if (merged(pull)) return t("Merged. No release has been confirmed.", "Scalono. Nie ma jeszcze potwierdzenia wydania.");
  if (pull.review === "faults") return t("The author needs to address the review.", "Autor musi odnieść się do uwag z przeglądu.");
  if (pull.ci === "failed") return t("Check the failed CI run in the pull request.", "Sprawdź błąd CI w pull requeście.");
  return t("Automatic merge waits for CI and approval of the same revision.", "Automatyczne scalenie czeka na CI i pozytywny przegląd tej samej wersji.");
}

function releaseName(release) {
  const repo = pullName(release.pulls[0]).split("#")[0];
  const product = { nostreka: "Nostreka AI", seszat: "Seszat", connect: "Connect" }[repo] ?? repo;
  const version = release.version && product + " " + release.version.replace(/^ai-v|^v(?=\d)/, "");
  return [version, ...release.places.map(placeName)].filter(Boolean).join(" · ") || t("Release", "Wydanie");
}

function scheduleView(schedule, starts) {
  if (!schedule) return el("p", "muted", noSchedule);
  const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", timeZone: schedule.zone });
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    timeZone: schedule.zone, timeZoneName: "shortOffset" });
  const content = el("div", "delivery-schedule", el("p", "muted", schedule.zone + " · " +
    t("Planned starts. A train only runs if there are changes.", "Planowane starty. Pociąg rusza tylko wtedy, gdy są zmiany.")));
  let day;
  for (const { at, kind } of starts) {
    if (day !== date.format(at)) {
      day = date.format(at);
      content.append(el("h3", "", day));
    }
    content.append(el("div", "delivery-slot", el("time", "", time.format(at)), kind === "train" ? train : nightly));
  }
  if (schedule.phone) content.append(el("h3", "", "TestFlight"), el("p", "muted", t("No fixed time.", "Bez stałej godziny.")));
  return content;
}

export function spaceDelivery({ openTask, browse }) {
  const prs = el("div", "delivery-prs"), releases = el("div", "delivery-releases"), summary = el("section", "delivery-summary");
  let data, names, partial, detail, signature, tab = "all";
  const category = el("select");
  category.ariaLabel = t("Filter by release target", "Filtruj według miejsca wydania");
  category.onchange = showHistory;
  const plan = el("div"), history = el("div", "delivery-track");
  releases.append(plan, heading(t("Recent releases", "Ostatnie wydania"), category), history);

  function close() {
    detail?.box.close();
    detail = undefined;
  }

  function snapshot(key) {
    if (key === "schedule") return JSON.stringify(data.schedule);
    const pulls = data.releases.find(r => r.key === key)?.pulls ?? data.pulls.filter(p => p.url === key);
    return JSON.stringify(pulls.map(({ tasks, ...pull }) => [pull, tasks.map(task =>
      [taskKey(task), task.uid, task.title, names.get(task.project)])]));
  }

  function show(title, content, key) {
    close();
    const box = dialog(title, content);
    box.classList.add("task-details", "delivery-detail");
    detail = { box, key, snapshot: snapshot(key) };
    box.addEventListener("close", () => { if (detail?.box === box) detail = undefined; });
  }

  function taskLink(task) {
    return action(taskKey(task), el("span", "grow", el("small", "", (names.get(task.project) ?? "") + "#" + task.ref), task.title),
      () => { close(); return openTask(task); }, "delivery-link");
  }

  function openPull(pull) {
    const title = pullName(pull);
    const external = button(t("Open PR", "Otwórz PR"), () => request("openLink", { url: pull.url }), "secondary", "open");
    external.title = pull.url;
    const body = el("div", "stack", el("div", "row wrap", badge(pull), el("span", "grow"), external),
      ...pull.tasks.map(taskLink),
      el("div", "delivery-facts", el("div", "", t("Review", "Przegląd"), el("strong", "", review[pull.review] ?? unknown)),
        el("div", "", "CI", el("strong", "", ci[pull.ci] ?? unknown))),
      el("div", "task-next", el("h3", "", t("What’s next", "Co dalej")), el("p", "passage", nextStep(pull))),
      pull.reviewText && el("p", "passage", pull.reviewText),
      el("h3", "", t("Timeline", "Przebieg")), timeline(pull));
    show(title, body, pull.url);
  }

  function showPulls() {
    const tabs = el("div", "space-tabs");
    tabs.role = "group";
    tabs.ariaLabel = t("Pull requests", "Pull requesty");
    const groups = [["all", t("All", "Wszystkie"), data.pulls],
      ["pending", t("In progress", "W toku"), data.pulls.filter(p => !merged(p) && p.state !== "cancelled")],
      ["merged", t("Merged", "Scalone"), data.pulls.filter(merged)]];
    for (const [key, label, items] of groups) {
      const choice = action(key, label, () => { tab = key; showPulls(); });
      choice.append(el("small", "", items.length));
      choice.ariaPressed = String(tab === key);
      tabs.append(choice);
    }
    const items = groups.find(([key]) => key === tab)[2];
    const rows = items.map(pull => {
      const row = action(pull.url, el("span", "delivery-name", el("small", "", pullName(pull)), pull.tasks[0].title),
        () => openPull(pull), "delivery-fields delivery-pull");
      const who = status(pull)[3];
      row.append(el("span", "delivery-verdict " + (pull.review ?? ""), review[pull.review] ?? "—"),
        el("span", "delivery-ci", ci[pull.ci] ?? "—"), el("span", "delivery-next", badge(pull), who && el("small", "", who)));
      row.title = pull.url;
      return row;
    });
    replace(prs, el("h2", "", t("Review and merge", "Przeglądy i scalanie")), partial && el("p", "muted", incomplete), tabs,
      items.length && el("div", "delivery-fields delivery-head", ...["Pull request", t("Review", "Przegląd"), "CI", t("What’s next", "Co dalej")].map(s => el("span", "", s))),
      ...rows, el("p", "muted delivery-note", items.length ?
        t("Select a PR to see its review, checks and timeline.",
          "Wybierz PR, żeby zobaczyć wynik przeglądu, CI i przebieg scalania.") :
        t("No matching pull requests on these tasks.", "Brak pasujących PR-ów przy tych zadaniach.")));
  }

  function openSchedule() {
    show(t("Schedule for the next 24 hours", "Rozkład na najbliższą dobę"), scheduleView(data.schedule, plannedStarts(data.schedule, Date.now())), "schedule");
  }

  function openRelease(release) {
    const body = el("div", "stack", el("div", "row wrap", badge(release.pulls[0]), el("small", "", full.format(new Date(release.releasedAt)))),
      el("h3", "", count(release.tasks.size)), ...[...release.tasks.values()].map(taskLink),
      el("h3", "", t("Pull requests", "Pull requesty")), ...release.pulls.map(pull =>
        action(pull.url, pullName(pull), () => openPull(pull), "delivery-link accent")));
    show(releaseName(release), body, release.key);
  }

  function releaseRow(release, compact) {
    const time = stamp(release.releasedAt, true);
    if (!compact && new Date(release.releasedAt).toDateString() !== new Date().toDateString())
      time.append(el("small", "", hour.format(new Date(release.releasedAt))));
    const row = action(release.key, time, () => openRelease(release),
      (compact ? "delivery-mini" : "delivery-rail") + " released");
    row.append(el("i"), el("span", "grow", releaseName(release),
      !compact && el("small", "", release.tasks.values().next().value.title)),
      el("span", "delivery-tail", count(release.tasks.size), !compact && icon("back")));
    return row;
  }

  function showHistory() {
    const rows = data.releases.filter(r => !category.value || r.places.includes(category.value));
    replace(history, ...rows.map(r => releaseRow(r, false)), !rows.length && el("p", "muted", noReleases),
      partial && el("p", "muted", incomplete));
  }

  function showReleases() {
    const now = Date.now(), starts = plannedStarts(data.schedule, now);
    const next = starts[0];
    const title = next?.kind === "train" ? t("Next train", "Następny pociąg") : nightly;
    const wait = slot => {
      const minutes = Math.ceil((slot.at - now) / 60_000);
      return t(`in ${minutes} min`, `za ${minutes} min`);
    };
    const scheduleLink = label => {
      const link = action("schedule", label, openSchedule, "delivery-more accent");
      link.append(icon("back"));
      return link;
    };
    const planned = next && action("next", stamp(next.at), openSchedule, "delivery-rail soon");
    if (planned) planned.append(el("i"), el("span", "grow", title, el("small", "", t("Planned start", "Planowany start") + " · " + full.format(new Date(next.at)))),
      el("span", "delivery-tail", wait(next), icon("back")));
    const later = starts.slice(1, 4);
    const further = later.length && action("later", icon("background"), openSchedule, "delivery-later");
    if (further) for (const slot of later) further.append(el("span", "", stamp(slot.at), " ", slot.kind === "train" ? train : nightly));
    replace(plan, heading(scheduleTitle, data.schedule && scheduleLink(t("Full schedule", "Pełny rozkład"))),
      planned || el("p", "muted", data.schedule?.phone ? t("TestFlight has no fixed start time.", "TestFlight nie ma stałej godziny startu.") : noSchedule), further);
    const targets = [...new Set(data.releases.flatMap(r => r.places))].sort();
    if (category.dataset.targets !== JSON.stringify(targets)) {
      const chosen = category.value;
      category.dataset.targets = JSON.stringify(targets);
      category.replaceChildren(new Option(t("All", "Wszystkie"), ""), ...targets.map(target => new Option(placeName(target), target)));
      category.value = targets.includes(chosen) ? chosen : "";
      category.hidden = !targets.length;
    }
    showHistory();
    const stopped = data.pulls.find(p => (p.state === "stopped" || p.reason === "deployment_slow" || p.reason === "main_ci_failed") && !p.releasedAt);
    const hold = stopped && action(stopped.url, stamp(stopped.at, true), () => openPull(stopped), "delivery-mini held");
    if (hold) hold.append(el("i"), el("span", "grow", pullName(stopped)), el("span", "delivery-tail", status(stopped)[0]));
    const nextTrain = starts.find(slot => slot.kind === "train");
    const upcoming = nextTrain && action("next", stamp(nextTrain.at), openSchedule, "delivery-mini soon");
    if (upcoming) upcoming.append(el("i"), el("span", "grow", t("Next train", "Następny pociąg")), el("span", "delivery-tail", wait(nextTrain)));
    const recent = data.releases.slice(0, 3).map(r => releaseRow(r, true));
    const all = action("releases", releasesTitle, () => browse("releases"), "delivery-title");
    const highlights = [recent[0], upcoming, hold, ...recent.slice(1)].filter(Boolean).slice(0, 3);
    replace(summary, heading(all, data.schedule && scheduleLink(scheduleTitle)), ...highlights,
      !highlights.length && el("p", "muted", noReleases), partial && el("small", "", incomplete));
  }

  function update(tasks, projects, missing) {
    const linked = tasks.filter(task => task.delivery);
    // Refresh the countdown by the minute without disturbing focus on unrelated Space updates.
    const next = JSON.stringify([linked, projects.map(({ id, name }) => [id, name]), missing, Math.floor(Date.now() / 60_000)]);
    if (signature === next) return;
    signature = next;
    data = deliveryData(linked);
    names = new Map(projects.map(project => [project.id, project.name]));
    partial = missing;
    if (detail && detail.snapshot !== snapshot(detail.key)) close();
    showPulls();
    showReleases();
  }

  function reset() {
    close();
    signature = undefined;
    tab = "all";
    category.value = "";
    update([], [], false);
  }
  reset();
  return { prs, releases, summary, update, reset, get count() { return data.pulls.length; } };
}
