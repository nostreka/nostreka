// SPDX-License-Identifier: MPL-2.0
// Writes changes.json into a package: the last day whose changes it has, and for a home the entries of the changelog, so that
// Tet can tell what is new without asking any server. Usage: changes.mjs STAGE SESZAT_VERSION TASKS_VERSION, or STAGE alone.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_INPUT, parseChangelogEntries } from "../.github/scripts/changelog-feed.mjs";

const newer = (a, b) => a.localeCompare(b, "en", { numeric: true }) > 0;

// Everything merged into this repository before the changelog was written is in the package. Seszat and Tasks are pinned
// releases, so their changes count only with a release that came out after the day of the change.
export function packagedChanges(days, pinned) {
  const missing = ({ refs }, day) => Object.entries(pinned).some(([repo, version]) => refs.some(ref => ref.startsWith(repo + "#")) &&
    !days.some(({ id, releases }) => id > day && releases.some(row => row.repo === repo && !newer(row.version, version))));
  return {
    through: days[0].id,
    entries: days.flatMap(({ id: day, entries }) => entries.filter(entry => entry.in[0] !== "other" && !missing(entry, day))
      .map(({ refs, ...entry }) => ({ day, ...entry }))),
  };
}

if (process.argv[1] === import.meta.filename) {
  const [stage, seszat, tasks] = process.argv.slice(2);
  const { through, entries } = packagedChanges(parseChangelogEntries(readFileSync(DEFAULT_INPUT, "utf8")), { seszat, tasks });
  writeFileSync(join(stage, "changes.json"), JSON.stringify({ through, ...(seszat && { entries }) }));
}
