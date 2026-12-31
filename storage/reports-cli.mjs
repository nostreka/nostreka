#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// `nostreka-ai reports`: an agent takes the oldest unassessed reports of its Space and saves what it found out about each.
// A command and not an MCP tool, because only a thread that reviews reports needs it.
import { parseArgs } from "node:util";
import { apiJson, turnBridge } from "./files-cli.mjs";

const HELP = `\
Usage: nostreka-ai reports next
       nostreka-ai reports assess <id> --verdict <verdict> --conclusion <text> [--evidence <text>] [--missing <text>]
                                  [--proposal <text>] [--task <project#ref>] [--same <id>]... [--serious]
                                  [--repair <kind> --project <name>]

next returns up to five of the oldest reports without an assessment, from one project or from the Space itself, and
similar earlier ones with their results. After an interruption it returns what is still left.
assess saves one result for one report. It changes no report and no task. A saved result cannot be corrected, but the
same command can be repeated after a lost answer.

Verdicts:
  confirmed  still happens and nobody repairs it. Needs --evidence and --proposal: what to repair and how to check it
  handled    an open task repairs it. Needs --task, and --evidence is welcome
  gone       no longer happens. Needs --evidence
  expected   works as intended, such as a justified exception. Needs --evidence
  unproven   cannot be told yet. Needs --missing: the exact information that would settle it

--same names a report with the same cause, from this batch or an earlier one. Its result then follows this newer one.
--serious marks a serious risk that is still there, with confirmed, handled or unproven. It needs no dangerous test.
--repair says that agents may repair a confirmed problem without the person, and --project which Tasks project gets it.
Kinds: link, instruction, tool or other. The home makes the task where the person lets the caretaker do so.`;

const failure = (status, message) => Object.assign(new Error(message), { status });

export async function runReportsCli(argv, env = process.env) {
  let parsed;
  try {
    const text = { type: "string" };
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      verdict: text, conclusion: text, evidence: text, missing: text, proposal: text, task: text, repair: text, project: text,
      same: { type: "string", multiple: true }, serious: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  } catch (error) {
    throw failure(400, error.message);
  }
  const { values: { help, ...values }, positionals: [command, report, ...extra] } = parsed;
  if (help || !command) {
    console.log(HELP);
    return;
  }
  const valid = command === "next" ? !report && !Object.keys(values).length : command === "assess" && report && !extra.length;
  if (!valid) throw failure(400, HELP);
  const endpoint = turnBridge(env);
  if (!endpoint) throw failure(401, "This is available only in the owner's own conversations and their subagents.");
  console.log(JSON.stringify(await apiJson(endpoint, "POST", "/spaces/reports/" + command, { report, ...values }, env), null, 2));
}

if (import.meta.main) {
  runReportsCli(process.argv.slice(2)).catch(error => {
    console.error(error?.status ? error.message : "Nostreka bridge is unavailable. Ensure Nostreka AI is running and paired.");
    process.exit(error?.status === 409 ? 2 : 1);
  });
}
