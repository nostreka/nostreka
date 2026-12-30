// SPDX-License-Identifier: MPL-2.0
// The same client runs in browser chrome and in the host owner's local tool.
const { setTimeout, clearTimeout } = typeof ChromeUtils === "undefined"
  ? globalThis : ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
const utf8 = new TextEncoder();
const decodeText = new TextDecoder("utf-8", { fatal: true });
const curve = { name: "ECDH", namedCurve: "P-256" };
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const MiB = 1024 * 1024;
const maxBlock = 512 * 1024;
const maxBlocks = 1024;
const maxLive = 32 * MiB;
const maxPlain = 96 * MiB;
const pageSize = 256 * 1024;
const places = ["bookmarks", "history"];
const digest = async bytes => encode(await crypto.subtle.digest("SHA-256", bytes));

function encode(bytes) {
  if (typeof window !== "undefined" && typeof ChromeUtils === "undefined") {
    const array = new Uint8Array(bytes);
    let result = "";
    for (let i = 0; i < array.length; i += 8192) result += String.fromCharCode(...array.subarray(i, i + 8192));
    return btoa(result).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  }
  return typeof ChromeUtils === "undefined"
    ? Buffer.from(bytes).toString("base64url")
    : ChromeUtils.base64URLEncode(bytes, { pad: false });
}

function decode(bytes) {
  if (typeof window !== "undefined" && typeof ChromeUtils === "undefined") {
    return Uint8Array.from(atob(bytes.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
  }
  return typeof ChromeUtils === "undefined"
    ? Buffer.from(bytes, "base64url")
    : new Uint8Array(ChromeUtils.base64URLDecode(bytes, { padding: "reject" }));
}

async function fingerprint(key) {
  requireValid(typeof key === "string");
  return digest(utf8.encode(key));
}

// A visual check of the requesting public key, never a password or a lookup key.
const words = ("amber apple arch arrow ash atlas autumn bay beach bell bird bloom blue boat book bridge " +
  "brook cedar cherry cloud coast coral dawn delta dune fern field fire fog forest frost garden " +
  "gold grape hill ice iris jade lake leaf light lime maple mist moon moss night oak " +
  "ocean olive orange peach pearl pine plum rain reed river rock rose snow star sun wave").split(" ");

export function phrase(id) {
  const bytes = decode(id);
  const number = ((bytes[4] << 8) | bytes[5]).toString().padStart(5, "0");
  return [...Array.from(bytes.slice(0, 4), b => words[b & 63]), number].join(" ");
}

function requireValid(value, status = 400) {
  if (!value && status === 426) throw Object.assign(new Error("Update Nostreka to sync."), { status });
  if (!value) throw Object.assign(new Error("Invalid Connect response."), { status });
}

function serverOrigin(value) {
  const url = new URL(value.trim());
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  requireValid((local || url.protocol === "https:") && url.pathname === "/" &&
    !url.search && !url.hash && !url.username && !url.password);
  return url.origin;
}

async function aes(secret, extractable = false) {
  return crypto.subtle.importKey("raw", decode(secret), "AES-GCM", extractable, ["encrypt", "decrypt"]);
}

async function readBytes(stream, limit) {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new Uint8Array(await new Blob(chunks).arrayBuffer());
      size += value.byteLength;
      requireValid(size <= limit, 413);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function pack(raw) {
  if (raw.length < 512 || typeof CompressionStream === "undefined") return raw;
  const zipped = await readBytes(new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip")), maxPlain + MiB);
  if (5 + zipped.length >= raw.length) return raw;
  // The binary snapshot format pads compressed plaintext before encryption.
  const result = new Uint8Array(Math.ceil((5 + zipped.length) / 4096) * 4096);
  result[0] = 1;
  new DataView(result.buffer).setUint32(1, zipped.length);
  result.set(zipped, 5);
  return result;
}

async function unpack(bytes, limit) {
  if (bytes[0] !== 1) {
    requireValid(bytes.length <= limit, 413);
    return bytes;
  }
  requireValid(bytes.length >= 5);
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
  requireValid(length > 0 && length <= bytes.length - 5);
  const stream = new Blob([bytes.subarray(5, 5 + length)]).stream();
  return readBytes(stream.pipeThrough(new DecompressionStream("gzip")), limit);
}

async function encrypt(key, purpose, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(purpose) },
    key, bytes);
  const result = new Uint8Array(12 + body.byteLength);
  result.set(iv);
  result.set(new Uint8Array(body), 12);
  return result;
}

async function decrypt(key, purpose, data) {
  requireValid(data.length >= 28);
  return new Uint8Array(await crypto.subtle.decrypt({
    name: "AES-GCM", iv: data.subarray(0, 12), additionalData: utf8.encode(purpose),
  }, key, data.subarray(12)));
}

async function seal(key, purpose, value) {
  return encode(await encrypt(key, purpose, utf8.encode(JSON.stringify(value))));
}

async function open(key, purpose, box) {
  const bytes = await decrypt(key, purpose, typeof box === "string" ? decode(box) : box);
  const raw = purpose.startsWith("sidebar/") ? await unpack(bytes, 64 * MiB) : bytes;
  return JSON.parse(decodeText.decode(raw));
}

// Use stable ID buckets. Only an overflowing bucket splits, and a single
// oversized record can still span several bounded encrypted blocks.
function* pages(items, page = "") {
  const ids = Object.keys(items);
  if (ids.length > 1 && page.length < 32 && JSON.stringify(items).length > pageSize) {
    const sides = [[], []];
    for (const id of ids) {
      let hash = 2166136261;
      for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
      sides[(hash >>> page.length) & 1].push([id, items[id]]);
    }
    for (const [bit, entries] of sides.entries()) {
      if (entries.length) yield* pages(Object.fromEntries(entries), page + bit);
    }
  } else yield [page, items];
}

function appendRecords(target, records) {
  requireValid(records && typeof records === "object" && !Array.isArray(records));
  for (const [id, record] of Object.entries(records)) {
    requireValid(!target.has(id));
    target.set(id, record);
  }
}

function* units(state) {
  for (const [page, value] of pages(state.items)) yield ["items", page, value];
  for (const name of places) {
    if (!Object.hasOwn(state, name)) continue;
    const field = state[name];
    if (!field?.pages) {
      yield [name, "", field];
      continue;
    }
    for (const [page, value] of Object.entries(field.pages)) {
      requireValid(/^[01]{0,32}$/.test(page) && typeof value === "string", 426);
      yield [name, "p" + page, value];
    }
  }
}

// What a web tab or a phone is to Browser. The vault records it at pairing.
const sessionKinds = { browser: "web", mobile: "mobile" };
const validId = id => typeof id === "string" && /^[\w-]{43}$/.test(id);
const deviceKinds = ["browser", "mobile", "host", "storage", "browser-host"];

function inferHostKind(services) {
  if (services?.length === 1 && services[0] === "browser") return "browser-host";
  return Array.isArray(services) && services.length > 0 && services.every(s => s === "storage")
    ? "storage" : "host";
}

function normalizeDeviceMeta(entry, { allowUnknownKind = false } = {}) {
  requireValid(entry && typeof entry === "object" && !Array.isArray(entry) &&
    typeof entry.name === "string" && entry.name.trim() && entry.name.length <= 60 &&
    (allowUnknownKind || deviceKinds.includes(entry.kind)), 403);
  return {
    name: entry.name.trim(),
    ...(deviceKinds.includes(entry.kind) ? { kind: entry.kind } : {}),
  };
}

function normalizeFleetDevices(rawDevices, hosts = [], { allowUnknownKind = false } = {}) {
  const devices = {};
  if (rawDevices !== undefined) {
    requireValid(rawDevices && typeof rawDevices === "object" && !Array.isArray(rawDevices), 403);
    for (const [id, entry] of Object.entries(rawDevices)) {
      requireValid(validId(id), 403);
      devices[id] = normalizeDeviceMeta(entry, { allowUnknownKind });
      if (validId(entry.computer)) devices[id].computer = entry.computer;
      if (entry.household === true) devices[id].household = true;
      if (entry.native === true) devices[id].native = true;
      if (typeof entry.system === "string" && entry.system && entry.system.length <= 20) devices[id].system = entry.system;
      if (typeof entry.browserAccess === "boolean") devices[id].browserAccess = entry.browserAccess;
    }
  }
  for (const host of hosts) {
    if (!Object.hasOwn(devices, host.id)) {
      devices[host.id] = { name: host.name, kind: inferHostKind(host.services) };
    }
  }
  return devices;
}

// Directory omissions affect offers, never the pins written back to the vault.
export function fleetHosts(pins, roster) {
  const listed = new Set(roster.map(d => d.id));
  return {
    hosts: pins.filter(h => listed.has(h.id)),
    unlistedHosts: pins.filter(h => !listed.has(h.id)),
  };
}

function serves(services, service) {
  return service === "manage" ? services.some(s => s === "host" || s === "tet")
    : service === "peer" ? services.includes("host")
    : services.includes(service === "guidance" ? "tet" : service);
}

const peerEnabled = h => h.services.includes("host") && h.roles?.peer === true;

function liveHosts(hosts, devices, owner) {
  return hosts.filter(h => devices.some(d => d.id === h.id && d.operator && !d.pending &&
    !d.blocked && d.approvedBy === owner));
}

function guidanceScope(value, access) {
  requireValid(value?.access === access, 403);
  const { homeEnvironmentId, spaceId, environmentId, sourceId, driver, instanceId, entryIds, cache } = value;
  const valid = id => typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id;
  requireValid(valid(homeEnvironmentId) && valid(spaceId), 403);
  if (access === "edit") return { access, homeEnvironmentId, spaceId };
  if (access === "sync") {
    requireValid(valid(environmentId) && (cache === undefined || typeof cache === "boolean"), 403);
    return { access, homeEnvironmentId, spaceId, environmentId, cache: cache === true };
  }
  if (access === "import") {
    requireValid(valid(environmentId) && typeof sourceId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(sourceId), 403);
    return { access, homeEnvironmentId, spaceId, environmentId, sourceId };
  }
  requireValid(access === "use" && valid(environmentId) && valid(instanceId) &&
    ["codex", "claudeAgent"].includes(driver) && Array.isArray(entryIds) &&
    entryIds.length > 0 && entryIds.length <= 80 && new Set(entryIds).size === entryIds.length &&
    entryIds.every(id => typeof id === "string" && /^[a-f0-9]{32}$/.test(id)), 403);
  return { access, homeEnvironmentId, spaceId, environmentId, driver, instanceId, entryIds: [...entryIds] };
}

// Only the trusted client runs this KDF. Neither a server-provided work
// factor nor a Clerk session can lower the cost of guessing a stolen vault.
async function vaultKey(passphrase, salt, extractable = false) {
  requireValid(typeof passphrase === "string" && passphrase.trim().length >= 15, 403);
  const bytes = utf8.encode(passphrase.normalize("NFC"));
  const material = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
  bytes.fill(0);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 1_000_000, hash: "SHA-256" },
    material, { name: "AES-GCM", length: 256 }, extractable, ["encrypt", "decrypt"]);
}

// A vault says in its salt that the passphrase is the suggested words, so a new
// device shows the right fields. Older clients keep the mark as ordinary salt.
const wordsMark = utf8.encode("6 words:");
export const phraseKind = salt => wordsMark.every((byte, i) => byte === salt[i]) ? "words" : "own";
export const phraseWords = text => text.normalize("NFKC").toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
// Only words have one spelling. A person's own passphrase is taken literally.
const phraseText = (passphrase, salt) => typeof passphrase === "string" && phraseKind(salt) === "words"
  ? phraseWords(passphrase).join(" ") : passphrase;

// The second key opens the owner's own credentials. It is never saved on
// computers, and the saved key for automatic unlock cannot be turned into it.
async function vaultKeys(typed, salt, extractable, ownerExtractable = false) {
  const passphrase = phraseText(typed, salt);
  const owner = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([...utf8.encode("owner"), ...salt])));
  return Promise.all([vaultKey(passphrase, salt, extractable), vaultKey(passphrase, owner, ownerExtractable)]);
}

const phoneAddPrefix = "nostreka-fleet-add:1";

// Plain lines keep the code small enough for a camera to read from a screen.
export function parsePhoneAddRequest(text) {
  if (typeof text !== "string") return null;
  const [prefix, kind, id, nonce, origin, name, ...rest] = text.split("\n");
  if (prefix !== phoneAddPrefix || rest.length || (kind !== "web" && kind !== "browser")) return null;
  if (!validId(id) || !/^[\w-]{16,43}$/.test(nonce) || !name?.trim() || name.length > 60) return null;
  try {
    return { id, kind, name: name.trim(), origin: serverOrigin(origin), nonce };
  } catch {
    return null;
  }
}

// A computer moves to a new Fleet after someone types there the six digits that
// the new device shows. CPace on P-256 turns them into a shared key: whoever
// relays the messages can test one code per attempt and nothing afterwards. Only
// x coordinates travel, which WebCrypto computes itself, and a sign changes nothing.
const fieldPrime = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n;
const curveB = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
const unhex = text => Uint8Array.from(text.match(/../g), b => parseInt(b, 16));

function curvePoint(bytes) {
  const x = BigInt("0x" + hex(bytes));
  if (x >= fieldPrime) return null;
  const square = (((x * x - 3n) * x + curveB) % fieldPrime + fieldPrime) % fieldPrime;
  let y = 1n;
  for (let base = square, exponent = (fieldPrime + 1n) / 4n; exponent; exponent >>= 1n) {
    if (exponent & 1n) y = y * base % fieldPrime;
    base = base * base % fieldPrime;
  }
  if (y * y % fieldPrime !== square) return null;
  return new Uint8Array([4, ...unhex(x.toString(16).padStart(64, "0")), ...unhex(y.toString(16).padStart(64, "0"))]);
}

async function multiply(point, privateKey) {
  requireValid(point, 403);
  const key = await crypto.subtle.importKey("raw", point, curve, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: key }, privateKey, 256));
}

export async function moveShare(code, context) {
  requireValid(/^\d{6}$/.test(code), 403);
  let point;
  for (let i = 0; !point; i++) {
    point = curvePoint(await crypto.subtle.digest("SHA-256", utf8.encode(JSON.stringify(["nostreka/move/1", context, code, i]))));
  }
  const { privateKey } = await crypto.subtle.generateKey(curve, false, ["deriveBits"]);
  return { privateKey, share: encode(await multiply(point, privateKey)) };
}

// The tags are derived values, never ciphertexts. A ciphertext could be made to open under many keys and
// so test many codes at once.
export async function moveKeys({ privateKey }, peer, transcript) {
  requireValid(validId(peer), 403);
  const secret = await multiply(curvePoint(decode(peer)), privateKey);
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const salt = await crypto.subtle.digest("SHA-256", utf8.encode(JSON.stringify(transcript)));
  const derive = async name => encode(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: utf8.encode("nostreka/move/1/" + name) }, material, 256));
  const [answer, confirm, sealing] = await Promise.all(["answer", "confirm", "sealing"].map(derive));
  return { answer, confirm, key: await aes(sealing) };
}

function sameText(a, b) {
  if (typeof a !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function moveCode() {
  for (;;) {
    const [n] = crypto.getRandomValues(new Uint32Array(1));
    if (n < 4_294_000_000) return String(n % 1_000_000).padStart(6, "0");
  }
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  signal?.addEventListener("abort", stop, { once: true });
});

const vaultDigest = ({ vaultRevision, hosts, devices }) => fingerprint(JSON.stringify([vaultRevision, hosts, devices]));

const ownerWindow = 30 * 60_000;

export const fleetWarning = "Use a long, unique passphrase. We cannot retrieve or reset it or recover your encrypted data if you lose it.";

export class Connect {
  #credentials;
  #checkSidebar;
  #changingAccess = false;
  #privateKey;
  #secret;
  #key;
  #epoch = 0;
  #directory;
  #listed;
  #overview = false;
  #ownerKey;
  #pages = new Map();

  static async restore(credentials, { originalOwner = false, checkSidebar } = {}) {
    const { origin, publicKey, privateKey, name, access } = credentials;
    const client = new Connect();
    client.#checkSidebar = checkSidebar;
    client.origin = serverOrigin(origin);
    if (credentials.instance) requireValid(credentials.pinnedOrigin === client.origin, 409);
    client.id = await fingerprint(publicKey);
    client.name = name;
    requireValid(/^[\w-]{43}$/.test(access));
    client.#credentials = { ...credentials };
    // Only the pre-cutover local manager profile or encrypted terminal file
    // can supply this hint. The directory cannot promote an existing profile.
    if (originalOwner && !credentials.owner) client.#credentials.owner = client.id;
    client.#privateKey = await crypto.subtle.importKey("pkcs8", decode(privateKey), curve, false, ["deriveBits"]);
    return client;
  }

  static async begin(server, name, signal, { operator = false, services, checkSidebar } = {}) {
    const origin = serverOrigin(server);
    const pair = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
    const publicKey = encode(await crypto.subtle.exportKey("raw", pair.publicKey));
    const privateKey = encode(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const client = await Connect.restore({ origin, name, publicKey, privateKey, access: random() }, { checkSidebar });
    const result = await client.#request("link", { publicKey, operator, services }, signal);
    requireValid(result.id === client.id && Number.isSafeInteger(result.expires));
    client.#credentials.expires = result.expires;
    // Pin installation data before the caller persists the new credential,
    // and declare format support before another device can approve this one.
    await client.status(signal);
    return client;
  }

  get signIn() {
    return { id: this.id, url: this.origin + "/sign-in#" + this.id, phrase: phrase(this.id) };
  }

  // This goes directly to the profile's secret store, never through the page.
  credentials() {
    return { ...this.#credentials };
  }

  #revoked() {
    return Object.assign(new Error("Device access revoked."), {
      status: 401, code: this.#credentials.mobile ? "blocked" : "revoked",
    });
  }

  async #request(action, body, signal, { revision, keepalive = false } = {}) {
    signal?.throwIfAborted();
    // Protection can change between blocks or during encryption. Check each
    // data transfer, including approvals made with the unlocked manager key.
    if (action.startsWith("/v2/sync/") || action === "read" || action === "write" ||
        ((action === "start" || action === "approve") && body.key) || (action === "remove" && body.keys)) {
      if (!this.#changingAccess) this.#checkSidebar?.();
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const deadline = setTimeout(cancel, 30000);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const binary = body instanceof Uint8Array;
      const headers = { "Content-Type": binary ? "application/octet-stream" : "application/json",
        Authorization: "Bearer " + this.#credentials.access };
      if (action === "owner-block") delete headers.Authorization;
      if (action === "read") headers.Accept = "application/octet-stream, application/json";
      if (revision !== undefined) headers["X-Connect-Revision"] = String(revision);
      const path = action.startsWith("/") ? action : "/v1/" + action;
      const response = await fetch(this.origin + path, {
        method: "POST", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        keepalive,
        headers, body: binary ? body : JSON.stringify(body), signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        // A proxy can deny a request. Only the pinned Connect installation
        // can confirm removal of this device in a status response.
        if (action === "status" && response.status === 401 && this.#credentials.instance && response.body) {
          const reason = await readBytes(response.body, 1024)
            .then(bytes => JSON.parse(decodeText.decode(bytes))).catch(() => null);
          if (reason?.code === "revoked" && reason.instance === this.#credentials.instance) throw this.#revoked();
        }
        throw Object.assign(new Error("Connect denied access."), { status: response.status, code: "unauthorized" });
      }
      requireValid(response.ok, response.status);
      if (response.status === 204) return null;
      requireValid(action !== "owner-block", 502);
      const octets = response.headers.get("content-type")?.startsWith("application/octet-stream");
      if (action === "/v2/sync/block") {
        requireValid(octets);
        const data = await readBytes(response.body, maxBlock);
        requireValid(data.length >= 28);
        return data;
      }
      if (action === "read" && octets) {
        const header = name => response.headers.get("x-connect-" + name);
        return { revision: Number(header("revision")), epoch: Number(header("epoch")),
          key: { sender: header("key-sender"), box: header("key-box") }, box: await readBytes(response.body, 12 * MiB) };
      }
      const limit = action === "/v2/sync/head" ? 2 * MiB : 17 * MiB;
      return JSON.parse(decodeText.decode(await readBytes(response.body, limit)));
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
    }
  }

  async #wrappingKey(peer, sender, recipient, privateKey = this.#privateKey) {
    const other = await crypto.subtle.importKey("raw", decode(peer), curve, false, []);
    const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: other }, privateKey, 256);
    const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({
      name: "HKDF", hash: "SHA-256", salt: utf8.encode(this.#credentials.salt ?? this.origin),
      info: utf8.encode("nostreka/connect/1/" + sender + "/" + recipient),
    }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }

  async #wrap(recipient, purpose, value) {
    requireValid(recipient.id === await fingerprint(recipient.publicKey));
    const key = await this.#wrappingKey(recipient.publicKey, this.id, recipient.id);
    return seal(key, purpose, value);
  }

  async #unwrap({ sender, box }, purpose) {
    const key = await this.#wrappingKey(sender, await fingerprint(sender), this.id);
    return open(key, purpose, box);
  }

  // Reopen an envelope this device sealed for someone else.
  async #sent(recipient, purpose, box) {
    requireValid(recipient.id === await fingerprint(recipient.publicKey));
    return open(await this.#wrappingKey(recipient.publicKey, this.id, recipient.id), "extension/" + purpose, box);
  }

  async #unlock({ key, epoch, revision }) {
    requireValid(Number.isSafeInteger(epoch) && epoch > 0 && epoch >= this.#epoch && key);
    requireValid(Number.isSafeInteger(revision) && revision >= (this.#credentials.revision ?? 0) &&
      epoch >= (this.#credentials.epoch ?? 0), 409);
    const issuer = await fingerprint(key.sender);
    // Only the original local writer or the owner pinned during local unlock
    // can supply a sync key. Never send local data under a directory-chosen key.
    requireValid(issuer === this.id || issuer === this.#credentials.syncOwner, 403);
    const secret = await this.#unwrap(key, "key/" + epoch);
    requireValid(typeof secret === "string" && decode(secret).length === 32);
    if (epoch === this.#epoch) {
      requireValid(secret === this.#secret);
      return;
    }
    this.#key = await aes(secret);
    this.#epoch = epoch;
    this.#secret = secret;
  }

  attach(signal) {
    return this.#request("/v2/attach", {}, signal);
  }

  retireManagement(signal) {
    return this.#request("contactonly", {}, signal);
  }

  isContactOnly(id) {
    return this.#directory?.contactOnly?.includes(id) === true;
  }

  async status(signal, { version, wait, sessionManage, summary, overview } = {}) {
    // Polls ask every few seconds, and every sidebar edit asks too. Connect repeats the list only after a change.
    // Read it in full now and then, because the last activity of a device, kept to the hour, is no change.
    const known = !overview && !summary && Date.now() - this.#listed?.at < 30 * 60_000 ? this.#listed.list : null;
    const result = await this.#request("status", { sync: 2, version, wait, sessionManage, summary, contactOnly: 1, browserSessions: 1, overview: (overview || this.#overview || !!this.#vault) || undefined, directory: known?.directory }, signal);
    if (!result) return null;
    if (result.unchanged) {
      requireValid(known && result.directory === known.directory);
      Object.assign(result, structuredClone(known));
    } else if (result.directory) {
      // Callers may change what they receive.
      const { directory, devices, routes, contactOnly, people } = result;
      this.#listed = { at: Date.now(), list: structuredClone({ directory, devices, routes, contactOnly, people }) };
    }
    requireValid(result.fleet === 1 && result.wire === 2 && result.instance && !result.webSessions, 426);
    const { instance, salt, sync } = result;
    if (instance !== undefined || this.#credentials.instance) {
      requireValid(typeof instance === "string" && !!instance && typeof salt === "string" && serverOrigin(salt) === salt);
      if (this.#credentials.instance) {
        requireValid(instance === this.#credentials.instance && salt === this.#credentials.salt, 409);
      }
      Object.assign(this.#credentials, { instance, salt, pinnedOrigin: this.origin });
    }
    requireValid(!sync || [1, 2].includes(sync.format), 426);
    requireValid(this.#credentials.format !== 2 || sync?.format === 2, 426);
    if (result.status !== "connected") {
      requireValid(["sign-in", "first", "pending"].includes(result.status));
      this.#directory = result;
      return result;
    }
    requireValid(new Set(result.devices.map(d => d.id)).size === result.devices.length);
    requireValid(result.contactOnly === undefined || Array.isArray(result.contactOnly) && result.contactOnly.every(validId));
    for (const device of result.devices) {
      requireValid(device.id === await fingerprint(device.publicKey) && !device.web && !device.webOrigin);
      const vault = this.#vault;
      const meta = vault?.devices?.[device.id];
      const hostPin = (vault ?? this.#fleet)?.hosts.find(h => h.id === device.id);
      device.name = meta?.name ?? hostPin?.name ?? device.id.slice(0, 12);
      if (vault ?? this.#fleet) {
        const kind = meta?.kind ?? (hostPin ? inferHostKind(hostPin.services)
          : (device.operator ? inferHostKind(device.services) : undefined));
        if (kind) device.kind = kind;
        else delete device.kind;
      } else {
        delete device.kind;
      }
      device.phrase = phrase(device.id);
    }
    const here = result.devices.find(d => d.id === this.id && !d.pending);
    if (here?.blocked) throw this.#revoked();
    requireValid(here && !here.blocked && here.publicKey === this.#credentials.publicKey && here.sidebar === !!result.key && here.manager === result.manager);
    if (this.#credentials.mobile || this.#credentials.web) requireValid(!here.manager && !here.sidebar && !here.operator &&
      (this.#credentials.web && !this.#credentials.owner || here.approvedBy === this.#credentials.owner), 403);
    if (result.key) await this.#unlock(result);
    this.#directory = result;
    return { ...result, sidebar: here.sidebar };
  }

  // Pairing IDs come from the operator terminal or previously verified local
  // pins. Directory labels and the Clerk account are never trust anchors.
  #vaultContext() {
    const { instance, salt } = this.#credentials;
    requireValid(instance && salt, 409);
    return JSON.stringify(["nostreka/fleet/1", this.origin, instance, salt]);
  }

  // Keep the native host selection separate from the manager vault. Opening
  // this record offline cannot unlock Fleet, sync or issue remote grants.
  #localContext() {
    return JSON.stringify(["local-host/1", this.#vaultContext(), this.#credentials.owner, this.id]);
  }

  async sealLocalGrant(grant) {
    const fleet = this.#fleet;
    requireValid(fleet?.key && !fleet.web && !this.#credentials.mobile && fleet.salt, 403);
    return { id: grant.id, salt: encode(fleet.salt), box: await seal(fleet.key, this.#localContext(), grant) };
  }

  async openLocalGrant({ salt, box }, { passphrase, remembered }) {
    const credentials = this.#credentials;
    requireValid(credentials.sealed && !credentials.web && !credentials.mobile && validId(credentials.owner), 403);
    if (remembered) requireValid(remembered.owner === credentials.owner && remembered.recipient === this.id &&
      remembered.context === this.#vaultContext() && remembered.salt === salt && validId(remembered.key), 403);
    const bytes = decode(salt);
    const key = remembered ? await aes(remembered.key) : await vaultKey(phraseText(passphrase, bytes), bytes);
    return open(key, this.#localContext(), box);
  }

  #directGrantsContext() {
    return JSON.stringify(["direct-grants/1", this.#vaultContext(), this.#credentials.owner, this.id]);
  }

  async sealDirectGrants(grants) {
    const fleet = this.#fleet;
    requireValid(fleet?.key && !fleet.web && !this.#credentials.mobile && fleet.salt, 403);
    return { salt: encode(fleet.salt), box: await seal(fleet.key, this.#directGrantsContext(), grants) };
  }

  async openDirectGrants({ salt, box }, { passphrase, remembered }) {
    const credentials = this.#credentials;
    requireValid(credentials.sealed && !credentials.web && !credentials.mobile && validId(credentials.owner), 403);
    if (remembered) requireValid(remembered.owner === credentials.owner && remembered.recipient === this.id &&
      remembered.context === this.#vaultContext() && remembered.salt === salt && validId(remembered.key), 403);
    const bytes = decode(salt);
    const key = remembered ? await aes(remembered.key) : await vaultKey(phraseText(passphrase, bytes), bytes);
    return open(key, this.#directGrantsContext(), box);
  }

  async createFleetVault(passphrase, hosts, devices = {}, kind = "own", { fresh = false } = {}) {
    const status = await this.status();
    requireValid(status.manager && !this.#credentials.sealed && this.#credentials.owner === this.id &&
      (fresh ? !hosts.length : hosts.length), 403);
    const pins = hosts.map(({ id, name, services, roles }) => {
      const row = status.devices.find(d => d.id === id && d.operator && !d.pending &&
        !d.blocked && d.approvedBy === this.id);
      requireValid(row && typeof name === "string" && name.trim() && name.length <= 60 &&
        services.length && services.every(s => ["host", "tet", "tools", "storage", "browser"].includes(s) && row.services.includes(s)), 403);
      if (roles !== undefined) {
        requireValid(roles && typeof roles === "object" && !Array.isArray(roles) &&
          typeof roles.home === "boolean" && typeof roles.agents === "boolean" &&
          (!roles.home || services.includes("tet")) && (!roles.agents || services.includes("tools")) &&
          (roles.peer === undefined || typeof roles.peer === "boolean" && services.includes("host")), 403);
        return { id, name: name.trim(), services, roles: {
          home: roles.home,
          ...(roles.peer !== undefined && { peer: roles.peer }),
          agents: roles.agents,
        } };
      }
      return { id, name: name.trim(), services };
    });
    requireValid(new Set(pins.map(h => h.id)).size === pins.length);
    requireValid(pins.filter(p => p.roles?.home === true).length <= 1, 409);
    // Browser enrollment needs the guarded policy transaction after setup.
    requireValid(pins.every(p => !p.services.includes("browser")), 409);
    const initial = normalizeFleetDevices(devices, pins);
    if (!fresh && !Object.hasOwn(initial, this.id) && typeof this.name === "string" && this.name.trim()) {
      initial[this.id] = { name: this.name.trim().slice(0, 60), kind: "browser" };
    }
    const salt = crypto.getRandomValues(new Uint8Array(32));
    if (kind === "words") salt.set(wordsMark);
    const [key, ownerKey] = await vaultKeys(passphrase, salt);
    this.#ownerKey = ownerKey;
    try {
      await this.#writeVault(key, salt, pins, initial);
    } finally {
      this.#ownerKey = undefined;
    }
    this.#credentials.owner = this.id;
    this.#credentials.sealed = true;
  }

  // Connect can replay an older vault, which would restore access the owner has
  // withdrawn.
  #vaultReader;
  get #nextVault() { return (this.#credentials.vaultRevision ?? 0) + 1; }
  #sealedVault(box) {
    this.#credentials.vaultRevision = this.#nextVault;
    const reader = this.#vaultReader;
    if (reader) {
      reader.#credentials.vaultRevision = this.#credentials.vaultRevision;
      if (reader.#overview && reader.id !== this.id) reader.#cacheVerified(box);
    }
  }

  // A computer that opens Fleet by itself reads only the names and hosts. A lost
  // one could rewrite that part, so the owner's part repeats them and each
  // computer gets a proof that only the owner can make.
  async #sealVault(key, salt, hosts, devices, ownerKey = this.#ownerKey) {
    const vaultRevision = this.#nextVault;
    const proof = await vaultDigest({ vaultRevision, hosts, devices });
    const proofs = {};
    for (const device of this.#directory.devices) {
      if (!device.operator && !device.session && !device.blocked) proofs[device.id] = await this.#wrap(device, "vault", proof);
    }
    const sealed = await seal(ownerKey, this.#vaultContext() + "/owner", {
      credentials: { ...this.#credentials, owner: this.id, vaultRevision }, hosts, devices,
    });
    const body = await encrypt(key, this.#vaultContext(), utf8.encode(JSON.stringify({
      owner: this.id, publicKey: this.#credentials.publicKey, vaultRevision, hosts, devices, proofs, sealed,
    })));
    const bytes = new Uint8Array(salt.length + body.length);
    bytes.set(salt);
    bytes.set(body, salt.length);
    const box = encode(bytes);
    requireValid(box.length <= 65536, 413);
    return box;
  }

  async #writeVault(key, salt, hosts, devices, previous, check) {
    const box = await this.#sealVault(key, salt, hosts, devices);
    check?.();
    await this.#request("vault", { box, previous, generation: this.#directory?.browser?.generation });
    requireValid((await this.#request("vault", {})).box === box, 409);
    this.#sealedVault(box);
    return fingerprint(box);
  }

  #fleet;
  #generation = 0;
  #authority;
  #expiry;
  get #vault() { return this.#fleet?.vault ?? (this.#fleet?.key ? this.#fleet : null); }
  get unlocked() { return !!this.#fleet; }
  get canManageFleet() { return !!this.#vault; }
  get canManageProviders() {
    return !!this.#fleet?.key && !this.#fleet.web && !this.#credentials.web && !this.#credentials.mobile;
  }

  // Only a typed passphrase opens the owner's credentials. They stay in memory
  // for a fixed half hour, which neither use nor automatic unlock extends.
  get authorized() { return this.#authority?.until > Date.now(); }
  get #manager() {
    requireValid(this.canManageFleet, 403);
    if (!this.authorized) {
      this.#authority = null;
      throw Object.assign(new Error("Enter the Fleet passphrase."), { status: 403, code: "passphrase" });
    }
    return this.#authority.manager;
  }

  #authorize(authority) {
    clearTimeout(this.#expiry);
    this.#authority = authority;
    if (!authority) return;
    authority.manager.#vaultReader = this;
    this.#expiry = setTimeout(() => { this.#authority = null; }, authority.until - Date.now());
    this.#expiry?.unref?.();
  }

  // The owner's own record of the sidebar is as old as the vault. Never let
  // Connect hand it something older than this computer has already read.
  #sidebarManager() {
    if (!this.#credentials.sealed) return this;
    const manager = this.#manager;
    const { revision = 0, epoch = 0, format } = this.#credentials;
    const pins = manager.#credentials;
    if (format) pins.format = format;
    if (revision > (pins.revision ?? 0)) pins.revision = revision;
    if (epoch > (pins.epoch ?? 0)) pins.epoch = epoch;
    return manager;
  }

  // `stun` is undefined when this Connect server has no STUN service.
  fleetStatus() {
    const status = this.#directory;
    if (this.canManageFleet && status?.updates)
      return { updates: status.updates, stun: status.stun ? true : status.stunOff ? false : undefined };
  }
  async setStun(enabled) {
    requireValid(this.canManageFleet, 403);
    await this.#manager.#request("stun", { enabled });
  }

  get fleetDevices() { return this.#vault?.devices ? structuredClone(this.#vault.devices) : null; }

  lock() {
    this.#generation++;
    this.#fleet = null;
    this.#replacement = null;
    this.#moves = undefined;
    this.#authorize(null);
    this.#overview = false;
    if (this.#directory?.devices) {
      for (const device of this.#directory.devices) {
        device.name = device.id.slice(0, 12);
        delete device.kind;
      }
    }
  }

  // Only an installed profile with a separate device key may use the owner
  // signature. A legacy manager still has that private key on disk.
  #noteFleetOwner(status) {
    const c = this.#credentials;
    if (!c.sealed || c.web || c.mobile || !c.owner || c.owner === this.id) return;
    const row = status?.devices?.find(d => d.id === c.owner);
    if (row) c.separateOwner = row.vaulted === true && !!row.manager && !row.blocked;
    else if (status?.ownerVaulted === true && status.devices.some(d => d.id === this.id && d.approvedBy === c.owner)) {
      c.separateOwner = true;
    }
  }

  #cacheVerified(box) {
    this.#credentials.offlineVault = box;
    delete this.#credentials.pendingVault;
  }

  // With the profile locked the revision is encrypted. Keep the last
  // verified copy until the new one can be authenticated with the phrase.
  async cacheFleet(status, signal) {
    const c = this.#credentials;
    this.#noteFleetOwner(status);
    if (!c.separateOwner || !validId(status.vaultHash) || c.web || c.mobile || !c.sealed || this.id === c.owner) return;
    const known = c.pendingVault ?? c.offlineVault;
    if (known && await fingerprint(known) === status.vaultHash) return;
    const { box } = await this.#request("vault", {}, signal);
    requireValid(typeof box === "string" && box.length <= 65536 && decode(box).length > 60 &&
      encode(decode(box)) === box && await fingerprint(box) === status.vaultHash, 409);
    if (known !== (c.pendingVault ?? c.offlineVault)) return;
    if (box === c.offlineVault) delete c.pendingVault;
    else c.pendingVault = box;
    return encode(decode(box).slice(0, 32));
  }

  get offlinePhraseKind() {
    const c = this.#credentials;
    const copy = c.pendingVault ?? c.offlineVault;
    if (c.separateOwner && copy && c.sealed && !c.web && !c.mobile && c.owner !== this.id) {
      return phraseKind(decode(copy).slice(0, 32));
    }
  }

  // Never reuse automatic unlock or the 30-minute management window.
  async openOfflineFleet(passphrase) {
    requireValid(this.offlinePhraseKind && typeof passphrase === "string" && passphrase, 403);
    const c = this.#credentials;
    const { owner, instance } = c;
    const offlineVault = c.pendingVault ?? c.offlineVault;
    const bytes = decode(offlineVault), context = this.#vaultContext();
    const [key, ownerKey] = await vaultKeys(passphrase, bytes.slice(0, 32));
    const wrong = () => requireValid(false, 403);
    const { sealed } = await open(key, context, bytes.subarray(32)).catch(wrong);
    const value = await open(ownerKey, context + "/owner", sealed).catch(wrong);
    const { credentials, hosts } = value;
    const devices = normalizeFleetDevices(value.devices, hosts, { allowUnknownKind: true });
    const { publicKey, privateKey } = credentials;
    requireValid(credentials.owner === owner && await fingerprint(publicKey) === owner &&
      credentials.instance === instance && credentials.origin === this.origin && Number.isSafeInteger(credentials.vaultRevision) &&
      offlineVault === (c.pendingVault ?? c.offlineVault), 409);
    if (credentials.vaultRevision < (c.vaultRevision ?? 0)) {
      // Only a successfully decrypted older revision proves a rollback.
      // A wrong phrase may mean the owner changed it, so never fall back then.
      if (c.pendingVault && c.offlineVault) {
        delete c.pendingVault;
        return this.openOfflineFleet(passphrase);
      }
      throw Object.assign(new Error("Connect returned an older Fleet."), { status: 409, code: "stale-fleet" });
    }
    c.vaultRevision = credentials.vaultRevision;
    this.#cacheVerified(offlineVault);
    const targets = new Set([...Object.keys(devices), ...hosts.map(h => h.id)]);
    const sign = async target => {
      requireValid(this.offlinePhraseKind && (c.pendingVault ?? c.offlineVault) === offlineVault &&
        validId(target) && target !== owner && target !== this.id && targets.has(target), 403);
      const signer = await crypto.subtle.importKey("pkcs8", decode(privateKey),
        { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
      const payload = utf8.encode(JSON.stringify(["nostreka/owner-block/1", instance, owner, target]));
      const signature = encode(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, payload));
      return { instance, owner, target, publicKey, signature };
    };
    return { hosts, devices, sign };
  }

  async forwardBlock(block, signal) {
    requireValid(block.owner === this.#credentials.owner && block.instance === this.#credentials.instance, 403);
    await this.#request("owner-block", block, signal);
  }

  get fleetSalt() { return this.#vault && encode(this.#vault.salt); }

  async phraseKind(signal, observe, fleet) {
    const salt = decode((await this.#request("vault", fleet ? { fleet } : {}, signal)).box).slice(0, 32);
    if (!fleet) observe?.(encode(salt));
    return phraseKind(salt);
  }

  async #decodeVault(box, passphrase, { remembered, remember, keys, exportPhoneKey = false } = {}) {
    requireValid(!this.#credentials.mobile || !remembered, 403);
    requireValid(!exportPhoneKey || this.#credentials.mobile === true, 403);
    requireValid(typeof box === "string" && box.length <= 65536, 403);
    const bytes = decode(box);
    requireValid(bytes.length > 60 && encode(bytes) === box, 403);
    const context = this.#vaultContext();
    let salt = bytes.slice(0, 32);
    if (remembered) {
      requireValid(this.#credentials.sealed && validId(remembered.owner) && remembered.owner === this.#credentials.owner &&
        remembered.recipient === this.id && remembered.context === context &&
        validId(remembered.key), 403);
      if (remembered.salt !== encode(salt)) {
        throw Object.assign(new Error("Fleet passphrase changed."), { status: 403, code: "passphrase-changed" });
      }
    }
    if (remembered) keys = [await aes(remembered.key)];
    let [key, ownerKey] = keys ?? await vaultKeys(passphrase, salt, !!remember || exportPhoneKey, exportPhoneKey);
    const wrong = () => {
      if (this.#vault && this.fleetSalt !== encode(salt)) {
        throw Object.assign(new Error("Fleet passphrase changed."), { status: 403, code: "passphrase-changed" });
      }
      requireValid(false, 403);
    };
    let value = await open(key, context, bytes.subarray(32)).catch(wrong);
    // One key used to open everything, so a saved one may not open such a vault.
    const legacy = !value.sealed;
    requireValid(!keys || !legacy, 403);
    const proof = value.proofs?.[this.id];
    if (!ownerKey) {
      requireValid(await fingerprint(value.publicKey) === value.owner && await vaultDigest(value) ===
        await this.#unwrap({ sender: value.publicKey, box: proof }, "vault").catch(wrong), 403);
    }
    let manager;
    if (ownerKey) {
      if (!legacy) value = await open(ownerKey, context + "/owner", value.sealed).catch(wrong);
      manager = await Connect.restore(value.credentials, { checkSidebar: this.#checkSidebar });
      requireValid(manager.#vaultContext() === context && manager.#credentials.owner === manager.id, 403);
    }
    const owner = manager?.id ?? value.owner;
    requireValid(validId(owner) && (!this.#credentials.owner || this.#credentials.owner === owner), 403);
    const { vaultRevision = 0 } = value.credentials ?? value;
    requireValid(Number.isSafeInteger(vaultRevision) && vaultRevision >= 0, 403);
    if (vaultRevision < (this.#credentials.vaultRevision ?? 0)) {
      throw Object.assign(new Error("Connect returned an older Fleet."), { status: 409, code: "stale-fleet" });
    }
    return { value, owner, manager, vaultRevision, legacy, proof, key, ownerKey, salt };
  }

  async #openVault(passphrase, signal, options = {}) {
    const { box } = await this.#request("vault", {}, signal);
    let { value, owner, manager, vaultRevision, legacy, proof, key, ownerKey, salt } =
      await this.#decodeVault(box, passphrase, options);
    this.#credentials.vaultRevision = vaultRevision;
    if (this.#overview && !legacy && this.id !== owner) this.#cacheVerified(box);
    const status = await (manager ?? this).status(signal);
    const previous = await fingerprint(box);
    signal?.throwIfAborted();
    requireValid(status.status === "connected" && (!manager || status.manager), 403);
    if (!manager) {
      const device = status.devices.find(d => d.id === this.id);
      requireValid(!device.operator && (this.id === owner ? device.manager : device.approvedBy === owner), 403);
    }
    if (legacy) {
      // A saved key for the old vault must not open the new one.
      salt = crypto.getRandomValues(new Uint8Array(32));
      [key, ownerKey] = await vaultKeys(passphrase, salt, !!options.remember);
      signal?.throwIfAborted();
    }
    if (manager) manager.#ownerKey = ownerKey;
    const devices = normalizeFleetDevices(value.devices, value.hosts, { allowUnknownKind: true });
    return { manager, owner, status, hosts: value.hosts, devices, key, salt, previous, legacy, proven: !!proof };
  }

  async unlockFleet(passphrase, signal, { remembered, remember, localOperators, installed = false, system } = {}) {
    requireValid(!this.#credentials.mobile || (!remembered && !remember && !installed), 403);
    this.lock();
    this.#overview = installed;
    const generation = this.#generation;
    const until = Date.now() + ownerWindow;
    const opened = await this.#openVault(passphrase, signal, { remembered, remember });
    const { manager, owner, status, key, salt } = opened;
    const check = () => {
      signal?.throwIfAborted();
      requireValid(generation === this.#generation, 403);
    };
    if (manager) {
      manager.#vaultReader = this;
      if (localOperators && !this.#credentials.web && !this.#credentials.mobile) {
        // Discovery and metadata conflicts must never prevent access.
        await this.#recordComputer(opened, localOperators, check).catch(() => {});
      }
      if (installed && opened.legacy) await this.#rewriteVault(opened, opened.devices, check);
    }
    const { hosts, devices, previous } = opened;
    const secret = remember && new Uint8Array(await crypto.subtle.exportKey("raw", key));
    check();
    // Keep the unlock key out of credentials (which also go into the vault) and UI state.
    if (remember) {
      remember({ owner, recipient: this.id, context: this.#vaultContext(),
        salt: encode(salt), key: encode(secret) });
      secret.fill(0);
    }
    this.#credentials.owner = owner;
    this.#credentials.sealed = true;
    if (installed) this.#noteFleetOwner(status);
    // A pre-Fleet sidebar reader has no saved issuer pin. Trust the issuer
    // recovered from the vault, never the one named by the status response.
    if (status.devices.some(d => d.id === this.id && d.sidebar && !d.pending && !d.blocked)) {
      this.#credentials.syncOwner = owner;
    }
    this.#fleet = { owner, hosts, devices, key, salt, previous, installed, system, proven: opened.proven };
    if (manager) this.#authorize({ manager, until });
    return { owner, recipient: this.id,
      ...fleetHosts(structuredClone(hosts), status.devices),
      devices: structuredClone(devices),
      syncAvailable: status.sidebar && !!status.devices.find(d => d.id === this.id && d.pending) };
  }

  async #phoneKey(owner, salt, key, ownerKey) {
    const raw = async value => encode(await crypto.subtle.exportKey("raw", value));
    return { owner, recipient: this.id, context: this.#vaultContext(), salt: encode(salt),
      key: await raw(key), ownerKey: await raw(ownerKey) };
  }

  // The open Fleet stays the same.
  async exportPhoneKey(passphrase, signal) {
    requireValid(this.#credentials.mobile === true, 403);
    const { owner, salt, key, manager, legacy } = await this.#openVault(passphrase, signal, { exportPhoneKey: true });
    requireValid(manager && !legacy, 403);
    return this.#phoneKey(owner, salt, key, manager.#ownerKey);
  }

  // Only a phone keeps these keys, behind its biometrics. The vault always comes
  // from Connect, so a blocked phone cannot use them.
  async unlockFleetWithPhoneKey(phoneKey, signal) {
    requireValid(this.#credentials.mobile === true, 403);
    requireValid(phoneKey && typeof phoneKey === "object" && validId(phoneKey.owner) &&
      phoneKey.recipient === this.id && phoneKey.context === this.#vaultContext() &&
      validId(phoneKey.salt) && validId(phoneKey.key) && validId(phoneKey.ownerKey), 403);
    const { box } = await this.#request("vault", {}, signal);
    requireValid(typeof box === "string" && box.length <= 65536, 403);
    const bytes = decode(box);
    requireValid(bytes.length > 60 && encode(bytes) === box, 403);
    if (encode(bytes.slice(0, 32)) !== phoneKey.salt) {
      throw Object.assign(new Error("Fleet passphrase changed."), { status: 403, code: "passphrase-changed" });
    }
    const until = Date.now() + ownerWindow;
    const keys = [await aes(phoneKey.key, true), await aes(phoneKey.ownerKey)];
    const opened = await this.#openVault(undefined, signal, { keys });
    requireValid(opened.manager && opened.owner === phoneKey.owner, 403);
    const { manager, owner, hosts, devices, key, salt, previous } = opened;
    const vault = { owner, hosts, devices, key, salt, previous };
    // The scope this phone was given stays as it is.
    if (this.#fleet) this.#fleet.vault = vault;
    else this.#fleet = { ...vault, installed: false, vault };
    this.#authorize({ manager, until });
  }

  setPhoneKeyStatus({ enabled, biometry, salt }, signal) {
    return this.#request("phonekey", enabled ? { biometry, salt } : { enabled: false }, signal);
  }

  clearFleetBox(signal) {
    return this.#request("fleetbox", {}, signal);
  }

  createPhoneAddRequest({ web = false } = {}) {
    const nonce = encode(crypto.getRandomValues(new Uint8Array(16)));
    const name = this.name?.replace(/\s+/g, " ").trim().slice(0, 60) || (web ? "Web" : "Nostreka");
    const payload = [phoneAddPrefix, web ? "web" : "browser", this.id, nonce, this.origin, name].join("\n");
    return { nonce, payload };
  }

  async approveScannedDevice(request, signal) {
    const fleet = this.#fleet, vault = this.#vault, manager = this.#manager;
    requireValid(this.#credentials.mobile === true && this.authorized && fleet && vault, 403);
    requireValid(request && request.origin === this.origin && validId(request.id) &&
      (request.kind === "web" || request.kind === "browser") &&
      typeof request.nonce === "string" && /^[\w-]{16,43}$/.test(request.nonce), 403);
    const web = request.kind === "web";
    const desktop = !web;
    const status = await manager.status(signal, web ? { sessionManage: 1 } : {});
    const target = status.devices.find(d => d.id === request.id);
    requireValid(status.manager && target && target.pending && !target.operator && !target.blocked &&
      await fingerprint(target.publicKey) === request.id, 404);
    const { selected, pins } = this.#missing(status, target, { web, session: web, desktop });
    const check = () => {
      signal?.throwIfAborted();
      requireValid(this.#fleet === fleet && this.#manager === manager, 403);
    };
    check();
    const devices = {
      ...vault.devices,
      [target.id]: {
        name: request.name.trim().slice(0, 60),
        kind: "browser",
        ...(web ? { browserAccess: true } : { native: true }),
      },
    };
    const previous = await manager.#writeVault(vault.key, vault.salt, vault.hosts, devices, vault.previous, check);
    check();
    Object.assign(vault, { devices, previous });
    let handoffPayload;
    if (web) {
      const scope = vault.hosts.map(({ id, name }) => {
        const grants = pins.filter(s => s.host === id);
        const manage = grants.find(s => s.sessionGrant)?.sessionGrant;
        return { id, name, services: grants.filter(s => !s.sessionGrant).map(s => s.service), ...(manage && { manage }) };
      }).filter(h => h.services.length || h.manage);
      handoffPayload = { owner: vault.owner, hosts: scope };
    } else {
      const rawKey = new Uint8Array(await crypto.subtle.exportKey("raw", vault.key));
      handoffPayload = { owner: vault.owner, salt: encode(vault.salt), key: encode(rawKey) };
      rawKey.fill(0);
    }
    const fleetBox = await manager.#wrap(target, "fleet/1/phone-add/" + request.nonce, handoffPayload);
    check();
    await manager.#approve(
      { ...target, name: request.name },
      { services: selected, sidebar: false, session: web, fleetBox, actorId: this.id },
      check,
    );
    // Without this route the device still works. The next reconciliation adds it.
    await this.#browserPolicy(vault, vault.hosts, vault.devices, null, target.id).catch(() => {});
    return { id: target.id, name: request.name, kind: request.kind };
  }

  async acceptPhoneApproval(status, nonce, { web = false, installed = false, localOperators, remember, system } = {}, signal) {
    requireValid(status?.status === "connected" && status.fleetBox?.box && status.fleetBox?.sender &&
      typeof nonce === "string" && /^[\w-]{16,43}$/.test(nonce), 403);
    const payload = await this.#unwrap(status.fleetBox, "fleet/1/phone-add/" + nonce);
    requireValid(payload && typeof payload === "object" && validId(payload.owner), 403);
    requireValid(await fingerprint(status.fleetBox.sender) === payload.owner, 403);
    const self = status.devices?.find(d => d.id === this.id);
    requireValid(self && !self.operator && !self.blocked && self.approvedBy === payload.owner, 403);
    if (web) {
      const hosts = payload.hosts;
      requireValid(Array.isArray(hosts) && hosts.every(h => validId(h?.id) && Array.isArray(h.services) &&
        (h.manage === undefined || validId(h.manage)) && (h.services.length || h.manage) &&
        h.services.every(s => ["host", "tet", "storage"].includes(s))), 403);
      this.#credentials.owner = payload.owner;
      this.#credentials.sealed = true;
      this.#credentials.web = true;
      this.#fleet = { owner: payload.owner, hosts, web: true, edits: new Map() };
      await this.clearFleetBox(signal).catch(() => {});
      return { owner: payload.owner, recipient: this.id, hosts: structuredClone(hosts) };
    }
    requireValid(installed && validId(payload.salt) && validId(payload.key), 403);
    this.#credentials.owner = payload.owner;
    this.#credentials.sealed = true;
    const saved = {
      owner: payload.owner,
      recipient: this.id,
      context: this.#vaultContext(),
      salt: payload.salt,
      key: payload.key,
    };
    const result = await this.unlockFleet(undefined, signal, {
      remembered: saved,
      localOperators,
      installed: true,
      system,
    });
    if (remember) remember(saved);
    // The code opens Fleet once. Until that worked, another try needs the envelope.
    await this.clearFleetBox(signal).catch(() => {});
    return result;
  }

  // Changing access later asks for the passphrase again. The open Fleet stays
  // the same, so the choice the person was making is still there.
  async confirmFleet(passphrase, signal, { remember } = {}) {
    const fleet = this.#fleet, vault = this.#vault;
    requireValid(this.canManageFleet && (!remember || !this.#credentials.mobile && !this.#credentials.web), 403);
    const until = Date.now() + ownerWindow;
    const { manager, owner, status, hosts, devices, key, salt, previous, legacy } =
      await this.#openVault(passphrase, signal, { remember: !!remember });
    requireValid(fleet === this.#fleet && !legacy, 409);
    const secret = remember && new Uint8Array(await crypto.subtle.exportKey("raw", key));
    if (remember) {
      remember({ owner, recipient: this.id, context: this.#vaultContext(),
        salt: encode(salt), key: encode(secret) });
      secret.fill(0);
    }
    // The person chose a change on what this computer showed. If another one has
    // since renamed or changed that, they need to see it first. New entries are fine.
    // A system is no choice, so its first record is no change either.
    const same = (a, b) => JSON.stringify({ ...a, system: undefined }) === JSON.stringify({ ...b, system: undefined });
    const shown = normalizeFleetDevices(vault.devices, vault.hosts, { allowUnknownKind: true });
    const changed = vault.hosts.some(h => !same(h, hosts.find(n => n.id === h.id))) ||
      Object.keys(shown).some(id => !same(shown[id], devices[id]));
    // The passphrase may have changed on another computer. The old key would
    // then seal a vault that no passphrase opens.
    this.#replacement = null;
    Object.assign(vault, { hosts, devices, key, salt, previous });
    this.#authorize({ manager, until });
    await this.#recordSystem().catch(() => {});
    if (fleet.installed && !this.#credentials.web && !this.#credentials.mobile) {
      await this.#renewAccess(status, () => requireValid(this.#fleet === fleet, 403)).catch(() => {});
    }
    return { changed, ...this.#fleetView(status) };
  }

  // Connect never learns the system. Automatic unlock can't write to the vault,
  // so an installed browser records its own when the passphrase was typed.
  async #recordSystem() {
    const fleet = this.#fleet, { system } = fleet, own = fleet.devices[this.id];
    if (!system || !own || own.system === system) return;
    const devices = { ...fleet.devices, [this.id]: { ...own, system } };
    if (await this.#browserPolicy(fleet, fleet.hosts, devices)) return;
    await this.#rewriteVault(fleet, devices, () => requireValid(this.#fleet === fleet, 403));
  }

  // Keep only the outer key while waiting for a lost reply. The owner key
  // must never outlive the authorization that allowed the change.
  #replacement;

  async changeFleetPassphrase(next, repeated, kind, signal, { pending, remember } = {}) {
    const fleet = this.#fleet, vault = this.#vault, manager = this.#manager;
    const isMobile = this.#credentials.mobile === true;
    requireValid((fleet?.installed && !this.#credentials.web && !isMobile) || (isMobile && !!manager && !!vault), 403);
    requireValid(kind === "own" || kind === "words" && phraseWords(next).length === 6);
    const { previous, hosts, devices } = vault;
    const salt = crypto.getRandomValues(new Uint8Array(32));
    if (kind === "words") salt.set(wordsMark);
    const [key, ownerKey] = await vaultKeys(next, salt);
    const box = await manager.#sealVault(key, salt, hosts, devices, ownerKey);
    // Exercise both layers and restore the owner exactly as a fresh client
    // would, using only what the person typed from their saved copy.
    requireValid(phraseText(next, salt) === phraseText(repeated, salt), 403);
    const opened = await this.#decodeVault(box, repeated, {
      remember: !!remember,
      exportPhoneKey: isMobile,
    });
    requireValid(opened.manager?.id === vault.owner && opened.vaultRevision === manager.#nextVault, 409);
    const change = { before: this.fleetSalt, after: encode(salt), previous };
    const replacement = { key: opened.key, salt, previous: await fingerprint(box), revision: opened.vaultRevision };
    signal?.throwIfAborted();
    // A phone saves its new key only once the change is certain, which may take another check.
    await pending?.(change, isMobile ? await this.#phoneKey(vault.owner, salt, opened.key, opened.ownerKey) : undefined);
    signal?.throwIfAborted();
    requireValid(this.#fleet === fleet && this.#manager === manager && previous === vault.previous, 409);
    this.#replacement = replacement;
    const generation = manager.#directory.browser?.generation;
    let rejected = false;
    try {
      await manager.#request("vault", {
        box,
        previous,
        generation,
        rekey: true,
        ...(isMobile && { actorId: this.id }),
      }, signal);
    } catch (error) {
      rejected = error.status >= 400 && error.status < 500 && error.status !== 408;
    }
    // A read racing a timed-out write may still see the original vault.
    // Ask for another check unless Connect explicitly rejected the write.
    const result = await this.checkFleetPassphraseChange(change, signal, remember, !rejected);
    if (result === "changed" && this.#authority?.manager === manager) {
      manager.#ownerKey = opened.ownerKey;
      manager.#credentials.vaultRevision = opened.vaultRevision;
    }
    return result;
  }

  async checkFleetPassphraseChange(change, signal, remember, mayBeInFlight = false) {
    const fleet = this.#fleet, replacement = this.#replacement;
    let box, salt;
    try {
      ({ box } = await this.#request("vault", {}, signal));
      requireValid(typeof box === "string" && box.length <= 65536);
      const bytes = decode(box);
      requireValid(bytes.length > 60 && encode(bytes) === box);
      salt = encode(bytes.slice(0, 32));
    } catch {
      this.#authorize(null);
      return "unsure";
    }
    const current = await fingerprint(box);
    if (mayBeInFlight && current === change.previous) {
      this.#authorize(null);
      return "unsure";
    }
    this.#replacement = null;
    if (salt === change.before) return "unchanged";
    if (salt !== change.after) {
      this.#authorize(null);
      throw Object.assign(new Error("Fleet passphrase changed."), { status: 409, code: "passphrase-changed" });
    }
    // After a restart there is no key in memory. The next unlock will
    // remember it and reseal this computer's offline access.
    if (fleet && replacement && encode(replacement.salt) === salt) {
      const { key, previous, revision } = replacement;
      const secret = remember && new Uint8Array(await crypto.subtle.exportKey("raw", key));
      if (signal?.aborted || fleet !== this.#fleet) {
        secret?.fill(0);
        return "changed";
      }
      if (previous !== current) this.#authorize(null);
      else if (this.#overview && this.id !== fleet.owner) this.#cacheVerified(box);
      Object.assign(this.#vault, { key, salt: replacement.salt, previous });
      this.#credentials.vaultRevision = revision;
      if (secret) {
        remember({ owner: fleet.owner, recipient: this.id, context: this.#vaultContext(), salt, key: encode(secret) });
        secret.fill(0);
      }
    }
    return "changed";
  }

  // Another computer can change Fleet while this one is open.
  async refreshFleet(signal) {
    const fleet = this.#fleet, vault = this.#vault;
    requireValid(this.canManageFleet, 403);
    const before = vault.previous;
    const authority = this.authorized && this.#authority;
    const keys = authority ? [vault.key, authority.manager.#ownerKey] : [vault.key];
    const { manager, status, hosts, devices, previous } = await this.#openVault(undefined, signal, { keys });
    requireValid(fleet === this.#fleet, 403);
    // Avoid overwriting a newer vault write that finished while this refresh was in flight.
    if (vault.previous === before) {
      if (authority) this.#authorize({ manager, until: authority.until });
      Object.assign(vault, { hosts, devices, previous });
    }
    const view = this.#fleetView(status);
    // Connect lists a web or mobile session only itself. The owner key, open for
    // 30 minutes after the passphrase, reads everyone.
    if (manager) view.roster = status.devices.map(d => ({ ...d, name: devices[d.id]?.name ?? d.name,
      kind: devices[d.id]?.kind ?? d.kind }));
    return view;
  }

  #fleetView(status) {
    const { hosts, devices } = this.#vault;
    return { ...fleetHosts(structuredClone(hosts), status.devices), devices: structuredClone(devices),
      roles: this.#roleState(status).roles };
  }

  fleetView(status = this.#directory) {
    requireValid(this.canManageFleet && status?.devices, 403);
    return this.#fleetView(status);
  }

  async #rewriteVault(fleet, devices, check) {
    const { manager = this.#manager, hosts, key, salt, previous } = fleet;
    fleet.previous = await manager.#writeVault(key, salt, hosts, devices, previous, check);
    fleet.devices = devices;
    fleet.legacy = false;
  }

  async #recordComputer(fleet, localOperators, check) {
    const ids = await localOperators();
    if (!ids) return;
    const { manager, status, hosts } = fleet;
    const devices = { ...fleet.devices };
    let changed = false;
    for (const { id } of hosts) {
      const meta = devices[id];
      if (ids.includes(id)) {
        if (meta.computer === this.id || !status.devices.some(d => d.id === id && d.operator &&
            !d.pending && !d.blocked && d.approvedBy === manager.id)) continue;
        devices[id] = { ...meta, computer: this.id };
      } else if (meta.computer === this.id) {
        devices[id] = { ...meta };
        delete devices[id].computer;
      } else continue;
      changed = true;
    }
    if (changed) await this.#rewriteVault(fleet, devices, check);
  }

  // The owner's key of a new or restored Fleet stays only in its vault. This
  // device goes on under a key of its own, which `save` stores.
  async #enter(manager, passphrase, { session, installed, remember, system, save }, signal) {
    const next = await Connect.begin(this.origin, this.name, signal, { checkSidebar: this.#checkSidebar });
    signal?.throwIfAborted();
    await manager.#request("adopt", { id: next.id, routes: [], ...(session && { session: true }) }, signal);
    await next.unlockFleet(passphrase, signal, { installed, remember, system });
    await next.allowFleet({ recipient: next.id, web: session === "web", mobile: session === "mobile" });
    await save?.(next);
    return next;
  }

  // This pending device has signed in to an account that already has a Fleet.
  // Nothing reaches the computers of the old one.
  async startNewFleet(passphrase, kind, options = {}, signal) {
    requireValid(kind === "own" || kind === "words" && phraseWords(passphrase).length === 6);
    let status = await this.status(signal);
    requireValid(status.newFleet === 1, 426);
    if (status.status === "pending") {
      await this.#request("start", { fresh: true }, signal);
      this.#credentials.owner = this.id;
      status = await this.status(signal);
    }
    requireValid(status.manager && this.#credentials.owner === this.id, 403);
    if (!this.#credentials.sealed) await this.createFleetVault(passphrase, [], {}, kind, { fresh: true });
    return this.#enter(this, passphrase, options, signal);
  }

  // Resolves to the device that belongs to the restored Fleet: this one if it
  // never left, otherwise a new one.
  async restoreFleet(passphrase, id, options = {}, signal) {
    requireValid(validId(id), 403);
    const { box } = await this.#request("vault", { fleet: id }, signal);
    requireValid(typeof box === "string" && box.length <= 65536, 404);
    const bytes = decode(box), context = this.#vaultContext();
    const [key, ownerKey] = await vaultKeys(passphrase, bytes.slice(0, 32));
    const wrong = () => requireValid(false, 403);
    let value = await open(key, context, bytes.subarray(32)).catch(wrong);
    if (value.sealed) value = await open(ownerKey, context + "/owner", value.sealed).catch(wrong);
    const { publicKey, privateKey, owner } = value.credentials;
    const manager = await Connect.restore(value.credentials, { checkSidebar: this.#checkSidebar });
    const { instance } = this.#credentials;
    requireValid(manager.id === owner && manager.#vaultContext() === context, 403);
    const signer = await crypto.subtle.importKey("pkcs8", decode(privateKey),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const payload = utf8.encode(JSON.stringify(["nostreka/fleet-restore/1", instance, id, this.id]));
    const signature = encode(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, payload));
    signal?.throwIfAborted();
    await this.#request("restore", { fleet: id, publicKey, signature }, signal);
    if (this.#credentials.owner === owner) return this;
    return this.#enter(manager, passphrase, options, signal);
  }

  // Connect can answer as many times as it likes, so every answer counts as a
  // guess until the computer proves that it knows the code. After three of them
  // the code changes, and after nine a person has to ask for another one.
  #moves;
  async showMoveCode(passphrase, signal) {
    const fleet = this.#fleet, vault = this.#vault;
    requireValid(vault, 403);
    const until = Date.now() + ownerWindow;
    // A moved browser gets the outer key, as one added with a phone does.
    const { manager, owner, hosts, devices, key, previous, salt } = await this.#openVault(passphrase, signal, { remember: true });
    requireValid(this.#fleet === fleet && owner === vault.owner && encode(salt) === this.fleetSalt, 409);
    const access = { owner, salt: encode(salt), key: encode(await crypto.subtle.exportKey("raw", key)) };
    Object.assign(vault, { hosts, devices, previous });
    this.#authorize({ manager, until });
    this.#moves = { code: moveCode(), guesses: new Map(), spent: 0, access };
    return this.#moves.code;
  }

  nextMoveCode() {
    requireValid(this.#moves, 403);
    Object.assign(this.#moves, { code: moveCode(), spent: 0 });
    this.#moves.guesses.clear();
    return this.#moves.code;
  }

  hideMoveCode() { this.#moves = undefined; }

  #moveTranscript(id, request, answer) {
    const { instance, salt } = this.#credentials;
    return [instance, salt, id, request, answer];
  }

  async #answerMove({ id, request }, signal) {
    const moves = this.#moves, manager = this.#manager;
    let offer;
    try { offer = JSON.parse(request); } catch { return; }
    if (!validId(offer?.share) || !Array.isArray(offer.operators) || !offer.operators.length ||
        !offer.operators.every(validId) || offer.browser !== undefined && !validId(offer.browser)) return;
    if (moves.guesses.size >= 3) {
      moves.spent += moves.guesses.size;
      moves.guesses.clear();
      moves.code = moves.spent >= 9 ? null : moveCode();
    }
    if (!moves.code) return;
    const own = await moveShare(moves.code, this.#credentials.instance);
    const answer = { share: own.share, publicKey: manager.#credentials.publicKey };
    const keys = await moveKeys(own, offer.share, this.#moveTranscript(id, request, answer));
    // Count it before anyone can see it.
    moves.guesses.set(id, { keys, offer });
    await manager.#request("move", { op: "answer", id, answer: JSON.stringify({ ...answer, tag: keys.answer }) }, signal);
  }

  async #finishMove({ id, confirm }, { keys, offer }, signal) {
    const { tag, box } = JSON.parse(confirm);
    requireValid(sameText(tag, keys.confirm), 403);
    const fleet = this.#fleet, vault = this.#vault, manager = this.#manager;
    const check = () => requireValid(this.#fleet === fleet && this.#manager === manager, 403);
    const { hosts: moved, browser } = await open(keys.key, "confirm", box);
    requireValid(moved.length === offer.operators.length && moved.every(h => offer.operators.includes(h.id)) &&
      browser?.id === offer.browser, 403);
    if (browser) await manager.#request("adopt", { id: browser.id, routes: [] }, signal);
    await manager.status(signal);
    let hosts = vault.hosts.filter(h => !moved.some(m => m.id === h.id));
    const devices = { ...vault.devices };
    if (browser) {
      devices[browser.id] = { ...normalizeDeviceMeta({ name: browser.name, kind: "browser" }), native: true,
        ...(typeof browser.system === "string" && browser.system.length <= 20 && browser.system && { system: browser.system }) };
    }
    for (const { id: host, name, services, home } of moved) {
      const meta = normalizeDeviceMeta({ name, kind: inferHostKind(services) });
      requireValid(services.length && services.every(s => ["host", "tet", "tools", "storage", "browser"].includes(s)), 403);
      hosts = [...hosts, { id: host, name: meta.name, services,
        ...(services.includes("browser") && { placement: hosts.some(h => h.placement === "open") ? "existing-only" : "open" }),
        roles: { home: home !== false && services.includes("tet") && !hosts.some(h => h.roles?.home),
          ...(services.includes("host") && { peer: true }), agents: services.includes("tools") } }];
      devices[host] = { ...meta, ...(browser && { computer: browser.id }), ...(services.includes("host") && { browserAccess: true }) };
    }
    if (!await this.#browserPolicy(vault, hosts, devices)) {
      const previous = await manager.#writeVault(vault.key, vault.salt, hosts, devices, vault.previous, check);
      Object.assign(vault, { hosts, devices, previous });
    }
    check();
    const result = await seal(keys.key, "result", this.#moves.access);
    await manager.#request("move", { op: "finish", id, devices: moved.map(h => h.id), result }, signal);
    this.#moves?.guesses.delete(id);
    // Every route here can also be added by a later reconciliation.
    for (const { id: host } of moved) await this.grantComputers(host).catch(() => {});
    await this.reconcileFleetRoles().catch(() => {});
    if (fleet !== vault) await this.syncSessionRoutes(signal).catch(() => {});
    return moved.map(({ id: host, name }) => ({ id: host, name }));
  }

  // Call it every second or two while the code is on the screen.
  async checkMoves(signal) {
    const manager = this.#manager;
    const state = this.#moves;
    requireValid(state, 403);
    const { moves } = await manager.#request("move", { op: "list" }, signal);
    const moved = [];
    for (const entry of moves) {
      if (this.#moves !== state) break;
      const guess = this.#moves.guesses.get(entry.id);
      if (!guess && !entry.answered) await this.#answerMove(entry, signal).catch(error => { if (error.status !== 404 && error.status !== 409) throw error; });
      else if (guess && entry.confirm) {
        try {
          moved.push(...await this.#finishMove(entry, guess, signal));
        } catch (error) {
          signal?.throwIfAborted();
          if (error.code === "passphrase") throw error;
          await manager.#request("move", { op: "end", id: entry.id }, signal).catch(() => {});
        }
      }
    }
    if (this.#moves === state && state.guesses.size >= 3 && !moves.some(m => state.guesses.has(m.id))) {
      state.spent += state.guesses.size;
      state.guesses.clear();
      state.code = state.spent >= 9 ? null : moveCode();
    }
    return { code: state.code, moved };
  }

  // This runs on the computer that moves, as its installed browser or as one of
  // its operators. `agree` makes every operator accept the new owner, and only
  // after the code has proved who that is.
  async moveComputer(code, { hosts, browser, agree }, signal) {
    requireValid(hosts.length && !this.#credentials.web && !this.#credentials.mobile, 403);
    const status = await this.status(signal);
    requireValid(status.newFleet === 1, 426);
    requireValid(status.replacement, 409);
    const digits = String(code).replace(/\s/g, "");
    requireValid(/^\d{6}$/.test(digits), 403);
    const own = await moveShare(digits, this.#credentials.instance);
    const request = JSON.stringify({ share: own.share, operators: hosts.map(h => h.id), browser: browser?.id });
    const { id } = await this.#request("move", { op: "open", request }, signal);
    const until = Date.now() + 60_000;
    const poll = async ready => {
      for (;;) {
        const state = await this.#request("move", { op: "get", id }, signal);
        if (ready(state)) return state;
        if (Date.now() > until) throw Object.assign(new Error("The new device did not answer."), { status: 408, code: "move-timeout" });
        await pause(1000, signal);
      }
    };
    try {
      const { tag, ...answer } = JSON.parse((await poll(s => s.answer)).answer);
      requireValid(typeof answer.publicKey === "string" && Object.keys(answer).length === 2, 403);
      const keys = await moveKeys(own, answer.share, this.#moveTranscript(id, request, answer));
      if (!sameText(tag, keys.answer)) throw Object.assign(new Error("Wrong code."), { status: 403, code: "wrong-code" });
      const owner = await fingerprint(answer.publicKey);
      await agree({ id, owner });
      const box = await seal(keys.key, "confirm", { hosts, browser });
      await this.#request("move", { op: "confirm", id, confirm: JSON.stringify({ tag: keys.confirm, box }) }, signal);
      const { result } = await poll(s => s.done);
      const access = await open(keys.key, "result", result);
      requireValid(access.owner === owner && validId(access.salt) && validId(access.key), 403);
      return access;
    } catch (error) {
      await this.#request("move", { op: "end", id }).catch(() => {});
      throw error;
    }
  }

  // Each operator speaks for itself. Connect moves only those that did.
  async agreeToMove({ id, owner }, signal) {
    requireValid(validId(id) && validId(owner), 403);
    await this.#request("move", { op: "agree", id, owner }, signal);
  }

  // The browser of a moved computer joins with the key it received there.
  async joinMovedFleet({ owner, salt, key }, { localOperators, remember, system } = {}, signal) {
    this.#credentials.owner = owner;
    this.#credentials.sealed = true;
    const saved = { owner, recipient: this.id, context: this.#vaultContext(), salt, key };
    const fleet = await this.unlockFleet(undefined, signal, { remembered: saved, localOperators, installed: true, system });
    remember?.(saved);
    return fleet;
  }

  // Reopen the vault for one Space only. Never install the manager in the active tab.
  async allowTabGuidance(passphrase, { tetRouteId, homeEnvironmentId, spaceId }, signal) {
    const fleet = this.#fleet;
    requireValid(fleet?.web && validId(tetRouteId), 403);
    const guidance = guidanceScope({ access: "edit", homeEnvironmentId, spaceId }, "edit");
    const routes = await this.routes(await this.status(signal));
    const tet = routes.find(r => r.id === tetRouteId && r.service === "tet");
    requireValid(tet?.mode === "control" && tet.expires === undefined && this.#fleet === fleet, 403);
    const { manager, status, hosts } = await this.#openVault(passphrase, signal);
    const target = status.devices.find(d => d.id === this.id);
    requireValid(manager.id === fleet.owner && hosts.some(h => h.id === tet.host && h.services.includes("tet")) &&
      target && !target.operator && !target.pending && !target.blocked && target.approvedBy === manager.id &&
      target.publicKey === this.#credentials.publicKey, 403);
    // Editing stays with this document even when all tabs share a contact.
    const editKey = await aes(random());
    const expires = Date.now() + 30 * 60_000;
    const route = await manager.#route(status.devices, target, {
      host: tet.host, service: "guidance", expires, guidance, tetRouteId, web: true, editKey,
    });
    requireValid(this.#fleet === fleet && expires > Date.now(), 403);
    await manager.#request("grant", { ...route, tetRouteId }, signal);
    requireValid(this.#fleet === fleet && expires > Date.now(), 403);
    fleet.edits.set(route.id, editKey);
    return route.id;
  }

  async inspectFleetHost(id) {
    const fleet = this.#fleet;
    requireValid(validId(id), 403);
    const status = await this.#manager.status();
    requireValid(fleet === this.#fleet && status.manager, 403);
    const device = status.devices.find(d => d.id === id);
    if (!device) return null;
    requireValid(device.operator && !device.blocked && (device.pending || device.approvedBy === fleet.owner) &&
      Array.isArray(device.services) && device.services.length && device.services.every(s => ["host", "tet", "tools", "storage", "browser"].includes(s)), 403);
    return { id, services: [...device.services], pending: device.pending };
  }

  // The caller supplies the ID from the private local broker or the entire
  // fingerprint from the other terminal. A directory label never selects it.
  async addFleetHost({ id, name, services, agents = true, peer = true, browser = true, exclude = [], local = false }) {
    const fleet = this.#fleet, vault = this.#vault, manager = this.#manager;
    requireValid(typeof name === "string" && name.trim() && name.length <= 60 &&
      !vault.hosts.some(h => h.id === id) && Array.isArray(services), 403);
    const pin = { id, name: name.trim(), services: [...services] };
    requireValid(typeof agents === "boolean" && typeof peer === "boolean" && typeof browser === "boolean");
    if (services.includes("browser")) {
      requireValid(services.length === 1 && this.canManageFleet, 403);
      pin.placement = vault.hosts.some(h => h.placement === "open") ? "existing-only" : "open";
    }
    pin.roles = { home: services.includes("tet") && !vault.hosts.some(h => h.services.includes("tet")),
      ...(services.includes("host") && { peer }),
      agents: services.includes("tools") && agents };
    const check = () => requireValid(this.#fleet === fleet, 403);
    const device = await this.inspectFleetHost(id);
    requireValid(device, 410);
    requireValid(JSON.stringify(device.services) === JSON.stringify(pin.services), 409);
    const { previous, key, salt } = vault;
    const hosts = [...vault.hosts, pin];
    const devices = { ...vault.devices, [pin.id]: { name: pin.name, kind: inferHostKind(pin.services),
      ...(local && { computer: this.id }), ...(services.includes("host") && { browserAccess: browser }) } };
    if (services.includes("browser")) {
      requireValid(Array.isArray(exclude) && exclude.every(peer =>
        vault.hosts.some(h => h.id === peer && h.services.includes("host"))), 403);
      for (const peer of exclude) devices[peer] = { ...devices[peer], browserAccess: false };
    }
    check();
    if (device.pending) {
      // Only an operator binding is created here. No route or sync key is issued.
      await manager.#request("approve", { id, trustOperator: true });
    }
    if (!await this.#browserPolicy(vault, hosts, devices)) {
      const next = await manager.#writeVault(key, salt, hosts, devices, previous, check);
      check();
      Object.assign(vault, { hosts, devices, previous: next });
    }
    return structuredClone(hosts);
  }

  // The owner's other computers open Fleet by themselves, so they cannot add
  // access to a new host on their own.
  async grantComputers(host) {
    const manager = this.#manager, fleet = this.#fleet, vault = this.#vault;
    const status = await manager.status();
    const isDesktop = !this.#credentials.web && !this.#credentials.mobile;
    for (const target of status.devices) {
      const ownDesktop = isDesktop && target.id === this.id;
      if ((!vault.devices[target.id]?.native && !ownDesktop) || target.vaulted || target.pending || target.blocked || target.operator ||
          target.session || (target.id !== vault.owner && target.approvedBy !== vault.owner)) continue;
      const desktop = vault.devices[target.id]?.native === true || (ownDesktop && fleet.installed === true);
      for (const service of this.#missing(status, target, { desktop }).selected) {
        if (service.host !== host) continue;
        const route = await manager.#route(status.devices, target, service);
        requireValid(this.#fleet === fleet, 403);
        await manager.#request("grant", route);
      }
    }
  }

  // The roster can exclude an unavailable pin, never add a host or a role.
  // Pending withdrawals still occupy the route until the host confirms them.
  // Older vaults with multiple Tet pins need the owner's choice of home.
  // A pin missing from the roster must not make the remaining home ambiguous.
  #missing(status, target, { web = false, session = web, desktop = false } = {}) {
    const { hosts, owner } = this.#vault ?? this.#fleet;
    const { hosts: listed, unlistedHosts } = fleetHosts(hosts, status.devices);
    const homes = unlistedHosts.some(h => h.roles?.home) ? [] :
      listed.filter(h => h.services.includes("tet") && (!h.roles || h.roles.home === true));
    const home = homes.find(h => h.roles?.home) ?? (homes.length === 1 ? homes[0] : null);
    const sessionManage = web && session && status.sessionManage === 1;
    const canManage = !target.temporary && (sessionManage || this.canManageFleet && !session && !target.session);
    const selected = [], manageable = [], pins = [];
    for (const { id: host, services } of hosts) {
      const operator = status.devices.find(d => d.id === host && d.operator && !d.pending && !d.blocked &&
        d.approvedBy === owner);
      if (!operator) continue;
      for (const service of ["host", "tet", "storage", "manage"]) {
        if (service === "tet" && host !== home?.id) continue;
        if (service === "manage" && (!canManage || status.contactOnly?.includes(host))) continue;
        if (!serves(services, service) || !serves(operator.services, service)) continue;
        if (service === "manage") manageable.push(host);
        const existing = status.routes.find(r => r.device === target.id && r.host === host && r.service === service);
        if (existing?.pending) continue;
        const spec = { host, service, web, allowTools: service === "tet", ...(service === "host" && desktop && { desktop: true }) };
        if (service === "manage" && sessionManage) spec.sessionGrant = existing?.id ?? random();
        pins.push(spec);
        if (!existing) selected.push(spec);
      }
    }
    return { selected, manageable, pins };
  }

  async setFleetDevice(id, entry) {
    const fleet = this.#fleet, vault = this.#vault, manager = this.#manager;
    requireValid(validId(id), 403);
    const meta = normalizeDeviceMeta(entry);
    const current = vault.devices?.[id];
    if (current?.computer) meta.computer = current.computer;
    if (current?.native) meta.native = true;
    if (current?.system) meta.system = current.system;
    if (current?.browserAccess !== undefined) meta.browserAccess = current.browserAccess;
    if ((entry.household ?? current?.household) === true) meta.household = true;
    if (meta.household && !current?.household && current?.browserAccess) meta.browserAccess = false;
    if (current && current.name === meta.name && current.kind === meta.kind && current.household === meta.household) {
      return {
        hosts: structuredClone(vault.hosts),
        devices: structuredClone(vault.devices),
      };
    }
    const check = () => requireValid(this.#fleet === fleet, 403);
    const { previous, key, salt } = vault;
    const hosts = vault.hosts.map(h => h.id === id ? { ...h, name: meta.name } : h);
    const devices = { ...vault.devices, [id]: meta };
    check();
    if (!await this.#browserPolicy(vault, hosts, devices)) {
      const next = await manager.#writeVault(key, salt, hosts, devices, previous, check);
      check();
      Object.assign(vault, { hosts, devices, previous: next });
    }
    if (fleet !== vault) {
      fleet.hosts = fleet.hosts.map(h => h.id === id ? { ...h, name: meta.name } : h);
    }
    return {
      hosts: structuredClone(hosts),
      devices: structuredClone(devices),
    };
  }

  async removeFleetDevice(id) {
    const fleet = this.#fleet, vault = this.#vault;
    if (!validId(id) || (!Object.hasOwn(vault?.devices ?? {}, id) && !vault?.hosts?.some(h => h.id === id))) return false;
    const manager = this.#manager;
    const check = () => requireValid(this.#fleet === fleet, 403);
    const { previous, key, salt } = vault;
    const hosts = vault.hosts.filter(h => h.id !== id);
    const devices = { ...vault.devices };
    delete devices[id];
    check();
    if (await this.#browserPolicy(vault, hosts, devices)) {
      if (fleet !== vault) fleet.hosts = fleet.hosts.filter(h => h.id !== id);
      return true;
    }
    const next = await manager.#writeVault(key, salt, hosts, devices, previous, check);
    check();
    Object.assign(vault, { hosts, devices, previous: next });
    if (fleet !== vault) fleet.hosts = fleet.hosts.filter(h => h.id !== id);
    return true;
  }

  // This method can only enroll this client's locally generated public key.
  // A directory entry, callback URL or substituted pending key is insufficient.
  async allowFleet({ recipient, sidebar = false, manage, edit, web = false, mobile = false, ...unknown }) {
    const scoped = web || mobile;
    const fleet = this.#fleet, manager = this.#manager;
    requireValid(recipient === this.id && !Object.keys(unknown).length &&
      typeof sidebar === "boolean" && typeof web === "boolean" && typeof mobile === "boolean" &&
      !(web && mobile) && (!this.#credentials.web || web) && (!this.#credentials.mobile || mobile) &&
      (!scoped || !sidebar && manage === undefined && edit === undefined && !this.#credentials.syncOwner &&
        !fleet.key.extractable), 403);
    const { hosts } = fleet;
    const status = await manager.status(undefined, web ? { sessionManage: 1 } : {});
    const target = status.devices.find(d => d.id === this.id);
    requireValid(status.manager && target && !target.operator && !target.blocked &&
      target.publicKey === this.#credentials.publicKey &&
      (target.pending || this.id === manager.id || target.approvedBy === manager.id) &&
      (scoped || !target.session) &&
      (!scoped || (target.pending || scoped && target.session === true) && !target.temporary &&
        !target.manager && !target.sidebar && manager.id !== this.id), 403);
    if (sidebar) requireValid(status.sidebar && !target.sidebar, 403);

    const desktop = !scoped && fleet.installed === true;
    const { selected, manageable, pins } = this.#missing(status, target, { web, session: scoped, desktop });
    requireValid(manage === undefined || manageable.includes(manage), 403);
    if (edit !== undefined) {
      requireValid(hosts.some(h => h.id === edit?.host && h.services.includes("tet")), 403);
      selected.push({ host: edit.host, service: "guidance", guidance: guidanceScope(edit, "edit") });
    }
    if (target.pending && !selected.length && !sidebar) {
      throw Object.assign(new Error("No computer to connect yet"), { code: "no-fleet-host" });
    }
    const check = () => requireValid(this.#fleet === fleet && this.#manager === manager, 403);
    check();
    // Record a session's private label before approval drops manager access.
    const name = this.name?.trim().slice(0, 60) || (mobile ? "Nostreka Mobile" : "Web");
    const known = fleet.devices[this.id];
    // Somebody entered the passphrase in this session. Browser access follows this mark, never Connect's
    // word that a device is a session. An owner's earlier choice stays.
    const kind = mobile ? "mobile" : "browser";
    if (scoped ? known?.browserAccess === undefined || known.kind !== kind : !known && this.name?.trim()) {
      const devices = { ...fleet.devices, [this.id]: { name, ...known, kind,
        ...(scoped && { browserAccess: known?.browserAccess ?? true }) } };
      const next = await manager.#writeVault(fleet.key, fleet.salt, hosts, devices, fleet.previous, check)
        .catch(error => { if (scoped) throw error; });
      check();
      if (next) {
        fleet.devices = devices;
        fleet.previous = next;
      }
    }
    if (sidebar) this.#sidebarManager();
    if (target.pending || sidebar) {
      await manager.#approve({ ...target, name }, { services: target.pending ? selected : [], sidebar, session: scoped }, check);
      if (sidebar) this.#credentials.syncOwner = manager.id;
    }
    if (!target.pending) {
      for (const service of selected) {
        const route = await manager.#route(status.devices, target, service);
        check();
        await manager.#request("grant", route);
      }
      if (desktop) await this.#attestDesktop(status, check, selected);
    }
    check();
    // Without this route the session still works. The next reconciliation adds it.
    if (scoped) await this.#browserPolicy(fleet, hosts, fleet.devices, null, target.id).catch(() => {});
    check();
    // Automatic unlock needs the owner's proof for this computer.
    if (!scoped && fleet.installed && (fleet.devices[this.id]?.native !== true || !fleet.proven)) {
      const devices = { ...fleet.devices, [this.id]: { name, kind: "browser", ...fleet.devices[this.id], native: true,
        ...(fleet.system && { system: fleet.system }) } };
      if (!await this.#browserPolicy(fleet, hosts, devices)) {
        const previous = await manager.#writeVault(fleet.key, fleet.salt, hosts, devices, fleet.previous, check);
        check();
        Object.assign(fleet, { devices, previous });
      }
      fleet.proven = true;
    }
    if (!scoped) await this.#recordSystem().catch(() => {});
    if (scoped) {
      const scope = hosts.map(({ id, name }) => {
        const grants = pins.filter(s => s.host === id);
        const manage = grants.find(s => s.sessionGrant)?.sessionGrant;
        return { id, name, services: grants.filter(s => !s.sessionGrant).map(s => s.service), ...(manage && { manage }) };
      }).filter(h => h.services.length || h.manage);
      if (mobile) this.#credentials.mobile = true;
      if (web) this.#credentials.web = true;
      const vault = { owner: manager.id, hosts: fleet.hosts, devices: fleet.devices, key: fleet.key, salt: fleet.salt, previous: fleet.previous };
      this.#fleet = { owner: manager.id, hosts: scope, web, edits: web ? new Map() : undefined, vault };
    }
    const result = await this.status(undefined, web ? { sessionManage: 1 } : {});
    if (scoped || desktop) await this.routes(result).then(routes => this.#settleNeeds(result, routes)).catch(() => {});
    return result;
  }

  // What this device lacks until somebody types the passphrase, for example after an update that changed how
  // computers grant access. Automatic unlock and saved sessions can't grant. Every client shows these reasons
  // and asks for the passphrase, and typing it for anything else settles them too. A new reason needs a line
  // here, its repair where access is granted and its words in the clients.
  #needs(status, routes, vault = this.#vault) {
    const fleet = this.#fleet, self = status.devices?.find(d => d.id === this.id);
    if (!fleet || !self || self.pending || self.blocked) return [];
    const session = !!fleet.web || this.#credentials.mobile === true;
    const needs = [];
    if (fleet.installed) {
      for (const r of routes) {
        if (r.service === "host" && r.side === "device" && r.desktop !== true &&
            fleet.hosts.some(h => h.id === r.host)) needs.push("tabs " + r.host);
      }
    }
    // A saved session knows only its own scope, so it looks for what its computers offer beyond that.
    const missing = vault
      ? this.#missing(status, self, { web: !!fleet.web, session, desktop: fleet.installed === true }).selected
      : fleet.hosts.flatMap(({ id: host }) => ["host", "storage"].map(service => ({ host, service })))
        .filter(({ host, service }) => status.devices.some(d => d.id === host && d.operator && !d.pending && !d.blocked &&
          d.approvedBy === fleet.owner && serves(d.services, service)) &&
          !status.routes?.some(r => r.device === this.id && r.host === host && r.service === service));
    for (const { host, service } of missing) needs.push(`access ${host} ${service}`);
    return needs;
  }

  phraseNeeds(status, routes) {
    const { settledNeeds = [] } = this.#credentials;
    return [...new Set(this.#needs(status, routes).filter(n => !settledNeeds.includes(n)).map(n => n.split(" ")[0]))];
  }

  // Whatever is still missing right after the passphrase, such as a role taken from this device or an older
  // Connect server, would not change by typing it again.
  #settleNeeds(status, routes) {
    const session = this.#fleet.vault || this.#fleet.web || this.#credentials.mobile === true;
    const needs = [...this.#needs(status, routes), ...(session ? this.#needs(status, routes, null) : [])];
    if (needs.length) this.#credentials.settledNeeds = [...new Set(needs)];
    else delete this.#credentials.settledNeeds;
  }

  async #renewAccess(status, check) {
    const manager = this.#manager, target = status.devices.find(d => d.id === this.id);
    const { selected } = this.#missing(status, target, { desktop: true });
    for (const service of selected) {
      const route = await manager.#route(status.devices, target, service);
      check();
      await manager.#request("grant", route);
    }
    await this.#attestDesktop(status, check, selected);
    const next = await this.status();
    const routes = await this.routes(next);
    check();
    this.#settleNeeds(next, routes);
  }

  // Replace host routes from before Connect attested installed browsers. Without that mark a computer keeps
  // its agents out of the tabs here. Automatic unlock can't grant, so this waits for a typed passphrase.
  // Connect swaps the route in one step.
  async #attestDesktop(status, check, selected = []) {
    const manager = this.#manager, { hosts } = this.#fleet;
    const target = status.devices.find(d => d.id === this.id);
    if (!status.routes.some(r => !r.pending && r.device === target.id && r.service === "host")) return;
    const own = await this.routes(await this.status());
    check();
    const attested = new Set(own.filter(r => r.service === "host" && r.side === "device" &&
      r.device === target.id && r.desktop === true).map(r => r.host));
    for (const prior of own) {
      if (prior.service !== "host" || prior.side !== "device" || prior.device !== target.id || prior.desktop === true) continue;
      if (!hosts.some(h => h.id === prior.host && serves(h.services, "host"))) continue;
      if (!status.devices.some(d => d.id === prior.host && !d.blocked && !d.pending && d.operator &&
          d.approvedBy === manager.id && serves(d.services, "host"))) continue;
      if (!attested.has(prior.host) && !selected.some(s => s.host === prior.host && s.service === "host")) {
        const route = await manager.#route(status.devices, target, { host: prior.host, service: "host", desktop: true });
        check();
        try {
          await manager.#request("grant", route);
        } catch (error) {
          // An older Connect server keeps the current route. It still works, so it must not stop the unlock.
          if (error.status !== 409) throw error;
          continue;
        }
        attested.add(prior.host);
      }
      check();
      await manager.revoke(prior.id).catch(error => { if (error.status !== 404) throw error; });
    }
  }

  // The first computer used to be the owner itself. It continues under a new
  // key, and the owner's own key stays only in the vault. The caller saves the
  // new key before `adopt`, whose answer may get lost.
  async successor(signal) {
    const { owner, sealed, vaultRevision, revision, epoch, format } = this.#credentials;
    requireValid(sealed && owner === this.id, 403);
    const next = await Connect.begin(this.origin, this.name, signal, { checkSidebar: this.#checkSidebar });
    Object.assign(next.#credentials, { owner, syncOwner: owner, sealed, vaultRevision, revision, epoch, format });
    return next;
  }

  async adopt(next, signal) {
    const fleet = this.#fleet, manager = this.#manager;
    requireValid(fleet.installed && fleet.owner === this.id, 403);
    const target = { id: next.id, publicKey: next.#credentials.publicKey };
    const status = await manager.status(signal);
    const routes = await Promise.all(this.#missing(status, target, { desktop: true }).selected
      .map(service => manager.#route(status.devices, target, service)));
    signal?.throwIfAborted();
    requireValid(this.#fleet === fleet, 403);
    this.#sidebarManager();
    await manager.#request("adopt", { id: next.id, routes });
  }

  moveFleet(next) {
    const { vaultRevision, revision, epoch, format } = this.#credentials;
    Object.assign(next.#credentials, { vaultRevision, revision, epoch, format });
    next.#fleet = this.#fleet && { ...this.#fleet, proven: false };
    next.#overview = this.#overview;
    next.#noteFleetOwner(next.#directory);
    if (this.authorized) next.#authorize(this.#authority);
    this.lock();
  }

  // Every step here can repeat after an interruption.
  async finishHandOver() {
    const fleet = this.#fleet, manager = this.#manager, { owner } = fleet;
    const check = () => requireValid(this.#fleet === fleet, 403);
    requireValid(fleet.installed && owner !== this.id, 403);
    const { devices: roster, sidebar } = await manager.status();
    if (sidebar && !roster.some(d => d.id === this.id && d.sidebar)) {
      await this.allowFleet({ recipient: this.id, sidebar: true });
    }
    const { [owner]: meta, ...devices } = fleet.devices;
    if (meta || Object.values(devices).some(d => d.computer === owner)) {
      devices[this.id] = { ...devices[this.id], ...meta, native: true };
      for (const [id, entry] of Object.entries(devices)) {
        if (entry.computer === owner) devices[id] = { ...entry, computer: this.id };
      }
      if (!await this.#browserPolicy(fleet, fleet.hosts, devices)) await this.#rewriteVault(fleet, devices, check);
    }
    const { routes } = await manager.status();
    for (const route of routes) {
      if (route.device !== owner || route.pending || route.service === "browser") continue;
      check();
      await manager.revoke(route.id);
    }
    return this.fleetDevices;
  }

  // Other computers accept a sidebar or a collection key only from the owner.
  async startSidebar(items) {
    if (!this.#credentials.sealed || this.#credentials.owner === this.id) return this.start(items);
    const manager = this.#sidebarManager();
    // Joining tabs someone already shares is a separate choice.
    requireValid(!(await manager.status()).sidebar, 409);
    await manager.start(items);
    return this.allowFleet({ recipient: this.id, sidebar: true });
  }

  async removeComputer(id, transform) {
    const here = this.#directory?.devices?.find(d => d.id === this.id);
    if (id === this.id && here && !here.sidebar) return this.remove(id);
    const manager = this.#sidebarManager();
    const { devices } = await manager.status();
    const victim = devices.find(d => d.id === id);
    requireValid(victim, 404);
    if (victim.sidebar && (this.#credentials.web || this.#credentials.mobile)) {
      throw Object.assign(new Error("This browser syncs tabs. Remove it in Nostreka on a computer, or block it here."), { status: 403, code: "sidebar-sync" });
    }
    await manager.remove(id, (...args) => transform?.(manager, ...args));
  }

  async editSidebar(action) {
    const manager = this.#sidebarManager();
    return manager.#changeAccess(async () => {
      const { devices } = await manager.status();
      const update = await manager.read(0);
      requireValid(update.revision >= (this.#credentials.revision ?? 0), 409);
      await action(manager, update, devices);
      await manager.write(update.revision, update.state);
      return { state: update.state, revision: update.revision + 1 };
    });
  }

  // Changing who can read re-encrypts what is already shared and adds nothing from
  // this profile, so a protected tab set here must not stop a withdrawal.
  async #changeAccess(action) {
    this.#changingAccess = true;
    try {
      return await action();
    } finally {
      this.#changingAccess = false;
    }
  }

  webProfile() {
    const fleet = this.#fleet;
    requireValid(fleet?.web && !this.#credentials.syncOwner, 403);
    return { credentials: this.credentials(), hosts: structuredClone(fleet.hosts) };
  }

  async approvedWebRoutes(status) {
    const routes = await this.routes(status);
    requireValid(this.#fleet?.web && routes.every(r => r.web) && this.#fleet.hosts.every(h =>
      (!h.manage || status.contactOnly?.includes(h.id) || routes.some(r => r.host === h.id && r.service === "manage" && r.id === h.manage)) &&
      h.services.every(s => routes.some(r => r.host === h.id && r.service === s))), 403);
    return routes;
  }

  // A remembered tab or phone holds only its own key and pins. Reopen the vault on a separate
  // client so a failed prompt cannot clear the current conversation or its drafts.
  confirmWeb(passphrase, signal) {
    return this.#confirmSession(passphrase, signal, "web");
  }

  confirmMobile(passphrase, signal) {
    return this.#confirmSession(passphrase, signal, "mobile");
  }

  async #confirmSession(passphrase, signal, kind) {
    const fleet = this.#fleet;
    const web = kind === "web";
    requireValid(web ? fleet?.web : this.#credentials.mobile === true && fleet && !fleet.web, 403);
    const next = await Connect.restore(this.credentials());
    const check = () => { signal?.throwIfAborted(); requireValid(this.#fleet === fleet, 403); };
    const cancel = () => next.lock();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await next.unlockFleet(passphrase, signal);
      check();
      const status = await next.allowFleet({ recipient: this.id, web, mobile: !web });
      const routes = web ? await next.approvedWebRoutes(status) : await next.routes(status);
      check();
      this.#credentials = next.#credentials;
      this.#directory = status;
      this.#fleet = { ...next.#fleet, ...(web && { edits: fleet.edits }) };
      this.#authorize(next.#authority);
      return routes;
    } finally {
      signal?.removeEventListener("abort", cancel);
      next.lock();
    }
  }

  async managementProof({ id, host }, challenge) {
    const fleet = this.#fleet, authority = this.#authority;
    const scoped = fleet?.web || this.#credentials.mobile === true && fleet && !fleet.web;
    requireValid(scoped && fleet.hosts.some(h => h.id === host && h.manage === id) &&
      typeof challenge === "string" && /^[\da-f-]{36}$/.test(challenge), 403);
    if (!this.authorized) throw Object.assign(new Error("Enter the Fleet passphrase."), { code: "passphrase" });
    const { manager, until } = authority;
    const operator = manager.#directory.devices.find(d => d.id === host);
    const proof = await manager.wrap(operator, `fleet/1/critical/${id}/${host}/${this.id}/manage/${challenge}`, { until });
    requireValid(fleet === this.#fleet && authority === this.#authority && this.authorized, 403);
    return proof;
  }

  mobileProfile() {
    const fleet = this.#fleet;
    requireValid(this.#credentials.mobile === true && fleet && !fleet.key && !fleet.web &&
      !this.#credentials.syncOwner, 403);
    return { credentials: this.credentials(), hosts: structuredClone(fleet.hosts) };
  }

  resumeWeb(hosts, signal) {
    return this.#resumeProfile(hosts, signal, "web");
  }

  resumeMobile(hosts, signal) {
    return this.#resumeProfile(hosts, signal, "mobile");
  }

  async #resumeProfile(hosts, signal, kind) {
    this.lock();
    const generation = this.#generation;
    const { owner, sealed, syncOwner, instance, mobile = false } = this.#credentials;
    const web = kind === "web";
    hosts = structuredClone(hosts);
    requireValid(mobile === (kind === "mobile") && sealed && !syncOwner && instance && validId(owner) && owner !== this.id &&
      Array.isArray(hosts) && hosts.every(h => validId(h?.id) && Array.isArray(h.services) &&
        (h.manage === undefined || web && validId(h.manage)) && (h.services.length || h.manage) &&
        h.services.every(s => ["host", "tet", "storage"].includes(s))), 403);
    const status = await this.status(signal, web ? { sessionManage: 1 } : {});
    const self = status.devices?.find(d => d.id === this.id);
    requireValid(generation === this.#generation && status.status === "connected" && self &&
      self.approvedBy === owner && !self.operator && !self.manager && !self.sidebar, 403);
    if (web) this.#credentials.web = true;
    this.#fleet = { owner, hosts, web, edits: web ? new Map() : undefined };
    return status;
  }

  // Refresh routes for an already-unlocked web or mobile session (e.g. after adding a host or changing Tet home).
  async syncSessionRoutes(signal) {
    const fleet = this.#fleet, vault = this.#vault, manager = this.#manager;
    const web = !!fleet?.web, mobile = this.#credentials.mobile === true;
    requireValid((web || mobile) && vault, 403);
    const check = () => { signal?.throwIfAborted(); requireValid(this.#fleet === fleet, 403); };
    const status = await manager.status(signal, web ? { sessionManage: 1 } : {});
    check();
    const target = status.devices.find(d => d.id === this.id);
    requireValid(status.manager && target && !target.operator && !target.blocked && target.session === true, 403);
    const { selected, pins } = this.#missing(status, target, { web, session: true });
    for (const service of selected) {
      const route = await manager.#route(status.devices, target, service);
      check();
      await manager.#request("grant", route, signal);
    }
    await this.#browserPolicy(vault, vault.hosts, vault.devices, null, target.id).catch(() => {});
    check();
    const scope = vault.hosts.map(({ id, name }) => {
      const grants = pins.filter(s => s.host === id);
      const manage = grants.find(s => s.sessionGrant)?.sessionGrant;
      return { id, name, services: grants.filter(s => !s.sessionGrant).map(s => s.service), ...(manage && { manage }) };
    }).filter(h => h.services.length || h.manage);
    fleet.hosts = scope;
    const nextStatus = await this.status(signal, web ? { sessionManage: 1 } : {});
    const routes = await (web ? this.approvedWebRoutes(nextStatus) : this.routes(nextStatus));
    this.#settleNeeds(nextStatus, routes);
    return routes;
  }

  // An installed manager reviews the legacy pins once. Directory routes can
  // suggest choices here, but only confirmed, encrypted pins authorize grants.
  async saveFleetRoles({ home, agents, host, enabled, reviewed, peer, reviewPeers }) {
    const fleet = this.#fleet, vault = this.#vault, manager = this.#manager;
    requireValid(this.canManageFleet, 403);
    const { key, salt, devices, previous } = vault;
    const status = await manager.status();
    const { hosts: listed, unlistedHosts } = fleetHosts(vault.hosts, status.devices);
    let hosts;
    if (listed.some(h => !h.roles)) {
      requireValid(reviewPeers === undefined && peer === undefined, 409);
      // Do not silently include a host that returned after the review was shown.
      if (reviewed) requireValid(reviewed.length === listed.length && listed.every(h => reviewed.includes(h.id)), 409);
      const homes = unlistedHosts.some(h => h.roles?.home) ? [] : listed.filter(h => h.services.includes("tet"));
      requireValid((home === null || homes.some(h => h.id === home)) &&
        Array.isArray(agents) && agents.every(id => listed.some(h => h.id === id && h.services.includes("tools"))));
      hosts = vault.hosts.map(h => listed.includes(h)
        ? { ...h, roles: { ...h.roles, home: h.id === home, agents: agents.includes(h.id) } } : h);
    } else if (home !== undefined) {
      requireValid(reviewPeers === undefined && peer === undefined && host === undefined && enabled === undefined && agents === undefined, 409);
      const eligible = liveHosts(listed, status.devices, manager.id).filter(h => h.services.includes("tet"));
      const targetDevice = status.devices.find(d => d.id === home);
      requireValid(eligible.some(h => h.id === home) && targetDevice?.online !== false, 409);
      if (status.people?.some(p => p.home !== home)) {
        throw Object.assign(new Error("Withdraw contacts with other people's Tets before moving Tet home."), { status: 409, code: "tet-contacts" });
      }
      hosts = vault.hosts.map(h => h.services.includes("tet")
        ? { ...h, roles: { ...h.roles, home: h.id === home } } : h);
    } else if (reviewPeers !== undefined || peer !== undefined) {
      requireValid(typeof enabled === "boolean" && status.peer === 1, 409);
      const selected = reviewPeers === undefined ? [peer] : reviewPeers;
      const eligible = liveHosts(listed, status.devices, manager.id).filter(h => h.services.includes("host"));
      requireValid(Array.isArray(selected) && selected.length && selected.every(id =>
        eligible.some(h => h.id === id && (!reviewPeers || h.roles.peer === undefined))), 409);
      if (reviewPeers) requireValid(eligible.every(h => h.roles.peer !== undefined || selected.includes(h.id)), 409);
      hosts = vault.hosts.map(h => selected.includes(h.id) ? { ...h, roles: { ...h.roles, peer: enabled } } : h);
    } else {
      requireValid(typeof enabled === "boolean" &&
        listed.some(h => h.id === host && h.services.includes("tools")), 409);
      hosts = vault.hosts.map(h => h.id === host ? { ...h, roles: { ...h.roles, agents: enabled } } : h);
    }
    const check = () => requireValid(this.#fleet === fleet, 403);
    const next = await manager.#writeVault(key, salt, hosts, devices, previous, check);
    check();
    Object.assign(vault, { hosts, previous: next });
    return fleetHosts(structuredClone(hosts), status.devices);
  }

  // A pin marks the selected installation. Access belongs to an approved
  // peer, independently of whether that peer may run jobs for Tet.
  async saveBrowserAccess({ primary, peer, enabled }) {
    const fleet = this.#fleet, vault = this.#vault;
    requireValid(this.#manager && this.canManageFleet &&
      (primary === undefined) !== (peer === undefined), 403);
    let { hosts, devices } = vault;
    if (primary !== undefined) {
      requireValid(hosts.some(h => h.id === primary && h.services.includes("browser")), 409);
      hosts = hosts.map(h => h.services.includes("browser")
        ? { ...h, placement: h.id === primary ? "open" : "existing-only" } : h);
    } else {
      requireValid(typeof enabled === "boolean" && (devices[peer]?.native === true || sessionKinds[devices[peer]?.kind] ||
        hosts.some(h => h.id === peer && h.services.includes("host"))), 403);
      devices = { ...devices, [peer]: { ...devices[peer], browserAccess: enabled } };
    }
    await this.#browserPolicy(vault, hosts, devices);
    return { hosts: structuredClone(hosts), devices: structuredClone(devices) };
  }

  // A session pairs with the vault open in it. That manager then adds only the
  // missing route of this session. Anything else waits for an installed one.
  async #browserPolicy(vault, hosts, devices, status = null, session = null) {
    const manager = this.#manager;
    const { previous, key, salt } = vault;
    const check = () => requireValid(this.#vault === vault && (session || this.canManageFleet), 409);
    const changed = hosts !== vault.hosts || devices !== vault.devices;
    const browsers = hosts.filter(h => h.services.includes("browser"));
    if (!browsers.length && !vault.hosts.some(h => h.services.includes("browser"))) return false;
    requireValid(this.canManageFleet || session, 403);
    status ??= await manager.status();
    check();
    const generation = status.browser?.generation;
    requireValid(status.manager && status.browser?.version === 1 && Number.isSafeInteger(generation), 426);
    requireValid(browsers.filter(h => h.placement === "open").length <= 1, 409);
    const active = status.routes.filter(r => !r.pending && r.service === "browser" && (!session || r.device === session));
    const withdraw = [], grants = [];
    const peers = status.devices.filter(d => !d.pending && !d.blocked && !d.temporary && !d.web &&
      (!d.session || status.browserSessions === 1 && !d.operator && !d.manager && !d.sidebar) &&
      (d.id === manager.id || d.approvedBy === manager.id));
    const executors = new Set(hosts.filter(h => h.services.includes("host")).map(h => h.id));
    for (const browser of browsers) {
      const host = peers.find(d => d.id === browser.id && d.operator && d.services.length === 1 &&
        d.services[0] === "browser");
      if (!host) continue;
      for (const target of peers) {
        if (session && target.id !== session) continue;
        const meta = devices[target.id];
        const previousRoute = active.find(r => r.host === host.id && r.device === target.id);
        // This session paired after the vault was opened here. Its own manager already decided.
        if (target.session && !meta && !vault.devices[target.id] && previousRoute) active.splice(active.indexOf(previousRoute), 1);
        if (!meta || meta.browserAccess === false || (meta.household && !(target.operator && meta.browserAccess))) continue;
        if (target.operator ? !executors.has(target.id) || !target.services.includes("host")
          : target.session ? !sessionKinds[meta.kind] || meta.browserAccess !== true || hosts.some(h => h.id === target.id)
          : !meta.native) continue;
        if (session && previousRoute) continue;
        const assignment = {
          scope: target.operator ? "executor" : "owner",
          // A web or phone session cannot read the default from Fleet, so its grant names it. Computers of the owner read Fleet.
          placement: (target.operator || target.session) && browser.placement === "open" ? "open" : "existing-only",
          generation: generation + 1,
          ...(target.session && { session: sessionKinds[meta.kind] }),
        };
        const grant = await manager.#browserGrant(host, target, assignment, previousRoute);
        if (grant) grants.push(grant);
        if (previousRoute) active.splice(active.indexOf(previousRoute), 1);
      }
    }
    if (!session) for (const { host, device } of active) withdraw.push({ host, device });
    if (!changed && !grants.length && !withdraw.length) return false;
    const box = changed ? await manager.#sealVault(key, salt, hosts, devices) : undefined;
    check();
    const response = await manager.#request("browser", { previous, generation, box, grants, withdraw });
    requireValid(response.generation === generation + 1, 409);
    if (box) manager.#sealedVault(box);
    const digest = box ? await fingerprint(box) : previous;
    check();
    manager.#directory.browser = { version: 1, generation: response.generation };
    Object.assign(vault, { hosts, devices, previous: digest });
    return true;
  }

  async #browserGrant(operator, target, assignment, current) {
    const host = operator.id, device = target.id, service = "browser";
    const id = current?.id ?? random();
    const purpose = `fleet/1/route/${id}/${host}/${device}/browser/`;
    let secret, hostToken, deviceToken;
    if (current) {
      // Only the issuer can reseal both envelopes. A placement change keeps
      // the executor grant and its keys, including on the previous Browser.
      const read = async (peer, side) => open(await this.#wrappingKey(peer.publicKey, this.id, peer.id),
        purpose + side, current[side + "Box"]);
      const a = await read(operator, "host"), b = await read(target, "device");
      requireValid(validId(id) && current.issuer === this.id && validId(a.secret) && a.secret === b.secret &&
        validId(a.token) && validId(b.token) && a.browser?.generation === current.generation &&
        a.browser.scope === assignment.scope && !a.browser.session === !assignment.session && JSON.stringify(a.browser) === JSON.stringify(b.browser), 403);
      if (a.browser.placement === assignment.placement) return null;
      secret = a.secret;
      hostToken = a.token;
      deviceToken = b.token;
    } else {
      secret = random();
      hostToken = random();
      deviceToken = random();
    }
    const browser = { ...assignment, host, device, route: id,
      ...(assignment.scope === "owner" && !assignment.session && { native: device }) };
    // The same mark that a web route to a computer carries.
    const web = assignment.session === "web" || undefined;
    return { id, host, device, service,
      hostAuth: await fingerprint(hostToken), deviceAuth: await fingerprint(deviceToken),
      hostBox: await this.#wrap(operator, purpose + "host", { browser, web, secret, token: hostToken }),
      deviceBox: await this.#wrap(target, purpose + "device", { browser, web, secret, token: deviceToken }) };
  }

  #roleState({ devices, routes, peer }) {
    const vault = this.#vault;
    const roles = vault.grantFailed ? { error: true } : {};
    const { hosts, unlistedHosts } = fleetHosts(vault.hosts, devices);
    requireValid(hosts.every(h => validId(h.id)), 403);
    const active = new Set(routes.filter(r => !r.pending).map(r =>
      r.service === "tools" ? r.device : ["tet", "guidance"].includes(r.service) ? r.host : null).filter(Boolean));
    const homes = hosts.filter(h => h.services.includes("tet"));
    if (hosts.some(h => !h.roles)) {
      const home = unlistedHosts.some(h => h.roles?.home) ? null :
        homes.find(h => h.roles?.home) ?? homes.find(h => active.has(h.id)) ?? (homes.length === 1 ? homes[0] : null);
      const agents = hosts.filter(h => h.services.includes("tools") && (h.roles?.agents ??
        routes.some(r => !r.pending && r.service === "tools" && r.device === home?.id && r.host === h.id)));
      roles.proposal = { home: home?.id ?? null, agents: agents.map(h => h.id) };
      return { roles };
    }
    const live = liveHosts(hosts, devices, vault.owner);
    if (peer === 1) {
      roles.peer = true;
      const review = live.filter(h => h.services.includes("host") && h.roles.peer === undefined);
      if (review.length) {
        roles.reviewPeers = review.map(h => h.id);
        roles.linkedPeers = live.filter(peerEnabled).map(h => h.id);
      }
    }
    return { roles, hosts, live, homes, active };
  }

  async reconcileFleetRoles() {
    const fleet = this.#fleet, vault = this.#vault, manager = this.authorized ? this.#manager : null;
    requireValid(this.canManageFleet, 403);
    const check = () => requireValid(this.#fleet === fleet, 403);
    if (!manager) {
      const status = await this.status();
      check();
      return this.#roleState(status).roles;
    }
    try {
      return await this.#applyFleetRoles(vault, manager, check);
    } catch (error) {
      vault.grantFailed = true;
      throw error;
    }
  }

  async #applyFleetRoles(vault, manager, check) {
    const { previous } = vault;
    let status = await manager.status();
    check();
    if (await this.#browserPolicy(vault, vault.hosts, vault.devices, status)) status = await manager.status();
    check();
    const { devices, routes } = status;
    const { roles, hosts, live, homes, active } = this.#roleState(status);
    if (roles.proposal) return roles;

    const home = homes.find(h => h.roles.home === true);
    const switchingHome = home && live.includes(home) && [...active].some(id => id !== home.id);
    // Grant new routes before revoking old ones so an interrupted Tet home switch
    // leaves old routes intact and can be retried without losing clients.
    const grants = [];
    const revokes = routes.filter(r => !r.pending && (
      r.service === "tools" && homes.some(h => h.id === r.device) &&
        hosts.some(h => h.id === r.host && h.services.includes("tools") && !h.roles.agents) ||
      switchingHome && (
        (["tet", "guidance"].includes(r.service) && r.host !== home.id) ||
        (r.service === "tools" && r.device !== home.id)
      )
    )).map(r => ({ revoke: r.id }));
    const peers = live.filter(peerEnabled);
    if (status.peer === 1) {
      for (const route of routes) if (route.service === "peer" && !route.pending &&
          [route.host, route.device].some(id => vault.hosts.some(h => h.id === id && h.roles?.peer === false))) {
        revokes.push({ revoke: route.id });
      }
    }
    function add(host, peer, service) {
      // A pending withdrawal owns the tuple until its host retires it.
      if (host === peer || routes.some(r => r.host === host.id && r.device === peer.id && r.service === service)) return;
      grants.push({ host: host.id, device: peer.id, service, backupWriter: peer === home });
    }
    const useHome = live.includes(home) && (switchingHome || !active.size || active.size === 1 && active.has(home.id));
    if (status.peer === 1) for (const host of peers) for (const peer of peers) add(host, peer, "peer");
    for (const host of live) {
      if (useHome && host.services.includes("tools") && host.roles.agents === true) add(host, home, "tools");
      if (host.services.includes("storage")) {
        for (const peer of live) {
          if (peer.services.some(s => ["tet", "host", "tools"].includes(s))) add(host, peer, "storage");
        }
      }
    }
    if (switchingHome) {
      // Re-grant Tet on the new home to approved desktop browsers and web sessions that had Tet on the old home.
      // Paired phones pin routes in local scope and reject unpinned routes with 403; they pick up the new home on unlock.
      const tetClients = new Set(routes.filter(r => !r.pending && r.service === "tet" && r.host !== home.id).map(r => r.device));
      for (const clientId of tetClients) {
        const target = devices.find(d => d.id === clientId && !d.pending && !d.blocked && !d.operator &&
          (d.id === manager.id || d.approvedBy === manager.id));
        if (!target) continue;
        const isWeb = !!target.session && vault.devices[target.id]?.kind === "browser";
        if (target.session && !isWeb) continue;
        if (routes.some(r => r.host === home.id && r.device === target.id && r.service === "tet")) continue;
        grants.push({ host: home.id, target, service: "tet", web: isWeb, allowTools: true });
      }
    }
    const mutations = [...grants, ...revokes];

    for (const change of mutations) {
      check();
      const route = change.revoke ? null : await manager.#route(devices, change.target ?? null, change);
      // A stale manager must never undo a newer choice. Vault writes already
      // use compare-and-swap, while grant and revoke are separate requests.
      const { box } = await manager.#request("vault", {});
      requireValid(await fingerprint(box) === previous, 409);
      check();
      try {
        if (route) await manager.#request("grant", route);
        else await manager.revoke(change.revoke);
      } catch (error) {
        if (!route && error.status === 404) continue;
        if (!route || error.status !== 409) throw error;
        const latest = await manager.status();
        check();
        if (!latest.routes.some(r => r.host === route.host && r.device === route.device &&
            r.service === route.service)) throw error;
        continue;
      }
      // A second manager may have switched this host off while the grant
      // was in flight, before the new route was visible to its withdrawal.
      if (route?.service === "tools" || route?.service === "peer") {
        const current = await manager.#request("vault", {});
        if (current.box !== box) {
          requireValid(typeof current.box === "string" && current.box.length <= 65536, 409);
          const context = manager.#vaultContext();
          const { sealed } = await open(vault.key, context, decode(current.box).subarray(32));
          const value = await open(manager.#ownerKey, context + "/owner", sealed);
          if (route.service === "peer" ? ![route.host, route.device].every(id => value.hosts.some(h => h.id === id && peerEnabled(h))) :
              !value.hosts.some(h => h.id === route.host && h.roles?.agents === true) ||
              !value.hosts.some(h => h.id === route.device && h.roles?.home === true)) {
            await manager.revoke(route.id);
          }
          requireValid(false, 409);
        }
      }
    }
    check();
    delete vault.grantFailed;
    delete roles.error;
    return roles;
  }

  // The owner's own consents, including those still waiting for the other owner.
  // Connect sees only IDs. The name comes from the envelope this owner sealed,
  // which an older Connect server doesn't return.
  async personContacts() {
    const fleet = this.#fleet, manager = this.#manager;
    const { devices, people } = await manager.status();
    requireValid(Array.isArray(people), 426);
    const contacts = await Promise.all(people.map(async ({ id, home, peer, other, issuer, box }) => {
      requireValid([id, home, peer].every(validId));
      const operator = devices.find(d => d.id === home);
      const name = box && operator && issuer === manager.id
        ? await manager.#sent(operator, `person/${id}/${home}/${peer}`, box).then(sealed => sealed.name, () => null) : null;
      return { id, home, peer, name, mutual: !!other };
    }));
    requireValid(fleet === this.#fleet, 403);
    return contacts;
  }

  // Either owner ends the contact alone. The other one may have been first.
  async withdrawPerson(id) {
    requireValid(validId(id));
    await this.#manager.#request("revoke", { service: "person", id }).catch(error => {
      if (error.status !== 404) throw error;
    });
  }

  async personConsent({ home, peer, name }) {
    const fleet = this.#fleet, manager = this.#manager;
    requireValid(validId(peer) && home !== peer &&
      fleet.hosts.some(h => h.id === home && h.services.includes("tet")), 403);
    const { devices, people } = await manager.status();
    requireValid(Array.isArray(people), 426);
    const previous = people.find(p => p.home === home && p.peer === peer);
    const local = devices.find(d => d.id === home && d.approvedBy === manager.id && d.operator &&
      !d.pending && !d.blocked && d.services.includes("tet"));
    requireValid(local && !previous && name?.trim() && name.length <= 60, 409);
    const id = random(), token = random();
    const box = await manager.wrap(local, `person/${id}/${home}/${peer}`, { name, token });
    const auth = await fingerprint(token);
    requireValid(fleet === this.#fleet, 403);
    await manager.#request("person", { id, home, peer, auth, box });
  }

  async people(status, managerId) {
    const grants = [];
    for (const grant of status.people ?? []) {
      const { id, home, peer, other, publicKey, sender, issuer } = grant;
      requireValid([id, home, peer, other, managerId].every(validId) && home === this.id && home !== peer &&
        issuer === managerId && await fingerprint(sender) === managerId && await fingerprint(publicKey) === peer, 403);
      const { name, token } = await this.unwrap(grant, `person/${id}/${home}/${peer}`);
      requireValid(validId(token) && typeof name === "string" && name.trim() && name.length <= 60, 403);
      const pair = home < peer ? `person/${id}/${other}` : `person/${other}/${id}`;
      grants.push({ id, pair, name, token, peer: { id: peer, publicKey } });
    }
    return grants;
  }

  async shareGuidance({ host, recipient, guidance }) {
    const fleet = this.#fleet, manager = this.#manager;
    requireValid(fleet.hosts.some(h => h.id === host && h.services.includes("tet")) &&
      fleet.hosts.some(h => h.id === recipient && h.services.includes("tools")), 403);
    const scope = guidanceScope(guidance, "use");
    const { devices, routes } = await manager.status();
    requireValid(routes.some(r => !r.pending && r.service === "tools" && r.host === recipient && r.device === host), 403);
    const route = await manager.#route(devices, null, { host, service: "guidance", device: recipient, guidance: scope });
    requireValid(fleet === this.#fleet, 403);
    await manager.#request("grant", route);
    return route.id;
  }

  async syncGuidance({ host, recipient, guidance }) {
    const fleet = this.#fleet, manager = this.#manager;
    requireValid(fleet.hosts.some(h => h.id === host && h.services.includes("tet")) &&
      fleet.hosts.some(h => h.id === recipient && h.services.includes("tools")), 403);
    const scope = guidanceScope({ spaceId: "personal", ...guidance, access: "sync" }, "sync");
    const { devices, routes } = await manager.status();
    requireValid(routes.some(r => !r.pending && r.service === "tools" && r.host === recipient && r.device === host), 403);
    const route = await manager.#route(devices, null, { host, service: "guidance", device: recipient, guidance: scope });
    requireValid(fleet === this.#fleet, 403);
    await manager.#request("grant", route);
    return route.id;
  }

  async importGuidance({ host, recipient, guidance }) {
    const fleet = this.#fleet, manager = this.#manager;
    requireValid(fleet.hosts.some(h => h.id === host && h.services.includes("tet")) &&
      fleet.hosts.some(h => h.id === recipient && h.services.includes("tools")), 403);
    const scope = guidanceScope({ spaceId: "personal", ...guidance, access: "import" }, "import");
    const { devices, routes } = await manager.status();
    requireValid(routes.some(r => !r.pending && r.service === "tools" && r.host === recipient && r.device === host), 403);
    const route = await manager.#route(devices, null, { host, service: "guidance", device: recipient, guidance: scope });
    requireValid(fleet === this.#fleet, 403);
    await manager.#request("grant", route);
    return route.id;
  }

  async revokeSharedGuidance({ id, host, device }) {
    const fleet = this.#fleet, manager = this.#manager;
    requireValid(fleet.hosts.some(h => h.id === host && h.services.includes("tet")) &&
      fleet.hosts.some(h => h.id === device && h.services.includes("tools")), 403);
    const { routes } = await manager.status();
    requireValid(fleet === this.#fleet && routes.some(r => !r.pending && r.id === id &&
      r.host === host && r.device === device && r.service === "guidance"), 403);
    await manager.revoke(id);
  }

  cancel() {
    return this.#request("cancel", {});
  }

  // Page teardown cannot depend on another status round trip.
  leaveTab() {
    this.lock();
    return this.#request("remove", { id: this.id }, undefined, { keepalive: true });
  }

  async start(items) {
    requireValid(!this.#credentials.owner || this.#credentials.owner === this.id, 403);
    const init = {};
    if (items) {
      const secret = random();
      const self = { id: this.id, publicKey: this.#credentials.publicKey };
      init.key = await this.#wrap(self, "key/1", secret);
      init.box = await seal(await aes(secret), "sidebar/1/1", { devices: { [this.id]: this.name }, items });
    }
    await this.#request("start", init);
    this.#credentials.owner = this.id;
    const status = await this.status();
    if (items && status.sync?.convert) {
      await this.read(0);
      return this.status();
    }
    return status;
  }

  wrap(device, purpose, value) {
    return this.#wrap(device, "extension/" + purpose, value);
  }

  unwrap(envelope, purpose) {
    return this.#unwrap(envelope, "extension/" + purpose);
  }

  async #route(devices, recipient, { host, service, device, expires, guidance, tetRouteId, web, editKey, backupWriter, allowTools, sessionGrant, desktop }) {
    requireValid(service !== "browser", 403);
    if (service === "tet") requireValid(allowTools === true, 403);
    const operator = devices.find(d => d.id === host && !d.blocked && !d.pending && d.operator && d.approvedBy === this.id);
    requireValid(operator && serves(operator.services, service), 403);
    const peerServices = service === "tools" ? ["tet"]
      : service === "peer" ? ["host"]
      : ["use", "sync", "import"].includes(guidance?.access) ? ["tools"]
      : service === "storage" && device ? ["tet", "host", "tools"]
      : null;
    const target = peerServices ? devices.find(d => d.id === device && !d.blocked && !d.pending &&
      d.operator && d.id !== host && d.approvedBy === this.id && d.services.some(s => peerServices.includes(s))) : recipient;
    requireValid(target && (peerServices || !target.operator), 403);
    const id = sessionGrant ?? random(), secret = random(), hostToken = random(), deviceToken = random();
    const prefix = sessionGrant ? "extension/fleet/1/session-manage" : "fleet/1/route";
    const purpose = `${prefix}/${id}/${host}/${target.id}/${service}`;
    // Only the manager attests an installed desktop browser in the route envelope.
    desktop = service === "host" && !peerServices && !web && expires === undefined && desktop === true || undefined;
    const grant = { secret, expires, guidance, tetRouteId, web: sessionGrant ? web : web || undefined, desktop };
    const receiver = { ...grant, token: deviceToken };
    // A storage host cannot see its peers in the directory, so the manager
    // seals which storage peer is a Tet home that may write backups.
    backupWriter = service === "storage" && peerServices && backupWriter === true || undefined;
    return { id, host, device: target.id, service,
      ...(sessionGrant && { sessionManage: 1 }),
      hostAuth: await fingerprint(hostToken), deviceAuth: await fingerprint(deviceToken),
      hostBox: await this.#wrap(operator, purpose + "/host", { ...grant, token: hostToken, backupWriter }),
      deviceBox: editKey ? await seal(editKey, purpose + "/device", receiver) :
        await this.#wrap(target, purpose + "/device", receiver),
    };
  }

  // Only service-scoped capabilities cross the private pipe to the broker.
  async routes(status, operatorPin) {
    requireValid(status.fleet === 1 && status.wire === 2 && !status.webSessions, 426);
    const self = status.devices.find(d => d.id === this.id);
    requireValid(self && !self.pending && !self.blocked, 403);
    const fleet = this.#fleet;
    if (!operatorPin && !fleet) return [];
    const pin = operatorPin ?? fleet.owner;
    requireValid(validId(pin) && (operatorPin ? self.operator && self.approvedBy === pin :
      !self.operator && (this.id === pin || self.approvedBy === pin)), 403);
    const result = [];
    for (const route of status.routes ?? []) {
      const { id, host, device, service, issuer, sender, pending } = route;
      if (pending || (host !== this.id && device !== this.id)) continue;
      const side = host === this.id ? "host" : "device";
      requireValid([host, device, id].every(validId) && host !== device && issuer === pin &&
        issuer === await fingerprint(sender) && ["control", "offline"].includes(route.mode) &&
        typeof service === "string" && /^[a-z0-9-]{1,32}$/.test(service), 403);
      if (!["tet", "tools", "host", "guidance", "storage", "manage", "browser", "peer"].includes(service)) continue;
      if (service === "manage" && status.contactOnly?.includes(host)) continue;
      const sessionManage = route.sessionManage === 1;
      requireValid(route.sessionManage === undefined || sessionManage && service === "manage", 403);
      if (!operatorPin && sessionManage) {
        requireValid(fleet.web && self.session && !self.temporary && !self.manager && !self.sidebar, 403);
        if (!fleet.hosts.some(h => h.id === host && h.manage === id)) continue;
      }
      // The saved scope of a session names only computers. Its owner can add Browser later.
      const browserSession = !operatorPin && service === "browser" && self.session === true &&
        (fleet.web || this.#credentials.mobile === true);
      const pinned = !operatorPin && fleet.hosts.some(h => h.id === host && (sessionManage ? h.manage === id : serves(h.services, service)));
      requireValid(operatorPin ? side === "host" || service === "tools" || service === "guidance" || service === "storage" || service === "browser" || service === "peer" :
        side === "device" && service !== "tools" && (!this.#credentials.mobile || service !== "guidance") &&
        (pinned || browserSession || fleet.web && status.sessionManage === 1 && ["host", "tet", "storage"].includes(service)), 403);
      if (service === "manage") {
        requireValid(route.web === undefined && route.expires === undefined && route.tetRouteId === undefined, 403);
        requireValid(operatorPin ? side === "host" && serves(self.services, service)
          : sessionManage || this.canManageProviders && !self.temporary && !self.session && !self.web, 403);
      }
      const tabEdit = !operatorPin && fleet.web && service === "guidance";
      if (tabEdit && !fleet.edits.has(id)) continue;
      // The relay cannot strip the session marker to get desktop sign-in privileges.
      const prefix = sessionManage ? "extension/fleet/1/session-manage" : "fleet/1/route";
      const purpose = `${prefix}/${id}/${host}/${device}/${service}/${side}`;
      const { secret, token, expires, guidance, tetRouteId, web, backupWriter, browser, desktop } = tabEdit
        ? await open(fleet.edits.get(id), purpose, route.box) : await this.#unwrap(route, purpose);
      requireValid(validId(secret) && validId(token) && (expires === undefined || Number.isSafeInteger(expires)), 403);
      // Someone can have changed the type of this session in Fleet. A route sealed for the other kind opens nothing here.
      if (browserSession && browser?.session !== (fleet.web ? "web" : "mobile")) continue;
      requireValid((sessionManage ? typeof web === "boolean" : web === undefined || web === true && service !== "tools") &&
        (operatorPin || !!web === !!fleet.web && (!web || tabEdit || expires === undefined)), 403);
      requireValid(desktop === undefined || desktop === true && service === "host" && !web && expires === undefined &&
        (operatorPin || !this.#credentials.mobile), 403);
      // Another tab can have refreshed the same browser's scope. Authenticate
      // new envelopes, but leave this tab on the pins it actually unlocked.
      if (!operatorPin && !pinned && !browserSession) continue;
      if (service === "manage") requireValid((sessionManage || !web) && expires === undefined && tetRouteId === undefined, 403);
      if (service === "peer") requireValid(operatorPin && self.services.includes("host") &&
        !self.session && !self.temporary && !self.web && !web && !route.web && !guidance && !tetRouteId &&
        expires === undefined && route.expires === undefined && route.tetRouteId === undefined, 403);
      if (service === "browser") {
        if (!operatorPin && !fleet.installed && !browserSession) continue;
        // The relay can hide or offer a route. Only the sealed kind says which client it is for.
        const kind = browser?.session;
        requireValid(!!web === (kind === "web") && !route.web && expires === undefined && route.expires === undefined &&
          !tetRouteId && !guidance && !self.temporary && !self.web &&
          (browserSession || !self.session && !this.#credentials.mobile && !this.#credentials.web) &&
          status.browser?.version === 1 && Number.isSafeInteger(route.generation) && route.generation > 0 &&
          route.generation <= status.browser.generation && browser?.generation === route.generation &&
          browser.route === id && browser.host === host && browser.device === device &&
          ["open", "existing-only"].includes(browser.placement) &&
          (kind === undefined ? browser.scope === "executor" && !browser.native || browser.scope === "owner" && browser.native === device
            : browser.scope === "owner" && !browser.native && ["web", "mobile"].includes(kind)) &&
          (side === "host" ? self.operator && self.services.length === 1 && self.services[0] === "browser" :
            operatorPin ? browser.scope === "executor" && self.services.includes("host") :
              browserSession ? !self.manager && !self.sidebar :
                !kind && browser.scope === "owner" && fleet.installed && fleet.devices[device]?.native), 403);
      }
      if (expires <= Date.now()) continue;
      let scope;
      if (service === "guidance") {
        const access = side === "device"
          ? (operatorPin ? (["sync", "import"].includes(guidance?.access) ? guidance.access : "use") : "edit")
          : guidance?.access;
        scope = guidanceScope(guidance, access);
        if (expires !== undefined) requireValid(access === "edit" && validId(tetRouteId), 403);
      }
      result.push({ id, host, device, service, side, web, guidance: scope, tetRouteId, mode: route.mode, origin: this.origin,
        stun: status.stun, secret, token, expires, fleetUnlocked: !operatorPin,
        ...(desktop === true && { desktop: true }),
        ...(sessionManage && operatorPin && { sessionManager: sender }),
        ...(sessionManage && !operatorPin && { sessionManage: 1 }),
        ...(service === "browser" && { browser }),
        ...(!operatorPin && self.session === true && { session: true }),
        ...(backupWriter === true && operatorPin && service === "storage" && side === "host" && { backupWriter: true }) });
    }
    requireValid(operatorPin || fleet === this.#fleet, 403);
    // Both endpoints must also see the matching authenticated contact, in either order.
    return result.filter(r => !r.tetRouteId || result.some(t => t.id === r.tetRouteId && t.service === "tet" &&
      t.host === r.host && t.device === r.device && t.web === r.web &&
      (t.expires === r.expires || t.web && t.expires === undefined && r.expires !== undefined)));
  }

  // Ending this computer's own access never needs the passphrase.
  async revokeAccess(id) {
    const own = this.#directory?.routes?.some(r => r.id === id && r.device === this.id);
    await (own ? this : this.#manager).revoke(id);
  }

  revoke(id) { return this.#request("revoke", { id }); }
  retire(id) { return this.#request("retire", { id }); }

  async trustOperator(id) {
    requireValid(!this.#credentials.sealed && this.#credentials.owner === this.id, 403);
    const { devices, manager } = await this.status();
    const device = devices.find(d => d.id === id && d.pending && d.operator && !d.blocked);
    requireValid(manager && device && validId(id), 403);
    await this.#request("approve", { id, trustOperator: true });
  }

  async #approve(device, { sidebar, services, session, fleetBox, actorId }, check) {
    const body = {
      id: device.id,
      session: session || undefined,
      ...(fleetBox && { fleetBox }),
      ...(actorId && { actorId }),
    };
    let update;
    if (services.length) {
      body.routes = await Promise.all(services.map(service => this.#route(this.#directory.devices, device, service)));
    }
    if (sidebar) {
      update = await this.read(0);
      const { state, revision } = update;
      requireValid(!Object.hasOwn(state.devices, device.id), 409);
      state.devices[device.id] = device.name;
      body.revision = revision;
      body.epoch = this.#epoch;
      body.key = await this.#wrap(device, "key/" + body.epoch, this.#secret);
    }
    check();
    if (update) await this.#save("approve", body, update.state, this.#key, check);
    else await this.#request("approve", body);
  }

  get #incremental() { return this.#directory?.sync?.format === 2; }

  // Only an authorized Places writer can split a collection. The index lives
  // inside the collection's own encrypted box. Sidebar-only writers carry the
  // existing box and opaque pages unchanged, even across a sidebar rotation.
  async sealPages(key, purpose, field, previous, data) {
    if (!this.#incremental || JSON.stringify(data).length <= pageSize) {
      delete field.pages;
      return { data };
    }
    const index = {}, sealed = {};
    let size = 0, count = 0;
    for (const [page, records] of pages(data)) {
      const raw = utf8.encode(JSON.stringify(records));
      size += raw.length;
      requireValid(size <= maxPlain && ++count <= maxBlocks, 413);
      index[page] = await digest(raw);
      sealed[page] = previous?.[page] === index[page] ? field.pages[page]
        : encode(await encrypt(key, `${purpose}/page/${page}`, await pack(raw)));
    }
    field.pages = sealed;
    return { index };
  }

  async openPages(key, purpose, sealed, index) {
    const entries = Object.entries(index);
    requireValid(entries.length && entries.length <= maxBlocks && entries.length === Object.keys(sealed).length);
    const result = new Map();
    let remaining = maxPlain;
    for (const [page, hash] of entries) {
      requireValid(/^[01]{0,32}$/.test(page) && typeof sealed[page] === "string");
      const data = await decrypt(key, `${purpose}/page/${page}`, decode(sealed[page]));
      const raw = await unpack(data, remaining);
      remaining -= raw.length;
      requireValid(await digest(raw) === hash);
      appendRecords(result, JSON.parse(decodeText.decode(raw)));
    }
    return Object.fromEntries(result);
  }

  #pin(revision, epoch) {
    Object.assign(this.#credentials, { revision, epoch });
    if (this.#incremental) this.#credentials.format = 2;
  }

  async #snapshot(key, { box, epoch, revision }, signal) {
    if (!this.#incremental) return open(key, `sidebar/${epoch}/${revision}`, box);
    requireValid(typeof box === "string" && box.length <= MiB, 413);
    const manifest = await open(key, `manifest/2/${epoch}/${revision}`, box);
    const { schema, state, parts } = manifest;
    requireValid(schema === 2 && Object.keys(manifest).length === 3 && state &&
      Array.isArray(parts) && parts.length <= maxBlocks, 426);
    requireValid(!Object.hasOwn(state, "items"));
    for (const name of places) {
      if (Object.hasOwn(state, name)) {
        const pages = state[name]?.pages;
        requireValid(pages && typeof pages === "object" && !Array.isArray(pages) && !Object.keys(pages).length);
      }
    }
    const listed = ({ name, page, refs }) => {
      const entry = this.#pages.get(`block/2/${epoch}/${name}/${page}`);
      return entry && JSON.stringify(entry.refs) === JSON.stringify(refs);
    };
    const wanted = parts.filter(part => !listed(part)).flatMap(({ refs }) => refs.map(([id]) => id));
    requireValid(wanted.length <= maxBlocks, 413);
    // A computer that was away can miss most of them. One by one that takes seconds.
    const blocks = new Map();
    let received = 0;
    await Promise.all(Array.from({ length: Math.min(6, wanted.length) }, async () => {
      while (wanted.length) {
        const id = wanted.shift();
        const data = await this.#request("/v2/sync/block", { id }, signal);
        requireValid((received += data.length) <= maxLive, 413);
        blocks.set(id, data);
      }
    }));
    const cache = new Map(), ids = new Set(), items = new Map();
    let sidebar = false;
    let total = 0, plain = 0;
    for (const part of parts) {
      const { name, page, refs } = part;
      requireValid(Object.keys(part).length === 3, 426);
      requireValid(typeof page === "string" && (name === "items" ? /^[01]{0,32}$/.test(page)
        : places.includes(name) && (page === "" || /^p[01]{0,32}$/.test(page))), 426);
      const context = `block/2/${epoch}/${name}/${page}`;
      requireValid(!cache.has(context) && Array.isArray(refs) && refs.length > 0);
      for (const ref of refs) {
        requireValid(Array.isArray(ref) && ref.length === 2, 426);
        const [id, hash] = ref;
        requireValid(!ids.has(id) && /^[\w-]{43}$/.test(id) && /^[\w-]{43}$/.test(hash));
        ids.add(id);
        requireValid(ids.size <= maxBlocks, 413);
      }
      let entry = this.#pages.get(context);
      if (!entry || JSON.stringify(entry.refs) !== JSON.stringify(refs)) {
        const chunks = [];
        let size = 0;
        for (const [i, [id, hash]] of refs.entries()) {
          const data = blocks.get(id);
          size += data.length;
          requireValid(total + size <= maxLive, 413);
          requireValid(await digest(data) === hash);
          chunks.push(await decrypt(key, `${context}/${i}/${id}`, data));
        }
        const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
        const raw = await unpack(bytes, maxPlain - plain);
        entry = { refs, size, raw, hash: await digest(raw) };
      }
      total += entry.size;
      plain += entry.raw.length;
      requireValid(total <= maxLive && plain <= maxPlain, 413);
      cache.set(context, entry);
      // Never pass mutable objects from the cache to the merge callbacks.
      const value = JSON.parse(decodeText.decode(entry.raw));
      if (name === "items") {
        sidebar = true;
        appendRecords(items, value);
      } else if (page) {
        requireValid(state[name]?.pages && typeof value === "string");
        state[name].pages[page.slice(1)] = value;
      } else {
        requireValid(!Object.hasOwn(state, name));
        state[name] = value;
      }
    }
    requireValid(sidebar);
    state.items = Object.fromEntries(items);
    this.#pages = cache;
    return state;
  }

  async read(revision, signal) {
    if (!this.#directory) await this.status(signal);
    if (this.#incremental && signal && this.#directory.revision === revision) {
      const result = await this.status(signal, { version: this.#directory.version, wait: true });
      if (!result || result.revision === revision) return null;
    }
    const convert = this.#directory.sync?.convert;
    const result = this.#incremental ? await this.#request("/v2/sync/head", { revision }, signal)
      : await this.#request("read", { revision: convert ? 0 : revision, wait: !convert && !!signal }, signal);
    if (!result) return null;
    requireValid(Number.isSafeInteger(result.revision) && result.revision > 0 &&
      (result.revision > revision || (convert && result.revision === revision)), 409);
    await this.#unlock(result);
    const state = await this.#snapshot(this.#key, result, signal);
    requireValid(Object.hasOwn(state.devices, this.id) && state.items && typeof state.items === "object" && !Array.isArray(state.items));
    requireValid(state.version === undefined || state.version === 1, 426);
    this.#pin(result.revision, result.epoch);
    if (convert) {
      const readers = this.#directory.devices.filter(d => d.sidebar && !d.pending);
      requireValid(this.#directory.manager && readers.length === Object.keys(state.devices).length &&
        readers.every(d => Object.hasOwn(state.devices, d.id)), 409);
      await this.#save("convert", { revision: result.revision, epoch: result.epoch, convert }, state);
      return { revision: result.revision + 1, state };
    }
    return { revision: result.revision, state };
  }

  async #save(op, body, state, key = this.#key, check) {
    delete state.recovery;
    for (const name of places) if (state[name]) delete state[name].recovery;
    const revision = body.revision + 1;
    const epoch = body.epoch + Number(op === "remove");
    requireValid(state.version === undefined || state.version === 1, 426);
    if (!this.#incremental && op !== "convert") {
      // v1 readers may not know compression, even if the server accepts binary.
      const raw = await encrypt(key, `sidebar/${epoch}/${revision}`, utf8.encode(JSON.stringify(state)));
      requireValid(raw.length <= 12 * MiB, 413);
      check?.();
      if (op === "write") {
        try {
          await this.#request(op, raw, undefined, { revision: body.revision });
        } catch (error) {
          if (error.status !== 415) throw error;
          await this.#request(op, { ...body, box: encode(raw) });
        }
      } else await this.#request(op, { ...body, box: encode(raw) });
      this.#pin(revision, epoch);
      return;
    }
    const metadata = { ...state };
    delete metadata.items;
    for (const name of places) {
      if (state[name]?.pages) metadata[name] = { ...state[name], pages: {} };
      else delete metadata[name];
    }
    const parts = [], live = [], cache = new Map();
    let plain = 0, total = 0;
    for (const [name, page, value] of units(state)) {
      const context = `block/2/${epoch}/${name}/${page}`;
      const raw = utf8.encode(JSON.stringify(value));
      plain += raw.length;
      requireValid(plain <= maxPlain, 413);
      const hash = await digest(raw);
      let entry = this.#pages.get(context);
      if (entry?.hash !== hash) {
        const packed = await pack(raw);
        entry = { hash, raw, refs: [], size: 0 };
        for (let offset = 0; offset < packed.length; offset += maxBlock - 28) {
          const id = random();
          const chunk = packed.subarray(offset, offset + maxBlock - 28);
          const data = await encrypt(key, `${context}/${entry.refs.length}/${id}`, chunk);
          entry.size += data.length;
          requireValid(total + entry.size <= maxLive && live.length + entry.refs.length < maxBlocks, 413);
          const upload = new Uint8Array(43 + data.length);
          upload.set(utf8.encode(id));
          upload.set(data, 43);
          await this.#request("/v2/sync/stage", upload);
          entry.refs.push([id, await digest(data)]);
        }
      }
      total += entry.size;
      live.push(...entry.refs.map(([id]) => id));
      requireValid(total <= maxLive && live.length <= maxBlocks, 413);
      parts.push({ name, page, refs: entry.refs });
      cache.set(context, entry);
    }
    const box = await seal(key, `manifest/2/${epoch}/${revision}`, { schema: 2, state: metadata, parts });
    requireValid(box.length <= MiB, 413);
    try {
      check?.();
      await this.#request("/v2/sync/commit", { op, ...body, box, live });
    } catch (error) {
      // A committed response may have been lost. Only this exact sealed head
      // proves success. Another writer's head goes back to the offline merge.
      if (error.status && error.status < 500) throw error;
      const head = await this.#request("/v2/sync/head", { revision: 0 }).catch(() => null);
      if (!head || head.revision !== revision || head.epoch !== epoch || head.box !== box) throw error;
    }
    this.#pages = cache;
    if (op === "convert") this.#directory.sync = { format: 2 };
    this.#pin(revision, epoch);
  }

  write(revision, state) {
    return this.#save("write", { revision, epoch: this.#epoch }, state);
  }

  remove(id, transform) {
    return this.#changeAccess(() => this.#remove(id, transform));
  }

  async #remove(id, transform) {
    const { devices } = await this.status();
    const victim = devices.find(d => d.id === id);
    requireValid(victim, 404);
    if (!victim.sidebar) return this.#request("remove", { id });
    const { revision, state } = await this.read(0);
    requireValid(Object.hasOwn(state.devices, id), 409);
    const removed = devices.filter(d => d.sidebar && (d.id === id || d.blocked));
    for (const d of removed) delete state.devices[d.id];
    const remaining = devices.filter(d => d.sidebar && !d.blocked && d.id !== id);
    // Never wrap a new key for a device introduced by the directory alone.
    requireValid(remaining.length === Object.keys(state.devices).length &&
      remaining.every(d => Object.hasOwn(state.devices, d.id)), 409);
    await transform?.(state, remaining, removed.map(d => d.id));
    const epoch = this.#epoch + 1;
    const secret = random();
    const keys = await Promise.all(remaining.map(async device => ({
      id: device.id, box: await this.#wrap(device, "key/" + epoch, secret),
    })));
    const key = await aes(secret);
    await this.#save("remove", { id, revision, epoch: this.#epoch, keys }, state, key);
    if (id !== this.id) {
      this.#key = key;
      this.#secret = secret;
      this.#epoch = epoch;
    }
  }

}
