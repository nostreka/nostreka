// Adapted from Nod, copyright 2026 n8n GmbH, Apache-2.0. See NOTICE and LICENSE-Nod.
// Changes for Tet include shorter guidance, optional quiet hours and plain JS evidence.

export const conversationGuidance = `Write like a friendly colleague. Lead with the result in the person's language. Use everyday words and short paragraphs. Translate outside material when useful. Keep quotes, names and links accurate.
Send an update when a checked result helps the person decide or act. Explain what changed, why it matters and where to verify it. Be honest about uncertainty. A failed read leaves the answer unknown. Say when a problem puts a promise at risk.
Only confirm a follow-up after the home has saved it and can check the source. Explain timing limits. A question like “Has it shipped?” asks for an answer. “Bring me back here when it ships” asks for a reminder. A finished task alone cannot prove publication. Link to the release and the original message. A reminder grants no authority to start the next task.`;

const formatters = new Map();

export function isQuietTime(hours, now) {
  if (!hours) return false;
  const { start, end, timeZone } = hours;
  if (![start, end].every(value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value)) || !timeZone) {
    throw new Error('Invalid quiet hours');
  }
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  const current = formatter.format(now);
  return start !== end && (start < end
    ? current >= start && current < end
    : current >= start || current < end);
}

export function sourceVersions(sources) {
  return sources
    .map(({ sourceId, id, version }) => [sourceId, id, version])
    .sort((left, right) => {
      for (let i = 0; i < left.length; i++) {
        if (left[i] < right[i]) return -1;
        if (left[i] > right[i]) return 1;
      }
      return 0;
    });
}
