/* global document, PublicKeyCredential */
const field = document.querySelector("#code");
const button = document.querySelector("button");
const status = document.querySelector("[role=status]");

async function post(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    credentials: "omit",
    redirect: "error",
  });
  if (!response.ok) throw new Error();
  return response;
}

// Only the open page may retry a dismissed prompt. The server still enforces
// the original deadline, reissue and single use of both the code and ticket.
let pending;
let timer;
function clearTicket() {
  pending = undefined;
  clearTimeout(timer);
  field.disabled = false;
  button.textContent = "Create passkey";
}
globalThis.addEventListener("pagehide", clearTicket);

const supported =
  typeof globalThis.PublicKeyCredential?.parseCreationOptionsFromJSON === "function" &&
  typeof PublicKeyCredential.prototype.toJSON === "function" &&
  typeof navigator.credentials?.create === "function";
if (!supported)
  status.textContent =
    "This browser cannot set up a passkey. Open this page in a supported browser before entering a code.";
button.disabled = !supported;
field.disabled = !supported;
document.querySelector("form").onsubmit = async (event) => {
  event.preventDefault();
  if (!supported || button.disabled) return;
  button.disabled = true;
  status.textContent = "";
  try {
    if (!pending) {
      const code = field.value.trim();
      field.value = "";
      pending = await (await post("/enroll/start", { code })).json();
      field.disabled = true;
      timer = setTimeout(() => {
        clearTicket();
        status.textContent = "Enrollment expired. Get a new code from IAM or your administrator.";
      }, pending.remaining);
    }
    const challenge = pending;
    let credential;
    try {
      const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(challenge.options);
      credential = await navigator.credentials.create({ publicKey });
    } catch (error) {
      if (pending === challenge) {
        status.textContent =
          error.name === "InvalidStateError"
            ? "A passkey is already saved here. Try a different security key or passkey manager."
            : "Passkey setup was interrupted. Try again on this page before the code expires.";
        button.textContent = "Try again";
      }
      return;
    }
    if (pending !== challenge) return;
    clearTicket();
    await post("/enroll/finish", {
      ticket: challenge.ticket,
      credential: credential.toJSON(),
      label: document.querySelector("#label").value,
    });
    field.form.hidden = true;
    status.textContent = `Passkey created. Return to the app and enter ${challenge.options.user.name} as your username.`;
  } catch {
    clearTicket();
    status.textContent = "Could not confirm setup. Try signing in before requesting a new code.";
  } finally {
    button.disabled = false;
  }
};
