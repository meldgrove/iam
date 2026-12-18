import { defineMessages } from "@/i18n";

export const messages = defineMessages({
  en: {
    title: "My settings",
    description: "Your account, and how this app looks and works in this browser.",
    account: "Account",
    accountDescription: "Change your name, password and two-step sign-in at the sign-in provider.",
    manageAccount: "Manage account",
    nativeDescription:
      "Change your display name or add, rename and remove passkeys. Verify changes with an existing passkey.",
    passkeys: "Passkeys",
    spareDescription:
      "Keep a spare on another device or security key. You can have up to 10 passkeys. Verify with an existing passkey if prompted.",
    loading: "Loading passkeys…",
    unavailable: "Could not load your passkeys.",
    retry: "Try again",
    rename: "Rename",
    remove: "Remove",
    keyName: "Passkey name",
    keyPlaceholder: "Work laptop or spare security key",
    save: "Save",
    cancel: "Cancel",
    added: "Added {date}",
    olderKey: "Registered before passkey management",
    confirmRemoval:
      "Remove “{name}” from this account? Verify with a different passkey. The copy on your device will stay there.",
    verifyRemove: "Verify and remove",
    interrupted: "Verification was interrupted. Try again with a different passkey.",
    lastKey: "Add a spare before removing your only passkey.",
    needSpare:
      "Only passkeys added since the upgrade can confirm removal. Add a spare if you need another one.",
    contactAdmin: "If you cannot verify removal with another key, ask an administrator for recovery.",
    limit: "You have 10 passkeys. Remove one before adding another.",
    addPasskey: "Add a passkey",
    code: "Enrollment code",
    useCode:
      "Stay signed in. Open the link below on the device you want to add and enter this code within five minutes. It works once. Keep it private.",
    dismiss: "Dismiss code",
    editAccount: "Edit name and passkeys",
  },
  de: {
    title: "Meine Einstellungen",
    description: "Dein Konto und wie diese App in diesem Browser aussieht und funktioniert.",
    account: "Konto",
    accountDescription:
      "Ändere deinen Namen, dein Passwort und die Anmeldung in zwei Schritten beim Anmeldedienst.",
    manageAccount: "Konto verwalten",
    nativeDescription:
      "Ändere deinen Anzeigenamen oder füge Passkeys hinzu, benenne sie um und entferne sie. Bestätige Änderungen mit einem vorhandenen Passkey.",
    passkeys: "Passkeys",
    spareDescription:
      "Speichere einen weiteren Passkey auf einem anderen Gerät oder Sicherheitsschlüssel. Du kannst bis zu 10 Passkeys haben. Bestätige bei Bedarf mit einem vorhandenen Passkey.",
    loading: "Passkeys werden geladen…",
    unavailable: "Deine Passkeys konnten nicht geladen werden.",
    retry: "Erneut versuchen",
    rename: "Umbenennen",
    remove: "Entfernen",
    keyName: "Passkey-Name",
    keyPlaceholder: "Arbeitslaptop oder Ersatzschlüssel",
    save: "Speichern",
    cancel: "Abbrechen",
    added: "Hinzugefügt am {date}",
    olderKey: "Vor Einführung der Passkey-Verwaltung registriert",
    confirmRemoval:
      "„{name}“ aus diesem Konto entfernen? Bestätige mit einem anderen Passkey. Die Kopie auf deinem Gerät bleibt erhalten.",
    verifyRemove: "Bestätigen und entfernen",
    interrupted: "Die Bestätigung wurde unterbrochen. Versuche es mit einem anderen Passkey erneut.",
    lastKey: "Füge einen weiteren Passkey hinzu, bevor du deinen einzigen entfernst.",
    needSpare:
      "Nur seit dem Update hinzugefügte Passkeys können das Entfernen bestätigen. Füge bei Bedarf einen weiteren Passkey hinzu.",
    contactAdmin:
      "Wenn du die Entfernung mit keinem anderen Passkey bestätigen kannst, bitte einen Administrator um Wiederherstellung.",
    limit: "Du hast 10 Passkeys. Entferne einen, bevor du einen weiteren hinzufügst.",
    addPasskey: "Passkey hinzufügen",
    code: "Einrichtungscode",
    useCode:
      "Bleib angemeldet. Öffne den Link unten auf dem neuen Gerät und gib den Code innerhalb von fünf Minuten ein. Er gilt nur einmal. Gib ihn nicht weiter.",
    dismiss: "Code ausblenden",
    editAccount: "Name und Passkeys bearbeiten",
  },
});
