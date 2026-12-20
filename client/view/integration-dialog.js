// SPDX-License-Identifier: MPL-2.0
import { dialog, el, request, t } from "./ui.js";
import { integrations } from "./integrations.js";

async function authorize(begin, signal) {
  // Open during the click, before the home discovers the authorization server.
  const popup = window.open("about:blank", "_blank", "popup,width=600,height=720");
  if (!popup) throw new Error(t("Allow popups to sign in.", "Zezwól na wyskakujące okna, aby się zalogować."));
  popup.opener = null;
  const channel = new BroadcastChannel("nostreka-sign-in");
  let timeout;
  try {
    const result = await begin();
    signal.throwIfAborted();
    if (!result.authorizationUrl) return result;
    const url = new URL(result.authorizationUrl);
    const state = url.searchParams.get("state");
    if (!state || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
      throw new Error(t("Invalid sign-in URL", "Błędny adres logowania"));
    popup.location.replace(url.href);
    // COOP may detach the popup, so popup.closed is not a cancellation signal.
    return await new Promise((resolve, reject) => {
      channel.onmessage = ({ data }) => {
        if (data?.state === state) resolve({ state, code: data.code, iss: data.iss, error: data.error });
      };
      timeout = setTimeout(() => reject(new Error(t("Sign-in expired", "Logowanie wygasło"))), 600000);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  } finally {
    clearTimeout(timeout);
    channel.close();
    popup.close();
  }
}

export function integrationDialog(spaces, focus) {
  const root = el("div");
  const box = dialog(t("Integrations", "Integracje"), root);
  box.className = "integration-dialog";
  const controller = new AbortController();
  box.addEventListener("close", () => controller.abort(), { once: true });
  integrations(root, { spaces, call: params => request("integrations", params), focus, authorize,
    signal: controller.signal, redirectUri: new URL("./", location.href).href });
}
