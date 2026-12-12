// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { copyFile, mkdir, writeFile } from "node:fs/promises";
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
await copyFile(logo, `${dir}/content/about-logo.svg`);
await copyFile(`${dir}/logo512.png`, `${dir}/content/about-logo-private.png`);
await copyFile(`${dir}/logo1024.png`, `${dir}/content/about-logo-private@2x.png`);
const wordmark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 176 42">
  <text x="0" y="33" font-family="sans-serif" font-weight="bold" font-size="32" fill="context-fill">Nostreka</text>
</svg>`;
for (const name of ["about-wordmark.svg", "firefox-wordmark.svg"]) {
  await writeFile(`${dir}/content/${name}`, wordmark);
}
