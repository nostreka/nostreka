// SPDX-License-Identifier: MPL-2.0
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  allHosts, broker, canSwitch, chooseAfterRestart, connectRoutes, dropGrants, ensureClient, host, managed, offerHost,
  protectLocal, readLocal, receiveGrants, usingConnect, withdrawHost,
} from "./NostrekaHost.sys.mjs";
import { Connect } from "./NostrekaConnect.sys.mjs";
import { apply, checkedItems, collect, isEmpty, merge, preferences } from "./NostrekaSidebar.sys.mjs";
import {
  collections, grantCollection, readCollection, recoveryKeys, restoreKeys,
  revokeCollection, writeCollection,
} from "./NostrekaSharing.sys.mjs";
import { applyPlaces, collectPlaces, mergePlaces, observePlaces } from "./NostrekaPlaces.sys.mjs";
import { canonicalJSON } from "resource:///modules/zen/ZenSpacesSyncModel.sys.mjs";

export const statusTopic = "nostreka-connect-changed";
const same = (a, b) => canonicalJSON(a) === canonicalJSON(b);
const file = PathUtils.join(PathUtils.profileDir, "nostreka-connect-device.json");

function statusKey({ version, instance, status, devices, routes, grants, recovery, sidebar, manager, stun }) {
  return JSON.stringify([version, instance, status, devices, routes, grants, recovery, sidebar, manager, stun]);
}

function validWebAccess(services) {
  return services.length > 0 &&
    services.every(s => s.service === "host" || s.service === "tet") &&
    services.filter(s => s.service === "tet").length <= 1;
}

function homeOperator(route) {
  return route.service === "tet" ? route.host : route.service === "tools" ? route.device : null;
}

class SidebarSync {
  #client;
  #local;
  #latest;
  #loading;
  #watch;
  #timer;
  #queue = Promise.resolve();
  #queued = 0;
  #dirty = false;
  #attached = false;
  #instance;
  #changesPending = false;
  #collecting = false;
  #stopping = false;
  #roster = [];
  #routes = [];
  #changes = new Set();
  #verified;
  #statusKey;
  #refreshing;
  #stopPlaces;
  #applyingPlaces;
  #watchingNetwork = false;
  #failures = 0;

  status = "off";
  pairingError = false;
  recovery = false;
  get localPair() { return this.#local?.pair; }
  get services() { return this.#routes; }
  canGrantServices(choices) {
    const active = this.#routes.filter(r => !r.pending);
    return new Set([...active, ...choices].map(homeOperator).filter(Boolean)).size <= 1;
  }
  get tetRouteId() { return this.#local?.tetRouteId; }
  get pendingSidebar() { return !!this.#local?.joinPending && this.sidebar; }
  get canShare() {
    if (usingConnect) return !!this.#local?.verified;
    return !managed || (this.sidebar && !this.pendingSidebar);
  }
  get sharing() { return this.sidebar && this.canShare && !this.pendingSidebar && !this.#local.paused; }
  get hasHomePin() { return usingConnect && !!this.#local?.verified?.tet; }
  get recoveryMissing() { return this.#local?.recoveryMissing ?? []; }
  get renewRecovery() {
    if (!this.recovery || !this.#latest || !this.canApprove) return [];
    return collections.filter(name => {
      const field = this.#latest.state[name];
      return field?.keys?.[this.#client.id] && field.recovery !== this.#latest.state.recovery;
    });
  }
  get checkedHosts() { return this.#verified?.hosts; }
  get checkedHome() { return !!this.#verified?.tet; }

  access(name, id = this.#client?.id) {
    const field = this.#latest?.state[name];
    const grant = field?.keys?.[id]?.grant;
    const local = this.#local?.places?.[name];
    return {
      granted: !!grant,
      enabled: !!grant && grant === local?.grant && !local.paused && id === this.#client?.id,
      canGrant: this.sharing && !!this.#latest && this.canApprove &&
        (!field ? id === this.#client.id : !!field.keys?.[this.#client.id]),
    };
  }

  get connected() { return !!this.#local?.active; }
  get signIn() { return this.connected ? null : this.#client?.signIn; }
  get origin() { return this.#client?.origin; }
  get name() { return this.#client?.name; }
  get revision() { return this.#local?.revision ?? 0; }
  get sidebar() { return !!this.#local?.sidebar && this.status !== "denied"; }
  get identity() { return this.connected ? { id: this.#client.id, phrase: this.#client.signIn.phrase } : null; }
  get canApprove() { return !!this.#local?.manager && this.status !== "denied"; }
  get pending() { return this.canApprove ? this.#roster.filter(d => d.pending) : []; }
  get pendingRevocations() {
    return Object.values(this.#local?.issued ?? {}).filter(entry => entry.pending).length;
  }
  get devices() {
    const active = this.#roster.filter(d => !d.pending);
    const readers = active.filter(d => d.sidebar).length;
    return active.map(({ id, name, sidebar, manager, operator, webOrigin, services, web, approvedBy, online }) => ({
      id, name, sidebar, manager, operator, webOrigin, services, web, approvedBy, online,
      here: id === this.#client.id, shared: !!this.#local.issued[id],
      canRemove: (this.canApprove || id === this.#client.id) && (!sidebar || (this.sidebar && readers > 1)) &&
        (!manager || active.some(d => d.manager && d.id !== id)),
    }));
  }
  get canDisconnect() {
    return this.status === "denied" || (!this.#local?.manager && !this.#local?.sidebar) ||
      this.devices.some(d => d.here && d.canRemove);
  }

  async initialRoutes() {
    await this.#loading;
    return { routes: [], verified: usingConnect ? this.#local?.verified : undefined, tetRouteId: this.tetRouteId };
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
    if (this.sharing) this.changed();
  };

  #networkChanged = () => {
    this.#failures = 0;
    this.#watch?.abort();
    this.#schedule(0);
  };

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
    if (active && this.sharing) {
      if (this.#stopPlaces) return;
      this.#stopPlaces = observePlaces(name => {
        if (this.#applyingPlaces === name || !this.access(name).enabled) return;
        this.#changes.add(name);
        this.#dirty = true;
        this.changed();
      });
      Services.obs.addObserver(this.#sidebarChanged, "zen-sidebar-data-collected");
      for (const pref of preferences) Services.prefs.addObserver(pref, this.#sidebarChanged);
    } else if (this.#stopPlaces) {
      this.#stopPlaces();
      this.#stopPlaces = null;
      Services.obs.removeObserver(this.#sidebarChanged, "zen-sidebar-data-collected");
      for (const pref of preferences) Services.prefs.removeObserver(pref, this.#sidebarChanged);
    }
  }

  async #restore() {
    Services.obs.addObserver(() => {
      this.#stopping = true;
      this.#observe();
      this.#watch?.abort();
      clearTimeout(this.#timer);
    }, "quit-application-granted");
    if (!(await IOUtils.exists(file))) return;
    const { credentials, local } = readLocal((await IOUtils.readJSON(file)).value);
    this.#client = await Connect.restore(credentials);
    this.#instance = credentials.instance;
    this.#local = local;
    this.#changes = new Set(collections);
    if (this.connected) {
      this.#status(local.denied ? "denied" : "connecting");
      this.#schedule(0);
    }
  }

  async #save(local = this.#local) {
    const value = protectLocal({ credentials: this.#client.credentials(), local });
    await IOUtils.writeJSON(file, { value }, { tmpPath: file + ".tmp" });
    await IOUtils.setPermissions(file, 0o600);
    this.#instance = this.#client.credentials().instance;
  }

  // A device approval, key rotation and the sidebar merge all update one
  // profile. Interrupt only the idle wait, then finish the current write.
  #run(action) {
    this.#watch?.abort();
    this.#queued++;
    const result = this.#queue.then(async () => {
      this.#queued--;
      await this.#loading;
      return action();
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  begin(server, name, signal) {
    return this.#run(async () => {
      if (this.#client || this.status !== "off") throw new Error("Already connected");
      ensureClient();
      this.#client = await Connect.begin(server, name.trim(), signal);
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
        if (error.status === 401) error.status = 410;
        throw error;
      }
      if (result.status === "connected") await this.#activate(result);
      return { status: result.status, recovery: !!result.recovery };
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
      this.#client = this.#local = null;
      this.#status("off");
    });
  }

  start(sidebar) {
    return this.#run(async () => {
      if (sidebar && !this.canShare) throw new Error("Verify the account before sharing.");
      if (sidebar && this.sidebar) {
        this.#local.joinPending = false;
        this.#local.paused = false;
        this.#observe();
        this.#changes = new Set(collections);
        await this.#save();
        this.changed();
        return;
      }
      if (this.connected && (!sidebar || !this.canApprove || this.sidebar)) throw new Error("Already connected");
      const items = sidebar ? await collect() : null;
      const result = await this.#client.start(items);
      if (items) {
        this.#local.items = items;
        this.#local.joinPending = false;
      }
      await this.#activate(result);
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

  async #members(result) {
    if (result.status !== "connected") throw new Error("Expected an approved device");
    this.#roster = result.devices;
    this.recovery = !!result.recovery;
    const routes = (result.routes ?? []).map(({ id, host, device, service, pending }) =>
      ({ id, host, device, service, pending })).sort((a, b) => a.id.localeCompare(b.id));
    if (!same(routes, this.#routes)) this.#verified = null;
    this.#routes = routes;
    const local = this.#local;
    let modified = local.sidebar !== result.sidebar || local.manager !== result.manager ||
      this.#instance !== result.instance;
    if (local.pair && this.#roster.some(d => d.id === local.pair.id && !d.pending)) {
      delete local.pair;
      modified = true;
    }
    local.sidebar = result.sidebar;
    local.manager = result.manager;
    this.#observe();
    for (const id of Object.keys(local.operators ?? {})) {
      if (this.#roster.some(d => d.id === id && d.operator && !d.pending && d.approvedBy === this.#client.id)) continue;
      await dropGrants(this.#client.id, id);
      delete local.operators[id];
      modified = true;
    }
    for (const [id, issued] of Object.entries(local.issued)) {
      if (!issued.pending && !this.#roster.some(d => d.id === id && !d.pending)) {
        issued.pending = true;
        modified = true;
      }
    }
    if (modified) await this.#save();
    await this.#revoke();
    if (result.grants.length && !managed && !usingConnect) {
      this.pairingError = false;
      for (const grant of result.grants) {
        try {
          const source = Object.entries(local.operators ?? {}).find(([, key]) => key === grant.sender);
          const issuer = source?.[0] ?? result.devices.find(d => d.id === this.#client.id)?.approvedBy;
          if (!issuer) throw new Error("Unknown Connect sender");
          const offer = await this.#client.offer(grant, issuer);
          await receiveGrants(this.#client.id, offer, issuer);
          await this.#client.accept(grant.id);
        } catch {
          this.pairingError = true;
        }
      }
    }
    this.#statusKey = statusKey(result);
    if (!managed) {
      try {
        const directory = await this.#endpoint(result, this.#attached);
        const snapshot = { ...await this.initialRoutes(), routes: await this.#client.routes(result), directory };
        this.#attached = await connectRoutes(snapshot) === true;
        if (directory && !this.#attached) this.#schedule(3000);
        this.routeError = false;
      } catch {
        this.#attached = false;
        this.routeError = true;
        // A transient failure must leave saved assignments and drafts intact.
        // Control loss already suspends the affected channels at the broker.
        this.#schedule(3000);
      }
    }
  }

  async #endpoint(status, attached) {
    if (status.wire !== 2) return;
    const client = this.#client;
    const { version, instance } = status;
    // The local broker never receives the enrollment or sync credential.
    const info = attached ? undefined : await client.attach();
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
        if (error.status !== 401) throw error;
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
        if (error.status === 401) return this.#deny();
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
      if (managed || !host.enabled || !host.ready || !this.canApprove || this.localPair || !name.trim()) {
        throw new Error("Connect a local host first.");
      }
      this.#local.pair = await broker("startLocalPair", {
        name: name.trim(), hostOnly: !!hostOnly, origin: this.origin, managerId: this.#client.id,
      });
      await this.#save();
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
    const device = this.#roster.find(d => d.id === id && !d.pending && d.sidebar && !d.operator && !d.web);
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
      // Only a manager can revoke one collection. An ordinary reader may
      // rekey after a device left the sidebar, never on a claimed removal alone.
      const removed = previous?.readers?.filter(id => !Object.hasOwn(field.keys, id));
      const left = removed?.length && removed.every(id => !readers.some(d => d.id === id));
      if (!issuer || (issuer.id !== this.#client.id && !issuer.manager &&
          !(left && previous.readers.includes(issuer.id) && Object.hasOwn(field.keys, issuer.id)))) {
        throw new Error("Check the sharing device.");
      }
    }
    return readCollection(this.#client, name, field, previous);
  }

  async #editCollection(name, id, enabled) {
    if (!this.sharing || !this.canApprove || !collections.includes(name)) throw new Error("Cannot change sharing.");
    const device = this.#reader(id);
    // A manager is trusted to issue new collection keys. Revoke that trust
    // together with its sidebar key, never by dropping just one envelope.
    if (!enabled && device.manager) throw new Error("Remove the manager to revoke its access.");
    const { state, revision } = this.#checkUpdate(await this.#client.read(0));
    if (state[name]) await this.#open(name, state[name]);
    if (enabled) await grantCollection(this.#client, name, state, device);
    else await revokeCollection(this.#client, name, state, id, this.#roster);
    state.version = 1;
    await this.#client.write(revision, state);
    this.#latest = { state, revision: revision + 1 };
    this.changed();
  }

  setCollection(name, id, enabled) {
    return this.#run(async () => {
      if (id === this.#client.id || !this.access(name, id).canGrant) throw new Error("Choose another device.");
      await this.#editCollection(name, id, enabled);
    });
  }

  enableCollection(name, enabled) {
    return this.#run(async () => {
      if (!this.sharing || !collections.includes(name)) throw new Error("Share the sidebar first.");
      const places = this.#local.places ??= {};
      if (!enabled) {
        if (places[name]) places[name].paused = true;
      } else {
        const access = this.access(name);
        if (!access.granted) {
          if (!access.canGrant) throw new Error("Ask for access.");
          await this.#editCollection(name, this.#client.id, true);
        }
        const field = this.#latest.state[name];
        const grant = field.keys[this.#client.id].grant;
        const { binding, epoch } = await this.#open(name, field);
        const base = places[name]?.grant === grant ? places[name].base : {};
        places[name] = { grant, base, binding, epoch, generation: field.generation, iv: field.iv,
          sender: field.keys[this.#client.id].sender, readers: Object.keys(field.keys).sort() };
        this.#changes.add(name);
      }
      await this.#save();
      this.changed();
    });
  }

  createRecoveryKey() {
    return this.#run(async () => {
      if (!this.canApprove || !this.sharing) throw new Error("Share the sidebar first.");
      const code = await this.#client.createRecoveryKey(async state => {
        const keys = await recoveryKeys(this.#client, state);
        for (const name of Object.keys(keys)) {
          await this.#open(name, state[name]);
          state[name].recovery = state.recovery;
        }
        return keys;
      });
      this.recovery = true;
      this.changed();
      return code;
    });
  }

  recover(code) {
    return this.#run(async () => {
      if (!this.signIn) throw new Error("Sign in first.");
      const result = await this.#client.recover(code, async (state, device, extra) => {
        this.#local.recoveryMissing = await restoreKeys(this.#client, state, device, extra);
      });
      await this.#activate(result);
    });
  }

  grant(id, selection) {
    return this.#run(async () => {
      if (this.#roster.some(d => d.id === id && d.web)) await this.#members(await this.#client.status());
      const device = this.#roster.find(d => !d.pending && d.id === id);
      if (!this.canApprove || !device || (id !== this.#client.id && device.approvedBy !== this.#client.id) ||
          (selection.service === "tools" && (!device.operator || selection.device !== id))) {
        throw new Error("Choose a device you approved.");
      }
      const operator = this.#roster.find(d => d.id === selection.host && d.operator && !d.pending &&
        d.approvedBy === this.#client.id);
      if (!operator?.services?.includes(selection.service) || !this.canGrantServices([selection])) {
        throw new Error("Choose an operator that offers the requested access.");
      }
      if (device.web) {
        const active = this.#routes.filter(r => r.device === id && !r.pending);
        if (!validWebAccess([...active, selection])) throw new Error("Check existing web access.");
      }
      try {
        await this.#client.grant(device, selection);
      } finally {
        await this.#members(await this.#client.status());
      }
    });
  }

  revoke(id) {
    return this.#run(async () => {
      const route = this.#routes.find(r => r.id === id && !r.pending);
      if (!this.canApprove || !route) throw new Error("Check this grant.");
      try {
        await this.#client.revoke(id);
      } finally {
        await this.#members(await this.#client.status());
      }
    });
  }

  approve(id, options) {
    return this.#run(async () => {
      const { sidebar, address, phrase, manager = false, services = [], trustOperator = false } = options;
      const device = this.pending.find(d => d.id === id);
      const extras = collections.filter(name => options[name]);
      const local = this.localPair?.id === id && this.localPair;
      if (!device || !phrase || phrase !== device.phrase || !!device.operator !== trustOperator ||
          (local && (!trustOperator || phrase !== local.phrase)) ||
          (!sidebar && extras.length) || (sidebar && !this.sharing) ||
          ((trustOperator || device.web) && (sidebar || address || manager)) ||
          (!trustOperator && !manager && !sidebar && !address && !services.length) ||
          (trustOperator && services.some(s => s.host !== id)) ||
          (!trustOperator && services.some(s => s.service === "tools")) ||
          !this.canGrantServices(services) || (device.web && !validWebAccess(services))) {
        throw new Error("Choose a pending computer and what to share.");
      }
      if (trustOperator) {
        this.#local.operators ??= {};
        this.#local.operators[id] = device.publicKey;
        await this.#save();
      }
      const offer = address && await offerHost(address, this.name);
      if (offer) {
        // Persist the revocation handle before sending a one-time invitation.
        this.#local.issued[id] = { tag: offer.tag };
        await this.#save();
      }
      try {
        await this.#client.approve(device, { sidebar, trustOperator, manager, services,
          offer: offer ? { hosts: [offer] } : undefined,
          transform: async state => {
            for (const name of extras) {
              await this.#open(name, state[name]);
              await grantCollection(this.#client, name, state, device);
            }
          },
        });
      } catch (error) {
        if (offer) {
          this.#local.issued[id].pending = true;
          await this.#save();
          await this.#revoke();
        }
        throw error;
      }
      this.changed();
      await this.#members(await this.#client.status());
    });
  }

  #remove(id) {
    return this.#client.remove(id, async (state, remaining) => {
      for (const name of collections) {
        if (id !== this.#client.id && state[name]?.keys[this.#client.id]) await this.#open(name, state[name]);
        await revokeCollection(this.#client, name, state, id, remaining);
      }
    });
  }

  remove(id) {
    return this.#run(async () => {
      if (!this.devices.some(d => !d.here && d.id === id && d.canRemove)) throw new Error("Choose another device.");
      await this.#remove(id);
      if (this.#local.operators?.[id]) {
        await dropGrants(this.#client.id, id);
        delete this.#local.operators[id];
        await this.#save();
      }
      this.#roster = this.#roster.filter(d => d.id !== id);
      if (this.#local.issued[id]) {
        this.#local.issued[id].pending = true;
        await this.#save();
        await this.#revoke();
      }
      this.changed();
    });
  }

  async #deny() {
    this.#attached = false;
    this.#local.denied = true;
    this.#statusKey = null;
    this.#failures = 0;
    this.#verified = null;
    this.#routes = [];
    this.recovery = false;
    this.#latest = null;
    this.#roster = [];
    for (const entry of Object.values(this.#local.issued)) entry.pending = true;
    this.#status("denied");
    await this.#save();
    await this.#cleanup();
  }

  async #cleanup() {
    if (!managed) await connectRoutes(await this.initialRoutes()).catch(() => {});
    if (!this.#local.cleared) {
      await dropGrants(this.#client.id);
      this.#local.cleared = true;
      await this.#save();
    }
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

  changed() {
    if (!this.connected || this.#stopping || this.#collecting || this.status === "denied") return;
    this.#dirty = true;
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
      const status = await this.#client.status();
      await this.#members(status);
      if (this.sharing) await this.#exchange();
      else {
        this.#dirty = false;
        this.#status("ready");
        delay = 15000;
      }
      this.#failures = 0;
      if (this.#attached && !this.#dirty && !this.#changesPending && !this.pendingRevocations) return;
      if (this.#changesPending) delay = 60;
      else if (this.pendingRevocations || this.routeError) delay = 5000;
    } catch (error) {
      if (!this.#watch) for (const name of collections) this.#changes.add(name);
      if (this.#watch?.signal.aborted) {
        delay = 350;
      } else if (error.status === 409) {
        this.#dirty = true;
      } else if (error.status === 401) {
        this.#schedule(5000);
        await this.#deny();
        return;
      } else {
        if (!this.#local.denied) {
          this.#status(({ 413: "full", 426: "upgrade", 429: "limited" })[error.status] ?? "offline");
        }
        this.#dirty = true;
        const backoff = Math.min(300000, 5000 * 2 ** this.#failures++);
        delay = backoff * (0.8 + Math.random() * 0.4);
      }
    } finally {
      this.#watch = null;
    }
    this.#schedule(delay || (this.#dirty ? 350 : 0));
  }

  #checkUpdate(update) {
    if (update.revision < this.#local.revision || update.revision < (this.#latest?.revision ?? 0)) {
      throw new Error("Stale sidebar");
    }
    const { state } = update;
    if (state.version !== undefined && state.version !== 1) throw Object.assign(new Error("Update Nostreka to sync."), { status: 426 });
    // Operators may create an empty encrypted group before its first browser joins.
    if (Object.keys(state.items).length || this.#local.revision) state.items = checkedItems(state.items);
    return update;
  }

  async #mergePlaces(state, next, places) {
    const excluded = new Set([this.origin, ...allHosts().map(h => h.origin)]);
    const changes = [];
    for (const name of collections) {
      const field = state[name];
      const local = places[name];
      if (!local) continue;
      if (field?.keys?.[this.#client.id]?.grant !== local.grant) {
        delete places[name];
        continue;
      }
      if (local.paused || (!this.#changes.has(name) && local.iv === field.iv &&
          same(local.readers, Object.keys(field.keys).sort()))) continue;
      this.#changes.delete(name);
      const opened = await this.#open(name, field, local);
      const current = await collectPlaces(name, excluded);
      const merged = mergePlaces(name, local.base, current, opened.data, excluded);
      if (opened.rotate || !same(merged, opened.data)) {
        next[name] = { ...field };
        await writeCollection(this.#client, name, next, this.#roster, opened, merged);
      }
      const updated = next[name];
      const baseline = { grant: local.grant, binding: opened.binding, generation: updated.generation,
        sender: updated.keys[this.#client.id].sender,
        epoch: opened.epoch + Number(updated !== field), iv: updated.iv, readers: Object.keys(updated.keys).sort() };
      changes.push(async () => {
        let base = merged;
        if (!same(merged, current)) {
          // A bookmark edit or a history clear during the write wins on the next pass.
          if (this.#changes.has(name) || !same(current, await collectPlaces(name, excluded))) {
            this.#changes.add(name);
            this.#dirty = true;
            return;
          }
          this.#applyingPlaces = name;
          try {
            base = await applyPlaces(name, current, merged) ?? merged;
          } finally {
            this.#applyingPlaces = null;
          }
        }
        places[name] = { ...baseline, base };
      });
    }
    return changes;
  }

  async #exchange() {
    const wait = !this.#attached && !this.routeError && this.#latest && !this.#dirty && !this.#queued;
    this.#dirty = false;
    if (wait) this.#watch = new AbortController();
    const update = await this.#client.read(this.#latest?.revision ?? 0, this.#watch?.signal);
    this.#watch = null;
    if (this.#stopping || (wait && !update)) return;
    if (update) this.#latest = this.#checkUpdate(update);
    const { state, revision } = this.#latest;
    this.#collecting = true;
    let current;
    try {
      current = await collect();
    } finally {
      this.#collecting = false;
    }
    const fresh = this.#local.revision === 0 && !!state.items.layout && isEmpty(current);
    const items = merge(this.#local.items, fresh ? {} : current, state.items);
    const next = { ...state, version: 1, items };
    const places = { ...this.#local.places };
    const changes = await this.#mergePlaces(state, next, places);
    if (!same(items, state.items) || collections.some(name => next[name] !== state[name])) {
      await this.#client.write(revision, next);
      this.#latest = { state: next, revision: revision + 1 };
    }
    if (this.#stopping) return;
    this.#collecting = true;
    try {
      const live = await collect();
      if (!same(live, current)) {
        this.#local.items = current;
        this.#dirty = true;
        for (const name of collections) this.#changes.add(name);
        return;
      }
      const baseline = await apply(items, current, fresh);
      for (const change of changes) await change();
      const local = { ...this.#local, items: baseline, revision: this.#latest.revision, places };
      if (local.revision !== this.#local.revision || !same(baseline, this.#local.items) ||
          collections.some(name => places[name] !== this.#local.places?.[name])) {
        await this.#save(local);
        this.#local = local;
      }
      this.#status("ready");
    } finally {
      this.#collecting = false;
    }
  }
}

export const sync = new SidebarSync();
