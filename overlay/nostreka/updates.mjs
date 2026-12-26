// SPDX-License-Identifier: MPL-2.0
import { X509Certificate } from "node:crypto";
import { appendFile, readFile, rm, writeFile } from "node:fs/promises";

const base = process.env.NOSTREKA_UPDATE_BASE_URL;
const file = process.env.NOSTREKA_UPDATE_CERT;
const channel = process.env.NOSTREKA_UPDATE_CHANNEL || "nostreka";
const target = "engine/toolkit/mozapps/update/updater/nostreka.der";
const mozconfig = "engine/mozconfig";
const brandingSource = "nostreka/firefox-branding.js";
const brandingTarget = "engine/browser/branding/nostreka/pref/firefox-branding.js";
const defaultIntervalPref = 'pref("app.update.interval", 3600);';
const customChannelPrefs = [
  'pref("app.update.interval", 300);',
  'pref("app.update.badgeWaitTime", 0);',
  'pref("app.update.backgroundMaxErrors", 20);',
].join("\n");

function validateChannel(value) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) || value === "default") {
    throw new Error("NOSTREKA_UPDATE_CHANNEL must match [a-z0-9][a-z0-9._-]{0,63} and must not be 'default'.");
  }
}

validateChannel(channel);

if (process.argv.includes("--mozconfig")) {
  if (channel !== "nostreka") {
    if (!base || !file) {
      throw new Error("Set NOSTREKA_UPDATE_BASE_URL and NOSTREKA_UPDATE_CERT when using a custom NOSTREKA_UPDATE_CHANNEL.");
    }
    await appendFile(mozconfig, `\n# Nostreka update channel override\n` +
      `ac_add_options --enable-update-channel=${channel}\n` +
      `export ACCEPTED_MAR_CHANNEL_IDS=${channel}\n` +
      `export MAR_CHANNEL_ID=${channel}\n` +
      `mk_add_options ACCEPTED_MAR_CHANNEL_IDS=${channel}\n` +
      `export MOZ_APP_REMOTINGNAME=nostreka-nostreka\n`);
  }
  process.exit(0);
}

if (base || file) {
  const url = URL.canParse(base) && new URL(base);
  if (!file || !url || !/^https:\/\/[a-zA-Z0-9.-]+(:[0-9]{1,5})?(\/[a-zA-Z0-9._~+-]+)*\/?$/.test(base) ||
      base.split("/").some(part => part === "." || part === "..") ||
      url.hostname.split(".").some(label => !label || label.startsWith("-") || label.endsWith("-")) ||
      url.port === "0" || url.hostname === "updates.invalid") {
    throw new Error("Provide NOSTREKA_UPDATE_BASE_URL (HTTPS directory) and NOSTREKA_UPDATE_CERT (public DER file).");
  }
  const der = await readFile(file);
  const cert = new X509Certificate(der);
  if (!cert.raw.equals(der) || cert.publicKey.asymmetricKeyType !== "rsa" ||
      cert.publicKey.asymmetricKeyDetails.modulusLength !== 4096) {
    throw new Error("Expected one RSA-4096 X.509 certificate in DER format.");
  }
  await writeFile(target, cert.raw);
} else {
  if (channel !== "nostreka") {
    throw new Error("Set NOSTREKA_UPDATE_BASE_URL and NOSTREKA_UPDATE_CERT when using a custom NOSTREKA_UPDATE_CHANNEL.");
  }
  await rm(target, { force: true });
}

let branding = await readFile(brandingSource, "utf8");
if (channel !== "nostreka") {
  if (!branding.includes(defaultIntervalPref)) {
    throw new Error(`Expected ${defaultIntervalPref} in ${brandingSource}.`);
  }
  branding = branding.replace(defaultIntervalPref, customChannelPrefs);
}
await writeFile(brandingTarget, branding);
