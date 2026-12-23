// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useState } from "react";
import { t } from "./ui.js";

const plural = new Intl.PluralRules("pl");
const lineOf = scroll => scroll.current?.querySelector(".new-messages");

// Arriving fixes what is new until the person leaves. Reading the thread, here or on another
// device, moves the host's mark but not this line, and answers they watch arrive never join it.
export function useNewMessages(scroll, state, visible) {
  const [visit, setVisit] = useState(null);
  if (!visible) {
    if (visit) setVisit(null);
  } else if (!visit && !state.loading && !state.offline && !state.error) {
    const reading = state.mode === "thread" && state.reading;
    const last = reading && state.messages.findLast(m => m.incoming);
    setVisit(reading ? { since: reading.since, until: Date.parse(last?.createdAt ?? reading.at ?? reading.until) } : {});
  }
  const isNew = at => Date.parse(at) > visit.since;
  const messages = visit?.until ? state.messages.filter(m =>
    m.incoming && isNew(m.createdAt) && Date.parse(m.createdAt) <= visit.until) : [];
  const id = messages[0]?.id;
  const oldest = id && state.messages.find(m => m.ref?.threadId === state.threadId);
  const [reached, setReached] = useState(null);
  useLayoutEffect(() => {
    if (!id || reached === visit) return;
    // Everything above the bottom edge counts, so a fast scroll past the line is not missed.
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setReached(visit);
    }, { root: scroll.current, rootMargin: "10000000px 0px 0px 0px" });
    const line = lineOf(scroll);
    if (line) observer.observe(line);
    return () => observer.disconnect();
  }, [id, visit, reached]);
  return id && { id, count: messages.length, more: !!state.hasOlder && isNew(oldest.createdAt),
    below: reached !== visit, line: () => lineOf(scroll) };
}

export function NewMessages({ count, more }) {
  const label = (more ? t("More than ", "Ponad ") : "") + count + " " + t(count === 1 ? "new message" : "new messages",
    { one: "nowa wiadomość", few: "nowe wiadomości", many: "nowych wiadomości" }[plural.select(count)]);
  return <div className="new-messages" role="separator" aria-label={label}><span>{label}</span></div>;
}
