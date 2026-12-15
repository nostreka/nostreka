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

async function aes(secret) {
  return crypto.subtle.importKey("raw", decode(secret), "AES-GCM", false, ["encrypt", "decrypt"]);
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

// A recovery key is 16 random bytes shown once as hexadecimal groups. It
// derives the proof Connect checks and the key sealing the recovery private key.
function recoveryCode(text) {
  const hex = typeof text === "string" ? text.toLowerCase().replace(/[\s-]/g, "") : "";
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error("Enter the complete recovery key.");
  return Uint8Array.from(hex.match(/../g), byte => parseInt(byte, 16));
}

async function recoverySecrets(origin, code) {
  const material = await crypto.subtle.importKey("raw", code, "HKDF", false, ["deriveBits", "deriveKey"]);
  const params = use => ({
    name: "HKDF", hash: "SHA-256", salt: utf8.encode(origin), info: utf8.encode("nostreka/connect/1/recovery/" + use),
  });
  return {
    proof: encode(await crypto.subtle.deriveBits(params("proof"), material, 256)),
    key: await crypto.subtle.deriveKey(params("key"), material, { name: "AES-GCM", length: 256 }, false,
      ["encrypt", "decrypt"]),
  };
}

export class Connect {
  #credentials;
  #privateKey;
  #secret;
  #key;
  #epoch = 0;
  #directory;
  #pages = new Map();

  static async restore(credentials) {
    const { origin, publicKey, privateKey, name, access } = credentials;
    const client = new Connect();
    client.origin = serverOrigin(origin);
    if (credentials.instance) requireValid(credentials.pinnedOrigin === client.origin, 409);
    client.id = await fingerprint(publicKey);
    client.name = name;
    requireValid(/^[\w-]{43}$/.test(access));
    client.#credentials = { ...credentials };
    client.#privateKey = await crypto.subtle.importKey("pkcs8", decode(privateKey), curve, false, ["deriveBits"]);
    return client;
  }

  static async begin(server, name, signal, { operator = false, webOrigin, services, web } = {}) {
    const origin = serverOrigin(server);
    const pair = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
    const publicKey = encode(await crypto.subtle.exportKey("raw", pair.publicKey));
    const privateKey = encode(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const client = await Connect.restore({ origin, name, publicKey, privateKey, access: random() });
    if (webOrigin !== undefined) requireValid(operator && serverOrigin(webOrigin) === webOrigin);
    const result = await client.#request("link", { name, publicKey, operator, webOrigin, services, web }, signal);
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

  async #request(action, body, signal, revision) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const deadline = setTimeout(cancel, 30000);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const binary = body instanceof Uint8Array;
      const headers = { "Content-Type": binary ? "application/octet-stream" : "application/json",
        Authorization: "Bearer " + this.#credentials.access };
      if (action === "read") headers.Accept = "application/octet-stream, application/json";
      if (revision !== undefined) headers["X-Connect-Revision"] = String(revision);
      const path = action.startsWith("/") ? action : "/v1/" + action;
      const response = await fetch(this.origin + path, {
        method: "POST", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        headers, body: binary ? body : JSON.stringify(body), signal: controller.signal,
      });
      requireValid(response.ok, response.status);
      if (response.status === 204) return null;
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

  async #unlock({ key, epoch, revision }) {
    requireValid(Number.isSafeInteger(epoch) && epoch > 0 && epoch >= this.#epoch && key);
    requireValid(Number.isSafeInteger(revision) && revision >= (this.#credentials.revision ?? 0) &&
      epoch >= (this.#credentials.epoch ?? 0), 409);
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

  async status(signal, { version, wait } = {}) {
    const result = await this.#request("status", { sync: 2, version, wait }, signal);
    if (!result) return null;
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
    for (const device of result.devices) {
      requireValid(device.id === await fingerprint(device.publicKey) &&
        typeof device.name === "string" && device.name.length <= 60);
      if (device.webOrigin != null) requireValid(device.operator && serverOrigin(device.webOrigin) === device.webOrigin);
      device.phrase = phrase(device.id);
    }
    const here = result.devices.find(d => d.id === this.id && !d.pending);
    requireValid(here && here.sidebar === !!result.key && here.manager === result.manager);
    if (result.key) await this.#unlock(result);
    this.#directory = result;
    return { ...result, sidebar: here.sidebar };
  }

  redeem(ticket, webOrigin) {
    return this.#request("redeem", { ticket, webOrigin });
  }

  cancel() {
    return this.#request("cancel", {});
  }

  async start(items) {
    const init = {};
    if (items) {
      const secret = random();
      const self = { id: this.id, publicKey: this.#credentials.publicKey };
      init.key = await this.#wrap(self, "key/1", secret);
      init.box = await seal(await aes(secret), "sidebar/1/1", { devices: { [this.id]: this.name }, items });
    }
    await this.#request("start", init);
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

  async #route(devices, recipient, { host, service, device }) {
    const operator = devices.find(d => d.id === host && d.operator && d.approvedBy === this.id);
    requireValid(operator?.services.includes(service), 403);
    const homes = devices.filter(d => (!device || d.id === device) && d.operator && d.id !== host &&
      d.approvedBy === this.id && d.services.includes("tet"));
    const target = service === "tools" ? homes.length === 1 && homes[0] : recipient;
    requireValid(target && (service === "tools" || !target.operator), 403);
    const id = random(), secret = random(), hostToken = random(), deviceToken = random();
    const purpose = `route/${id}/${host}/${target.id}/${service}`;
    return { id, host, device: target.id, service,
      hostAuth: await fingerprint(hostToken), deviceAuth: await fingerprint(deviceToken),
      hostBox: await this.#wrap(operator, purpose + "/host", { secret, token: hostToken, web: !!target.web }),
      deviceBox: await this.#wrap(target, purpose + "/device", { secret, token: deviceToken }),
    };
  }

  // Only service-scoped capabilities cross the private pipe to the broker.
  async routes(status) {
    const self = status.devices.find(d => d.id === this.id);
    const result = [];
    for (const route of status.routes ?? []) {
      const { id, host, device, service, issuer, sender, pending } = route;
      if (pending || (host !== this.id && device !== this.id)) continue;
      const side = host === this.id ? "host" : "device";
      requireValid(issuer === await fingerprint(sender) &&
        (issuer === this.id || issuer === self.approvedBy), 403);
      const { secret, token, web } = await this.#unwrap(route, `route/${id}/${host}/${device}/${service}/${side}`);
      requireValid([id, secret, token].every(v => typeof v === "string" && /^[\w-]{43}$/.test(v)), 403);
      result.push({ id, host, device, service, side, mode: route.mode, origin: this.origin,
        stun: status.stun, secret, token, web: !!web });
    }
    return result;
  }

  async grant(device, selection) {
    const { devices } = await this.status();
    await this.#request("grant", await this.#route(devices, device, selection));
  }

  revoke(id) { return this.#request("revoke", { id }); }
  retire(id) { return this.#request("retire", { id }); }

  async approve(device, { sidebar, offer, trustOperator = false, manager = false, services = [], transform }) {
    const body = { id: device.id, trustOperator, manager };
    let update;
    if (services.length) {
      const { devices } = await this.status();
      const pending = devices.find(d => d.id === device.id && d.pending);
      requireValid(pending && pending.publicKey === device.publicKey && pending.web === device.web, 409);
      pending.approvedBy = this.id;
      const target = trustOperator ? devices.find(d => d.id === this.id) : pending;
      body.routes = await Promise.all(services.map(service => this.#route(devices, target, service)));
    }
    if (sidebar) {
      update = await this.read(0);
      const { state, revision } = update;
      requireValid(!Object.hasOwn(state.devices, device.id), 409);
      state.devices[device.id] = device.name;
      await transform?.(state, device);
      body.revision = revision;
      body.epoch = this.#epoch;
      body.key = await this.#wrap(device, "key/" + body.epoch, this.#secret);
    }
    if (offer) {
      const id = random();
      body.grant = { id, box: await this.#wrap(device, "grant/" + id, offer) };
    }
    if (update) await this.#save("approve", body, update.state);
    else await this.#request("approve", body);
  }

  async offer(grant, issuedBy) {
    if (issuedBy !== undefined) requireValid(issuedBy === await fingerprint(grant.sender), 403);
    return this.#unwrap(grant, "grant/" + grant.id);
  }

  accept(id) {
    return this.#request("accept", { id });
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
          const data = await this.#request("/v2/sync/block", { id }, signal);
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
      if (this.#directory.recoveryKey) requireValid(state.recovery === await fingerprint(this.#directory.recoveryKey), 409);
      await this.#save("convert", { revision: result.revision, epoch: result.epoch, convert }, state);
      return { revision: result.revision + 1, state };
    }
    return { revision: result.revision, state };
  }

  async #save(op, body, state, key = this.#key) {
    const revision = body.revision + 1;
    const epoch = body.epoch + Number(op === "remove");
    requireValid(state.version === undefined || state.version === 1, 426);
    if (!this.#incremental && op !== "convert") {
      // v1 readers may not know compression, even if the server accepts binary.
      const raw = await encrypt(key, `sidebar/${epoch}/${revision}`, utf8.encode(JSON.stringify(state)));
      requireValid(raw.length <= 12 * MiB, 413);
      if (op === "write") {
        try {
          await this.#request(op, raw, undefined, body.revision);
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

  async remove(id, transform) {
    const { devices, recoveryKey, sync } = await this.status();
    const victim = devices.find(d => d.id === id);
    requireValid(victim, 404);
    if (!victim.sidebar) return this.#request("remove", { id });
    const { revision, state } = await this.read(0);
    requireValid(Object.hasOwn(state.devices, id), 409);
    delete state.devices[id];
    const remaining = devices.filter(d => d.sidebar && d.id !== id);
    // Never wrap a new key for a device introduced by the directory alone.
    requireValid(remaining.length === Object.keys(state.devices).length &&
      remaining.every(d => Object.hasOwn(state.devices, d.id)), 409);
    await transform?.(state, remaining);
    const epoch = this.#epoch + 1;
    const secret = random();
    const keys = await Promise.all(remaining.map(async device => ({
      id: device.id, box: await this.#wrap(device, "key/" + epoch, secret),
    })));
    // Likewise, wrap it for a recovery key only if the sidebar names that key.
    if (sync?.creator === id) delete state.recovery;
    const recovery = sync?.creator !== id && recoveryKey &&
      { id: await fingerprint(recoveryKey), publicKey: recoveryKey };
    requireValid(!recovery || state.recovery === recovery.id, 409);
    const key = await aes(secret);
    await this.#save("remove", { id, revision, epoch: this.#epoch, keys,
      recovery: recovery ? { id: recovery.id, box: await this.#wrap(recovery, "key/" + epoch, secret) } : undefined },
      state, key);
    if (id !== this.id) {
      this.#key = key;
      this.#secret = secret;
      this.#epoch = epoch;
    }
  }

  // A manager that reads the sidebar replaces the account's recovery key. The
  // result is shown once and never stored. Connect cannot use it on its own.
  async createRecoveryKey(collect) {
    const current = await this.status();
    requireValid(current.status === "connected" && current.manager && current.sidebar, 403);
    const previous = current.recoveryKey ? await fingerprint(current.recoveryKey) : null;
    const code = crypto.getRandomValues(new Uint8Array(16));
    const { proof, key } = await recoverySecrets(this.#credentials.salt ?? this.origin, code);
    const pair = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
    const publicKey = encode(await crypto.subtle.exportKey("raw", pair.publicKey));
    const reader = { id: await fingerprint(publicKey), publicKey };
    const privateKey = encode(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const { state, revision } = await this.read(0);
    state.recovery = reader.id;
    const epoch = this.#epoch;
    await this.#save("recovery", {
      previous, proof, publicKey, epoch, revision,
      privateKey: await seal(key, "recovery/" + reader.id, { privateKey, extra: await collect?.(state) }),
      key: await this.#wrap(reader, "key/" + epoch, this.#secret),
    }, state);
    return Array.from(code, b => b.toString(16).padStart(2, "0")).join("").match(/.{4}/g).join("-");
  }

  // On a pending device signed in to the same account, the key restores the
  // sidebar and device management once, but no host session or invitation.
  // Errors: 403 wrong key, 404 none, 429 locked, 409 changed meanwhile.
  async recover(text, transform) {
    await this.status();
    const { proof, key } = await recoverySecrets(this.#credentials.salt ?? this.origin, recoveryCode(text));
    const found = await this.#request(this.#incremental ? "/v2/sync/head" : "recover", { proof });
    const { epoch, revision } = found;
    requireValid(Number.isSafeInteger(epoch) && epoch > 0 && Number.isSafeInteger(revision) && revision > 0);
    const id = await fingerprint(found.recovery.publicKey);
    const saved = await open(key, "recovery/" + id, found.recovery.box);
    const privateKey = await crypto.subtle.importKey("pkcs8", decode(saved.privateKey), curve, false, ["deriveBits"]);
    const { sender } = found.key;
    const secret = await open(await this.#wrappingKey(sender, await fingerprint(sender), id, privateKey),
      "key/" + epoch, found.key.box);
    requireValid(typeof secret === "string" && decode(secret).length === 32);
    const sidebar = await aes(secret);
    const state = await this.#snapshot(sidebar, found);
    requireValid(state.recovery === id && state.devices && !Object.hasOwn(state.devices, this.id));
    state.devices[this.id] = this.name;
    delete state.recovery;
    const self = { id: this.id, publicKey: this.#credentials.publicKey };
    await transform?.(state, { ...self, name: this.name }, saved.extra);
    await this.#save("recover", {
      proof, epoch, revision, key: await this.#wrap(self, "key/" + epoch, secret),
    }, state, sidebar);
    return this.status();
  }
}
