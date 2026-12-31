// SPDX-License-Identifier: MPL-2.0
// Where the person lets Nostreka act on pull requests for them. A consent names one repository, base branch, computer and
// account, and each action has its own. Nothing is allowed without one, and reviews alone never allow anything.
import { randomUUID } from "node:crypto";
import { fail } from "../shared/seszat.mjs";
import { covers as named } from "../shared/delivery-patterns.mjs";
import { pullLink } from "./pull-reviews.mjs";

const actions = ["merge", "update", "retry"];
// A computer's own delivery tool (connect/delivery-tool.mjs) follows every release itself. Starting them at their hours is a
// consent of its own.
const toolActions = host => [...actions, ...(host?.timetable ? ["timetable"] : [])];
const text = (value, most = 250) => typeof value === "string" && value.trim() && value.length <= most ? value.trim() : fail(400, "Invalid consent.");

// `hosts` lists the work computers with the actions each can carry out, `targets` asks one of them about a repository and
// `perform` has one carry out an action.
export function createDeliveryGrants(db, { hosts, targets, releases, handovers, task, active, perform, now = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_delivery_grants (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, repository TEXT NOT NULL,
    base TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (spaceId,repository,base));
    CREATE TABLE IF NOT EXISTS tet_pull_actions (id TEXT PRIMARY KEY, environmentId TEXT NOT NULL, request TEXT NOT NULL)`);
  const sql = db.createTagStore();
  const open = row => row && { id: row.id, repository: row.repository, base: row.base, ...JSON.parse(row.data) };
  const at = () => new Date(now()).toISOString();
  const able = id => hosts().find(host => host.environmentId === id);
  const can = grant => {
    const host = able(grant.environmentId);
    return !host ? [] : !grant.tool ? host.actions : named(host.pulls, grant.repository) ? toolActions(host) : [];
  };
  const inSpace = spaceId => sql.all`SELECT * FROM tet_delivery_grants WHERE spaceId=${spaceId} ORDER BY repository,base`.map(open);
  const repositoryOf = op => op.id.slice(0, op.id.lastIndexOf("#"));

  function read(space, excludedHost) {
    // The excluded computer still offers what its operator listed for the delivery tool.
    const computers = hosts().filter(host => host.environmentId !== excludedHost || host.pulls);
    return {
      grants: sql.all`SELECT * FROM tet_delivery_grants WHERE spaceId=${space.id} ORDER BY repository,base`.map(open).map(grant => {
        const host = computers.find(row => row.environmentId === grant.environmentId);
        return { ...grant, actions: Object.keys(grant.actions), host: host?.name ?? grant.host, ready: !!host?.ready, supported: host ? can(grant).filter(action => action !== "release") : [],
          ...(!grant.tool && host?.actions.includes("release") && { canPublish: true }) };
      }),
      hosts: computers.filter(host => host.ready && (host.actions.length || host.pulls)).map(({ environmentId, name, actions }) => ({ environmentId, name, actions: actions.filter(action => action !== "release"),
        ...(actions.includes("release") && { canPublish: true }) })),
    };
  }

  async function add(space, { repository, base, environmentId, accountId, actions: wanted }, signal) {
    const chosen = [...new Set(Array.isArray(wanted) ? wanted : [])];
    const branch = text(base), host = able(environmentId);
    if (!host?.ready) fail(503, "Reconnect to the selected computer.");
    const tool = named(host.pulls, repository), offered = tool ? toolActions(host) : host.actions.filter(action => actions.includes(action));
    if (!Array.isArray(wanted) || (!chosen.length && (tool || !host.actions.includes("release"))) || !chosen.every(action => offered.includes(action))) fail(400, "Choose what this computer can do.");
    // The computer names the account. The page only says which one the person saw.
    const found = await targets(environmentId, { repository: text(repository) }, signal);
    signal?.throwIfAborted();
    if (found.accountId !== accountId) fail(409, "Another account is signed in on that computer now. Check it and try again.");
    if (!found.branches.includes(branch)) fail(400, "This branch is not in the repository.");
    if (!active(space.id)) fail(409, "This Space changed. Open it again.");
    const since = at();
    const data = { environmentId, host: host.name, accountId, account: found.account, ...(tool && { tool: true }), actions: Object.fromEntries(chosen.map(action => [action, since])) };
    const { changes } = sql.run`INSERT INTO tet_delivery_grants VALUES (${randomUUID()},${space.id},${found.repository},${branch},${JSON.stringify(data)}) ON CONFLICT DO NOTHING`;
    if (!changes) fail(409, "This repository and branch are already on the list.");
  }

  function change(space, { id, action, on }, excludedHost) {
    const row = get(space, id);
    if (![...actions, ...(row.tool ? ["timetable"] : [])].includes(action) || typeof on !== "boolean") fail(400, "Invalid consent.");
    if (on && row.environmentId === excludedHost && !row.tool) fail(403, "Choose a remote work host.");
    if (on === !!row.actions[action]) return;
    if (on && !can(row).includes(action)) fail(409, "This computer can’t do that yet.");
    // Switched on again, it is a new consent. What was handed over before it stays with the person.
    if (on) row.actions[action] = at();
    else delete row.actions[action];
    const { environmentId, host, accountId, account, publication, tool } = row;
    sql.run`UPDATE tet_delivery_grants SET data=${JSON.stringify({ environmentId, host, accountId, account, tool, publication, actions: row.actions })} WHERE id=${id}`;
  }

  // The repository by name goes before a pattern that also covers it.
  const configured = op => {
    const repository = repositoryOf(op), found = inSpace(op.spaceId).filter(row => named([row.repository], repository));
    const exact = found.filter(row => !row.repository.endsWith("/*"));
    return exact.length ? exact : found;
  };
  const consent = (op, base) => configured(op).find(row => row.base === base);
  const mergers = op => configured(op).filter(grant => Date.parse(op.handedAt) >= Date.parse(grant.actions.merge));

  const get = (space, id) => open(sql.get`SELECT * FROM tet_delivery_grants WHERE id=${id} AND spaceId=${space.id}`) ?? fail(404, "This consent is gone.");
  const publication = (op, base) => {
    const row = consent(op, base);
    // The tool reads every place by itself, so the consent to merge is all it needs.
    if (row?.tool) {
      const since = row.actions.merge;
      return !op.external && active(op.spaceId) && Date.parse(op.handedAt) >= Date.parse(since) ? { ...row, publication: { key: row.id + since, since, tool: true } } : undefined;
    }
    if (!op.external && active(op.spaceId) && row?.publication && Date.parse(op.handedAt) >= Date.parse(row.publication.since)) return row;
  };

  async function examples(space, id, excludedHost, signal) {
    const { environmentId, repository, accountId, base } = get(space, id);
    if (environmentId === excludedHost) fail(403, "Choose a remote work host.");
    if (!able(environmentId)?.actions.includes("release")) fail(409, "Reconnect or update the selected computer.");
    return releases(environmentId, { repository, accountId, base }, signal);
  }

  async function configure(space, choice, excludedHost, signal) {
    const { id, runId, job, step, asset, environment, inputs } = choice;
    let selected;
    if (choice.remove !== true) {
      const previous = get(space, id).publication?.key;
      const { runs, environments } = await examples(space, id, excludedHost, signal);
      signal?.throwIfAborted();
      const run = runs.find(row => row.runId === runId);
      if (!run?.assets.includes(asset) || !run.steps.some(item => item.job === job && item.step === step && (!item.assets || item.assets.includes(asset))) ||
          (environment !== undefined && !environments.includes(environment))) fail(400, "Choose a step and file from one release.");
      if (inputs !== undefined && (!inputs || typeof inputs !== "object" || Array.isArray(inputs) || Object.keys(inputs).length > 25 ||
          Object.entries(inputs).some(([name, value]) => !name.trim() || typeof value !== "string") ||
          JSON.stringify(inputs).length > 65535)) fail(400, "Invalid workflow inputs.");
      if (!active(space.id) || get(space, id).publication?.key !== previous) fail(409, "The settings changed. Open them again.");
      selected = { key: randomUUID(), since: at(), name: run.name, workflowId: run.workflowId, runId, job, step, asset, environment, inputs };
    }
    const { environmentId, host, accountId, account, actions } = get(space, id);
    sql.run`UPDATE tet_delivery_grants SET data=${JSON.stringify({ environmentId, host, accountId, account, actions, publication: selected })} WHERE id=${id}`;
  }

  const grants = {
    toolActions: id => toolActions(able(id)),
    toolRepositories: id => able(id)?.pulls ?? [],
    read, add, change, examples, configure, publication,
    observe({ environmentId, repository, accountId, base, publication, tool }, mergeSha, runId, signal, op) {
      if (tool) return releases(environmentId, { repository: repositoryOf(op), number: pullLink(op.pull.url).number, head: op.pull.head, mergeSha, computer: op.computer }, signal);
      const { workflowId, job, step, asset, environment } = publication;
      return releases(environmentId, { repository, accountId, base, selection: { workflowId, job, step, asset, environment }, mergeSha, runId }, signal);
    },

    // Whether the person lets the home merge this one, as far as that can be told before a computer names its base branch.
    automatic: op => !op.external && !!op.handedAt && active(op.spaceId) && mergers(op).length > 0,
    observer(op) {
      if (!op.external && active(op.spaceId)) return configured(op).find(grant => Date.parse(op.handedAt) >= Date.parse(grant.publication?.since));
    },
    enrolled: (spaceId, repository) => active(spaceId) && configured({ spaceId, id: repository + "#" }).some(grant => grant.actions.merge || grant.publication),
    // Whether a computer's own tool delivers it. Such a change is the tool's to follow everywhere, and the task keeps the author's words.
    tool: op => !op.external && configured(op).some(grant => grant.tool && grant.actions.merge),
    // When its releases usually go out, for the plan of deliveries.
    schedule: op => able(configured(op).find(grant => grant.tool)?.environmentId)?.schedule,
    // Which computers may start their release jobs by the clock, and in which Space the person said so.
    timetables: () => hosts().filter(host => host.timetable).flatMap(host => {
      const row = sql.all`SELECT * FROM tet_delivery_grants`.find(row => {
        const { tool, environmentId, actions } = open(row);
        return tool && environmentId === host.environmentId && actions.timetable && active(row.spaceId);
      });
      return row ? [{ ...host, spaceId: row.spaceId }] : [];
    }),
    scheduled: (spaceId, environmentId, job) => inSpace(spaceId).some(row => row.tool && row.environmentId === environmentId && (job === "promote" ? row.actions.merge :
      row.actions.timetable && able(environmentId)?.timetable?.some(item => item.job === job))),
    covers: (op, base) => mergers(op).some(grant => grant.base === base),
    // The computer and account that read the pull request. An action still needs the consent for its own branch.
    reader(op) {
      const found = mergers(op), grant = found.find(row => able(row.environmentId)?.ready) ?? found[0];
      return grant && { environmentId: grant.environmentId, accountId: grant.accountId };
    },
    // What on its tasks keeps a pull request back: one is enough. An answer of the person counts until an agent takes it up.
    async holds(op, signal, afterMerge = false) {
      const tasks = await Promise.all(op.tasks.filter(link => afterMerge || !link.closed).map(link => task(link, signal)));
      // A tool goes on with what was handed over to it, also when the task was closed early.
      return tasks.some(row => row.stage !== "done") || grants.tool(op) ? tasks.map(row => row.stage).find(stage => ["paused", "decide", "answered"].includes(stage)) : "closed";
    },
    // What became of a request, or null when it never left.
    async outcome(commandId, signal) {
      const asked = sql.get`SELECT environmentId, request FROM tet_pull_actions WHERE id=${commandId}`;
      return asked ? perform(asked.environmentId, { ...JSON.parse(asked.request), commandId, lookup: true }, signal) : null;
    },

    // Carries out one action on the computer and account the person chose, never on another one. After a lost answer the
    // same `commandId` says what became of it, also when the consent is gone by then. Whether the change is ready, so its
    // review and checks, is for the caller to know. `ready` looks at the handover once more, together with the consent.
    async run({ commandId, action, pull, head, base, checkUrl, release, ready }, signal) {
      const { repository, number } = pullLink(pull);
      const asked = sql.get`SELECT environmentId, request FROM tet_pull_actions WHERE id=${commandId}`;
      if (asked) {
        const saved = JSON.parse(asked.request);
        if (JSON.stringify({ ...saved, action, repository, number, base, head, checkUrl, release }) !== asked.request) fail(409, "This request was already used for another action.");
        const result = await perform(asked.environmentId, { ...saved, commandId, lookup: true }, signal);
        if (result) return { allowed: true, ...result };
      }
      const op = await handovers.receipt(pull, signal);
      const grant = op && consent(op, base);
      if (!grant) return { allowed: false, reason: "manual" };
      const { environmentId, accountId } = grant;
      let answer;
      const agreed = async () => (answer = await grants.permits({ pull, action, environmentId, accountId, base, head, release, ready }, signal)).allowed;
      if (!await agreed()) return answer;
      const request = { action, repository, number, accountId, base, head, checkUrl, ...(release && { release }) };
      sql.run`INSERT OR REPLACE INTO tet_pull_actions VALUES (${commandId},${environmentId},${JSON.stringify(request)})`;
      try {
        // Reaching the computer and reading the pull request take a while, so it asks again right before it acts.
        return { allowed: true, ...await perform(environmentId, { ...request, commandId, confirm: agreed }, signal) };
      } catch (error) {
        if (!answer.allowed) return answer;
        throw error;
      }
    },

    remove(space, id) { sql.run`DELETE FROM tet_delivery_grants WHERE id=${id} AND spaceId=${space.id}`; },

    // Asked right before each action, also a delayed one, with what the computer reads at that moment. A task that cannot
    // be read throws, and that is no permission either. It says only what the person agreed to, not that a change is ready.
    async permits({ pull, action, environmentId, accountId, base, head, release, ready }, signal) {
      const no = reason => ({ allowed: false, reason });
      const before = await handovers.receipt(pull, signal);
      if (!before || before.external || !before.handedAt) return no("manual");
      if (await grants.holds(before, signal, action === "release")) return no("on-hold");
      signal?.throwIfAborted();
      const op = await handovers.receipt(pull, signal);
      signal?.throwIfAborted();
      // Nothing waits from here on, so a consent taken back during the reads counts.
      if (op.external || !op.handedAt) return no("manual");
      if (op.spaceId !== before.spaceId || op.pull.head !== head || (ready && !ready(op))) return no("changed");
      if (!active(op.spaceId)) return no("on-hold");
      const grant = consent(op, base);
      const selected = grant?.publication;
      if (action === "release" && (!selected?.inputs || release?.key !== selected.key || release.workflowId !== selected.workflowId ||
          JSON.stringify(release.inputs) !== JSON.stringify(selected.inputs))) return no("manual");
      const since = action === "release" ? selected.since : grant?.actions[action];
      if (!since || Date.parse(op.handedAt) < Date.parse(since)) return no("manual");
      if (grant.environmentId !== environmentId) return no("other-computer");
      if (grant.accountId !== accountId) return no("other-account");
      if (!can(grant).includes(action)) return no("unsupported");
      return { allowed: true, grant: grant.id };
    },
  };
  return grants;
}
