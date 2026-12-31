// SPDX-License-Identifier: MPL-2.0
// One action on a GitHub pull request that the person's home asked this computer for. Seszat performs it under the
// account signed in here and refuses another account, commit or base branch. The receipt outlives a restart, so the same
// request is never sent to GitHub twice.
import { validId } from "../tet/jobs.mjs";
import { deliveryActions, projectOf } from "../shared/delivery-targets.mjs";
import { withPullWriter } from "../shared/host-grant.mjs";
import { fail } from "../shared/seszat.mjs";
import { localDeliveryTool } from "./delivery-tool.mjs";

const uuid = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i, commit = /^[\da-f]{40}$/;
// The errors Seszat declares for a dispatch. Each one means that no run was started. A run whose start is in doubt comes
// back without an id, and a lost connection or a timeout carries none of these tags.
const refusals = new Set(["PullRequestOperationError", "PullRequestUnavailableError", "EnvironmentAuthorizationError"]);
// Seszat has no code for this refusal, only this sentence. Any other wording counts as "rejected".
const branchMoved = "The base branch is no longer at the expected commit.";

// `writer` opens the short local session, runs one function with its client and ends the session. `tool` is the operator's own
// command for some repositories (connect/delivery-tool.mjs), with the same receipts and the same order of checks.
export function createPullActions(db, writer, tool) {
  db.exec("CREATE TABLE IF NOT EXISTS pull_actions (id TEXT PRIMARY KEY, request TEXT NOT NULL, state TEXT NOT NULL)");
  const sql = db.createTagStore();
  const finish = id => {
    sql.run`UPDATE pull_actions SET state='done' WHERE id=${id}`;
    return { state: "done" };
  };
  const refuse = (id, error) => {
    const reason = error.detail === branchMoved ? "branch_moved" : "rejected";
    sql.run`UPDATE pull_actions SET state=${"refused:" + reason} WHERE id=${id}`;
    return { state: "refused", reason };
  };

  // `lookup` only says what became of an earlier request: null means that it was never sent. `confirm` asks the home once
  // more whether the person still agrees, right before the request leaves.
  return async ({ commandId: id, lookup, action, repository, number, accountId, base, head, checkUrl, release, confirm }, signal) => {
    if (!uuid.test(id ?? "") || !["merge", "update", "retry", "release"].includes(action) || !(tool?.covers(repository) ? action !== "release" : /^github\.com(\/[\w.-]+){2}$/i.test(repository ?? "")) ||
        !Number.isSafeInteger(number) || number < 1 || !validId(accountId) || !validId(base, 250) || !commit.test(head ?? "") ||
        (action === "retry") !== validId(checkUrl, 2048)) fail(400, "Invalid pull request action.");
    if (action === "release" && (!Number.isSafeInteger(release?.workflowId) || !commit.test(release.expectedSha ?? "") ||
        !release.inputs || typeof release.inputs !== "object" || Array.isArray(release.inputs) ||
        Object.values(release.inputs).some(value => typeof value !== "string"))) fail(400, "Invalid release.");
    const request = JSON.stringify([action, repository.toLowerCase(), number, accountId, base, head, checkUrl ?? null,
      ...(action === "release" ? [release] : [])]);
    const sent = sql.get`SELECT request, state FROM pull_actions WHERE id=${id}`;
    if (sent && sent.request !== request) fail(409, "This request was already used for another action.");
    if (sent?.state.startsWith("run:")) return { state: "done", runId: Number(sent.state.slice(4)) };
    if (sent?.state.startsWith("refused:")) return { state: "refused", reason: sent.state.slice(8) };
    if (sent?.state === "done") return { state: "done" };
    if (!sent && lookup) return null;

    if (tool?.covers(repository)) {
      const outcome = async () => {
        const row = action === "merge" && await tool.state({ repository, number }, AbortSignal.timeout(60_000)).catch(() => null);
        return row?.state === "merged" && row.head === head && row.branch === base ? finish(id) : { state: "unconfirmed" };
      };
      if (sent) return outcome();
      const before = await tool.state({ repository, number }, signal);
      // Checks of the target branch can be tried again after the merge.
      if (!(before.state === "open" || (action === "retry" && before.state === "merged")) || before.draft || (action === "merge" && before.hold) || before.head !== head || before.branch !== base) fail(409, "The pull request changed.");
      // The person allowed one account. Whoever is signed in by now may be another.
      if ((await tool.targets(repository, signal)).accountId !== accountId) fail(409, "Another account is signed in on this computer now.");
      if (await confirm?.() !== true) fail(403, "The person's consent could not be confirmed.");
      signal?.throwIfAborted();
      if (!sql.run`INSERT INTO pull_actions VALUES (${id},${request},'sent') ON CONFLICT DO NOTHING`.changes) return outcome();
      try { await tool.act({ action, repository, number, accountId, head, base, checkUrl }, AbortSignal.timeout(110_000)); } catch { return outcome(); }
      return action === "merge" ? outcome() : finish(id);
    }
    return writer(async client => {
      const projectId = await projectOf(client, repository, signal);
      const [host, owner, name] = repository.toLowerCase().split("/");
      const pull = { projectId, host, repository: owner + "/" + name, number, expectedAccountId: accountId };
      const guard = { ...pull, expectedHeadSha: head, expectedBaseBranch: base };
      // The shorter summary leaves out the commit on GitHub.
      const read = stop => client.rpc("pullRequests.detail", { ...pull, allowStale: false }, stop);
      const merged = row => row?.state === "merged" && row.headSha === head && row.baseBranch === base;
      // GitHub may have acted although its answer got lost. Only a merge can be recognised afterwards.
      const outcome = async () => action === "merge" && merged(await read(AbortSignal.timeout(30_000)).catch(() => null)) ? finish(id) : { state: "unconfirmed" };
      if (sent) return outcome();

      // The engine may have changed since this computer said what it can do.
      if (!deliveryActions(await client.getConfig()).includes(action)) fail(426, "Update Nostreka AI on this computer.");
      const before = await read(signal);
      if (action === "release" ? !merged(before) : before.state !== "open" || before.isDraft || before.headSha !== head || before.baseBranch !== base)
        fail(409, "The pull request changed.");
      if (await confirm?.() !== true) fail(403, "The person's consent could not be confirmed.");
      signal?.throwIfAborted();
      // Written before the request leaves, so a crash in between can't lead to a second one.
      if (!sql.run`INSERT INTO pull_actions VALUES (${id},${request},'sent') ON CONFLICT DO NOTHING`.changes) return outcome();
      const stop = AbortSignal.timeout(120_000);
      try {
        // From here on the caller's signal no longer counts: GitHub may already be acting.
        if (action === "release") {
          const { workflowId, inputs, expectedSha } = release;
          const { runId } = await client.rpc("pullRequests.dispatchRelease", {
            projectId, host, repository: pull.repository, expectedAccountId: accountId, base, workflowId, inputs, expectedSha,
          }, stop);
          if (!Number.isSafeInteger(runId)) return outcome();
          sql.run`UPDATE pull_actions SET state=${"run:" + runId} WHERE id=${id}`;
          return { state: "done", runId };
        }
        if (action === "retry") await client.rpc("pullRequests.rerunChecks", { ...guard, checkUrl }, stop);
        else await client.rpc("pullRequests.runAction", { ...guard, action: action === "merge" ? "merge" : "update-branch" }, stop);
      } catch (error) { return action === "release" && refusals.has(error?._tag) ? refuse(id, error) : outcome(); }
      // An accepted merge is not yet a confirmed one.
      return action === "merge" ? outcome() : finish(id);
    }, signal);
  };
}

// `owner` is who the calling channel acts for: a person of a shared installation, or nobody on a personal one.
export const localPullActions = (db, home, environmentId, owner) =>
  createPullActions(db, (run, signal) => withPullWriter(home, { environmentId, owner }, run, signal), localDeliveryTool(home));
// Only what the operator's own tool covers. Nothing here opens a session for GitHub.
export const toolPullActions = (db, home) => createPullActions(db, () => fail(403, "Choose a remote work host."), localDeliveryTool(home));
