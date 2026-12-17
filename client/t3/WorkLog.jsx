// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/WorkLog.tsx.
// See seszat/T3-LICENSE.

export function WorkLogLine({ icon, label, trailing, wrapLabel }) {
  return <span className={"work-log-line" + (wrapLabel ? " wrap-label" : "")}>
    {icon && <span className="work-log-icon" aria-hidden="true">{icon}</span>}
    <span className={"grow" + (wrapLabel ? "" : " truncate")}>{label}</span>
    {trailing}
  </span>;
}

export function WorkLogButton({ icon, label, trailing, wrapLabel = false, ...buttonProps }) {
  return <button {...buttonProps} type="button" className="work-log-row">
    <WorkLogLine icon={icon} label={label} trailing={trailing} wrapLabel={wrapLabel} />
  </button>;
}

export function WorkLogRow({ icon, label, trailing, wrapLabel = false, children, ...rowProps }) {
  return <div {...rowProps} className="work-log-row">
    <WorkLogLine icon={icon} label={label} trailing={trailing} wrapLabel={wrapLabel} />
    {children}
  </div>;
}
