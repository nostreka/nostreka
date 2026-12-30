// SPDX-License-Identifier: MPL-2.0
import { button, confirm, dialog, el, hostError, locale, request, size, t, tool } from "./ui.js";

export const storageTitle = t("Storage", "Dysk");
const recreate = t("Recreate", "Utwórz ponownie");
const sleepNote = t("Files are unavailable while the computer storing them is asleep.",
  "Pliki są niedostępne, gdy komputer, na którym je zapisano, jest uśpiony.");
const missing = (root, space) => root?.online === true && space.online === false &&
  space.error === "Folder not found";
const remote = (snapshot, id) => snapshot.remoteHosts?.find(row => row.hostId === id);
const host = (snapshot, id) => id === snapshot.hostId ? snapshot.hostName || t("Local", "Lokalnie") :
  remote(snapshot, id)?.name || t("Remote", "Zdalny");
const location = (snapshot, space) => host(snapshot, space.storageHostId) + " · " + space.storageRootId + "/" + space.folderName;
const accessHint = t("Unlock Fleet with your passphrase to add access.", "Odblokuj Fleet hasłem, żeby dodać dostęp.");
const online = item => item.revoked ? t("no access", "brak dostępu") : item.online ? "online" : "offline";
const status = (root, space) => space.moving && !space.revoked ? t("Moving…", "Przenoszenie…") :
  missing(root, space) ? t("Folder not found", "Nie znaleziono folderu") : online(space);

function storageSnapshot(snapshot) {
  const roots = [...snapshot.roots];
  for (const row of snapshot.remoteHosts ?? []) {
    for (const root of row.roots ?? []) roots.push({ ...root, storageHostId: row.hostId, revoked: row.revoked,
      online: row.online && root.online, error: row.online ? root.error : undefined });
  }
  const spaces = snapshot.spaces.map(space => {
    const row = remote(snapshot, space.storageHostId);
    return space.remote && !row?.online ? { ...space, revoked: row?.revoked, online: false, error: undefined,
      logicalBytes: null, hasDataless: false, hasConflicts: false } : space;
  });
  return { ...snapshot, roots, spaces };
}

function route(transport) {
  return { direct: t("Direct", "Bezpośrednio"), relay: t("Relay", "Przekaźnik"),
    connecting: t("Connecting…", "Łączenie…") }[transport?.mode];
}

function free(root) {
  if (!root?.online) return "";
  const bytes = root.availableBytes ?? root.freeBytes;
  return bytes == null ? "" : size(bytes) + t(" free", " wolnego miejsca");
}

function relayNotice(transport) {
  if (!transport?.relayLimited || (transport.retryAt && transport.retryAt <= Date.now())) return "";
  if (!transport.retryAt) return "relay_limited";
  return "relay_limited · " + t("Retry at ", "Ponów o ") + when(transport.retryAt);
}

function when(at) {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(locale, { timeStyle: "short", dateStyle: today ? undefined : "short" });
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
    select.append(new Option(host(snapshot, root.storageHostId ?? snapshot.hostId) + " · " + root.id, String(index)));
  }
  if (selected !== null && !roots.includes(selected)) {
    const unavailable = new Option(host(snapshot, current.storageHostId) + " · " + current.storageRootId, "-1");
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
      { storageHostId: null, storageRootId: null,
        expectedHostId: snapshot.defaults.storageHostId, expectedRootId: snapshot.defaults.storageRootId };
    const destination = root ? target : snapshot.defaults;
    const move = space && (destination.storageHostId !== current.storageHostId ||
      destination.storageRootId !== current.storageRootId);
    const title = move ? t("Move files?", "Przenieść pliki?") : t("Change storage?", "Zmienić lokalizację?");
    const recovery = move && missing(rootFor(snapshot, space), space) &&
      el("small", "", t("If the original folder is still missing, only an empty Space can move.",
        "Jeśli nadal brakuje folderu źródłowego, można przenieść tylko pusty Space."));
    const path = space ? location(snapshot, { ...destination, folderName: space.folderName }) :
      host(snapshot, destination.storageHostId) + " · " + destination.storageRootId;
    confirm(title, [el("p", "", (space?.name ?? select.ariaLabel) + " → " + path), recovery, el("small", "", sleepNote)],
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
    const details = [host(snapshot, root.storageHostId ?? snapshot.hostId), online(root),
      root.online && route(root.storageHostId ? remote(snapshot, root.storageHostId)?.transport : snapshot.transport),
      root.readOnly && t("Read-only", "Tylko do odczytu"), root.error].filter(Boolean);
    list.append(el("div", "storage-row", el("div", "", el("strong", "", label + root.id),
      el("small", root.online ? "" : "warning", details.join(" · "))),
      root.online && root.totalBytes != null && el("small", "", free(root) + t(" of ", " z ") + size(root.totalBytes))));
  }
  if (owner && snapshot.backup) {
    const { error, hosts, snapshotAt, retryAt, points } = snapshot.backup;
    list.append(el("h3", "", t("Last successful backup", "Ostatnia udana kopia zapasowa")));
    if (error) list.append(el("small", "warning", retryAt
      ? t("The daily transfer limit is reached. It resets at ", "Dzienny limit transferu jest wyczerpany. Odnowi się: ") + when(retryAt) + "."
      : error === "Backup root not configured."
        ? t(error, "Nie skonfigurowano lokalizacji kopii zapasowej.")
      : error === "The storage host needs an update."
        ? t(error, "Komputer z plikami wymaga aktualizacji.")
      : error === "Keep the backup and the library side by side."
        ? t(error, "Folder kopii i folder biblioteki muszą leżeć obok siebie.") : t(error, "Kopia zapasowa niedostępna.")));
    for (const { name, at, failed } of [{ name: t("Home databases", "Bazy danych domu"), at: snapshotAt }, ...hosts]) {
      list.append(el("div", "storage-row", el("strong", "", name), el("small", failed ? "warning" : "",
        (at ? new Date(at).toLocaleString(locale) : t("Never", "Nigdy")) +
        (failed ? t(" · Last attempt failed", " · Ostatnia próba nieudana") : ""))));
    }
  }
  if (owner && snapshot.backup?.points) {
    const { at, missing, cloud } = snapshot.backup.points;
    const row = (name, at, warning) => list.append(el("div", "storage-row", el("strong", "", name), el("small", warning ? "warning" : "",
      (at ? new Date(at).toLocaleString(locale) : t("Never", "Nigdy")) + (warning ? " · " + warning : ""))));
    const lacks = n => n && t(`Files missing: ${n}`, `Brakujące pliki: ${n}`);
    list.append(el("h3", "", t("Can be restored in full", "Można odtworzyć w całości")));
    row(t("From the storage host", "Z komputera z plikami"), at, lacks(missing));
    if (cloud) row(t("From OneDrive alone", "Z samego OneDrive"), cloud.at, cloud.error === "missing"
      ? t("The folder is not in this OneDrive", "Nie ma tego folderu w tym OneDrive")
      : cloud.error ? t("OneDrive could not be checked", "Nie udało się sprawdzić OneDrive")
      : cloud.missing ? t(`Newest point still incomplete: ${cloud.missing}`, `Najnowszy punkt jeszcze niepełny, brakuje: ${cloud.missing}`) : "");
  }
  const defaults = snapshot.defaults;
  list.append(el("div", "storage-row", el("div", "", el("h3", "", t("Default storage root", "Domyślna lokalizacja")),
    el("small", "", t("New Spaces use this location. Existing Spaces stay where they are.",
      "Nowe Spaces trafią tutaj. Istniejące pozostaną na swoim miejscu."))),
    owner ? selector(snapshot, null, save) : el("span", "", host(snapshot, defaults.storageHostId) + " · " + defaults.storageRootId)),
    el("small", "storage-note", snapshot.remoteHosts?.some(row => row.revoked) ? accessHint : sleepNote),
    el("h2", "", "Spaces"));
  const archived = new Set(state.spaces.filter(s => s.archived).map(s => s.id));
  const spaces = [...snapshot.spaces].sort((a, b) => Number(b.spaceId === state.spaceId) - Number(a.spaceId === state.spaceId));
  for (const space of spaces) {
    const root = rootFor(snapshot, space);
    const details = [status(root, space), space.logicalBytes != null && size(space.logicalBytes),
      !space.online && !missing(root, space) && (root?.error || space.error),
      archived.has(space.spaceId) && t("Archived", "Zarchiwizowano")];
    const info = el("div", "", el("strong", "", space.name), el("small", "", location(snapshot, space)),
      el("small", space.online ? "" : "warning", details.filter(Boolean).join(" · ")));
    if (owner && missing(root, space)) info.append(restore(space));
    const row = el("div", "storage-row", info, owner && selector(snapshot, space, save));
    if (space.spaceId === state.spaceId) row.classList.add("current-space");
    list.append(row);
  }
  return list;
}

export function storageView(open) {
  const bar = el("div", "storage-bar row");
  const panel = el("div", "");
  let state, snapshot, revision, errorMessage, relayExpiry, generation = 0;
  const choose = open ?? (() => request("openSpaces", { spaceId: state.spaceId, section: "storage" }));
  function restore(space) {
    const root = rootFor(snapshot, space);
    const action = button(recreate, () => confirm(t("Recreate folder?", "Utworzyć folder ponownie?"), [
      el("p", "", location(snapshot, space)), el("small", "", t("This creates an empty folder. It won’t recover missing files.",
        "Powstanie pusty folder. Brakujące pliki nie zostaną odzyskane."))],
      recreate, () => save("recreateSpaceFolder", { spaceId: space.spaceId })), "accent");
    action.disabled = !root?.online || root.readOnly || space.moving;
    return action;
  }

  function showLocations(container) {
    for (const label of container.querySelectorAll("[data-space-location]")) {
      const space = snapshot?.spaces.find(s => s.spaceId === label.dataset.spaceLocation);
      label.textContent = space ? location(snapshot, space) : snapshot || state.offline || errorMessage ?
        t("Location unavailable", "Lokalizacja niedostępna") : "…";
    }
  }

  function render(error) {
    const space = snapshot?.spaces.find(s => s.spaceId === state.spaceId);
    const transport = space?.remote ? remote(snapshot, space.storageHostId)?.transport :
      snapshot?.transport ?? state.storageTransport;
    const mode = space?.online && route(transport);
    clearTimeout(relayExpiry);
    const retry = !space?.revoked && relayNotice(transport);
    const limit = el("span", "storage-limit warning", retry && retry + " · ");
    // Expire only the notice. Rebuilding settings would close an active picker.
    if (retry && transport.retryAt) relayExpiry = setTimeout(() => limit.remove(), transport.retryAt - Date.now() + 1);
    errorMessage = error;
    const root = space && rootFor(snapshot, space);
    const parts = space ? [host(snapshot, space.storageHostId), status(root, space),
      space.storageRootId + "/" + space.folderName, space.logicalBytes != null && size(space.logicalBytes),
      free(root), mode, space.revoked && accessHint] : [storageTitle, state.offline ? "offline" : error || "…"];
    const line = button(limit, choose, "storage-line", "folder");
    line.append(parts.filter(Boolean).join(" · "));
    line.title = storageTitle;
    const left = root?.availableBytes ?? root?.freeBytes;
    if (error || state.offline || space?.online === false || (root?.online && left != null && left < 1024 ** 3)) line.classList.add("warning");
    if (space?.hasDataless) line.append(el("span", "storage-count", t("Cloud only", "W chmurze") + " " + space.datalessCount));
    if (space?.hasConflicts) line.append(el("span", "storage-count warning", t("Conflicts", "Konflikty") + " " + space.conflictCount));
    bar.replaceChildren(line);
    if (space && missing(root, space) && !space.moving && state.canManageStorage) {
      line.replaceChildren(status(root, space) + " — ", el("span", "accent", t("Choose", "Wybierz")));
      bar.replaceChildren(el("div", "row storage-actions", line, "/", restore(space)),
        el("span", "storage-location", limit, [location(snapshot, space), mode].filter(Boolean).join(" · ")));
    }
    if (bar.isConnected) showLocations(bar.parentElement);
    if (panel.isConnected) showSettings();
  }

  // Everything about the place, for whoever asks. The page itself only shows what needs attention.
  function about() {
    const space = snapshot?.spaces.find(s => s.spaceId === state.spaceId), root = space && rootFor(snapshot, space);
    const transport = space?.remote ? remote(snapshot, space.storageHostId)?.transport : snapshot?.transport ?? state.storageTransport;
    const rows = space ? [[t("Computer", "Komputer"), host(snapshot, space.storageHostId) + " · " + status(root, space)],
      [t("Folder", "Folder"), space.storageRootId + "/" + space.folderName],
      [t("Size", "Rozmiar"), [space.logicalBytes != null && size(space.logicalBytes), free(root)].filter(Boolean).join(" · ")],
      [t("Connection", "Połączenie"), space.online && route(transport)]].filter(([, value]) => value) : [];
    const box = dialog(t("Where these files are kept", "Gdzie są te pliki"),
      space ? el("dl", "storage-about", ...rows.flatMap(([label, value]) => [el("dt", "", label), el("dd", "", value)])) :
        el("p", "warning", errorMessage || t("Location unavailable", "Lokalizacja niedostępna")),
      el("small", "", sleepNote), el("div", "row end", button(storageTitle, () => { box.close(); return choose(); }, "secondary")));
  }

  function showSettings() {
    panel.replaceChildren(snapshot ? settings(snapshot, state, save, restore, refresh) :
      errorMessage ? button(t("Retry", "Ponów"), refresh, "secondary") : el("p", "muted", t("Loading…", "Wczytywanie…")));
    return panel;
  }

  async function save(method, params) {
    try {
      await request(method, params);
      await refresh();
    } catch (error) {
      if (error.status === 409) {
        void refresh();
        switch (error.message) {
          case "Wait for active uploads to finish before moving this Space.":
            throw new Error(t("Wait for uploads to finish, then try again.",
              "Poczekaj na zakończenie przesyłania plików i spróbuj ponownie."));
          case "This Space is already moving to another storage root.":
          case "This Space is moving to another storage root.":
          case "Wait for Space storage moves to finish before changing the default root.":
            throw new Error(t("Wait for the move to finish, then try again.",
              "Poczekaj na zakończenie przenoszenia i spróbuj ponownie."));
          case "Source Space folder is missing; restore or reconnect it before moving storage.":
            throw new Error(t("Restore the missing folder before moving its files, or cancel and recreate an empty folder.",
              "Przywróć brakujący folder przed przeniesieniem plików albo anuluj i utwórz ponownie pusty folder."));
          case "The default storage location changed. Cancel and choose the destination again.":
            throw new Error(t(error.message, "Domyślna lokalizacja się zmieniła. Anuluj i ponownie wybierz cel."));
        }
      }
      throw error;
    }
  }

  async function refresh() {
    // The page of all Spaces has no storage of its own to ask about.
    if (document.hidden || !state || state.offline) return;
    const current = ++generation;
    try {
      const next = await request("spaceStorageStatus");
      if (current !== generation) return;
      snapshot = storageSnapshot(next);
      render();
    } catch (error) {
      if (current !== generation || error.name === "AbortError") return;
      snapshot = null;
      render(hostError(error.message));
    }
  }

  document.addEventListener("visibilitychange", refresh);
  const timer = setInterval(() => {
    if (!panel.contains(document.activeElement) && !document.querySelector("dialog[open]")) void refresh();
  }, 60000);
  return {
    bar, panel, refresh, about, showSettings, showLocations,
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
      clearTimeout(relayExpiry);
      document.removeEventListener("visibilitychange", refresh);
    },
  };
}
