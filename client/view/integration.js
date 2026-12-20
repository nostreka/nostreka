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
    continued: t("Continued", "Kontynuowano"),
    unknown: t("Outcome unknown", "Wynik nieznany"),
  }[status];
  const result = status === "unknown" ? t("Check what happened before asking again.",
    "Sprawdź, co się stało, zanim poprosisz ponownie.") : outcome?.error || outcome?.text;
  const { id, input } = action;
  const yes = t("Yes", "Tak"), no = t("No", "Nie");
  const buttons = input ? input.choices.map(({ label, value }) => ({
    text: label ?? (typeof value === "boolean" ? (value ? yes : no) : value),
    params: { id, approve: true, choice: value },
  })) : [{ text: yes, params: { id, approve: true } }];
  buttons.push({ text: input ? t("Decline", "Odrzuć") : no, params: { id, approve: false } });
  const source = input && t("Question from the integration", "Pytanie od integracji");
  return { name, title, status, label, result, source, buttons, details: [integration, tool].join(" · ") +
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
  const controls = el("div", action.input ? "integration-buttons choices" : "integration-buttons");
  controls.setAttribute("role", "status");
  box.append(info, controls);
  function render(row) {
    const { name, title, status, label, details, expiry, result, source, buttons } = describeAction(row, t);
    info.replaceChildren(el("strong", "", name + " · " + title), el("div", "", details));
    if (row.input) info.append(el("small", "", source), el("div", "", row.input.message));
    if (status !== "pending") {
      controls.replaceChildren([label, result].filter(Boolean).join(" · "));
      return;
    }
    info.append(el("small", "", expiry));
    const options = buttons.map(({ text, params }) => {
      const button = el("button", params.approve ? "primary" : "secondary", text);
      button.disabled = selected.has(row.id);
      button.onclick = () => choose(params);
      return button;
    });
    controls.replaceChildren(...options);
    async function choose(params) {
      if (Date.parse(row.expiresAt) <= Date.now()) return render(row);
      selected.add(row.id);
      for (const button of options) button.disabled = true;
      try {
        render(await decide(params));
      } catch (error) {
        selected.delete(row.id);
        for (const button of options) button.disabled = false;
        report(error);
      }
    }
  }
  render(action);
  return box;
}
