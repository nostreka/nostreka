// SPDX-License-Identifier: MPL-2.0
// Runs in the local sign-in page of a remote tab. The page has no scripts of
// its own, so a value here comes from the person or their password manager.

// Runs as the page, because a password manager extension replaces the page's
// own function. Firefox takes over when no extension answers.
async function sign(type, text, conditional) {
  const plain = value => {
    if (value === null || typeof value !== "object") return value;
    // The buffers come from the page's own realm, so instanceof cannot tell.
    const view = ArrayBuffer.isView(value);
    if (view || Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
      const bytes = view ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
      return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
    }
    if (Array.isArray(value)) return value.map(plain);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  };
  try {
    const json = JSON.parse(text);
    const publicKey = type === "create" ? PublicKeyCredential.parseCreationOptionsFromJSON(json)
      : PublicKeyCredential.parseRequestOptionsFromJSON(json);
    const credential = await navigator.credentials[type]({ publicKey, ...(conditional && { mediation: "conditional" }) });
    if (!credential) return JSON.stringify({ error: "NotAllowedError" });
    const { response } = credential;
    const created = type === "create";
    const fields = created ? {
      attestationObject: response.attestationObject,
      authenticatorData: response.getAuthenticatorData(),
      publicKey: response.getPublicKey(),
      publicKeyAlgorithm: response.getPublicKeyAlgorithm(),
      transports: response.getTransports(),
    } : { authenticatorData: response.authenticatorData, signature: response.signature, userHandle: response.userHandle };
    return JSON.stringify({ credential: plain({
      id: credential.id, rawId: credential.rawId, type: credential.type,
      authenticatorAttachment: credential.authenticatorAttachment ?? null,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: { clientDataJSON: response.clientDataJSON, ...fields },
    }) });
  } catch (error) {
    return JSON.stringify({ error: String(error?.name) });
  }
}

const errors = new Set(["AbortError", "ConstraintError", "InvalidStateError", "NotAllowedError", "NotSupportedError",
  "SecurityError", "TimeoutError"]);

export class NostrekaRemoteSignInChild extends JSWindowActorChild {
  receiveMessage({ name, data }) {
    if (name === "SignIn") return this.start(data);
    if (name === "Again") return this.submitted();
    if (name === "Status") {
      this.document.querySelector("[role=status]").textContent = data.text;
      if (data.again) this.lock(false);
    }
  }

  lock(busy) {
    const button = this.document.querySelector("button");
    if (button) button.disabled = busy;
  }

  start({ fields, passkey }) {
    this.document.querySelector("input")?.focus();
    const answers = [];
    if (fields) answers.push(this.submitted());
    if (passkey) answers.push(this.passkey(passkey));
    return Promise.race(answers);
  }

  submitted() {
    return new Promise(resolve => {
      this.document.querySelector("form").addEventListener("submit", event => {
        event.preventDefault();
        if (!event.isTrusted) return;
        this.lock(true);
        this.document.querySelector("[role=status]").textContent = "";
        resolve({ values: Array.from(this.document.querySelectorAll("input"), input => input.value) });
      }, { once: true, mozSystemGroup: true });
    });
  }

  async passkey({ type, options, conditional }) {
    const page = Cu.Sandbox(this.contentWindow, { sandboxPrototype: this.contentWindow, wantXrays: false });
    const run = Cu.evalInSandbox(`(${sign})`, page);
    const { credential, error } = JSON.parse(await run(type, JSON.stringify(options), conditional));
    if (credential) return { credential };
    // The form stays useful when nobody picked a passkey from its list.
    if (conditional) return new Promise(() => {});
    return { error: errors.has(error) ? error : "NotAllowedError" };
  }
}
