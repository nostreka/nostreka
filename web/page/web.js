// SPDX-License-Identifier: MPL-2.0
import { bind, publish } from "./bridge.js";
import { button, confirm, dialog, el, report, reset, tool } from "./ui.js";

const get = id => document.getElementById(id);
let slot = "nostreka.web";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const connect = document.querySelector('meta[name="connect"]').content;
const isPortal = !!document.querySelector('meta[name="portal"]');
const drafts = new Map();
let key = isPortal ? null : sessionStorage.getItem(slot);
let view, nav, current, portal, opened = false;
let generation = 0;
let loginTimer;

function gate(title, detail, ...controls) {
  get("desk").hidden = true;
  get("gate").hidden = false;
  get("heading").textContent = title;
  get("description").textContent = detail;
  get("actions").replaceChildren(...controls);
}

function resetView() {
  clearTimeout(loginTimer);
  ++generation;
  view?.controller.abort();
  view = nav = current = null;
  publish({ type: "clear" });
  reset();
  document.title = "Nostreka AI";
  get("recent").replaceChildren();
  get("shortcuts").replaceChildren();
  get("session").replaceChildren();
  get("filter").value = "";
  get("desk").hidden = true;
}

function clear(message = "") {
  resetView();
  delete get("actions").dataset.request;
  if (key && localStorage.getItem(slot) === key) localStorage.removeItem(slot);
  sessionStorage.removeItem(slot);
  sessionStorage.removeItem(slot + ".route");
  for (const name of Object.keys(sessionStorage)) if (name.startsWith(slot + ".draft.")) sessionStorage.removeItem(name);
  key = null;
  drafts.clear();
  const start = connect ? el("a", "primary", "Open Connect") : button("Request access", () => signIn(true), "primary");
  if (connect) start.href = connect;
  gate(message || "Open this host", connect ? "Sign in with Clerk in Connect and choose this computer." :
    "Approve this browser on the host to read conversations and run agents.", start);
}

async function post(action, data = {}, signal) {
  if (portal) return portal.post(action, data, signal);
  const credential = key;
  const response = await fetch("/api/" + action, {
    method: "POST", cache: "no-store", credentials: "omit", redirect: "error", signal,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential },
    body: JSON.stringify(data), referrerPolicy: "same-origin",
  });
  const result = await response.json();
  if (credential !== key) throw new DOMException("Session changed", "AbortError");
  if (!response.ok) {
    if (response.status === 401) {
      clear("Access ended");
      throw new DOMException("Access ended", "AbortError");
    }
    throw Object.assign(new Error(result.error), { status: response.status });
  }
  return result;
}

async function leave() {
  if (portal) return portal.leave();
  await post("logout");
  clear("Disconnected");
}

async function signIn(begin, ticket) {
  clearTimeout(loginTimer);
  try {
    if (ticket) key ??= localStorage.getItem(slot);
    key ??= crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true });
    sessionStorage.setItem(slot, key);
    const session = await post(begin ? "begin" : "session", { ticket });
    if (session.approved) {
      if (connect) localStorage.setItem(slot, key);
      const route = JSON.parse(sessionStorage.getItem(slot + ".route") || "{}");
      try { return await open(route); }
      catch (error) {
        if (![403, 404].includes(error.status)) throw error;
        return await open({});
      }
    }
    if (get("actions").dataset.request !== session.id) {
      const command = "./nostreka-ai web approve " + session.id;
      const copy = button("Copy", async () => {
        await navigator.clipboard.writeText(command);
        copy.textContent = "Copied";
      }, "secondary");
      gate("Approve this browser", "On the host, run this command to allow conversations and agent work for 24 hours.",
        el("div", "command row", el("code", "grow", command), copy),
        el("small", "", "Waiting for approval until " + new Date(session.expires).toLocaleTimeString([], {
          hour: "2-digit", minute: "2-digit",
        }) + "."), button("Cancel", leave));
      get("actions").dataset.request = session.id;
    }
    loginTimer = setTimeout(() => signIn(false), 2000);
  } catch (error) {
    if (error.name === "AbortError") return;
    delete get("actions").dataset.request;
    gate("Couldn’t open this host", error.status ? error.message : "Check the connection to your private network.",
      button("Try again", () => signIn(false), "primary"), button("Start over", () => clear()));
  }
}

function draftKey(route) {
  return slot + ".draft." + JSON.stringify([route.mode || "thread", route.environmentId,
    route.originRef?.source, route.originRef?.threadId ?? route.threadId ?? null,
    route.threadId ? null : route.spaceId || "personal", ...(portal ? [route.operator] : []),
    ...(route.contact ? [route.contact] : [])]);
}

function draft() {
  const saved = drafts.get(view.draft);
  if (saved) return saved;
  const { files, point } = JSON.parse(sessionStorage.getItem(view.draft + ".context") || "{}");
  return { files, point, text: sessionStorage.getItem(view.draft) || "" };
}

function edit(next) {
  drafts.set(view.draft, next);
  if (next.text) sessionStorage.setItem(view.draft, next.text);
  else sessionStorage.removeItem(view.draft);
  if (next.point || next.files?.length || view.choice) {
    // Keep File objects in this page only. A reload must not silently send without them.
    const files = next.files?.map(({ id, name, mime }) => ({ id, name, mime, missing: true }));
    sessionStorage.setItem(view.draft + ".context", JSON.stringify({ point: next.point, files, choice: view.choice }));
  } else sessionStorage.removeItem(view.draft + ".context");
}

function browse(show) {
  get("desk").classList.toggle("browse", show);
  get("side").inert = !show && matchMedia("(max-width:740px)").matches;
  if (show) get("filter").focus();
}

function recent() {
  const filter = get("filter").value.trim().toLocaleLowerCase();
  const list = get("recent");
  const groups = new Map(["Waiting for you", "Recent", "Archived"].map(title => [title, []]));
  for (const row of nav.threads) {
    const title = row.title || "Untitled";
    if (!title.toLocaleLowerCase().includes(filter)) continue;
    groups.get(row.waiting ? "Waiting for you" : row.archived ? "Archived" : "Recent").push(row);
  }
  list.replaceChildren();
  for (const [label, rows] of groups) {
    if (!rows.length) continue;
    list.append(el("h2", "", label));
    let offset = 0;
    function more() {
      for (const row of rows.slice(offset, offset + 40)) {
        const { environmentId, threadId, originRef, spaceId } = row;
        const b = button("", () => open({ environmentId, threadId, originRef, spaceId }));
        const host = nav.environments.find(h => h.environmentId === environmentId);
        const title = el("span", "truncate grow", row.title || "Untitled");
        if (originRef || nav.environments.length > 1) {
          title.append(el("small", "truncate", originRef ? "ChatGPT" : host.name));
        }
        b.append(title);
        b.title = (row.title || "Untitled") + (row.date ? " · " + new Date(row.date).toLocaleString() : "");
        if (row.waiting || row.running) b.append(el("span", row.waiting ? "dot waiting" : "dot"));
        if ((threadId && threadId === current?.threadId && environmentId === current.environmentId) ||
            (originRef && originRef.threadId === view.route.originRef?.threadId)) b.ariaCurrent = "page";
        list.append(b);
      }
      offset += 40;
      if (offset < rows.length) {
        const next = button("Show more", () => { next.remove(); more(); }, "accent");
        list.append(next);
      }
    }
    more();
  }
  if (filter && !list.childElementCount) list.append(el("p", "muted", "No matching conversations."));
}

function newConversation() {
  if (nav.environments.length < 2) return open({});
  const select = el("select");
  select.ariaLabel = "Computer";
  for (const host of nav.environments) {
    select.add(new Option(host.name + (host.ready ? "" : " · Offline"), host.environmentId));
  }
  select.value = current.environmentId;
  confirm("Choose a computer", [select], "New conversation", () => open({ environmentId: select.value }));
}

function pruneDrafts(data) {
  // A host can revoke its grant while another host's tab stays open.
  const allowed = new Set(data.environments.map(host => host.environmentId));
  for (const name of new Set([...drafts.keys(), ...Object.keys(sessionStorage)])) {
    if (!name.startsWith(slot + ".draft.")) continue;
    const [, environment] = JSON.parse(name.slice((slot + ".draft.").length).replace(/\.context$/, ""));
    if (allowed.has(environment)) continue;
    drafts.delete(name);
    sessionStorage.removeItem(name);
  }
}

function renderNav(data) {
  // A partial set of live channels is not a list of revoked grants.
  if (!portal) pruneDrafts(data);
  nav = data;
  nav.threads.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const actions = get("shortcuts");
  actions.replaceChildren(button("New conversation", newConversation, "", "add"));
  if (nav.home) {
    const contact = button("Tet", () => open({ mode: "tet" }));
    contact.prepend(Object.assign(el("img"), { src: "/tet-small.svg", alt: "", width: 21, height: 21 }));
    if (nav.unread) contact.append(el("span", "badge", nav.unread));
    const library = button("History and files", () => open({ mode: "spaces" }), "", "search");
    if (current.mode === "tet") contact.ariaCurrent = "page";
    if (current.mode === "spaces") library.ariaCurrent = "page";
    actions.append(contact);
    if (!nav.split) actions.append(library);
  }
  const unavailable = nav.environments.filter(host => !host.ready);
  const label = unavailable.length ? unavailable.map(host => host.name).join(", ") + " offline" : location.host;
  const status = el("small", "truncate grow", label);
  status.title = label;
  get("session").replaceChildren(status,
    button("Disconnect", leave));
  recent();
}

function rememberThread({ threadId, environmentId }) {
  if (!threadId || current.mode !== "thread" || view.route.originRef || view.route.threadId) return;
  const content = draft();
  drafts.delete(view.draft);
  sessionStorage.removeItem(view.draft);
  sessionStorage.removeItem(view.draft + ".context");
  Object.assign(view.route, { threadId, environmentId });
  sessionStorage.setItem(slot + ".route", JSON.stringify(view.route));
  view.draft = draftKey(view.route);
  edit(content);
}

function update(data, opening) {
  view.after = data.version;
  view.seen = data.revision;
  if (data.state) {
    current = { ...data.state, platform: "web" };
    rememberThread(current);
    if (opening) current.draft = draft();
  }
  if (data.navigation) renderNav(data.navigation);
  if (data.state && opened) publish({ type: opening ? "open" : "state", state: current });
}

function chatModesKey(environmentId) {
  return slot + ".chatModes." + environmentId;
}

async function open(route, reconnect = false) {
  const choice = ++generation;
  if (portal) portal.target(route);
  else route.environmentId ??= route.mode === "tet" || route.originRef ? nav?.homeId :
    nav?.environments.length === 1 ? nav.environments[0].environmentId : undefined;
  const saved = JSON.parse(sessionStorage.getItem(draftKey(route) + ".context") || "{}");
  const chatModes = route.environmentId && JSON.parse(localStorage.getItem(chatModesKey(route.environmentId)) || "{}");
  const { value } = await post("open", { ...route, choice: saved.choice, chatModes });
  if (choice !== generation) {
    post("close", { id: value.id }).catch(() => {});
    return;
  }
  // A standalone session learns its default host from the first open.
  if (!route.environmentId && value.state.mode === "thread" && localStorage.getItem(chatModesKey(value.state.environmentId))) {
    post("close", { id: value.id }).catch(() => {});
    return open({ ...route, environmentId: value.state.environmentId }, reconnect);
  }
  const last = view;
  last?.controller.abort();
  if (last) post("close", { id: last.id }).catch(() => {});
  route.environmentId = value.state.environmentId;
  view = { route, id: value.id, controller: new AbortController(), draft: draftKey(route), choice: saved.choice };
  sessionStorage.setItem(slot + ".route", JSON.stringify(route));
  get("gate").hidden = true;
  get("desk").hidden = false;
  browse(false);
  update(value, !reconnect);
  if (!opened) {
    await import("./app.js");
    opened = true;
  }
  if (choice === generation) void observe(view);
}

async function observe(active) {
  let offline = false;
  while (active === view) {
    try {
      const { id, after, seen, controller } = active;
      const { value } = await post("poll", { id, after, seen }, controller.signal);
      if (active !== view) break;
      update(value);
      if (offline && !value.state) publish({ type: "state", state: current });
      offline = false;
    } catch (error) {
      if (active !== view || error.name === "AbortError") return;
      if (error.status === 410) {
        try {
          await open(active.route, true);
          return;
        } catch (retry) {
          if (retry.status === 404 || retry.status === 403) {
            if (portal) return portal.unavailable(active);
            publish({ type: "clear" });
            sessionStorage.removeItem(active.draft);
            sessionStorage.removeItem(active.draft + ".context");
            drafts.delete(active.draft);
            get("recent").replaceChildren();
            get("shortcuts").replaceChildren();
            await open({}).catch(() => clear("Access ended"));
            return;
          }
        }
      }
      if (!offline && active === view) {
        publish({ type: "state", state: { ...current, offline: true } });
        get("session").querySelector("small").textContent = "Reconnecting…";
      }
      offline = true;
      await pause(2500);
    }
  }
}

function attach() {
  const pick = el("input");
  const active = view;
  pick.type = "file";
  pick.multiple = true;
  pick.onchange = () => {
    if (view !== active) return;
    addFiles(pick.files);
  };
  pick.click();
}

function addFiles(incoming) {
  const files = [...draft().files || []];
  for (const file of incoming) {
    if (file.size > 50 * 1024 * 1024) return report(new Error("Choose a file up to 50 MiB."));
    files.push({ id: crypto.randomUUID(), name: file.name, size: file.size,
      mime: file.type || "application/octet-stream", file });
  }
  edit({ ...draft(), files });
  publish({ type: "draft", draft: draft() });
}

function showFile(file) {
  const type = file.mime.split(";")[0].toLowerCase();
  const bytes = Uint8Array.fromBase64(file.base64);
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const download = el("a", "", "Save a copy");
  download.href = url;
  download.download = file.name;
  const box = dialog(file.name, download);
  box.classList.add("file-view");
  box.addEventListener("close", () => URL.revokeObjectURL(url), { once: true });
  if (/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(type)) {
    const image = el("img");
    image.alt = file.name;
    image.src = url;
    box.append(image);
  } else if (type === "text/html" || type === "application/pdf") {
    const frame = el("iframe");
    frame.title = file.name;
    frame.sandbox = "";
    if (type === "application/pdf") frame.src = url;
    else frame.srcdoc = '<meta http-equiv="Content-Security-Policy" content="default-src \x27none\x27; style-src \x27unsafe-inline\x27; img-src data:">' +
      new TextDecoder().decode(bytes);
    box.append(frame);
  } else if (type.startsWith("text/") || type === "application/json") {
    box.append(el("pre", "", new TextDecoder().decode(bytes)));
  }
}

function chooseProject() {
  const select = el("select");
  select.ariaLabel = "Project";
  const host = nav.environments.find(h => h.environmentId === current.environmentId);
  select.append(new Option("No project", ""), ...host.projects.map(p => new Option(p.title, p.id)));
  select.value = current.projectId || "";
  const active = view;
  confirm("Choose project", [select], "Use project", async () => {
    if (active !== view) throw new Error("Conversation changed.");
    const projectId = select.value || null;
    await post("call", { id: view.id, method: "project", params: { projectId } });
    if (!current.threadId) {
      view.route.projectId = projectId;
      sessionStorage.setItem(slot + ".route", JSON.stringify(view.route));
    }
  });
}

bind(async (method, params) => {
  const active = view;
  const call = async (method, params) => {
    const { value } = await post("call", { id: active.id, method, params });
    if (active !== view) throw new DOMException("View changed", "AbortError");
    return value;
  };
  switch (method) {
    case "ready": return current;
    case "draft": return edit(params);
    case "modelFavorites": {
      const name = slot + ".modelFavorites." + current.environmentId;
      const ids = new Set(JSON.parse(localStorage.getItem(name) || "[]"));
      if (params.id) {
        if (params.favorite) ids.add(params.id);
        else ids.delete(params.id);
        localStorage.setItem(name, JSON.stringify([...ids]));
      }
      return [...ids];
    }
    case "chooseModel": {
      if (params.setMode) {
        const choice = await call(method, params);
        const name = chatModesKey(current.environmentId);
        const modes = JSON.parse(localStorage.getItem(name) || "{}");
        modes[params.setMode] = choice[params.setMode];
        localStorage.setItem(name, JSON.stringify(modes));
        return;
      }
      active.choice = await call(method, params);
      edit(draft());
      return;
    }
    case "attach": return attach();
    case "attachFiles": return addFiles(params.files);
    case "send": {
      const files = [];
      for (const { name, mime, file } of params.files || []) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        files.push({ name, mime, base64: bytes.toBase64() });
      }
      if (view !== active) return;
      const sent = await call(method, { text: params.text, point: params.point, files, targetRunId: params.targetRunId });
      active.choice = null;
      rememberThread(sent);
      edit({ text: "" });
      return;
    }
    case "askMemory": {
      const sent = await call(method, params);
      active.choice = null;
      rememberThread(sent);
      edit(draft());
      return;
    }
    case "openLink": {
      const url = new URL(params.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid link.");
      window.open(url.href, "_blank", "noopener,noreferrer");
      return;
    }
    case "newThread": return open({ environmentId: current.environmentId, spaceId: params.spaceId });
    case "openTet": return open({ mode: "tet", spaceId: params.spaceId });
    case "openSpaces": return open({ mode: "spaces", spaceId: params.spaceId, section: params.section });
    case "switchSpace": {
      const content = draft();
      await open({ ...view.route, spaceId: params.spaceId });
      if (current.mode === "thread") {
        edit(content);
        publish({ type: "draft", draft: content });
      }
      return;
    }
    case "openRef": {
      const { ref, spaceId, contact } = await call("reference", { ref: params.ref });
      const focusId = ref.messageId;
      if (ref.source === "library") {
        return showFile(await call("openSaved", { id: ref.threadId, versionId: focusId }));
      }
      if (contact || ref.source === "tet") {
        return open({ mode: "tet", spaceId, focusId, originRef: ref.source === "tet" ? ref : undefined });
      }
      if (ref.source === "chatgpt") return open({ spaceId, originRef: ref, focusId });
      return open({ spaceId, environmentId: ref.environmentId, threadId: ref.threadId, focusId });
    }
    case "openSaved": case "openFile": return showFile(await call(method, params));
    case "chooseProject": return chooseProject();
    default: return call(method, params);
  }
});

get("filter").oninput = recent;
get("mobile").append(tool("Conversations", "panel", () => browse(true)),
  get("side").querySelector(".brand").cloneNode(true), tool("New conversation", "add", newConversation));
get("outside").onclick = () => browse(false);
matchMedia("(max-width:740px)").addEventListener("change", () => browse(false));
window.addEventListener("keydown", event => {
  if (event.key === "Escape" && !document.querySelector("dialog[open]")) browse(false);
});
window.addEventListener("pagehide", () => {
  if (view) {
    view.controller.abort();
    post("close", { id: view.id }).catch(() => {});
  }
  get("desk").hidden = true;
});
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
const proof = document.querySelector('meta[name="ticket"]');
if (isPortal) {
  const { connectPortal } = await import("./portal.js");
  portal = connectPortal({ gate, resetView, renderNav, open, active: () => view,
    restore(id) {
      slot = "nostreka.portal." + id;
      return JSON.parse(sessionStorage.getItem(slot + ".route") || "{}");
    },
  });
  portal.start();
} else if (proof) {
  const ticket = proof.content;
  proof.remove();
  history.replaceState(null, "", "/");
  signIn(true, ticket);
} else if (key) signIn(false);
else clear();
