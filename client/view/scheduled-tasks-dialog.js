// SPDX-License-Identifier: MPL-2.0
import { dialog, el, request, t } from "./ui.js";
import { scheduledTasks } from "./scheduled-tasks.js";

export function scheduledTasksDialog({ computers, threadTitle, openThread, closed }) {
  const root = el("div");
  const box = dialog(t("Scheduled tasks", "Zaplanowane zadania"), root);
  box.className = "integration-dialog";
  const controller = new AbortController();
  box.addEventListener("close", () => { controller.abort(); closed(); }, { once: true });
  scheduledTasks(root, { computers, threadTitle, openThread, signal: controller.signal,
    call: (environmentId, params) => request("scheduledTasks", { environmentId, ...params }) });
}
