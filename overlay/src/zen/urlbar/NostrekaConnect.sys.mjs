// SPDX-License-Identifier: MPL-2.0
// The same client runs in browser chrome and in the host owner's local tool.
const { setTimeout, clearTimeout } = typeof ChromeUtils === "undefined"
  ? globalThis : ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
const utf8 = new TextEncoder();
const decodeText = new TextDecoder("utf-8", { fatal: true });
const curve = { name: "ECDH", namedCurve: "P-256" };
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));

function encode(bytes) {
  return typeof ChromeUtils === "undefined"
    ? Buffer.from(bytes).toString("base64url")
    : ChromeUtils.base64URLEncode(bytes, { pad: false });
}

function decode(bytes) {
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

function phrase(id) {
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

async function seal(key, purpose, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(purpose) },
    key, utf8.encode(JSON.stringify(value)));
  const result = new Uint8Array(12 + body.byteLength);
  result.set(iv);
  result.set(new Uint8Array(body), 12);
  return encode(result);
}

async function open(key, purpose, box) {
  const data = decode(box);
  const bytes = await crypto.subtle.decrypt({
    name: "AES-GCM", iv: data.subarray(0, 12), additionalData: utf8.encode(purpose),
  }, key, data.subarray(12));
  return JSON.parse(decodeText.decode(bytes));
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

  static async begin(server, name, signal, { operator = false, webOrigin } = {}) {
    const origin = serverOrigin(server);
    const pair = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
    const publicKey = encode(await crypto.subtle.exportKey("raw", pair.publicKey));
    const privateKey = encode(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const client = await Connect.restore({ origin, name, publicKey, privateKey, access: random() });
    if (webOrigin !== undefined) requireValid(operator && serverOrigin(webOrigin) === webOrigin);
    const result = await client.#request("link", { name, publicKey, operator, webOrigin }, signal);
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

  async #wrappingKey(peer, sender, recipient) {
    const other = await crypto.subtle.importKey("raw", decode(peer), curve, false, []);
    const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: other }, this.#privateKey, 256);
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

  async approve(device, { sidebar, offer, trustOperator = false }) {
    const body = { id: device.id, trustOperator };
    if (sidebar) {
      const { state, revision } = await this.read(0);
      requireValid(!Object.hasOwn(state.devices, device.id), 409);
      state.devices[device.id] = device.name;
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
    const result = await this.#request("read", { revision, wait: !!signal }, signal);
    if (!result) return null;
    requireValid(Number.isSafeInteger(result.revision) && result.revision > revision, 409);
    await this.#unlock(result);
    const state = await open(this.#key, "sidebar/" + result.epoch + "/" + result.revision, result.box);
    requireValid(Object.hasOwn(state.devices, this.id) && state.items && typeof state.items === "object");
    return { revision: result.revision, state };
  }

  async write(revision, state) {
    const box = await seal(this.#key, "sidebar/" + this.#epoch + "/" + (revision + 1), state);
    await this.#request("write", { revision, box });
  }

  async remove(id) {
    const { devices } = await this.status();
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
    const epoch = this.#epoch + 1;
    const secret = random();
    const keys = await Promise.all(remaining.map(async device => ({
      id: device.id, box: await this.#wrap(device, "key/" + epoch, secret),
    })));
    const box = await seal(await aes(secret), "sidebar/" + epoch + "/" + (revision + 1), state);
    await this.#request("remove", { id, revision, box, keys });
  }
}
