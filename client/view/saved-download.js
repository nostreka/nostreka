// SPDX-License-Identifier: MPL-2.0
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// The browser can spool the stream to disk. Offer the download only after checking the whole version.
export function savedDownload(read) {
  const digest = sha256.create();
  let offset = 0, expected, size;
  const stream = new ReadableStream({
    async pull(controller) {
      const part = await read(offset);
      if (!offset) {
        expected = part.sha256;
        size = part.size;
      }
      const bytes = Uint8Array.fromBase64(part.base64);
      if (!Number.isSafeInteger(size) || part.offset !== offset || part.size !== size || part.sha256 !== expected ||
          offset + bytes.length > size || (!bytes.length && offset !== size)) throw new Error("Incomplete download.");
      digest.update(bytes);
      controller.enqueue(bytes);
      offset += bytes.length;
      if (offset === size) {
        if (bytesToHex(digest.digest()) !== expected) throw new Error("File verification failed.");
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/octet-stream" } }).blob();
}
