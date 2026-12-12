// SPDX-License-Identifier: MPL-2.0

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { Connect } from "./NostrekaConnect.sys.mjs";
import {
  apply,
  checkedItems,
  collect,
  isEmpty,
  merge,
  preferences,
} from "./NostrekaSidebar.sys.mjs";
import { canonicalJSON } from "resource:///modules/zen/ZenSpacesSyncModel.sys.mjs";

export const statusTopic = "nostreka-connect-changed";
const same = (a, b) => canonicalJSON(a) === canonicalJSON(b);

function deviceName(value) {
  const name = value?.trim().slice(0, 60);
  if (!name) throw new Error("Name this computer.");
  return name;
}

// One connection follows the profile's shared strip. Zen already replicates
// each local change across normal windows and excludes private windows.
class SidebarSync {
  #client;
  #local;
  #latest;
  #loading;
  #watch;
  #timer;
  #working;
  #dirty = false;
  #collecting = false;
  #stopping = false;

  status = "off";

  get connected() {
    return !!this.#client;
  }
  get origin() {
    return this.#client?.origin;
  }
  get name() {
    return this.#local?.name;
  }
  get revision() {
    return this.#local?.revision ?? 0;
  }
  get devices() {
    return Object.entries(this.#latest?.state.devices || {})
      .filter(([id, name]) => /^[\w-]{43}$/.test(id) && typeof name === "string")
      .map(([id, name]) => ({ id, name, here: id === this.#client.id }));
  }

  #status(status) {
    this.status = status;
    Services.obs.notifyObservers(null, statusTopic);
  }

  init(win) {
    this.#loading ??= this.#restore().catch(() => this.#status("locked"));
    for (const type of [
      "TabOpen",
      "TabClose",
      "TabPinned",
      "TabUnpinned",
      "TabMove",
      "ZenWorkspacesUIUpdate",
    ]) {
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
    const saved = await Connect.load();
    if (saved) this.#activate(saved.client, saved.local);
  }

  #activate(client, local) {
    this.#client = client;
    this.#local = local;
    this.#status("connecting");
    this.changed();
  }

  async start(server, setup, label) {
    await this.#loading;
    if (this.status !== "off") throw new Error("Already connected");
    const name = deviceName(label);
    const items = await collect();
    const client = await Connect.start(server, setup, (id) => ({ devices: { [id]: name }, items }));
    const local = { items, name, revision: 1 };
    await client.save(local);
    this.#activate(client, local);
  }

  async join(server, code, label, signal) {
    await this.#loading;
    if (this.status !== "off") throw new Error("Already connected");
    const name = deviceName(label);
    const client = await Connect.join(server, code, signal);
    const local = { name, items: {}, revision: 0 };
    await client.save(local);
    this.#activate(client, local);
  }

  invite(code) {
    return this.#client.invite(code);
  }

  async remove(id) {
    if (id === this.#client.id) throw new Error("Choose another device.");
    await this.#client.remove(id);
    this.changed();
  }

  async disconnect() {
    this.#stopping = true;
    this.#watch?.abort();
    clearTimeout(this.#timer);
    try {
      await this.#working?.catch(() => {});
      // The service won't revoke the only device that can recover this sidebar.
      if (this.status !== "denied") await this.#client.remove(this.#client.id);
      await Connect.forget();
    } catch (error) {
      this.#stopping = false;
      this.changed();
      throw error;
    }
    this.#client = this.#local = this.#latest = null;
    this.#stopping = false;
    this.#status("off");
  }

  changed() {
    if (!this.#client || this.#stopping || this.#collecting || this.status === "denied") return;
    this.#dirty = true;
    this.#watch?.abort();
    if (!this.#working) this.#schedule(450);
  }

  #schedule(delay) {
    clearTimeout(this.#timer);
    if (!this.#stopping) {
      this.#timer = setTimeout(() => this.#sync(), delay);
    }
  }

  async #sync() {
    if (!this.#client || this.#stopping || this.#working) return;
    let delay = 0;
    try {
      this.#working = this.#exchange();
      await this.#working;
    } catch (error) {
      if (this.#watch?.signal.aborted) {
        delay = 300;
      } else if (error.status === 409) {
        // Another computer wrote first. Reapply only the locally changed fields.
        this.#dirty = true;
      } else if (error.status === 401) {
        this.#status("denied");
        return;
      } else {
        this.#status(error.status === 413 ? "full" : "offline");
        this.#dirty = true;
        delay = 5000;
      }
    } finally {
      this.#watch = this.#working = null;
    }
    this.#schedule(this.#dirty ? delay || 350 : delay);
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
      update.state.items = checkedItems(update.state.items);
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
    const fresh = this.#local.revision === 0 && isEmpty(current);
    const items = merge(this.#local.items, fresh ? {} : current, state.items);
    const devices = { ...state.devices, [this.#client.id]: this.name };
    const next = { items, devices };
    if (!same(next, state)) {
      await this.#client.write(revision, next);
      this.#latest = { state: next, revision: revision + 1 };
    }
    if (this.#stopping) return;
    this.#collecting = true;
    try {
      // If the user made another edit while the write was in flight, merge
      // that edit too before changing anything in the window.
      const live = await collect();
      if (!same(live, current)) {
        this.#local.items = current;
        this.#dirty = true;
        return;
      }
      const baseline = await apply(items, current, fresh);
      const local = { name: this.name, items: baseline, revision: this.#latest.revision };
      if (!same(local, this.#local)) await this.#client.save(local);
      this.#local = local;
      this.#status("ready");
    } finally {
      this.#collecting = false;
    }
  }
}

export const sync = new SidebarSync();
