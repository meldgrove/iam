/* global document, parent, PublicKeyCredential */
// Only the IAM app may ask for an assertion and receive the response.
// This page has no enrollment ticket, session cookie or provider token.
const app = document.currentScript.dataset.app;
// Sign only the marked challenges from passkeys.mjs. A script in the IAM
// page must never be able to have a provider sign-in challenge signed here.
globalThis.addEventListener("message", async (event) => {
  if (event.origin !== app || event.source !== parent) return;
  const test = event.data?.type === "verify-test";
  if (!test && event.data?.type !== "verify-removal") return;
  const type = test ? "test-proof" : "removal-proof";
  const marker = btoa(test ? "meldgrove:verify-passkey" : "meldgrove:remove-passkey");
  try {
    const challenge = event.data.options?.challenge;
    if (typeof challenge !== "string" || !challenge.startsWith(marker)) throw new Error("Wrong challenge");
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(event.data.options);
    const credential = await navigator.credentials.get({ publicKey });
    parent.postMessage({ type, assertion: credential.toJSON() }, app);
  } catch {
    parent.postMessage({ type }, app);
  }
});
