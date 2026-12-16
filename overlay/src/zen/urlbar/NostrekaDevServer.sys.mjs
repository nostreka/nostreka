// SPDX-License-Identifier: MPL-2.0
import { broker } from "./NostrekaHost.sys.mjs";

const active = new Map();
const topic = "http-on-modify-request";
const header = "x-nostreka-preview";

export function isDevServerURI(uri) {
  return !!uri && ["http", "ws"].includes(uri.scheme) &&
    /^nostreka-[0-9a-f-]{36}\.localhost$/.test(uri.asciiHost);
}

// The random hostname gives each tab its own web origin. Only chrome can
// attest which top-level browsing context requested the document or socket.
function authorize(subject) {
  const channel = subject.QueryInterface(Ci.nsIHttpChannel);
  const uri = channel.URI;
  if (!isDevServerURI(uri)) return;
  const route = active.get(uri.hostPort);
  const info = channel.loadInfo;
  if (!route || route.group.login || !route.current(route.group) ||
      !route.tab.isConnected || route.tab.closing ||
      info.targetBrowsingContext?.top !== route.tab.linkedBrowser.browsingContext ||
      info.originAttributes.userContextId !== route.container) {
    channel.cancel(Cr.NS_ERROR_ABORT);
    return;
  }
  channel.loadFlags |= Ci.nsIRequest.LOAD_BYPASS_CACHE | Ci.nsIRequest.INHIBIT_CACHING;
  channel.setRequestHeader(header, route.server.proof, false);
}

export function devServerURI(item, target, current) {
  const { server, path = "" } = target;
  if (!server || typeof path !== "string" || /[\u0000-\u001f\\]/.test(path) ||
      !/^[\w-]{43}$/.test(server.proof)) throw new Error("Development server unavailable.");
  const uri = Services.io.newURI(server.origin + "/" + path.replace(/^\/+/, ""));
  if (!isDevServerURI(uri) || uri.asciiHost !== "nostreka-" + server.id + ".localhost" ||
      uri.prePath !== server.origin || uri.userPass || active.has(uri.hostPort))
    throw new Error("Invalid development server address.");
  if (!active.size) Services.obs.addObserver(authorize, topic);
  const { tab, group, container } = item;
  active.set(uri.hostPort, { tab, group, container, server, current });
  item.devServerTarget = uri.hostPort;
  return uri;
}

export function releaseDevServer(item) {
  const route = active.get(item.devServerTarget);
  if (!route || route.tab !== item.tab) return;
  active.delete(item.devServerTarget);
  delete item.devServerTarget;
  if (!active.size) Services.obs.removeObserver(authorize, topic);
  void broker("closeDevServer", { id: route.server.id }).catch(() => {});
}
