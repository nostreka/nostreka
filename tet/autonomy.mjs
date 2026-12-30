// SPDX-License-Identifier: MPL-2.0
// How much agents at work decide without the person. One level for everything, single choices that differ from it,
// and Spaces with a level of their own. Only the person changes it. Tet is not told, so it stays as proactive as before.
import { fail } from "../shared/seszat.mjs";
import { sees } from "../shared/spaces.mjs";

const choices = {
  configuration: ["ask", "act"],
  access: ["ask", "act"],
  repair: ["wait", "repair", "rollback"],
  details: ["ask", "choose"],
  acceptance: ["all", "marked"],
  report: ["off", "daily"],
};
const levels = {
  cautious: { configuration: "ask", access: "ask", repair: "wait", details: "ask", acceptance: "all", report: "off" },
  balanced: { configuration: "act", access: "ask", repair: "repair", details: "choose", acceptance: "marked", report: "off" },
  high: { configuration: "act", access: "act", repair: "rollback", details: "choose", acceptance: "marked", report: "daily" },
};
const known = (object, key) => typeof key === "string" && Object.hasOwn(object, key);

const told = "Then tell them what went wrong and what you propose next.";
const lines = {
  configuration: {
    ask: "Configuration, updates and restarts of what already works: ask first.",
    act: "Configuration, updates, restarts and short outages of their own services and computers: do what the work needs. Wait for anything that would be lost, and make sure that everything comes back.",
  },
  access: {
    ask: "Accounts and access of their own people, computers and services: to change them, ask first.",
    act: "Accounts and access of their own people, computers and services: change what the work needs and say what you changed.",
  },
  repair: {
    wait: "When something that worked breaks: say what happened and what you propose, and wait for their answer.",
    repair: "When something that worked breaks: repair it at once. Ask before you roll a change back. " + told,
    rollback: "When something that worked breaks: repair it at once. If that runs into trouble, roll back, but only without losing data. " + told,
  },
  details: {
    ask: "Details of look and behavior that nobody settled: ask.",
    choose: "Details of look and behavior that nobody settled: choose yourself, and record choices they might want to change with the reason in `nostreka.decisions`.",
  },
  acceptance: {
    all: "Finished tasks: check the result yourself, then leave every task for them to accept. Set `accept` in its `nostreka.now` and keep it open, also where another instruction says to close finished work. Duplicates and outdated tasks you still close.",
    marked: "Finished tasks: check the result yourself and close them. Only those they marked for it (`nostreka.involve` is `accept`) wait for them.",
  },
  // The home sends the report. Agents have nothing to do for it.
  report: { off: "", daily: "" },
};
const effort = "Try to solve a problem yourself first, in more than one way. Come with what you cannot solve and with important decisions.";
const linesOf = (level, values) => [
  ...Object.keys(choices).map(key => lines[key][values[key]]),
  "Use existing access for the task without asking. Access alone does not authorize reading someone else's private content.",
  "Only add an approval step to a task or plan if the person requested it, then quote their words. Standing rules apply even when omitted.",
  level === "high" ? effort : "",
].filter(Boolean);

export const always = "before you spend money, delete the only copy of data, write to somebody in their name, give an outsider access, " +
  "risk that they lose access, or make a larger change of look or behavior that nobody settled";
// What agents follow in one place: a level with the choices that differ from it.
const guide = (level, items = {}) => {
  const values = { ...levels[level], ...items };
  return { lines: linesOf(level, values), acceptsAll: values.acceptance === "all" };
};
export const balanced = guide("balanced");

export function createAutonomy(db, spaces) {
  db.exec("CREATE TABLE IF NOT EXISTS tet_autonomy (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)");
  const sql = db.createTagStore();
  let saved = JSON.parse(sql.get`SELECT data FROM tet_autonomy`?.data ?? '{"level":"balanced","items":{},"spaces":{}}');
  // A project follows its Space.
  const holds = row => !row.kataProject;

  const list = found => found.map(line => `- ${line}`).join("\n");
  const own = id => known(saved.spaces, id) ? guide(saved.spaces[id]) : undefined;
  const everywhere = () => guide(saved.level, saved.items);

  return {
    // Fields that are left out stay. A new level drops the single choices, and null returns a Space to what applies everywhere.
    settings({ level, items, spaces: exceptions } = {}) {
      const object = value => value === undefined || (value && typeof value === "object" && !Array.isArray(value));
      if (level !== undefined && !known(levels, level)) fail(400, "Unknown level of autonomy.");
      if (!object(items) || !object(exceptions)) fail(400, "Invalid autonomy settings.");
      const next = { level: level ?? saved.level, items: level === undefined ? { ...saved.items } : {}, spaces: { ...saved.spaces } };
      for (const [key, value] of Object.entries(items ?? {})) {
        if (!known(choices, key) || !choices[key].includes(value)) fail(400, "Unknown autonomy choice.");
        if (value === levels[next.level][key]) delete next.items[key];
        else next.items[key] = value;
      }
      const rows = spaces().filter(holds);
      for (const [id, value] of Object.entries(exceptions ?? {})) {
        if (!rows.some(row => row.id === id && !row.archived)) fail(404, "This Space is unavailable.");
        if (value !== null && !known(levels, value)) fail(400, "Unknown level of autonomy.");
        if (value === null) delete next.spaces[id];
        else next.spaces[id] = value;
      }
      if (level !== undefined || items || exceptions) {
        sql.run`INSERT OR REPLACE INTO tet_autonomy VALUES (1,${JSON.stringify(next)})`;
        saved = next;
      }
      return { level: saved.level, items: { ...levels[saved.level], ...saved.items }, changed: Object.keys(saved.items),
        spaces: Object.fromEntries(rows.filter(row => known(saved.spaces, row.id)).map(row => [row.id, saved.spaces[row.id]])), levels };
    },
    // For a thread of the caretaker, which knows its Space.
    inSpace: id => own(id) ?? everywhere(),
    // For the answer to an agent that asks about its own Space. Nothing when the Space follows the rule as it stands.
    exception(row) {
      const found = own(row.parentId ?? row.id);
      return found && list(found.lines);
    },
    // The same rule reaches the agents of every Space, so it names only Spaces that all of them may see.
    rule() {
      const base = everywhere().lines, named = new Map();
      let unnamed = false;
      if (Object.keys(saved.spaces).length) {
        const all = spaces();
        for (const row of all.filter(holds)) {
          const other = own(row.id)?.lines;
          if (!other || other.join() === base.join()) continue;
          if (!all.every(reader => sees(reader, row))) { unnamed = true; continue; }
          const text = list(other);
          named.set(text, [...named.get(text) ?? [], JSON.stringify(row.name)]);
        }
      }
      return { name: "agent-autonomy", instructions: [
        "How much the owner leaves to agents. The owner's own rules and what they tell you directly go before this. It does not replace the permissions of this computer.",
        list(base),
        `Whatever stands here, always ask first ${always}, unless they asked for exactly that.`,
        ...[...named].map(([text, names]) => `In ${names.length > 1 ? "the Spaces" : "the Space"} ${names.join(", ")}, with the projects inside, this applies instead:\n${text}`),
        ...(named.size || unnamed ? ["`list_spaces` tells which Space this conversation is in (`currentSpaceId`)." +
          (unnamed ? " Some Spaces with rules of their own are not named here. Call it before you rely on the first list. When its answer has `autonomy`, that applies here instead." : "")] : []),
      ].join("\n\n") };
    },
  };
}
