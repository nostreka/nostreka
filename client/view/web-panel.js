// SPDX-License-Identifier: MPL-2.0
import { remoteProviders } from "../remote-providers.mjs";

// Each encrypted channel accepts one proof. A new window needs a new channel,
// but reading settings on the old one keeps working after the deadline.
export function webPanel(computers, unlock, id, notify, lost) {
  const lifetime = new AbortController();
  let connection, opening, challenge, until, timer, proving, signingIn;

  function connect() {
    connection?.abort();
    connection = new AbortController();
    const stop = AbortSignal.any([connection.signal, lifetime.signal]);
    opening = computers.open(id, stop, lost).then(channel => {
      stop.throwIfAborted();
      return remoteProviders(channel, state => {
        if (!stop.aborted && until > Date.now()) notify(state);
      });
    });
    return opening;
  }

  async function prove() {
    if (!computers.authorized) await unlock(lifetime.signal);
    lifetime.signal.throwIfAborted();
    const panel = await (challenge ? opening : connect());
    if (!challenge) challenge = (await panel.request("capabilities")).challenge;
    const proof = await computers.proof(id, challenge);
    challenge = undefined;
    const result = await panel.request("capabilities", {}, proof);
    lifetime.signal.throwIfAborted();
    until = result.criticalUntil;
    if (!(until > Date.now())) throw new Error("Sign-in window ended.");
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (signingIn) notify({ instanceId: signingIn, phase: "failed" });
      signingIn = null;
    }, until - Date.now());
  }

  function authorize() {
    if (until > Date.now()) return Promise.resolve();
    return proving ??= prove().finally(() => { proving = null; });
  }

  return {
    get criticalUntil() { return until; },
    close() { lifetime.abort(); clearTimeout(timer); },
    async authorize() {
      try { await authorize(); return true; }
      catch (error) { if (error.name === "AbortError") return false; throw error; }
    },
    async request(method, input) {
      lifetime.signal.throwIfAborted();
      if (method.startsWith("provider.auth.") || method === "server.acceptAcpRegistryUrlAuth") await authorize();
      const panel = await (opening ?? connect());
      if (method === "provider.auth.subscribe") signingIn = input.instanceId;
      const result = await panel.request(method, input);
      if (method === "capabilities") challenge = result.challenge;
      return result;
    },
  };
}
