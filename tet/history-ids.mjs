// SPDX-License-Identifier: MPL-2.0
// The library identity of files that Tet imported from its own history. Their original IDs repeat between messages.
// Stored deliveries and deletions use these hashes, so the inputs must never change.
import { createHash } from "node:crypto";

const hash = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export function archiveAttachment({ source, environmentId, threadId, messageId, fileId }) {
  const thread = JSON.stringify({ source, environmentId, threadId });
  return { environmentId: `${source}:${environmentId}`, attachmentId: hash(["archive", thread, messageId, fileId]) };
}

// `id` is the one in tet_job_files, with its "job-" prefix.
export const jobSourceKey = (threadId, eventId, id) => hash(["job", threadId, eventId, id]);
