// SPDX-License-Identifier: MPL-2.0
import { button, confirm, el, request, t, tool } from "./ui.js";

export const storageTitle = t("Storage", "Dysk");
const recreate = t("Recreate", "Utwórz ponownie");
const sleepNote = t("Files are unavailable while the computer storing them is asleep.",
  "Pliki są niedostępne, gdy komputer, na którym je zapisano, jest uśpiony.");
const missing = space => space.online === false && !space.remote && /folder not found/i.test(space.error);
const host = id => id || t("Local", "Lokalnie");
const location = space => host(space.storageHostId) + " · " + space.storageRootId + "/" + space.folderName;
const online = item => item.online ? "online" : "offline";
const status = space => space.moving ? t("Moving…", "Przenoszenie…") :
  missing(space) ? t("Folder not found", "Nie znaleziono folderu") : online(space);

function size(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) { bytes /= 1000; unit++; }
  return bytes.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " " + units[unit];
}

function free(root) {
  const bytes = root?.availableBytes ?? root?.freeBytes;
  return bytes == null ? "" : size(bytes) + t(" free", " wolnego miejsca");
}

function relayNotice(transport) {
  if (!transport?.relayLimited) return "";
  if (!transport.retryAt) return "relay_limited";
  const retry = new Date(transport.retryAt);
  const today = retry.toDateString() === new Date().toDateString();
  return "relay_limited · " + t("Retry at ", "Ponów o ") +
    retry.toLocaleString(undefined, { timeStyle: "short", dateStyle: today ? undefined : "short" });
}

function rootFor(snapshot, binding) {
  return snapshot.roots.find(root => root.id === binding.storageRootId &&
    (root.storageHostId ?? snapshot.hostId) === binding.storageHostId);
}

function selector(snapshot, space, save) {
  const current = space ?? snapshot.defaults;
  const select = el("select");
  select.ariaLabel = space ? storageTitle + " · " + space.name : t("Default storage root", "Domyślna lokalizacja");
  const roots = snapshot.roots.filter(root => root.online && !root.readOnly);
  const selected = space && !space.isOverride ? null : rootFor(snapshot, current);
  if (space) {
    const root = rootFor(snapshot, snapshot.defaults);
    const option = new Option(t("Default", "Domyślna") + " · " + snapshot.defaults.storageRootId, "");
    option.disabled = !root?.online || root.readOnly;
    select.append(option);
  }
  for (const [index, root] of roots.entries()) {
    select.append(new Option(host(root.storageHostId ?? snapshot.hostId) + " · " + root.id, String(index)));
  }
  if (selected !== null && !roots.includes(selected)) {
    const unavailable = new Option(host(current.storageHostId) + " · " + current.storageRootId, "-1");
    unavailable.disabled = true;
    select.append(unavailable);
  }
  const value = selected === null ? "" : String(roots.indexOf(selected));
  select.value = value;
  select.disabled = !roots.length || !!space?.moving;
  select.onchange = () => {
    const root = select.value === "" ? null : roots[Number(select.value)];
    select.value = value;
    const target = root ? { storageHostId: root.storageHostId ?? snapshot.hostId, storageRootId: root.id } :
      { storageHostId: null, storageRootId: null };
    const destination = root ? target : snapshot.defaults;
    const move = space && (destination.storageHostId !== current.storageHostId ||
      destination.storageRootId !== current.storageRootId);
    const title = move ? t("Move files?", "Przenieść pliki?") : t("Change storage?", "Zmienić lokalizację?");
    const path = space ? location({ ...destination, folderName: space.folderName }) :
      host(destination.storageHostId) + " · " + destination.storageRootId;
    confirm(title, [el("p", "", (space?.name ?? select.ariaLabel) + " → " + path), el("small", "", sleepNote)],
      move ? t("Move", "Przenieś") : t("Save", "Zapisz"), () =>
        save("setSpaceStorage", { ...target, ...(space ? { spaceId: space.spaceId } : { scope: "default" }) }));
  };
  return select;
}

function settings(snapshot, state, save, restore, refresh) {
  const owner = state.canManageStorage;
  const heading = t("Approved storage roots", "Zatwierdzone lokalizacje");
  const list = el("section", "storage-list", el("div", "row", el("h2", "grow", heading),
    tool(t("Refresh storage", "Odśwież stan dysku"), "refresh", refresh)));
  for (const root of snapshot.roots) {
    const label = root.label && root.label !== root.id ? root.label + " · " : "";
    const details = [host(root.storageHostId ?? snapshot.hostId), online(root),
      root.readOnly && t("Read-only", "Tylko do odczytu"), root.error].filter(Boolean);
    list.append(el("div", "storage-row", el("div", "", el("strong", "", label + root.id),
      el("small", root.online ? "" : "warning", details.join(" · "))),
      root.online && root.totalBytes != null && el("small", "", free(root) + t(" of ", " z ") + size(root.totalBytes))));
  }
  const defaults = snapshot.defaults;
  list.append(el("div", "storage-row", el("div", "", el("h3", "", t("Default storage root", "Domyślna lokalizacja")),
    el("small", "", t("New Spaces use this location. Existing Spaces stay where they are.",
      "Nowe Spaces trafią tutaj. Istniejące pozostaną na swoim miejscu."))),
    owner ? selector(snapshot, null, save) : el("span", "", host(defaults.storageHostId) + " · " + defaults.storageRootId)),
    el("small", "storage-note", sleepNote), el("h2", "", "Spaces"));
  const archived = new Set(state.spaces.filter(s => s.archived).map(s => s.id));
  const spaces = [...snapshot.spaces].sort((a, b) => Number(b.spaceId === state.spaceId) - Number(a.spaceId === state.spaceId));
  for (const space of spaces) {
    const editable = owner && !archived.has(space.spaceId);
    const details = [status(space), space.logicalBytes != null && size(space.logicalBytes),
      !missing(space) && space.error, archived.has(space.spaceId) && t("Archived", "Zarchiwizowano")];
    const info = el("div", "", el("strong", "", space.name), el("small", "", location(space)),
      el("small", space.online ? "" : "warning", details.filter(Boolean).join(" · ")));
    if (editable && missing(space)) info.append(restore(space));
    const row = el("div", "storage-row", info, editable && selector(snapshot, space, save));
    if (space.spaceId === state.spaceId) row.classList.add("current-space");
    list.append(row);
  }
  return list;
}

export function storageView(open) {
  const bar = el("div", "storage-bar row");
  const panel = el("div", "");
  let state, snapshot, revision, errorMessage, generation = 0;
  const choose = open ?? (() => request("openSpaces", { spaceId: state.spaceId, section: "storage" }));
  function restore(space) {
    const root = rootFor(snapshot, space);
    const action = button(recreate, () => confirm(t("Recreate folder?", "Utworzyć folder ponownie?"), [
      el("p", "", location(space)), el("small", "", t("This creates an empty folder. It won’t recover missing files.",
        "Powstanie pusty folder. Brakujące pliki nie zostaną odzyskane."))],
      recreate, () => save("recreateSpaceFolder", { spaceId: space.spaceId })), "accent");
    action.disabled = !root?.online || root.readOnly || space.moving;
    return action;
  }

  function render(error) {
    const space = snapshot?.spaces.find(s => s.spaceId === state.spaceId);
    const transport = snapshot?.transport ?? state.storageTransport;
    const mode = { direct: "Direct", relay: "Relay", connecting: t("Connecting…", "Łączenie…") }[transport?.mode];
    const retry = relayNotice(transport);
    errorMessage = error;
    const parts = space ? [location(space), status(space), space.logicalBytes != null && size(space.logicalBytes),
      free(rootFor(snapshot, space)), mode] : [storageTitle, state.offline ? "offline" : error || "…"];
    const line = button([retry, ...parts].filter(Boolean).join(" · "), choose, "storage-line", "folder");
    line.title = storageTitle;
    if (retry || error || state.offline || space?.online === false) line.classList.add("warning");
    if (space?.hasDataless) line.append(el("span", "", t("Cloud only", "W chmurze") + " " + space.datalessCount));
    if (space?.hasConflicts) line.append(el("span", "", t("Conflicts", "Konflikty") + " " + space.conflictCount));
    bar.replaceChildren(line);
    if (space && missing(space) && !space.moving && state.canManageStorage) {
      line.replaceChildren(status(space) + " — ", el("span", "accent", t("Choose", "Wybierz")));
      bar.append("/", restore(space), el("span", "truncate", [retry, location(space), mode].filter(Boolean).join(" · ")));
    }
    if (panel.isConnected) showSettings();
  }

  function showSettings() {
    panel.replaceChildren(snapshot ? settings(snapshot, state, save, restore, refresh) :
      errorMessage ? button(t("Retry", "Ponów"), refresh, "secondary") : el("p", "muted", t("Loading…", "Wczytywanie…")));
    return panel;
  }

  async function save(method, params) {
    try {
      const result = await request(method, params);
      generation++;
      snapshot = result.status ?? result;
      render();
    } catch (error) {
      if (error.status === 409) {
        void refresh();
        if (/upload/i.test(error.message)) throw new Error(t("Wait for uploads to finish, then try again.",
          "Poczekaj na zakończenie przesyłania plików i spróbuj ponownie."));
        if (/moving|moves to finish/i.test(error.message)) throw new Error(t("Wait for the move to finish, then try again.",
          "Poczekaj na zakończenie przenoszenia i spróbuj ponownie."));
      }
      throw error;
    }
  }

  async function refresh() {
    if (document.hidden || state.offline) return;
    const current = ++generation;
    try {
      const next = await request("spaceStorageStatus");
      if (current !== generation) return;
      snapshot = next;
      render();
    } catch (error) {
      if (current !== generation || error.name === "AbortError") return;
      snapshot = null;
      render(error.message);
    }
  }

  document.addEventListener("visibilitychange", refresh);
  const timer = setInterval(() => {
    if (!panel.contains(document.activeElement) && !document.querySelector("dialog[open]")) void refresh();
  }, 60000);
  return {
    bar, panel, refresh, showSettings,
    update(next) {
      state = next;
      const key = JSON.stringify([state.spaceId, state.offline, state.canManageStorage, state.accessRevision,
        state.storageTransport, state.spaces]);
      if (key === revision) return;
      revision = key;
      generation++;
      snapshot = null;
      render();
      void refresh();
    },
    dispose() {
      generation++;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    },
  };
}
