// SPDX-License-Identifier: MIT
// Copyright (c) 2026 T3 Tools Inc. Adapted from T3 Code v0.1.16, apps/web/src/components/chat/MessagesTimeline.tsx.
// See seszat/T3-LICENSE.

import { createContext, use } from "react";
import { TurnFoldTimelineRow, WorkGroupTimelineRow, WorkingTimelineRow } from "./TimelineWorkGroupRows.jsx";
import { Plan, WorkLog } from "../view/work.jsx";
import { HelperReply } from "../view/matters.jsx";
import { IntegrationCard } from "../view/integration-card.jsx";
import { Message } from "../view/messages.jsx";
import { NewMessages } from "../view/new-messages.jsx";

const TimelineRowCtx = createContext(null);

export function keyExtractor(row) {
  const ref = row.ref;
  return ref ? JSON.stringify([ref.source, ref.environmentId, ref.threadId, row.id]) : row.id;
}

function TimelineRowContent({ row }) {
  const { open, toggle, team, plan, flags, links, signature, focusId, state } = use(TimelineRowCtx);
  if (row.helper && row.reply) return <HelperReply row={row} links={links} state={state} />;
  if (row.action) return <IntegrationCard action={row.action} state={state} />;
  if (row.kind === "working") return <WorkingTimelineRow row={row} />;
  if (row.divider) return <TurnFoldTimelineRow row={row.divider} expanded={open.has(row.id)} toggle={toggle} />;
  if (row.kind === "work-live" || row.kind === "work-toggle")
    return <WorkGroupTimelineRow row={row} toggle={toggle} />;
  if (row.plan && plan?.length) return <section className="work-log live-work"><Plan steps={plan} inline /></section>;
  if (row.entries && !row.ref) return <WorkLog group={row} team={team} offline={flags.offline} open={open} toggle={toggle} />;
  return <Message message={row} flags={flags} links={links} signature={signature} focus={focusId === row.id} />;
}

export function MessagesTimeline({ rows, news, ...sharedState }) {
  return <TimelineRowCtx value={sharedState}>
    <div className="messages chat-content-lane" data-timeline-root="">
      {rows.flatMap(item => [
        news && item.id === news.id && <NewMessages key="new-messages" count={news.count} more={news.more} />,
        <TimelineRowContent key={keyExtractor(item)} row={item} />,
      ])}
    </div>
  </TimelineRowCtx>;
}
