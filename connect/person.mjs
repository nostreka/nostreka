// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from "node:crypto";

// A person pair uses one binary relay socket. It never joins either account’s
// control room. Bind every envelope to the grant and both fresh session nonces.
export function personLink(client, { pair, token, peer }, current, ready, receive) {
  const socket = new WebSocket(client.origin.replace(/^http/, "ws") + "/v1/relay");
  socket.binaryType = "arraybuffer";
  const nonce = randomBytes(32).toString("base64url");
  let remote;
  const active = () => current() && socket.readyState === WebSocket.OPEN;
  const close = () => socket.close();
  async function send(message) {
    if (!active() || !remote) return;
    const box = await client.wrap(peer, `${pair}/${nonce}/${remote}`, message);
    if (!active()) return;
    socket.send(Buffer.from(box, "base64url"));
    return true;
  }
  socket.onopen = () => {
    if (!active()) return close();
    socket.send(JSON.stringify({ id: pair, token, nonce }));
  };
  socket.onmessage = async ({ data }) => {
    try {
      if (!active()) return close();
      if (!remote) {
        if (typeof data !== "string" || !/^[\w-]{43}$/.test(data) || data === nonce) return close();
        remote = data;
        return await ready();
      }
      if (!(data instanceof ArrayBuffer) || data.byteLength > 32768) return close();
      const box = Buffer.from(data).toString("base64url");
      const message = await client.unwrap({ sender: peer.publicKey, box }, `${pair}/${remote}/${nonce}`);
      if (active()) await receive(message);
    } catch { close(); }
  };
  socket.onerror = close;
  return { close, get closed() { return socket.readyState >= WebSocket.CLOSING; },
    send: message => send(message).catch(close) };
}
