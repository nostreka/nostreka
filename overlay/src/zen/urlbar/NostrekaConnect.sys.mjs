// SPDX-License-Identifier: MPL-2.0
// The same client runs in browser chrome and in the host owner's local tool.
const { setTimeout, clearTimeout } = typeof ChromeUtils === "undefined"
  ? globalThis : ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
const utf8 = new TextEncoder();
const decodeText = new TextDecoder("utf-8", { fatal: true });
const curve = { name: "ECDH", namedCurve: "P-256" };
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));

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
  return encode(await crypto.subtle.digest("SHA-256", utf8.encode(key)));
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

async function pipeStream(bytes, stream, maxBytes) {
  const writer = stream.writable.getWriter();
  const writing = writer.write(bytes).then(() => writer.close());
  const chunks = [];
  let length = 0;
  const reader = stream.readable.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (maxBytes && length > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("Snapshot exceeds size limit.");
    }
    chunks.push(value);
  }
  await writing;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
  return out;
}

async function packPlaintext(value, compress) {
  const raw = utf8.encode(JSON.stringify(value));
  if (!compress || typeof CompressionStream === "undefined" || raw.length < 512) return raw;
  const gz = await pipeStream(raw, new CompressionStream("gzip"));
  if (5 + gz.length >= raw.length) return raw;
  // Pad compressed sidebar snapshots to 4 KiB buckets before encryption to preserve length privacy.
  const total = Math.ceil((5 + gz.length) / 4096) * 4096;
  const out = new Uint8Array(total);
  out[0] = 1;
  new DataView(out.buffer).setUint32(1, gz.length);
  out.set(gz, 5);
  return out;
}

async function unpackPlaintext(bytes) {
  if (bytes.length >= 5 && bytes[0] === 1) {
    const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1);
    requireValid(len > 0 && 5 + len <= bytes.length);
    const plain = await pipeStream(bytes.subarray(5, 5 + len), new DecompressionStream("gzip"), 64 * 1024 * 1024);
    return JSON.parse(decodeText.decode(plain));
  }
  return JSON.parse(decodeText.decode(bytes));
}

async function sealRaw(key, purpose, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = await packPlaintext(value, purpose.startsWith("sidebar/"));
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(purpose) },
    key, plaintext);
  const result = new Uint8Array(12 + body.byteLength);
  result.set(iv);
  result.set(new Uint8Array(body), 12);
  return result;
}

async function seal(key, purpose, value) {
  return encode(await sealRaw(key, purpose, value));
}

async function openRaw(key, purpose, data) {
  const bytes = new Uint8Array(await crypto.subtle.decrypt({
    name: "AES-GCM", iv: data.subarray(0, 12), additionalData: utf8.encode(purpose),
  }, key, data.subarray(12)));
  return unpackPlaintext(bytes);
}

async function open(key, purpose, box) {
  return openRaw(key, purpose, decode(box));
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

  static async restore(credentials) {
    const { origin, publicKey, privateKey, name, access } = credentials;
    const client = new Connect();
    client.origin = serverOrigin(origin);
    client.id = await fingerprint(publicKey);
    client.name = name;
    requireValid(/^[\w-]{43}$/.test(access));
    client.#credentials = credentials;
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
    return client;
  }

  get signIn() {
    return { id: this.id, url: this.origin + "/sign-in#" + this.id, phrase: phrase(this.id) };
  }

  // This goes directly to the profile's secret store, never through the page.
  credentials() {
    return { ...this.#credentials };
  }

  async #request(action, body, signal) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const deadline = setTimeout(cancel, 30000);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const response = await fetch(this.origin + "/v1/" + action, {
        method: "POST", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + this.#credentials.access },
        body: JSON.stringify(body), signal: controller.signal,
      });
      requireValid(response.ok, response.status);
      return response.status === 204 ? null : await response.json();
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
      name: "HKDF", hash: "SHA-256", salt: utf8.encode(this.origin),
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

  async #unlock({ key, epoch }) {
    requireValid(Number.isSafeInteger(epoch) && epoch > 0 && epoch >= this.#epoch && key);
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

  async status(signal) {
    const result = await this.#request("status", {}, signal);
    if (result.status !== "connected") {
      requireValid(["sign-in", "first", "pending"].includes(result.status));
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
    return this.status();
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
      result.push({ id, host, device, service, side, origin: this.origin, stun: status.stun, secret, token, web: !!web });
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
    if (services.length) {
      const { devices } = await this.status();
      const pending = devices.find(d => d.id === device.id && d.pending);
      requireValid(pending && pending.publicKey === device.publicKey && pending.web === device.web, 409);
      pending.approvedBy = this.id;
      const target = trustOperator ? devices.find(d => d.id === this.id) : pending;
      body.routes = await Promise.all(services.map(service => this.#route(devices, target, service)));
    }
    if (sidebar) {
      const { state, revision } = await this.read(0);
      requireValid(!Object.hasOwn(state.devices, device.id), 409);
      state.devices[device.id] = device.name;
      await transform?.(state, device);
      body.revision = revision;
      body.epoch = this.#epoch;
      body.key = await this.#wrap(device, "key/" + body.epoch, this.#secret);
      body.box = await seal(this.#key, "sidebar/" + body.epoch + "/" + (revision + 1), state);
    }
    if (offer) {
      const id = random();
      body.grant = { id, box: await this.#wrap(device, "grant/" + id, offer) };
    }
    await this.#request("approve", body);
  }

  async offer(grant, issuedBy) {
    if (issuedBy !== undefined) requireValid(issuedBy === await fingerprint(grant.sender), 403);
    return this.#unwrap(grant, "grant/" + grant.id);
  }

  accept(id) {
    return this.#request("accept", { id });
  }

  async read(revision, signal) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const deadline = setTimeout(cancel, 30000);
    signal?.addEventListener("abort", cancel, { once: true });
    let result, raw;
    try {
      const response = await fetch(this.origin + "/v1/read", {
        method: "POST", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/octet-stream, application/json",
          Authorization: "Bearer " + this.#credentials.access,
        },
        body: JSON.stringify({ revision, wait: !!signal }),
        signal: controller.signal,
      });
      requireValid(response.ok, response.status);
      if (response.status === 204) return null;
      if (response.headers.get("content-type")?.startsWith("application/octet-stream")) {
        const rev = Number(response.headers.get("x-connect-revision"));
        const epoch = Number(response.headers.get("x-connect-epoch"));
        const sender = response.headers.get("x-connect-key-sender");
        const box = response.headers.get("x-connect-key-box");
        requireValid(Number.isSafeInteger(rev) && Number.isSafeInteger(epoch) && sender && box);
        result = { revision: rev, epoch, key: { sender, box } };
        raw = new Uint8Array(await response.arrayBuffer());
      } else {
        result = await response.json();
      }
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
    }
    requireValid(Number.isSafeInteger(result.revision) && result.revision > revision, 409);
    await this.#unlock(result);
    const purpose = "sidebar/" + result.epoch + "/" + result.revision;
    const state = raw ? await openRaw(this.#key, purpose, raw) : await open(this.#key, purpose, result.box);
    requireValid(Object.hasOwn(state.devices, this.id) && state.items && typeof state.items === "object");
    return { revision: result.revision, state };
  }

  async write(revision, state) {
    const raw = await sealRaw(this.#key, "sidebar/" + this.#epoch + "/" + (revision + 1), state);
    requireValid(raw.length <= 12 * 1024 * 1024, 413);
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 30000);
    let fallback = false;
    try {
      const response = await fetch(this.origin + "/v1/write", {
        method: "POST", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Connect-Revision": String(revision),
          Authorization: "Bearer " + this.#credentials.access,
        },
        body: raw,
        signal: controller.signal,
      });
      if (response.status === 415) fallback = true;
      else requireValid(response.ok, response.status);
    } finally {
      clearTimeout(deadline);
    }
    if (fallback) {
      const box = encode(raw);
      requireValid(box.length <= 16 * 1024 * 1024, 413);
      await this.#request("write", { revision, box });
    }
  }

  async remove(id, transform) {
    const { devices, recoveryKey } = await this.status();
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
    const recovery = recoveryKey && { id: await fingerprint(recoveryKey), publicKey: recoveryKey };
    requireValid(!recovery || state.recovery === recovery.id, 409);
    const box = await seal(await aes(secret), "sidebar/" + epoch + "/" + (revision + 1), state);
    await this.#request("remove", { id, revision, box, keys,
      recovery: recovery && { id: recovery.id, box: await this.#wrap(recovery, "key/" + epoch, secret) } });
  }

  // A manager that reads the sidebar replaces the account's recovery key. The
  // result is shown once and never stored. Connect cannot use it on its own.
  async createRecoveryKey(collect) {
    const current = await this.status();
    requireValid(current.status === "connected" && current.manager && current.sidebar, 403);
    const previous = current.recoveryKey ? await fingerprint(current.recoveryKey) : null;
    const code = crypto.getRandomValues(new Uint8Array(16));
    const { proof, key } = await recoverySecrets(this.origin, code);
    const pair = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
    const publicKey = encode(await crypto.subtle.exportKey("raw", pair.publicKey));
    const reader = { id: await fingerprint(publicKey), publicKey };
    const privateKey = encode(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const { state, revision } = await this.read(0);
    state.recovery = reader.id;
    const epoch = this.#epoch;
    await this.#request("recovery", {
      previous, proof, publicKey, epoch, revision,
      privateKey: await seal(key, "recovery/" + reader.id, { privateKey, extra: await collect?.(state) }),
      key: await this.#wrap(reader, "key/" + epoch, this.#secret),
      box: await seal(this.#key, "sidebar/" + epoch + "/" + (revision + 1), state),
    });
    return Array.from(code, b => b.toString(16).padStart(2, "0")).join("").match(/.{4}/g).join("-");
  }

  // On a pending device signed in to the same account, the key restores the
  // sidebar and device management once, but no host session or invitation.
  // Errors: 403 wrong key, 404 none, 429 locked, 409 changed meanwhile.
  async recover(text, transform) {
    const { proof, key } = await recoverySecrets(this.origin, recoveryCode(text));
    const found = await this.#request("recover", { proof });
    const { epoch, revision } = found;
    const id = await fingerprint(found.recovery.publicKey);
    const saved = await open(key, "recovery/" + id, found.recovery.box);
    const privateKey = await crypto.subtle.importKey("pkcs8", decode(saved.privateKey), curve, false, ["deriveBits"]);
    const { sender } = found.key;
    const secret = await open(await this.#wrappingKey(sender, await fingerprint(sender), id, privateKey),
      "key/" + epoch, found.key.box);
    requireValid(typeof secret === "string" && decode(secret).length === 32);
    const sidebar = await aes(secret);
    const state = await open(sidebar, "sidebar/" + epoch + "/" + revision, found.box);
    requireValid(state.recovery === id && state.devices && !Object.hasOwn(state.devices, this.id));
    state.devices[this.id] = this.name;
    delete state.recovery;
    const self = { id: this.id, publicKey: this.#credentials.publicKey };
    await transform?.(state, { ...self, name: this.name }, saved.extra);
    await this.#request("recover", {
      proof, epoch, revision, key: await this.#wrap(self, "key/" + epoch, secret),
      box: await seal(sidebar, "sidebar/" + epoch + "/" + (revision + 1), state),
    });
    return this.status();
  }
}
