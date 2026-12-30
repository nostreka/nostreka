// SPDX-License-Identifier: MPL-2.0
import { retryable, supportsRetry } from "../shared/file-ref.mjs";

export function canRetryJob(home, work, thread) {
  return !!thread && (thread.environmentId === home.environmentId ? !home.tetOnly && supportsRetry(home)
    : work.canRetryDelivery(thread.environmentId));
}

// Resolve the worker from a still-visible result, never from a caller-supplied worker or matter ID.
export async function retryJobDelivery({ home, work, conversation, deliveries }, matters, { ref, operationId }, signal) {
  const matter = matters.find(m => m.thread && (m.result === ref.messageId || m.replies?.some(r => r.result === ref.messageId)));
  if (!matter || !canRetryJob(home, work, matter.thread)) return;
  const { thread, spaceId } = matter;
  const cached = conversation.jobFiles(ref.threadId, [ref.messageId]).find(file => file.id === ref.fileId);
  if (!cached || cached.delivery?.operationId !== operationId || !retryable(deliveries?.receipt(thread, spaceId, cached) ?? cached)) return;
  const target = { threadId: thread.threadId, operationId };
  const result = thread.environmentId === home.environmentId
    ? await home.client.rpc("attachments.retryDelivery", target, signal)
    : await work.call(thread.environmentId, "retryFileDelivery", { space: spaceId, ...target }, signal);
  if (result?.ok === true) conversation.retried(ref, operationId);
  return result;
}
