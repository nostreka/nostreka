// SPDX-License-Identifier: MPL-2.0
import { packet } from "../shared/browser-protocol.mjs";

// The web page runs this file too. See browser-page.mjs.
const utf8 = new TextEncoder();
function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function lookup(service, descriptor, environment) {
  if (!service) fail(503, "Reconnect to the remote browser.");
  const { browser, peer, thread, worker, tab } = descriptor;
  if (service.info.worker !== worker) fail(410, "Firefox restarted. Open a new page.");
  const { meta } = await service.client.call({ op: "catalog" });
  if (!meta.tabs) fail(503, "Remote browser unavailable.");
  const record = meta.tabs.find(row => row.browser === browser && row.worker === worker &&
    row.environment === environment && row.peer === peer && row.thread === thread && row.tab === tab);
  const present = id => meta.tabs.some(row => row.worker === worker && row.tab === id);
  if (!record) throw Object.assign(new Error("This remote tab is no longer available."),
    { status: 410, finished: meta.closed?.includes(tab), present });
  const children = meta.tabs.filter(row => row.worker === worker && row.opener === tab);
  return { record, children, settings: meta.settings };
}

// Seed on connect only when unset; update on viewer open when this desktop differs.
export async function syncBrowserLocale(service, languages, force = false) {
  if (!service?.client) return null;
  const { meta } = await service.client.call({ op: "catalog" });
  const current = meta.settings;
  if (!current || !Array.isArray(current.languages) || !("timeZone" in current)) return null;
  if (!force && (current.languages.length || current.timeZone)) return current;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  const patch = {};
  if (Array.isArray(languages) && languages.length &&
      (languages.length !== current.languages.length ||
       languages.some((t, i) => t.toLowerCase() !== current.languages[i].toLowerCase()))) {
    patch.languages = languages;
  }
  if (timeZone && timeZone !== current.timeZone) patch.timeZone = timeZone;
  if (!Object.keys(patch).length) return current;
  const reply = await service.client.call({ op: "settings", ...patch, revision: current.revision });
  return reply.meta.settings ?? current;
}

export async function closeRemoteTab(service, descriptor, environment) {
  const { record } = await lookup(service, descriptor, environment);
  const { meta } = await service.client.call({ op: "close", tab: record.tab, worker: record.worker, generation: record.generation });
  if (!meta.closed) fail(409, "Could not close the remote tab.");
}

// Load a lost tab's address in a new tab. The Browser keeps that address and
// returns the same new tab when asked again.
export async function reopenRemoteTab(service, { tab }) {
  if (!service) fail(503, "Reconnect to the remote browser.");
  const { meta } = await service.client.call({ op: "reopen", tab });
  if (!meta.record) fail(["busy", "updating"].includes(meta.refused) ? 503 : 404, "Could not open this page again.");
  return meta.record.tab;
}

export async function browserRequest({ client, signal }, body) {
  signal.throwIfAborted();
  const { meta } = await client.call(body);
  signal.throwIfAborted();
  if (meta.refused) fail(503, "Browser unavailable.");
  return meta;
}

// The switcher needs the identity of a page, never its address, owner or control credentials.
export async function remoteTabCatalog(service) {
  if (service.info.scope !== "owner") fail(403, "Browser access unavailable.");
  const { tabs } = await browserRequest(service, { op: "catalog" });
  if (!Array.isArray(tabs)) fail(503, "Remote browser unavailable.");
  return tabs.map(row => catalogPage(service, row)).filter(Boolean);
}

function catalogPage(service, row) {
  const { browser, worker, peer, thread, tab, environment: environmentId } = row;
  if (browser !== service.info.browser || worker !== service.info.worker ||
      ![peer, thread, tab, environmentId].every(value => typeof value === "string" && value)) return;
  const hidden = !!row.private;
  const title = !hidden && typeof row.title === "string" ? row.title.trim() : "";
  let origin = "";
  if (!hidden && /^https?:\/\//i.test(row.origin)) {
    try { origin = new URL(row.origin).origin; } catch { /* No usable origin. */ }
  }
  return { remote: { browser, worker, peer, thread, tab }, environmentId,
    personal: row.personal === true, generation: row.generation,
    title: /^\w[\w+.-]*:\/\//.test(title) ? "" : title, origin, private: hidden,
    controller: pageHolder(service, row).controller,
    edited: !hidden && !!row.edited, idle: row.idle ?? 0 };
}

async function personalRequest({ client, info, signal, route }, body, ref) {
  if (info.scope !== "owner") fail(403, "Browser access unavailable.");
  if (!info.personalTabs) fail(426, "Update Browser.");
  signal.throwIfAborted();
  const { meta } = await client.call(body, ref);
  signal.throwIfAborted();
  const page = meta.record && catalogPage({ info, route }, meta.record);
  if (!page?.personal) fail(meta.refused === "expired" ? 410 : 409, "Remote tab unavailable.");
  return page;
}

export function personalTab(service, url, ref) {
  return personalRequest(service, { op: "personal", url }, ref);
}

export async function inviteTab(service, { remote, generation }, target, ref) {
  const { browser, worker, tab } = remote;
  if (browser !== service.info.browser || worker !== service.info.worker) fail(410, "Remote tab expired.");
  return personalRequest(service, { op: "invite", tab, worker, generation, target }, ref);
}

// The sites a Browser stays signed in to, for sign-ins.js. `keep` lets new tabs share them.
export async function keptSignIns(service, action, { site, keep } = {}) {
  const request = body => browserRequest(service, body);
  const { keptSignIns: offered } = service.info;
  if (action === "keepSignIns" && (offered || !keep)) {
    const { settings } = await request({ op: "catalog" });
    await request({ op: "settings", scope: keep ? "shared" : "thread", revision: settings.revision });
  }
  if (!offered) {
    // An older Browser cannot list sites or sign out. Somebody who shares
    // logins there must still be able to stop.
    const { settings } = await request({ op: "catalog" });
    const kept = settings.scope === "shared";
    return { available: kept, kept };
  }
  const { sites } = await request(action === "signOut" ? { op: "signout", site } :
    { op: action === "signOutAll" ? "signoutall" : "signins" });
  const { settings } = await request({ op: "catalog" });
  return { available: true, sites, kept: settings.scope === "shared" };
}

// The logins from 1Password that a Browser may use, for sign-ins.js. The key goes out once, and no reply has it.
export async function onePassword(service, { action = "status", key } = {}) {
  if (service.info.onePassword !== true) return { available: false };
  const { onePassword: state } = await browserRequest(service, { op: "onepassword", action, ...(key && { key }) });
  if (!state) fail(503, "Browser unavailable.");
  return { ...state, available: true };
}

// Who has a tab, as shared/remote-pages.mjs wants it. `returned` names the last request that a hand-back answered. An older
// Browser keeps no such note.
const pageHolder = ({ route, info }, { controller, owner, generation, private: hidden, returned }) => ({ canOperate: true, generation, private: hidden,
  controller: controller !== "owner" ? "agent" : owner === route.device ? "you" : "another-viewer",
  ...(info.returns && { returned: returned ?? null }) });
export async function pageHolders(service, tabs) {
  const { meta } = await service.client.call({ op: "catalog" });
  return (meta.tabs ?? []).filter(row => tabs.has(row.tab)).map(row => [row.tab, pageHolder(service, row)]);
}

// Two of these can wait on the host for the page to change, and four while a
// person drags something in the page. The moves of the drag take four more.
const maxOutstanding = 10;
const maxUploads = 8;
const backlog = 8 * 1024 * 1024;

// Adapt the direct Browser channel to the existing sandboxed Gecko viewer.
// There is no capture timer. Only a mounted viewer requests a patch.
export async function remoteViewer(service, descriptor, environment, signal, languages) {
  let { record, children, settings } = await lookup(service, descriptor, environment);
  const seen = new Set(children.map(row => row.tab));
  // Languages and the time zone belong to all devices. A phone or a web tab leaves them alone.
  if (!service.route.browser.session) void syncBrowserLocale(service, languages, true).catch(() => {});
  const { client, route } = service;
  const { tab, worker } = descriptor;
  const mine = (row = record) => row.controller === "owner" && row.owner === route.device;
  const frames = [];
  let terminal, waiting, control, bytes = 0, refreshing = false, dirty = false;
  let outstanding = 0, uploading = 0, room, shown, repeat = false, delivered = false;
  function release() {
    room?.resolve();
    room = null;
  }
  function publish(always = true) {
    const next = { type: "control", renderer: "gecko-v1", remoteBrowser: true,
      epoch: record.generation, generation: record.generation, private: record.private,
      ...(record.personal && { personal: true, invited: record.peer !== "@personal" }),
      ...(service.info.describe && mine() && !record.private && { describe: true }),
      ...(service.info.signIn && { signIn: true }),
      ...(service.info.keptFields && mine() && { keptFields: true }),
      // The last request answered by a hand-back of this tab, from whichever window.
      ...(service.info.returns && { returned: record.returned ?? null }),
      controller: mine() ? "you" : record.controller === "owner" ? "another-viewer" : "agent",
      interactive: mine(), canOperate: mine(), uploads: service.info.uploads === true, loginScope: record.partition === "shared" ? "shared" : "thread",
      newTabScope: settings.scope, canStay: !record.personal && service.info.keptSignIns === true, transport: service.channel.path };
    // Every click also announces a catalog change. Do not render it again.
    const text = JSON.stringify(next);
    if (!always && text === shown) return;
    shown = text;
    control = next;
    waiting?.resolve();
  }
  function apply(next, preference, always) {
    if (terminal) return;
    if (preference && preference.revision >= settings.revision) settings = preference;
    if (next && next.version >= record.version) {
      if (next.generation !== record.generation) {
        frames.length = bytes = 0;
        release();
      }
      record = next;
    }
    publish(always);
  }
  async function refresh(always = true) {
    dirty = true;
    repeat ||= always;
    if (refreshing) return;
    refreshing = true;
    try {
      while (dirty && !terminal) {
        const answer = repeat;
        dirty = repeat = false;
        const next = await lookup(service, descriptor, environment);
        apply(next.record, next.settings, answer);
        announce(next.children);
      }
    } catch (error) {
      // A sign-in window that closed itself leads back to the page behind it.
      const { opener } = record;
      if (error.finished && opener && mine() && error.present(opener)) end(4405, { opener });
      else end(error.status === 410 ? 4404 : lost());
    }
    finally { refreshing = false; }
  }
  // Tell the view about tabs its page has opened since the view began.
  function announce(rows) {
    for (const row of rows) {
      const { tab: tabId, front } = row;
      if (seen.has(tabId)) continue;
      seen.add(tabId);
      // An agent can have opened it just before this device took over.
      if (terminal || !mine() || !mine(row)) continue;
      frames.push({ type: "opened", tabId, front: front === true });
      waiting?.resolve();
    }
  }
  const unsubscribe = client.subscribe(() => void refresh(false));
  function end(code, details) {
    if (terminal) return;
    unsubscribe();
    signal.removeEventListener("abort", close);
    service.signal.removeEventListener("abort", drop);
    frames.length = bytes = 0;
    terminal = { type: "closed", code, ...details };
    waiting?.resolve();
    release();
  }
  const close = () => end(4003);
  // The view reopens by itself after 1012. Ask for that only if this session
  // has shown a page, or one that breaks its connection would reopen forever.
  const lost = () => delivered && service.signal.reason !== "revoked" ? 1012 : 4003;
  const drop = () => end(lost());
  signal.addEventListener("abort", close, { once: true });
  service.signal.addEventListener("abort", drop, { once: true });
  if (signal.aborted || service.signal.aborted) close();
  publish();
  async function read(cancel, binary = false) {
    cancel?.throwIfAborted();
    if (!terminal && !control && !frames.length) {
      const wake = waiting = Promise.withResolvers();
      const timer = setTimeout(wake.resolve, 8000);
      cancel?.addEventListener("abort", wake.resolve, { once: true });
      await wake.promise;
      clearTimeout(timer);
      cancel?.removeEventListener("abort", wake.resolve);
      waiting = null;
      cancel?.throwIfAborted();
    }
    if (terminal) return terminal;
    if (control) {
      const value = control;
      control = null;
      return value;
    }
    if (!frames.length) return null;
    const frame = frames.shift();
    if (!frame.bytes) return frame;
    bytes -= frame.bytes.length;
    release();
    if (binary) return frame;
    const { bytes: content, ...meta } = frame;
    return { ...meta, base64: Buffer.from(content.buffer, content.byteOffset, content.length).toString("base64") };
  }
  async function send(data) {
    if (terminal) fail(403, "Browser access ended.");
    const generation = record.generation;
    const target = { tab, worker, generation };
    if (data.type === "stay") {
      if (!mine() || !service.info.keptSignIns) fail(403, "Take control before keeping a sign-in.");
      const { meta } = await client.call({ ...target, op: "stay" });
      if (!meta.record || meta.refused) return refresh();
      if (hiddenHere === generation) hiddenHere = meta.record.generation;
      return apply(meta.record, meta.settings);
    }
    // A web page that was open during an update still speaks like this. Its message can have waited, and does not say
    // which control period it means. So it never ends a private one that this view did not start.
    if (data.type === "takeControl" || data.type === "releaseControl") {
      const take = data.type === "takeControl";
      if (!take && record.private && hiddenHere !== generation) fail(409, "Reload the page to hand this tab back.");
      const { changed } = await change({ take, private: data.private, epoch: generation });
      if (take && changed && data.private === true) hiddenHere = generation + 1;
      return;
    }
    if (data.type !== "gecko") fail(400, "Invalid remote browser action.");
    const { command, id, epoch } = data;
    if (generation !== epoch || !Number.isSafeInteger(id) || id < 1 || typeof command?.op !== "string") return;
    if (!mine() && (record.private || !(command.op === "attach" || command.op === "sync" && !command.scroll)))
      fail(403, "Take control before sending input.");
    // The viewer bounds its own uploads. They pass beside the commands, so
    // neither waits for the other.
    if (command.op === "upload") {
      const contents = typeof data.base64 === "string" ? Uint8Array.from(atob(data.base64), c => c.charCodeAt(0)) : undefined;
      // A list of long names must not exceed a request, which would end the channel.
      const refused = !service.info.uploads || uploading >= maxUploads ? "busy" :
        utf8.encode(JSON.stringify(command)).length > 110 * 1024 ? "files" : null;
      if (refused) return void receive({ meta: { refused } }, id, generation);
      uploading++;
      return void client.call({ ...target, op: "command", command }, undefined, contents)
        .then(result => receive(result, id, generation))
        .catch(drop)
        .finally(() => { uploading--; });
    }
    // The next command must not wait for these pixels. Commands leave in order
    // and the worker runs them in order. Hold back only a view that falls behind.
    while (outstanding >= maxOutstanding || bytes > backlog) {
      await (room ??= Promise.withResolvers()).promise;
      if (terminal || generation !== record.generation) return;
    }
    outstanding++;
    const sent = client.call({ ...target, op: "command", command });
    // The view answers this one for the person, so the viewer knows nothing about it.
    if (command.op === "passkey") track(sent);
    void sent
      .then(result => receive(result, id, generation))
      .catch(drop)
      .finally(() => { outstanding--; release(); });
  }
  // Take the page or hand it back, and tell whether Browser did that. The person decided about the page as it was
  // on screen in `epoch`. Another window can have taken it or made it private since, and handing that back would
  // show it to the agent unasked. The view can be gone before the reply, which still belongs to this one call.
  // The worker drops what still waits when the page changes hands. The viewer reports when its input has arrived,
  // and a sign-in from this computer that passes beside it is waited for here.
  const answers = new Set();
  let refusedAt = 0, hiddenHere;
  function track(sent) {
    const answer = sent.then(({ meta }) => !meta.refused, () => false).then(ok => {
      answers.delete(answer);
      if (!ok) refusedAt = Date.now();
    });
    answers.add(answer);
  }
  // `request` is what the person was asked on this page. With it the hand-back answers that question.
  // `waited` is how long ago the person handed the page back. A sign-in refused since then did not reach the page,
  // and nobody could have read about one refused a second earlier.
  async function change({ take, private: hidden, epoch, request, waited = 0 }) {
    const began = Date.now() - waited - 1000;
    if (!take && epoch === record.generation) await Promise.all(answers);
    const arrived = take || refusedAt < began;
    if (!take) refusedAt = 0;
    const { generation } = record;
    if (epoch !== generation) {
      publish();
      return { changed: false };
    }
    if (terminal || !arrived) return { changed: false, ...(!take && { unsent: true }) };
    const { meta } = await client.call({ tab, worker, generation, op: "control",
      controller: take ? "owner" : "executor", private: hidden === true,
      ...(!take && request && service.info.returns && { request }) });
    if (!meta.record || meta.refused) {
      void refresh();
      // Anything else, such as an update, leaves the page where it was.
      return { changed: false, ...(!["controller", "expired", "revoked"].includes(meta.refused) && { kept: true }) };
    }
    apply(meta.record);
    return { changed: true };
  }
  // The window sends this itself. The values and the signed answer never pass
  // through the page that shows the remote tab.
  async function signIn(epoch, command) {
    if (terminal) fail(403, "Browser access ended.");
    if (!service.info.signIn || !mine() || record.generation !== epoch) fail(409, "The remote tab changed.");
    const sent = client.call({ tab, worker, generation: record.generation, op: "command",
      command: { ...command, loginEditor: "codepoints" } });
    track(sent);
    return { refused: (await sent).meta.refused };
  }
  function receive(result, id, generation) {
    if (terminal || generation !== record.generation) return;
    const { record: next, ...meta } = result.meta;
    if (next?.generation !== undefined && next.generation !== generation ||
        ["expired", "revoked", "controller", "private"].includes(meta.refused)) {
      frames.push({ type: "gecko", id, error: "expired" });
      waiting?.resolve();
      return void refresh();
    }
    if (next && next.version >= record.version) record = next;
    delivered = true;
    const raw = packet(meta, result.bytes).subarray(4);
    bytes += raw.length;
    for (let at = 0; at < raw.length; at += 256 * 1024) {
      const slice = raw.subarray(at, at + 256 * 1024);
      frames.push({ type: "frame", gecko: id, total: raw.length, start: !at,
        more: at + slice.length < raw.length, bytes: slice });
    }
    waiting?.resolve();
  }
  return { send, change, signIn, read, close, get terminal() { return terminal; },
    get privateControl() { return !terminal && mine() && record.private; } };
}
