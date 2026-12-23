---
name: migrating
description: "Use when changing the format or meaning of existing data, evolving a contract across independently updated versions, or deciding when to retire an old path."
for: work
---

# Migrating

Identify the data and behavior that must survive the change. Find the readers,
writers and consumers that can still run, including installed clients, queued
work and long-lived processes where relevant.

If all affected parts switch together and nothing needs the old format, prefer
a direct change. Otherwise check the combinations that can actually occur
during rollout or recovery. For example, an old client may write to the new
server while an old worker still reads from the upgraded database.

Make each intermediate state usable. Introduce support for the new format
before switching writers when old readers would break. For data moves,
account for concurrent writes and check that an interrupted run can resume
without losing or duplicating records. Before resuming, inspect what was
converted and what older writers have changed since. Compare results on
the same representative inputs before and after the change, explaining
any intended differences.

Name the evidence needed to proceed. Verify the deployed capability before
enabling a dependent feature. Retire the old path only when the agreed
support policy and actual rollout allow it. Merging a client update tells
you nothing about which versions people have installed.

If a condition remains unmet, preserve the working state and report what
still depends on it. Follow the existing delivery and approval rules for
each operation.
