// SPDX-License-Identifier: MPL-2.0
// Signs an agent's page in with a login from 1Password. Agents, clients and
// logs never get the key or a value. Every request to 1Password is counted on
// disk first, because the whole account shares a small daily allowance.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";

const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const limit = 500;
const readTime = 10_000, fillTime = 15_000;
export const attemptTime = 40_000;
const iso = time => time ? new Date(time).toISOString() : null;

function write(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + ".tmp";
  rmSync(temp, { force: true });
  const handle = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(handle, JSON.stringify(value));
    fsyncSync(handle);
  } finally { closeSync(handle); }
  renameSync(temp, file);
}

// The file is the only count, so neither a restart nor a second reader starts from zero.
function requestLog(file) {
  function read() {
    try {
      const { times, pausedUntil } = JSON.parse(readFileSync(file, "utf8"));
      if (![...times, pausedUntil].every(Number.isFinite)) throw new Error("Invalid request log.");
      return { times: times.filter(time => time > Date.now() - day).sort((a, b) => a - b), pausedUntil };
    } catch (error) {
      if (error.code === "ENOENT") return { times: [], pausedUntil: 0 };
      // Nobody knows how many went out. Wait until they no longer count.
      const unknown = { times: [], pausedUntil: Date.now() + day };
      try { write(file, unknown); } catch {}
      return unknown;
    }
  }
  function state() {
    const { times, pausedUntil } = read();
    const until = Math.max(pausedUntil, times.length < limit ? 0 : times.at(-limit) + day);
    return { used: times.length, until: until > Date.now() ? until : 0 };
  }
  function add() {
    const { times, pausedUntil } = read();
    try { write(file, { times: [...times, Date.now()], pausedUntil }); } catch { return false; }
    return true;
  }
  return {
    state,
    add,
    // Returns true once the request is on disk. A failed write refuses it.
    take: () => !state().until && add(),
    // `headers` are Retry-After and RateLimit-Reset: seconds, a Unix time or a date.
    // A server that wants more than a day says so again after one request.
    pause(headers) {
      const now = Date.now();
      const times = headers.map(value => {
        const number = value?.trim() ? Number(value) : NaN;
        return Number.isNaN(number) ? Date.parse(value) : (number > 1e9 ? 0 : now) + number * 1000;
      });
      const named = Math.max(...times.filter(time => time > now));
      const until = Number.isFinite(named) ? Math.min(named, now + day) : now + day;
      const { times: sent, pausedUntil } = read();
      // On a full disk take() refuses as well.
      try { write(file, { times: sent, pausedUntil: Math.max(pausedUntil, until) }); } catch {}
    },
  };
}

// 2 for the same host, 1 for the same registrable domain, 0 if the login doesn't fit.
function fit(login, origin, site) {
  const page = URL.parse(origin);
  if (page?.protocol !== "https:") return 0;
  return Math.max(0, ...login.websites.map(({ origin: saved, anywhere }) => {
    const { hostname, port } = new URL(saved);
    if (port !== page.port) return 0;
    if (hostname === page.hostname) return 2;
    return anywhere && site && (hostname === site || hostname.endsWith("." + site)) ? 1 : 0;
  }));
}
const fits = (login, form) => fit(login, form.target, form.targetSite) && fit(login, form.origin, form.site);

const takeOver = "Ask the owner to take over this tab and sign in.";
const sentences = {
  done: host => `Signed in to ${host} with the login from 1Password.`,
  refused: host => `The login from 1Password for ${host} was refused. ${takeOver} The login in 1Password may need an update.`,
  check: host => `${host} wants a code or a check that the login from 1Password can't answer. ${takeOver}`,
  several: host => `Several logins in 1Password fit ${host}, so none was used. ${takeOver}`,
  limit: host => `The browser reached its request limit for 1Password and can't sign in to ${host}. ${takeOver}`,
  silent: host => `The browser couldn't get the login for ${host} from 1Password. ${takeOver}`,
  unsure: host => `The browser couldn't finish signing in to ${host} with the login from 1Password. ${takeOver}`,
  earlier: host => `The browser tried to sign in to ${host} with 1Password a moment ago. Reload the page. If it still asks for a sign-in, ask the owner to take over this tab and sign in.`,
  running: host => `The browser is signing in to ${host} with the login from 1Password. Read the page again in a moment.`,
};
export const note = (kind, host) => ({ level: ["done", "running"].includes(kind) ? "info" : "warn",
  text: sentences[kind](host), timestamp: new Date().toISOString() });

// `sdk` lets a test stand in for the library.
export function onePassword(home, sdk = "@1password/sdk") {
  const file = join(home, "userdata/secrets/onepassword.json");
  const log = requestLog(join(home, "userdata/secrets/onepassword-requests.json"));
  const threads = new Set(), busy = new Set();
  let saved = null, reading, changes = 0;
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch {}
  if (!saved?.key) saved = null;

  // Resolves to what onepassword-read.mjs found or to a `problem`.
  function ask(key, login, signal) {
    if (log.state().until) return { problem: "limit" };
    return new Promise(resolve => {
      const thread = new Worker(new URL("./onepassword-read.mjs", import.meta.url),
        { workerData: { key, login, sdk }, env: {}, execArgv: [], stdout: true, stderr: true });
      let ended = false;
      function finish(answer) {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        threads.delete(cancel);
        void thread.terminate();
        // A request that could not be recorded is refused too, without a limit.
        if (answer.problem === "limit" && !log.state().until) answer = { problem: "offline" };
        resolve(answer);
      }
      const cancel = () => finish({ problem: "offline" });
      const timer = setTimeout(cancel, readTime);
      threads.add(cancel);
      signal?.addEventListener("abort", cancel, { once: true });
      thread.on("message", message => {
        if (message.paused) log.pause(message.paused);
        else if (message.repeated) log.add();
        else if (message.request) { if (!ended) thread.postMessage(log.take()); }
        else finish(message);
      });
      thread.on("error", cancel);
      thread.on("exit", cancel);
    });
  }

  function status() {
    const { used, until } = log.state();
    const sites = (saved?.logins ?? []).flatMap(({ title, websites }) =>
      [...new Set(websites.map(({ origin }) => new URL(origin).hostname))].map(site => ({ site, title })));
    return { connected: !!saved, vaults: saved?.vaults ?? [], sites, readAt: iso(saved?.readAt),
      requests: { used, limit }, pausedUntil: iso(until),
      problem: until ? "limit" : saved?.problem ?? (saved && !sites.length ? "empty" : null) };
  }

  // Everyone who needs the list at the same time shares one read.
  function readList() {
    return reading ??= (async () => {
      const state = saved;
      state.triedAt = Date.now();
      write(file, state);
      const { problem, vaults, logins } = await ask(state.key);
      if (saved !== state) return false;
      // status() works out a limit by itself.
      if (problem) state.problem = problem === "limit" ? state.problem : problem;
      else Object.assign(state, { vaults, logins, readAt: Date.now(), problem: null });
      write(file, state);
      return !problem;
    })().finally(() => { reading = undefined; });
  }

  async function connect(key) {
    const change = ++changes;
    const { problem, vaults, logins } = await ask(key);
    if (change !== changes) return status();
    if (problem) return { ...status(), problem };
    const now = Date.now();
    const next = { key, vaults, logins, readAt: now, triedAt: now, problem: null, marks: {}, tries: {} };
    write(file, next);
    saved = next;
    return status();
  }
  async function refresh() {
    if (saved && await readList()) {
      Object.assign(saved, { marks: {}, tries: {} });
      write(file, saved);
    }
    return status();
  }
  function disconnect() {
    changes++;
    saved = null;
    for (const cancel of threads) cancel();
    rmSync(file + ".tmp", { force: true });
    rmSync(file, { force: true });
    return status();
  }

  // One attempt per origin in half an hour. The mark is on disk before anything else happens.
  function claim(origin) {
    for (const [old, at] of Object.entries(saved.marks)) if (Date.now() - at >= 30 * minute) delete saved.marks[old];
    if (saved.marks[origin]) return false;
    saved.marks[origin] = Date.now();
    write(file, saved);
    return true;
  }

  // A login has one password for all its sites, so it rests on all of them. `times` says when the
  // password went out without a success. Not every site shows clearly that it refused one.
  function resting(id) {
    const { times = [], refused } = saved.tries[id] ?? {}, now = Date.now();
    if (now - refused < day) return "refused";
    const recent = times.filter(time => now - time < day);
    if (recent.length >= 3 || now - recent.at(-1) < 30 * minute) return "earlier";
  }

  // Returns the kind of sentence for the agent, or nothing if 1Password has no login for this page.
  // `started` hears that a login fits. `fill` types into the page. The caller ends it after attemptTime.
  async function signIn(form, { signal, started, fill }) {
    const end = performance.now() + attemptTime, left = () => end - performance.now();
    const state = saved, current = () => saved === state && !signal.aborted;
    if (!state) return;
    if (!state.logins.some(login => fit(login, form.origin, form.site)) &&
        Date.now() - state.triedAt >= hour && !log.state().until) {
      await readList();
      if (!current()) return;
    }
    const matches = state.logins.filter(login => fits(login, form));
    const best = Math.max(...matches.map(login => fits(login, form)));
    const [login, other] = matches.filter(login => fits(login, form) === best);
    if (!login) return;
    if (other) return "several";
    if (log.state().until) return "limit";
    const id = `${login.vault}/${login.id}`, rest = resting(id);
    if (rest) return rest;
    if (busy.has(id) || !claim(form.origin)) return "earlier";
    const claimed = new Set([form.origin]);
    busy.add(id);
    try {
      started();
      const { problem, values } = await ask(state.key, login, signal);
      if (!current()) return;
      if (problem === "limit") return "limit";
      state.problem = problem ?? null;
      write(file, state);
      if (problem) return "silent";
      // The password and the code go out once each. A second page can ask for the user name again, and
      // a code field that appears beside the password needs the password with it.
      const sent = new Set();
      let tried;
      for (let round = 0; ; round++) {
        const { fields, origin, target } = form;
        const newCode = fields.includes("otp") && !sent.has("otp");
        if (sent.has("password") && fields.includes("password") && !newCode) {
          state.tries[id] = { ...state.tries[id], refused: Date.now() };
          write(file, state);
          return "refused";
        }
        if (round === 3 || !fields.length || !fits(login, form) ||
            !fields.every(field => values[field] && (field === "username" || newCode || !sent.has(field)))) return "check";
        if (!claimed.has(origin) && !claim(origin)) return "earlier";
        claimed.add(origin);
        if (left() < fillTime) return "unsure";
        if (fields.includes("password") && !tried) {
          // On disk before the password leaves, so that every ending but a success counts, even a crash.
          tried = Date.now();
          const times = state.tries[id]?.times?.filter(time => tried - time < day) ?? [];
          state.tries[id] = { times: [...times, tried] };
          write(file, state);
        }
        for (const field of fields) sent.add(field);
        const { filled, signIn } = await fill({ origin, target,
          values: Object.fromEntries(fields.map(field => [field, values[field]])) });
        if (!current()) return;
        if (!filled) return "unsure";
        if (!signIn && !tried) return "check";
        if (!signIn) {
          // Read again may have cleared it meanwhile.
          const times = state.tries[id]?.times?.filter(time => time !== tried) ?? [];
          state.tries[id] = { times };
          write(file, state);
          return "done";
        }
        form = signIn;
      }
    } finally { busy.delete(id); }
  }

  return {
    signIn,
    manage: ({ action, key }) => action === "connect" ? connect(key.trim()) : action === "refresh" ? refresh() :
      action === "disconnect" ? disconnect() : status(),
  };
}
