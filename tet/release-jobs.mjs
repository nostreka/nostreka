// SPDX-License-Identifier: MPL-2.0
// Release jobs that a computer offers by name (connect/release-jobs.mjs). A consent names one Space, computer and job.
import { validInputs, validJob } from "../connect/release-jobs.mjs";
import { fail } from "../shared/seszat.mjs";

// `hosts` lists the work computers with the jobs each offers, and `perform` asks one of them. `scheduled` says that the person
// lets the computer's own delivery tool do this job (tet/delivery-grants.mjs).
export function createReleaseJobGrants(db, { hosts, active, perform, scheduled = () => false, now = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tet_release_job_grants (spaceId TEXT NOT NULL, environmentId TEXT NOT NULL, job TEXT NOT NULL,
    since TEXT NOT NULL, PRIMARY KEY (spaceId,environmentId,job));
    CREATE TABLE IF NOT EXISTS tet_release_jobs (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, environmentId TEXT NOT NULL, request TEXT NOT NULL)`);
  const sql = db.createTagStore();
  const offers = (environmentId, job) => hosts().find(host => host.environmentId === environmentId)?.jobs.includes(job);

  function permits(space, environmentId, job) {
    const no = reason => ({ allowed: false, reason });
    if (!active(space.id)) return no("on-hold");
    if (!sql.get`SELECT 1 FROM tet_release_job_grants WHERE spaceId=${space.id} AND environmentId=${environmentId} AND job=${job}` && !scheduled(space.id, environmentId, job)) return no("manual");
    return offers(environmentId, job) ? { allowed: true } : no("unsupported");
  }

  return {
    read: (space, excludedHost) => ({
      grants: sql.all`SELECT environmentId, job, since FROM tet_release_job_grants WHERE spaceId=${space.id} ORDER BY environmentId, job`,
      hosts: hosts().filter(host => host.environmentId !== excludedHost && host.ready && host.jobs.length)
        .map(({ environmentId, name, jobs }) => ({ environmentId, name, jobs })),
    }),
    allow(space, { environmentId, job }) {
      if (!offers(environmentId, job)) fail(409, "This computer doesn’t offer this job.");
      sql.run`INSERT INTO tet_release_job_grants VALUES (${space.id},${environmentId},${job},${new Date(now()).toISOString()}) ON CONFLICT DO NOTHING`;
    },
    revoke(space, { environmentId, job }) {
      sql.run`DELETE FROM tet_release_job_grants WHERE spaceId=${space.id} AND environmentId=${environmentId} AND job=${job}`;
    },

    // Starts a job on the computer the person chose, never on another one. After a lost answer `outcome` says what became
    // of it. The same `commandId` once more goes on with a job that was interrupted or had to wait, with the consent of now.
    async run(space, { commandId, environmentId, job, inputs = {} }, signal) {
      if (typeof commandId !== "string" || typeof environmentId !== "string" || !validJob(job) || !validInputs(inputs)) fail(400, "Invalid release job.");
      const request = JSON.stringify({ job, inputs });
      const asked = sql.get`SELECT * FROM tet_release_jobs WHERE id=${commandId}`;
      if (asked && (asked.spaceId !== space.id || asked.environmentId !== environmentId || asked.request !== request))
        fail(409, "This request was already used for another job.");
      let answer = permits(space, environmentId, job);
      if (!answer.allowed) return answer;
      sql.run`INSERT INTO tet_release_jobs VALUES (${commandId},${space.id},${environmentId},${request}) ON CONFLICT DO NOTHING`;
      try {
        return { allowed: true, ...await perform(environmentId, { commandId, job, inputs,
          confirm: async () => (answer = permits(space, environmentId, job)).allowed }, signal) };
      } catch (error) {
        if (!answer.allowed) return answer;
        throw error;
      }
    },
    // Also after the consent is gone, because it only reads. Null when the request never reached the computer.
    async outcome(space, commandId, signal) {
      const asked = sql.get`SELECT * FROM tet_release_jobs WHERE id=${commandId} AND spaceId=${space.id}`;
      return asked ? perform(asked.environmentId, { ...JSON.parse(asked.request), commandId, lookup: true }, signal) : null;
    },
  };
}
