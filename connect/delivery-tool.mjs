// SPDX-License-Identifier: MPL-2.0
// A command of this computer's operator that knows how its own repositories are merged and released. Where it is named in
// userdata/secrets/release-jobs.json, it answers for those repositories instead of Seszat's GitHub service, so another
// forge or a private release needs nothing in this source. The home still decides what happens and when.
//
// `command pull` gets one question or one action as JSON on standard input and prints a JSON object. It fails when it
// cannot tell. HOST.md describes the fields.
import { execFile } from "node:child_process";
import { deliveryTargets, pullState, releaseState } from "../shared/delivery-targets.mjs";
import { covers, validPattern } from "../shared/delivery-patterns.mjs";
import { fail } from "../shared/seszat.mjs";
import { releaseJobs } from "./release-jobs.mjs";

const commit = /^[\da-f]{40}$/;
const plain = value => !!value && typeof value === "object" && !Array.isArray(value);

export function createDeliveryTool(settings) {
  const names = repository => typeof repository === "string" && covers(settings().pulls, repository);
  function ask(question, signal, timeout = 110_000) {
    const { command, pulls } = settings();
    // The operator can take a repository off the list at any time.
    if (!command || !covers(pulls, question.repository)) fail(403, "This computer doesn’t deliver this repository.");
    return new Promise((resolve, reject) => {
      const child = execFile(command[0], [...command.slice(1), "pull"], { timeout, maxBuffer: 4 << 20, signal }, (error, stdout) => {
        let answer;
        try { if (!error) answer = JSON.parse(stdout); } catch { /* Said below. */ }
        // What the command says about a failure can hold private details, so it stays on this computer.
        if (plain(answer)) resolve(answer);
        else reject(Object.assign(new Error("This computer’s delivery tool gave no answer."), { status: 503 }));
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(question));
    });
  }
  return {
    covers: names,
    patterns: () => settings().pulls ?? [],
    async targets(repository, signal) {
      // A pattern has no account and no branches of its own. The tool answers for all of it at once.
      if (!validPattern(repository)) fail(400, "Invalid repository.");
      const { account, accountId, base, branches } = await ask({ ask: "target", repository }, signal);
      if (typeof account !== "string" || typeof accountId !== "string" || !Array.isArray(branches)) fail(502, "This computer’s delivery tool gave no answer.");
      return { repository, account, accountId, base, branches, tool: true };
    },
    async state({ repository, number, base, since }, signal) {
      const row = await ask({ ask: "state", repository, number, ...(base && { base: true }), ...(since && { since }) }, signal);
      if (!["open", "merged", "closed"].includes(row.state) || !commit.test(row.head ?? "") || typeof row.branch !== "string" || !Array.isArray(row.checks) ||
          (base && (!plain(row.base) || !Array.isArray(row.base.overlap) || !Array.isArray(row.base.baseChecks))))
        fail(502, "This computer’s delivery tool gave no answer.");
      return row;
    },
    // The tool compares the account once more when it writes.
    act: ({ action, repository, number, accountId, head, base, checkUrl }, signal) =>
      ask({ ask: action, repository, number, accountId, head, base, ...(checkUrl && { checkUrl }) }, signal),
    async release({ repository, number, head, mergeSha, computer }, signal) {
      const row = await ask({ ask: "release", repository, number, head, merge: mergeSha, ...(computer && { computer }) }, signal);
      if (!["tracked", "none", "superseded"].includes(row.state) || (row.state === "tracked" && !(Array.isArray(row.destinations) && row.destinations.length)))
        fail(502, "This computer’s delivery tool gave no answer.");
      return row;
    },
  };
}
export const localDeliveryTool = home => createDeliveryTool(() => releaseJobs(home));

// The three questions a home asks, each answered by the tool where it covers the repository.
export async function targetsOf(tool, client, { repository } = {}, signal) {
  if (repository !== undefined) return tool?.covers(repository) ? tool.targets(repository, signal) : deliveryTargets(client, { repository }, signal);
  const own = tool?.patterns() ?? [];
  const { repositories } = await deliveryTargets(client, {}, signal);
  return { repositories: [...own, ...repositories.filter(name => !covers(own, name))] };
}
export const stateOf = (tool, client, input, signal) => tool?.covers(input.repository) ? tool.state(input, signal) : pullState(client, input, signal);
export const releaseOf = (tool, client, input, signal) => tool?.covers(input.repository) ? tool.release(input, signal) : releaseState(client, input, signal);
