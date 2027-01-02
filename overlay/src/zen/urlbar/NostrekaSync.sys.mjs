// SPDX-License-Identifier: MPL-2.0
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  agreeLocalMove, allHosts, broker, canSwitch, chooseAfterRestart, completeLocalMove, connectRoutes, ensureClient, draftOperators, host, localMove, localOperator, localOperators,
  managed, moveLocalHosts, protectLocal, readLocal, setDesktopName, usingConnect, withdrawHost,
} from "./NostrekaHost.sys.mjs";
import { Connect, fleetHosts, phraseKind } from "./NostrekaConnect.sys.mjs";
import {
  apply, checkedItems, checkSidebar, collect, hasProtectedSidebar, isEmpty, merge,
} from "./NostrekaSidebar.sys.mjs";
import {
  collections, grantCollection, readCollection,
  revokeCollection, writeCollection,
} from "./NostrekaSharing.sys.mjs";
import { applyPlaces, collectPlaces, mergePlaces, observePlaces } from "./NostrekaPlaces.sys.mjs";
import { applySettings, mergeSettings, observeSettings, settingsCollector } from "./NostrekaSettingsSync.sys.mjs";
import { canonicalJSON } from "resource:///modules/zen/ZenSpacesSyncModel.sys.mjs";

export const statusTopic = "nostreka-connect-changed";
export const guidanceRevokedTopic = "nostreka-guidance-revoked";
const same = (a, b) => canonicalJSON(a) === canonicalJSON(b);
const file = PathUtils.join(PathUtils.profileDir, "nostreka-connect-device.json");
// Lock can delete this immediately, even during a queued profile write or shutdown.
const unlockFile = PathUtils.join(PathUtils.profileDir, "nostreka-fleet-unlock.json");
// A server this profile left keeps its enrollment and saved unlock together, in a file under its address.
const leftFile = origin => file.replace(/json$/, encodeURIComponent(origin) + ".json");

const idleService = Cc["@mozilla.org/widget/useridleservice;1"].getService(Ci.nsIUserIdleService);
const restAfter = 5 * 60;

const system = Services.appinfo.OS === "Darwin" ? "macOS" : "Linux";

function statusKey({ version, instance, status, devices, routes, sidebar, manager, stun, replacement, oldFleets, newFleet }) {
  return JSON.stringify([version, instance, status, devices, routes, sidebar, manager, stun, replacement, oldFleets, newFleet]);
}

function homeOperator(route) {
  return route.service === "tet" ? route.host : route.service === "tools" ? route.device : null;
}

class SidebarSync {
  #client;
  #legacyManager;
  #local;
  #latest;
  #loading;
  #watch;
  #timer;
  #queue = Promise.resolve();
  #queued = 0;
  #dirty = false;
  #attached = false;
  #ticket;
  #watchingLink = false;
  #instance;
  #changesPending = false;
  #collecting = false;
  #deferredThreads = [];
  #stopping = false;
  #roster = [];
  #fleetEvents = [];
  #replacement = null;
  #oldFleets = [];
  #newFleetSupported = false;
  #freshClient = null;
  #checkingMoves = null;
  #moveCode = null;
  #sought = new Set();
  #routes = [];
  #editors = [];
  #changes = new Set();
  #verified;
  #statusKey;
  #refreshing;
  #stopPlaces;
  #resting = false;
  #behind = false;
  #stopSettings;
  #applyingCollection;
  #watchingNetwork = false;
  #failures = 0;
  #working = false;
  #left = new Map();

  status = "off";
  pairingError = false;
  #fleet;
  #remembered;
  #vaultRevision;
  #offlineVault;
  #separateOwner;
  #localGrant;
  #directGrants;
  #directPaths = {};
  #desktopHosts = new Map();
  #needs = [];
  desktopHost(id) {
    const route = this.#desktopHosts.get(id);
    const fleet = this.fleet;
    return fleet && route?.owner === fleet.owner && route.device === fleet.recipient &&
      this.#routes.some(r => r.id === id && !r.pending && r.host === route.host && r.device === route.device)
      ? route.host : undefined;
  }
  // Why this browser asks for the passphrase. The notice stays away once dismissed, Fleet keeps asking.
  get phraseNeeds() { return this.passphraseChanged ? ["changed"] : this.fleet ? this.#needs : []; }
  get phraseNotice() {
    const needs = this.phraseNeeds;
    return String(needs) === this.#local?.dismissedNeeds ? [] : needs;
  }
  dismissPhraseNeeds() {
    return this.#run(async () => {
      this.#local.dismissedNeeds = String(this.phraseNeeds);
      await this.#save();
      this.#status(this.status);
    });
  }
  get canUnlockLocal() { return !managed && this.connected && !this.#local.denied && !!(this.#local.localGrant || this.#local.directGrants); }
  get localUnlocked() { return !!(this.#localGrant || this.#directGrants) && !this.fleet; }
  hasLocalHost(id) { return this.#localGrant?.id === id; }
  get directPaths() { return { ...this.#directPaths }; }
  directSettingsFor(hostId) {
    const entry = this.#local?.directHosts?.[hostId];
    return {
      enabled: entry?.enabled !== false,
      custom: typeof entry?.custom === "string" ? entry.custom : "",
      learned: Array.isArray(entry?.learned) ? entry.learned : [],
    };
  }
  async setDirectEnabled(hostId, enabled) {
    if (!this.#local || !hostId) return;
    const hosts = (this.#local.directHosts ??= {});
    const prev = hosts[hostId] ?? { enabled: true, custom: "", learned: [], lastWorked: null };
    hosts[hostId] = { ...prev, enabled: !!enabled };
    await this.#save();
    if (!managed) await broker("directConfig", { hosts: { [hostId]: hosts[hostId] } }).catch(() => {});
    Services.obs.notifyObservers(null, statusTopic);
  }
  async setDirectCustomAddress(hostId, address) {
    if (!this.#local || !hostId) return;
    const hosts = (this.#local.directHosts ??= {});
    const prev = hosts[hostId] ?? { enabled: true, custom: "", learned: [], lastWorked: null };
    hosts[hostId] = { ...prev, custom: String(address ?? "").trim() };
    await this.#save();
    if (!managed) await broker("directConfig", { hosts: { [hostId]: hosts[hostId] } }).catch(() => {});
    Services.obs.notifyObservers(null, statusTopic);
  }
  directStateChanged(event) {
    if (!event || !this.#local) return;
    if (event.type === "paths") {
      this.#directPaths = event.paths ?? {};
      Services.obs.notifyObservers(null, statusTopic);
      return;
    }
    if (event.type === "learned" && event.hostId && Array.isArray(event.addresses)) {
      const hosts = (this.#local.directHosts ??= {});
      const prev = hosts[event.hostId] ?? { enabled: true, custom: "", learned: [], lastWorked: null };
      hosts[event.hostId] = { ...prev, learned: event.addresses };
      void this.#save().catch(() => {});
      return;
    }
    if (event.type === "worked" && event.hostId && event.address) {
      const hosts = (this.#local.directHosts ??= {});
      const prev = hosts[event.hostId] ?? { enabled: true, custom: "", learned: [], lastWorked: null };
      hosts[event.hostId] = { ...prev, lastWorked: event.address };
      void this.#save().catch(() => {});
    }
  }
  #unlock = new AbortController();
  get autoUnlock() { return this.#local?.autoUnlock !== false; }
  get localPair() { return this.#local?.pair; }
  verifiedOperator(id, services) {
    const entry = this.#local?.operators?.[id];
    const device = this.#roster.find(d => d.id === id && d.operator && !d.pending && !d.blocked && d.approvedBy === this.#client?.id);
    return !!entry && typeof entry === "object" && !!device &&
      entry.publicKey === device.publicKey && same(entry.services, services);
  }
  get services() { return this.#routes; }
  isContactOnly(id) { return this.#client?.isContactOnly(id) === true; }
  canGrantServices(choices) {
    const active = this.#routes.filter(r => !r.pending);
    return new Set([...active, ...choices].map(homeOperator).filter(Boolean)).size <= 1;
  }
  get tetRouteId() { return this.#local?.tetRouteId; }
  // Reading the shared data and merging tabs into it are separate choices.
  get tabs() { return this.sidebar && !this.#local.joinPending; }
  get paused() { return !!this.#local?.paused; }
  get protectedSidebar() { return hasProtectedSidebar(); }
  get canShare() {
    if (this.protectedSidebar) return false;
    if (usingConnect) return !!this.#local?.verified;
    return !managed || (this.sidebar && this.revision > 0);
  }
  get chosen() { return this.tabs || collections.some(name => this.choice(name).enabled); }
  get sharing() { return this.sidebar && this.canShare && !this.paused && this.chosen; }
  get hasHomePin() { return usingConnect && !!this.#local?.verified?.tet; }
  get fleet() { return this.#client?.unlocked ? this.#fleet : null; }
  tetEditor(homeEnvironmentId, spaceId) {
    const fleet = this.fleet;
    if (!fleet || !this.#attached || this.routeError) return;
    const homes = this.#routes.filter(r => !r.pending && r.service === "tet" && r.device === fleet.recipient &&
      (!this.tetRouteId || r.id === this.tetRouteId));
    if (homes.length !== 1) return;
    const home = fleet.hosts.find(h => h.id === homes[0].host && h.services.includes("tet"));
    if (!home) return;
    const editor = this.#editors.find(e => e.host === home.id && e.guidance.homeEnvironmentId === homeEnvironmentId &&
      e.guidance.spaceId === spaceId);
    return { home, route: homes[0].id, grant: editor?.id };
  }
  // Names stay with this unlocked Fleet. Locking it takes them back from the client and the tabs.
  get computerNames() {
    const { fleet } = this;
    return fleet ? Object.fromEntries(this.#routes.map(({ id, host }) =>
      [id, fleet.devices?.[host]?.name ?? fleet.hosts.find(h => h.id === host)?.name])) : {};
  }
  get canSetupFleet() {
    const credentials = this.#client?.credentials();
    return this.connected && this.status !== "denied" && this.#local.manager && !credentials.sealed &&
      (credentials.owner === this.#client.id ||
        (!credentials.owner && this.#legacyManager === this.#client.id && this.#roster.length > 0));
  }
  get needsFleetSetup() {
    return this.canSetupFleet && (!!this.#client.credentials().owner || Object.keys(this.#local.operators ?? {}).length > 0);
  }
  get checkedHosts() { return this.#verified?.hosts; }
  get checkedHome() { return !!this.#verified?.tet; }

  access(name, id = this.#client?.id) {
    const field = this.#latest?.state[name];
    return {
      granted: !!field?.keys?.[id]?.grant,
      canGrant: this.sidebar && !!this.#latest && this.canApprove &&
        (!field ? id === this.#client.id : !!field.keys?.[this.#client.credentials().owner]),
    };
  }

  // What this computer syncs. `saved` choices can be turned back on without Connect or the passphrase.
  choice(name) {
    if (name === "tabs") return { enabled: this.tabs, saved: this.sidebar && Object.keys(this.#local.items).length > 0 };
    const local = this.sidebar && this.#local.places?.[name];
    return { enabled: !!local && !local.paused, saved: !!local };
  }

  get connected() { return !!this.#local?.active; }
  get signIn() { return this.connected ? null : this.#client?.signIn; }
  // Whether the latest exchange went through, and when each kind of data last did.
  get working() { return this.sharing && this.#working; }
  get synced() { return { ...this.#local?.synced }; }
  get origin() { return this.#client?.origin; }
  // Servers this profile can return to without a new approval.
  get leftServers() { return [...this.#left.keys()]; }
  // Drafts and waiting messages for their computers stay until then.
  get keptOperators() { return [...this.#left.values()].flat(); }
  // Whether Connect hosts can replace the original assignments after a restart.
  get hasVerifiedHosts() { return !!this.#local?.verified; }
  get canLeave() { return this.connected && this.status !== "denied"; }
  get name() { return this.#client?.name; }
  get revision() { return this.#local?.revision ?? 0; }
  get sidebar() { return !!this.#local?.sidebar && this.status !== "denied"; }
  get identity() { return this.connected ? { id: this.#client.id, phrase: this.#client.signIn.phrase } : null; }
  // Every computer with an open Fleet can manage it. The client asks for the
  // passphrase when it was typed too long ago.
  get canApprove() { return this.canSetupFleet || (this.status !== "denied" && !!this.fleet); }
  get pending() { return this.canSetupFleet ? this.#roster.filter(d => d.pending && d.operator && !d.blocked) : []; }
  get pendingRevocations() {
    return Object.values(this.#local?.issued ?? {}).filter(entry => entry.pending).length;
  }
  get devices() {
    const unlocked = !!this.fleet;
    // The owner's key in the vault is not a computer.
    const { owner } = this.#client?.credentials() ?? {};
    const active = this.#roster.filter(d => !d.pending && !(d.vaulted && d.id === owner && d.id !== this.#client.id));
    const canRotate = this.#roster.filter(d => !d.pending && d.sidebar).length > 1;
    return active.map(({ id, name, kind, sidebar, manager, operator, blocked, services, approvedBy, online, session, lastUsed }) => ({
      id,
      name: unlocked ? name : id.slice(0, 12),
      ...(unlocked ? { computer: this.fleet.devices[id]?.computer ?? id } : {}),
      ...(unlocked && kind ? { kind } : {}),
      sidebar, manager, operator, blocked, services, approvedBy, online,
      ...(session === true && { session }),
      ...(lastUsed && { lastUsed }),
      here: id === this.#client.id, shared: !!this.#local.issued[id],
      canRemove: (this.canApprove || id === this.#client.id) && (!sidebar || canRotate) &&
        (!manager || this.#roster.some(d => !d.pending && d.manager && d.id !== id)),
    }));
  }
  get phoneKeys() {
    const names = this.fleet?.devices ?? {};
    return this.#roster
      .filter(d => !d.pending && !d.blocked && !d.operator && d.phoneKey)
      .map(d => ({
        id: d.id,
        name: names[d.id]?.name || d.id.slice(0, 12),
        biometry: d.phoneKey,
      }));
  }
  get fleetEvents() {
    const seen = this.#local?.seenFleetEvents ?? [];
    return this.#fleetEvents.filter(e => !seen.includes(e.id));
  }
  get replacement() { return this.#replacement; }
  get oldFleets() { return this.#oldFleets; }
  get newFleetSupported() { return this.#newFleetSupported; }
  get replacementDismissed() {
    return !!this.#replacement && this.#local?.dismissedReplacement === this.#replacement.at;
  }
  get freshSignIn() { return this.#freshClient?.signIn ?? null; }
  get freshSignInLeak() { return !!this.#local?.freshSignIn?.leak; }
  get freshMove() { return this.#local?.freshMove ? structuredClone(this.#local.freshMove) : null; }
  get movedDone() { return this.#local?.movedDone ? structuredClone(this.#local.movedDone) : null; }
  get moveCode() { return this.#moveCode; }
  get blockedPending() {
    const item = this.#local?.blockedPending;
    return item && Date.now() - item.at < 24 * 60 * 60_000 ? structuredClone(item) : null;
  }
  async dismissReplacement() {
    if (!this.#local || !this.#replacement) return;
    this.#local.dismissedReplacement = this.#replacement.at;
    await this.#save();
    this.#status(this.status);
  }
  async dismissMovedDone() {
    if (!this.#local?.movedDone) return;
    delete this.#local.movedDone;
    await this.#save();
    this.#status(this.status);
  }
  async setBlockedPending(info) {
    if (!this.#local) return;
    this.#local.blockedPending = { ...info, at: Date.now() };
    await this.#save();
    this.#status(this.status);
  }
  async clearBlockedPending() {
    if (!this.#local?.blockedPending) return;
    delete this.#local.blockedPending;
    await this.#save();
    this.#status(this.status);
  }
  async blockableDevices(signal) {
    if (!this.#client) return [];
    const owner = this.#client.credentials().owner;
    if (this.fleet) {
      const fleet = this.fleet;
      const devices = this.devices.filter(d => !d.blocked && !d.here);
      const sessions = devices.filter(d => d.session);
      const groups = Map.groupBy(devices.filter(d => !d.session), d => d.computer);
      const list = [];
      for (const [id, group] of groups) {
        if (group.some(d => d.here)) continue;
        const name = fleet.devices[id]?.name ||
          group.map(d => fleet.devices[d.id]?.name || fleet.hosts.find(h => h.id === d.id)?.name).find(Boolean) ||
          id.slice(0, 6);
        const isHost = group.some(d => d.operator && !d.services?.every(s => s === "browser" || s === "storage"));
        const online = group.some(d => d.online);
        const lastUsed = Math.max(0, ...group.map(d => d.lastUsed || 0)) || null;
        list.push({ id, ids: group.map(d => d.id), name, shortId: null, isHost, online, lastUsed, locked: false });
      }
      for (const s of sessions) {
        const name = fleet.devices[s.id]?.name || s.id.slice(0, 6);
        list.push({ id: s.id, ids: [s.id], name, shortId: null, isHost: false, online: !!s.online,
          lastUsed: s.lastUsed ?? null, locked: false, kind: fleet.devices[s.id]?.kind ?? s.kind ?? "session" });
      }
      return list;
    }
    if (this.connected) {
      const st = await this.#client.status(signal, { overview: true });
      return (st.devices ?? [])
        .filter(d => !d.pending && !d.blocked && d.id !== this.#client.id && !(d.vaulted && d.id === owner))
        .map(d => {
          const kind = d.operator
            ? (d.services?.includes("browser") && d.services.length === 1 ? "browser-host"
              : d.services?.includes("storage") && d.services.length === 1 ? "storage" : "host")
            : d.phoneKey ? "mobile" : d.session ? "session" : "browser";
          return {
            id: d.id, ids: [d.id], name: null, kind, shortId: d.id.slice(0, 6),
            isHost: kind === "host", online: !!d.online, lastUsed: d.lastUsed ?? null, locked: true,
          };
        });
    }
    const st = await this.#client.status(signal, { summary: 1 });
    return (st.blockDevices ?? [])
      .filter(d => !d.blocked && d.id !== this.#client.id)
      .map(d => ({
        id: d.id, ids: [d.id], name: null, kind: d.kind || "browser", shortId: d.id.slice(0, 6),
        isHost: d.kind === "host", online: !!d.online, lastUsed: d.lastUsed ?? null, locked: true,
      }));
  }
  async areDevicesBlocked(ids, signal) {
    if (!this.#client || !Array.isArray(ids) || !ids.length) return false;
    const check = list => ids.every(id => {
      const row = list.find(d => d.id === id);
      return !row || row.blocked === true;
    });
    if (this.connected) {
      const st = await this.#client.status(signal, { overview: true });
      if (st?.status === "connected" && Array.isArray(st.devices)) {
        const blocked = check(st.devices);
        if (blocked) this.#schedule(0);
        return blocked;
      }
      if (Array.isArray(st?.blockDevices)) return check(st.blockDevices);
      return false;
    }
    const st = await this.#client.status(signal, { summary: 1 });
    return Array.isArray(st?.blockDevices) && check(st.blockDevices);
  }
  async dismissFleetEvent(id) {
    if (!this.#local) return;
    // Keep only what Connect still lists.
    this.#local.seenFleetEvents = this.#fleetEvents.map(e => e.id)
      .filter(e => e === id || this.#local.seenFleetEvents?.includes(e));
    await this.#save();
    this.#status(this.status);
  }
  createPhoneAddRequest() {
    return this.#client?.createPhoneAddRequest({ web: false }) ?? null;
  }
  async acceptPhoneApproval(nonce, chosen, signal) {
    const stop = AbortSignal.any([this.#unlock.signal, signal]);
    let status;
    // Waiting may take minutes, so it must not hold up other changes.
    while (!status?.fleetBox) {
      status = await this.#client.status(stop, { wait: true }).catch(error => {
        stop.throwIfAborted();
        if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) throw error;
      });
      if (!status?.fleetBox) await new Promise(resolve => setTimeout(resolve, 1500));
      stop.throwIfAborted();
    }
    return this.#run(async () => {
      stop.throwIfAborted();
      // The person can still change this while the code is on the screen.
      const remember = chosen();
      let saved;
      try {
        const fleet = await this.#client.acceptPhoneApproval(status, nonce, {
          installed: true, localOperators, system,
          remember: remember ? key => { saved = key; } : undefined,
        }, stop);
        await this.#forgetUnlock();
        status = await this.#enroll(fleet, stop, true);
      } catch (error) {
        this.#client.lock();
        throw error;
      }
      this.#local.autoUnlock = !!remember;
      this.#remembered = saved && protectLocal(saved);
      if (!this.#local.phrase) await this.#recordPhrase();
      if (!this.connected) await this.#activate(status);
      else {
        await this.#save();
        await this.#members(status);
      }
      this.#status(this.status);
      return this.fleet;
    });
  }
  get canDisconnect() {
    return this.status === "denied" || (!this.#local?.manager && !this.#local?.sidebar) ||
      this.devices.some(d => d.here && d.canRemove);
  }

  async initialRoutes() {
    await this.#loading;
    const allowed = this.connected && !this.#local?.denied;
    const cached = allowed ? this.#directGrants : null;
    const blockedTargets = new Set((this.#local?.blocks ?? []).map(item => item.block?.target).filter(Boolean));
    const routes = (cached?.routes ?? []).filter(r => !blockedTargets.has(r.host));
    return {
      routes,
      names: cached?.names ?? {},
      verified: usingConnect ? this.#local?.verified : undefined,
      tetRouteId: this.tetRouteId ?? cached?.tetRouteId,
      local: allowed ? this.#localGrant : undefined,
      direct: allowed ? { hosts: this.#local?.directHosts ?? {} } : undefined,
    };
  }

  #status(status) {
    this.status = status;
    this.#observe();
    Services.obs.notifyObservers(null, statusTopic);
  }

  init(win) {
    this.#loading ??= this.#restore().catch(() => this.#status("locked"));
    for (const type of ["TabOpen", "TabClose", "TabPinned", "TabUnpinned", "TabMove", "ZenWorkspacesUIUpdate"]) {
      win.addEventListener(type, this.#sidebarChanged);
    }
    return this.#loading;
  }

  #sidebarChanged = () => {
    if (this.#stopPlaces && this.protectedSidebar) {
      this.#watch?.abort();
      this.#status(this.status);
      return;
    }
    if (this.sharing && this.tabs) this.changed("tabs");
  };

  #networkChanged = () => {
    this.#failures = 0;
    this.#watch?.abort();
    this.#schedule(0);
  };

  // Moving between networks or waking up can leave a connection that never answers again.
  #linkChanged = {
    observe: (_subject, _topic, data) => {
      if (data === "down" || data === "unknown") return;
      if (!managed) broker("networkChanged").catch(() => {});
      if (!this.#attached) this.#networkChanged();
    },
  };

  #collectionChanged = name => {
    if (this.#applyingCollection === name || !this.choice(name).enabled) return;
    this.#changes.add(name);
    this.#dirty = true;
    this.changed();
  };

  #presence = { observe: (subject, topic) => {
    this.#resting = topic === "idle";
    if (!this.#resting && this.#behind) this.#schedule(0);
  } };

  #observe() {
    const active = this.connected && !this.#stopping && this.status !== "denied";
    // Pausing the sidebar leaves device grants active. While offline the
    // network notification is the only wake-up for their next status check.
    const network = active && (!this.#local.paused || Services.io.offline);
    if (network !== this.#watchingNetwork) {
      this.#watchingNetwork = network;
      if (network) Services.obs.addObserver(this.#networkChanged, "network:offline-status-changed");
      else Services.obs.removeObserver(this.#networkChanged, "network:offline-status-changed");
    }
    if (active !== this.#watchingLink) {
      this.#watchingLink = active;
      for (const topic of ["network:link-status-changed", "wake_notification"]) {
        if (active) Services.obs.addObserver(this.#linkChanged, topic);
        else Services.obs.removeObserver(this.#linkChanged, topic);
      }
    }
    const sharing = active && this.sharing;
    if (sharing && this.choice("settings").enabled) {
      this.#stopSettings ??= observeSettings(this.#collectionChanged);
    } else if (this.#stopSettings) {
      this.#stopSettings();
      this.#stopSettings = null;
    }
    if (sharing && !this.#stopPlaces) {
      this.#stopPlaces = observePlaces(this.#collectionChanged);
      idleService.addIdleObserver(this.#presence, restAfter);
      Services.obs.addObserver(this.#sidebarChanged, "zen-sidebar-data-collected");
    } else if (!sharing && this.#stopPlaces) {
      this.#stopPlaces();
      this.#stopPlaces = null;
      idleService.removeIdleObserver(this.#presence, restAfter);
      this.#resting = false;
      Services.obs.removeObserver(this.#sidebarChanged, "zen-sidebar-data-collected");
    }
  }

  async #restore() {
    Services.obs.addObserver(() => {
      this.#stopping = true;
      this.#unlock.abort();
      this.#client?.lock();
      this.#observe();
      this.#watch?.abort();
      clearTimeout(this.#timer);
    }, "quit-application-granted");
    const names = (await IOUtils.getChildren(PathUtils.profileDir)).map(path => PathUtils.filename(path));
    for (const name of names) {
      const origin = /^nostreka-connect-device\.(.+)\.json$/.exec(name)?.[1];
      if (!origin) continue;
      const { operators } = await IOUtils.readJSON(PathUtils.join(PathUtils.profileDir, name)).catch(() => ({}));
      this.#left.set(decodeURIComponent(origin), operators ?? []);
    }
    await this.#load();
    // Leaving or returning stopped halfway. The current enrollment is complete, so its copy can go.
    if (this.#left.has(this.origin)) await this.#dropLeft(this.origin);
  }

  async #dropLeft(origin) {
    this.#left.delete(origin);
    await IOUtils.remove(leftFile(origin), { ignoreAbsent: true }).catch(error => { console.error(error); });
  }

  async #load() {
    const { signal } = this.#unlock;
    // An unlock without its enrollment is left from an interrupted change of the server.
    if (!(await IOUtils.exists(file))) return this.#forgetUnlock();
    const { credentials, local } = readLocal((await IOUtils.readJSON(file)).value);
    this.#client = await Connect.restore(credentials, { checkSidebar });
    // A paired 0.1a5 manager may need to unlock another manager's vault.
    // Keep local setup authority separate from the owner established by the vault.
    if (local.active && local.manager && !local.denied && !credentials.owner) {
      this.#legacyManager = this.#client.id;
    }
    this.#instance = credentials.instance;
    this.#vaultRevision = credentials.vaultRevision;
    this.#offlineVault = credentials.pendingVault ?? credentials.offlineVault;
    this.#separateOwner = credentials.separateOwner;
    this.#local = local;
    if (local.freshSignIn?.credentials) {
      this.#freshClient = await Connect.restore(local.freshSignIn.credentials, { checkSidebar }).catch(() => null);
    }
    this.#changes = new Set(collections);
    if (this.connected) {
      if (!local.denied && credentials.sealed) {
        const saved = await IOUtils.readJSON(unlockFile).catch(() => null);
        if (!signal.aborted) this.#remembered = saved?.value;
        if (!managed && this.#remembered && local.localGrant) {
          try {
            const access = await this.#client.openLocalGrant(local.localGrant, { remembered: readLocal(this.#remembered) });
            if (!signal.aborted) this.#localGrant = access;
          } catch { /* Online unlock can refresh a stale local selection. */ }
        }
        if (!managed && this.#remembered && local.directGrants) {
          try {
            const direct = await this.#client.openDirectGrants(local.directGrants, { remembered: readLocal(this.#remembered) });
            if (!signal.aborted) this.#directGrants = direct;
          } catch { /* Online unlock can refresh stale cached grants. */ }
        }
      }
      this.#status(local.denied ? "denied" : "connecting");
      this.#schedule(0);
    }
  }

  async #write(path, data) {
    await IOUtils.writeJSON(path, data, { tmpPath: path + ".tmp" });
    await IOUtils.setPermissions(path, 0o600);
  }

  async #save(local = this.#local) {
    const credentials = this.#client.credentials();
    const value = protectLocal({ credentials, local });
    await this.#write(file, { value });
    this.#instance = credentials.instance;
    this.#vaultRevision = credentials.vaultRevision;
    this.#offlineVault = credentials.pendingVault ?? credentials.offlineVault;
    this.#separateOwner = credentials.separateOwner;
  }

  get #vaultChanged() {
    if (!this.#client || !this.#local) return false;
    const c = this.#client.credentials();
    return c.vaultRevision !== this.#vaultRevision || (c.pendingVault ?? c.offlineVault) !== this.#offlineVault ||
      c.separateOwner !== this.#separateOwner;
  }

  // A device approval, key rotation and the sidebar merge all update one
  // profile. Interrupt only the idle wait, then finish the current write.
  #run(action) {
    this.#watch?.abort();
    this.#queued++;
    const result = this.#queue.then(async () => {
      this.#queued--;
      await this.#loading;
      try {
        return await action();
      } finally {
        // A restart must still recognize an older vault than this change.
        if (this.#vaultChanged) await this.#save();
      }
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  // Two computers can change Fleet at once. Read the newer one, so trying again works.
  #change(action) {
    return this.#run(async () => {
      try {
        return await action();
      } catch (error) {
        if (error.status === 409) await this.#refreshFleet().catch(() => {});
        throw error;
      }
    });
  }

  async #refreshFleet() {
    const fleet = this.fleet;
    const pins = await this.#client.refreshFleet().catch(error => {
      if (error.code === "passphrase-changed") this.#noticeChange();
      throw error;
    });
    if (fleet === this.fleet) Object.assign(fleet, pins);
  }

  begin(server, name, signal) {
    return this.#run(async () => {
      if (this.#client || this.status !== "off") throw new Error("Already connected");
      const origin = URL.parse(server.trim())?.origin;
      if (this.#left.has(origin)) return void await this.#return(origin);
      ensureClient();
      this.#client = await Connect.begin(server, name.trim(), signal, { checkSidebar });
      this.#local = { active: false, joinPending: true, items: {}, revision: 0, issued: {} };
      await this.#save();
      return this.signIn;
    });
  }

  check(signal) {
    return this.#run(async () => {
      let result;
      try {
        result = await this.#client.status(signal);
      } catch (error) {
        if (error.code === "revoked") error.status = 410;
        throw error;
      }
      if (result.status === "connected") await this.#activate(result);
      else {
        const changed = JSON.stringify(this.#oldFleets) !== JSON.stringify(result.oldFleets ?? []) ||
          this.#newFleetSupported !== (result.newFleet === 1);
        this.#oldFleets = result.oldFleets ?? [];
        this.#newFleetSupported = result.newFleet === 1;
        if (changed) Services.obs.notifyObservers(null, statusTopic);
      }
      return { status: result.status };
    });
  }

  cancel() {
    return this.#run(async () => {
      if (this.connected || !this.#client) return;
      try {
        await this.#client.cancel();
      } catch (error) {
        if (error.status === 409) return this.#activate(await this.#client.status());
        if (error.status !== 401) throw error;
      }
      await IOUtils.remove(file, { ignoreAbsent: true });
      this.#remembered = null;
      this.#client = this.#local = null;
      this.#status("off");
    });
  }

  // Another server gets its own identity. This one keeps the enrollment, with or without a connection to it.
  leave() {
    return this.#run(async () => {
      if (!this.canLeave) throw new Error("Connect first.");
      const { origin } = this;
      if (this.localPair) {
        await broker("cancelLocalPair", { id: this.localPair.id }).catch(() => {});
        delete this.#local.pair;
        await this.#save();
      }
      const { signal } = this.#unlock;
      const operators = draftOperators().filter(id => !this.keptOperators.includes(id));
      const { value } = await IOUtils.readJSON(file);
      const unlock = await IOUtils.readJSON(unlockFile).catch(() => null);
      await this.#write(leftFile(origin), { value, operators, unlock: unlock?.value });
      await IOUtils.remove(file);
      await IOUtils.remove(unlockFile, { ignoreAbsent: true }).catch(error => { console.error(error); });
      // Another window locked Fleet meanwhile, so returning must ask for the passphrase.
      if (signal.aborted) await this.#write(leftFile(origin), { value, operators });
      this.#left.set(origin, operators);
      this.#forget();
      // Without this server only the original assignments can work after a restart.
      if (canSwitch) chooseAfterRestart(false);
      if (!managed) await connectRoutes(await this.initialRoutes()).catch(() => {});
    });
  }

  returnTo(origin) {
    return this.#run(async () => {
      if (this.connected || !this.#left.has(origin)) throw new Error("Leave the current server first.");
      await this.#return(origin);
    });
  }

  async #return(origin) {
    const { value, unlock } = await IOUtils.readJSON(leftFile(origin));
    // Check that it opens before it replaces an unfinished sign-in.
    readLocal(value);
    if (this.#client) {
      // The other server may be unreachable. Its request expires on its own.
      this.#client.cancel().catch(() => {});
      this.#forget();
    }
    await IOUtils.remove(file, { ignoreAbsent: true });
    if (unlock) await this.#write(unlockFile, { value: unlock });
    else await this.#forgetUnlock();
    await this.#write(file, { value });
    await this.#dropLeft(origin);
    ensureClient();
    await this.#load();
    if (!managed) await connectRoutes(await this.initialRoutes()).catch(() => {});
  }

  #forget() {
    clearTimeout(this.#timer);
    this.#unlock.abort();
    this.#desktopHosts.clear();
    this.#unlock = new AbortController();
    this.#closeManagement();
    this.#client?.lock();
    this.#client = this.#local = this.#latest = this.#fleet = this.#localGrant = this.#directGrants = this.#remembered = null;
    this.#directPaths = {};
    this.#legacyManager = this.#verified = this.#statusKey = this.#ticket = null;
    this.#roster = [];
    this.#fleetEvents = [];
    this.#replacement = null;
    this.#oldFleets = [];
    this.#newFleetSupported = false;
    this.#freshClient = null;
    this.#moveCode = null;
    this.#checkingMoves = null;
    this.#routes = [];
    this.#editors = [];
    this.#deferredThreads = [];
    this.#sought.clear();
    this.#attached = this.#dirty = this.#working = this.#changesPending = this.routeError = this.pairingError = false;
    this.#failures = 0;
    Services.obs.notifyObservers(null, guidanceRevokedTopic);
    this.#status("off");
  }

  start() {
    return this.#run(async () => {
      if (this.connected) throw new Error("Already connected");
      await this.#activate(await this.#client.start());
    });
  }

  // Opens the shared data on this computer, or creates it empty for the first one.
  // Nothing from this computer is added here.
  async #join() {
    if (this.sidebar) return;
    if (!this.canShare || !this.fleet) throw new Error("Check host assignments and Fleet first.");
    checkSidebar();
    this.#local.joinPending = true;
    await this.#activate(await (this.fleet.syncAvailable
      ? this.#client.allowFleet({ recipient: this.fleet.recipient, sidebar: true }) : this.#client.startSidebar({})));
  }

  // Turning something off is a local choice, and so is turning it back on.
  // Both work while sync is paused, Fleet is locked or Connect is out of reach.
  choose(name, enabled) {
    // An exchange that hangs on a dead connection must not send this when it recovers.
    if (!enabled && this.connected) {
      if (name === "tabs") this.#local.joinPending = true;
      else if (this.#local.places?.[name]) this.#local.places[name].paused = true;
    }
    const apply = async () => {
      if (!this.connected || !["tabs", ...collections].includes(name)) throw new Error("Choose what to sync.");
      if (enabled) await this.#join();
      const place = this.#local.places?.[name];
      if (name === "tabs") {
        this.#local.joinPending = !enabled;
        this.#deferredThreads = [];
      } else if (place) place.paused = !enabled;
      else if (enabled) await this.#openCollection(name);
      if (enabled) {
        this.#working = false;
        this.#changes.add(name);
      }
      await this.#save();
      this.#status(this.status);
      this.changed();
    };
    // Another computer may write the shared data at the same moment. The choice is only about this one.
    return this.#change(apply).catch(error => {
      if (error.status !== 409) throw error;
      return this.#change(apply);
    });
  }

  resume() {
    return this.#run(async () => {
      if (!this.sidebar || !this.canShare) throw new Error("Verify the account before sharing.");
      this.#working = false;
      this.#local.paused = false;
      this.#observe();
      this.#changes = new Set(collections);
      await this.#save();
      this.changed();
    });
  }

  pause() {
    return this.#run(async () => {
      if (!this.sharing) return;
      this.#local.paused = true;
      await this.#save();
      this.#status("ready");
    });
  }

  async #activate(result) {
    this.#local.active = true;
    this.#status("connecting");
    await this.#members(result);
    await this.#save();
    this.changed();
  }

  async #revoke() {
    let modified = false;
    for (const [id, issued] of Object.entries(this.#local.issued)) {
      if (!issued.pending) continue;
      try {
        await withdrawHost(issued.tag);
        delete this.#local.issued[id];
        modified = true;
      } catch {
        // A sleeping local host must not block removal from the directory.
      }
    }
    if (modified) await this.#save();
  }

  #setRoster(devices) {
    this.#roster = devices;
    const fleet = this.fleet;
    if (fleet) {
      const pins = [...fleet.hosts, ...fleet.unlistedHosts];
      Object.assign(fleet, fleetHosts(pins, devices));
    }
  }

  async #members(result) {
    if (result.status !== "connected") throw new Error("Expected an approved device");
    if (this.#stopping) return;
    const salt = await this.#client.cacheFleet(result, this.#attempt()).catch(() => {});
    if (salt && this.#client.fleetSalt && salt !== this.#client.fleetSalt) this.#noticeChange();
    if (this.#local.localGrant && !result.routes?.some(r => r.id === this.#local.localGrant.id &&
        r.service === "host" && !r.pending && r.device === this.#client.id)) {
      this.#localGrant = null;
      delete this.#local.localGrant;
      // An unlocked Fleet applies the full route set below, including other hosts.
      if (!this.fleet) await connectRoutes(await this.initialRoutes()).catch(() => {});
      await this.#save();
    }
    if (this.#remembered && !this.fleet) result = await this.#resumeFleet() ?? result;
    if (this.#stopping) return;
    // A host added on another computer comes with a route before this one knows its name.
    const known = this.fleet && new Set([...this.fleet.hosts, ...this.fleet.unlistedHosts].map(h => h.id));
    // So does a session paired elsewhere. Its switch needs the type in the vault. Ask once for each.
    const sessions = !known ? [] : (result.devices ?? []).filter(d => d.session && !d.pending && !d.blocked &&
      !this.fleet.devices[d.id] && !this.#sought.has(d.id));
    if (sessions.length || known && result.routes?.some(r => r.device === this.#client.id && !r.pending && !known.has(r.host))) {
      await this.#refreshFleet().then(() => sessions.forEach(d => this.#sought.add(d.id)), () => {});
    }
    this.#setRoster(result.devices);
    this.#fleetEvents = result.fleetEvents ?? [];
    this.#replacement = result.replacement ?? null;
    this.#oldFleets = result.oldFleets ?? [];
    this.#newFleetSupported = result.newFleet === 1;
    this.browserSessions = result.browserSessions === 1;
    // Direct invitations from the previous release are no longer authority.
    const issued = Object.values(this.#local.issued);
    const retiring = issued.some(entry => !entry.pending);
    for (const entry of issued) entry.pending = true;
    const routes = (result.routes ?? []).map(({ id, host, device, service, pending }) =>
      ({ id, host, device, service, pending })).sort((a, b) => a.id.localeCompare(b.id));
    const changed = !same(routes, this.#routes);
    if (changed) this.#verified = null;
    // A detached broker can lose all its editors without losing any directory grants.
    if (Array.isArray(result.routes)) {
      for (const route of this.#routes) {
        if (route.service === "manage" && route.device === this.#client.id &&
            !routes.some(r => r.id === route.id && !r.pending)) {
          broker("revokeProviders", { routeId: route.id }).catch(() => {});
        }
        if (["guidance", "tet"].includes(route.service) && route.device === this.#client.id && !route.pending &&
            !routes.some(r => r.id === route.id)) this.#editorRevoked(route.id);
      }
    }
    this.#routes = routes;
    this.#editors = [];
    const local = this.#local;
    let modified = retiring || local.sidebar !== result.sidebar || local.manager !== result.manager ||
      this.#instance !== result.instance || this.#vaultChanged;
    if (local.dismissedReplacement && (!this.#replacement || this.#replacement.at !== local.dismissedReplacement)) {
      delete local.dismissedReplacement;
      modified = true;
    }
    if (local.freshMove && this.fleet) {
      local.freshMove.moved ??= {};
      for (const h of this.fleet.hosts) {
        if (!local.freshMove.moved[h.id]) {
          local.freshMove.moved[h.id] = { id: h.id, name: h.name };
          modified = true;
        }
      }
    }
    // Only the full Fleet listing can confirm that a target has gone away.
    // A 404 alone could just mean that the server predates signed blocks.
    if (local.blocks?.length && this.fleet && result.updates) {
      const current = new Map(result.devices.map(d => [d.id, d]));
      const remaining = local.blocks.filter(({ block }) => current.has(block.target));
      if (remaining.length !== local.blocks.length) {
        local.blocks = remaining;
        modified = true;
      }
      for (const item of remaining) {
        if (!item.forwarded && current.get(item.block.target).blocked) {
          item.forwarded = true;
          modified = true;
        }
      }
    }
    if (local.pair && !local.pair.fleet && this.#roster.some(d => d.id === local.pair.id && !d.pending)) {
      delete local.pair;
      modified = true;
    }
    if (this.fleet) {
      this.#fleet.syncAvailable = result.syncAvailable === true;
      // A browser may see its own routes without seeing the operators in its roster.
      this.#fleet.onlineRoutes = (result.routes ?? []).filter(r => r.device === this.#client.id &&
        !r.pending && r.mode === "control").map(r => r.id);
    }
    // A grant can arrive after pairing or while the browser is closed.
    // Only the profile that created the sidebar has already accepted its data.
    if (!local.sidebar && result.sidebar && !local.handingOver &&
        this.#client.credentials().owner !== this.#client.id) {
      local.joinPending = true;
    }
    local.sidebar = result.sidebar;
    local.manager = result.manager;
    if (local.tetRouteId && !routes.some(r => r.id === local.tetRouteId && r.service === "tet" && !r.pending && r.device === this.#client.id)) {
      delete local.tetRouteId;
      modified = true;
    }
    this.#observe();
    for (const id of Object.keys(local.operators ?? {})) {
      if (this.#roster.some(d => d.id === id && d.operator && !d.pending && d.approvedBy === this.#client.id)) continue;
      delete local.operators[id];
      modified = true;
    }
    if (modified) await this.#save();
    // Until this computer has fully moved to its own key, ask for the passphrase after a restart.
    if (this.#remembered && this.fleet && !this.moving) await this.#saveUnlock();
    await this.#revoke();
    this.#statusKey = statusKey(result);
    if (!managed) {
      try {
        const fleet = this.fleet;
        const routes = (await this.#client.routes(result)).filter(route =>
          !local.blocks?.some(item => item.block.target === route.host));
        if (this.#stopping || this.fleet !== fleet) return;
        // Only the opened envelope attests a desktop. The directory cannot add this permission.
        this.#desktopHosts.clear();
        for (const r of routes) {
          if (fleet && r.device === fleet.recipient && r.side === "device" && r.service === "host" &&
              r.desktop === true && r.fleetUnlocked && !r.web && r.expires === undefined)
            this.#desktopHosts.set(r.id, { owner: fleet.owner, device: r.device, host: r.host });
        }
        this.#needs = fleet ? this.#client.phraseNeeds(result, routes) : [];
        if (!this.#needs.length && local.dismissedNeeds && !this.passphraseChanged) {
          delete local.dismissedNeeds;
          await this.#save();
        }
        // Keep just this computer's permanent grant, without relay credentials or sessions.
        const operator = fleet && await localOperator().catch(() => null);
        const route = operator && routes.find(r => r.host === operator && r.side === "device" && r.service === "host" &&
          r.fleetUnlocked && !r.web && r.expires === undefined);
        const localGrant = route ? { id: route.id, host: operator, device: this.#client.id, owner: fleet.owner,
          origin: this.origin, instance: result.instance } : null;
        if (localGrant && (local.localGrant?.salt !== this.#client.fleetSalt || !same(this.#localGrant ?? null, localGrant))) {
          const sealed = await this.#client.sealLocalGrant(localGrant);
          if (this.#stopping || this.fleet !== fleet) return;
          this.#localGrant = localGrant;
          local.localGrant = sealed;
          await this.#save();
        }
        // Keep encrypted permanent grants for all paired computers so they reconnect over LAN/tailnet after restart without Connect.
        const permanentRoutes = fleet ? routes.filter(r =>
          r.side === "device" && r.fleetUnlocked && !r.web && r.expires === undefined &&
          ["host", "tet", "storage", "browser", "guidance", "manage"].includes(r.service)) : [];
        const directPayload = fleet && permanentRoutes.length
          ? { routes: permanentRoutes, names: this.computerNames, tetRouteId: this.tetRouteId ?? null }
          : null;
        if (directPayload && (local.directGrants?.salt !== this.#client.fleetSalt || !same(this.#directGrants ?? null, directPayload))) {
          const sealed = await this.#client.sealDirectGrants(directPayload);
          if (this.#stopping || this.fleet !== fleet) return;
          this.#directGrants = directPayload;
          local.directGrants = sealed;
          await this.#save();
        } else if (!directPayload && local.directGrants && fleet) {
          this.#directGrants = null;
          delete local.directGrants;
          await this.#save();
        }
        const directory = await this.#endpoint(result, this.#attached);
        const snapshot = { ...await this.initialRoutes(), routes, names: this.computerNames, directory, direct: { hosts: local.directHosts ?? {} } };
        setDesktopName(this.#fleet?.devices?.[this.#client?.id]?.name || this.#client?.name || "");
        if (this.#stopping || this.fleet !== fleet) return;
        this.#editors = snapshot.routes.filter(r => r.side === "device" && r.service === "guidance" &&
          r.guidance?.access === "edit" && r.fleetUnlocked && r.expires === undefined)
          .map(({ host, id, guidance }) => ({ host, id, guidance }));
        this.#attached = await connectRoutes(snapshot) === true;
        if (!this.#attached && directory) this.#schedule(3000);
        this.routeError = !!directory && !this.#attached;
      } catch (error) {
        this.#attached = false;
        this.routeError = true;
        if (error.code !== "unauthorized" && [401, 403].includes(error.status)) {
          this.#localGrant = null;
          this.#directGrants = null;
          delete local.localGrant;
          delete local.directGrants;
          await this.#save();
        }
        await connectRoutes(await this.initialRoutes()).catch(() => {});
        this.#schedule(3000);
      }
    }
    // A role switched back on waits until its host confirms the earlier withdrawal.
    if (changed && this.#client.authorized) await this.#reconcileFleetRoles();
  }

  async #endpoint(status, attached) {
    if (!this.fleet) return;
    const client = this.#client;
    const { version, instance } = status;
    // The local broker never receives the enrollment or sync credential.
    // A ticket outage leaves the authenticated directory valid. Still send
    // its grant changes to the broker while we wait for a new control socket.
    const early = this.#ticket;
    this.#ticket = null;
    const info = attached ? undefined : await (early ?? client.attach()).catch(error => {
      if (error.name === "AbortError" || error instanceof TypeError || error.status >= 500 ||
          error.status === 408 || error.status === 429) return;
      throw error;
    });
    if (info && info.instance !== instance) throw new Error("Connect installation changed.");
    return { origin: client.origin, device: client.id, version, instance, info };
  }

  directoryChanged(lost) {
    if (lost) this.#attached = false;
    if (!this.connected || this.#stopping || this.status === "denied") return;
    this.#changesPending = true;
    this.#watch?.abort();
    this.#schedule(60);
  }

  refresh() {
    if (this.#failures || Services.io.offline) return;
    return this.#refreshing ??= this.#refresh().finally(() => { this.#refreshing = null; });
  }

  async #refresh() {
    const watch = this.#watch;
    let status;
    if (watch) {
      // Check for new approvals without interrupting an unchanged sidebar read.
      const client = this.#client;
      try {
        status = await client.status();
      } catch (error) {
        if (error.code !== "revoked") throw error;
        if (client !== this.#client) return;
        return this.#run(() => {
          if (client === this.#client && this.status !== "denied") return this.#deny();
        });
      }
      if (watch !== this.#watch || watch.signal.aborted || statusKey(status) === this.#statusKey) return;
    }
    return this.#run(async () => {
      if (!this.connected) return;
      if (this.status === "denied") return this.#cleanup();
      try {
        await this.#members(status ?? await this.#client.status());
      } catch (error) {
        if (error.code === "revoked") return this.#deny();
        throw error;
      }
    });
  }

  async #probe() {
    if (!canSwitch || !managed || !this.connected || this.status === "denied") {
      throw new Error("Check your assigned hosts first.");
    }
    const status = await this.#client.status();
    await this.#members(status);
    const verified = await broker("checkRoutes", { routes: await this.#client.routes(status),
      directory: await this.#endpoint(status, false) });
    if (!verified?.hosts?.length) throw new Error("No matching hosts.");
    verified.hosts.sort((a, b) => a.routeId.localeCompare(b.routeId));
    return verified;
  }

  checkAccess() {
    return this.#run(async () => {
      this.#verified = null;
      this.#verified = await this.#probe();
    });
  }

  switchAfterRestart(useConnect) {
    return this.#run(async () => {
      if (useConnect && !usingConnect) {
        const previous = this.#verified;
        this.#verified = null;
        if (!previous || !same(previous, await this.#probe())) throw new Error("Host access changed.");
        this.#local.verified = previous;
        await this.#save();
      }
      // A return to the original assignments must still work when signed out.
      chooseAfterRestart(useConnect);
      this.#status(this.status);
    });
  }

  chooseHome(id) {
    return this.#run(async () => {
      if (managed || !this.connected || this.hasHomePin) throw new Error("Tet is assigned.");
      const status = await this.#client.status();
      if (!status.routes?.some(r => r.id === id && r.service === "tet" && !r.pending && r.device === this.#client.id)) {
        throw new Error("Choose an available home.");
      }
      this.#local.tetRouteId = id;
      await this.#save();
      await this.#members(status);
    });
  }

  startLocalPair(name, hostOnly) {
    return this.#run(async () => {
      const fleet = this.fleet;
      if (managed || !host.enabled || !host.ready || (!this.canSetupFleet && !fleet) || this.localPair || !name.trim()) {
        throw new Error("Connect a local host first.");
      }
      this.#local.pair = await broker("startLocalPair", {
        name: name.trim(), hostOnly: !!hostOnly, origin: this.origin, managerId: fleet?.owner ?? this.#client.id,
      });
      if (fleet) this.#local.pair.fleet = true;
      await this.#save();
    });
  }

  inspectFleetHost(id) {
    return this.#run(async () => {
      if (!this.fleet) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
      const result = await this.#client.inspectFleetHost(id);
      return result && { id, services: result.services, local: this.localPair?.id === id };
    });
  }

  addFleetHost(host) {
    return this.#change(async () => {
      const fleet = this.fleet;
      if (!fleet) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
      const local = this.localPair?.id === host.id;
      const hosts = await this.#client.addFleetHost({ ...host, local });
      if (local) delete this.#local.pair;
      // Another computer that misses this can still ask with the passphrase.
      await this.#client.grantComputers(host.id).catch(() => {});
      const devices = this.#client.fleetDevices ?? fleet.devices;
      this.#fleet = { ...fleet, hosts: hosts.filter(h => !fleet.unlistedHosts.some(u => u.id === h.id)), devices };
      await this.#reconcileFleetRoles();
      await this.#members(await this.#client.status());
      const row = this.#roster.find(d => d.id === host.id);
      if (row && devices?.[host.id]) {
        row.name = devices[host.id].name;
        row.kind = devices[host.id].kind;
      }
      await this.#save();
      this.#status(this.status);
      return this.fleet;
    });
  }

  setFleetDevice(id, meta) {
    return this.#change(async () => {
      const fleet = this.fleet;
      if (!fleet) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
      const { hosts, devices } = await this.#client.setFleetDevice(id, meta);
      this.#fleet = { ...fleet, hosts: hosts.filter(h => !fleet.unlistedHosts.some(u => u.id === h.id)), devices };
      const row = this.#roster.find(d => d.id === id);
      if (row && devices[id]) {
        row.name = devices[id].name;
        row.kind = devices[id].kind;
      }
      if (!managed) await broker("computerNames", { names: this.computerNames }).catch(() => {});
      setDesktopName(this.#fleet?.devices?.[this.#client?.id]?.name || this.#client?.name || "");
      this.#status(this.status);
      return this.fleet;
    });
  }

  cancelLocalPair() {
    return this.#run(async () => {
      if (managed || !this.localPair) return;
      await broker("cancelLocalPair", { id: this.localPair.id });
      delete this.#local.pair;
      await this.#save();
    });
  }

  #reader(id) {
    const device = this.#roster.find(d => d.id === id && !d.pending && d.sidebar && !d.operator && !d.blocked);
    if (!device) throw new Error("Choose a sidebar reader.");
    return device;
  }

  async #open(name, field, local = this.#local.places?.[name]) {
    const entry = field?.keys?.[this.#client.id];
    const previous = local?.grant === entry?.grant ? local : null;
    if (previous?.generation === field?.generation && entry) {
      if (previous.sender !== entry.sender) throw new Error("The key issuer changed.");
    } else {
      const readers = this.#roster.filter(d => !d.pending && d.sidebar);
      const issuer = readers.find(d => d.publicKey === entry?.sender);
      // The owner issues every new collection key. The directory's word that
      // another device manages access is not enough.
      if (!issuer || (issuer.id !== this.#client.id && issuer.id !== this.#client.credentials().owner)) {
        throw new Error("Check the sharing device.");
      }
    }
    return readCollection(this.#client, name, field, previous);
  }

  // The owner issues access for every computer, so its own copy must be one it
  // sealed itself or one this computer can already open.
  async #checkIssuer(owner, name, field) {
    if (field?.keys[this.#client.id]) await this.#open(name, field);
    else if (field && field.keys[owner.id]?.sender !== owner.credentials().publicKey) {
      throw new Error("Check the sharing device.");
    }
  }

  async #editCollection(name, id, enabled) {
    if (!this.sidebar || !this.canApprove || !collections.includes(name)) throw new Error("Cannot change sharing.");
    const device = this.#reader(id);
    // A manager is trusted to issue new collection keys. Revoke that trust
    // together with its sidebar key, never by dropping just one envelope.
    if (!enabled && device.manager) throw new Error("Remove the manager to revoke its access.");
    this.#latest = await this.#client.editSidebar(async (owner, update, devices) => {
      const { state } = this.#checkUpdate(update);
      await this.#checkIssuer(owner, name, state[name]);
      if (enabled) {
        if (!state[name]) await grantCollection(owner, name, state, devices.find(d => d.id === owner.id));
        await grantCollection(owner, name, state, device);
      } else await revokeCollection(owner, name, state, id, devices);
      state.version = 1;
    });
    this.changed();
  }

  setCollection(name, id, enabled) {
    return this.#run(async () => {
      if (id === this.#client.id || !this.access(name, id).canGrant) throw new Error("Choose another device.");
      await this.#editCollection(name, id, enabled);
    });
  }

  async #openCollection(name) {
    // Another computer may have given access since the last read.
    const update = await this.#client.read(this.#latest?.revision ?? 0);
    if (update) this.#latest = this.#checkUpdate(update);
    const access = this.access(name);
    if (!access.granted) {
      if (!access.canGrant) throw new Error("Ask for access.");
      await this.#editCollection(name, this.#client.id, true);
    }
    const field = this.#latest.state[name];
    const { grant, sender } = field.keys[this.#client.id];
    const { binding, epoch } = await this.#open(name, field);
    this.#local.places = { ...this.#local.places, [name]: { grant, base: {}, binding, epoch,
      generation: field.generation, iv: field.iv, sender, readers: Object.keys(field.keys).sort() } };
  }

  async #setupClient() {
    if (!this.canSetupFleet) throw new Error("Use the original owner profile.");
    const credentials = this.#client.credentials();
    return credentials.owner ? this.#client : Connect.restore(credentials, { originalOwner: true, checkSidebar });
  }

  get passphraseUnsure() { return !!this.#local?.phraseChange; }
  get passphraseChanged() { return !this.passphraseUnsure && !!this.#local?.phraseChanged; }

  #noticeChange() {
    if (!this.#local || this.passphraseUnsure || this.passphraseChanged) return;
    this.#local.phraseChanged = true;
    this.#status(this.status);
  }

  // Which fields to show for the passphrase. The single field opens a Fleet with suggested words too.
  async phraseKind() {
    const client = this.#client, saved = this.#local?.localGrant?.salt;
    const known = client?.fleetSalt ?? this.#local?.phrase?.salt ?? saved;
    return client?.phraseKind(this.#unlock.signal, salt => {
      if (client === this.#client && known && known !== salt &&
          known === (client.fleetSalt ?? this.#local?.phrase?.salt ?? saved)) this.#noticeChange();
    }).catch(() =>
      saved ? phraseKind(Uint8Array.fromBase64(saved, { alphabet: "base64url" })) : "own");
  }

  // What this computer knows about the passphrase, never the passphrase itself. A week without typing it
  // asks for it once.
  get phraseCheck() {
    const { since, checked, typed, dismissed } = this.#local?.phrase ?? {};
    return {
      checked,
      due: !!this.fleet && !!since && !typed && !dismissed && !this.phoneKeys.length &&
        Date.now() - since >= 7 * 24 * 60 * 60_000,
    };
  }

  async #recordPhrase(change) {
    if (!this.#local) return;
    if (change?.checked && this.#client.fleetSalt) {
      delete this.#local.phraseChange;
      delete this.#local.phraseChanged;
      change.salt = this.#client.fleetSalt;
    }
    this.#local.phrase = { since: Date.now(), ...this.#local.phrase, ...change };
    await this.#save();
  }

  dismissPhraseCheck() {
    return this.#run(() => this.#recordPhrase({ dismissed: true }));
  }

  async #replaceProfile(next, nextLocal, saved, status, fleetOverride) {
    clearTimeout(this.#timer);
    this.#watch?.abort();
    this.#unlock.abort();
    this.#unlock = new AbortController();
    this.#closeManagement();
    this.#client?.lock();
    this.#desktopHosts.clear();
    this.#latest = this.#localGrant = this.#directGrants = this.#verified = this.#statusKey = this.#ticket = null;
    this.#directPaths = {};
    this.#legacyManager = null;
    this.#roster = [];
    this.#fleetEvents = [];
    this.#replacement = null;
    this.#oldFleets = [];
    this.#freshClient = null;
    this.#moveCode = null;
    this.#checkingMoves = null;
    this.#routes = [];
    this.#editors = [];
    this.#deferredThreads = [];
    this.#sought.clear();
    this.#attached = this.#dirty = this.#working = this.#changesPending = this.routeError = this.pairingError = false;
    this.#failures = 0;
    this.#client = next;
    this.#local = nextLocal;
    const credentials = next.credentials();
    this.#instance = credentials.instance;
    this.#vaultRevision = credentials.vaultRevision;
    this.#offlineVault = credentials.pendingVault ?? credentials.offlineVault;
    this.#separateOwner = credentials.separateOwner;
    this.#fleet = fleetOverride ?? (next.canManageFleet ? {
      owner: credentials.owner, recipient: next.id,
      ...next.fleetView(status), syncAvailable: status.syncAvailable === true,
    } : null);
    await this.#forgetUnlock();
    this.#remembered = saved && protectLocal(saved);
    Services.obs.notifyObservers(null, guidanceRevokedTopic);
    this.#status("connecting");
    await this.#members(status);
    this.#status("ready");
    this.#schedule(0);
  }

  beginFreshFleet(leak = false, signal) {
    return this.#run(async () => {
      if (!this.connected || !this.#client) throw new Error("Connect first.");
      if (this.#freshClient) {
        const current = await this.#freshClient.status(signal).catch(() => null);
        if (current && ["sign-in", "pending"].includes(current.status)) {
          this.#local.freshSignIn.leak = !!leak;
          await this.#save();
          return { signIn: this.freshSignIn, status: current.status };
        }
        this.#freshClient = null;
      }
      const next = await Connect.begin(this.origin, this.name, signal, { checkSidebar });
      this.#freshClient = next;
      this.#local.freshSignIn = { credentials: next.credentials(), leak: !!leak };
      await this.#save();
      this.#status(this.status);
      return { signIn: this.freshSignIn, status: "sign-in" };
    });
  }

  checkFreshSignIn(signal) {
    return this.#run(async () => {
      if (!this.#freshClient) return { status: "none" };
      try {
        const result = await this.#freshClient.status(signal);
        this.#newFleetSupported = result.newFleet === 1;
        return { status: result.status, newFleet: result.newFleet === 1 };
      } catch (error) {
        if (error.code === "revoked" || error.status === 401) {
          this.#freshClient = null;
          delete this.#local.freshSignIn;
          await this.#save();
          error.status = 410;
        }
        throw error;
      }
    });
  }

  cancelFreshFleet() {
    return this.#run(async () => {
      const client = this.#freshClient;
      this.#freshClient = null;
      if (this.#local?.freshSignIn) {
        delete this.#local.freshSignIn;
        await this.#save();
      }
      if (client) await client.cancel().catch(() => {});
      this.#status(this.status);
    });
  }

  startNewFleet(passphrase, kind, { remember = this.autoUnlock, leak = false } = {}, signal) {
    return this.#run(async () => {
      const pending = this.connected ? this.#freshClient : this.#client;
      if (!pending) throw Object.assign(new Error("Sign in first."), { status: 401 });
      const oldCredentials = this.connected ? this.#client.credentials() : null;
      let oldHosts = null;
      if (this.fleet) {
        const localOps = (typeof localOperators === "function" ? await localOperators().catch(() => null) : null) ?? [];
        const activeHosts = this.fleet.hosts.filter(h => !this.#roster.some(d => d.id === h.id && d.blocked));
        const grouped = Map.groupBy(activeHosts, h => this.fleet.devices[h.id]?.computer ?? h.id);
        oldHosts = [];
        for (const [computer, group] of grouped) {
          const name = this.fleet.devices[computer]?.name || group[0].name;
          const hostIds = group.map(h => h.id);
          const here = computer === this.#client.id || hostIds.some(id => localOps.includes(id));
          oldHosts.push({ id: computer, name, hostIds, here });
        }
      }
      let saved, writtenLocal;
      const next = await pending.startNewFleet(passphrase, kind, {
        installed: true,
        remember: remember ? key => { saved = key; } : undefined,
        system,
        save: async client => {
          const nextLocal = {
            active: true, joinPending: true, items: {}, revision: 0, issued: {},
            autoUnlock: !!remember,
            phrase: { since: Date.now(), checked: Date.now(), typed: false, dismissed: false, salt: client.fleetSalt },
            freshMove: { startedAt: Date.now(), leak: !!leak, knownHosts: oldHosts, moved: {}, oldCredentials },
          };
          await this.#write(file, { value: protectLocal({ credentials: client.credentials(), local: nextLocal }) });
          writtenLocal = nextLocal;
        },
      }, signal);
      const status = await next.status(signal);
      await this.#replaceProfile(next, writtenLocal, saved, status);
      this.#moveCode = await next.showMoveCode(passphrase, signal).catch(() => null);
      this.#status(this.status);
      return { code: this.#moveCode };
    });
  }

  showMoveCode(passphrase, signal) {
    return this.#run(async () => {
      if (!this.fleet) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
      this.#moveCode = await this.#client.showMoveCode(passphrase, signal);
      this.#status(this.status);
      return this.#moveCode;
    });
  }

  nextMoveCode() {
    if (!this.#client) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
    this.#moveCode = this.#client.nextMoveCode();
    return this.#moveCode;
  }

  hideMoveCode() {
    this.#moveCode = null;
    this.#client?.hideMoveCode();
  }

  async checkMoves(signal) {
    const client = this.#client;
    if (!client) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
    if (this.#checkingMoves) return this.#checkingMoves;
    const run = (async () => {
      const result = await client.checkMoves(signal);
      if (client !== this.#client) return { code: null, moved: [] };
      this.#moveCode = result.code;
      if (result.moved.length) await this.#recordMoved(result.moved);
      return result;
    })();
    this.#checkingMoves = run;
    try { return await run; } finally {
      if (this.#checkingMoves === run) this.#checkingMoves = null;
    }
  }

  #recordMoved(moved, { dropOldCredentials = false } = {}) {
    return this.#run(async () => {
      if (!this.#local) return;
      if (this.#local.freshMove) {
        this.#local.freshMove.moved ??= {};
        for (const host of moved) this.#local.freshMove.moved[host.id] = { id: host.id, name: host.name };
        if (dropOldCredentials) delete this.#local.freshMove.oldCredentials;
        await this.#save();
      }
      await this.#refreshFleet().catch(() => {});
      await this.#members(await this.#client.status()).catch(() => {});
      this.#status(this.status);
    });
  }

  finishFreshMove() {
    return this.#run(async () => {
      this.hideMoveCode();
      if (this.#local?.freshMove) {
        delete this.#local.freshMove;
        await this.#save();
      }
      this.#status(this.status);
    });
  }

  async localMovableHosts() {
    if (typeof localMove !== "function") return [];
    try {
      return (await localMove()) ?? [];
    } catch (error) {
      if (error?.status === 426) throw error;
      if (error?.status === 502 || /unknown|unsupported|not found/i.test(error?.message || "")) {
        throw Object.assign(new Error("Update Nostreka on this computer first."), { status: 426, code: "upgrade" });
      }
      throw error;
    }
  }

  async moveThisComputer(signal) {
    const client = this.#client;
    if (!client || !this.fleet) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
    if (!this.#moveCode) throw Object.assign(new Error("Passphrase required."), { status: 403, code: "passphrase" });
    const hosts = await this.localMovableHosts();
    if (!hosts.length) {
      await this.#recordMoved([], { dropOldCredentials: true });
      return { moved: [] };
    }
    const oldCredentials = this.#local?.freshMove?.oldCredentials;
    let done = false;
    const moved = [];
    const loop = (async () => {
      while (!done && !signal?.aborted) {
        try {
          const result = await this.checkMoves(signal);
          moved.push(...result.moved);
        } catch (error) {
          if (signal?.aborted || error?.code === "passphrase") break;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    })();
    try {
      if (oldCredentials) {
        const oldClient = await Connect.restore(oldCredentials, { checkSidebar });
        await oldClient.moveComputer(this.#moveCode, {
          hosts,
          agree: move => agreeLocalMove(move),
        }, signal);
        if (typeof completeLocalMove === "function") await completeLocalMove();
      } else {
        await moveLocalHosts(this.#moveCode);
      }
    } finally {
      done = true;
      await loop;
    }
    const recorded = moved.length ? moved : hosts.map(h => ({ id: h.id, name: h.name }));
    await this.#recordMoved(recorded, { dropOldCredentials: true });
    return { moved: recorded };
  }

  async moveToNewFleet(code, computerName, signal) {
    if (!this.connected || !this.#client) throw Object.assign(new Error("Connect first."), { status: 401 });
    const hosts = await this.localMovableHosts();
    if (!hosts.length) throw Object.assign(new Error("No local computer waiting to move."), { status: 404, code: "no-local-host" });
    const name = computerName || hosts[0]?.name || this.name;
    const joining = await Connect.begin(this.origin, this.name, signal, { checkSidebar });
    const access = await this.#client.moveComputer(code, {
      hosts,
      browser: { id: joining.id, name: this.name, system },
      agree: move => agreeLocalMove(move),
    }, signal);
    await this.#run(async () => {
      this.#local.pendingMove = { joining: joining.credentials(), access, computerName: name };
      await this.#save();
      await this.#finishPendingMove(signal);
    });
    return { name };
  }

  async #finishPendingMove(signal) {
    const pending = this.#local?.pendingMove;
    if (!pending) return;
    if (typeof completeLocalMove === "function") await completeLocalMove();
    const joining = await Connect.restore(pending.joining, { checkSidebar });
    await joining.status(signal);
    let saved;
    const remember = this.autoUnlock;
    const fleet = await joining.joinMovedFleet(pending.access, {
      localOperators,
      remember: remember ? key => { saved = key; } : undefined,
      system,
    }, signal);
    const nextLocal = {
      active: true, joinPending: true, items: {}, revision: 0, issued: {},
      autoUnlock: remember,
      movedDone: { name: pending.computerName, at: Date.now() },
    };
    await this.#write(file, { value: protectLocal({ credentials: joining.credentials(), local: nextLocal }) });
    const after = await joining.status(signal);
    await this.#replaceProfile(joining, nextLocal, saved, after, fleet);
  }

  async oldFleetPhraseKind(id, signal) {
    const target = id || this.#oldFleets[0]?.id;
    if (!this.#client || !target) return "own";
    return this.#client.phraseKind(signal, undefined, target).catch(() => "own");
  }

  restoreFleet(passphrase, id, signal) {
    return this.#run(async () => {
      if (!this.#client) throw Object.assign(new Error("Connect first."), { status: 401 });
      const candidates = [id, ...this.#oldFleets.map(f => f.id)].filter((v, i, a) => v && a.indexOf(v) === i);
      if (!candidates.length) throw Object.assign(new Error("No old Fleet to restore."), { status: 404 });
      const movedInNew = this.fleet && !this.#replacement
        ? this.fleet.hosts.filter(h => !this.#roster.some(d => d.id === h.id && d.blocked))
          .map(h => ({ id: h.id, name: h.name, hostIds: [h.id], here: false }))
        : [];
      const remember = this.autoUnlock;
      let saved, writtenLocal, restored, lastError;
      for (const candidate of candidates) {
        saved = writtenLocal = undefined;
        try {
          restored = await this.#client.restoreFleet(passphrase, candidate, {
            installed: true,
            remember: remember ? key => { saved = key; } : undefined,
            system,
            save: async client => {
              const nextLocal = {
                active: true, joinPending: true, items: {}, revision: 0, issued: {},
                autoUnlock: remember,
                phrase: { since: Date.now(), checked: Date.now(), typed: true, dismissed: false, salt: client.fleetSalt },
                ...(movedInNew.length ? { freshMove: { startedAt: Date.now(), leak: false, knownHosts: movedInNew, moved: {}, restoredBack: true } } : {}),
              };
              await this.#write(file, { value: protectLocal({ credentials: client.credentials(), local: nextLocal }) });
              writtenLocal = nextLocal;
            },
          }, signal);
          break;
        } catch (error) {
          lastError = error;
          if (error.status !== 403) throw error;
        }
      }
      if (!restored) throw lastError;
      if (restored === this.#client) {
        this.#replacement = null;
        delete this.#local.dismissedReplacement;
        delete this.#local.freshMove;
        delete this.#local.freshSignIn;
        if (!this.fleet) {
          const unlockSignal = signal ? AbortSignal.any([this.#unlock.signal, signal]) : this.#unlock.signal;
          await this.#unlockFleet(passphrase, remember, unlockSignal);
        } else {
          await this.#save();
          await this.#members(await this.#client.status(signal));
        }
        await this.#recordPhrase({ checked: Date.now(), typed: true });
        this.#status(this.status);
        return { movedCount: 0 };
      }
      const status = await restored.status(signal);
      await this.#replaceProfile(restored, writtenLocal, saved, status);
      return { movedCount: movedInNew.length };
    });
  }

  setupFleet(passphrase, hosts, remember = false, kind = "own") {
    const { signal } = this.#unlock;
    return this.#run(async () => {
      signal.throwIfAborted();
      const owner = await this.#setupClient();
      await owner.createFleetVault(passphrase, hosts, {}, kind);
      this.#client = owner;
      await this.#recordPhrase({ since: Date.now(), checked: Date.now(), typed: false, dismissed: false });
      return this.#unlockFleet(passphrase, remember, signal);
    });
  }

  async #resumeFleet() {
    let remembered;
    try {
      remembered = readLocal(this.#remembered);
    } catch {
      // A damaged unlock record must not prevent ordinary sidebar sync.
      return this.#forgetUnlock();
    }
    try {
      const { signal } = this.#unlock;
      const fleet = await this.#client.unlockFleet(undefined, signal, { remembered, localOperators, installed: true, system });
      const status = await this.#enroll(fleet, signal, true);
      // Older profiles recorded this choice only by saving the unlock key.
      this.#local.autoUnlock ??= true;
      this.#remembered = null;
      if (!this.#local.phrase) await this.#recordPhrase().catch(error => { console.error(error); });
      return status;
    } catch (error) {
      this.#client.lock();
      if (!this.#remembered || this.#stopping) return;
      // A revoked vault owner need not be this profile. Keep the device and
      // its sidebar connected. Transient errors use the regular sync retry.
      if (error.code === "unauthorized" || error.code === "revoked" && remembered?.owner === this.#client.id) throw error;
      if (![400, 401, 403, 404, 409, 410].includes(error.status)) throw error;
      if (error.code === "passphrase-changed") {
        this.#noticeChange();
        await this.#save();
      }
      await this.#forgetUnlock();
    }
  }

  async #saveUnlock() {
    // A pending pairing isn't trusted until the owner actually approves it.
    if (!this.connected || this.#stopping) return;
    const unlock = this.#unlock;
    const value = protectLocal({ ...readLocal(this.#remembered), recipient: this.#client.id });
    this.#remembered = null;
    await IOUtils.writeJSON(unlockFile, { value }, { tmpPath: unlockFile + ".tmp" });
    // A lock while the atomic write was in flight may have removed the old file.
    if (unlock !== this.#unlock) return this.#forgetUnlock();
    await IOUtils.setPermissions(unlockFile, 0o600);
  }

  #forgetUnlock() {
    this.#remembered = null;
    this.#localGrant = null;
    this.#directGrants = null;
    this.#directPaths = {};
    return IOUtils.remove(unlockFile, { ignoreAbsent: true });
  }

  async #unlockLocal(passphrase, signal, remember = true) {
    const access = this.#local.localGrant
      ? await this.#client.openLocalGrant(this.#local.localGrant, { passphrase })
      : null;
    const direct = this.#local.directGrants
      ? await this.#client.openDirectGrants(this.#local.directGrants, { passphrase })
      : null;
    signal.throwIfAborted();
    this.#local.autoUnlock = !!remember;
    if (!remember) {
      this.#remembered = null;
      await IOUtils.remove(unlockFile, { ignoreAbsent: true });
    }
    await this.#save();
    this.#localGrant = access;
    this.#directGrants = direct;
    await connectRoutes(await this.initialRoutes());
    this.#status("offline");
  }

  // Automatic unlock opens what this computer already has. Only the passphrase adds access.
  async #enroll(fleet, signal, remembered = false) {
    signal.throwIfAborted();
    const status = remembered ? await this.#client.status(signal) : await this.#client.allowFleet({ recipient: fleet.recipient });
    signal.throwIfAborted();
    if (status.status !== "connected") throw new Error("Expected an approved device");
    fleet.devices = this.#client.fleetDevices;
    this.#fleet = fleet;
    await this.#reconcileFleetRoles();
    signal.throwIfAborted();
    return fleet.hosts.some(h => h.services.includes("browser")) ? this.#client.status(signal) : status;
  }

  async #unlockFleet(passphrase, remember, signal) {
    signal.throwIfAborted();
    if (this.#local.denied) throw new Error("Fleet locked.");
    if (this.canUnlockLocal && Services.io.offline) return this.#unlockLocal(passphrase, signal, remember);
    let saved;
    let fleet;
    try {
      fleet = await this.#client.unlockFleet(passphrase, signal, {
        localOperators, installed: true, system,
        remember: remember ? key => { saved = key; } : undefined,
      });
    } catch (error) {
      signal.throwIfAborted();
      const offline = error instanceof TypeError || error.name === "AbortError" || error.status >= 500 ||
        error.status === 408 || error.status === 429;
      if (!offline || !this.canUnlockLocal) throw error;
      return this.#unlockLocal(passphrase, signal, remember);
    }
    // A key saved earlier may belong to an older vault. The new one is saved once everything works.
    await this.#forgetUnlock();
    let status;
    try {
      // The first computer stays the owner until this succeeds.
      if (this.connected && fleet.owner === this.#client.id) {
        await this.#handOver(signal).catch(error => { signal.throwIfAborted(); console.error(error); });
        fleet.recipient = this.#client.id;
      }
      status = await this.#enroll(fleet, signal);
      if (this.#local.handingOver) {
        await this.#finishHandOver(fleet).catch(error => { console.error(error); });
        status = await this.#client.status(signal);
      }
    } catch (error) {
      this.#client.lock();
      throw error;
    }
    this.#local.autoUnlock = !!remember;
    this.#remembered = saved && protectLocal(saved);
    if (!this.connected) await this.#activate(status);
    else {
      await this.#save();
      await this.#members(status);
    }
    if (this.connected && this.#failures) {
      this.#failures = 0;
      this.#schedule(0);
      this.#status("ready");
    } else this.#status(this.status);
    return this.fleet;
  }

  unlockFleet(passphrase, remember = false) {
    const { signal } = this.#unlock;
    return this.#run(async () => {
      const fleet = await this.#unlockFleet(passphrase, remember, signal);
      await this.#recordPhrase({ checked: Date.now(), typed: true });
      return fleet;
    });
  }

  // Keep the same Fleet object, so a choice waiting for the passphrase stays valid.
  confirmFleet(passphrase, { remember = false } = {}) {
    const { signal } = this.#unlock;
    return this.#run(async () => {
      signal.throwIfAborted();
      const fleet = this.fleet;
      if (!fleet) {
        await this.#unlockFleet(passphrase, remember, signal);
        return this.#recordPhrase({ checked: Date.now(), typed: true });
      }
      let saved;
      const previousSalt = this.#client.fleetSalt;
      const { changed, ...pins } = await this.#client.confirmFleet(passphrase, signal, {
        remember: remember || this.#local.autoUnlock ? key => { saved = key; } : undefined,
      }).catch(error => {
        if (error.code === "passphrase-changed") this.#noticeChange();
        throw error;
      });
      Object.assign(fleet, pins);
      await this.#resealLocalGrant();
      await this.#recordPhrase({ checked: Date.now(), typed: true });
      if (this.#needs.length) {
        await this.#client.status().then(status => this.#members(status)).catch(error => { console.error(error); });
        this.#status(this.status);
      }
      if (saved && (remember || previousSalt !== this.#client.fleetSalt)) {
        this.#local.autoUnlock = true;
        this.#remembered = protectLocal(saved);
        await this.#save();
        if (!this.moving) await this.#saveUnlock();
      }
      if (this.#local.handingOver) await this.#finishHandOver(fleet).catch(error => { console.error(error); });
      if (changed) throw Object.assign(new Error("Fleet changed."), { status: 409, code: "fleet-changed" });
    });
  }

  async #resealLocalGrant() {
    if (this.#localGrant && this.#local.localGrant?.salt !== this.#client.fleetSalt) {
      this.#local.localGrant = await this.#client.sealLocalGrant(this.#localGrant);
    }
    if (this.#directGrants && this.#local.directGrants?.salt !== this.#client.fleetSalt) {
      this.#local.directGrants = await this.#client.sealDirectGrants(this.#directGrants);
    }
  }

  changeFleetPassphrase(next, repeated, kind) {
    return this.#changePassphrase({ next, repeated, kind });
  }

  checkFleetPassphraseChange() {
    return this.#changePassphrase();
  }

  #changePassphrase(input) {
    const { signal } = this.#unlock;
    return this.#run(async () => {
      signal.throwIfAborted();
      const local = this.#local;
      let saved, result;
      const remember = local.autoUnlock ? key => { saved = key; } : undefined;
      try {
        if (input) {
          const pending = async change => {
            local.phraseChange = change;
            await this.#save();
          };
          result = await this.#client.changeFleetPassphrase(input.next, input.repeated, input.kind,
            signal, { pending, remember });
        } else {
          result = await this.#client.checkFleetPassphraseChange(local.phraseChange, signal, remember);
        }
      } catch (error) {
        delete local.phraseChange;
        if (error.code === "passphrase-changed") this.#noticeChange();
        await this.#save();
        throw error;
      }
      if (result === "unsure" || signal.aborted) return result;
      // A concurrent edit can leave the passphrase intact but change the
      // revision we must replace when retrying with the same saved words.
      if (result === "unchanged") await this.#refreshFleet().catch(() => {});
      const { after } = local.phraseChange;
      delete local.phraseChange;
      // Saving the profile cannot undo a confirmed server write.
      try {
        if (result === "changed" && this.#client.fleetSalt === after) {
          await this.#resealLocalGrant();
          await this.#recordPhrase({ checked: Date.now(), typed: true });
          if (saved && !signal.aborted) {
            this.#remembered = protectLocal(saved);
            if (!this.moving) await this.#saveUnlock();
          }
        } else {
          if (result === "changed") this.#noticeChange();
          await this.#save();
        }
      } catch (error) { console.error(error); }
      return result;
    });
  }

  setAutoUnlock(enabled) {
    return this.#run(async () => {
      if (!this.connected || !this.fleet) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
      if (!enabled) {
        this.#local.autoUnlock = false;
        this.#remembered = null;
        await IOUtils.remove(unlockFile, { ignoreAbsent: true });
        await this.#save();
        this.#status(this.status);
        return;
      }
      if (!this.#remembered && !(await IOUtils.exists(unlockFile))) {
        throw Object.assign(new Error("Enter the Fleet passphrase."), { status: 403, code: "passphrase", remember: true });
      }
      this.#local.autoUnlock = true;
      await this.#save();
      if (this.#remembered && !this.moving) await this.#saveUnlock();
      this.#status(this.status);
    });
  }

  get moving() {
    return !!this.#local?.handingOver || !!this.fleet && this.fleet.owner === this.#client.id;
  }

  async #handOver(signal) {
    const next = this.#local.next && await this.#resumeHandOver() || await this.#client.successor(signal);
    if (next === this.#client) return;
    this.#local.next = next.credentials();
    await this.#save();
    let failure;
    await this.#client.adopt(next, signal).catch(error => { failure = error; });
    if (await this.#resumeHandOver() !== this.#client) throw failure ?? new Error("Connect refused the new key.");
  }

  // Connect may have accepted the new key without its answer arriving here.
  async #resumeHandOver() {
    const next = await Connect.restore(this.#local.next, { checkSidebar });
    const { status, routes } = await next.status().catch(error => {
      if (error.code !== "revoked") throw error;
      return {};
    });
    if (status !== "connected") {
      if (status) return next;
      delete this.#local.next;
      return void await this.#save();
    }
    // This computer gets its own route to the same host. The verified host stays the same.
    const { routes: before = [] } = await this.#client.status();
    const moved = id => {
      const old = before.find(r => r.id === id);
      return old && routes.find(r => r.host === old.host && r.service === old.service)?.id;
    };
    const { next: _, localGrant, directGrants, tetRouteId, verified, ...local } = this.#local;
    if (moved(tetRouteId)) local.tetRouteId = moved(tetRouteId);
    if (verified) {
      const pin = value => ({ ...value, routeId: moved(value.routeId) ?? value.routeId });
      local.verified = { hosts: verified.hosts.map(pin), ...(verified.tet && { tet: pin(verified.tet) }) };
    }
    this.#client.moveFleet(next);
    this.#client = next;
    this.#local = { ...local, manager: false, handingOver: { sidebar: local.sidebar } };
    this.#localGrant = this.#latest = null;
    this.#attached = false;
    if (this.#fleet) this.#fleet.recipient = next.id;
    await this.#save();
    return next;
  }

  // Move the sidebar and collection access of the old identity. The
  // data on this computer stays, so nothing has to merge again.
  async #finishHandOver(fleet) {
    const { places = {}, handingOver } = this.#local;
    fleet.devices = await this.#client.finishHandOver().catch(async error => {
      // Another computer changed Fleet meanwhile. The next try starts from the newer one.
      if (error.status === 409) await this.#refreshFleet().catch(() => {});
      throw error;
    });
    const moved = {};
    if (handingOver.sidebar && Object.keys(places).length) {
      await this.#client.editSidebar(async (owner, { state }, devices) => {
        const here = devices.find(d => d.id === this.#client.id);
        for (const [name, local] of Object.entries(places)) {
          const field = state[name];
          if (field?.keys[owner.id]?.grant !== local.grant) continue;
          await readCollection(owner, name, field, local);
          await grantCollection(owner, name, state, here);
          const { grant, sender } = field.keys[here.id];
          moved[name] = { ...local, grant, sender };
        }
      });
    }
    const local = { ...this.#local, sidebar: handingOver.sidebar, places: { ...places, ...moved } };
    delete local.handingOver;
    this.#local = local;
    await this.#save();
  }

  allowFleet(selection) {
    return this.#run(async () => {
      if (selection.manage && !this.#client.canManageProviders) {
        throw new Error("Unlock Fleet to manage providers.");
      }
      const result = await this.#client.allowFleet(selection);
      await this.#activate(result);
    });
  }

  #closeManagement() {
    for (const route of this.#routes) {
      if (route.service === "manage" && route.device === this.#client.id) {
        broker("revokeProviders", { routeId: route.id }).catch(() => {});
      }
    }
  }

  lockFleet() {
    this.#unlock.abort();
    this.#desktopHosts.clear();
    this.#unlock = new AbortController();
    this.#closeManagement();
    const forget = this.#forgetUnlock();
    this.#client?.lock();
    this.#fleet = null;
    this.#editors = [];
    Services.obs.notifyObservers(null, guidanceRevokedTopic);
    for (const d of this.#roster) {
      d.name = d.id.slice(0, 12);
      delete d.kind;
    }
    this.#attached = false;
    this.#verified = null;
    this.#watch?.abort();
    const detach = !managed && connectRoutes({ routes: [] }).catch(() => {});
    const lock = this.#run(async () => {
      await detach;
      this.#client?.lock();
      this.#fleet = null;
      if (!managed) await connectRoutes(await this.initialRoutes());
      this.#status(this.status);
    });
    return Promise.all([forget, lock]);
  }

  get offlinePhraseKind() {
    return this.connected && !this.#local.denied && this.#client.offlinePhraseKind;
  }

  get directBlocks() {
    return (this.#local?.blocks ?? []).map(({ block, confirmed, forwarded }) =>
      ({ target: block.target, confirmed, forwarded }));
  }

  offlineDevices(passphrase) {
    return this.#run(() => this.#offlineDevices(passphrase));
  }

  async #offlineDevices(passphrase) {
    const client = this.#client;
    const { hosts, devices } = await client.openOfflineFleet(passphrase);
    if (client !== this.#client || !this.offlinePhraseKind) throw new Error("Fleet changed.");
    const names = new Map(hosts.map(h => [h.id, h.name]));
    for (const [id, device] of Object.entries(devices)) names.set(id, device.name || names.get(id));
    return [...names].filter(([id]) => id !== client.id && id !== client.credentials().owner)
      .map(([id, name]) => ({ id, name, kind: devices[id]?.kind ?? "host" }));
  }

  blockDirectly(passphrase, target) {
    const client = this.#client;
    return this.#run(async () => {
      if (!this.offlinePhraseKind || client !== this.#client) throw new Error("Fleet changed.");
      const { hosts, sign } = await client.openOfflineFleet(passphrase);
      const block = await sign(target);
      const blocks = this.#local.blocks ??= [];
      let item = blocks.find(b => b.block.target === target);
      if (!item) {
        item = { block, confirmed: [], forwarded: false };
        blocks.push(item);
      }
      // A restart after a host has acted must not lose the request for Connect.
      await this.#save();
      this.#schedule(0);
      const confirmed = await broker("ownerBlock", { block, hosts: hosts.map(h => h.id) }).catch(() => []);
      item.confirmed = [...new Set([...item.confirmed, ...confirmed])];
      await this.#save();
      this.#status(this.status);
    });
  }

  async #forwardBlocks() {
    let changed = false;
    for (const item of this.#local.blocks ?? []) {
      if (item.forwarded) continue;
      try {
        await this.#client.forwardBlock(item.block, this.#attempt());
        item.forwarded = true;
        changed = true;
      } catch (error) {
        // Do not wait for another timeout for every target in an outage.
        if (!error.status || error.status >= 500) break;
      }
    }
    if (changed) await this.#save();
  }

  async fleetStatus() {
    if (this.fleet) return this.#client.fleetStatus();
  }

  setStun(enabled) {
    return this.#run(async () => {
      if (!this.fleet) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
      await this.#client.setStun(enabled);
    });
  }

  async browserAdmin(fleet, host, action, target = {}) {
    const route = this.#routes.find(r => !r.pending && r.host === host && r.service === "browser" &&
      r.device === this.#client.id);
    const valid = () => fleet && fleet === this.fleet && !managed && this.#attached && !this.routeError &&
      route && this.#routes.some(r => r.id === route.id && !r.pending && r.host === host && r.device === fleet.recipient);
    if (!valid()) throw new Error("Browser access unavailable.");
    const args = { host, routeId: route.id };
    let result;
    switch (action) {
      case "catalog": result = await broker("browserCatalog", args); break;
      case "closeUnused": result = await broker("browserCloseUnused", { ...args, pages: target.pages }); break;
      case "address": result = await broker("browserAddress", { ...args, page: target.page }); break;
      case "personal": result = await broker("browserPersonal", { ...args, url: target.url, ref: target.ref }); break;
      case "invite": result = await broker("browserInvite", { ...args, page: target.page, target: target.target, ref: target.ref }); break;
      case "status": result = await broker("browserStatus", args); break;
      case "update": result = await broker("browserUpdate", args); break;
      case "restart": result = await broker("browserRestart", { ...args, tabSet: target.tabSet, liveTabs: target.liveTabs }); break;
      case "close": result = await broker("browserCloseTab", { ...args, tab: target.tab, worker: target.worker,
        generation: target.generation }); break;
      case "signIns": result = await broker("browserSignIns", args); break;
      case "signOut": result = await broker("browserSignOut", { ...args, site: target.site }); break;
      case "signOutAll": result = await broker("browserSignOutAll", args); break;
      case "keepSignIns": result = await broker("browserKeepSignIns", { ...args, keep: target.keep }); break;
      case "onePassword": result = await broker("browserOnePassword", { ...args, target }); break;
      default: throw new Error("Invalid Browser action.");
    }
    if (!valid()) throw new Error("Browser access changed.");
    return result;
  }

  async hostLoad(routeId) {
    const fleet = this.fleet;
    const valid = () => fleet && fleet === this.fleet && this.#attached && !this.routeError &&
      this.#routes.some(r => !r.pending && r.id === routeId &&
        ["host", "tet", "storage"].includes(r.service) && r.device === this.#client.id);
    if (!valid()) return null;
    const sample = await broker("hostLoad", { routeId }).catch(() => null);
    return valid() ? sample : null;
  }

  shareGuidance(selection) {
    return this.#run(async () => {
      if (selection.fleet !== this.fleet) throw new Error("Access changed.");
      const id = await this.#client.shareGuidance(selection);
      await this.#members(await this.#client.status());
      return id;
    });
  }

  syncGuidance(selection) {
    return this.#run(async () => {
      if (selection.fleet !== this.fleet) throw new Error("Access changed.");
      const id = await this.#client.syncGuidance(selection);
      await this.#members(await this.#client.status());
      return id;
    });
  }

  importGuidance(selection) {
    return this.#run(async () => {
      if (selection.fleet !== this.fleet) throw new Error("Access changed.");
      const id = await this.#client.importGuidance(selection);
      await this.#members(await this.#client.status());
      return id;
    });
  }

  #editorRevoked(id) {
    this.#verified = null;
    this.#routes = this.#routes.filter(route => route.id !== id);
    this.#editors = this.#editors.filter(editor => editor.id !== id);
    Services.obs.notifyObservers(null, guidanceRevokedTopic, id);
  }

  revokeGuidance(fleet, { id, host, device }) {
    return this.#run(async () => {
      if (!fleet || fleet !== this.fleet) throw new Error("Access changed.");
      if (device === fleet.recipient && this.#editors.some(r => r.id === id && r.host === host)) {
        await this.#client.revoke(id);
        this.#editorRevoked(id);
      } else await this.#client.revokeSharedGuidance({ id, host, device });
      await this.#members(await this.#client.status());
      this.#status(this.status);
    });
  }

  async #reconcileFleetRoles() {
    const fleet = this.fleet;
    if (!fleet) return;
    // A failed host grant must not cost this browser its own unlock.
    const roles = await this.#client.reconcileFleetRoles().catch(() => ({ error: true }));
    if (fleet === this.fleet) fleet.roles = roles;
  }

  reconcileRoles() {
    return this.#change(async () => {
      if (!this.fleet) throw Object.assign(new Error("Unlock Fleet."), { status: 403 });
      await this.#reconcileFleetRoles();
      await this.#members(await this.#client.status());
      this.#status(this.status);
    });
  }

  saveFleetRoles(fleet, selection) {
    return this.#change(async () => {
      if (!fleet || fleet !== this.fleet) throw new Error("Access changed.");
      const pins = selection.browser
        ? await this.#client.saveBrowserAccess(selection.browser)
        : await this.#client.saveFleetRoles(selection);
      if (selection.browser) {
        pins.hosts = pins.hosts.filter(h => !fleet.unlistedHosts.some(u => u.id === h.id));
      }
      if (fleet !== this.fleet) return;
      this.#fleet = { ...fleet, ...pins };
      await this.#reconcileFleetRoles();
      if (selection.home) {
        try {
          await this.#client.grantComputers(selection.home);
        } catch {
          if (this.#fleet) this.#fleet.roles = { ...this.#fleet.roles, error: true };
        }
        if (this.#local.tetRouteId) {
          delete this.#local.tetRouteId;
          await this.#save();
        }
      }
      await this.#members(await this.#client.status());
      this.#status(this.status);
    });
  }

  revoke(id) {
    return this.#run(async () => {
      const route = this.#routes.find(r => r.id === id && !r.pending);
      if (!route || (route.service === "manage" ? !this.fleet : !this.canApprove)) throw new Error("Check this grant.");
      try {
        if (route.service === "manage") {
          await broker("revokeProviders", { routeId: id }).catch(() => {});
        }
        await this.#client.revokeAccess(id);
        if (route.service === "guidance" && route.device === this.#client.id) this.#editorRevoked(id);
      } finally {
        await this.#members(await this.#client.status());
      }
    });
  }

  approve(id, { trustOperator, phrase }) {
    return this.#run(async () => {
      const device = this.pending.find(d => d.id === id);
      if (!this.canSetupFleet || !device || !trustOperator || phrase !== device.phrase) {
        throw new Error("Verify the host and prepare its owner key first.");
      }
      const owner = await this.#setupClient();
      await owner.trustOperator(id);
      this.#client = owner;
      this.#local.operators ??= {};
      this.#local.operators[id] = { publicKey: device.publicKey, services: [...(device.services ?? [])] };
      await this.#save();
      await this.#members(await this.#client.status());
    });
  }

  #remove(id) {
    return this.#client.removeComputer(id, async (owner, state, remaining, removed) => {
      for (const name of collections) {
        await this.#checkIssuer(owner, name, state[name]);
        await revokeCollection(owner, name, state, removed, remaining);
      }
    });
  }

  async #removePin(id) {
    if (await this.#client.removeFleetDevice(id) && this.fleet) {
      const { hosts, unlistedHosts } = this.fleet;
      this.#fleet = { ...this.fleet, devices: this.#client.fleetDevices,
        hosts: hosts.filter(h => h.id !== id), unlistedHosts: unlistedHosts.filter(h => h.id !== id) };
    }
  }

  removeUnlistedHost(id) {
    return this.#run(async () => {
      if (!this.canApprove || !this.fleet?.unlistedHosts.some(h => h.id === id) ||
          this.#roster.some(d => d.id === id)) throw Object.assign(new Error("Check this host."), { status: 409 });
      await this.#removePin(id);
      this.changed();
    });
  }

  // Contacts between two people's Tets. Reading them needs the owner's key.
  contacts() {
    return this.#run(() => this.#client.personContacts());
  }

  withdrawContact(id) {
    return this.#run(async () => {
      await this.#client.withdrawPerson(id);
      return this.#client.personContacts();
    });
  }

  remove(id) {
    return this.#change(async () => {
      if (!this.devices.some(d => !d.here && d.id === id && d.canRemove)) throw new Error("Choose another device.");
      await this.#remove(id);
      if (this.#local.operators?.[id]) {
        delete this.#local.operators[id];
        await this.#save();
      }
      this.#setRoster(this.#roster.filter(d => d.id !== id));
      if (this.#local.issued[id]) {
        this.#local.issued[id].pending = true;
        await this.#save();
        await this.#revoke();
      }
      this.changed();
      if (this.fleet) await this.#removePin(id);
    });
  }

  async #deny() {
    this.#closeManagement();
    this.#attached = false;
    this.#local.denied = true;
    delete this.#local.localGrant;
    delete this.#local.directGrants;
    this.#statusKey = null;
    this.#failures = 0;
    this.#verified = null;
    this.#routes = [];
    this.#desktopHosts.clear();
    this.#client.lock();
    this.#fleet = null;
    this.#latest = null;
    this.#roster = [];
    for (const entry of Object.values(this.#local.issued)) entry.pending = true;
    Services.obs.notifyObservers(null, guidanceRevokedTopic);
    this.#status("denied");
    await this.#forgetUnlock();
    await this.#save();
    await this.#cleanup();
  }

  async #cleanup() {
    if (!managed) await connectRoutes(await this.initialRoutes()).catch(() => {});
    await this.#revoke();
  }

  disconnect() {
    return this.#run(async () => {
      if (!this.canDisconnect) throw new Error("Keep at least one trusted computer.");
      if (this.status !== "denied") {
        try {
          await this.#remove(this.#client.id);
        } catch (error) {
          if (error.status !== 401) throw error;
        }
        await this.#deny();
      } else await this.#cleanup();
      if (this.pendingRevocations) return this.#schedule(5000);
      clearTimeout(this.#timer);
      await IOUtils.remove(file, { ignoreAbsent: true });
      this.#client = this.#local = this.#latest = null;
      this.#statusKey = null;
      this.#roster = [];
      this.pairingError = false;
      this.#status("off");
    });
  }

  // An idle thread may get its placement after the sidebar arrives, with no further sync changes.
  refreshThreads(canOpen) {
    if (!this.sharing || !this.#deferredThreads.some(canOpen)) return;
    this.#dirty = true;
    this.changed();
  }

  changed(source) {
    if (!this.connected || this.#stopping || this.#collecting || this.status === "denied") return;
    // A sidebar notification can be a no-op. Never downgrade a pending edit or retry.
    this.#dirty = source === "tabs" ? this.#dirty || "tabs" : true;
    this.#watch?.abort();
    if (!this.#failures) this.#schedule(400);
  }

  #schedule(delay) {
    clearTimeout(this.#timer);
    if (this.#stopping) return;
    this.#observe();
    if (!Services.io.offline || this.status === "denied") {
      this.#timer = setTimeout(() => this.#run(() => this.#sync()), delay);
    }
  }

  // Every attempt that falls into a moment of signal counts, so unreachable never means a long wait.
  get #soon() {
    return Math.min(5000, 250 * 2 ** Math.min(this.#failures, 5)) * (0.8 + Math.random() * 0.4);
  }

  // A request can wait on a connection that died silently. Give up sooner than a
  // slow network needs, then allow more with each attempt.
  #attempt() {
    // AbortSignal.timeout needs a window, which a system module doesn't have.
    const controller = new AbortController();
    setTimeout(() => controller.abort(), Math.min(30_000, 8000 * 1.5 ** this.#failures));
    return controller.signal;
  }

  async #sync() {
    if (!this.connected || this.#stopping) return;
    let delay = 0;
    try {
      if (this.status === "denied") {
        await this.#cleanup();
        if (this.pendingRevocations) this.#schedule(5000);
        return;
      }
      if (Services.io.offline) return this.#schedule(0);
      this.#changesPending = false;
      await this.#forwardBlocks();
      if (this.#local.next) await this.#resumeHandOver();
      if (this.#local.pendingMove) {
        await this.#finishPendingMove(this.#attempt()).catch(error => { console.error(error); });
        if (!this.#local?.pendingMove) return;
      }
      // An unfinished move must not hold back tabs, so try again a little later.
      if (this.#local.handingOver && this.#client.authorized && this.fleet) {
        await this.#finishHandOver(this.fleet).catch(error => { console.error(error); });
      }
      const moving = this.#local.handingOver && this.#client.authorized;
      if (!managed && !this.#attached && this.fleet) {
        this.#ticket = this.#client.attach(this.#attempt());
        this.#ticket.catch(() => {});
      }
      const status = await this.#client.status(this.#attempt());
      await this.#members(status);
      if (this.#stopping) return;
      if (this.sharing) await this.#exchange();
      else {
        this.#dirty = false;
        this.#status("ready");
        delay = 15000;
      }
      this.#failures = 0;
      if (this.#local.blocks?.some(b => !b.forwarded)) delay = 30000;
      else if (this.#attached && !this.#dirty && !this.#changesPending && !this.pendingRevocations && !moving) return;
      if (this.#changesPending) delay = 60;
      else if (this.pendingRevocations || moving) delay = 5000;
      else if (this.routeError) delay = 3000;
    } catch (error) {
      if (!this.#watch?.signal.aborted) this.#working = false;
      if (!this.#watch) for (const name of collections) this.#changes.add(name);
      if (this.protectedSidebar && error.status === 423) {
        this.#status("ready");
        delay = 15000;
      } else if (this.#watch?.signal.aborted) {
        delay = 350;
      } else if (error.status === 409) {
        this.#dirty = true;
      } else if (error.code === "revoked") {
        this.#schedule(5000);
        await this.#deny();
        return;
      } else {
        if (!this.#local.denied) {
          const unlock = error.status === 403 && this.#local.sidebar && !this.#client.credentials().owner;
          const unreachable = error.name === "AbortError" || error instanceof TypeError || error.status >= 500 || error.status === 408;
          this.#status(unlock ? "unlock" : ({ 413: "full", 426: "upgrade", 429: "limited" })[error.status] ??
            (unreachable ? "offline" : "failed"));
        }
        this.#dirty = true;
        if (error.name === "AbortError" || error instanceof TypeError || error.status >= 500 || error.status === 408) {
          delay = this.#soon;
          // The next attempt must not reuse a connection that died silently. This also
          // makes other sites reconnect, so do it once per outage.
          if (!this.#failures++ && error.name === "AbortError") {
            Services.obs.notifyObservers(null, "net:prune-all-connections");
          }
        } else {
          const backoff = Math.min(300000, 5000 * 2 ** this.#failures++);
          delay = backoff * (0.8 + Math.random() * 0.4);
        }
      }
    } finally {
      this.#watch = null;
      this.#ticket = null;
    }
    this.#schedule(delay || (this.#dirty ? 350 : 0));
  }

  #checkUpdate(update) {
    if (update.revision < this.#local.revision || update.revision < (this.#latest?.revision ?? 0)) {
      throw new Error("Stale sidebar");
    }
    const { state } = update;
    if (state.version !== undefined && state.version !== 1) throw Object.assign(new Error("Update Nostreka to sync."), { status: 426 });
    // The shared data has no tabs until the first computer adds its own.
    if (Object.keys(state.items).length || Object.keys(this.#local.items).length) state.items = checkedItems(state.items);
    return update;
  }

  async #mergeCollections(state, next, places) {
    const excluded = new Set([this.origin, ...allHosts().map(h => h.origin)]);
    const changes = [];
    for (const name of collections) {
      const field = state[name];
      const local = places[name];
      if (!local || this.#local.handingOver) continue;
      if (field?.keys?.[this.#client.id]?.grant !== local.grant) {
        delete places[name];
        continue;
      }
      if (local.paused || (!this.#changes.has(name) && local.iv === field.iv &&
          same(local.readers, Object.keys(field.keys).sort()))) continue;
      this.#changes.delete(name);
      const opened = await this.#open(name, field, local);
      checkSidebar();
      const settings = name === "settings";
      const collectCurrent = settings ? await settingsCollector() : () => collectPlaces(name, excluded);
      const current = await collectCurrent();
      const merged = settings ? mergeSettings(local.base, current, opened.data)
        : mergePlaces(name, local.base, current, opened.data, excluded);
      if (opened.rotate || !same(merged, opened.data)) {
        next[name] = { ...field };
        await writeCollection(this.#client, name, next, this.#roster, opened, merged);
      }
      const updated = next[name];
      const baseline = { grant: local.grant, binding: opened.binding, generation: updated.generation,
        sender: updated.keys[this.#client.id].sender,
        epoch: opened.epoch + Number(updated !== field), iv: updated.iv, readers: Object.keys(updated.keys).sort() };
      changes.push(async () => {
        if (local.paused) return;
        let base = merged;
        if (!same(merged, current)) {
          // A local edit during the write wins on the next pass.
          if (!same(current, await collectCurrent()) || this.#changes.has(name)) {
            this.#changes.add(name);
            this.#dirty = true;
            return;
          }
          if (local.paused) return;
          checkSidebar();
          this.#applyingCollection = name;
          try {
            if (settings) {
              applySettings(current, merged);
              // Gecko can normalize explicit defaults. Never echo that as a reset.
              base = collectCurrent();
            } else base = await applyPlaces(name, current, merged) ?? merged;
          } finally {
            this.#applyingCollection = null;
          }
        }
        places[name] = { ...baseline, base };
      });
    }
    return changes;
  }

  async #collectTabs() {
    this.#collecting = true;
    try {
      return await collect();
    } finally {
      this.#collecting = false;
    }
  }

  async #exchange() {
    // SessionSaver and background navigation can report the same shared tabs repeatedly.
    if (this.#resting && this.#attached && this.#latest && this.#dirty === "tabs") {
      this.#dirty = false;
      if (this.tabs && !same(await this.#collectTabs(), this.#local.items)) this.#dirty = true;
    }
    // What another computer changed can wait until somebody is here to see it. One read then brings all of it, instead
    // of one for every page opened there. Access was checked before this, and changes made here never wait.
    this.#behind = this.#resting && this.#attached && !!this.#latest && !this.#dirty;
    if (this.#behind) return;
    const wait = !this.#attached && !this.routeError && this.#latest && !this.#dirty && !this.#queued &&
      !this.#local.blocks?.some(b => !b.forwarded);
    this.#dirty = false;
    if (wait) this.#watch = new AbortController();
    const update = await this.#client.read(this.#latest?.revision ?? 0, this.#watch?.signal);
    this.#watch = null;
    if (this.#stopping || !this.sharing || (wait && !update)) return;
    if (update) this.#latest = this.#checkUpdate(update);
    const { state, revision } = this.#latest;
    const { tabs } = this;
    let current, fresh, items = state.items;
    if (tabs) {
      current = await this.#collectTabs();
      // Only a computer that joins has no base.
      fresh = !Object.keys(this.#local.items).length && !!state.items.layout && isEmpty(current);
      items = merge(this.#local.items, fresh ? {} : current, state.items);
    }
    const next = { ...state, version: 1, items };
    const places = { ...this.#local.places };
    const changes = await this.#mergeCollections(state, next, places);
    // Something was turned off since the read. Start over without it.
    if (tabs !== this.tabs || collections.some(name => next[name] !== state[name] && !this.choice(name).enabled)) {
      this.#dirty = true;
      for (const name of collections) this.#changes.add(name);
      return;
    }
    if (!same(items, state.items) || collections.some(name => next[name] !== state[name])) {
      await this.#client.write(revision, next);
      this.#latest = { state: next, revision: revision + 1 };
    }
    if (this.#stopping) return;
    this.#collecting = true;
    try {
      let baseline = this.#local.items;
      if (tabs) {
        const live = await collect();
        if (!same(live, current)) {
          this.#local.items = current;
          this.#dirty = true;
          for (const name of collections) this.#changes.add(name);
          return;
        }
        this.#deferredThreads = [];
        baseline = await apply(items, current, fresh, this.#deferredThreads);
      }
      for (const change of changes) await change();
      const now = Date.now();
      const synced = { ...this.#local.synced, ...(tabs && { tabs: now }) };
      for (const name of collections) {
        if (places[name] && !places[name].paused && !this.#changes.has(name) && !this.#local.handingOver) synced[name] = now;
      }
      const local = { ...this.#local, items: baseline, revision: this.#latest.revision, places, synced };
      if (local.revision !== this.#local.revision || !same(baseline, this.#local.items) ||
          collections.some(name => places[name] !== this.#local.places?.[name])) {
        await this.#save(local);
      }
      this.#local = local;
      this.#working = true;
      this.#status("ready");
    } finally {
      this.#collecting = false;
    }
  }
}

export const sync = new SidebarSync();
