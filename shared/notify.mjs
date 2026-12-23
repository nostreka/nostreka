// SPDX-License-Identifier: MPL-2.0
// Phone notifications (nostreka/notifications.md): the key a phone registers
// with a source, the end-to-end box Connect relays to APNs and the record of
// events already sent. A host operator and Tet home share these pieces.
import { createCipheriv, createDecipheriv, createECDH, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const notificationKinds = ["question", "approval", "failed", "finished", "tet-message", "tet-card", "tet-reminder"];
export const hostNotificationKinds = notificationKinds.slice(0, 4);
export const tetNotificationKinds = notificationKinds.slice(4);
const info = "nostreka-notify-v1";
// A reservation outlives the oldest event a source still announces, so a pruned
// one can never let an event through a second time.
export const notificationWindow = 7 * 86_400_000;
// Connect accepts a box of at most 3,584 characters, which keeps its APNs payload
// under 4 KB. A plaintext of up to 1,898 bytes seals to a box that fits.
const boxLimit = 3584;
const plaintextLimit = 1898;
// A failed hand-off releases its event for a few more tries, never more.
const attempts = 5;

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

// IDs Connect sees: 43 base64url characters, keyed with the source's own secret
// (`store.secret`), so nobody holding a candidate thread or environment ID can confirm it.
export function notificationConversation(secret, environmentId, threadId) {
  return createHmac("sha256", secret).update(JSON.stringify([info, "conversation", environmentId, threadId])).digest("base64url");
}

export function notificationEventId(secret, ...parts) {
  return createHmac("sha256", secret).update(JSON.stringify([info, "event", ...parts])).digest("base64url");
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

export const notificationText = (text, limit) => clip(clean(text), limit);

// The plaintext, cut so its box stays under Connect's limit. Text goes first, then the
// optional request ID. Null when even the IDs alone do not fit.
export function notificationPlaintext({ title, body, ...fields }) {
  title = clip(clean(title).replace(/\s+/g, " "), 200);
  body = clean(body);
  const { requestId, ...required } = fields;
  const candidates = [];
  for (let limit = 1000; limit >= 0; limit -= 100) candidates.push({ ...fields, title, body: clip(body, limit) });
  candidates.push({ ...fields, title: "", body: "" }, { ...required, title: "", body: "" });
  return candidates.find(plaintext => Buffer.byteLength(JSON.stringify(plaintext)) <= plaintextLimit) ?? null;
}

// The control message for Connect: one box per device that wants this kind.
// Null when no device wants it or a box would exceed Connect's limit.
export function notifyMessage({ eventId, kind, conversation, plaintext, keys }) {
  const recipients = keys.filter(row => row.kinds.includes(kind))
    .map(row => ({ device: row.device, box: sealBox(row.publicKey, eventId, plaintext) }));
  if (!recipients.length || recipients.some(({ box }) => box.length > boxLimit)) return null;
  return { type: "notify", eventId, kind, conversation, recipients };
}

// Keys per Connect device ID, the events already reserved and the secret behind
// the IDs Connect sees. `since` is when the current set of keys began: an older
// event predates every phone listening now.
export function notificationStore(file) {
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec(`CREATE TABLE IF NOT EXISTS notification_keys (device TEXT PRIMARY KEY, publicKey TEXT NOT NULL, kinds TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notification_state (name TEXT PRIMARY KEY, value NOT NULL)`);
  // Reservations are only dedupe state. An older layout starts over, and so does the
  // window of events still announced, so nothing it held goes out again. All or nothing:
  // a failure keeps the old layout, and the next open tries again.
  const create = `CREATE TABLE IF NOT EXISTS notification_sent (eventId TEXT PRIMARY KEY, at INTEGER NOT NULL,
    tries INTEGER NOT NULL, released INTEGER NOT NULL, subject TEXT NOT NULL)`;
  const columns = db.prepare("PRAGMA table_info(notification_sent)").all().map(({ name }) => name).join();
  if (columns && columns !== "eventId,at,tries,released,subject") {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DROP TABLE notification_sent");
      db.prepare("UPDATE notification_state SET value=? WHERE name='since'").run(Date.now());
      db.exec(create);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      db.close();
      throw error;
    }
  }
  db.exec(create);
  db.prepare("INSERT OR IGNORE INTO notification_state VALUES ('secret', ?)").run(randomBytes(32).toString("base64url"));
  const secret = Buffer.from(db.prepare("SELECT value FROM notification_state WHERE name='secret'").get().value, "base64url");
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
    secret,
    // Claim an event before sending it, so no other session or restart sends it again.
    // True for a new event, or for one whose hand-off failed and has a try left.
    // `subject` is what the event is about, such as its thread, to look at again on a retry.
    reserve(eventId, at, subject, now = Date.now()) {
      db.prepare("DELETE FROM notification_sent WHERE at<?").run(now - notificationWindow);
      return !!db.prepare(`INSERT INTO notification_sent VALUES (?,?,1,0,?) ON CONFLICT(eventId) DO UPDATE
        SET tries=tries+1, released=0 WHERE released=1 AND tries<${attempts} RETURNING 1`).get(eventId, at, subject);
    },
    // Only for an event that never reached Connect.
    release(eventId) {
      db.prepare("UPDATE notification_sent SET released=1 WHERE eventId=?").run(eventId);
    },
    // Released events with a try left, for whichever session runs now.
    released() {
      return db.prepare(`SELECT eventId, subject FROM notification_sent WHERE released=1 AND tries<${attempts}`).all()
        .map(({ eventId, subject }) => ({ eventId, subject }));
    },
    close: () => db.close(),
  };
}
