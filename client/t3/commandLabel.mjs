// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, packages/client-runtime/src/work-log/commandLabel.ts.
// See seszat/T3-LICENSE.

// Unwrap a single quoted shell script. Keep compound invocations and incomplete quoting intact.
export function commandDisplayText(input) {
  const command = input.trim();
  const shell = /^(?:\/\S+\/)?(?:sh|bash|zsh|dash|ash|ksh|fish)\s+(?:-l?c\s*|--command=)/.exec(command);
  const wrapper = shell && /^(?:'([^']*)'|"((?:[^"\\]|\\.)*)")$/s.exec(command.slice(shell[0].length));
  const script = wrapper?.[1] ?? wrapper?.[2]?.replace(/\\(["$`\\])/g, "$1") ?? command;
  const label = script.length > 512 ? script.slice(0, 511).toWellFormed() + "…" : script;
  return label.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    ch => ch === "\u007f" ? "␡" : String.fromCharCode(0x2400 + ch.charCodeAt(0)));
}

// The live status names the program. The expanded step shows the command with arguments.
export function commandProgramName(label) {
  const command = label.replace(/^\s*(?:cd\s+[^;&\n]+(?:&&|;|\n)\s*)?/, "")
    .replace(/^(?:(?:env|sudo|exec|\w+=\S*)\s+)+/, "");
  const token = /^(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/.exec(command);
  return (token?.[1] ?? token?.[2] ?? token?.[3])?.split(/[\\/]/).at(-1) || label;
}
