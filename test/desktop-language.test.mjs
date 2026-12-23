// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { get } from "node:http";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { pages } from "../build/seszat/client/pages.mjs";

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
