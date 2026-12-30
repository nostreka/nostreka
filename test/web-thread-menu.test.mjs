// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { threadMenuCommand, threadNavigation } from "../build/seszat/web/host.mjs";
import { snoozeChoices } from "../client/view/integration.js";

function fixture() {
  const row = { id: "a", canMarkUnread: true, canSnooze: true };
  const host = { environmentId: "h", ready: true, projects: [], threads: new Map([[row.id, row]]),
    config: { environment: { capabilities: { threadVisitedTracking: true } } },
    threadMenu: { operate: true, handoff: true, presets: [{ minutes: 30 }] } };
  const state = { mode: "thread", environmentId: "h", threadId: "a" };
  const command = (action, fields) => threadMenuCommand(host, state, { action, ...fields });
  const list = () => threadNavigation(new Map([["h", host]]), "h", null, false);
  return { host, row, state, command, list };
}

test("web actions belong to the viewed thread and only take the fields of the selected action", () => {
  const { row, command, state } = fixture();
  const rename = command("rename", { title: "  Plans ", threadId: "b", type: "thread.delete", regenerateTitle: true });
  assert.deepEqual(rename, { threadId: "a", commandId: rename.commandId, type: "thread.metadata.update", title: "Plans" });
  assert.throws(() => command("purge"));
  assert.equal(command("pin").type, "thread.pin");
  row.pinned = true;
  assert.equal(command("unpin").type, "thread.unpin");
  assert.throws(() => command("snooze", { until: "2000-01-01" }));
  const until = "9999-12-31T23:59:59.000Z";
  assert.equal(command("snooze", { until }).snoozedUntil, until);
  row.snoozedUntil = until;
  assert.equal(command("wake").type, "thread.unsnooze");
  // Seszat shell dates serialize to ISO but are not native Date objects.
  row.snoozedUntil = { toJSON: () => until };
  assert.equal(command("wake").type, "thread.unsnooze");
  assert.throws(() => command("snooze", { until }));
  assert.equal(command("unread").type, "thread.mark-unread");
  row.unread = true;
  state.reading = { at: "2026-01-01T10:00:00Z" };
  assert.equal(command("read", { at: until }).visitedAt, state.reading.at);
});

test("permissions and work are checked again after the menu opens", () => {
  const { host, row, command, list } = fixture();
  assert.equal(list().threads[0].menu.edit, true);
  assert.equal(command("settle").onlyIfIdle, true);
  row.activeRunId = "new";
  for (const action of ["settle", "settleAndStop", "archive", "unread"]) assert.throws(() => command(action));
  delete row.activeRunId;
  row.pendingBackgroundTasks = [true];
  row.holdsCompletion = false;
  assert.throws(() => command("settle"));
  assert.equal(command("settleAndStop").type, "thread.settle");
  row.holdsCompletion = true;
  assert.throws(() => command("settleAndStop"));
  row.pendingBackgroundTasks = [];
  row.recipient = true;
  assert.equal(command("pin").type, "thread.pin");
  for (const action of ["settle", "archive", "rename"]) assert.throws(() => command(action, { title: "other" }));
  host.threadMenu.operate = false;
  assert.equal(list().threads[0].menu, undefined);
  assert.throws(() => command("pin"));
});

test("list and conversation offer the same undo on the original thread", async () => {
  const { row, command, list, state } = fixture();
  const source = readFileSync(new URL("../web/page/web.js", import.meta.url), "utf8");
  const code = source.slice(source.indexOf("function listedThread("), source.indexOf("function snoozeDialog("));
  for (const [label, action, field, undo] of [
    ["Settle thread", "settle", "settledAt", "unsettle"], ["Archive thread", "archive", "archivedAt", "unarchive"],
  ]) {
    const calls = [];
    let back;
    const context = { nav: list(), current: {}, t: en => en, button: (_, run) => run,
      notice: (_, run) => { back = run; }, threadHelper: () => null,
      inThread: (ref, run) => run((method, params) => {
        assert.equal(method, "threadMenu");
        assert.equal(ref.threadId, "a");
        calls.push(command(params.action).type);
      }) };
    const actions = runInNewContext(code + "\nthreadActions", context);
    const items = actions(state, { handoff() {} });
    assert.deepEqual(items.map(item => item[0]), actions(state).map(item => item[0]));
    assert.equal(actions({ ...state, readOnly: true }, {})[0][0], "Copy link");
    assert.equal(actions({ ...state, readOnly: true }, {}).length, 1);
    await items.find(item => item[0] === label)[2]();
    row[field] = "now";
    context.current = { ...state, threadId: "b" };
    await back();
    assert.deepEqual(calls, ["thread." + action, "thread." + undo]);
    delete row[field];
  }
});

test("snooze presets use the desktop labels and collapse duplicate times", () => {
  for (const [locale, label] of [["en", "In 30 minutes"], ["pl", "Za 30 minut"]]) {
    const choices = snoozeChoices([{ minutes: 30 }, { minutes: 30 }], locale, locale === "pl");
    assert.equal(choices.length, 1);
    assert.ok(choices[0].label.startsWith(label));
  }
});
