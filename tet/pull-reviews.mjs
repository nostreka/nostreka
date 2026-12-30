// SPDX-License-Identifier: MPL-2.0
// Pull requests that agents hand over for a review. Two keys of a task hold them, apart from `nostreka.now`, which many
// hands overwrite: `nostreka.pulls` says what was handed over and `nostreka.reviews` what came of it, both by link.
// A tool that merges needs nothing but these two keys.
import { taskState } from "./task-board.mjs";
import { fail } from "../shared/seszat.mjs";

const link = /^https?:\/\/([^/\s?#]+)\/([^\s?#]+?)\/(?:pull|pulls|~pulls|-\/merge_requests|pull-requests|pullrequest)\/(\d+)\/?(?:[?#]\S*)?$/;
const commit = /^[0-9a-f]{40,64}$/;
const verdicts = new Set(["started", "ok", "faults", "skipped", "unavailable"]);
const LONGEST = 8000;
// Keep the original URL as the task key. Identity ignores tails, default ports, spelling of the pull path,
// and on GitHub, repository case. A different forge may distinguish case.
function parseLink(value) {
  if (typeof value !== "string" || value.length > 1000 || !link.test(value.trim()) || !URL.canParse(value)) return;
  const address = new URL(value);
  const [, , path, number] = link.exec(address.href) ?? [];
  if (!path || address.username || address.password || !Number.isSafeInteger(Number(number))) return;
  const repo = address.host === "github.com" ? path.toLowerCase() : path;
  return { url: value.trim().replace(/[?#].*$/, "").replace(/\/$/, ""), repository: `${address.host}/${repo}`, number: Number(number) };
}
export const isPullLink = value => !!parseLink(value);
export function pullLink(value) {
  return parseLink(value) ?? fail(400, "Give the full link of the pull request.");
}
export function headOf(value) {
  if (typeof value !== "string" || !commit.test(value)) fail(400, "Give the full hash of the newest commit.");
  return value;
}

const record = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const words = value => typeof value === "string" && value.trim() ? value.trim().slice(0, LONGEST) : undefined;
const instant = value => Number.isNaN(Date.parse(value)) ? undefined : new Date(value).toISOString();

// What was handed over for a task. `review` is about this version, `before` about an earlier one.
export function pullsOf(metadata) {
  const reviews = record(metadata?.["nostreka.reviews"]);
  return Object.entries(record(metadata?.["nostreka.pulls"])).flatMap(([url, entry]) => {
    if (!isPullLink(url) || !commit.test(entry?.head)) return [];
    const { head, thread, by, merges } = entry, at = instant(entry.at);
    const said = record(reviews[url]);
    const found = commit.test(said.head) && verdicts.has(said.verdict) &&
      { head: said.head, verdict: said.verdict, text: words(said.text), at: instant(said.at) };
    const id = value => typeof value === "string" && value ? value : undefined;
    return [{ url, head, at, thread: id(thread), by: id(by), merges: words(merges), note: words(entry.note),
      ...(found && { [found.head === head ? "review" : "before"]: found }) }];
  });
}
// The handover is removed on merge. Delivery keeps the outcome on the same task.
// Project only display fields: the review worker's notes and thread IDs stay here.
const deliveryStates = new Set(["queued", "stopped", "merged", "done", "cancelled"]);
const short = value => words(value)?.slice(0, 250);
function validZone(zone) {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
}
function scheduleOf(value) {
  const { zone, everyHours, nightlyHour, phone } = record(value);
  if (typeof zone !== "string" || zone.length > 80 || !validZone(zone)) return;
  if (everyHours === undefined && phone === true) return { zone, phone };
  if (!Number.isInteger(everyHours) || everyHours < 1 || everyHours > 24) return;
  return { zone, everyHours, ...(Number.isInteger(nightlyHour) && nightlyHour >= 0 && nightlyHour < 24 && { nightlyHour }),
    ...(phone === true && { phone }) };
}

export function deliveryOf(metadata) {
  const delivery = record(metadata?.["nostreka.delivery"]);
  const pulls = new Map();
  if (Array.isArray(delivery.pulls)) for (const item of delivery.pulls.slice(0, 100)) {
    const { url, state, head, ci, review, places, destinations } = record(item);
    if (!isPullLink(url) || url.length > 1000 || !deliveryStates.has(state) || !instant(item.at)) continue;
    const merged = state === "merged" || state === "done" || !!instant(item.mergedAt);
    const dests = Array.isArray(destinations) ? destinations.slice(0, 20).flatMap(entry => {
      const place = short(entry?.place), kind = ["published", "installed", "deployed"].includes(entry?.kind) ? entry.kind : undefined;
      return place && kind ? [{ place, kind, ...(instant(entry.at) && { at: instant(entry.at) }) }] : [];
    }) : undefined;
    pulls.set(url, {
      url, state, at: instant(item.at), head: commit.test(head) ? head : undefined,
      ci: ["passed", "pending", "failed"].includes(ci) ? ci : undefined,
      review: verdicts.has(review) ? review : undefined, reviewedAt: instant(item.reviewedAt),
      mergedAt: instant(item.mergedAt), reason: short(item.reason),
      places: Array.isArray(places) ? places.slice(0, 20).map(short).filter(Boolean) : undefined,
      ...(dests?.length && { destinations: dests }),
      releasedAt: merged ? instant(item.releasedAt) : undefined, version: short(item.version),
    });
  }
  for (const { url, at, head } of pullsOf(metadata)) {
    const previous = pulls.get(url);
    if (!previous || (previous.head !== head && Date.parse(at) > Date.parse(previous.at)))
      pulls.set(url, { url, head, at, state: "queued" });
  }
  if (!pulls.size) return;
  const reviews = record(metadata?.["nostreka.reviews"]);
  for (const row of pulls.values()) {
    const result = reviews[row.url];
    if (!row.head || row.head !== result?.head || !verdicts.has(result.verdict)) continue;
    if (Date.parse(result.at) < Date.parse(row.reviewedAt)) continue;
    row.review = result.verdict;
    row.reviewText = words(result.text);
    row.reviewedAt = instant(result.at);
  }
  return { pulls: [...pulls.values()], schedule: scheduleOf(delivery.schedule) };
}

export const polish = (...texts) => texts.some(text => /[ąćęłńśźż]/i.test(text ?? ""));

export const held = issue => ["paused", "decide", "answered"].includes(taskState(issue).stage);
const humanAccept = issue => {
  const now = issue.metadata?.["nostreka.now"];
  return now?.state === "accept" && !["Przejrzane i gotowe do scalenia.", "Reviewed and ready to merge."].includes(now.text);
};

// Hands a version over. The same one again changes nothing, so a repeat after a lost answer starts no second review.
export const handing = (url, entry) => ({ issue, metadata, pulls }) => {
  if (issue.status !== "open") fail(409, "This task is closed. Name an open one, or give a title for a new one.");
  if (pulls.some(pull => pull.url === url && pull.head === entry.head)) return;
  const patch = { "nostreka.pulls": { ...record(metadata["nostreka.pulls"]), [url]: entry } };
  if (!held(issue) && !humanAccept(issue)) patch["nostreka.now"] = handedNow(url, entry, issue.title, metadata["nostreka.now"]?.text);
  return patch;
};
export const handedNow = (url, { at }, ...texts) => ({ state: "review", at, ...(polish(...texts) ?
  { text: "Zmiana jest gotowa. Świeży agent przegląda PR.", next: `Po dobrym wyniku PR będzie gotowy do scalenia: ${url}` } :
  { text: "The change is ready. A fresh agent reviews the pull request.", next: `After a good review it is ready to merge: ${url}` }) });

// Records a verdict for the version that was handed over, and what it means for the task. A reviewer's word stands: what the
// home notes on its own, or a late start, never replaces it. A tool that merges keeps the state of the task itself. `automatic`
// says that the person lets the home merge it, `reported` that they read a daily report and are not asked about failed tries.
export const judging = (url, review, automatic, reported) => ({ issue, metadata, pulls }) => {
  const pull = pulls.find(pull => pull.url === url);
  if (!pull) return;
  const said = ["ok", "faults"].includes(review.verdict);
  if (pull.head !== review.head) {
    if (!said) return;
    fail(409, `The pull request was handed over again at commit ${pull.head}. Read what has changed since and record your verdict for that one.`);
  }
  if (!said && pull.review && !(pull.review.verdict === "started" && review.verdict !== "started")) return;
  const patch = { "nostreka.reviews": { ...record(metadata["nostreka.reviews"]), [url]: review } };
  if (pull.merges || held(issue) || humanAccept(issue) || review.verdict === "started") return patch;
  const pl = polish(issue.title, metadata["nostreka.now"]?.text), { at } = review, links = pulls.map(pull => pull.url).join("\n");
  if (review.verdict === "faults") return { ...patch, "nostreka.now": { state: "working", at,
    text: pl ? "Przegląd znalazł błędy. Autor je poprawia." : "The review found faults. The author repairs them." } };
  if (reported && review.verdict === "unavailable") return { ...patch, "nostreka.now": { state: "working", at,
    text: pl ? "Trzy próby przeglądu tego PR-a się nie udały." : "Three tries to review this pull request came to nothing.",
    next: pl ? `Zlecić przegląd osobno i zapisać wynik.\n${url}` : `Have it reviewed separately and record the verdict.\n${url}` } };
  if (!said) return { ...patch, "nostreka.now": { state: "decide", at,
    text: pl ? `Nikt nie przejrzał tego PR-a: ${review.verdict === "skipped" ? "przeglądy są tu wyłączone" : "trzy próby się nie udały"}.` :
      `Nobody has reviewed this pull request: ${review.verdict === "skipped" ? "reviews are off here" : "three tries came to nothing"}.`,
    next: pl ? `Scalić bez przeglądu czy zlecić przegląd osobno? Polecam zlecić.\n${url}` : `Merge it without a review, or have it reviewed separately? I recommend the review.\n${url}`,
    options: pl ? ["Zleć przegląd", "Scal bez przeglądu"] : ["Have it reviewed", "Merge without a review"] } };
  if (pulls.some(pull => pull.url !== url && pull.review?.verdict !== "ok")) return patch;
  if (automatic) return { ...patch, "nostreka.now": { state: "waiting", at, text: pl ? "Przejrzane. Nostreka scali PR, gdy przejdzie CI." : "Reviewed. Nostreka merges it once the checks pass." } };
  return { ...patch, "nostreka.now": { state: "accept", at, text: pl ? "Przejrzane i gotowe do scalenia." : "Reviewed and ready to merge.",
    next: pl ? `Scal, a potem odbierz zadanie:\n${links}` : `Merge, then accept the task:\n${links}` } };
};

export const settled = pull => !!pull.review && pull.review.verdict !== "started";
