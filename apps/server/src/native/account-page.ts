import type { ServerResponse } from "node:http";
import type { AccountSettings } from "./account";
import { digest } from "./directory";
import { escape, iamSettingsLink, page, passkeyScript } from "./page";
import { MAX_PASSKEYS } from "./passkeys";

const style = `
body{padding:1.5rem 0}main{width:min(94vw,36rem)}h1{margin-bottom:0}h2{font-size:1.15rem;margin:0}
section{margin-top:1.5rem;border-top:1px solid #dfe6e2;padding-top:1.3rem}
button,input{width:auto;margin:0;padding:.6rem .9rem}input{min-width:0;flex:1}
.row{display:flex;align-items:center;gap:.65rem;flex-wrap:wrap}
label{display:block;font-weight:600;margin-bottom:.5rem}p,small{font-size:.9rem;color:#49615a}
p{margin:.4rem 0 1rem}ul{padding:0;list-style:none}li{padding:.8rem 0;border-bottom:1px solid #dfe6e2}
small{display:block}details{margin-top:.45rem}summary{cursor:pointer;color:#146854;font-size:.95rem;font-weight:600}
details form{margin-top:.6rem}button.remove{padding:.3rem 0;background:none;color:#a52d25;font-size:.95rem}
#status{position:sticky;top:.5rem;margin:1rem 0;background:#edf5f2;color:#173c33;padding:.8rem;border-radius:.5rem}
@media(max-width:26rem){input{flex-basis:100%}.row button{width:100%}}
`;

export function accountPage(
  res: ServerResponse,
  settings: AccountSettings | null,
  de: boolean,
  fromIam: boolean,
) {
  const t = (en: string, german: string) => (de ? german : en);
  const title = t("My account", "Mein Konto");
  if (!settings)
    return page(
      res,
      title,
      `<p>${t("Sign in to one of your apps, then open your account settings again.", "Melde dich in einer deiner Apps an und öffne dann deine Kontoeinstellungen erneut.")}</p>
      <a href="/add">${t("Add a passkey", "Passkey hinzufügen")}</a>`,
      "",
      de,
    );
  const { account, keys, binding } = settings;
  const date = (instant: Date) => `<time datetime="${instant.toISOString()}"></time>`;
  const save = t("Save", "Speichern");
  const list = keys
    .map(({ id, createdAt, lastUsedAt, label }) => {
      const key = digest(id);
      return `<li><strong>${escape(label || "Passkey · " + key.slice(0, 6))}</strong>
      <small>${t("Added", "Hinzugefügt")} ${date(createdAt)}</small>
      ${lastUsedAt ? `<small>${t("Last used", "Zuletzt verwendet")} ${date(lastUsedAt)}</small>` : ""}
      <details><summary>${t("Edit passkey", "Passkey bearbeiten")}</summary>
        <form method="post" data-action="rename" data-key="${key}">
          <label for="key-${key}">${t("Passkey name", "Passkey-Name")}</label>
          <div class="row"><input id="key-${key}" name="label" required maxlength="80" autocomplete="off"
            placeholder="${t("e.g. Work laptop", "z. B. Arbeitslaptop")}" value="${escape(label ?? "")}">
          <button>${save}</button></div>
        </form>
        ${keys.length > 1 ? `<form method="post" data-action="remove" data-key="${key}"><button class="remove">${t("Remove passkey", "Passkey entfernen")}</button></form>` : ""}
      </details></li>`;
    })
    .join("");
  const body = `<p>${escape(account.email)}</p>
    <p role="status" id="status"></p>
    <form method="post" data-action="name">
      <label for="name">${t("Display name", "Anzeigename")}</label>
      <div class="row"><input id="name" name="name" required maxlength="200" autocomplete="name" value="${escape(account.name)}">
      <button>${save}</button></div>
    </form>
    <p>${t("Apps receive your new name the next time you sign in. Your directory record stays the same.", "Apps erhalten deinen neuen Namen bei der nächsten Anmeldung. Dein Eintrag im Personenverzeichnis bleibt gleich.")}</p>
    <section><h2>Passkeys</h2>
      <p>${t("Verify changes with a passkey. To remove one, verify with another.", "Bestätige Änderungen mit einem Passkey. Zum Entfernen brauchst du einen anderen Passkey.")}</p>
      <ul>${list}</ul>
      ${
        keys.length < MAX_PASSKEYS
          ? `<form method="post" data-action="add"><button>${t("Add a passkey", "Passkey hinzufügen")}</button></form>`
          : `<p>${t("Remove a passkey before adding another.", "Entferne zuerst einen Passkey, um einen neuen hinzuzufügen.")}</p>`
      }
    </section>${fromIam ? iamSettingsLink(de) : ""}`;
  const script = `${passkeyScript}
  const formatter=new Intl.DateTimeFormat(document.documentElement.lang,{dateStyle:"medium",timeStyle:"short"});
  for(const time of document.querySelectorAll("time"))time.textContent=formatter.format(new Date(time.dateTime));
  const statusText=document.querySelector("#status");
  if(history.state?.saved){
    statusText.textContent="${t("Changes saved.", "Änderungen gespeichert.")}";
    history.replaceState(null,"");
  }
  const buttons=document.querySelectorAll("button");
  function saved(){
    history.replaceState({saved:true},"");
    location.reload();
  }
  document.addEventListener("submit",async event=>{
    event.preventDefault();
    const form=event.target;
    const change={...form.dataset,...Object.fromEntries(new FormData(form))};
    if(change.action==="remove"&&!confirm("${t("Remove this passkey from your account? Verify with a different passkey to confirm.", "Diesen Passkey aus deinem Konto entfernen? Bestätige mit einem anderen Passkey.")}"))return;
    buttons.forEach(button=>button.disabled=true);
    try{
      statusText.textContent="${t("Verify an existing passkey.", "Bestätige einen vorhandenen Passkey.")}";
      const input={binding:"${binding}",change};
      const options=await post("/account/options",input);
      const credential=await verifyPasskey(options);
      const result=await post("/account/verify",{...input,credential});
      if(change.action==="add"){
        statusText.textContent="${t("Choose where to save your new passkey.", "Wähle, wo du deinen neuen Passkey speichern möchtest.")}";
        await savePasskey(result,saved);
      }else saved();
    }catch{
      statusText.textContent="${t("Change failed. Try again or reopen your settings from the app.", "Änderung fehlgeschlagen. Versuche es erneut oder öffne die Einstellungen in der App noch einmal.")}";
      statusText.scrollIntoView({block:"nearest"});
      buttons.forEach(button=>button.disabled=false);
    }
  });`;
  return page(res, title, body, script, de, "", style);
}
