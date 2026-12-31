// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";

// The conversation goes first. Its files follow only if the person chose them, and the home checks each one again. A client
// that names none keeps them all.
export async function deleteThread(pool, app, { environmentId, threadId, files = [], pending = [] }) {
  const chosen = files.length + pending.length > 0;
  await pool.dispatch({ environmentId, command: { type: "thread.delete", commandId: randomUUID(), threadId, ...(chosen && { deleteFiles: true }) } });
  if (!chosen) return { deleted: 0, kept: 0 };
  // By now the conversation is gone. A lost answer says nothing about its files, the home may have moved them already.
  return app.deleteThreadFiles({ environmentId, threadId, files, pending }).catch(() => ({ failed: true }));
}
