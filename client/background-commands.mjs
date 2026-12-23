// SPDX-License-Identifier: MPL-2.0

// A provider's description can be the entire shell command, including credentials.
// Only display a known executable, never its path, arguments or environment.
const programs = /^(?:[\w./-]*\/)?(node|npm|npx|pnpm|yarn|bun|deno|vite|next|python3?|ruby|go|cargo|java|dotnet|sleep|bash|sh|zsh)(?=\s|$)/;

export function backgroundCommands(thread) {
  const commands = [];
  for (const task of thread.pendingBackgroundTasks ?? []) {
    if (task.kind !== "command" || (task.sourceThreadId && task.sourceThreadId !== thread.id)) continue;
    const { taskId, runId, awaited } = task;
    const existing = commands.find(row => row.taskId === taskId && row.runId === runId);
    if (existing) {
      existing.ambiguous = true;
      continue;
    }
    const name = programs.exec(task.command || task.description || "")?.[1];
    commands.push({ taskId, runId, name, awaited });
  }
  return commands.length ? commands : undefined;
}

export async function controlCommand(host, row, { runId, taskId, action }, signal) {
  if (!host.ready || host.threads.get(row.id) !== row || row.recipient || row.readOnly ||
      !["stop", "inspect"].includes(action)) return { status: "failed" };
  const command = row.backgroundCommands?.find(item => item.runId === runId && item.taskId === taskId);
  if (!command) return { status: "finished" };
  if (!host.config.environment.capabilities.backgroundCommand) return { status: "update" };
  if (!runId || !taskId || command.ambiguous || command.awaited) return { status: "unsupported" };
  return host.client.rpc("orchestration.backgroundCommand", { threadId: row.id, runId, taskId, action }, signal);
}
