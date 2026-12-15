// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { connectRoute } from "./transport.mjs";

const opaque = (n = 32) => randomBytes(n).toString("base64url");

// Catches regressions in 48 KiB relay framing, batched ACKs, direct WebRTC ACKs, and failover replay after a lost direct ACK.
test("transport batches ACKs with 48 KiB relay frames, sends direct ACKs, and recovers from dropped direct ACKs", { timeout: 5000 }, async t => {
  const originalWS = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = originalWS; });

  const pairs = new Map();
  let relayBinaryCount = 0;
  let relayMaxChunk = 0;

  class FakeWS {
    static OPEN = 1;
    readyState = 0;
    binaryType = "arraybuffer";
    constructor() {
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(data) {
      if (typeof data === "string") {
        const req = JSON.parse(data);
        const slot = pairs.get(req.id) ?? [];
        slot.push({ ws: this, nonce: req.nonce });
        pairs.set(req.id, slot);
        if (slot.length === 2) {
          const [a, b] = slot;
          a.ws._peer = b.ws; b.ws._peer = a.ws;
          queueMicrotask(() => {
            a.ws.onmessage?.({ data: b.nonce });
            b.ws.onmessage?.({ data: a.nonce });
          });
        }
        return;
      }
      relayBinaryCount++;
      const bytes = new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength ?? data.length).slice();
      if (bytes.length > relayMaxChunk) relayMaxChunk = bytes.length;
      const peer = this._peer;
      if (peer && peer.readyState === 1) {
        queueMicrotask(() => peer.onmessage?.({ data: bytes.buffer }));
      }
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code: 1000 });
    }
  }
  globalThis.WebSocket = FakeWS;

  // 1. Relay path (native non-web route): 1.6 MiB message uses 48 KiB chunks and batched ACKs (far fewer than 2x frames).
  {
    relayBinaryCount = 0; relayMaxChunk = 0;
    const id = opaque(), secret = opaque();
    const base = { id, origin: "http://127.0.0.1:8765", token: opaque(), secret, web: false };
    const openA = Promise.withResolvers(), openB = Promise.withResolvers();
    const got = Promise.withResolvers();
    const chA = connectRoute({ ...base, side: "device" }, { Peer: null, onopen: openA.resolve });
    const chB = connectRoute({ ...base, side: "host" }, { Peer: null, onopen: openB.resolve });
    t.after(() => { chA.close(); chB.close(); });
    await Promise.all([openA.promise, openB.promise]);
    chB.onmessage = msg => got.resolve(msg);
    const before = relayBinaryCount;
    const payload = { text: "x".repeat(1600 * 1024) };
    await chA.send(payload);
    const received = await got.promise;
    assert.equal(received.text.length, payload.text.length);
    const framesRelayed = relayBinaryCount - before;
    // 1.6 MiB / 48 KiB = ~34 data frames; with 1:16 batched ACKs total frames must be <= 40 (vs 68 with 1:1 ACKs or 268 with 12 KiB).
    assert.ok(relayMaxChunk > 40 * 1024, `expected 48 KiB relay chunks, got max ${relayMaxChunk}`);
    assert.ok(framesRelayed <= 42, `expected batched ACKs (<=42 total frames), got ${framesRelayed}`);
  }

  // 2. Direct path with mock Peer: ACKs go direct (0 relay traffic) and lost direct ACK recovers cleanly on dropPeer().
  {
    const peers = [];
    let dropNextDirectFromHost = false;
    class MockPeer {
      iceGatheringState = "complete";
      connectionState = "new";
      constructor() { peers.push(this); }
      createDataChannel() {
        this._dc = {
          readyState: "connecting", binaryType: "arraybuffer",
          send: buf => {
            const other = peers.find(p => p !== this);
            if (this._isHost && dropNextDirectFromHost) {
              dropNextDirectFromHost = false;
              return; // simulate lost direct ACK right before link drop
            }
            if (other?._dc?.readyState === "open") {
              const copy = new Uint8Array(buf).slice().buffer;
              queueMicrotask(() => other._dc.onmessage?.({ data: copy }));
            }
          },
        };
        return this._dc;
      }
      async createOffer() { return { type: "offer", sdp: "mock-offer" }; }
      async createAnswer() { this._isHost = true; return { type: "answer", sdp: "mock-answer" }; }
      async setLocalDescription(desc) { this.localDescription = desc; }
      async setRemoteDescription(desc) {
        if (desc.type === "answer") {
          for (const p of peers) {
            p.connectionState = "connected";
            p._dc.readyState = "open";
            p._dc.onopen?.();
          }
        }
      }
      close() {
        this.connectionState = "closed";
        if (this._dc) this._dc.readyState = "closed";
      }
    }

    const id = opaque(), secret = opaque();
    const base = { id, origin: "http://127.0.0.1:8765", token: opaque(), secret, web: false };
    const directReady = Promise.withResolvers();
    const openA = Promise.withResolvers(), openB = Promise.withResolvers();
    const chA = connectRoute({ ...base, side: "device" }, { Peer: MockPeer, onopen: openA.resolve, onpath: p => { if (p === "direct") directReady.resolve(); } });
    const chB = connectRoute({ ...base, side: "host" }, { Peer: MockPeer, onopen: openB.resolve });
    t.after(() => { chA.close(); chB.close(); });
    await Promise.all([openA.promise, openB.promise, directReady.promise]);

    const received = [];
    let waitMsg = null;
    chB.onmessage = msg => { received.push(msg); waitMsg?.(); waitMsg = null; };

    const relayBefore = relayBinaryCount;
    const m1 = new Promise(r => { waitMsg = r; });
    await chA.send({ seq: 1, data: "a".repeat(200 * 1024) });
    await m1;
    await new Promise(r => setTimeout(r, 30));
    assert.equal(relayBinaryCount, relayBefore, "direct data and ACKs must not touch relay");

    // Now drop the direct ACK for seq:2, fail the direct peer, and verify replay clears window without duplicate delivery.
    dropNextDirectFromHost = true;
    const m2 = new Promise(r => { waitMsg = r; });
    await chA.send({ seq: 2 });
    await m2;
    await new Promise(r => setTimeout(r, 20));
    chA.relayOnly(true);
    const m3 = new Promise(r => { waitMsg = r; });
    await chA.send({ seq: 3 });
    await m3;
    assert.deepEqual(received.map(m => m.seq), [1, 2, 3]);
  }
});
