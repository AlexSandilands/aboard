/**
 * The one script the passkey pages run (PASSKEY_SCRIPT_PATH), served by this server so the pages allow no other
 * (`script-src 'self'`). Plain browser JavaScript, small enough to read here: it turns the server's options into what
 * `navigator.credentials` takes, and the passkey's answer into the JSON the server checks, then posts the page's form.
 * Nothing from a package, so no code of anyone else's runs where the owner signs in.
 */
export const PASSKEY_SCRIPT = String.raw`"use strict";
(() => {
  const form = document.getElementById("passkey");
  const status = document.getElementById("passkey-status");
  if (!form || !status) return;
  const button = form.querySelector("button");
  const field = (name) => form.elements.namedItem(name);
  const say = (text) => {
    status.textContent = text;
  };

  // base64url, which the server's options and answers use, and the bytes the browser wants.
  const toBytes = (text) => {
    const base64 = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
    return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  };
  const toText = (buffer) => {
    let binary = "";
    for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const descriptors = (list) => (list || []).map((one) => ({ ...one, id: toBytes(one.id) }));
  const creation = (options) => ({
    ...options,
    challenge: toBytes(options.challenge),
    user: { ...options.user, id: toBytes(options.user.id) },
    excludeCredentials: descriptors(options.excludeCredentials),
  });
  const request = (options) => ({
    ...options,
    challenge: toBytes(options.challenge),
    allowCredentials: descriptors(options.allowCredentials),
  });
  const answer = (credential) => {
    const reply = credential.response;
    const response = { clientDataJSON: toText(reply.clientDataJSON) };
    if (reply.attestationObject) {
      response.attestationObject = toText(reply.attestationObject);
      if (reply.getTransports) response.transports = reply.getTransports();
    } else {
      response.authenticatorData = toText(reply.authenticatorData);
      response.signature = toText(reply.signature);
      if (reply.userHandle) response.userHandle = toText(reply.userHandle);
    }
    return JSON.stringify({
      id: credential.id,
      rawId: toText(credential.rawId),
      type: credential.type,
      response,
      clientExtensionResults: credential.getClientExtensionResults(),
      authenticatorAttachment: credential.authenticatorAttachment || undefined,
    });
  };
  const failed = (error) => {
    if (error && error.name === "NotAllowedError") {
      return signingIn ? "Cancelled, or this device has no passkey for this board." : "Cancelled.";
    }
    if (error && error.name === "InvalidStateError") return "This device has a passkey for this board already.";
    return "The browser couldn't use a passkey: " + ((error && error.message) || String(error));
  };

  const signingIn = form.dataset.ceremony === "sign-in";
  if (!window.PublicKeyCredential || !navigator.credentials) {
    button.disabled = true;
    say("This browser can't use passkeys.");
    return;
  }

  // A new passkey's options are asked for as the page opens, not on the click: a browser lets a page ask for a passkey
  // only straight after a click, and a request to the server in between can use that up.
  let creationOptions = null;
  if (!signingIn) {
    const code = new URLSearchParams(location.hash.slice(1)).get("code") || "";
    if (!code && form.dataset.signedIn !== "true") {
      button.disabled = true;
      say("Open the setup link the server printed, or sign in first.");
      return;
    }
    field("code").value = code;
    button.disabled = true;
    fetch(form.dataset.options, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, returnTo: form.dataset.returnTo || "/" }),
    })
      .then(async (reply) => {
        const body = await reply.json().catch(() => ({}));
        if (!reply.ok) return say(body.error || "The server answered " + reply.status + ".");
        creationOptions = creation(body);
        button.disabled = false;
        took();
      })
      .catch(() => say("Couldn't reach the server."));
  }

  // This browser keeps one challenge at a time, for ten minutes. The page's own is used while it still counts, as a
  // request first can use up the click; after that, a click asks for a new one.
  const FRESH_MS = 5 * 60 * 1000;
  let signInOptions = signingIn ? JSON.parse(document.getElementById("passkey-options").textContent) : null;
  let askedAt = Date.now();
  let replaced = false;
  const pages = window.BroadcastChannel ? new BroadcastChannel("passkey") : null;
  /** Tells this browser's other passkey pages that the challenge is this page's now. */
  const took = () => pages && pages.postMessage("took");
  if (pages) {
    pages.onmessage = (event) => {
      replaced = true;
      // Pages opened together may run this in another order than the server answered them, so neither knows whose
      // challenge counts: the one that opened is told of this page, and both ask for a new one.
      if (event.data === "opened") pages.postMessage("here");
    };
  }
  // A page out of sight may miss a message.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) replaced = true;
  });
  if (signingIn && pages) pages.postMessage("opened");
  /** The options a click signs in with, or null once it has said why there are none. */
  const freshOptions = async () => {
    const age = Date.now() - askedAt;
    if (!replaced && age >= 0 && age < FRESH_MS) return signInOptions;
    const body = { returnTo: form.dataset.returnTo };
    if (form.dataset.connect) body.connect = form.dataset.connect;
    const reply = await fetch(form.dataset.options, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    const fresh = reply && (await reply.json().catch(() => null));
    if (!reply || !reply.ok || !fresh) {
      say(reply ? (fresh && fresh.error) || "The server answered " + reply.status + "." : "Couldn't reach the server.");
      return null;
    }
    signInOptions = fresh;
    askedAt = Date.now();
    replaced = false;
    took();
    return signInOptions;
  };

  let busy = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    say("");
    try {
      const options = signingIn ? await freshOptions() : null;
      if (signingIn && !options) {
        busy = false;
        return;
      }
      const credential = signingIn
        ? await navigator.credentials.get({ publicKey: request(options) })
        : await navigator.credentials.create({ publicKey: creationOptions });
      field("response").value = answer(credential);
      say("Checking\u2026");
      form.submit();
    } catch (error) {
      say(failed(error));
      busy = false;
    }
  });
})();
`;
