# Emergency passkey recovery with two custodians

An operator can set aside a second IAM superadmin for one named
superadmin who might lose a passkey. Opening this reserve requires two
independent offline signatures. Using it also requires the reserve's
passkey. No web route can open it.

Use this only on a fresh installation with bundled ZITADEL. Keep an
additional independent superadmin available. A lost signing key, an
unavailable provider or an expired window can leave the recipient
disabled. The reserve is single-use. After closure the reserve account
stays disabled. Its role and identity remain fixed and it cannot be deleted.

## Prepare the reserve

1. In **Users and roles**, create a dedicated active local superadmin.
   Enroll one passkey using the normal enrollment page. Keep it offline
   and separate from the signing keys. Approve IAM access as superadmin
   for both accounts. Until the operator arms the reserve, this
   account has full IAM superadmin rights. Keep that interval short.
   Never approve the reserve for any other app. Note the sign-in name and the
   numeric ZITADEL subjects for both superadmins. Check the recipient's
   IAM user ID in the address of the edit page.
2. Each custodian generates an Ed25519 key on a separate offline computer
   with OpenSSL 3. Use a different passphrase on each. Send only the
   public PEM and confirm its SHA-256 fingerprint independently.

   ```sh
   umask 077
   openssl genpkey -algorithm ED25519 -aes-256-cbc -out custodian.key
   openssl pkey -in custodian.key -pubout -out custodian.pem
   openssl pkey -pubin -in custodian.pem -outform DER | openssl dgst -sha256
   ```

3. Save the two verified public keys as `custodians/1.pem` and
   `custodians/2.pem` in the bundle's private state directory. Keep both
   private keys off the server, including backups of that server.
   In the release checkout, use a clean shell without Compose or app
   settings left over from another installation. Replace the sample path
   and both subjects.

   ```sh
   umask 077
   STATE=/srv/iam-state
   RESERVE=101
   RECIPIENT=202
   iam_custody() {
     docker compose --env-file "$STATE/.env" run --rm -T --no-deps \
       identity-setup node bundled/custody.mjs "$@"
   }
   iam_custody arm "$RESERVE" "$RECIPIENT"
   ```

Arming pins the two public keys, the enrolled credential and both IAM
accounts. It clears the reserve's IAM and provider sessions, disables
the IAM user and keeps the provider credential enrolled. The reserve
has no ordinary app access. To retire it, run `iam_custody close "$RESERVE"`.
This also works before opening the reserve. Set up a new dedicated user
to change the passkey, custodians or recipient.

## Recover a lost passkey

**The five minutes start when the operator requests signatures.**
Prepare the two custodians, reserve passkey, recipient, private file
transfer and replacement device first. Verify the recipient independently.
Leave the recipient active until opening the reserve. Opening disables the
recipient, ends existing IAM sessions and withdraws app grants.

1. The operator requests the permit. Send the original file privately
   to both custodians. Keep the final newline.

   ```sh
   iam_custody request "$RESERVE" > request.json
   ```

2. Each custodian reads the entire file. Check the issuer, IAM origin,
   identities, fingerprints, action and expiry against the independent
   record. Sign the unchanged bytes on the offline computer. Return only
   `approval.txt` to the operator.

   ```sh
   cat request.json
   openssl pkeyutl -sign -inkey custodian.key -rawin -in request.json -out approval.sig
   openssl base64 -A -in approval.sig > approval.txt
   printf '\n' >> approval.txt
   ```

3. The operator saves the replies as `1.txt` and `2.txt` in key order.
   The following command consumes the permit. A failed operation exits
   with a nonzero status. If the **unopened** permit expires, request a
   new one and obtain two new signatures.

   ```sh
   cat request.json 1.txt 2.txt | iam_custody open "$RESERVE"
   ```

4. Use a fresh browser and the reserve's passkey. Open the recipient's
   edit page directly, for example
   `https://iam.example.invalid/oidc/authenticate/?reauth=1&next=/admin/users/2`.
   Replace `2` with the IAM user ID in `recipient` in the permit. Wait
   for withdrawal to finish. Choose **Replace lost passkeys** and give
   the code to the verified recipient privately. After enrollment choose
   **Confirm replacement**. Complete both steps before the permit expires.
   Recheck app access separately with a normal superadmin.
5. Sign out and close the reserve immediately.

   ```sh
   iam_custody close "$RESERVE"
   ```

The permit limits every reserve session. The revoker closes expired
windows, removes sessions and queues provider withdrawal. An expired
session loses access even if the revoker is unavailable. A reserve that
was opened or closed cannot open again. If replacement did not finish,
another active superadmin must finish recovery. Review the audit events
and prepare a new reserve.

## Trust boundary

The signatures protect the normal operator command. Administrators with
control of the host, container images, database, provider credentials or
backup restoration can change the checks or roll state back. Keep the
host and state directory private. Check the audit history and any
outstanding permits before restoring traffic after a restore. The
database stores public-key fingerprints, permits and approvals. Treat
unexpired signed permits as sensitive. Never send provider credentials,
enrollment codes or signed permits through logs or tickets.
