// SPDX-License-Identifier: MPL-2.0
import { memo, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { request, run, t } from "./ui.js";

// Only defer the notice after a live connection. Actions still use the real connection state.
export function useOfflineGrace(disconnected) {
  const [expired, setExpired] = useState(disconnected);
  useLayoutEffect(() => {
    if (!disconnected) {
      setExpired(false);
      return;
    }
    if (expired) return;
    const timer = setTimeout(() => setExpired(true), 20_000);
    return () => clearTimeout(timer);
  }, [disconnected, expired]);
  return disconnected && !expired;
}

export function Tool({ label, icon: Icon, action, className = "", children, ...props }) {
  return <button type="button" className={"tool " + className} title={label} aria-label={label}
    onClick={event => run(event.currentTarget, action)} {...props}>
    {Icon && <Icon aria-hidden="true" />}{children}
  </button>;
}

export function CopyText({ text, label = t("Copy message", "Kopiuj wiadomość") }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef();
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  return <Tool icon={copied ? Check : Copy} label={copied ? t("Copied", "Skopiowano") : label} action={async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  }} />;
}

// The library and approval forms own their DOM. In particular a stream update
// must not replace a half-written answer or change the focused option.
export const Record = memo(function Record({ render }) {
  const ref = useRef(null);
  useLayoutEffect(() => { ref.current.replaceChildren(...[render()].flat()); });
  return <div className="record-host" ref={ref} />;
}, (before, after) => before.identity === after.identity);

export function openReference(ref) {
  return request("openRef", { ref });
}
