#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// `nostreka-ai pulls`: hands a pull request over from a terminal or a tool. The home takes it exactly as from the MCP tool
// `hand_over_pull_request`, so a pull request has one owner whichever of them comes first.
import { parseArgs } from "node:util";
import { apiJson, turnBridge } from "./files-cli.mjs";

const HELP = `\
Usage: nostreka-ai pulls hand-over <link> --head <commit> (--task <project#ref> | --title <text>) [--base <commit>]
                                   [--after <link>[@<place>]]... [--back <when> --why <text> [--back-place <place>]...]
       nostreka-ai pulls hand-over <link> --head <commit> --task <project#ref> --merges <tool>
       nostreka-ai pulls status <link>
       nostreka-ai pulls cancel <link>
       nostreka-ai pulls list
       nostreka-ai pulls release <job> --reason <text>

hand-over does the same as the tool hand_over_pull_request.
--after holds merge until the prerequisite reaches the requested stage or destination (default: live).
--back asks Nostreka to return to this thread when the change reaches merged, published, installed, deployed or live.
--after also takes "<link> <place> <kind>". --task can be given more than once.
--now <why>, --skip-review <why> and --computer <name> are for repositories that a computer's own delivery tool covers: release
right after the merge, merge without a review here, and name the computer whose installation counts.
cancel takes a change back before the merge. list shows what is on its way and the releases. release starts one now.
--merges is for a tool of yours that merges by itself. It becomes the owner of the pull request.
status tells who takes the pull request further, on which tasks, and the verdict of its review.`;

const failure = (status, message) => Object.assign(new Error(message), { status });

function parseAfter(entries) {
  return entries.map(raw => {
    const value = String(raw ?? "").trim();
    const space = value.search(/\s+/);
    if (space > 0) {
      const [pull, place, kind] = value.split(/\s+/);
      return ["merged", "published", "installed", "deployed"].includes(kind) ? { pull, place, kind } : { pull, place: value.slice(space).trim() };
    }
    const at = value.lastIndexOf("@");
    if (at > value.lastIndexOf("/")) return { pull: value.slice(0, at), place: value.slice(at + 1).trim() };
    return { pull: value };
  });
}

export async function runPullsCli(argv, env = process.env) {
  let parsed;
  try {
    const text = { type: "string" };
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      head: text, base: text, task: { type: "string", multiple: true }, title: text, merges: text,
      now: text, "skip-review": text, computer: text, reason: text,
      after: { type: "string", multiple: true },
      back: text, "back-place": { type: "string", multiple: true }, why: text,
      help: { type: "boolean", short: "h" } } });
  } catch (error) {
    throw failure(400, error.message);
  }
  const { values: { help, after, back, "back-place": backPlaces, why, task: tasks = [], "skip-review": skipReview, reason, ...values }, positionals: [command, pull, ...extra] } = parsed;
  if (help || !command) {
    console.log(HELP);
    return;
  }
  if (!["hand-over", "status", "cancel", "release", "list"].includes(command) || (command === "list") === !!pull || extra.length) throw failure(400, HELP);
  const endpoint = turnBridge(env);
  if (!endpoint) throw failure(401, "This is available only in the owner's own conversations and their subagents.");
  const send = (action, payload) => apiJson(endpoint, "POST", "/pulls/" + action, payload, env);
  if (["list", "release", "cancel"].includes(command)) {
    console.log(JSON.stringify(await send(command, command === "list" ? {} : command === "release" ? { job: pull, reason } : { pull }), null, 2));
    return;
  }
  const payload = { pull, ...values, ...(skipReview !== undefined && { skipReview }), ...(tasks.length && { task: tasks[0] }) };
  if (after?.length) payload.after = parseAfter(after);
  if (back !== undefined || backPlaces?.length || why !== undefined) {
    if (!back) throw failure(400, "--back requires a stage: merged, published, installed, deployed or live.");
    if (!why?.trim()) throw failure(400, "--back requires --why <text>.");
    payload.back = { when: back, ...(backPlaces?.length && { places: backPlaces }), why: why.trim() };
  }
  const action = command === "hand-over" && values.merges !== undefined ? "claim" : command;
  let answer = await send(action, payload);
  // Every further task gets the same change. The first answer says what the others would.
  for (const task of tasks.slice(1)) {
    if (action !== "hand-over" || !answer.task) break;
    answer = { ...await send(action, { ...payload, task }), task: answer.task };
  }
  console.log(JSON.stringify(answer, null, 2));
}

if (import.meta.main) {
  runPullsCli(process.argv.slice(2)).catch(error => {
    console.error(error?.status ? error.message : "Nostreka bridge is unavailable. Ensure Nostreka AI is running and paired.");
    process.exit(error?.status === 409 ? 2 : 1);
  });
}
