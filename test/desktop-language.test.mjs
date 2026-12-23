// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { get } from "node:http";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { geckoPolicy, pages } from "../build/seszat/client/pages.mjs";

// The compressed copies are made at build time, before anyone chose a language. Serving one would bring back a page
// that follows the system while the rest of the app follows the choice.
test("every encoding of a desktop page names the app's language", async t => {
  const { origin, close } = await pages("en-PL");
  t.after(close);
  const read = (path, encoding) => new Promise((resolve, reject) =>
    get(origin + path, { headers: { "accept-encoding": encoding } }, response =>
      response.toArray().then(Buffer.concat).then(resolve, reject)).on("error", reject));
  for (const path of ["/index.html", "/file.html"]) {
    for (const [encoding, open] of [["br", brotliDecompressSync], ["gzip", gunzipSync], ["identity", bytes => bytes]]) {
      assert.match(open(await read(path, encoding)).toString(), /data-locale="en-PL"/, path + " " + encoding);
    }
  }
});

// The sandboxed viewer has no same-origin access and its servers match /gecko.html for CSP, so the app passes its
// language in the fragment.
test("the remote page viewer receives the app's language in the fragment and keeps its CSP", async t => {
  const { origin, close } = await pages("en-PL");
  t.after(close);
  const response = await new Promise((resolve, reject) => get(origin + "/gecko.html", resolve).on("error", reject));
  response.resume();
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-security-policy"], geckoPolicy);
  const source = readFileSync(new URL("../client/view/thread-media.jsx", import.meta.url), "utf8");
  assert.match(source, /src=\{`\.\/gecko\.html#lang=\$\{t\("en", "pl"\)\}`\}/);
});
