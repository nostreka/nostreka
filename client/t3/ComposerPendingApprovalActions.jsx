// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code, apps/web/src/components/chat/
// ComposerPendingApprovalActions.tsx, TimelinePendingApprovalRow.tsx and ApprovalText.tsx.
// See seszat/T3-LICENSE.

import { memo, useId, useState } from "react";
import { Ellipsis, TriangleAlert } from "lucide-react";
import { approvalTextParts } from "./Approvals";
import { locale } from "../view/ui.js";

function ApprovalTextBox({ parts, detail, onClipped }) {
  const watch = box => {
    if (!box) return;
    if (detail === "end") box.scrollTop = box.scrollHeight;
    const measure = () => onClipped(box.scrollHeight > box.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  };
  return (
    <code ref={watch} data-approval-detail={detail} tabIndex={0} dir="ltr">
      {parts.map((part, index) => part.named ? <mark key={index}>{part.text}</mark> : part.text)}
    </code>
  );
}

const ApprovalText = memo(function ApprovalText({ text, t }) {
  const [clipped, setClipped] = useState(false);
  const [endClipped, setEndClipped] = useState(false);
  const { parts, tail, hiddenLength } = approvalTextParts(text);
  const cut = hiddenLength > 0;
  return (
    <div>
      <ApprovalTextBox parts={parts} detail={cut ? "cut" : "complete"} onClipped={setClipped} />
      {cut && <>
        <small className="warning">
          {t("Characters omitted from the middle", "Pominięte znaki w środku tekstu")} · {hiddenLength.toLocaleString(locale)}
        </small>
        <ApprovalTextBox parts={tail} detail="end" onClipped={setEndClipped} />
      </>}
      {(clipped || endClipped) && <small className="warning">
        {cut ? t("Scroll to review the visible sections.", "Przewiń, żeby przeczytać widoczne fragmenty.") :
          t("Scroll to read all of it.", "Przewiń, żeby przeczytać całość.")}
      </small>}
    </div>
  );
});

const optionLabels = new Map([
  ["Approve", "Zatwierdź"], ["Allow once", "Zezwól raz"], ["Decline", "Odrzuć"], ["Deny", "Odmów"],
  ["Always allow", "Zawsze zezwalaj"], ["Always allow this session", "Zawsze zezwalaj w tej sesji"],
  ["Allow session", "Zezwól na tę sesję"], ["Allow for this thread", "Zezwól w tym wątku"],
]);

export function ComposerPendingApprovalActions({ approval, disabled, feedback, onFeedback, onRespondToApproval, t }) {
  const [more, setMore] = useState(false);
  const moreId = useId();
  // Only decisions supplied for this request are valid, including session-wide grants.
  // Providers list them in either order. The action that goes ahead always comes first.
  const primaryOptions = ["accept", "decline"].flatMap(
    decision => approval.options.filter(option => option.decision === decision),
  );
  const moreOptions = approval.options.filter(
    option => option.decision !== "decline" && option.decision !== "accept",
  );
  const canDecline = approval.supportsFeedback !== false &&
    primaryOptions.some(option => option.decision === "decline");
  function action(option) {
    return (
      <div key={option.decision}>
        {option.warning && <small className="warning">{option.warning}</small>}
        <button type="button" className={option.decision === "accept" ? "primary" : "secondary"}
          disabled={disabled} aria-description={option.warning}
          onClick={() => onRespondToApproval({
            decision: option.decision,
            feedback: canDecline && option.decision === "decline" ? feedback.trim() || undefined : undefined,
          })}>
          {option.warning && <TriangleAlert aria-hidden />}
          <span dir="auto">{option.label === "Always allow in this project"
            ? t("Always allow in this folder", "Zawsze zezwalaj w tym folderze")
            : t(option.label, optionLabels.get(option.label) ?? option.label)}</span>
        </button>
      </div>
    );
  }
  return (
    <div className="approval-body">
      <ApprovalText text={approval.prompt} t={t} />
      {approval.detail && <ApprovalText text={approval.detail} t={t} />}
      {canDecline && <textarea disabled={disabled} aria-label={t("Reason for declining", "Powód odmowy")}
        placeholder={t("Feedback if you decline (optional)", "Powód odmowy (opcjonalnie)")}
        value={feedback} onChange={event => onFeedback(event.target.value)} />}
      <div className="approval-actions row wrap">
        {primaryOptions.map(action)}
        {moreOptions.length > 0 && <button type="button" className="secondary"
          aria-label={t("More approval options", "Więcej opcji zgody")} disabled={disabled}
          aria-expanded={more} aria-controls={moreId} onClick={() => setMore(!more)}>
          <Ellipsis />
        </button>}
      </div>
      <div id={moreId} hidden={!more} className="approval-actions row wrap">{moreOptions.map(action)}</div>
    </div>
  );
}
