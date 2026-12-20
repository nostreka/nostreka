// SPDX-License-Identifier: MPL-2.0
export const redirectUri = "https://nostreka.com/oauth/callback";

export async function authorize(win, begin, signal, openTab) {
  const result = await begin();
  signal.throwIfAborted();
  if (!result.authorizationUrl) return result;
  const url = new URL(result.authorizationUrl);
  const state = url.searchParams.get("state");
  if (!state || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Invalid sign-in URL");
  const browser = win.gBrowser;
  const tab = await openTab(win, url.href);
  if (!tab || tab.closing) throw new Error("Sign-in cancelled");
  if (signal.aborted) {
    browser.removeTab(tab);
    signal.throwIfAborted();
  }
  const pending = Promise.withResolvers();
  function callback(uri) {
    if (!uri?.spec.startsWith(redirectUri + "?")) return false;
    const params = new URL(uri.spec).searchParams;
    if (params.get("state") !== state) return false;
    pending.resolve({ state, code: params.get("code") ?? undefined, iss: params.get("iss") ?? undefined,
      error: params.get("error") ?? undefined });
    return true;
  }
  // HTTP redirects can arrive before the first location change in a remote tab.
  function intercept(subject) {
    const channel = subject.QueryInterface(Ci.nsIHttpChannel);
    if (channel.loadInfo.externalContentPolicyType === Ci.nsIContentPolicy.TYPE_DOCUMENT &&
        channel.loadInfo.browsingContext?.embedderElement === tab.linkedBrowser &&
        callback(channel.URI)) channel.cancel(Cr.NS_BINDING_ABORTED);
  }
  const progress = {
    onLocationChange(target, webProgress, request, uri) {
      if (target === tab.linkedBrowser && webProgress.isTopLevel && callback(uri)) target.stop();
    },
  };
  const cancel = () => pending.reject(new Error("Sign-in cancelled"));
  browser.addTabsProgressListener(progress);
  Services.obs.addObserver(intercept, "http-on-modify-request");
  tab.addEventListener("TabClose", cancel);
  signal.addEventListener("abort", cancel);
  const timer = win.setTimeout(cancel, 600000);
  try {
    return await pending.promise;
  } finally {
    win.clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    tab.removeEventListener("TabClose", cancel);
    Services.obs.removeObserver(intercept, "http-on-modify-request");
    browser.removeTabsProgressListener(progress);
    if (!tab.closing) browser.removeTab(tab);
  }
}
