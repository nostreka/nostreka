// SPDX-License-Identifier: MPL-2.0
// Sign in to a page of a remote Firefox tab with what this device has: a
// password manager extension, saved passwords, a passkey or a security key.
//
// The remote page's sign-in opens as a local tab over the remote view. The tab
// has the address of the site, so extensions and keys treat it as that site,
// but its document comes from here and nothing goes to the network. The result
// travels to the remote page outside of the thread's view.
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

ChromeUtils.registerWindowActor("NostrekaRemoteSignIn", {
  parent: { esModuleURI: "resource:///modules/NostrekaRemoteSignIn.sys.mjs" },
  child: { esModuleURI: "resource:///modules/NostrekaRemoteSignInChild.sys.mjs" },
  matches: ["https://*/*"],
  safeForUntrustedWebProcess: true,
});

// Only this module talks to the actor, and only in a tab it opened itself.
export class NostrekaRemoteSignInParent extends JSWindowActorParent {}

const pl = /^pl\b/i.test(Services.locale.requestedLocale) || /-PL$/i.test(Services.locale.regionalPrefsLocales[0]);
const t = (en, polish) => pl ? polish : en;
// No service worker, cache or cookie of the person's own tabs takes part. The
// number belongs to no container that Firefox or the person can create.
const container = 0x7ffffe00;
const waits = { settle: 1500, stuck: 8000 };

const safe = text => String(text).replace(/[&<>"']/g, c => "&#" + c.charCodeAt(0) + ";");
const labels = {
  username: t("Email or username", "E-mail lub nazwa użytkownika"),
  password: t("Password", "Hasło"),
  otp: t("One-time code", "Kod jednorazowy"),
};
const known = /^(username|email|tel|current-password|new-password|one-time-code|webauthn)$/;

function page({ url, login, passkey, host }) {
  const site = safe(url.host);
  const fields = (login?.fields ?? []).map(({ kind, type, name, htmlId, autocomplete, label }, i) => {
    // Keep what a password manager recognizes the site's own field by.
    const tokens = autocomplete.split(/\s+/).filter(token => known.test(token));
    if (kind === "username" && passkey && !tokens.includes("webauthn")) tokens.push("webauthn");
    const hint = tokens.join(" ") || { username: "username", password: "current-password", otp: "one-time-code" }[kind];
    const id = safe(htmlId || "field-" + i);
    return `<label for="${id}">${safe(label || labels[kind])}</label>
      <input id="${id}" name="${safe(name || kind)}" type="${["password", "email", "tel"].includes(type) ? type : "text"}"
        autocomplete="${safe(hint)}" ${kind === "otp" ? 'inputmode="numeric"' : ""} autocapitalize="none" spellcheck="false" required>`;
  }).join("");
  const last = login?.fields.some(({ kind }) => kind !== "username");
  const title = t("Sign in to ", "Zaloguj się do ") + site;
  return `<!doctype html><html lang="${pl ? "pl" : "en"}"><meta charset="utf-8"><title>${title}</title>
<link rel="icon" href="data:,"><meta name="viewport" content="width=device-width">
<style>
  :root { color-scheme: light dark; font: 15px/1.45 system-ui, sans-serif; background: light-dark(#f4f6fa, #0c0f14); color: light-dark(#171c24, #f1f5fc) }
  body { margin: 0; min-height: 100vh; display: grid; place-items: start center; padding: min(12vh, 96px) 16px 320px; box-sizing: border-box }
  main { width: min(380px, 100%); box-sizing: border-box; padding: 28px; border-radius: 14px; background: light-dark(#fff, #12151b); box-shadow: 0 1px 2px #0002, 0 12px 40px #0002 }
  h1 { font-size: 19px; line-height: 1.3; margin: 0 0 6px; overflow-wrap: anywhere }
  p { margin: 0 0 18px; color: light-dark(#5a6473, #a4afbf) }
  label { display: block; margin: 14px 0 5px; font-weight: 600 }
  input { width: 100%; box-sizing: border-box; font: inherit; height: 42px; padding: 0 12px; border: 1px solid light-dark(#c9d0db, #38404d); border-radius: 9px; background: transparent; color: inherit }
  button { width: 100%; margin-top: 20px; height: 42px; font: inherit; font-weight: 600; border: 0; border-radius: 9px; background: #245aea; color: #fff }
  button:disabled { opacity: .55 }
  :focus-visible { outline: 2px solid #245aea; outline-offset: 2px }
  [role=status] { margin: 16px 0 0 } [role=status]:empty { display: none }
</style>
<main><h1>${title}</h1>
<p>${login
    ? t("This page is on your computer. What you enter goes to the remote tab", "Ta strona jest na Twoim komputerze. Dane trafią do zdalnej karty")
    : t("The remote tab asks for a passkey or a security key. The key stays here and only the signed answer goes to the remote tab",
      "Zdalna karta prosi o passkey lub klucz bezpieczeństwa. Klucz zostaje u Ciebie, do zdalnej karty trafi tylko podpisana odpowiedź")
  }${host ? t(" on ", " na ") + safe(host) : ""}.</p>
${login ? `<form>${fields}<button>${last ? t("Sign in", "Zaloguj się") : t("Next", "Dalej")}</button></form>` : ""}
<p role="status">${login ? "" : t("Follow the prompt from your browser or password manager.", "Postępuj zgodnie z monitem przeglądarki lub menedżera haseł.")}</p>
</main></html>`;
}

// Answer the one navigation of our tab here. Everything else it might load is
// refused, so the site never hears about this page.
class Shadow {
  constructor(browserId) {
    this.browserId = browserId;
    this.html = null;
    Services.obs.addObserver(this, "http-on-before-connect");
  }
  observe(subject) {
    let channel;
    try { channel = subject.QueryInterface(Ci.nsIHttpChannel); } catch { return; }
    const { loadInfo } = channel;
    const context = loadInfo.targetBrowsingContext ?? loadInfo.browsingContext;
    if (context?.top.browserId !== this.browserId) return;
    // An extension's own requests, such as icons for its menu, are its business.
    if (loadInfo.triggeringPrincipal?.isAddonOrExpandedAddonPrincipal) return;
    const { html } = this;
    this.html = null;
    if (html === null || loadInfo.externalContentPolicyType !== Ci.nsIContentPolicy.TYPE_DOCUMENT)
      return channel.cancel(Cr.NS_ERROR_CONTENT_BLOCKED);
    const response = Cc["@mozilla.org/network/replaced-http-response;1"].createInstance(Ci.nsIReplacedHttpResponse);
    response.responseStatus = 200;
    response.responseStatusText = "OK";
    response.responseBody = String.fromCharCode(...new TextEncoder().encode(html));
    for (const [name, value] of Object.entries({
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src moz-extension:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    })) response.setResponseHeader(name, value, false);
    channel.QueryInterface(Ci.nsIHttpChannelInternal).setResponseOverride(response);
  }
  close() { Services.obs.removeObserver(this, "http-on-before-connect"); }
}

const sessions = new WeakMap();

class SignIn {
  constructor(win, tab) {
    this.win = win;
    this.tab = tab;
    this.dismissed = null;
    tab.addEventListener("TabClose", () => this.close(), { once: true });
  }

  // What the remote page shows and asks for now. Null means nothing.
  update({ login = null, passkey = null, open = false, visible = true, host = "", reply }) {
    if (this.tab.closing || !this.tab.linkedBrowser) return;
    this.reply = reply;
    clearTimeout(this.timer);
    const modal = passkey && !passkey.conditional ? passkey : null;
    if (!login && !modal) {
      // The next step of a sign-in is often another document.
      if (this.sheet) this.timer = setTimeout(() => this.close(), waits.settle);
      return;
    }
    const key = modal ? "passkey:" + modal.id : JSON.stringify([login, passkey?.id]);
    if (this.sheet && key === this.key) return open ? this.show() : undefined;
    const url = Services.io.newURI((modal ?? login).url);
    if (url.scheme !== "https" || url.userPass) return;
    if (open || modal) this.dismissed = null;
    else if (!this.sheet && (!login.sure || this.dismissed === url.prePath)) return;
    // Never take the window away from another tab. The view asks again.
    if (!this.sheet && !open && !visible) return;
    this.key = key;
    void this.present({ url, login: modal ? null : login, passkey, host });
  }

  show() {
    this.win.gBrowser.selectedTab = this.sheet;
  }

  async present(request) {
    const { gBrowser, gZenGlanceManager } = this.win;
    const system = Services.scriptSecurityManager.getSystemPrincipal();
    const run = this.run = {};
    if (!this.sheet) {
      this.sheet = gBrowser.addTab("about:blank", { triggeringPrincipal: system, userContextId: container,
        ownerTab: this.tab, skipAnimation: true, skipRoute: true, skipBackgroundNotify: true });
      // The person visits the site on the other computer. Keep it out of the
      // history here, also after Firefox moves the page to another process.
      this.sheet.linkedBrowser.setAttribute("disableglobalhistory", "true");
      this.sheet.linkedBrowser.browsingContext.useGlobalHistory = false;
      this.shadow = new Shadow(this.sheet.linkedBrowser.browserId);
      this.sheet.addEventListener("TabClose", () => this.closed(), { once: true });
    }
    const browser = this.sheet.linkedBrowser;
    this.shadow.html = page(request);
    const loaded = this.loaded(browser);
    browser.loadURI(request.url, { triggeringPrincipal: system,
      loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE | Ci.nsIWebNavigation.LOAD_FLAGS_REPLACE_HISTORY });
    if (gBrowser.selectedTab !== this.sheet && !this.sheet.hasAttribute("zen-glance-tab")) {
      const { width, height } = this.tab.linkedBrowser.getBoundingClientRect();
      const placed = await gZenGlanceManager?.openGlance({ url: request.url.spec, clientX: width / 2, clientY: height / 3,
        width: 1, height: 1 }, this.sheet, this.tab);
      if (this.run === run && !placed) this.show();
      // The remote view must keep listening while this page covers it.
      this.tab.linkedBrowser.docShellIsActive = true;
    }
    if (!await loaded || this.run !== run) return;
    try {
      const actor = browser.browsingContext.currentWindowGlobal.getActor("NostrekaRemoteSignIn");
      const { login, passkey } = request;
      const result = await actor.sendQuery("SignIn", { fields: login?.fields.length ?? 0,
        passkey: passkey && { type: passkey.type, options: passkey.options, conditional: !!login } });
      if (this.run !== run || !result) return;
      await this.finish(request, result, actor, run);
    } catch (error) {
      if (this.run === run) console.error(error);
    }
  }

  loaded(browser) {
    return new Promise(resolve => {
      const done = value => {
        clearTimeout(timer);
        browser.removeProgressListener(listener);
        resolve(value);
      };
      const listener = {
        QueryInterface: ChromeUtils.generateQI(["nsIWebProgressListener", "nsISupportsWeakReference"]),
        onStateChange(progress, _request, flags, status) {
          const { STATE_STOP, STATE_IS_WINDOW } = Ci.nsIWebProgressListener;
          if (progress.isTopLevel && flags & STATE_STOP && flags & STATE_IS_WINDOW &&
              browser.currentURI.scheme === "https") done(Components.isSuccessCode(status));
        },
      };
      const timer = setTimeout(() => done(false), 10000);
      browser.addProgressListener(listener, Ci.nsIWebProgress.NOTIFY_STATE_WINDOW);
    });
  }

  async finish({ login, passkey }, { credential, error, values }, actor, run) {
    const command = values ? { op: "login", rev: login.rev, submit: true,
      values: login.fields.map(({ id }, i) => ({ id, text: values[i] })) } :
      { op: "passkey", id: passkey.id, ...(credential ? { credential } : { error: error ?? "NotAllowedError" }) };
    let refused;
    try { ({ refused } = await this.reply(command)); }
    catch { refused = "connection"; }
    if (this.run !== run) return;
    if (refused) {
      return actor.sendAsyncMessage("Status", { text: t("The remote page changed. Close this and try again.",
        "Zdalna strona się zmieniła. Zamknij to okno i spróbuj ponownie.") });
    }
    // A signed answer ends the request. After a password the page itself says
    // what comes next, through update().
    if (!values) return this.close();
    this.timer = setTimeout(() => actor.sendAsyncMessage("Status", { again: true, text: t(
      "The site still shows this form. Check its message in the remote tab, or try again.",
      "Strona nadal pokazuje ten formularz. Sprawdź jej komunikat w zdalnej karcie albo spróbuj ponownie.") }), waits.stuck);
    const next = await actor.sendQuery("Again");
    if (this.run === run && next) await this.finish({ login, passkey }, next, actor, run);
  }

  // The person closed it. Leave them alone, but tell a page that still waits.
  closed() {
    clearTimeout(this.timer);
    this.shadow.close();
    const { key, run } = this;
    this.sheet = this.shadow = this.key = this.run = null;
    if (!run) return;
    if (key.startsWith("passkey:"))
      this.reply({ op: "passkey", id: Number(key.slice(8)), error: "NotAllowedError" }).catch(() => {});
    else this.dismissed = Services.io.newURI(JSON.parse(key)[0].url).prePath;
  }

  close() {
    clearTimeout(this.timer);
    const { sheet } = this;
    if (!sheet) return;
    this.run = null;
    this.win.gBrowser.removeTab(sheet, { animate: false, skipSessionStore: true, skipPermitUnload: true });
  }
}

export function remoteSignIn(win, tab, state) {
  let session = sessions.get(tab);
  if (!session) sessions.set(tab, session = new SignIn(win, tab));
  session.update(state);
  return true;
}
