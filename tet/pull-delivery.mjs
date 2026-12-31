// SPDX-License-Identifier: MPL-2.0
// Merges what was reviewed, where the person agreed to it (tet/delivery-grants.mjs). No model runs here. Every step reads
// the pull request afresh on the chosen computer, and whatever cannot be read or confirmed is a no.
import { randomUUID } from "node:crypto";
import { fail } from "../shared/seszat.mjs";
import { polish, pullLink } from "./pull-reviews.mjs";

const minute = 60_000, hour = 60 * minute;
const failing = checks => checks.some(check => ["failure", "cancelled"].includes(check.status));
const running = checks => checks.some(check => check.status === "pending" || check.placeholder);
const ciOf = checks => running(checks) ? "pending" : failing(checks) ? "failed" : checks.length ? "passed" : undefined;

// What the person reads on the task. `accept` hands the merge to them, `working` says that the author is back at it.
const words = {
  release_checks: ["Waiting for checks and any holds on the release commit.", "Czekam na wynik CI i wyjaśnienie blokad na gałęzi wydania."],
  dispatch_refused: ["The workflow did not start. Check its inputs and GitHub permissions.", "Workflow nie wystartował. Sprawdź jego pola i uprawnienia na GitHubie."],
  publication_waiting: ["Merged. Waiting for the selected GitHub release file.", "Scalone. Czekam na wybrany plik wydania na GitHubie."],
  publication_failed: ["Publication failed. Check the publishing step in GitHub Actions.", "Publikacja nie powiodła się. Sprawdź krok publikacji w GitHub Actions."],
  release_unavailable: ["Can’t read releases. Check the computer and GitHub account.", "Nie mogę odczytać wydań. Sprawdź komputer i konto GitHub."],
  release_unknown: ["GitHub did not confirm the source and file. Check the tag and publishing step.", "GitHub nie potwierdził źródła i pliku. Sprawdź tag i krok publikacji."],
  dispatch_unknown: ["Check GitHub Actions for the requested run. Nostreka won’t start it again.", "Sprawdź w GitHub Actions, czy proces ruszył. Nostreka nie uruchomi go ponownie."],
  release_revoked: ["Merged. Release tracking was turned off.", "Scalone. Śledzenie wydania zostało wyłączone."],
  deployment_waiting: ["Published on GitHub. Waiting for deployment confirmation.", "Opublikowano na GitHubie. Czekam na potwierdzenie wdrożenia."],
  published: ["Published on GitHub. No deployment was checked.", "Opublikowano na GitHubie. Wdrożenia nie sprawdzano."],
  installed: ["Installed on the requested target.", "Zainstalowano w wybranym miejscu."],
  deployed: ["Published on GitHub. GitHub confirmed deployment.", "Opublikowano na GitHubie. GitHub potwierdził wdrożenie."],
  superseded: ["The change was reverted before release.", "Zmianę wycofano przed wydaniem."],
  waiting_for_prerequisite: ["Waiting for an earlier pull request.", "Czeka na wcześniejszy PR."],
  prerequisite_stopped: ["An earlier pull request is on hold.", "Wcześniejszy PR jest wstrzymany."],
  prerequisite_not_live: ["Waiting for an earlier change to be confirmed.", "Czeka na potwierdzenie wcześniejszej zmiany."],
  prerequisite_cancelled: ["An earlier pull request was cancelled. The author updates the dependency.", "Wcześniejszy PR anulowano. Autor aktualizuje zależność."],
  prerequisite_superseded: ["An earlier pull request was reverted before release. The author updates the dependency.", "Wcześniejszy PR wycofano przed wydaniem. Autor aktualizuje zależność."],
  prerequisite_no_rollout: ["An earlier pull request will not reach the required destination. The author updates the dependency.", "Wcześniejszy PR nie trafi do wymaganego miejsca. Autor aktualizuje zależność."],
  release_waiting: ["Merged. It goes out with the next release.", "Scalone. Wyjdzie z najbliższym wydaniem."],
  release_partly: ["Merged. Some places still wait for it.", "Scalone. Nie wszędzie jeszcze działa."],
  release_stuck: ["Merged, but the release needs the author.", "Scalone, ale wydanie potrzebuje autora."],
  no_rollout: ["Merged. Nothing in it needs a release.", "Scalone. Nie wymaga wydania."],
  agent_releases: ["Merged. An agent still has to release it.", "Scalone. Wydanie musi jeszcze zrobić agent."],
  released: ["Released.", "Wydane."],
  head_slipped: ["Merged with a commit that nobody handed over. The author looks into it.", "Scalone z commitem, którego nikt nie oddał. Autor to sprawdza."],
  ci_timed_out: ["Checks have not finished for a day. The author looks into it.", "CI nie skończyło się przez dobę. Autor to sprawdza."],
  ci_failed: ["Checks failed. The author repairs them.", "CI nie przeszło. Autor to poprawia."],
  ci_not_started: ["Checks have not started. The author looks into it.", "CI nie wystartowało. Autor to sprawdza."],
  merge_conflict: ["The change conflicts with the target branch. The author resolves it.", "Zmiana koliduje z gałęzią docelową. Autor to rozwiązuje."],
  fork_needs_rebase: ["The target branch changed the same files. The author updates the pull request.", "Gałąź docelowa zmieniła te same pliki. Autor aktualizuje PR."],
  head_changed: ["The pull request has a commit that nobody handed over. The author looks into it.", "PR ma nowszy commit, którego nikt nie oddał. Autor to sprawdza."],
  main_ci_failed: ["Merged, but checks failed on the target branch. The author repairs it.", "Scalone, ale CI na gałęzi docelowej nie przeszło. Autor to naprawia."],
  late_overlap: ["Merged, but another change to the same files got in at the same moment. The author checks both together.",
    "Scalone, ale w tej samej chwili weszła inna zmiana w tych samych plikach. Autor sprawdza obie razem."],
  manual: ["Reviewed. Nostreka may not merge this one.", "Przejrzane. Nostreka nie ma zgody na scalenie tego PR-a."],
  wrong_base: ["Reviewed. Your consent does not cover the branch it goes into.", "Przejrzane. Twoja zgoda nie obejmuje gałęzi docelowej tego PR-a."],
  merge_queue: ["Reviewed. This repository merges through GitHub's queue, which Nostreka leaves to you.", "Przejrzane. To repozytorium scala przez kolejkę GitHuba, a tę Nostreka zostawia Tobie."],
  merge_blocked: ["Reviewed. GitHub asks for something more before the merge, such as an approval.", "Przejrzane. GitHub wymaga przed scaleniem czegoś jeszcze, na przykład zatwierdzenia."],
  forge_error: ["Reviewed. GitHub did not confirm the merge, and Nostreka does not try again blindly.", "Przejrzane. GitHub nie potwierdził scalenia, a Nostreka nie ponawia go w ciemno."],
};

// What the author's thread reads.
const again = "Repair it, push it and hand the pull request over again with `hand_over_pull_request`.";
const calls = {
  ci_failed: names => `These checks failed: ${names}. ${again}`,
  ci_not_started: () => "No check has started within an hour, although the target branch has checks. Find out why, then hand the pull request over again with `hand_over_pull_request`.",
  ci_timed_out: () => `Its checks have not finished for a day. Look at what they wait for. ${again}`,
  head_slipped: head => `It was merged at the newer commit ${head}, which nobody handed over or reviewed. Read what came with it. Repair what is wrong with a new pull request for the same task, otherwise say on the task that it is fine.`,
  release_stuck: detail => `It is merged, but it does not get to where it has to run.\n\n${detail}`,
  merge_conflict: branch => `It conflicts with ${branch}. Merge ${branch} into your branch, resolve it and test both changes together. ${again}`,
  fork_needs_rebase: files => `The target branch has changed what this change touches: ${files}. Merge it into your branch and test both together. ${again}`,
  head_changed: head => `It has the newer commit ${head}, which nobody handed over, so nothing is merged. Hand it over with \`hand_over_pull_request\` when it is ready.`,
  main_ci_failed: names => `It is merged, and then these checks failed on the target branch, which was fine before: ${names}. Repair it with a new pull request and hand that over for the same task.`,
  late_overlap: files => `It is merged, but another change got in at the same moment and touches the same: ${files}. Check that both work together. Repair what doesn't with a new pull request for the same task, otherwise say on the task that they do.`,
  prerequisite_cancelled: detail => `${detail} was closed without a merge. Hand this pull request over again with updated \`after\` prerequisites (or \`after: []\` to clear them).`,
  prerequisite_superseded: detail => `${detail} was reverted or superseded before confirmation. Hand this pull request over again with updated \`after\` prerequisites.`,
  prerequisite_no_rollout: detail => `${detail} cannot reach the required destination (no rollout or publication only). Hand this pull request over again with updated \`after\` prerequisites (or \`after: []\` to clear them).`,
};
const list = names => names.length ? names.slice(0, 20).join(", ") + (names.length > 20 ? ` and ${names.length - 20} more` : "") : "more files than GitHub lists";

// `look` has a computer read one pull request and `woke` tells that an author has to be called. Where a computer's own tool
// delivers, `promote` runs its job for one deployment and `releaseNow` asks for a release right away.
export function createPullDelivery(db, { handovers, grants, look, task, woke = () => {}, promote = async () => {}, releaseNow = () => false, now = Date.now, every = minute }) {
  db.exec("CREATE TABLE IF NOT EXISTS tet_pull_delivery (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  const sql = db.createTagStore();
  const controller = new AbortController(), { signal } = controller;
  const read = id => JSON.parse(sql.get`SELECT data FROM tet_pull_delivery WHERE id=${id}`?.data ?? "null");
  const save = row => sql.run`INSERT INTO tet_pull_delivery VALUES (${row.id},${JSON.stringify(row)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`;
  const rows = () => sql.all`SELECT data FROM tet_pull_delivery`.map(row => JSON.parse(row.data));
  const iso = at => new Date(at).toISOString();
  const approved = op => op.pull.review?.verdict === "ok" && op.pull.review.head === op.pull.head;
  const toSay = row => row?.problem ?? row?.unheard;
  const stuckId = row => `stuck:${row.id}@${row.head}:${toSay(row).kind}:${row.handedAt}`;

  const byTool = op => !!grants.tool?.(op);

  // One interpretation of release observations for status, --after prerequisites and --back callbacks.
  function normalizeObservation(grant, seen, observedAt) {
    if (!seen) return { required: [], confirmed: [], allConfirmed: false, outcome: null };
    if (seen.state === "superseded") return { state: "superseded", replacement: seen.replacement, required: [], confirmed: [], allConfirmed: false, outcome: "superseded" };
    if (Array.isArray(seen.destinations)) {
      const required = seen.destinations.map(({ place, kind }) => ({ place, kind }));
      const confirmed = seen.destinations.filter(d => d.confirmed === true && !d.stale && /^[0-9a-f]{40}$/.test(d.sha) &&
        (d.kind !== "published" || grant.tool || (d.runId && d.releaseId && d.assetId)) && (d.kind !== "deployed" || d.deploymentSha || d.sha))
        .map(d => ({ place: d.place, kind: d.kind, at: d.at ?? observedAt, sha: d.sha, ...(d.version && { version: d.version }), ...(d.deploymentSha && { deploymentSha: d.deploymentSha }) }));
      const allConfirmed = required.length > 0 && required.every(req => confirmed.some(c => c.place === req.place && c.kind === req.kind));
      const outcome = allConfirmed ? (required.some(r => r.kind === "deployed") ? "deployed" : required.some(r => r.kind === "installed") ? "installed" : "published")
        : confirmed.length ? "deployment_waiting" : null;
      return { required, confirmed, allConfirmed, outcome, tool: !!grant.tool };
    }
    const env = grant?.publication?.environment;
    const required = [{ place: "GitHub Releases", kind: "published" }, ...(env ? [{ place: env, kind: "deployed" }] : [])];
    const confirmed = [];
    if (seen.state === "published" && !seen.stale && /^[0-9a-f]{40}$/.test(seen.sha) && seen.runId && seen.releaseId && seen.assetId) {
      confirmed.push({ place: "GitHub Releases", kind: "published", at: seen.observedAt ?? observedAt, sha: seen.sha });
      if (env && seen.live === true && seen.deploymentSha && !seen.deploymentStale)
        confirmed.push({ place: env, kind: "deployed", at: seen.liveAt ?? observedAt, sha: seen.sha, deploymentSha: seen.deploymentSha });
    }
    const allConfirmed = required.length > 0 && required.every(req => confirmed.some(c => c.place === req.place && c.kind === req.kind));
    const outcome = allConfirmed ? (env ? "deployed" : "published") : confirmed.length ? "deployment_waiting" : null;
    return { required, confirmed, allConfirmed, outcome };
  }

  function satisfiesRequirement(req, { required, confirmed }) {
    if ((req.place === "live" || req.place === "deployed") && req.kind === "deployed") {
      const deployed = required.filter(r => r.kind === "deployed");
      return deployed.length > 0 && deployed.every(r => confirmed.some(c => c.place === r.place && c.kind === "deployed"));
    }
    if (req.place === "installed" && req.kind === "installed") {
      const installed = required.filter(r => r.kind === "installed");
      return installed.length > 0 && installed.every(r => confirmed.some(c => c.place === r.place && c.kind === "installed"));
    }
    return confirmed.some(c => c.place === req.place && c.kind === req.kind);
  }

  function possibleForGrant(req, grant, seen) {
    if (req.kind === "merged") return true;
    if (!grant?.publication) return false;
    if (Array.isArray(seen?.destinations)) {
      if (req.place === "live" && req.kind === "deployed") return seen.destinations.some(d => d.kind === "deployed");
      if (req.place === "installed" && req.kind === "installed") return seen.destinations.some(d => d.kind === "installed");
      return seen.destinations.some(d => d.place === req.place && d.kind === req.kind);
    }
    if (req.kind === "published") return req.place === "GitHub Releases";
    if (req.kind === "deployed") return !!grant.publication.environment && (req.place === "live" || req.place === grant.publication.environment);
    return false;
  }

  function maybeCallback(op, row, trigger) {
    if (!op.back || row.callback) return;
    const { when, places, why } = op.back;
    const fire = (outcome, summary) => {
      row.callback = { id: `back:${op.id}@${row.handedAt}`, outcome, at: iso(now()), why, done: false,
        text: `${op.pull.url}: ${summary}\n\nYou wanted to come back for: ${why}` };
      save(row);
      woke();
    };
    if (trigger.kind === "cancelled") return fire("cancelled", `closed without a merge, so it will not reach ${when}.`);
    if (trigger.kind === "merged") {
      if (when === "merged") return fire("merged", `merged at commit ${row.merged.sha}.`);
      if (trigger.noRollout) {
        const why = trigger.why ?? (trigger.reason === "main_ci_failed" ? "target branch checks failed" :
          trigger.reason === "ci_timed_out" ? "target branch checks timed out" : "no release is tracked here");
        return fire("no_rollout", `merged at commit ${row.merged.sha}, but release was not followed because ${why} (never reports ${when}).`);
      }
      return;
    }
    if (trigger.kind === "task_closed") {
      if (when !== "merged") return fire("task_closed", `release tracking ended because its task was closed before ${when} was confirmed.`);
      return;
    }
    if (trigger.kind === "release_revoked") {
      if (when !== "merged") return fire("release_revoked", `merged, but release tracking was turned off before ${when} was confirmed.`);
      return;
    }
    if (trigger.kind === "superseded") {
      if (when !== "merged") return fire("superseded", `reverted or superseded before confirmation${trigger.replacement ? ` (replaced by ${trigger.replacement})` : ""}.`);
      return;
    }
    if (trigger.kind === "observed") {
      if (when === "merged") return fire("merged", `merged at commit ${row.merged.sha}.`);
      const wantedKind = when === "live" ? "deployed" : when, { obs, final } = trigger;
      // Live is every place the tool names, whether it is deployed, installed or published there.
      if (obs.tool && when === "live") {
        const at = obs.confirmed.map(c => c.place);
        if (places?.length ? places.every(place => at.includes(place)) : obs.allConfirmed)
          return fire("live", `it is live in ${(places ?? at).join(", ")} (commit ${row.merged.sha}).`);
        if (final) return fire("live", `it is live in ${at.join(", ")}. Nothing in it runs in ${places.filter(place => !at.includes(place)).join(", ")}.`);
        return;
      }
      if (places?.length) {
        if (places.every(place => obs.confirmed.some(c => c.place === place && c.kind === wantedKind)))
          return fire(wantedKind, `confirmed (${wantedKind}) at ${places.join(", ")} (commit ${row.merged.sha}).`);
        if (final) return fire(obs.outcome ?? "no_rollout", `release finished as ${obs.outcome ?? "no_rollout"} (${obs.confirmed.map(c => c.place).join(", ") || "no destinations"}), without confirming ${places.join(", ")} as ${wantedKind}.`);
        return;
      }
      const req = { place: when === "published" ? "GitHub Releases" : when === "deployed" ? "live" : when, kind: wantedKind };
      if (satisfiesRequirement(req, obs))
        return fire(wantedKind, `confirmed (${wantedKind}) at ${obs.confirmed.filter(c => c.kind === wantedKind).map(c => c.place).join(", ")} (commit ${row.merged.sha}).`);
      if (final) return fire(obs.outcome ?? "no_rollout", `release finished as ${obs.outcome ?? "no_rollout"} (${obs.confirmed.map(c => c.place).join(", ") || "no destinations"}), without ${wantedKind} confirmation.`);
    }
  }

  async function observePrerequisite(depGrant, depRow, depOp) {
    if (depGrant.tool) return grants.observe(depGrant, depRow.merged.sha, undefined, signal, depOp);
    const requested = depRow.release?.observedRun ?? depRow.release?.runId;
    let seen = await grants.observe(depGrant, depRow.merged.sha, requested, signal);
    if (requested && (seen.state !== "published" || seen.runId !== requested)) {
      const latest = await grants.observe(depGrant, depRow.merged.sha, undefined, signal);
      if (["published", "superseded"].includes(latest.state) || seen.state !== "published") seen = latest;
    }
    return seen;
  }

  // Freshly verifies every --after prerequisite right before merge. Cached proof or `done` alone never advances rollout.
  async function checkPrerequisites(op) {
    if (!op.after?.length) return null;
    for (const req of op.after) {
      const depOp = handovers.byId?.(req.id) ?? handovers.current().find(item => item.id === req.id);
      const depRow = read(req.id);
      const label = `${req.url} (${req.place})`;
      if (!depOp || depOp.cancelled || depRow?.cancelled) return { stop: "prerequisite_cancelled", detail: label };
      if (!depRow && !grants.automatic(depOp) && !grants.observer(depOp)) return { stop: "prerequisite_no_rollout", detail: label };
      if (depRow?.release?.superseded) return { stop: "prerequisite_superseded", detail: depRow.release.replacement ? `${label} (replaced by ${depRow.release.replacement})` : label };
      if (depRow?.problem && !depRow.merged?.over) return { wait: "prerequisite_stopped" };
      if (depRow?.merged?.over && !byTool(depOp) && (depRow.merged.hold || depRow.ci === "failed" || depRow.ci === "pending"))
        return { stop: "prerequisite_no_rollout", detail: label };
      if (!depRow?.merged?.sha || !depRow.merged.over)
        return { wait: "waiting_for_prerequisite" };
      const depGrant = grants.publication(depOp, depRow.release?.base ?? depRow.merged.branch);
      if (req.kind === "merged") {
        if (depGrant) {
          let seen;
          try { seen = await observePrerequisite(depGrant, depRow, depOp); }
          catch (error) { if (signal.aborted) throw error; return { wait: "prerequisite_not_live" }; }
          if (seen.state === "superseded") return { stop: "prerequisite_superseded", detail: seen.replacement ? `${label} (replaced by ${seen.replacement})` : label };
        }
        continue;
      }
      if (!depGrant) return { stop: "prerequisite_no_rollout", detail: label };
      let seen;
      try { seen = await observePrerequisite(depGrant, depRow, depOp); }
      catch (error) { if (signal.aborted) throw error; return { wait: "prerequisite_not_live" }; }
      if (seen.state === "superseded") return { stop: "prerequisite_superseded", detail: seen.replacement ? `${label} (replaced by ${seen.replacement})` : label };
      if (seen.state === "none") return { stop: "prerequisite_no_rollout", detail: label };
      if (Array.isArray(seen.destinations) || seen.state === "published") {
        if (!possibleForGrant(req, depGrant, seen)) return { stop: "prerequisite_no_rollout", detail: label };
      } else {
        return { wait: "prerequisite_not_live" };
      }
      const obs = normalizeObservation(depGrant, seen, iso(now()));
      if (!satisfiesRequirement(req, obs)) return { wait: "prerequisite_not_live" };
    }
    return null;
  }

  // Writes where this stands to the tasks, and nothing when they say so already.
  async function show(op, row, { state = "queued", ci = row.ci, reason, waiting, onlyFromWaiting = false }) {
    row.ci = ci;
    // Only the result itself speaks for the author or the person. A hold or a closed pull request has a reason of its own.
    const own = ["dispatch_unknown", "dispatch_refused", "publication_failed"].includes(reason) ? "decide" : !reason ? undefined :
      row.problem?.kind === reason ? "working" : row.manual === reason && approved(op) ? "accept" : undefined;
    const proof = row.release?.proof, tool = byTool(op);
    const waitingBack = !!(row.callback && !row.callback.done && (op.back?.when !== "merged" || state === "done"));
    const shown = JSON.stringify([state, ci, reason, waiting, own, waitingBack, op.pull.review?.verdict, proof?.runId, proof?.assetId, proof?.liveAt, tool ? proof?.destinations.map(d => d.place) : proof?.destinations, row.release?.failedRun]);
    if (row.shown === shown && !(row.owed?.at < now() - 5 * minute)) return save(row);
    const { url, head, review } = op.pull, { at: mergedAt, sha } = row.merged ?? {};
    const entry = { url, state, at: iso(now()), head, ci, ...(review && { review: review.verdict, reviewedAt: review.at }), ...(mergedAt && { mergedAt }), ...(sha && { merge: sha }), reason };
    if (proof) {
      entry.publication = proof;
      entry.places = proof.destinations?.length ? proof.destinations.map(d => d.place) : ["GitHub Releases", ...(proof.liveAt ? [proof.environment] : [])];
      if (proof.destinations?.length) entry.destinations = proof.destinations;
      entry.version = proof.destinations?.find(d => d.version)?.version;
      if (state === "done" && reason !== "release_revoked" && proof.allConfirmed !== false) entry.releasedAt = proof.liveAt ?? proof.observedAt;
    }
    if (tool && row.release?.places) entry.places = row.release.places;
    const say = ([en, pl], more) => (...texts) => ({ text: polish(...texts) ? pl : en, ...more?.(polish(...texts)) });
    const places = proof?.destinations?.map(d => d.place).join(", ");
    const spoken = tool && (state === "merged" || state === "done") && words[reason] && own !== "working" ?
      say(reason === "released" ? [`Released: ${places}.`, `Wydane: ${places}.`] : words[reason], pl => state === "done" ? { next: pl ? "Sprawdzić na żywo i zamknąć." : "Check it live and close." } : {}) :
      row.release && !tool && words[reason] ? say(words[reason], pl => ({
      next: reason === "dispatch_unknown" ? (pl ? "Czy na GitHubie widać uruchomienie dla tego commita? Sprawdź przed ręczną próbą." :
        "Is there a run for this commit on GitHub? Check before starting it manually.") + "\n" + row.release.expectedSha + "\n" + url.split("/pull/")[0] + "/actions" :
        reason === "publication_failed" && row.release.failedRun ? url.split("/pull/")[0] + "/actions/runs/" + row.release.failedRun :
        proof?.environment ? (pl ? "Środowisko GitHuba" : "GitHub environment") + " · " + proof.environment :
        op.pull.url.split("/pull/")[0] + "/actions",
    })) : own === "working" ? say(words[reason]) :
      own === "accept" ? say(words[reason], pl => ({ next: pl ? `Scal ręcznie, a potem odbierz zadanie:\n${url}` : `Merge it yourself, then accept the task:\n${url}` })) :
      ["waiting_for_prerequisite", "prerequisite_stopped", "prerequisite_not_live"].includes(reason) ? say(words[reason]) :
      state === "done" ? say(["Merged. No release is tracked here.", "Scalone. Wydania Nostreka tu nie śledzi."],
        pl => ({ next: pl ? "Sprawdzić zmianę tam, gdzie ludzie jej używają." : "Check the change where people use it." })) :
      state === "cancelled" ? say(["The pull request was closed without a merge.", "PR został zamknięty bez scalenia."],
        pl => ({ next: pl ? "Sprawdzić, czy zadanie ma jeszcze sens." : "Find out whether the task still makes sense." })) :
      state === "merged" ? say(reason ? ["Merged. Checks on the target branch were failing before it.", "Scalone. CI na gałęzi docelowej nie przechodziło już wcześniej."] :
        ["Merged. Checks on the target branch are running.", "Scalone. Trwa CI na gałęzi docelowej."]) : undefined;
    const questions = row.release && (row.release.questions ??= {});
    const ownAccept = row.ownAccept ??= {};
    const taskStage = own ?? (reason === "agent_releases" ? "release" : undefined) ?? (["done", "cancelled", "stopped"].includes(state) ? (waitingBack ? "waiting" : "check") : "waiting");
    const result = await handovers.deliver(op, entry, spoken && {
      state: taskStage, say: spoken, questions, ownAccept, onlyFromWaiting,
    }, signal, tool ? grants.schedule(op) : undefined);
    // The agent is still at the task. What it means for the task is written once the agent lets go of it.
    row.owed = result?.busy ? { state, reason, at: now() } : undefined;
    row.lastState = state;
    row.lastReason = reason;
    row.shown = shown;
    save(row);
  }
  const later = (row, wait) => { row.next = now() + wait; save(row); };
  async function stop(op, row, kind, detail, state = "stopped") {
    row.problem = { kind, text: `${op.pull.url} at commit ${op.pull.head} ${state === "merged" ? "needs you" : "is not merged"}.\n\n${calls[kind](detail)}` };
    await show(op, row, { state, reason: kind, ci: ["ci_failed", "main_ci_failed"].includes(kind) ? "failed" : row.ci });
    later(row, 15 * minute);
    woke();
  }
  async function leave(op, row, kind) {
    row.manual = kind;
    await show(op, row, { reason: kind });
    later(row, 15 * minute);
  }

  // Every request is written down before it leaves. After a lost answer only its outcome is asked for, and one that never
  // left is thought through again from the start, because the reasons for it may be gone.
  async function act(op, row, action, base, check) {
    row.pending = { commandId: randomUUID(), action, at: now(), ...(check && { check: { name: check.name, url: check.url } }) };
    save(row);
    const result = await grants.run({ commandId: row.pending.commandId, action, pull: op.pull.url, head: op.pull.head, base, checkUrl: check?.url,
      ready: current => action !== "merge" || approved(current) }, signal);
    return settle(op, row, result);
  }
  // What became of a merge whose answer is in doubt. Only the pull request itself can tell, so without a reading it stays
  // unknown for as long as that takes: "merged", "open" or undefined.
  async function mergeOf(op, row, result) {
    if (!result) return "open";
    if (result.state === "done") return "merged";
    const seen = await look(op, grants.reader(op) ?? row.reader, {}, signal).catch(error => { if (signal.aborted) throw error; });
    if (seen?.state === "merged") return "merged";
    // The forge may still be at it for a moment.
    return seen && now() - row.pending.at > 5 * minute ? "open" : undefined;
  }
  async function settle(op, row, result) {
    const { action, at, check } = row.pending;
    if (!result || result.allowed === false) {
      delete row.pending;
      later(row, minute);
      return false;
    }
    if (action === "merge") {
      const became = await mergeOf(op, row, result);
      if (became === "merged") {
        row.merged = { at: iso(now()), ours: true };
        delete row.pending;
        save(row);
        await follow(op, row);
      } else if (became === "open") {
        delete row.pending;
        await leave(op, row, "forge_error");
      } else later(row, minute);
      return true;
    }
    delete row.pending;
    if (action === "update") row.updated = at;
    else (row.retried ??= {})[check.name] = { url: check.url, at };
    later(row, minute);
    return true;
  }

  // GitHub's own merge of the target branch into the head is the one new commit that counts as handed over. It is
  // reviewed and checked like any other.
  async function refresh(op, row, seen, files) {
    if (row.updated) return stop(op, row, "fork_needs_rebase", files);
    if (seen.fork || !(await grants.permits({ pull: op.pull.url, action: "update", ...grants.reader(op), base: seen.branch, head: op.pull.head }, signal)).allowed)
      return stop(op, row, "fork_needs_rebase", files);
    await act(op, row, "update", seen.branch);
  }

  // A publication can cover several merges. Reserve one dispatch per approved workflow configuration and source,
  // even when a different pull request is the first one checked after a restart.
  db.exec("CREATE TABLE IF NOT EXISTS tet_dispatches (consent TEXT, sha TEXT, commandId TEXT, PRIMARY KEY(consent,sha))");

  function forgetDispatch(release) {
    sql.run`DELETE FROM tet_dispatches WHERE commandId=${release.commandId}`;
    delete release.commandId;
    delete release.expectedSha;
  }

  // The head of the branch may have moved while this merge was being checked. Only a merge we can
  // identify and check can authorize a dispatch. We can still observe any release GitHub makes itself.
  const onBranch = grant => rows().filter(row => row.id.startsWith(grant.repository + "#") && row.merged?.sha &&
    (row.merged.branch ?? row.release?.base) === grant.base);
  const checked = row => row.merged.over && !row.merged.hold && !row.problem && row.ci !== "failed" && row.ci !== "pending";
  const releaseTip = (branch, sha) => branch.find(row => row.merged.sha === sha && checked(row));

  // CI belongs to the commit being released. An overlap, however, needs a follow-up for each affected task.
  // A closed handover link only says the PR left the review queue. Read the actual task before lifting the hold.
  async function unresolvedOverlap(branch) {
    const holds = branch.filter(row => row.merged.hold);
    if (!holds.length) return false;
    const owners = new Map(handovers.current().map(op => [op.id, op]));
    for (const held of holds) {
      const links = owners.get(held.id)?.tasks;
      if (!links?.length) return true;
      for (const link of links) {
        const repaired = branch.some(row => checked(row) && row.ci === "passed" &&
          Date.parse(row.handedAt) > Date.parse(held.merged.at) && Date.parse(row.merged.at) > Date.parse(held.merged.at) &&
          owners.get(row.id)?.tasks.some(other => other.uid === link.uid));
        if (repaired) continue;
        const current = await task(link, signal);
        if (current.uid !== link.uid || current.stage !== "done") return true;
      }
    }
    return false;
  }

  async function publish(op, row) {
    const { merged, release } = row;
    const grant = grants.publication(op, release.base);
    if (grant?.publication.key !== release.key) {
      release.over = true;
      maybeCallback(op, row, { kind: "release_revoked" });
      return show(op, row, { state: "done", reason: "release_revoked" });
    }
    if (grant.tool) return followTool(op, row, grant);
    const { key, workflowId, inputs, environment, asset } = grant.publication;
    const held = await grants.holds(op, signal, true);
    if (held === "closed") {
      release.over = true;
      maybeCallback(op, row, { kind: "task_closed" });
      return save(row);
    }
    const report = async (reason, state = "merged") => {
      release.over = state !== "merged";
      await show(op, row, { state, reason });
      if (!release.over) later(row, 5 * minute);
    };
    if (!merged.sha) return report("release_unknown");
    let seen;
    try {
      if (release.commandId && !release.runId && !release.refused) {
        const result = await grants.outcome(release.commandId, signal);
        if (result === null || result?.reason === "branch_moved") forgetDispatch(release);
        else if (result?.state === "refused") release.refused = true;
        else if (result?.runId) release.runId = result.runId;
      }
      const requested = release.runId ?? release.observedRun;
      seen = await grants.observe(grant, merged.sha, requested, signal);
      // A replacement run may publish this merge even if the requested run failed or was cancelled.
      if (requested && (seen.state !== "published" || seen.runId !== requested ||
          (release.expectedSha && seen.sha !== release.expectedSha))) {
        const latest = await grants.observe(grant, merged.sha, undefined, signal);
        if (["published", "superseded"].includes(latest.state) || seen.state === "published") seen = latest;
      }
    } catch (error) {
      if (signal.aborted) throw error;
      return report("release_unavailable");
    }
    const current = await handovers.receipt(op.pull.url, signal);
    if (!current || current.handedAt !== row.handedAt || current.pull.head !== row.head ||
        grants.publication(current, release.base)?.publication.key !== key) return later(row, minute);

    const { state, sha, runId, releaseId, assetId, baseSha } = seen;
    delete release.proof;
    delete release.failedRun;
    if (state === "superseded") {
      release.superseded = true;
      if (seen.replacement) release.replacement = seen.replacement;
      maybeCallback(op, row, { kind: "superseded", replacement: seen.replacement });
      return report("superseded", "stopped");
    }
    const observedAt = iso(now());
    const obs = normalizeObservation(grant, seen, observedAt);
    if (obs.confirmed.length) {
      if (runId) release.observedRun = runId;
      const deployed = obs.confirmed.find(d => d.kind === "deployed");
      release.proof = { workflowId, runId, sha, releaseId, assetId, asset, observedAt, environment,
        destinations: obs.confirmed, required: obs.required, allConfirmed: obs.allConfirmed,
        ...(deployed && { liveAt: deployed.at, deploymentSha: deployed.deploymentSha ?? deployed.sha }) };
      maybeCallback(op, row, { kind: "observed", obs, final: obs.allConfirmed });
      if (!obs.allConfirmed) return report("deployment_waiting");
      return report(obs.outcome ?? (environment ? "deployed" : "published"), "done");
    }
    if (state === "failed") {
      release.failedRun = runId ?? release.runId;
      return report("publication_failed");
    }
    if (release.refused) return report("dispatch_refused");
    if (state === "waiting") return report("publication_waiting");
    if (release.commandId && !release.runId) return report("dispatch_unknown");
    if (release.runId || release.observedRun) return report("release_unknown");
    if (state !== "missing") return report("release_unknown");
    if (!inputs || held) return report("publication_waiting");
    if (!baseSha || !approved(op)) return report("release_unknown");

    const branch = onBranch(grant);
    const tip = releaseTip(branch, baseSha);
    if (!tip || await unresolvedOverlap(branch)) return report("release_checks");
    if (baseSha !== merged.sha) {
      const { base } = await look(tip, grant, { base: true }, signal);
      if (base?.baseBranch !== grant.base || base.mergeCommitSha !== baseSha || ciOf(base.mergeChecks ?? []) !== "passed" ||
          base.mergeChecks.some(check => check.status === "action-required"))
        return report("release_checks");
    }

    const commandId = randomUUID();
    const first = sql.run`INSERT INTO tet_dispatches VALUES (${key},${baseSha},${commandId}) ON CONFLICT DO NOTHING`.changes;
    release.commandId = sql.get`SELECT commandId FROM tet_dispatches WHERE consent=${key} AND sha=${baseSha}`.commandId;
    release.expectedSha = baseSha;
    save(row);
    if (first) {
      const result = await grants.run({ commandId, action: "release", pull: op.pull.url, head: row.head, base: release.base,
        release: { key, workflowId, inputs, expectedSha: baseSha },
        ready: owner => owner.handedAt === row.handedAt && approved(owner) && !!releaseTip(onBranch(grant), baseSha) }, signal);
      if (result.runId) release.runId = result.runId;
      if (result.state === "refused" && result.reason !== "branch_moved") {
        release.refused = true;
        return report("dispatch_refused");
      }
      if (!result.allowed || result.reason === "branch_moved") {
        forgetDispatch(release);
        return later(row, minute);
      }
    }
    return report("publication_waiting");
  }

  // The computer's own tool names every place the change has to run in and reads each of them. The timetable releases it.
  async function followTool(op, row, grant) {
    const { release, merged } = row;
    const report = async (reason, state = "merged") => {
      release.over = state !== "merged";
      if (release.over && row.problem) {
        // The change is out, but its author still has to hear of a red branch or of a commit that nobody reviewed.
        if (["main_ci_failed", "head_slipped"].includes(row.problem.kind)) row.unheard = row.problem;
        delete row.problem;
      }
      // The author is at it, and the task says so until the change is out.
      if (!row.problem) await show(op, row, { state, reason });
      if (!release.over) later(row, 2 * minute);
    };
    let seen;
    try { seen = await grants.observe(grant, merged.sha, undefined, signal, op); }
    catch (error) {
      if (signal.aborted) throw error;
      // A place that does not answer says nothing about the change, so the task keeps what it says.
      return later(row, 2 * minute);
    }
    const current = await handovers.receipt(op.pull.url, signal);
    if (!current || current.handedAt !== row.handedAt || current.pull.head !== row.head) return later(row, minute);
    delete release.proof;
    if (seen.state === "superseded") {
      release.superseded = true;
      release.replacement = seen.replacement;
      maybeCallback(op, row, { kind: "superseded", replacement: seen.replacement });
      return report("superseded", "stopped");
    }
    if (seen.state === "none") {
      maybeCallback(op, row, { kind: "merged", noRollout: true, why: seen.agent ? "an agent releases this repository" : "nothing in it needs a rollout" });
      return report(seen.agent ? "agent_releases" : "no_rollout", "done");
    }
    const observedAt = iso(now()), obs = normalizeObservation(grant, seen, observedAt);
    // The first time a place was seen with the change is when it got there.
    const seenAt = release.seenAt ??= {};
    for (const row of obs.confirmed) row.at = seenAt[row.place] ??= row.at;
    release.places = obs.required.map(({ place }) => place);
    if (obs.confirmed.length) {
      release.proof = { observedAt, destinations: obs.confirmed, required: obs.required, allConfirmed: obs.allConfirmed };
      maybeCallback(op, row, { kind: "observed", obs, final: obs.allConfirmed });
    }
    if (obs.allConfirmed) return report("released", "done");
    if (op.urgent && seen.job && !release.asked) {
      release.asked = releaseNow(grant.environmentId, seen.job, op.urgent);
      save(row);
    }
    // The same promotion keeps its ID, so asking again only reads what became of it.
    for (const inputs of Array.isArray(seen.promote) ? seen.promote.slice(0, 20) : []) {
      const key = JSON.stringify(inputs), commandId = (release.promoted ??= {})[key] ??= randomUUID();
      save(row);
      await promote(op.spaceId, { commandId, environmentId: grant.environmentId, job: "promote", inputs }, signal).catch(error => { if (signal.aborted) throw error; });
    }
    if (typeof seen.stuck === "string" && seen.stuck && !release.told && !row.problem) {
      release.told = true;
      return stop(op, row, "release_stuck", seen.stuck.slice(0, 4000), "merged");
    }
    return report(obs.confirmed.length ? "release_partly" : "release_waiting");
  }

  // After the merge: what got in at the last second, and how the checks of the target branch end.
  async function follow(op, row) {
    const { merged } = row, reader = grants.reader(op) ?? row.reader;
    // Nothing is written about it before a computer has seen the merge.
    const { base, mergedAt, head } = await look(op, reader, { base: true, since: merged.ours ? row.baseSha : undefined }, signal);
    if (base?.state !== "merged") return later(row, minute);
    merged.branch = base.baseBranch;
    if (!merged.sha) {
      Object.assign(merged, { at: mergedAt ?? merged.at, sha: base.mergeCommitSha, red: failing(base.baseChecks) });
      // A release has to wait until somebody has looked at both changes together.
      if (merged.ours && (base.overlap.length || !base.overlapComplete)) merged.hold = base.overlap;
      save(row);
    }
    // The author asked about the merge, not about what comes after it.
    if (op.back?.when === "merged" && merged.sha) maybeCallback(op, row, { kind: "merged" });
    const tool = byTool(op);
    // Such a change goes out with everything else on the branch, also while its author looks into something.
    const track = () => {
      const grant = grants.publication(op, base.baseBranch);
      if (!tool || !grant) return false;
      merged.over = true;
      row.release = { key: grant.publication.key, base: grant.base };
      save(row);
      return true;
    };
    if (tool && head !== row.head && !row.problem) {
      await stop(op, row, "head_slipped", head, "merged");
      return void track();
    }
    if (merged.hold && !row.problem) return stop(op, row, "late_overlap", list(merged.hold), "merged");
    const checks = base.mergeChecks ?? [], age = now() - Date.parse(merged.at);
    const ci = checks.some(check => check.status === "action-required") ? "pending" : ciOf(checks);
    if ((ci === "pending" && age < 3 * hour) || (!ci && age < (tool ? 2 : 10) * minute)) {
      if (!row.problem) await show(op, row, { state: "merged", ci: "pending" });
      return later(row, 2 * minute);
    }
    // A tool's checks can be tried once more after the merge as well. The forge can name the old run for a moment.
    if (tool && ci === "failed" && checks.some(check => failing([check]) && now() - row.retried?.["main:" + check.name]?.at < 10 * minute)) return later(row, minute);
    const lost = checks.find(check => failing([check]) && check.url && !row.retried?.["main:" + check.name]);
    // Without a consent to retry the author hears of it at once.
    if (tool && ci === "failed" && !row.problem && !merged.red && lost &&
        await act(op, row, "retry", base.baseBranch, { ...lost, name: "main:" + lost.name })) return;
    merged.over = true;
    if (ci === "failed" && !row.problem && !merged.red) {
      await stop(op, row, "main_ci_failed", list(checks.filter(check => failing([check])).map(check => check.name)), "merged");
      return void track();
    }
    if (tool && track()) {
      row.ci = ci;
      return publish(op, row);
    }
    if (row.problem) return save(row);
    row.ci = ci;
    const known = ci !== "failed" && ci !== "pending";
    const grant = known && head === row.head && base.headSha === row.head && grants.publication(op, base.baseBranch);
    const reason = known ? undefined : ci === "failed" ? "main_ci_failed" : "ci_timed_out";
    maybeCallback(op, row, { kind: "merged", noRollout: !grant, reason });
    if (grant) {
      row.release = { key: grant.publication.key, base: grant.base };
      await show(op, row, { state: "merged", reason: "publication_waiting" });
      return publish(op, row);
    }
    await show(op, row, { state: known ? "done" : "merged", ci, reason });
  }

  async function step(op) {
    let row = read(op.id);
    if (op.cancelled) {
      if (!row || row.cancelled) return;
      // A merge that had left before the change was taken back can still go through. Then it is followed like any other.
      if (!row.merged && row.pending?.action === "merge") {
        const became = await mergeOf(op, row, await grants.outcome(row.pending.commandId, signal));
        if (!became) return;
        if (became === "merged") Object.assign(row, { merged: { at: iso(now()), ours: true }, pending: undefined });
      }
      if (!row.merged) return void sql.run`DELETE FROM tet_pull_delivery WHERE id=${op.id}`;
      op = await handovers.restore(op.id, row.handedAt);
      Object.assign(row, { shown: undefined, next: 0 });
      save(row);
    }
    if (row?.owed && row.merged?.over && (!row.release || row.release.over) && row.handedAt === op.handedAt)
      return void await show(op, row, { state: row.owed.state, reason: row.owed.reason });
    if (row?.release && !row.release.over && !op.external && op.handedAt === row.handedAt && row.head === op.pull.head)
      return row.next > now() ? undefined : publish(op, row);
    if (row?.merged?.over && (row.handedAt === op.handedAt || !op.handedAt)) return;
    if (row?.merged && !row.merged.over) {
      if (row.next > now()) return;
      // A retry whose answer got lost counts only if it was sent.
      if (row.pending) await settle(op, row, await grants.outcome(row.pending.commandId, signal));
      return follow(op, row);
    }
    if (row?.pending) {
      const outcome = await grants.outcome(row.pending.commandId, signal);
      if (await settle(op, row, outcome)) return;
    }
    const mine = !op.external && grants.automatic(op);
    const observer = !mine && grants.observer(op);
    if (observer) {
      // Watching a manual merge never gives the home permission to merge it.
      const { environmentId, accountId } = observer;
      const reader = { environmentId, accountId };
      const seen = await look(op, reader, {}, signal);
      if (seen.state === "merged" && seen.head === op.pull.head && grants.publication(op, seen.branch))
        return follow(op, { id: op.id, head: seen.head, reader, handedAt: op.handedAt, merged: { at: seen.mergedAt ?? iso(now()) } });
    }
    if (!mine) {
      if (!row) return;
      // The consent is gone or another tool has it. What was reviewed waits for the person again.
      if (!op.external && approved(op) && !row.problem) await leave(op, row, "manual");
      sql.run`DELETE FROM tet_pull_delivery WHERE id=${op.id}`;
      return;
    }
    if (!row || row.head !== op.pull.head || row.handedAt !== op.handedAt)
      row = { id: op.id, head: op.pull.head, handedAt: op.handedAt, since: now(), retried: row?.head === op.pull.head ? row.retried : {} };
    const verdict = op.pull.review?.at ?? null;
    if (row.next > now() && row.verdict === verdict) return;
    row.verdict = verdict;
    row.reader = grants.reader(op);

    const held = await grants.holds(op, signal);
    if (held === "closed") return void sql.run`DELETE FROM tet_pull_delivery WHERE id=${op.id}`;
    if (held && !row.problem) {
      await show(op, row, { reason: { paused: "task_paused", decide: "needs_decision", answered: "awaiting_answer" }[held] });
      return later(row, minute);
    }
    const seen = await look(op, row.reader, {}, signal);
    if (seen.state === "merged") {
      row.merged = { at: seen.mergedAt ?? iso(now()) };
      delete row.problem;
      delete row.manual;
      return follow(op, row);
    }
    if (seen.state === "closed") {
      row.merged = { over: true };
      row.cancelled = true;
      delete row.problem;
      delete row.manual;
      maybeCallback(op, row, { kind: "cancelled" });
      return show(op, row, { state: "cancelled", reason: "closed" });
    }
    if (seen.head !== op.pull.head) {
      if (row.updated) {
        const { base } = await look(op, row.reader, { base: true }, signal);
        if (base.headSha === seen.head && base.headParents.length === 2 && base.headParents[0] === op.pull.head)
          return void await handovers.advance(op.pull, seen.head, signal);
      }
      row.stray ??= now();
      if (!row.problem && now() - row.stray > 30 * minute) return stop(op, row, "head_changed", seen.head);
      return later(row, 5 * minute);
    }
    delete row.stray;
    // A release takes this branch right now. Another merge would start its checks over.
    if (seen.hold) return later(row, minute);
    // Handed back to the author or to the person. Only a new handover starts it again.
    if (row.problem) return later(row, 15 * minute);
    if (row.manual) {
      await show(op, row, { reason: row.manual });
      return later(row, 15 * minute);
    }
    if (!grants.covers(op, seen.branch)) return leave(op, row, "wrong_base");
    if (row.updated && now() - row.updated < 10 * minute) return later(row, minute);
    if (seen.draft) return later(row, 10 * minute);
    if (seen.mergeability === "conflicting") return stop(op, row, "merge_conflict", seen.branch);

    // Looked at once for each version, so that a reviewer reads both changes together, and again right before the merge.
    let around;
    const compare = async () => {
      around = (await look(op, row.reader, { base: true }, signal)).base;
      if (around.headSha !== op.pull.head || around.baseBranch !== seen.branch || around.state !== "open") return later(row, minute) ?? true;
      row.compared = true;
      row.baseChecked = around.baseChecks.length > 0;
      if (!around.overlap.length && around.overlapComplete) return false;
      await refresh(op, row, seen, list(around.overlap));
      return true;
    };
    if (!row.compared && await compare()) return;

    if (seen.approvals || seen.checks.some(check => check.status === "action-required")) return leave(op, row, "merge_blocked");
    let ci = ciOf(seen.checks);
    const age = now() - row.since;
    if (ci === "pending") {
      if (age > 24 * hour) return stop(op, row, "ci_timed_out");
      await show(op, row, { ci, reason: age > 3 * hour ? "ci_overdue" : undefined });
      return later(row, 2 * minute);
    }
    if (ci === "failed") {
      const failed = seen.checks.filter(check => failing([check]));
      // GitHub can still name the old run for a moment after a retry.
      if (failed.some(check => row.retried[check.name]?.url === check.url && now() - row.retried[check.name].at < 10 * minute)) return later(row, minute);
      const next = failed.find(check => !row.retried[check.name]);
      if (failed.every(check => check.status === "failure" && check.url) && failed.every(check => !row.retried[check.name] || row.retried[check.name].url === check.url) && next &&
          (await grants.permits({ pull: op.pull.url, action: "retry", ...row.reader, base: seen.branch, head: op.pull.head }, signal)).allowed) {
        if (await act(op, row, "retry", seen.branch, next)) await show(op, row, { ci: "pending", reason: "ci_retrying" });
        return;
      }
      return stop(op, row, "ci_failed", list(failed.map(check => check.name)));
    }
    // An empty list is no success where the target branch has checks. Elsewhere there may be none at all.
    if (!ci && row.baseChecked && age > hour) return stop(op, row, "ci_not_started");
    if (!ci && (row.baseChecked || age < 5 * minute)) {
      await show(op, row, { ci: "pending" });
      return later(row, minute);
    }
    if (!approved(op)) {
      await show(op, row, { ci });
      return later(row, 15 * minute);
    }
    const prereq = await checkPrerequisites(op);
    if (prereq?.stop) return stop(op, row, prereq.stop, prereq.detail);
    if (prereq?.wait) {
      await show(op, row, { ci, reason: prereq.wait });
      return later(row, minute);
    }
    if (!around && await compare()) return;
    if (around.mergeQueue) return leave(op, row, "merge_queue");
    if (around.mergeState === "behind") return refresh(op, row, seen, "it has to contain the newest commit of the target branch");
    if (around.mergeState === "dirty") return stop(op, row, "merge_conflict", seen.branch);
    if (around.mergeState === "blocked") return leave(op, row, "merge_blocked");
    if (!["clean", "unstable", "has_hooks"].includes(around.mergeState)) return later(row, minute);
    row.baseSha = around.baseSha;
    await show(op, row, { ci });
    await act(op, row, "merge", seen.branch);
  }

  let timer, round, queued = false;
  function check() {
    clearTimeout(timer);
    if (signal.aborted) return Promise.resolve();
    if (round) {
      queued = true;
      return round;
    }
    round = (async () => {
      do {
        queued = false;
        try {
          const known = new Set(rows().filter(row => !row.merged?.over || (row.release && !row.release.over) || row.owed).map(row => row.id));
          await handovers.handed(signal);
          const ops = handovers.current().filter(op => known.has(op.id) || (!op.external && !op.cancelled && (op.tasks.some(link => !link.closed) || byTool(op)) && (grants.automatic(op) || grants.observer(op))));
          // Two changes of one repository go in one after the other, so that each is compared with the one before.
          await Promise.all(Map.groupBy(ops, op => pullLink(op.pull.url).repository).values().map(async group => {
            for (const op of group) {
              if (signal.aborted) return;
              // The computer, GitHub or the ledger is away. The next round reads everything again.
              await step(op).catch(error => { if (!signal.aborted) console.warn("A pull request has to wait:", error.status ?? error.name); });
            }
          }));
        } catch (error) { if (!signal.aborted) console.warn("The delivery round failed:", error.status ?? error.name); }
      } while (queued && !signal.aborted);
    })().finally(() => {
      round = null;
      if (!signal.aborted) timer = setTimeout(check, every).unref();
    });
    return round;
  }

  return {
    check,
    // What is on its way, and what ended in the last day, for the agents' command line.
    list(sees) {
      const all = new Map(rows().map(row => [row.id, row]));
      return handovers.current().filter(op => !op.external && op.handedAt && sees(op)).flatMap(op => {
        const row = all.get(op.id), over = row?.merged?.over && (!row.release || row.release.over);
        if (over || (!row && op.tasks.every(link => link.closed))) return [];
        return [{ url: op.pull.url, state: row?.problem ? "stopped" : row?.merged ? "merged" : "queued", reason: row?.lastReason ?? row?.problem?.kind, tasks: op.tasks, places: row?.release?.places,
          ...(op.back && { back: op.back.when }), ...(op.urgent && { now: op.urgent }) }];
      });
    },
    // The pull requests whose author has to act, each with the task and the message.
    async problems(signal) {
      const found = [];
      for (const op of handovers.current()) {
        const row = read(op.id), link = toSay(row) && row.head === op.pull.head && row.handedAt === op.handedAt && (op.tasks.find(link => !link.closed) ?? op.tasks[0]);
        if (!link) continue;
        try { found.push({ id: stuckId(row), spaceId: op.spaceId, pull: op.pull, text: toSay(row).text, task: await task(link, signal) }); }
        catch (error) { if (error.status !== 404) throw error; }
      }
      return found;
    },
    // Whether an author repairs the red branch of a repository that this text names, so nobody else has to.
    repairs: text => rows().some(row => row.problem?.kind === "main_ci_failed" && text.includes(row.id.slice(row.id.indexOf("/") + 1, row.id.lastIndexOf("#")))),
    // The author has it, or a task has it in their place.
    heard(id) {
      for (const row of rows()) if (row.unheard && !row.problem && stuckId(row) === id) save({ ...row, unheard: undefined });
    },
    // Takes a change back that is not merged yet, also not by a request that is on its way right now.
    async cancel(caller, p, signal) {
      const { repository, number } = pullLink(p.pull), row = read(`${repository}#${number}`);
      if (row?.merged && !row.cancelled) fail(409, "It is already merged and goes out with the next release.");
      if (row?.pending?.action === "merge") {
        const became = await mergeOf(handovers.byId(row.id), row, await grants.outcome(row.pending.commandId, signal));
        if (became !== "open") fail(409, became ? "It is already merged and goes out with the next release." : "It may be merged already, and nobody can tell right now. Look at its status in a few minutes.");
      }
      return handovers.cancel(caller, p, signal);
    },
    // Pending --back callbacks waiting to wake their author thread (or fall back to a task).
    async callbacks(signal) {
      const found = [];
      for (const op of handovers.current()) {
        const row = read(op.id);
        if (!row?.callback || row.callback.done || row.handedAt !== op.handedAt) continue;
        const link = op.tasks.find(item => !item.closed) ?? op.tasks[0];
        if (!link) continue;
        try {
          found.push({ id: row.callback.id, spaceId: op.spaceId, pull: op.pull, text: row.callback.text,
            why: row.callback.why, outcome: row.callback.outcome, at: row.callback.at, task: await task(link, signal) });
        } catch (error) { if (error.status !== 404) throw error; }
      }
      return found;
    },
    // Marks a callback as delivered (or fallen back to a task) and advances the task to `check` if it was only waiting on it.
    async acknowledge(id) {
      for (const op of handovers.current()) {
        const row = read(op.id);
        if (row?.callback?.id !== id || row.callback.done) continue;
        row.callback.done = true;
        save(row);
        if (row.merged?.over && (!row.release || row.release.over)) {
          await show(op, row, { state: row.lastState ?? "done", ci: row.ci, reason: row.lastReason, onlyFromWaiting: true });
        }
        return true;
      }
      return false;
    },
    close() {
      controller.abort();
      clearTimeout(timer);
    },
  };
}
