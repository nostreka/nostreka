// SPDX-License-Identifier: MPL-2.0
// Only device IDs, the computer chosen for new threads, the view chosen for threads,
// the theme, model choices and (for a tab session) ciphertext go into Web Storage.
// The non-exportable wrapping keys stay in IndexedDB. Same-origin code can
// use them, so the origin and its scripts must be trusted.
export const browserSlot = "nostreka.browser";
export const signInSlot = "nostreka.sign-in";
const hostSlot = "nostreka.default-host.";
const viewSlot = "nostreka.thread-views.";
const choiceSlot = "nostreka.choices.";
const tabHiddenSlot = "nostreka.tab-hidden.";
const tabReloadWindowMs = 15_000;
const utf8 = new TextEncoder();

async function access(action) {
  const request = indexedDB.open("nostreka.devices", 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("devices").createIndex("expires", "expires");
  };
  const db = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const tx = db.transaction("devices", "readwrite");
    const store = tx.objectStore("devices");
    const expired = store.index("expires").openCursor(IDBKeyRange.upperBound(Date.now()));
    expired.onsuccess = () => {
      const cursor = expired.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
    const result = action(store);
    return await new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(result.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// The choice lasts as long as access on this browser or tab.
export function defaultHost(id, trusted) {
  return (trusted ? localStorage : sessionStorage).getItem(hostSlot + id);
}

export function saveDefaultHost(id, trusted, environmentId) {
  (trusted ? localStorage : sessionStorage).setItem(hostSlot + id, environmentId);
}

// Chat or Pro: the last choice, and the choices of the threads changed most recently.
export function threadViews(id, trusted) {
  try {
    const { last, threads } = JSON.parse((trusted ? localStorage : sessionStorage).getItem(viewSlot + id));
    return { last, threads: new Map(threads) };
  } catch { return { threads: new Map() }; }
}

export function saveThreadView(id, trusted, threadId, details, threadOnly) {
  const { last, threads } = threadViews(id, trusted);
  if (threadId) {
    threads.delete(threadId);
    threads.set(threadId, details);
  }
  const value = JSON.stringify({ last: threadOnly ? last : details, threads: [...threads].slice(-500) });
  // Without storage the choice lasts as long as the open thread.
  try { (trusted ? localStorage : sessionStorage).setItem(viewSlot + id, value); } catch {}
}

// The theme and model choices, by name.
export function choices(id, trusted) {
  try { return JSON.parse((trusted ? localStorage : sessionStorage).getItem(choiceSlot + id)) ?? {}; } catch { return {}; }
}

// False when the choice could not be saved, or access has already ended.
export function saveChoice(id, trusted, name, value) {
  const storage = trusted ? localStorage : sessionStorage;
  try {
    if (storage.getItem(trusted ? browserSlot : signInSlot) !== id) return false;
    storage.setItem(choiceSlot + id, JSON.stringify({ ...choices(id, trusted), [name]: value }));
    return true;
  } catch { return false; }
}

// The page shows the theme before it unlocks, so the saved device ID says whose it is.
export function savedTheme() {
  try {
    const id = localStorage.getItem(browserSlot);
    return choices(id || sessionStorage.getItem(signInSlot), !!id)["nostreka.theme"];
  } catch { return undefined; }
}

export function clearTemporaryTab(id) {
  if (sessionStorage.getItem(signInSlot) === id) sessionStorage.removeItem(signInSlot);
  sessionStorage.removeItem(signInSlot + id);
  sessionStorage.removeItem(hostSlot + id);
  sessionStorage.removeItem(viewSlot + id);
  sessionStorage.removeItem(choiceSlot + id);
  sessionStorage.removeItem(tabHiddenSlot + id);
}

export function markTemporaryTabHidden(id) {
  if (id && sessionStorage.getItem(signInSlot) === id) {
    sessionStorage.setItem(tabHiddenSlot + id, String(Date.now()));
  }
}

// A temporary session belongs to one live tab. Reloading or resuming a browser-discarded
// tab keeps it; duplicating a tab, restoring a closed tab or restarting the browser does not.
export async function claimTemporaryTab(id, signal, { fresh = false } = {}) {
  if (!navigator.locks?.request) return { ok: true };
  let claimed = false;
  const decided = Promise.withResolvers();
  void navigator.locks.request("nostreka.tab." + id, { ifAvailable: true }, lock => {
    if (!lock) {
      decided.resolve("duplicate");
      return;
    }
    claimed = true;
    decided.resolve("claimed");
    return new Promise(resolve => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", resolve, { once: true });
    });
  }).catch(() => decided.resolve("claimed"));
  const state = await decided.promise;
  if (state === "duplicate") return { ok: false, reason: "duplicate" };
  if (fresh) {
    sessionStorage.removeItem(tabHiddenSlot + id);
    return { ok: true };
  }
  const nav = performance.getEntriesByType?.("navigation")?.[0];
  const isReload = nav?.type === "reload";
  sessionStorage.removeItem(tabHiddenSlot + id);
  const wasDiscarded = document.wasDiscarded === true;
  if (claimed && !isReload && !wasDiscarded) return { ok: false, reason: "restored" };
  return { ok: true };
}

export function forgetDevice(id, trusted) {
  const slot = trusted ? browserSlot : signInSlot;
  const storage = trusted ? localStorage : sessionStorage;
  if (storage.getItem(slot) === id) storage.removeItem(slot);
  storage.removeItem(hostSlot + id);
  storage.removeItem(viewSlot + id);
  storage.removeItem(choiceSlot + id);
  if (!trusted) {
    sessionStorage.removeItem(slot + id);
    sessionStorage.removeItem(tabHiddenSlot + id);
  }
  return access(store => store.delete(slot + id)).catch(() => {});
}

// Share only a wrapping key across tabs. Closing the tab discards its entire
// sealed profile, so even a known device ID cannot restore it from IndexedDB.
async function tabKey() {
  const fresh = await newKey();
  return await access(store => {
    const request = store.get("tab-key");
    request.onsuccess = () => { if (!request.result) store.put(fresh, "tab-key"); };
    return request;
  }) ?? fresh;
}

const newKey = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);

export async function saveDevice(client, trusted, signal, renew = false) {
  const slot = trusted ? browserSlot : signInSlot;
  const name = slot + client.id;
  const profile = trusted || client.unlocked ? client.webProfile() : { credentials: client.credentials() };
  const tab = !trusted && !!profile.hosts;
  // An existing browser key also protects unsent file drafts.
  const key = tab ? await tabKey() : renew ? await fileDraftKey(client.id) : await newKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(name) },
    key, utf8.encode(JSON.stringify(profile)));
  signal.throwIfAborted();
  if (renew) {
    const storage = trusted ? localStorage : sessionStorage;
    if (storage.getItem(slot) !== client.id) throw new DOMException("Sign-in changed.", "AbortError");
    if (tab) storage.setItem(name, JSON.stringify({ iv: iv.toBase64(), box: new Uint8Array(box).toBase64() }));
    else await access(store => {
      const request = store.get(name);
      request.onsuccess = () => {
        if (request.result && !signal.aborted && storage.getItem(slot) === client.id) store.put({ key, iv, box }, name);
      };
      return request;
    });
    return;
  }
  if (tab) await access(store => store.delete(name)); // Discard the pending credential.
  else await access(store => store.put({ key, iv, box, expires: trusted ? undefined : profile.credentials.expires }, name));
  try {
    signal.throwIfAborted();
    if (profile.hosts && (sessionStorage.getItem(signInSlot) !== client.id || localStorage.getItem(browserSlot))) {
      throw new DOMException("Sign-in changed.", "AbortError");
    }
    if (tab) sessionStorage.setItem(name, JSON.stringify({ iv: iv.toBase64(), box: new Uint8Array(box).toBase64() }));
    (trusted ? localStorage : sessionStorage).setItem(slot, client.id);
  } catch (error) {
    await forgetDevice(client.id, trusted);
    throw error;
  }
}

export async function loadDevice(id, trusted) {
  const name = (trusted ? browserSlot : signInSlot) + id;
  const tab = !trusted && sessionStorage.getItem(name);
  const row = tab ? JSON.parse(tab) : await access(store => store.get(name));
  if (!row || row.expires <= Date.now()) return null;
  const key = tab ? await access(store => store.get("tab-key")) : row.key;
  if (!key) return null;
  const iv = tab ? Uint8Array.fromBase64(row.iv) : row.iv;
  const box = tab ? Uint8Array.fromBase64(row.box) : row.box;
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(name) }, key, box);
  return JSON.parse(new TextDecoder().decode(plain));
}

// Connect uses its trusted device key. Standalone drafts can only be
// decrypted while this tab still has the random 256-bit session credential.
export async function fileDraftKey(device, credential) {
  if (credential) {
    const raw = await crypto.subtle.digest("SHA-256", utf8.encode("nostreka.file-draft\0" + credential));
    return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  const row = await access(store => store.get(browserSlot + device));
  if (!row) throw new Error("Temporary device");
  return row.key;
}

export function forgetSessionDrafts(session) {
  const prefix = "session." + session + ".";
  return access(store => store.delete(IDBKeyRange.bound(prefix, prefix + "\uffff")));
}

async function draftId(scope, path, tab) {
  return "file." + Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
    utf8.encode(JSON.stringify(tab ? [scope, path, tab] : [scope, path])))), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function fileDraft(key, scope, path, value, { resume, session, expires, tab } = {}) {
  const id = resume ?? await draftId(scope, path, tab);
  if (typeof id !== "string" || !/^file\.[a-f0-9]{64}$/.test(id)) return;
  const prefix = session ? "session." + session + "." : "";
  const record = prefix + id;
  const additionalData = utf8.encode(JSON.stringify([scope, id]));
  if (value === undefined) {
    const row = await access(store => store.get(record));
    if (!row && tab && !resume) {
      // Different tabs have independent write queues. Only one can claim the shared record.
      const legacyId = await draftId(scope, path);
      return navigator.locks.request("nostreka.migrate." + legacyId, async () => {
        const legacy = await fileDraft(key, scope, path, undefined, { session, resume: legacyId });
        if (!legacy) return null;
        await write(legacy, legacyId);
        return { ...legacy, id };
      });
    }
    if (!row || row.expires <= Date.now()) return null;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: row.iv, additionalData }, key, row.box);
    return { ...JSON.parse(new TextDecoder().decode(plain)), id };
  }
  if (value === null) return access(store => store.delete(record));
  await write(value);
  return id;

  async function write(draft, legacyId) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const box = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData },
      key, utf8.encode(JSON.stringify({ ...draft, path })));
    // Encrypt before opening the transaction so an interrupted claim leaves exactly one copy.
    await access(store => {
      const put = store.put({ iv, box, expires }, record);
      if (legacyId) store.delete(prefix + legacyId);
      return put;
    });
  }
}
