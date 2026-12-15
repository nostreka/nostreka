// SPDX-License-Identifier: MPL-2.0
// A sidebar reader sees the encrypted collections, never a shared key for all
// of them. A grant is bound to the recipient and survives unrelated rotations.
export const collections = ["bookmarks", "history"];
const encode = bytes => ChromeUtils.base64URLEncode(bytes, { pad: false });
const decode = value => new Uint8Array(ChromeUtils.base64URLDecode(value, { padding: "reject" }));
const utf8 = new TextEncoder();
const limit = 96 * 1024 * 1024;
const invalid = () => { throw new Error("Invalid encrypted collection"); };

function checkSize(length) {
  if (length > limit) throw Object.assign(new Error("Collection too large"), { status: 413 });
}

async function transform(input, stream) {
  const reader = new Blob([input]).stream().pipeThrough(stream).getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return new Uint8Array(await new Blob(parts).arrayBuffer());
      size += value.byteLength;
      checkSize(size);
      parts.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

function purpose(name, generation, grant) {
  return ["places", "1", name, generation, grant].join("/");
}

async function cipher(secret) {
  const key = decode(secret);
  if (key.length !== 32) invalid();
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// Every write advances the epoch, so a pinned reader refuses an older box.
async function seal(client, name, field, { secret, binding, epoch, index }, data) {
  const access = Object.fromEntries(Object.entries(field.keys).map(([id, entry]) => [id, entry.grant]));
  const key = await cipher(secret);
  const context = purpose(name, field.generation, "data");
  const content = await client.sealPages(key, context, field, index, data);
  const bytes = utf8.encode(JSON.stringify({ access, binding, epoch: epoch + 1, ...content }));
  checkSize(bytes.length);
  const zipped = await transform(bytes, new CompressionStream("gzip"));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  field.iv = encode(iv);
  field.box = encode(await crypto.subtle.encrypt({
    name: "AES-GCM", iv, additionalData: utf8.encode(context),
  }, key, zipped));
}

// A rotation rebuilds every envelope. Stop before discarding fields written
// by a newer client, including fields inside the collection's sealed index.
function checkFields(value, allowed) {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw Object.assign(new Error("Update Nostreka to sync."), { status: 426 });
  }
}

async function open(client, name, field, secret) {
  checkFields(field, ["generation", "keys", "iv", "box", "pages", "recovery"]);
  const key = await cipher(secret);
  const context = purpose(name, field.generation, "data");
  const zipped = await crypto.subtle.decrypt({
    name: "AES-GCM", iv: decode(field.iv), additionalData: utf8.encode(context),
  }, key, decode(field.box));
  const bytes = await transform(zipped, new DecompressionStream("gzip"));
  const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  checkFields(record, ["access", "binding", "epoch", "data", "index"]);
  const { access, binding, epoch, data, index } = record;
  if (index ? !field.pages || data !== undefined : field.pages || data === undefined) invalid();
  if (!Number.isSafeInteger(epoch) || epoch < 1 || typeof binding !== "string" || !binding) invalid();
  // A sidebar-only client cannot insert its own recipient during a rotation.
  for (const [id, entry] of Object.entries(field.keys)) {
    checkFields(entry, ["grant", "sender", "box"]);
    if (!Object.hasOwn(access, id) || access[id] !== entry.grant) invalid();
  }
  return {
    data: index ? await client.openPages(key, context, field.pages, index) : data,
    index, secret, binding, epoch, generation: field.generation, iv: field.iv,
    rotate: Object.keys(access).length !== Object.keys(field.keys).length,
  };
}

export async function readCollection(client, name, field, previous) {
  const entry = field.keys[client.id];
  if (!entry) invalid();
  const secret = await client.unwrap(entry, purpose(name, field.generation, entry.grant));
  const opened = await open(client, name, field, secret);
  // The envelope and grant ID are visible to every sidebar reader. Only the
  // collection's readers know its binding. Pin it before sending local data.
  // A read result is a pin. Within one epoch only that exact box is accepted.
  if (previous && (opened.binding !== previous.binding || opened.epoch < previous.epoch ||
      (opened.epoch === previous.epoch && (field.generation !== previous.generation || field.iv !== previous.iv)))) {
    invalid();
  }
  return opened;
}

async function wrap(client, name, field, device, secret, grant = crypto.randomUUID()) {
  const box = await client.wrap(device, purpose(name, field.generation, grant), secret);
  field.keys[device.id] = { grant, sender: client.credentials().publicKey, box };
}

async function rotateKey(client, name, state, devices, opened, data) {
  const previous = state[name];
  const field = { generation: crypto.randomUUID(), keys: {} };
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  for (const [id, { grant }] of Object.entries(previous.keys)) {
    const device = devices.find(d => d.id === id && d.sidebar && !d.pending);
    if (!device || !Object.hasOwn(state.devices, id)) invalid();
    await wrap(client, name, field, device, secret, grant);
  }
  await seal(client, name, field, { secret, binding: opened?.binding ?? crypto.randomUUID(), epoch: opened?.epoch ?? 0 }, data);
  state[name] = field;
}

export async function writeCollection(client, name, state, devices, opened, data) {
  if (opened.rotate) return rotateKey(client, name, state, devices, opened, data);
  await seal(client, name, state[name], opened, data);
}

export async function grantCollection(client, name, state, device) {
  if (!collections.includes(name) || !Object.hasOwn(state.devices, device.id) || device.web || device.operator) invalid();
  let field = state[name];
  if (!field) {
    if (client.id !== device.id) invalid();
    field = state[name] = { keys: { [device.id]: { grant: crypto.randomUUID() } } };
    await rotateKey(client, name, state, [device], null, {});
    return;
  }
  if (field.keys[device.id]) return;
  const opened = await readCollection(client, name, field);
  if (opened.rotate) throw Object.assign(new Error("Refresh access"), { status: 409 });
  await wrap(client, name, field, device, opened.secret);
  await seal(client, name, field, opened, opened.data);
}

export async function revokeCollection(client, name, state, id, remaining) {
  const field = state[name];
  if (!field?.keys[id]) return;
  const opened = id !== client.id && field.keys[client.id] && await readCollection(client, name, field);
  delete field.keys[id];
  if (!Object.keys(field.keys).length) delete state[name];
  else if (opened) await rotateKey(client, name, state, remaining, opened, opened.data);
  // Neither a departing device nor a manager without access can issue the
  // next key. The first remaining reader rotates it before writing.
}

export async function recoveryKeys(client, state) {
  const extra = {};
  for (const name of collections) {
    const field = state[name];
    if (!field?.keys[client.id]) continue;
    const { rotate, secret } = await readCollection(client, name, field);
    if (!rotate) extra[name] = { generation: field.generation, secret };
  }
  return extra;
}

export async function restoreKeys(client, state, device, extra) {
  const missing = [];
  for (const name of collections) {
    const field = state[name];
    const key = extra?.[name];
    if (!field) continue;
    // A sidebar member can replace the collection and keep its generation.
    const opened = key && key.generation === field.generation && await open(client, name, field, key.secret).catch(error => {
      if (error.status === 426 || error.status === 413) throw error;
      return null;
    });
    if (!opened || opened.rotate) {
      missing.push(name);
      continue;
    }
    await wrap(client, name, field, device, key.secret);
    await seal(client, name, field, opened, opened.data);
  }
  return missing;
}

export function destination(value, allowLocal, excluded) {
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      excluded?.has(url.origin) ||
      (url.pathname === "/sign-in" && url.hash) ||
      url.searchParams.get("nostreka") === "1" ||
      url.pathname.startsWith("/api/nostreka/files/") ||
      (!allowLocal && /^(?:127\.|0\.0\.0\.0$|(?:.*\.)?localhost\.?$|\[::1?\]$|\[::ffff:7f)/i.test(url.hostname))
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

// Keep records added elsewhere in the gap where they arrived. A deliberate
// move among known siblings wins over an older order of those same siblings.
export function order(base, local, latest) {
  // Link each insertion after its anchor, including repeated anchors in latest.
  const known = new Set(base || []);
  const positions = new Map();
  const head = {};
  let tail = head;
  for (const id of local) {
    tail = tail.next = { id };
    if (!positions.has(id)) positions.set(id, tail);
  }
  let after = head;
  for (const id of latest || []) {
    if (positions.has(id)) after = positions.get(id);
    else if (!known.has(id)) {
      after = after.next = { id, next: after.next };
      positions.set(id, after);
    }
  }
  const result = [];
  for (let node = head.next; node; node = node.next) result.push(node.id);
  return result;
}
