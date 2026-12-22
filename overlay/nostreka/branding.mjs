// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import pngToIco from "png-to-ico";
import sharp from "sharp";

// Surfer imports all brand directories and expects platform icons on every OS.
const dir = "configs/branding/nostreka";
await mkdir(`${dir}/content`, { recursive: true });
const logo = "nostreka/nostreka.svg";
for (const size of [16, 22, 24, 32, 48, 64, 128, 256, 512, 1024]) {
  const input = size <= 24 ? "nostreka/nostreka-small.svg" : logo;
  await sharp(input, { density: 768 }).resize(size).png().toFile(`${dir}/logo${size}.png`);
}
for (const name of ["logo.png", "logo-mac.png"]) {
  await copyFile(`${dir}/logo1024.png`, `${dir}/${name}`);
}
const icon = await pngToIco([16, 32, 48, 256].map(size => `${dir}/logo${size}.png`));
for (const name of ["firefox.ico", "firefox64.ico", "document.ico"]) {
  await writeFile(`${dir}/${name}`, icon);
}
if (process.platform === "darwin") {
  // Surfer makes firefox.icns itself, but takes the document icon from Firefox.
  const tile = (await readFile(logo, "utf8")).replace("<svg ", '<svg x="282" y="370" width="460" height="460" ');
  const page = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <path d="M192 32H632L872 272V952a40 40 0 0 1-40 40H192a40 40 0 0 1-40-40V72a40 40 0 0 1 40-40Z" fill="#fff" stroke="#c9ced6" stroke-width="8"/>
  <path d="M632 32V232a40 40 0 0 0 40 40H872Z" fill="#e3e6eb" stroke="#c9ced6" stroke-width="8" stroke-linejoin="round"/>
  ${tile}
</svg>`);
  const temporary = await mkdtemp(`${tmpdir()}/nostreka-`);
  const iconset = `${temporary}/document.iconset`;
  await mkdir(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    await sharp(page).resize(size).png().toFile(`${iconset}/icon_${size}x${size}.png`);
    await sharp(page).resize(size * 2).png().toFile(`${iconset}/icon_${size}x${size}@2x.png`);
  }
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", `${dir}/document.icns`]);
  await rm(temporary, { recursive: true });
}
await copyFile(logo, `${dir}/content/about-logo.svg`);
await copyFile(`${dir}/logo512.png`, `${dir}/content/about-logo-private.png`);
await copyFile(`${dir}/logo1024.png`, `${dir}/content/about-logo-private@2x.png`);
const wordmark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 176 42">
  <text x="0" y="33" font-family="sans-serif" font-weight="bold" font-size="32" fill="context-fill">Nostreka</text>
</svg>`;
for (const name of ["about-wordmark.svg", "firefox-wordmark.svg"]) {
  await writeFile(`${dir}/content/${name}`, wordmark);
}
