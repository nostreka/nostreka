// SPDX-License-Identifier: MPL-2.0
// The home appends compact JSON to the tool title and truncates long summaries.
// Always show the complete bound arguments, including nested values.
export function describeAction(action, t) {
  const { summary, args, integration, tool, expiresAt, outcome } = action;
  const [name, ...parts] = summary.split(" · ");
  const title = parts.join(" · ").split(" {")[0] || tool;
  const details = Object.entries(args).map(([key, value]) => key + ": " + JSON.stringify(value));
  const deadline = new Date(expiresAt);
  const status = action.status === "pending" && !(deadline > Date.now()) ? "expired" : action.status;
  const label = {
    pending: t("Waiting for you", "Czeka na Ciebie"), running: t("Running…", "W toku…"),
    done: t("Done", "Gotowe"), failed: t("Failed", "Nie udało się"),
    declined: t("Declined", "Odrzucono"), expired: t("Expired", "Wygasło"),
    unknown: t("Outcome unknown", "Wynik nieznany"),
  }[status];
  const result = status === "unknown" ? t("Check what happened before asking again.",
    "Sprawdź, co się stało, zanim poprosisz ponownie.") : outcome?.error || outcome?.text;
  return { name, title, status, label, result, details: [integration, tool].join(" · ") +
    (details.length ? "\n" + details.join("\n") : ""),
    expiry: t("Expires ", "Wygasa ") + deadline.toLocaleString(t("en", "pl"), { dateStyle: "short", timeStyle: "short" }) };
}

// A quiet catalog can outlive the deadline. Redraw once when the next decision expires.
export function waitingCount(rows, win, refresh) {
  const now = Date.now();
  let count = 0, next = Infinity;
  for (const { action } of rows) {
    if (!action) count++;
    else if (action.status === "pending" && Date.parse(action.expiresAt) > now) {
      count++;
      next = Math.min(next, Date.parse(action.expiresAt));
    }
  }
  return { count, timer: Number.isFinite(next) ? win.setTimeout(refresh, next - now) : undefined };
}

// Both conversation pickers rebuild their rows on catalog changes. Keep the receipt
// for a decision made in this list until the person leaves the waiting filter.
export function waitingAction(action, link, el, t, decide, selected, report) {
  const box = el("div", "integration-row", link);
  const info = el("div", "integration-details");
  const controls = el("div", "integration-buttons");
  controls.setAttribute("role", "status");
  box.append(info, controls);
  function render(row) {
    const { name, title, status, label, details, expiry, result } = describeAction(row, t);
    info.replaceChildren(el("strong", "", name + " · " + title), el("div", "", details));
    if (status !== "pending") {
      controls.replaceChildren([label, result].filter(Boolean).join(" · "));
      return;
    }
    info.append(el("small", "", expiry));
    const yes = el("button", "primary", t("Yes", "Tak"));
    const no = el("button", "secondary", t("No", "Nie"));
    controls.replaceChildren(yes, no);
    yes.disabled = no.disabled = selected.has(row.id);
    async function choose(approve) {
      if (Date.parse(row.expiresAt) <= Date.now()) return render(row);
      selected.add(row.id);
      yes.disabled = no.disabled = true;
      try {
        render(await decide({ id: row.id, approve }));
      } catch (error) {
        selected.delete(row.id);
        yes.disabled = no.disabled = false;
        report(error);
      }
    }
    yes.onclick = () => choose(true);
    no.onclick = () => choose(false);
  }
  render(action);
  return box;
}
