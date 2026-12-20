// SPDX-License-Identifier: MPL-2.0
// Web Storage carries only public device IDs. Keep the receiver's credential
// sealed with a non-exportable key in this browser profile. Same-origin code
// can use the key, so the origin and its scripts must be trusted.
export const browserSlot = "nostreka.browser";
export const signInSlot = "nostreka.sign-in";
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

export function forgetDevice(id, trusted) {
  const slot = trusted ? browserSlot : signInSlot;
  const storage = trusted ? localStorage : sessionStorage;
  if (storage.getItem(slot) === id) storage.removeItem(slot);
  return access(store => store.delete(slot + id)).catch(() => {});
}

export async function saveDevice(client, trusted, signal) {
  const slot = trusted ? browserSlot : signInSlot;
  const name = slot + client.id;
  const profile = trusted ? client.webProfile() : { credentials: client.credentials() };
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(name) },
    key, utf8.encode(JSON.stringify(profile)));
  const expires = trusted ? undefined : profile.credentials.expires;
  signal.throwIfAborted();
  await access(store => store.put({ key, iv, box, expires }, name));
  try {
    signal.throwIfAborted();
    if (trusted && (sessionStorage.getItem(signInSlot) !== client.id || localStorage.getItem(browserSlot))) {
      throw new DOMException("Sign-in changed.", "AbortError");
    }
    (trusted ? localStorage : sessionStorage).setItem(slot, client.id);
  } catch (error) {
    await forgetDevice(client.id, trusted);
    throw error;
  }
}

export async function loadDevice(id, trusted) {
  const name = (trusted ? browserSlot : signInSlot) + id;
  const row = await access(store => store.get(name));
  if (!row || row.expires <= Date.now()) return null;
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: row.iv, additionalData: utf8.encode(name) },
    row.key, row.box);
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
