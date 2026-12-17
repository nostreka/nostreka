// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/MessageCopyButton.tsx.
// See seszat/T3-LICENSE.
import { memo, useEffect, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { t } from "../view/ui.js";
import { Tool } from "../view/controls.jsx";

export const MessageCopyButton = memo(function MessageCopyButton({
  text, label = t("Copy message", "Kopiuj wiadomość"), timeout = 1000,
}) {
  const [isCopied, setCopied] = useState(false);
  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setCopied(false), timeout);
    return () => clearTimeout(timer);
  }, [isCopied, timeout]);

  return <Tool className="message-copy" disabled={isCopied} icon={isCopied ? CheckIcon : CopyIcon}
    label={isCopied ? t("Copied", "Skopiowano") : label} action={async () => {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    }} />;
});
