// SPDX-License-Identifier: MPL-2.0
import { fail } from "../shared/seszat.mjs";

const time = value => Date.parse(value?.toJSON?.() ?? value);

// What Tet's work used, by purpose and model. Numbers only, and they stay in the home. Tool-free runs leave no
// other trace, so the home counts them here. Seszat keeps the counts of conversation and event turns with the turns.
export function createUsage(db, home, { timeZone, now = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_usage (
    day TEXT, purpose TEXT, model TEXT, runs INTEGER NOT NULL, uncounted INTEGER NOT NULL,
    input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL, PRIMARY KEY(day,purpose,model))`);
  const sql = db.createTagStore();
  const calendar = new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" });
  const dayOf = at => calendar.format(at);

  return {
    // A provider that reports no usage leaves the run uncounted, never counted as zero.
    add(purpose, { modelSelection: { model }, usage }) {
      const { uncachedInputTokens = 0, cachedInputTokens = 0, cacheCreationTokens = 0, outputTokens = 0 } = usage ?? {};
      sql.run`INSERT INTO tet_usage VALUES (${dayOf(now())},${purpose},${model},1,${Number(!usage)},
        ${uncachedInputTokens + cachedInputTokens + cacheCreationTokens},${cachedInputTokens},${outputTokens})
        ON CONFLICT(day,purpose,model) DO UPDATE SET runs=runs+1,uncounted=uncounted+excluded.uncounted,
          input=input+excluded.input,cached=cached+excluded.cached,output=output+excluded.output`;
    },
    async view(days, threadId) {
      if (!Number.isInteger(days) || days < 1 || days > 366) fail(400, "Choose between 1 and 366 days.");
      const since = dayOf(now() - (days - 1) * 86_400_000);
      const rows = sql.all`SELECT purpose,model,sum(runs) AS runs,sum(uncounted) AS uncounted,sum(input) AS input,
        sum(cached) AS cached,sum(output) AS output FROM tet_usage WHERE day>=${since} GROUP BY purpose,model`.map(row => ({ ...row }));
      const { runs = [], providerTurns = [] } = threadId ? await home.client.threads.get(threadId) : {};
      const byNode = new Map(runs.map(run => [run.rootNodeId, run]));
      for (const { nodeId, completedAt, turnTokenUsage: usage } of providerTurns) {
        const run = byNode.get(nodeId);
        if (!run || !completedAt || dayOf(time(completedAt)) < since) continue;
        const purpose = run.applicationEvent ? "events" : "conversation", { model } = run.modelSelection;
        let row = rows.find(r => r.purpose === purpose && r.model === model);
        if (!row) rows.push(row = { purpose, model, runs: 0, uncounted: 0, input: 0, cached: 0, output: 0 });
        row.runs++;
        if (usage?.inputTokens === undefined) row.uncounted++;
        else {
          row.input += usage.inputTokens + (usage.otherUsage?.inputTokens ?? 0);
          row.cached += usage.cachedInputTokens ?? 0;
          row.output += (usage.outputTokens ?? 0) + (usage.otherUsage?.outputTokens ?? 0);
        }
      }
      return { days, rows: rows.sort((a, b) => b.input - a.input) };
    },
  };
}
