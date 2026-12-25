// SPDX-License-Identifier: MPL-2.0
import { memo, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { request, run, t } from "./ui.js";

// Only defer the notice after a live connection, or in a view that opens from a saved copy. A restarting host needs up to 45 seconds.
export function useGrace(disconnected, ms = 45_000, opening = false) {
  const [expired, setExpired] = useState(disconnected && !opening);
  useLayoutEffect(() => {
    if (!disconnected) {
      setExpired(false);
      return;
    }
    if (expired) return;
    const timer = setTimeout(() => setExpired(true), ms);
    return () => clearTimeout(timer);
  }, [disconnected, expired, ms]);
  return disconnected && !expired;
}

// Computers restart and sleep. That is routine, so mention missing jobs only when it lasts, and calmly.
export function PartialJobs({ partial }) {
  const brief = useGrace(!!partial);
  return partial && !brief && <small role="status">{t("Some computers couldn’t report their jobs.",
    "Nie udało się pobrać zadań ze wszystkich komputerów.")}</small>;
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
