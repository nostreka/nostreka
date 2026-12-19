// SPDX-License-Identifier: MPL-2.0
export const chunkSize = 2 * 1024 * 1024;

export function downloadStream(call, { path, size, revisionId, dataless }, progress) {
  // Fetching a placeholder may change its revision on the first read.
  let offset = 0, etag = dataless ? undefined : JSON.stringify(revisionId);
  return new ReadableStream({
    async pull(controller) {
      if (offset === size) return controller.close();
      const length = Math.min(chunkSize, size - offset);
      const chunk = await call("spaceFilesDownloadChunk", { path, offset, length });
      const bytes = chunk.bytes;
      if (bytes.length !== length || !chunk.etag || (etag && chunk.etag !== etag)) throw new Error("File changed.");
      etag = chunk.etag;
      offset += length;
      controller.enqueue(bytes);
      progress?.(offset);
    },
  });
}
