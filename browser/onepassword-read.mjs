// SPDX-License-Identifier: MPL-2.0
// One read from 1Password in a thread of its own. The session, the key and any
// value end with it. It never sends a request that onepassword.mjs has not
// recorded first.
import { parentPort, workerData } from "node:worker_threads";

const { key, login, sdk } = workerData;
const send = globalThis.fetch, asking = [];
// Nothing leaves this thread any more once `ended` is set.
let ended = false, limited = false, offline = false, denied = false;
parentPort.on("message", allowed => asking.shift()(allowed));

// After a 421 Node's fetch has already sent the request again by itself.
function repeated() {
  ended = offline = true;
  parentPort.postMessage({ repeated: true });
}

globalThis.fetch = async (input, init) => {
  // The library may retry after a 429 or a 421.
  if (!ended) {
    const allowed = await new Promise(resolve => {
      asking.push(resolve);
      parentPort.postMessage({ request: true });
    });
    if (!allowed) ended = limited = true;
  }
  if (ended) throw new TypeError("No more requests.");
  let response;
  try {
    // A followed redirect would be a request that nobody counted.
    response = await send(input, { ...init, redirect: "error" });
  } catch (error) {
    offline = true;
    // The repeated request has no body left to send, so fetch fails instead of returning the 421.
    if (error.cause?.code === "UND_ERR_REQ_CONTENT_LENGTH_MISMATCH") repeated();
    throw error;
  }
  if (response.status === 421) repeated();
  if (response.status === 429) {
    ended = limited = true;
    parentPort.postMessage({ paused: ["retry-after", "ratelimit-reset"].map(name => response.headers.get(name)) });
  }
  denied ||= [401, 403].includes(response.status);
  offline ||= response.status >= 500;
  return response;
};

// Keep only what matching needs. A saved address can carry a name, a token or a path.
function website({ url, autofillBehavior: rule }) {
  if (!url || rule === "Never") return [];
  const address = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(url) ? url : `https://${url}`);
  return address?.protocol === "https:" ? [{ origin: address.origin, anywhere: rule === "AnywhereOnWebsite" }] : [];
}

async function read(client) {
  if (login) {
    const { fields } = await client.items.get(login.vault, login.id);
    const value = id => fields.find(field => field.id === id)?.value;
    const otp = fields.find(field => field.fieldType === "Totp" && field.details?.type === "Otp");
    return { values: { username: value("username"), password: value("password"), otp: otp?.details.content.code } };
  }
  const vaults = await client.vaults.list(), logins = [];
  for (const vault of vaults) {
    for (const item of await client.items.list(vault.id)) {
      if (item.category !== "Login" || item.state !== "active") continue;
      const websites = item.websites.flatMap(website);
      if (websites.length) logins.push({ vault: vault.id, id: item.id, title: item.title, websites });
    }
  }
  return { vaults: vaults.map(vault => vault.title), logins };
}

let client;
try {
  const { createClient } = await import(sdk);
  try {
    client = await createClient({ auth: key, integrationName: "Nostreka Browser", integrationVersion: "1.0.0" });
    parentPort.postMessage(await read(client));
  } catch (error) {
    const kind = error?.constructor?.name;
    if (kind === "RateLimitExceededError" && !limited) {
      limited = true;
      parentPort.postMessage({ paused: [] });
    }
    // The message of the error can name the account or the item. It stays here.
    parentPort.postMessage({ problem: limited ? "limit" : offline ? "offline" :
      denied || !client || kind === "AuthExpiredError" ? "key" : "offline" });
  }
} catch {
  parentPort.postMessage({ problem: "offline" });
}
