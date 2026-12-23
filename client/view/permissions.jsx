// SPDX-License-Identifier: MPL-2.0
import { useId, useRef } from "react";
import { Check, ChevronDown, LockKeyhole, ShieldAlert } from "lucide-react";
import { permissionModes } from "./permission-modes.js";
import { request, run, t } from "./ui.js";

// What the agent of a new thread may do, before its first message.
export function DraftPermissions({ permissions: { mode, modes }, disabled }) {
  const id = useId();
  const anchor = useRef();
  const list = useRef();
  const [name, hint] = permissionModes[mode];
  const label = t("Permissions", "Uprawnienia") + " · " + name;
  const content = <>{mode === "full-access" ? <ShieldAlert aria-hidden /> : <LockKeyhole aria-hidden />}
    <span className="truncate">{name}</span></>;
  if (!modes.some(other => other !== mode)) return <span className="draft-permissions row" role="img" aria-label={label} title={hint}>{content}</span>;
  return <>
    <button className="draft-permissions" ref={anchor} popoverTarget={id} aria-label={label} title={hint} disabled={disabled}>{content}<ChevronDown aria-hidden /></button>
    <div popover="auto" id={id} ref={list} className="pr-list permission-list" role="group" aria-label={t("Permissions", "Uprawnienia")}
      onBeforeToggle={e => {
        if (e.newState !== "open") return;
        const rect = anchor.current.getBoundingClientRect();
        e.currentTarget.style.left = Math.max(8, Math.min(innerWidth - 368, rect.left)) + "px";
        e.currentTarget.style.top = rect.bottom + 6 + "px";
      }} onToggle={e => { if (e.newState === "open") e.currentTarget.querySelector("[aria-pressed=true]")?.focus(); }}>
      {modes.map(other => <button key={other} aria-pressed={other === mode} onClick={e => run(e.currentTarget, async () => {
        await request("choosePermissions", { mode: other });
        list.current?.hidePopover();
      })}>
        <span className="row"><b>{permissionModes[other][0]}</b>{other === mode && <Check aria-hidden />}</span>
        <small>{permissionModes[other][1]}</small>
      </button>)}
    </div>
  </>;
}
