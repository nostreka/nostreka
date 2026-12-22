// SPDX-License-Identifier: MPL-2.0
// Sends this process's requests for Microsoft's hosts to the fake at FAKE_MICROSOFT and gives the built-in a client ID.
// Imported before the home by tests, or with `node --import` in a separate process.
import { createRequire } from "node:module";

const root = process.env.NOSTREKA_TEST_STAGE ?? new URL("../../build/seszat/", import.meta.url).href;
const hosts = new Set(["login.microsoftonline.com", "graph.microsoft.com", "api.onedrive.com", "my.microsoftpersonalcontent.com"]);
const undici = createRequire(new URL("tet/main.mjs", root))("undici");
export const clientId = "11111111-2222-4333-8444-555555555555";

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

// The transfer command needs only the redirect.
if (!process.env.FAKE_MICROSOFT_COMMAND) {
  const { signIn } = await import(new URL("tet/integration-microsoft.mjs", root));
  signIn.clientId = clientId;
}
