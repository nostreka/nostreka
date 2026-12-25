// SPDX-License-Identifier: MPL-2.0

// The owner's paired device or unlocked web session edits every Space over its
// Tet route, under the rules of an `edit` grant. The home still checks each Space.
export async function guidanceEditor(tet, device, current, { permanent = true } = {}) {
  if (!tet?.guidance && !tet?.socket) return;
  const { guidanceGrant } = await import("../shared/guidance.mjs");
  const { homeEnvironmentId } = tet;
  return (call, signal) => guidanceGrant(tet, { device, current, signal, permanent,
    guidance: { access: "edit", homeEnvironmentId, spaceId: call?.spaceId } })(call, signal);
}

// The operator has checked the local person, the channel and both endpoints.
// Only the owner's authenticated envelope supplies the private scope.
export async function serveGuidance(channel, route, tet, current) {
  const { device, guidance, side, service } = route;
  if (!current() || side !== "host" || service !== "guidance" ||
      !tet || tet.homeEnvironmentId !== guidance?.homeEnvironmentId) return channel.close();
  const { guidanceGrant } = await import("../shared/guidance.mjs");
  if (!current()) return channel.close();
  const lifetime = new AbortController();
  const request = guidanceGrant(tet, { device, guidance, current, signal: lifetime.signal, permanent: route.expires === undefined });
  const pending = new Map();
  const close = channel.onclose;
  channel.onclose = () => {
    lifetime.abort();
    close?.();
  };
  channel.onmessage = ({ id, call, abort }) => {
    if (!current() || !Number.isSafeInteger(id)) return channel.close();
    if (abort === true) return pending.get(id)?.abort();
    if (pending.has(id)) return channel.close();
    if (pending.size >= 16) {
      void channel.send({ id, status: 429, data: { error: "Too many concurrent requests." } }).catch(() => channel.close());
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime.signal, AbortSignal.timeout(30_000)]);
    pending.set(id, controller);
    request(call, signal).then(({ status, data }) => {
      if (!current() || signal.aborted) return;
      return channel.send({ id, status, data });
    }).catch(() => channel.close()).finally(() => pending.delete(id));
  };
}
