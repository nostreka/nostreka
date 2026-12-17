// SPDX-License-Identifier: MPL-2.0
// Same implementation in a regular web page, the desktop broker and the operator.
const random = () => crypto.getRandomValues(new Uint8Array(32));
export const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
export const decode = value => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
// Only a confirmed v2 session may exchange descriptions or application data.
export function directPath(route, Peer, { signal, receive, up, down }) {
  const offerer = route.side === "device";
  let peer, data, attempt, negotiation, retry, disabled, closed, failures = 0;
  function drop() {
    clearTimeout(negotiation);
    clearTimeout(retry);
    const old = peer;
    peer = data = attempt = null;
    void old?.close();
    if (closed) return;
    if (old) down();
    if (offerer && Peer && !disabled) {
      const ms = Math.min(60000, 4000 * 2 ** Math.min(failures++, 4));
      retry = setTimeout(negotiate, ms * (0.75 + Math.random() / 2));
    }
  }
  async function negotiate(offer) {
    if (!Peer || disabled || closed || (offerer ? offer || peer : !offer)) return;
    if (peer) drop();
    const id = attempt = offer?.id ?? encode(random());
    try {
      const pc = peer = new Peer({ iceServers: route.stun ? [{ urls: route.stun }] : [], iceUseDefaultStunServer: false });
      negotiation = setTimeout(drop, 15000);
      const failed = () => { if (pc === peer) drop(); };
      pc.onconnectionstatechange = () => {
        if (["closed", "failed", "disconnected"].includes(pc.connectionState)) failed();
      };
      const dc = data = pc.createDataChannel("nostreka", { negotiated: true, id: 0 });
      dc.binaryType = "arraybuffer";
      dc.onmessage = event => { if (pc === peer) receive(event.data); };
      dc.onerror = dc.onclose = failed;
      dc.onopen = () => {
        if (pc !== peer) return;
        failures = 0;
        clearTimeout(negotiation);
        up();
      };
      if (offer) await pc.setRemoteDescription(offer.description);
      await pc.setLocalDescription(offer ? await pc.createAnswer() : await pc.createOffer());
      if (pc.iceGatheringState !== "complete") await new Promise(resolve => {
        const timer = setTimeout(resolve, 4000);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") { clearTimeout(timer); resolve(); }
        };
      });
      if (pc !== peer) return;
      const { type, sdp } = pc.localDescription;
      await signal({ id, description: { type, sdp } });
    } catch { if (id === attempt) drop(); }
  }
  return {
    start: () => negotiate(),
    drop,
    close() { closed = true; drop(); },
    onlyRelay(value) { disabled = !!value; if (disabled) drop(); else void negotiate(); },
    description(message) {
      if (!offerer && message.description?.type === "offer") void negotiate(message);
      else if (offerer && peer && message.id === attempt && message.description?.type === "answer") {
        const pc = peer;
        pc.setRemoteDescription(message.description).catch(() => { if (pc === peer) drop(); });
      }
    },
    send(frame) {
      if (data?.readyState !== "open") return false;
      try { data.send(frame.buffer); return true; } catch { drop(); return false; }
    },
  };
}

export function connectRoute(route, options = {}) {
  const { control, offer } = options;
  if (!control?.active || route.mode !== "control") throw new Error("Missing control channel.");
  return control.open(route, options, offer);
}
