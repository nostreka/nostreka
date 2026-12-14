// SPDX-License-Identifier: MPL-2.0
import { X509Certificate } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";

const base = process.env.NOSTREKA_UPDATE_BASE_URL;
const file = process.env.NOSTREKA_UPDATE_CERT;
const target = "engine/toolkit/mozapps/update/updater/nostreka.der";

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
  await rm(target, { force: true });
}
