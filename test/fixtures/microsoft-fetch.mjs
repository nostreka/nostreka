// SPDX-License-Identifier: MPL-2.0
// Sends this process's requests for Microsoft's hosts to the fake at FAKE_MICROSOFT.
// Imported before the home by tests, or with `node --import` in a separate process.
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Writable } from "node:stream";

const root = process.env.NOSTREKA_TEST_STAGE ?? new URL("../../build/seszat/", import.meta.url).href;
const hosts = new Set(["login.microsoftonline.com", "graph.microsoft.com", "api.onedrive.com", "my.microsoftpersonalcontent.com"]);
const undici = createRequire(new URL("tet/main.mjs", root))("undici");

for (const target of [globalThis, undici]) {
  const real = target.fetch;
  target.fetch = (input, init = {}) => {
    const url = new URL(input?.url ?? input);
    if (!hosts.has(url.hostname)) return real(input, init);
    if (url.protocol !== "https:") throw new Error(`Not HTTPS: ${url.origin}`);
    const { dispatcher, ...rest } = init; // The home's guard accepts only public addresses.
    return real(`${process.env.FAKE_MICROSOFT}/${url.hostname}${url.pathname}${url.search}`, rest);
  };
}

if (process.env.FAKE_FULL_DISK) {
  fs.createWriteStream = () => new Writable({ write(chunk, encoding, done) {
    done(Object.assign(new Error("No space"), { code: "ENOSPC", syscall: "write" }));
  } });
  syncBuiltinESMExports();
}
