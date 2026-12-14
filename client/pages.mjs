// SPDX-License-Identifier: MPL-2.0
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";

// Only this opaque child may run a result's inline scripts. It has no connection to the view bridge.
export const previewPolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob:; " +
  "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; " +
  "frame-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

// Public, immutable UI files only. Pasting an address or loading an iframe
// confers no authority. All messages travel through registered native views.
export async function pages() {
  const assets = new Map();
  const types = { js: "text/javascript", css: "text/css", html: "text/html", woff2: "font/woff2" };
  const root = new URL("./view/", import.meta.url);
  for (const name of readdirSync(root)) {
    const type = types[name.split(".").pop()];
    if (typeof type === "string") assets.set("/" + name, { type, body: readFileSync(new URL(name, root)) });
  }
  const server = createServer((request, response) => {
    const path = request.url.split("?")[0];
    const asset = assets.get(path);
    if (request.method !== "GET" || request.headers.host !== "127.0.0.1:" + server.address().port || !asset) {
      response.writeHead(404);
      response.end();
      return;
    }
    const file = path === "/file.html";
    const csp = file ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; " +
      "frame-src 'self' blob:; worker-src blob:; font-src data:; media-src blob: data:;" :
      "script-src 'self'; style-src 'self'; frame-src 'self'; font-src 'self';";
    response.writeHead(200, {
      "Content-Type": asset.type + "; charset=utf-8",
      "Content-Security-Policy": path === "/preview.html" ? previewPolicy :
        "default-src 'none'; img-src 'self' blob: data:; base-uri 'none'; " +
        "frame-ancestors 'none'; form-action 'none'; " + csp,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin", "Cross-Origin-Opener-Policy": "same-origin",
    });
    response.end(asset.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { origin: "http://127.0.0.1:" + server.address().port,
    close() { server.close(); server.closeAllConnections(); } };
}
