import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { config } from "../config";

export const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function page(
  res: ServerResponse,
  title: string,
  body: string,
  script = "",
  de = false,
  redirectOrigin = "",
  css = "",
) {
  const nonce = randomBytes(18).toString("base64");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${redirectOrigin}`,
  );
  return `<!doctype html><html lang="${de ? "de" : "en"}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${escape(config().NATIVE_BRAND)}</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;background:#f4f6f5;color:#172e29;font:16px/1.5 system-ui,sans-serif}
main{width:min(92vw,26rem);padding:clamp(1.35rem,6vw,2.4rem);background:white;border:1px solid #dfe6e2;border-radius:20px;box-shadow:0 12px 28px #172e290a;overflow-wrap:anywhere}
header{display:flex;align-items:center;gap:.7rem;font-weight:600}svg{width:32px;height:32px;flex-shrink:0}h1{font-size:1.55rem;letter-spacing:-.03em;line-height:1.2;margin:2rem 0 .75rem}p{color:#49615a;margin:.6rem 0 1.4rem}
button,input{width:100%;border-radius:8px;font:inherit;padding:.75rem 1rem}button{background:#146854;color:#fff;border:0;font-weight:600;cursor:pointer}button:disabled{opacity:.6;cursor:progress}button:hover{background:#105241}input{border:1px solid #81948e;margin:.35rem 0 1rem}
a{display:block;color:#146854;margin-top:1rem;text-align:center}#status:empty{display:none}#status{margin:1rem 0 0}
${css}
</style><main><header><svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="#146854"/><g fill="none" stroke="white" stroke-width="2.3" stroke-linecap="round"><circle cx="19" cy="12" r="5"/><path d="M15.5 15.5 7 24m3-3 3 3m0-6 2 2"/></g></svg>${escape(config().NATIVE_BRAND)}</header>
<h1>${title}</h1>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ""}</html>`;
}

/** Only the configured IAM origin can receive the browser back. */
export function iamSettingsLink(de: boolean) {
  return `<a id="iam-settings" href="${escape(config().APP_URL)}/preferences">${de ? "Zurück zu den IAM-Einstellungen" : "Back to IAM settings"}</a>`;
}

export const passkeyScript = `
 const post=async(path,data)=>{
   const response=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
   if(!response.ok)throw Error();
   return response.json();
 };
 async function savePasskey(options,onSaved){
   const publicKey=PublicKeyCredential.parseCreationOptionsFromJSON(options);
   const credential=await navigator.credentials.create({publicKey});
   await post("/enroll/verify",credential.toJSON());
   const back=document.getElementById("iam-settings");
   if(back)location.replace(back.href);
   else onSaved();
 }
 async function verifyPasskey(options){
     const publicKey=PublicKeyCredential.parseRequestOptionsFromJSON(options);
     const credential=await navigator.credentials.get({publicKey});
     // Encode the assertion bytes directly. A passkey extension can supply its own toJSON().
     const encode=buffer=>btoa(String.fromCharCode(...new Uint8Array(buffer)))
       .replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
     const {authenticatorData,clientDataJSON,signature,userHandle}=credential.response;
     return {
       id:credential.id, rawId:encode(credential.rawId), type:credential.type,
       clientExtensionResults:credential.getClientExtensionResults(),
       response:{authenticatorData:encode(authenticatorData),clientDataJSON:encode(clientDataJSON),
         signature:encode(signature),userHandle:userHandle ? encode(userHandle) : undefined}
     };
 }`;

export function passkeyPage(
  res: ServerResponse,
  mode: "login" | "enroll" | "add",
  de: boolean,
  client = "",
  fromIam = false,
) {
  const choose = (en: string, german: string) => (de ? german : en);
  const login = mode === "login",
    enroll = mode === "enroll";
  const title = login
    ? choose("Sign in", "Anmelden")
    : enroll
      ? choose("Set up a passkey", "Passkey einrichten")
      : choose("Add a passkey", "Passkey hinzufügen");
  const message = login
    ? choose("Continue to ", "Weiter zu ") + escape(client)
    : enroll
      ? choose(
          "Enter the one-time code from an administrator. Keep this page open until setup is complete.",
          "Einmalcode von der Administration eingeben. Diese Seite während der Einrichtung geöffnet lassen.",
        )
      : choose(
          "Verify an existing passkey before adding another.",
          "Zuerst einen vorhandenen Passkey bestätigen.",
        );
  return page(
    res,
    title,
    `<p>${message}</p><form>${enroll ? `<label>${choose("Enrollment code", "Einmalcode")}<input type="password" name="code" required maxlength="128" autocomplete="one-time-code"></label>` : ""}
 <button>${enroll ? choose("Create passkey", "Passkey erstellen") : choose("Use a passkey", "Passkey verwenden")}</button></form>
 <p role="status" id="status"></p>${login ? `<a href="/enroll" target="_blank" rel="noopener">${choose("Set up a first passkey", "Ersten Passkey einrichten")}</a>` : ""}${mode === "add" && fromIam ? iamSettingsLink(de) : ""}`,
    `const form=document.querySelector('form'), button=form.querySelector('button'), statusText=document.querySelector('#status');
 ${passkeyScript}
 function saved(){
   form.hidden=true;
   statusText.textContent="${enroll ? choose("Passkey saved. Return to the app to sign in.", "Passkey gespeichert. Zur Anmeldung zurück zur App wechseln.") : choose("Passkey saved. You can close this tab.", "Passkey gespeichert. Du kannst diesen Tab schließen.")}";
 }
 form.onsubmit=async event=>{
   event.preventDefault();
   button.disabled=true;
   statusText.textContent="";
   try{
     if(!window.PublicKeyCredential?.parseCreationOptionsFromJSON){
       statusText.textContent="${choose("Use a current browser with passkey support.", "Bitte einen aktuellen Browser mit Passkey-Unterstützung verwenden.")}";
       return;
     }
     const options=await post(location.pathname+"/options",{code:form.elements.code?.value.trim()});
     if(form.elements.code){form.elements.code.value="";return await savePasskey(options,saved);}
     const result=await post(location.pathname+"/verify",await verifyPasskey(options));
     if(result.url)location.assign(result.url);
     else await savePasskey(result,saved);
   }catch{
     statusText.textContent="${enroll ? choose("Setup failed. Ask an administrator for a new code.", "Einrichtung fehlgeschlagen. Neuen Code anfordern.") : choose("Verification failed. Please try again or restart from the app.", "Bestätigung fehlgeschlagen. Erneut versuchen oder in der App neu starten.")}";
   }finally{button.disabled=false;}
 };`,
    de,
  );
}

export function logoutPage(
  res: ServerResponse,
  form: string,
  automatic: boolean,
  de: boolean,
  redirectOrigin: string,
) {
  const title = de ? "Abmelden" : "Sign out";
  return page(
    res,
    title,
    `<p>${de ? "Alle Meldgrove-Apps in diesem Browser abmelden?" : "Sign out of all Meldgrove apps on this browser?"}</p>${form}
 <button name="logout" value="yes" form="op.logoutForm">${title}</button>`,
    automatic ? "document.querySelector('button').click()" : "",
    de,
    redirectOrigin,
  );
}

export function notice(res: ServerResponse, heading: string, message: string) {
  return page(res, heading, "<p>" + escape(message) + "</p>");
}
