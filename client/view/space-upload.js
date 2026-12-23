// SPDX-License-Identifier: MPL-2.0
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { chunkSize } from "../space-download.mjs";

export async function uploadFile(call, path, file, progress, baseRevisionId = null) {
  const digest = sha256.create();
  let uploadId;
  try {
    ({ uploadId } = await call("spaceFilesUploadStart", { path, size: file.size, baseRevisionId }));
  } catch (error) {
    if (error.status !== 409 || baseRevisionId !== null) throw error;
    const entry = await call("spaceFilesStat", { path });
    if (entry.kind !== "file") throw error;
    return entry;
  }
  try {
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      const part = file.slice(offset, offset + chunkSize);
      digest.update(new Uint8Array(await part.arrayBuffer()));
      const ack = await call("spaceFilesUploadChunk", { uploadId, offset, file: part });
      if (ack.offset !== offset + part.size) throw new Error("Incomplete upload.");
      progress(ack.offset);
    }
    await call("spaceFilesUploadCommit", { uploadId, sha256: bytesToHex(digest.digest()) });
  } catch (error) {
    await call("spaceFilesUploadAbort", { uploadId }).catch(() => {});
    throw error;
  }
}
