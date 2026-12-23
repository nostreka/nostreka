// SPDX-License-Identifier: MPL-2.0
export const chunkSize = 2 * 1024 * 1024;

const changed = () => Object.assign(new Error("File changed."), { status: 409 });

export function downloadStream(call, { path, size, revisionId, dataless }, progress) {
  // Fetching a placeholder may change its revision on the first read.
  let offset = 0, etag = dataless ? undefined : JSON.stringify(revisionId);
  return new ReadableStream({
    async pull(controller) {
      if (!offset && dataless) {
        const placeholder = await call("spaceFilesStat", { path });
        if (placeholder.revisionId !== revisionId) throw changed();
      }
      if (offset === size) {
        // The last range can change in place after its ETag was issued. Also check empty files.
        const current = await call("spaceFilesStat", { path });
        if (current.size !== size || (etag && JSON.stringify(current.revisionId) !== etag)) throw changed();
        return controller.close();
      }
      const length = Math.min(chunkSize, size - offset);
      const chunk = await call("spaceFilesDownloadChunk", { path, offset, length });
      const bytes = chunk.bytes;
      if (bytes.length !== length || !chunk.etag || (etag && chunk.etag !== etag)) throw changed();
      etag = chunk.etag;
      offset += length;
      controller.enqueue(bytes);
      progress?.(offset);
    },
  });
}
