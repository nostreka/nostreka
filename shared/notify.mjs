// SPDX-License-Identifier: MPL-2.0
// Phone notifications (nostreka/notifications.md): the key a phone registers
// with a source, the end-to-end box Connect relays to APNs and the record of
// events already sent. A host operator and Tet home share these pieces.
import { createCipheriv, createDecipheriv, createECDH, createHash, hkdfSync, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const notificationKinds = ["question", "approval", "failed", "finished", "tet-message", "tet-card", "tet-reminder"];
export const hostNotificationKinds = notificationKinds.slice(0, 4);
const info = "nostreka-notify-v1";
// A sent record outlives the oldest event a source still announces, so a pruned
// record can never let an event through a second time.
export const notificationWindow = 7 * 86_400_000;
// This plaintext seals to a box of at most 2,940 characters. Connect accepts 3,584,
// which keeps its APNs payload under 4 KB.
const plaintextLimit = 1536;

function bytes(value, length) {
  if (typeof value !== "string" || !/^[\w-]*$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === length && decoded.toString("base64url") === value ? decoded : null;
}

// The phone's `notificationKey` call: a P-256 public key and the kinds it wants.
// Returns null for anything else. A source keeps only the kinds it raises.
export function notificationKey(input, raised) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(name => name !== "publicKey" && name !== "kinds")) return null;
  const { publicKey, kinds } = input;
  const key = bytes(publicKey, 65);
  if (!key || key[0] !== 4 || !Array.isArray(kinds) || kinds.length > notificationKinds.length ||
      new Set(kinds).size !== kinds.length || kinds.some(kind => !notificationKinds.includes(kind))) return null;
  // Only a point on the curve can complete the key agreement.
  try {
    const probe = createECDH("prime256v1");
    probe.generateKeys();
    probe.computeSecret(key);
  } catch { return null; }
  return { publicKey, kinds: kinds.filter(kind => raised.includes(kind)) };
}

// IDs Connect sees. They hash the source's own IDs, so they reveal neither.
export function notificationConversation(environmentId, threadId) {
  return createHash("sha256").update(JSON.stringify([info, "conversation", environmentId, threadId])).digest("base64url");
}

export function notificationEventId(...parts) {
  return createHash("sha256").update(JSON.stringify([info, "event", ...parts])).digest("base64url");
}

function key(secret) {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), info, 32));
}

// The box is the JSON `{v: 1, epk, iv, ct}`, sent to Connect and the phone as one
// unpadded base64url string. Ephemeral ECDH with the device key, HKDF-SHA256 (empty
// salt), then AES-256-GCM with the event ID as additional data. `ct` ends with the
// 16-byte tag. The ephemeral key and IV are parameters only for the reference vector.
export function sealBox(publicKey, eventId, plaintext, { ephemeral, iv = randomBytes(12) } = {}) {
  const ecdh = createECDH("prime256v1");
  if (ephemeral) ecdh.setPrivateKey(Buffer.from(ephemeral, "base64url"));
  else ecdh.generateKeys();
  const cipher = createCipheriv("aes-256-gcm", key(ecdh.computeSecret(Buffer.from(publicKey, "base64url"))), iv);
  cipher.setAAD(Buffer.from(eventId));
  const ct = Buffer.concat([cipher.update(JSON.stringify(plaintext)), cipher.final(), cipher.getAuthTag()]);
  const box = { v: 1, epk: ecdh.getPublicKey().toString("base64url"), iv: iv.toString("base64url"), ct: ct.toString("base64url") };
  return Buffer.from(JSON.stringify(box)).toString("base64url");
}

// The phone's side, here for the reference vector and tests.
export function openBox(privateKey, eventId, sealed) {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
  const box = JSON.parse(Buffer.from(sealed, "base64url").toString("utf8"));
  const iv = bytes(box?.iv, 12), ct = Buffer.from(box?.ct ?? "", "base64url");
  if (box?.v !== 1 || !iv || ct.length < 16) throw new Error("Invalid box.");
  const decipher = createDecipheriv("aes-256-gcm", key(ecdh.computeSecret(Buffer.from(box.epk, "base64url"))), iv);
  decipher.setAAD(Buffer.from(eventId));
  decipher.setAuthTag(ct.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(ct.subarray(0, -16)), decipher.final()]).toString("utf8"));
}

function clip(text, limit) {
  if (Buffer.byteLength(text) <= limit) return text;
  let size = 0, end = 0;
  for (const char of text) {
    if ((size += Buffer.byteLength(char)) > limit - 3) break;
    end += char.length;
  }
  return text.slice(0, end).trimEnd() + "…";
}

// Control characters other than line breaks never reach the lock screen.
const clean = text => String(text ?? "").replace(/[\p{Cc}\u2028\u2029]/gu, c => c === "\n" ? c : " ").replace(/\n{3,}/g, "\n\n").trim();

// The plaintext, cut so its box stays well under the APNs limit.
export function notificationPlaintext({ title, body, ...fields }) {
  title = clip(clean(title).replace(/\s+/g, " "), 200);
  body = clean(body);
  for (let limit = 1000; ; limit -= 100) {
    const plaintext = { ...fields, title, body: clip(body, Math.max(limit, 0)) };
    if (limit <= 0 || Buffer.byteLength(JSON.stringify(plaintext)) <= plaintextLimit) return plaintext;
  }
}

// The control message for Connect: one box per device that wants this kind.
export function notifyMessage({ eventId, kind, conversation, plaintext, keys }) {
  const recipients = keys.filter(row => row.kinds.includes(kind))
    .map(row => ({ device: row.device, box: sealBox(row.publicKey, eventId, plaintext) }));
  return recipients.length ? { type: "notify", eventId, kind, conversation, recipients } : null;
}

// Keys per Connect device ID and the events already sent. `since` is when the
// current set of keys began: an older event predates every phone listening now.
export function notificationStore(file) {
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec(`CREATE TABLE IF NOT EXISTS notification_keys (device TEXT PRIMARY KEY, publicKey TEXT NOT NULL, kinds TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notification_sent (eventId TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS notification_state (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);
  const count = db.prepare("SELECT count(*) AS n FROM notification_keys");
  const begin = db.prepare("INSERT OR IGNORE INTO notification_state VALUES ('since', ?)");
  const end = db.prepare("DELETE FROM notification_state WHERE name='since'");
  const remove = db.prepare("DELETE FROM notification_keys WHERE device=?");
  const empty = () => count.get().n === 0;
  return {
    register(device, { publicKey, kinds }, now = Date.now()) {
      if (!kinds.length) remove.run(device);
      else {
        begin.run(now);
        db.prepare("INSERT OR REPLACE INTO notification_keys VALUES (?,?,?)").run(device, publicKey, JSON.stringify(kinds));
      }
      if (empty()) end.run();
    },
    // Keep only devices that still have a route to this source.
    retain(devices) {
      const live = new Set(devices);
      for (const { device } of db.prepare("SELECT device FROM notification_keys").all()) {
        if (!live.has(device)) remove.run(device);
      }
      if (empty()) end.run();
    },
    keys() {
      return db.prepare("SELECT device, publicKey, kinds FROM notification_keys ORDER BY device").all()
        .map(row => ({ ...row, kinds: JSON.parse(row.kinds) }));
    },
    get since() { return db.prepare("SELECT value FROM notification_state WHERE name='since'").get()?.value ?? null; },
    sent: eventId => !!db.prepare("SELECT 1 FROM notification_sent WHERE eventId=?").get(eventId),
    record(eventId, at, now = Date.now()) {
      db.prepare("INSERT OR IGNORE INTO notification_sent VALUES (?,?)").run(eventId, at);
      db.prepare("DELETE FROM notification_sent WHERE at<?").run(now - notificationWindow);
    },
    close: () => db.close(),
  };
}
