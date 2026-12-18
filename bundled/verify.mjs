/* global document, parent, PublicKeyCredential */
// Only the IAM app may ask for an assertion and receive the response.
// This page has no enrollment ticket, session cookie or provider token.
const app = document.currentScript.dataset.app;
globalThis.addEventListener("message", async (event) => {
  if (event.origin !== app || event.source !== parent || event.data?.type !== "verify-removal") return;
  try {
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(event.data.options);
    const credential = await navigator.credentials.get({ publicKey });
    parent.postMessage({ type: "removal-proof", assertion: credential.toJSON() }, app);
  } catch {
    parent.postMessage({ type: "removal-proof" }, app);
  }
});
