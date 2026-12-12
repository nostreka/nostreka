// SPDX-License-Identifier: MPL-2.0

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const file = PathUtils.join(PathUtils.profileDir, "nostreka-connect.json");

function encode(bytes) {
  return ChromeUtils.base64URLEncode(bytes, { pad: false });
}

function decode(string) {
  return new Uint8Array(ChromeUtils.base64URLDecode(string, { padding: "reject" }));
}

function random(size) {
  return crypto.getRandomValues(new Uint8Array(size));
}

async function digest(value) {
  return encode(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

function serverOrigin(value) {
  const url = new URL(value.trim());
  const local = url.protocol === "http:" && url.hostname === "127.0.0.1";
  if (
    (!local && url.protocol !== "https:") ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error("Enter an HTTPS origin without a path or credentials.");
  }
  return url.origin;
}

async function keyFrom(raw) {
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(key, purpose, value) {
  const iv = random(12);
  const bytes = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(purpose) },
    key,
    encoder.encode(JSON.stringify(value))
  );
  const box = new Uint8Array(iv.length + bytes.byteLength);
  box.set(iv);
  box.set(new Uint8Array(bytes), iv.length);
  return encode(box);
}

async function open(key, purpose, value) {
  const box = decode(value);
  const bytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: box.subarray(0, 12), additionalData: encoder.encode(purpose) },
    key,
    box.subarray(12)
  );
  return JSON.parse(decoder.decode(bytes));
}

export function pairingCode() {
  // 120 random bits, grouped for manual entry on the approving computer.
  return Array.from(random(24), (byte) => codeAlphabet[byte & 31])
    .join("")
    .match(/.{6}/g)
    .join("-");
}

async function invitation(origin, code) {
  const value = code.toUpperCase().replace(/[-\s]/g, "");
  if (value.length !== 24 || Array.from(value).some((c) => !codeAlphabet.includes(c))) {
    throw new Error("Invalid pairing code.");
  }
  // The service only sees the ticket. It cannot derive the key that wraps the sidebar key.
  const input = await crypto.subtle.importKey("raw", encoder.encode(value), "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(origin),
      info: encoder.encode("nostreka-connect/invitation/1"),
    },
    input,
    512
  );
  return { ticket: encode(bits.slice(0, 32)), wrap: await keyFrom(bits.slice(32)) };
}

async function request(origin, path, token, body, signal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = setTimeout(cancel, 30000);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const response = await fetch(origin + "/v1/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error("Connect returned " + response.status);
      error.status = response.status;
      throw error;
    }
    return response.status === 200 ? await response.json() : null;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}

function vault() {
  return Cc["@mozilla.org/security/sdr;1"].getService(Ci.nsISecretDecoderRing);
}

export class Connect {
  #access;
  #secret;
  #key;
  #protected;

  static async load() {
    if (!(await IOUtils.exists(file))) return null;
    const { credentials, local } = await IOUtils.readJSON(file);
    const { origin, access, secret } = JSON.parse(vault().decryptString(credentials));
    const client = await Connect.#create(origin, access, secret);
    client.#protected = credentials;
    return { client, local: await open(client.#key, "local/" + client.id, local) };
  }

  static async #create(origin, access, secret) {
    const client = new Connect();
    client.origin = serverOrigin(origin);
    client.id = await digest(access);
    client.#access = access;
    client.#secret = secret;
    client.#key = await keyFrom(decode(secret));
    return client;
  }

  static async start(server, setup, initial) {
    const client = await Connect.#create(server, encode(random(32)), encode(random(32)));
    const box = await seal(client.#key, "sidebar/1", initial(client.id));
    await request(client.origin, "start", setup.trim(), { device: client.id, box });
    return client;
  }

  static async join(server, code, signal) {
    const origin = serverOrigin(server);
    const access = encode(random(32));
    const device = await digest(access);
    const { ticket, wrap } = await invitation(origin, code);
    const deadline = Date.now() + 300000;
    while (!signal.aborted && Date.now() < deadline) {
      let response;
      try {
        response = await request(origin, "claim", ticket, { device }, signal);
      } catch (error) {
        if (error.status !== 404) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1800));
        continue;
      }
      const invite = await open(wrap, "invite/" + origin, response.box);
      const client = await Connect.#create(origin, access, invite.secret);
      return { client, offer: invite.offer };
    }
    throw new Error("Pairing expired.");
  }

  async invite(code, offer) {
    const { ticket, wrap } = await invitation(this.origin, code);
    const box = await seal(wrap, "invite/" + this.origin, { secret: this.#secret, offer });
    await request(this.origin, "invite", this.#access, { ticket: await digest(ticket), box });
  }

  async save(local) {
    this.#protected ??= vault().encryptString(
      JSON.stringify({ origin: this.origin, access: this.#access, secret: this.#secret })
    );
    await IOUtils.writeJSON(
      file,
      {
        credentials: this.#protected,
        local: await seal(this.#key, "local/" + this.id, local),
      },
      { tmpPath: file + ".tmp" }
    );
    await IOUtils.setPermissions(file, 0o600);
  }

  async read(revision, signal) {
    const result = await request(
      this.origin,
      "read",
      this.#access,
      { revision, wait: !!signal },
      signal
    );
    if (!result) return null;
    if (!Number.isSafeInteger(result.revision) || result.revision <= revision) {
      throw new Error("Outdated sidebar.");
    }
    return {
      revision: result.revision,
      state: await open(this.#key, "sidebar/" + result.revision, result.box),
    };
  }

  async write(revision, state) {
    const box = await seal(this.#key, "sidebar/" + (revision + 1), state);
    await request(this.origin, "write", this.#access, { revision, box });
  }

  async remove(device) {
    const { state, revision } = await this.read(0);
    delete state.devices[device];
    if (state.approvals) delete state.approvals[device];
    const box = await seal(this.#key, "sidebar/" + (revision + 1), state);
    await request(this.origin, "remove", this.#access, { device, revision, box });
  }

  static forget() {
    return IOUtils.remove(file, { ignoreAbsent: true });
  }
}
