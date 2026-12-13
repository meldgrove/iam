import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";

// Send straight to a protected file or a secret manager, never to the application log.
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
const jwk = { ...privateKey.export({ format: "jwk" }), kid: randomUUID(), use: "sig", alg: "RS256" };
process.stdout.write(
  "NATIVE_SIGNING_KEYS=" + Buffer.from(JSON.stringify([jwk])).toString("base64url") + "\n",
);
process.stdout.write("NATIVE_SECRET=" + randomBytes(48).toString("base64url") + "\n");
process.stdout.write("OIDC_CLIENT_SECRET=" + randomBytes(48).toString("base64url") + "\n");
