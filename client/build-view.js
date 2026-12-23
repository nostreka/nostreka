// SPDX-License-Identifier: MPL-2.0
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compress } from "./pages.mjs";

const outdir = resolve(process.argv[2]);
const viewer = resolve(process.argv[3]);
process.chdir(import.meta.dirname);
mkdirSync(outdir, { recursive: true });
// Installed Connect servers publish a fixed list of these files, so keep every name and add none.
copyFileSync("../overlay/src/zen/images/tet-small.svg", join(outdir, "tet-small.svg"));
for (const name of ["index.html", "file.html", "file.css", "file.js", "preview.html", "integration.js", "ui.js", "bridge.js"]) {
  copyFileSync(join("view", name), join(outdir, name));
}

// The sandbox has an opaque origin and no network access. Bundle the
// viewer's relative imports here so it needs neither CORS nor our bridge.
const embedded = join(outdir, "gecko.html");
{
  const html = readFileSync(join(viewer, "embedded.html"), "utf8");
  const script = html.match(/<script [^>]*src="(?:\.\/)?([\w.-]+\.js)"[^>]*><\/script>/);
  const style = html.match(/<link [^>]*href="(?:\.\/)?([\w.-]+\.css)"[^>]*>/);
  if (!script || !style) throw new Error("Expected a local viewer script and stylesheet");
  const { outputFiles } = await build({
    absWorkingDir: viewer, entryPoints: [script[1], style[1]], outdir, write: false,
    bundle: true, format: "esm", minify: true, loader: { ".svg": "dataurl" },
  });
  const asset = ext => outputFiles.find(file => file.path.endsWith(ext)).text;
  const icon = "data:image/svg+xml;base64," + readFileSync(join(viewer, "tabs.svg"), "base64");
  writeFileSync(embedded, html.replaceAll("./tabs.svg", icon)
    .replace(script[0], () => `<script type="module">${asset(".js")}</script>`)
    .replace(style[0], () => `<style>${asset(".css")}</style>`));
}

// Only the web page loads this. A Connect server from before it leaves it out.
await build({ absWorkingDir: import.meta.dirname, entryPoints: { browser: "browser-page.mjs" }, outdir,
  bundle: true, format: "esm", target: ["firefox140", "chrome130", "safari18"], minify: true });

// The web shell supplies its own bridge. Both entry points must share one dialog and access lifecycle.
const { metafile } = await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: ["view/app.js", "view/view.css"],
  outdir,
  bundle: true,
  format: "esm",
  splitting: true,
  jsx: "automatic",
  target: ["firefox140", "chrome130", "safari18"],
  minify: true,
  metafile: true,
  // Every browser the page supports reads woff2.
  loader: { ".woff2": "file", ".woff": "empty", ".ttf": "empty", ".svg": "dataurl" },
  external: ["./ui.js", "./bridge.js"],
});

const packages = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const match = input.match(/^(.+\/)?node_modules\/(?:@[^/]+\/)?[^/]+/);
  if (match) packages.add(match[0]);
}
const notices = [
  "T3 Code v0.1.16\n" + readFileSync("../seszat/T3-LICENSE", "utf8"),
  "Remote Tabs · Mozilla Public License 2.0\nhttps://github.com/nostreka/remote-tabs/tree/" + process.argv[4],
];
for (const dir of [...packages].sort()) {
  const { name, version } = JSON.parse(readFileSync(join(dir, "package.json")));
  const files = readdirSync(dir).filter(file => /^(licen[cs]e|copying|notice)(\..*)?$/i.test(file));
  if (!files.length) throw new Error("Missing license for " + name);
  notices.push(name + " " + version, ...files.map(file => readFileSync(join(dir, file), "utf8")));
}
writeFileSync(join(outdir, "../NOTICES"), notices.join("\n\n"));

// Both the desktop broker and the web host serve this bundle.
for (const name of readdirSync(outdir)) {
  if (!/\.(js|css|html|svg)$/.test(name)) continue;
  const file = join(outdir, name);
  const { gzip, br } = compress(readFileSync(file));
  writeFileSync(file + ".gz", gzip);
  writeFileSync(file + ".br", br);
}
