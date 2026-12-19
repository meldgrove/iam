/* global document, parent, PublicKeyCredential */
// Only the IAM app may ask for an assertion and receive the response.
// This page has no enrollment ticket, session cookie or provider token.
const app = document.currentScript.dataset.app;
// Security: sign only a challenge made for removing a passkey. Each of those
// starts with this marker (REMOVAL_MARKER in passkeys.mjs); the provider's
// sign-in challenge is random and never does. Without the check, a script in
// the IAM page could have a sign-in challenge signed here and sign in as the
// person.
const marker = btoa("meldgrove:remove-passkey");
globalThis.addEventListener("message", async (event) => {
  if (event.origin !== app || event.source !== parent || event.data?.type !== "verify-removal") return;
  try {
    const challenge = event.data.options?.challenge;
    if (typeof challenge !== "string" || !challenge.startsWith(marker)) throw new Error("Not a removal");
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(event.data.options);
    const credential = await navigator.credentials.get({ publicKey });
    parent.postMessage({ type: "removal-proof", assertion: credential.toJSON() }, app);
  } catch {
    parent.postMessage({ type: "removal-proof" }, app);
  }
});
