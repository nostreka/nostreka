// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { browserProtocol, serveBrowser, uploadChunk, validRequest } from "../shared/browser-protocol.mjs";
import { attemptTime, note } from "./onepassword.mjs";

const refused = reason => ({ meta: { refused: reason } });
const name = value => typeof value === "string" && value.length > 0 && value.length <= 512;
// Seszat gives up on a read after 15 seconds.
const patience = 12000;
// What a click or another action needs by itself. It is never sent if its answer would come too late.
const answerTime = 3000;

// Resolves to undefined if the promise takes longer than until `end`.
async function within(promise, end) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, end - performance.now())); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}

// Only the authenticated route supplies the caller. The worker owns the
// documents and the ordering of run, controller and storage transitions.
export function browserBroker(worker, manage, onePassword) {
  const peers = new Map(), generations = new Map();
  // Sign-ins with 1Password by tab, and what the agent hears about the last one for a minute.
  const signIns = new Map(), notes = new Map();
  // An older worker cannot fill in a form.
  if (worker.hello.fill !== true) onePassword = undefined;
  function changed() {
    for (const sessions of peers.values()) for (const session of sessions) if (session.owner && session.ready) session.notify();
  }
  // A takeover, another run or a lost connection ends a sign-in at once, and so does closing the tab.
  function endSignIns() {
    for (const attempt of signIns.values()) if (!attempt.current()) attempt.stop.abort();
  }
  function startSignIn({ tab, as, generation, ref, command }, form, { meta, bytes }, current) {
    const stop = new AbortController(), { signal } = stop;
    const host = new URL(form.origin).hostname;
    // `host` is null until a login fits.
    const attempt = { op: command.op, meta, bytes, current, stop, host: null, typed: false };
    const timer = setTimeout(() => stop.abort("late"), attemptTime);
    const ended = new Promise(resolve => signal.addEventListener("abort", resolve));
    const outcome = onePassword.signIn(form, {
      signal,
      started() { attempt.host = host; },
      async fill(values) {
        attempt.typed = true;
        return (await worker.call({ op: "fill", tab, as, generation, ref: ref + ":" + randomUUID(), ...values })).meta;
      },
    }).catch(() => attempt.host && "unsure");
    attempt.done = Promise.race([outcome, ended]).then(kind => {
      clearTimeout(timer);
      signIns.delete(tab);
      if (signal.aborted) kind = signal.reason === "late" && attempt.host ? "unsure" : undefined;
      stop.abort();
      const last = notes.get(tab);
      // The reason of the last attempt says more than that there was one.
      if (kind === "earlier" && last?.host === host && last.kind !== "done") kind = undefined;
      if (kind) attempt.entry = note(kind, host);
      if (kind && attempt.host) notes.set(tab, { host, kind, entry: attempt.entry, until: Date.now() + 60000 });
      if (attempt.typed) changed();
      return true;
    });
    signIns.set(tab, attempt);
    return attempt;
  }
  // Every command of an agent for one tab. One that meets a sign-in waits for it, but not for long.
  async function agentCall(request, current, end) {
    const { tab, command } = request;
    const read = ["inspect", "snapshot"].includes(command?.op);
    function unfinished({ op, meta, bytes, host }) {
      if (!read || command.op === "snapshot" && op !== "snapshot") return refused("busy");
      return { meta: { ...meta, ...(host && { errors: [...meta.errors ?? [], note("running", host)] }) },
        bytes: command.op === "snapshot" ? bytes : undefined };
    }
    let attempt = signIns.get(tab);
    if (attempt && !await within(attempt.done, read ? end : end - answerTime)) return unfinished(attempt);
    if (attempt && !current()) return refused("revoked");
    let reply = await (attempt && read ? within(worker.call(request), end) : worker.call(request));
    if (!reply) return unfinished(attempt);
    const { signIn: form } = reply.meta;
    delete reply.meta.signIn;
    if (!read || !onePassword || reply.meta.refused) return reply;
    for (const [old, { until }] of notes) if (Date.now() >= until) notes.delete(old);
    attempt = signIns.get(tab) ?? (URL.canParse(form?.origin) && current() ? startSignIn(request, form, { ...reply, meta: { ...reply.meta } }, current) : null);
    if (attempt) {
      const again = await within(attempt.done, end) &&
        (attempt.typed || attempt.stop.signal.reason === "closed" ?
          await within(worker.call({ ...request, ref: undefined }), end) : reply);
      if (!again) return unfinished(attempt);
      reply = again;
      delete reply.meta.signIn;
    }
    const entry = attempt?.entry ?? notes.get(tab)?.entry;
    if (entry && !reply.meta.refused) reply.meta.errors = [...reply.meta.errors ?? [], entry];
    return reply;
  }
  function connect(route, channel, current) {
    const { host: browser, device: peer, browser: assignment } = route;
    const kind = assignment?.session;
    if (route.side !== "host" || route.service !== "browser" || !!route.web !== (kind === "web") ||
        kind !== undefined && (assignment.scope !== "owner" || !["web", "mobile"].includes(kind)) ||
        assignment?.host !== browser || assignment.device !== peer || assignment.route !== route.id ||
        !["executor", "owner"].includes(assignment.scope)) return channel.close();
    const owner = assignment.scope === "owner";
    // An older worker cannot keep, list or clear sign-ins. Never offer it.
    const keptSignIns = owner && worker.hello.keptSignIns === true;
    // Seszat asks without a field when this is refused.
    const keptFields = worker.hello.keptFields === true;
    // A hand-back can name the request it answers. Seszat reads that from the tab and answers it.
    const returns = owner && worker.hello.returns === true;
    const personalTabs = owner && worker.hello.personalTabs === true;
    const runs = new Map();
    const session = { channel, owner, ready: false };
    // Each tab of a web session has its own channel. Together they are one device.
    const shared = kind === "web";
    const view = shared && worker.hello.views ? { view: randomUUID() } : {};
    const sessions = peers.get(peer) ?? new Set();
    if (!shared) for (const { channel } of [...sessions]) channel.close();
    sessions.add(session);
    peers.set(peer, sessions);
    const live = () => current() && sessions.has(session) && channel.active;
    function disconnect() {
      if (!sessions.delete(session)) return;
      if (!sessions.size && peers.get(peer) === sessions) peers.delete(peer);
      runs.clear();
      endSignIns();
      // An older worker ends the requests of every tab at once.
      if (shared && !view.view && sessions.size) return;
      void worker.call({ op: "disconnect", peer, ...view }).catch(() => worker.close());
    }
    function describe(record) {
      const row = { ...record, browser, worker: worker.id };
      if (row.private && (!owner || row.owner !== peer)) {
        row.title = null;
        row.origin = null;
        delete row.edited;
      }
      if (!owner) {
        row.owner = null;
        delete row.edited;
        delete row.idle;
      }
      return row;
    }
    async function handle(body, id, contents) {
      const arrived = performance.now();
      const { op, thread, environment, tab, generation } = body;
      if (!live()) return refused("revoked");
      if (op === "hello" && !session.ready) {
        if (body.protocol !== browserProtocol || generation !== assignment.generation) return refused("incompatible");
        session.ready = true;
        return { meta: { protocol: browserProtocol, browser, worker: worker.id, scope: assignment.scope,
          generation, placement: assignment.placement, uploads: worker.hello.uploads === true,
          ...(owner && worker.hello.describe && { describe: true }),
          ...(owner && worker.hello.signIn && { signIn: true }),
          ...(keptSignIns && { keptSignIns }),
          ...(keptFields && { keptFields }),
          ...(personalTabs && { personalTabs }),
          ...(returns && { returns }),
          ...(owner && onePassword && { onePassword: true }) } };
      }
      if (!session.ready) return refused("incompatible");
      if (!owner && (!name(environment) || !name(thread))) return refused("request");
      if (op === "catalog") {
        const { meta } = await worker.call({ op: "catalog" });
        if (!meta.catalog) return refused(meta.refused ?? "busy");
        const own = t => owner || t.peer === peer && t.thread === thread && t.environment === environment;
        const tabs = meta.catalog.tabs.filter(own).map(describe);
        // Tabs that closed on purpose. Any other missing tab is lost.
        const closed = (meta.catalog.closed ?? []).filter(own).map(t => t.tab);
        return { meta: { tabs, closed, revision: meta.catalog.revision, ...(owner && { settings: preferences }) } };
      }
      if (owner && ["status", "update", "restart"].includes(op)) {
        // Maintenance ends every device's tabs. It belongs to Fleet on a computer.
        if (kind || !manage || op === "restart" && !/^[a-f0-9]{64}$/.test(body.tabSet)) return refused("request");
        return { meta: await manage(op, body.tabSet).catch(() => ({ refused: "unavailable" })) };
      }
      if (op === "onepassword") {
        const { action, key } = body;
        if (!owner || !onePassword || !["status", "connect", "refresh", "disconnect"].includes(action) ||
            action === "connect" && (typeof key !== "string" || !key.trim() || key.length > 8192)) return refused("request");
        try {
          return { meta: { onePassword: await onePassword.manage({ action, key }) } };
        } catch { return refused("unavailable"); } finally { if (action !== "status") changed(); }
      }
      if (["stay", "signins", "signout", "signoutall"].includes(op) && !keptSignIns) return refused("request");
      const key = JSON.stringify([environment, thread]);
      if (owner && (op === "run" || op === "open")) return refused("request");
      if (op === "run") {
        if (body.run !== null && !name(body.run)) return refused("request");
        if (body.run === null && runs.get(key)?.run !== body.previousRun) return refused("revoked");
        const binding = { run: body.run };
        runs.set(key, binding);
        endSignIns();
        const result = await worker.call({ op, peer, environment, thread, run: body.run });
        if (runs.get(key) !== binding || !live()) return refused("revoked");
        const value = result.meta.generation;
        if (!body.run || value == null) runs.delete(key);
        else binding.generation = value;
        return result;
      }
      const binding = runs.get(key);
      if (!owner && (!binding || binding.run !== body.run || binding.generation == null ||
          body.execution !== binding.generation)) return refused("revoked");
      const as = owner ? { role: "owner", peer, ...view }
        : { role: "executor", peer, environment, thread, generation: binding.generation };
      const valid = () => live() && (owner || runs.get(key) === binding);
      const namespace = owner ? peer : createHash("sha256").update(JSON.stringify([peer, environment, thread])).digest("base64url");
      const ref = namespace + ":" + id;
      let request;
      if (op === "personal" && personalTabs) {
        // Placement governs executors. Every owner grant has "existing-only",
        // so changing the default Browser never disconnects the person's tabs.
        request = { op, as, url: body.url, ref };
      } else if (op === "open" && !owner) {
        if (assignment.placement !== "open" || body.assignment !== assignment.generation)
          return refused("existing-only");
        request = { op, as, url: body.url, ref };
      } else if (op === "outcome" && validRequest(body.ref)) {
        request = { op, ref: namespace + ":" + body.ref };
      } else if (op === "settings" && owner) {
        request = { op, as, revision: body.revision, ref,
          ...(body.scope !== undefined && { scope: body.scope }),
          ...(body.languages !== undefined && { languages: body.languages }),
          ...(body.timeZone !== undefined && { timeZone: body.timeZone }) };
      } else if (op === "reopen" && owner && name(tab)) {
        // A lost tab can belong to an earlier worker.
        request = { op, tab, as, ref };
      } else if (op === "signins") {
        request = { op, as };
      } else if (op === "signout" || op === "signoutall") {
        request = { op, as, ref, ...(op === "signout" && { site: body.site }) };
      } else {
        if (body.worker !== worker.id || !name(tab)) return refused("expired");
        if (!Number.isSafeInteger(generation)) return refused("controller");
        if (op === "invite" && personalTabs) {
          const target = body.target;
          if (target !== null && (!name(target?.peer) || target.peer === "@personal" ||
              !name(target.environment) || !name(target.thread))) return refused("request");
          request = { op, tab, as, generation, ref, target: target && {
            peer: target.peer, environment: target.environment, thread: target.thread } };
        } else if (op === "control" && owner) {
          const named = body.request !== undefined;
          if (named && (!returns || body.controller !== "executor" || !name(body.request) || body.request.length > 128)) return refused("request");
          request = { op, tab, as, generation, controller: body.controller, private: body.private === true, ref,
            ...(named && { request: body.request }) };
        } else if (op === "close" || op === "stay") {
          request = { op, tab, as, generation, ref };
        } else if (op === "command") {
          const command = body.command;
          const allowed = owner
            ? ["go", "point", "key", "sync", "attach", "strip", "inspect", "snapshot", "reveal", "back",
              "forward", "reload", "hover", "leave", "drag", "grab", "range", "find", "escape", "edit", "paste", "insert", "wheel",
              "select", "dialog", "upload", "login", "passkey", "popups", "menu", "image"]
            : ["go", "point", "mouseDrag", "hover", "edit", "insert", "key", "sync", "inspect", "snapshot", "select", "dialog", "wheel", "download", "upload",
              "resize", "scheme", "keep"];
          if (!command || !allowed.includes(command.op)) return refused("request");
          if (["keep", "reveal"].includes(command.op) && !keptFields) return refused("request");
          const data = command.op === "upload" && command.step === "data";
          if (data ? !contents?.length || contents.length > uploadChunk : contents) return refused("request");
          if (data) command.data = Buffer.from(contents.buffer, contents.byteOffset, contents.length).toString("base64");
          request = { op, tab, as, generation, ref, command: owner ? command : { ...command, metadataOnly: true } };
        } else return refused("request");
      }
      const { meta, bytes } = await (owner || !request.tab ? worker.call(request) : agentCall(request,
        () => valid() && (generations.get(tab) ?? generation) === generation, arrived + patience));
      if (op === "outcome") {
        const disposition = meta.outcome?.disposition;
        return { meta: { disposition: disposition === "done" ? "completed" : disposition ?? "unknown" }, valid };
      }
      if (meta.settings && meta.settings.revision >= preferences.revision) preferences = meta.settings;
      if (meta.record) {
        const record = meta.record;
        generations.set(record.tab, Math.max(generations.get(record.tab) ?? 0, record.generation));
        meta.record = describe(record);
        endSignIns();
      }
      if (meta.closed) {
        generations.delete(tab);
        signIns.get(tab)?.stop.abort("closed");
        notes.delete(tab);
      }
      // The page opened a tab. Every device of the owner looks for it now.
      if (meta.opened) changed();
      if (["control", "close", "settings", "open", "personal", "invite", "reopen", "stay", "signout", "signoutall"].includes(op) || op === "command" && !meta.refused &&
          (["go", "point", "mouseDrag", "key", "insert", "select", "dialog", "login", "passkey"].includes(request.command.op) ||
            request.command.step === "attach" || request.command.op === "grab" && request.command.step === "end")) changed();
      const usable = () => valid() && (!meta.record ||
        generations.get(meta.record.tab) === meta.record.generation);
      if (!usable()) return refused("revoked");
      if (!owner && !["snapshot", "download"].includes(request.command?.op) && bytes?.length)
        return refused("incompatible");
      return { meta, bytes, valid: usable };
    }
    session.notify = serveBrowser(channel, live, handle, disconnect);
  }
  let preferences = worker.hello.settings;
  return connect;
}
