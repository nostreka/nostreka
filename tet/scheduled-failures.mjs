// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { fail, granted, liveRef, ownsThread } from "../shared/seszat.mjs";
import { listed, listThreads } from "./lineage.mjs";
import { verifyAccess } from "./jobs.mjs";

// The first subscription snapshot includes failures from while the home was away.
// Only return the routing line and occurrence identity over Connect, never the prompt or error.
export async function scheduledFailures(host, signal, restore) {
  const generation = await verifyAccess(host, undefined, signal);
  if (generation == null) fail(503, "Reconnect to the work host.");
  const rows = [];
  for await (const { tasks } of host.client.subscribe("scheduledTasks.subscribe", { includeFailures: true }, { signal })) {
    for (const task of tasks) {
      if (!task.enabled || !task.background || !task.failures?.length || !ownsThread(host, task)) continue;
      const [, label, project] = /^(Recovery project|Projekt naprawy): ([\w.-]+)\r?$/m.exec(task.prompt) ?? [];
      if (!project) continue;
      for (const { at, threadId, kind } of task.failures) {
        const id = threadId ?? task.threadId;
        if (!id || !["missed", "dispatch", "failed"].includes(kind)) continue;
        const key = createHash("sha256").update(JSON.stringify([host.environmentId, task.id, at])).digest("hex");
        if (restore && key !== restore) continue;
        rows.push({ key, pl: label === "Projekt naprawy", project, threadId: id, at, kind, schedule: task.id, title: task.title });
      }
    }
    break;
  }
  if (rows.length) {
    if (!rows.every(row => listed(host, row.threadId))) await listThreads(host);
    if (await verifyAccess(host, generation, signal) == null) fail(503, "Work access changed.");
    const visible = rows.filter(row => listed(host, row.threadId));
    if (!restore) return visible;
    if (visible.length) {
      await host.client.threads.unsettle(visible[0].threadId);
      return true;
    }
  }
  if (restore) fail(409, "The scheduled failure is no longer available.");
  return [];
}

export function scheduleRecovery(db, { readers, spaceOf, projectsIn, off, kata, changed, now }) {
  db.exec("CREATE TABLE IF NOT EXISTS tet_schedule_receipts (id TEXT PRIMARY KEY)");
  const seen = db.prepare("SELECT 1 FROM tet_schedule_receipts WHERE id=?");
  const done = db.prepare("INSERT OR IGNORE INTO tet_schedule_receipts VALUES (?)");
  let nextCheck = 0;
  return async signal => {
    if (now() < nextCheck) return;
    nextCheck = now() + 60_000;
    const results = await Promise.allSettled([...readers.values()].map(async host => {
      if (!host.ready || !granted(host)) return;
      const read = key => host.connect ? host.scheduleFailures(key, signal) : scheduledFailures(host, signal, key);
      for (const row of await read()) {
        if (signal.aborted || readers.get(host.environmentId) !== host || !granted(host)) return;
        const { key, pl, threadId, project, title, schedule, kind, at } = row;
        if (seen.get(key)) continue;
        const space = spaceOf(liveRef(host.environmentId, threadId));
        if (!space) continue;
        const owner = projectsIn(space).find(p => p.kataProject === project);
        if (!owner || off(space)) {
          if (await read(key) !== true) continue;
        } else {
          const text = pl ? `${kind === "failed" ? "Uruchomienie nie powiodło się" : "Zadanie nie ruszyło"} (${at}).` :
            `${kind === "failed" ? "Run failed" : "Run did not start"} (${at}).`;
          const next = pl ? "Sprawdź polecenie harmonogramu, wątek, otwarte zadania i stan na miejscu. Ustal, co już zrobiono. Wykonaj i sprawdź tylko brakujące elementy. Nie ponawiaj pracy zatrzymanej przez człowieka." :
            "Check the schedule prompt, thread, open tasks and live state first. Identify what was done. Complete and verify only the missing items. Never retry work stopped by a person.";
          const body = `${text}\n\n${next}\n\n${schedule}\n[${title}](t3-thread://v2/${host.environmentId}/${threadId})`;
          await kata.create(owner, { title: `${pl ? "Dokończ" : "Finish"}: ${title}`.slice(0, 200), body, priority: 0,
            once: `schedule:${key}`, metadata: { "nostreka.go": true, "nostreka.now": { state: "ready", text, next, at } } }, signal);
        }
        done.run(key);
        changed();
      }
    }));
    for (const result of results) if (result.status === "rejected" && !signal.aborted) {
      console.warn("Could not check scheduled failures:", result.reason?.status ?? result.reason?.name);
    }
  };
}
