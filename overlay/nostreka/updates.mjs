// SPDX-License-Identifier: MPL-2.0
import { X509Certificate } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";

const host = process.env.NOSTREKA_UPDATE_HOST;
const file = process.env.NOSTREKA_UPDATE_CERT;
const target = "engine/toolkit/mozapps/update/updater/nostreka.der";

if (host || file) {
  if (!host || !file || !/^[a-z0-9.-]+(:[0-9]{1,5})?$/i.test(host) ||
      host.split(":")[0].split(".").some(label => !label || label.startsWith("-") || label.endsWith("-")) ||
      !URL.canParse(`https://${host}`) || new URL(`https://${host}`).port === "0" ||
      /^updates\.invalid\.?(:|$)/i.test(host)) {
    throw new Error("Provide both NOSTREKA_UPDATE_HOST (host[:port]) and NOSTREKA_UPDATE_CERT (public DER file).");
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
