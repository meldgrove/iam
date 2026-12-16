/* global document, PublicKeyCredential */
const field = document.querySelector("input");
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
document.querySelector("form").onsubmit = async (event) => {
  event.preventDefault();
  button.disabled = true;
  try {
    const code = field.value.trim();
    field.value = "";
    const { ticket, options } = await (await post("/enroll/start", { code })).json();
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
    const credential = await navigator.credentials.create({ publicKey });
    await post("/enroll/finish", { ticket, credential: credential.toJSON() });
    field.form.hidden = true;
    status.textContent = "Passkey created. Return to the app to sign in.";
  } catch {
    status.textContent = "Setup failed. Check the code or ask the administrator for a new one.";
    button.disabled = false;
  }
};
button.disabled = false;
