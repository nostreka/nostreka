// SPDX-License-Identifier: MPL-2.0
import { button, el, request, t } from "./ui.js";

// Imported cards are records. Only display known text fields and references to this archive.
const list = value => Array.isArray(value) ? value.filter(v => v != null) : [];
const text = value => typeof value === "string" || typeof value === "number" ? String(value) : "";
const join = (...parts) => parts.map(text).filter(Boolean).join(" · ");

export function originalReply(message) {
  const { ref, replyTo } = message;
  const who = ref.source === "tet" && replyTo.role === "assistant" ? "Tet" : null;
  const label = replyTo.isQuote ? t("Quoted from ", "Cytat: ") + (who ?? t("original message", "pierwotna wiadomość")) :
    t("Reply to ", "Odpowiedź na: ") + (who ?? t("original message", "pierwotna wiadomość"));
  const reply = button(label, () => request("openRef", {
    ref: { source: ref.source, environmentId: ref.environmentId, threadId: ref.threadId, messageId: replyTo.messageId },
  }), "reply-source");
  if (replyTo.text) reply.append(el("span", "snippet", text(replyTo.text)));
  return reply;
}

function facts(parent, rows) {
  const pairs = el("dl", "facts");
  for (const row of list(rows)) {
    if (!text(row.value)) continue;
    pairs.append(el("dt", "", text(row.label)), el("dd", row.strong ? "strong" : "", text(row.value)));
  }
  if (pairs.childElementCount) parent.append(pairs);
}

function items(parent, card, picture) {
  const options = el(card.ranked ? "ol" : "ul", "record-list");
  for (const item of list(card.items)) {
    const row = el("li", "", el("div", "row",
      el("strong", "grow", text(item.title)),
      el("span", "figure", text(item.value), item.valueSub && el("small", "", text(item.valueSub)))));
    const meta = join(item.sub, item.badge, item.status?.label, ...list(item.tags));
    if (meta) row.append(el("small", "", meta));
    const route = item.route;
    if (route) {
      const stop = point => join(point?.place, point?.time, point?.note);
      row.append(el("p", "", [stop(route.from), ...list(route.middle).map(text), stop(route.to)].join(" → ")),
        el("small", "", text(route.duration)));
      for (const point of list(route.stops)) row.append(el("small", "", join(point.label, point.place, point.detail)));
    }
    if (item.warning) row.append(el("p", "warning", text(item.warning)));
    if (item.detail) row.append(el("p", "", text(item.detail)));
    facts(row, item.facts);
    for (const journey of list(item.journeys)) {
      row.append(el("strong", "", join(journey.label, journey.summary)));
      for (const leg of list(journey.legs)) {
        row.append(el("p", "", join(leg.from?.place, leg.from?.time) + " → " + join(leg.to?.place, leg.to?.time)),
          el("small", "", join(leg.name, leg.detail, leg.after)));
      }
    }
    picture(row, item.image);
    options.append(row);
  }
  parent.append(options);
}

function comparison(parent, card, picture) {
  const table = el("table");
  const headings = el("tr", "", el("th", "", t("Option", "Opcja")));
  if (card.verdict) parent.append(el("p", "", text(card.verdict)));
  const columns = list(card.columns);
  columns.forEach((column, i) => {
    const heading = el("th", "", text(column.label ?? column));
    heading.scope = "col";
    if (column.sub) heading.append(el("small", "", text(column.sub)));
    if (card.winner === i) heading.append(el("small", "accent", t("Top pick", "Najlepszy wybór")));
    picture(heading, column.image);
    headings.append(heading);
  });
  const body = el("tbody");
  for (const entry of list(card.rows)) {
    const name = el("th", "", text(entry.label));
    name.scope = "row";
    const row = el("tr", "", name);
    columns.forEach((_, i) => {
      const value = text(entry.values?.[i]) || "—";
      row.append(el("td", "", entry.best === i ? el("strong", "accent", value) : value));
    });
    body.append(row);
  }
  table.append(el("thead", "", headings), body);
  const scroll = el("div", "comparison", table);
  scroll.tabIndex = 0;
  scroll.role = "region";
  scroll.ariaLabel = text(card.title) || t("Comparison", "Porównanie");
  parent.append(scroll);
}

function presentation(card, picture) {
  const box = el("section", "record stack", el("h3", "", text(card.title) || t("Archived card", "Karta z archiwum")));
  const summary = join(card.caption, card.status?.label, card.asOf);
  if (summary) box.append(el("small", "", summary));
  switch (card.type) {
    case "items":
      if (card.label) box.append(el("small", "", text(card.label)));
      items(box, card, picture);
      break;
    case "compare":
      comparison(box, card, picture);
      break;
    case "facts": {
      const stats = list(card.stats);
      if (stats.length) box.append(el("div", "stats", ...stats.map(s => el("div", "",
        el("small", "", text(s.label)), el("strong", "", text(s.value)), s.sub && el("small", "", text(s.sub))))));
      facts(box, [card.reference, ...list(card.items)]);
      break;
    }
    case "draft":
      box.append(el("small", "", join(card.status, card.via, card.when)));
      facts(box, [
        { label: t("From", "Od"), value: card.from },
        { label: t("To", "Do"), value: list(card.to).map(text).join(", ") },
        { label: t("Cc", "DW"), value: list(card.cc).map(text).join(", ") },
        { label: t("Subject", "Temat"), value: card.subject, strong: true },
        { label: t("Attachments", "Załączniki"), value: list(card.attachments).map(text).join(", ") },
      ]);
      box.append(el("p", "passage", text(card.body)));
      break;
    case "bug-report":
      box.append(el("p", "passage", text(card.summary)));
      break;
    case "image":
      picture(box, card);
      break;
    case "schedule":
      facts(box, list(card.items).map(i => ({ label: join(i.day, i.start, i.end), value: join(i.title, i.detail) })));
      break;
    case "schedule-run":
      box.append(el("strong", "", join(card.outcome, card.reason)));
      facts(box, [
        { label: t("Due", "Termin"), value: card.dueAt },
        { label: t("Started", "Początek"), value: card.startedAt },
        ...list(card.skipped).map(s => ({ label: s.reason, value: s.at })),
        { label: t("Next run", "Następne uruchomienie"), value: card.nextRunAt },
      ]);
      break;
    case "booking":
      for (const venue of [card, ...list(card.alternatives)]) {
        box.append(el("strong", "", join(venue.name, venue.status)));
        facts(box, venue.facts);
        for (const photo of list(venue.photos)) picture(box, photo);
        for (const line of list(venue.notes)) box.append(el("p", "", text(line)));
        const rating = venue.rating;
        if (rating) box.append(el("small", "", join(rating.sourceLabel,
          text(rating.value) + "/" + text(rating.scale), rating.summary)));
      }
      break;
    case "map":
      facts(box, list(card.places).map(p => ({
        label: p.name, value: join(p.description, text(p.latitude) + ", " + text(p.longitude)),
      })));
      break;
    case "chart":
      for (const series of list(card.series)) {
        box.append(el("strong", "", join(series.label, card.xLabel, card.yLabel)));
        facts(box, list(series.points).map(p => ({ label: p.label, value: (text(p.value) + " " + text(card.unit)).trim() })));
      }
      break;
    case "diagram": {
      const labels = new Map();
      for (const node of list(card.nodes)) {
        labels.set(node.id, text(node.label));
        box.append(el("p", "", join(node.label, node.detail)));
      }
      for (const edge of list(card.edges)) {
        box.append(el("small", "", join(labels.get(edge.from) + " → " + labels.get(edge.to), edge.label)));
      }
      break;
    }
    case "apps":
      box.append(el("p", "", list(card.services).map(text).join(", ")));
      break;
    case "flights": {
      const endpoint = p => join(p?.airport, p?.date, p?.time, p?.timeZone, p?.terminal);
      for (const option of list(card.options)) {
        box.append(el("strong", "", join(option.label, option.status, option.bookingReference,
          option.price, option.baggage, option.recommended && t("Recommended", "Polecane"))));
        for (const trip of list(option.journeys)) {
          box.append(el("small", "", join(trip.label, trip.duration)));
          for (const leg of list(trip.segments)) {
            box.append(el("div", "", endpoint(leg.departure) + " → " + endpoint(leg.arrival),
              el("small", "", join(leg.airline, leg.flightNumber, leg.aircraft, leg.cabin, leg.duration))));
            for (const stop of list(leg.technicalStops)) box.append(el("small", "", join(stop.airport, stop.duration, stop.details)));
            const change = leg.connectionAfter;
            if (change) box.append(el("small", "", join(t("Connection", "Przesiadka"), change.duration, change.details)));
          }
        }
      }
      break;
    }
    case "seats":
      box.append(el("p", "", join(card.flight, card.aircraft, card.coverage?.description)));
      for (const section of list(card.sections)) {
        const pick = card.recommended?.sectionId === section.id && card.recommended?.seatLabel;
        box.append(el("strong", "", join(section.name, section.deck, pick && t("Recommended ", "Polecane: ") + text(pick))));
        facts(box, list(section.rows).map(row => ({
          label: row.label,
          value: list(row.groups).flatMap(group => list(group).map(s => join(s.label, s.status, s.price, s.note))).join("\n"),
        })));
      }
      break;
    default:
      box.append(el("small", "", join(t("Archived card", "Karta z archiwum"), card.type)));
  }
  if (card.note) box.append(el("p", "", text(card.note)));
  const sources = list(card.sources).map(s => text(s.label)).filter(Boolean);
  if (sources.length) box.append(el("small", "", sources.join(" · ")));
  return box;
}

// Resolve before row reuse. Loading earlier history can supply a missing question.
export function withAnswerLabels(messages) {
  const needsLabel = m => m.historical && !m.text?.trim() && m.historicalCardAnswer?.questionAnswer;
  if (!messages.some(needsLabel)) return messages;
  const key = (ref, id) => JSON.stringify([ref.source, ref.environmentId, ref.threadId, id]);
  const questions = new Map();
  for (const { ref, historicalQuestion } of messages) {
    if (historicalQuestion) questions.set(key(ref, ref.messageId), list(historicalQuestion.answerChoices?.options));
  }
  return messages.map(message => {
    if (!needsLabel(message)) return message;
    const { questionAnswer } = message.historicalCardAnswer;
    const ids = list(questionAnswer.choiceIds);
    if (!ids.length) return { ...message, answerLabel: questionAnswer.custom ? t("Custom response", "Własna odpowiedź") : "" };
    const options = questions.get(key(message.ref, message.replyTo?.messageId)) || [];
    const labels = options.filter(option => ids.includes(option.id)).map(option => text(option.label));
    const count = ids.length === 1 ? t("1 choice", "1 opcja") : t(ids.length + " choices", "Wybrane opcje: " + ids.length);
    return { ...message, answerLabel: labels.length === ids.length ? labels.join(", ") : count };
  });
}

export function records(body, message, picture) {
  if (message.presentation) body.append(presentation(message.presentation, picture));
  const approval = message.historicalApproval;
  if (approval) {
    const box = el("section", "record stack", el("small", "",
      join(t("Past approval", "Dawna zgoda"), approval.state !== "historical" && approval.state)));
    const details = new Set([approval.title || approval.action, approval.cardQuestion, approval.failure].map(text));
    for (const line of details) if (line && line !== message.text) box.append(el("p", "passage", line));
    body.append(box);
  }
  const question = message.historicalQuestion;
  if (question) {
    const state = question.questionState !== "historical" && question.questionState;
    const box = el("section", "record stack", el("small", "", join(t("Past question", "Dawne pytanie"), state || question.interaction?.status)));
    const chosen = new Set(list(question.choiceAnswer?.choiceIds ?? question.interaction?.selectedOptionIds));
    for (const option of list(question.answerChoices?.options)) {
      const selected = chosen.has(option.id);
      box.append(el("div", "", el(selected ? "strong" : "span", selected ? "accent" : "", text(option.label)),
        selected && el("span", "answer", t("Selected", "Wybrano")), option.description && el("small", "", text(option.description))));
    }
    if (question.choiceAnswer?.text) box.append(el("blockquote", "", text(question.choiceAnswer.text)));
    body.append(box);
  }
  if (message.cardAnswer || message.historicalCardAnswer) {
    const decision = message.historicalCardAnswer?.approvalAnswer;
    const value = typeof decision === "boolean" ? (decision ? t("Approved", "Zaakceptowano") : t("Declined", "Odrzucono")) : message.answerLabel;
    body.prepend(el("small", "", t("Recorded answer", "Zapisana odpowiedź")));
    if (value && value !== message.text?.trim()) body.append(el("p", "", value));
  }
}

export function oldReactions(message) {
  return list(message.reactions).map(({ actor, reaction }) => {
    const by = actor === "assistant" ? "Tet" : actor === "user" ? t("You", "Ty") : text(actor);
    return el("span", "past-reaction", text(reaction), " ", by);
  });
}
