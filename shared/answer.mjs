// SPDX-License-Identifier: MPL-2.0
import { fail } from "./seszat.mjs";

// Seszat 1.2.7 includes the file name in this detail and has no separate error code.
export function answerError(error) {
  if (error._tag === "OrchestrationV2DispatchCommandError" && error.commandType === "runtime-request.respond" &&
      /^Cannot read ".*"\. Attach a UTF-8 text file \(32 KiB total per response\)\.$/su.test(error.detail)) {
    fail(400, "Attach UTF-8 text files only, up to 32 KiB total per response.");
  }
  throw error;
}
