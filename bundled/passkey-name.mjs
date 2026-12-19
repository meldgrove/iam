import { convertAAGUIDToString } from "@simplewebauthn/server/helpers";

// Common entries from the passkey-authenticator-aaguids registry and FIDO
// Metadata Service. AAGUIDs are optional hints for display, never proof.
const names = new Map([
  ["50726f74-6f6e-5061-7373-50726f746f6e", "Proton Pass"],
  ["bada5566-a7aa-401f-bd96-45619a55120d", "1Password"],
  ["d548826e-79b4-db40-a3d8-11116f7e8349", "Bitwarden"],
  ["ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4", "Google Password Manager"],
  ["2fc0579f-8113-47ea-b116-bb5a8db9202a", "YubiKey 5"],
  ["fa2b99dc-9e39-4257-8f92-4a30d23c4118", "YubiKey 5"],
  ["d7781e5d-e353-46aa-afe2-3ca49f13332a", "YubiKey 5"],
  ["f4ce5fc0-57d3-46f5-a736-efb7d5bc63b5", "YubiKey 5"],
  ["0a357157-9b18-4c8a-920e-d156e972b2f8", "YubiKey 5"],
]);

export function passkeyName(aaguid, credential) {
  const name = aaguid && names.get(convertAAGUIDToString(aaguid));
  if (name) return name;
  const transports = credential?.response?.transports;
  if (
    credential?.authenticatorAttachment === "cross-platform" &&
    Array.isArray(transports) &&
    transports.some((t) => t === "usb" || t === "nfc") &&
    !transports.includes("hybrid")
  )
    return "Security key";
  return null;
}
