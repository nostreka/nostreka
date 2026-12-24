// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { browserProtocol, serveBrowser, uploadChunk, validRequest } from "../shared/browser-protocol.mjs";

const refused = reason => ({ meta: { refused: reason } });
const name = value => typeof value === "string" && value.length > 0 && value.length <= 512;

// Only the authenticated route supplies the caller. The worker owns the
// documents and the ordering of run, controller and storage transitions.
export function browserBroker(worker, manage) {
  const peers = new Map(), generations = new Map();
  function changed() {
    for (const sessions of peers.values()) for (const session of sessions) if (session.owner && session.ready) session.notify();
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
          ...(returns && { returns }) } };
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
      if (["stay", "signins", "signout", "signoutall"].includes(op) && !keptSignIns) return refused("request");
      const key = JSON.stringify([environment, thread]);
      if (owner && (op === "run" || op === "open")) return refused("request");
      if (op === "run") {
        if (body.run !== null && !name(body.run)) return refused("request");
        if (body.run === null && runs.get(key)?.run !== body.previousRun) return refused("revoked");
        const binding = { run: body.run };
        runs.set(key, binding);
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
      const { meta, bytes } = await worker.call(request);
      if (op === "outcome") {
        const disposition = meta.outcome?.disposition;
        return { meta: { disposition: disposition === "done" ? "completed" : disposition ?? "unknown" }, valid };
      }
      if (meta.settings && meta.settings.revision >= preferences.revision) preferences = meta.settings;
      if (meta.record) {
        const record = meta.record;
        generations.set(record.tab, Math.max(generations.get(record.tab) ?? 0, record.generation));
        meta.record = describe(record);
      }
      if (meta.closed) generations.delete(tab);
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
