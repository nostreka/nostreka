// SPDX-License-Identifier: MPL-2.0
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { offerHost, withdrawHost, receiveGrants, dropGrants, protectLocal, readLocal } from "./NostrekaHost.sys.mjs";
import { Connect } from "./NostrekaConnect.sys.mjs";
import { apply, checkedItems, collect, isEmpty, merge, preferences } from "./NostrekaSidebar.sys.mjs";
import { canonicalJSON } from "resource:///modules/zen/ZenSpacesSyncModel.sys.mjs";

export const statusTopic = "nostreka-connect-changed";
const same = (a, b) => canonicalJSON(a) === canonicalJSON(b);
const file = PathUtils.join(PathUtils.profileDir, "nostreka-connect-device.json");

class SidebarSync {
  #client;
  #local;
  #latest;
  #loading;
  #watch;
  #timer;
  #queue = Promise.resolve();
  #dirty = false;
  #collecting = false;
  #stopping = false;
  #roster = [];

  status = "off";
  pairingError = false;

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
    return active.map(({ id, name, sidebar, manager, operator, webOrigin }) => ({
      id, name, sidebar, operator, webOrigin, here: id === this.#client.id, shared: !!this.#local.issued[id],
      canRemove: this.canApprove && (!sidebar || (this.sidebar && readers > 1)) &&
        (!manager || active.some(d => d.manager && d.id !== id)),
    }));
  }
  get canDisconnect() {
    return this.status === "denied" || !this.#local?.manager ||
      this.devices.some(d => d.here && d.canRemove);
  }

  #status(status) {
    this.status = status;
    Services.obs.notifyObservers(null, statusTopic);
  }

  init(win) {
    this.#loading ??= this.#restore().catch(() => this.#status("locked"));
    for (const type of ["TabOpen", "TabClose", "TabPinned", "TabUnpinned", "TabMove", "ZenWorkspacesUIUpdate"]) {
      win.addEventListener(type, () => this.changed());
    }
    return this.#loading;
  }

  async #restore() {
    Services.obs.addObserver(() => this.changed(), "zen-sidebar-data-collected");
    Services.obs.addObserver(() => this.changed(), "network:offline-status-changed");
    for (const pref of preferences) Services.prefs.addObserver(pref, () => this.changed());
    Services.obs.addObserver(() => {
      this.#stopping = true;
      this.#watch?.abort();
      clearTimeout(this.#timer);
    }, "quit-application-granted");
    if (!(await IOUtils.exists(file))) return;
    const { credentials, local } = readLocal((await IOUtils.readJSON(file)).value);
    this.#client = await Connect.restore(credentials);
    this.#local = local;
    if (this.connected) {
      this.#status(local.denied ? "denied" : "connecting");
      this.#schedule(0);
    }
  }

  async #save() {
    const value = protectLocal({ credentials: this.#client.credentials(), local: this.#local });
    await IOUtils.writeJSON(file, { value }, { tmpPath: file + ".tmp" });
    await IOUtils.setPermissions(file, 0o600);
  }

  // A device approval, key rotation and the sidebar merge all update one
  // profile. Interrupt only the idle wait, then finish the current write.
  #run(action) {
    this.#watch?.abort();
    const result = this.#queue.then(async () => {
      await this.#loading;
      return action();
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  begin(server, name, signal) {
    return this.#run(async () => {
      if (this.#client || this.status !== "off") throw new Error("Already connected");
      this.#client = await Connect.begin(server, name.trim(), signal);
      this.#local = { active: false, items: {}, revision: 0, issued: {} };
      await this.#save();
      return this.signIn;
    });
  }

  openSignIn(dialog) {
    if (!this.signIn) throw new Error("No sign-in request.");
    dialog.arguments[0].signIn = true;
    dialog.document.getElementById("connect").cancelDialog();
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
      this.#client = this.#local = null;
      this.#status("off");
    });
  }

  start(sidebar) {
    return this.#run(async () => {
      if (this.connected && (!sidebar || !this.canApprove || this.sidebar)) throw new Error("Already connected");
      const items = sidebar ? await collect() : null;
      const result = await this.#client.start(items);
      if (items) this.#local.items = items;
      await this.#activate(result);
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
    const local = this.#local;
    let modified = local.sidebar !== result.sidebar || local.manager !== result.manager;
    local.sidebar = result.sidebar;
    local.manager = result.manager;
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
    if (result.grants.length) {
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
  }

  refresh() {
    return this.#run(async () => {
      if (!this.connected) return;
      if (this.status === "denied") return this.#cleanup();
      try {
        await this.#members(await this.#client.status());
      } catch (error) {
        if (error.status === 401) return this.#deny();
        throw error;
      }
    });
  }

  approve(id, { sidebar, address, trustOperator = false }) {
    return this.#run(async () => {
      const device = this.pending.find(d => d.id === id);
      if (!device || !!device.operator !== trustOperator || (trustOperator ? (sidebar || address) : (!sidebar && !address)) ||
          (sidebar && !this.sidebar)) {
        throw new Error("Choose a pending computer and what to share.");
      }
      if (trustOperator) {
        this.#local.operators ??= {};
        this.#local.operators[id] = device.publicKey;
        await this.#save();
      }
      const host = address && await offerHost(address, this.name);
      if (host) {
        // Record the tag before sending the encrypted one-time offer. A crash
        // or a lost response must not strand the remote host session.
        this.#local.issued[id] = { tag: host.tag };
        await this.#save();
      }
      try {
        await this.#client.approve(device, { sidebar, trustOperator, offer: host ? { hosts: [host] } : undefined });
      } catch (error) {
        if (host) {
          this.#local.issued[id].pending = true;
          await this.#save();
          await this.#revoke();
        }
        throw error;
      }
      this.#roster = this.#roster.filter(d => d.id !== id);
      this.changed();
    });
  }

  remove(id) {
    return this.#run(async () => {
      if (!this.devices.some(d => !d.here && d.id === id && d.canRemove)) throw new Error("Choose another device.");
      await this.#client.remove(id);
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
    this.#local.denied = true;
    this.#latest = null;
    this.#roster = [];
    for (const entry of Object.values(this.#local.issued)) entry.pending = true;
    this.#status("denied");
    await this.#save();
    await this.#cleanup();
  }

  async #cleanup() {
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
          await this.#client.remove(this.#client.id);
        } catch (error) {
          if (error.status !== 401) throw error;
        }
        await this.#deny();
      } else await this.#cleanup();
      if (this.pendingRevocations) return this.#schedule(5000);
      clearTimeout(this.#timer);
      await IOUtils.remove(file, { ignoreAbsent: true });
      this.#client = this.#local = this.#latest = null;
      this.#roster = [];
      this.pairingError = false;
      this.#status("off");
    });
  }

  changed() {
    if (!this.connected || this.#stopping || this.#collecting || this.status === "denied") return;
    this.#dirty = true;
    this.#watch?.abort();
    this.#schedule(400);
  }

  #schedule(delay) {
    clearTimeout(this.#timer);
    if (!this.#stopping) {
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
      await this.#members(await this.#client.status());
      if (this.sidebar) await this.#exchange();
      else {
        this.#dirty = false;
        this.#status("ready");
        delay = 15000;
      }
    } catch (error) {
      if (this.#watch?.signal.aborted) {
        delay = 350;
      } else if (error.status === 409) {
        this.#dirty = true;
      } else if (error.status === 401) {
        this.#schedule(5000);
        await this.#deny();
        return;
      } else {
        if (!this.#local.denied) this.#status(error.status === 413 ? "full" : "offline");
        this.#dirty = true;
        delay = 5000;
      }
    } finally {
      this.#watch = null;
    }
    this.#schedule(delay || (this.#dirty ? 350 : 0));
  }

  async #exchange() {
    const wait = this.#latest && !this.#dirty;
    this.#dirty = false;
    if (wait) this.#watch = new AbortController();
    const update = await this.#client.read(this.#latest?.revision ?? 0, this.#watch?.signal);
    this.#watch = null;
    if (this.#stopping || (wait && !update)) return;
    if (update) {
      if (update.revision < this.#local.revision) throw new Error("Stale sidebar");
      // A headless operator can create the encrypted group before its first browser joins.
      if (Object.keys(update.state.items).length || this.#local.revision) {
        update.state.items = checkedItems(update.state.items);
      }
      this.#latest = update;
    }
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
    const next = { ...state, items };
    if (!same(items, state.items)) {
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
        return;
      }
      const baseline = await apply(items, current, fresh);
      const local = { ...this.#local, items: baseline, revision: this.#latest.revision };
      if (!same(local, this.#local)) {
        this.#local = local;
        await this.#save();
      }
      this.#status("ready");
    } finally {
      this.#collecting = false;
    }
  }
}

export const sync = new SidebarSync();
