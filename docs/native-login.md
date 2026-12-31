# Legacy IAM passkeys

For existing installations and development fixtures only. New installations
use [bundled ZITADEL](bundled.md) or [external OIDC](authentication.md).

IAM can serve as the only OpenID Connect issuer. The same image runs a login process and the administration app
on separate HTTPS origins. Both share one PostgreSQL database. The login process
uses `oidc-provider` for OpenID Connect and SimpleWebAuthn for passkeys.

Existing installations
with one independent local superadmin can [transfer that user](#transfer-one-independent-superadmin). There is no provider
fallback, email linking or automatic migration. Keycloak and other account
provisioning connections are separate from sign-in.

## Set up the issuer

1. Follow [manual deployment](deployment.md#setup) for a fresh database.
   Use an image that includes the login command. The guided installer
   configures direct external sign-in.
2. Reserve two HTTPS origins. Forward `iam.example.invalid` to the web
   process and `login.example.invalid` to the login process. Keep the
   login hostname stable. It is the passkey relying party ID. A change can
   require new credentials for every person.
3. In the private `.env` file include the usual database, encryption, health
   and application secrets. Use these settings for sign-in.

   ```dotenv
   APP_URL=https://iam.example.invalid
   IAM_NATIVE=1
   COMPOSE_PROFILES=native
   NATIVE_BRAND=Meldgrove
   IAM_LOGIN_PORT=8001
   OIDC_ISSUER=https://login.example.invalid
   OIDC_CLIENT_ID=iam
   ```

   Omit the external issuer settings, client secret placeholder, Keycloak
   sign-in variables, endpoint overrides and development login. The issuer
   has no path or trailing slash. The built-in IAM client is registered
   from these settings. Other clients use the administration interface.
4. Generate the three additional secrets once. Run in the directory with
   the private configuration, on a machine with Docker and the chosen IAM
   image. Set the shell variable `IAM_IMAGE` to that exact image first.

   ```sh
   umask 077
   chmod 600 .env
   docker run --rm --log-driver none "${IAM_IMAGE:?Set IAM_IMAGE}" native-keys >> .env
   ```

   The command writes `NATIVE_SIGNING_KEYS` (a base64url-encoded JSON
   array of signing keys, RSA for RS256), `NATIVE_SECRET` (cookie and stored protocol
   state protection) and `OIDC_CLIENT_SECRET` (the built-in client). For a
   source checkout, `node scripts/native-keys.mjs` generates the same output.
   Only the login process receives the first two keys. Keep a separate
   protected copy. Never put keys in a support request or terminal log.
5. Start the stack and check discovery.

   ```sh
   docker compose up -d
   docker compose ps
   curl -fsS https://login.example.invalid/.well-known/openid-configuration
   ```

   The login process listens on container port 8000, published on
   `127.0.0.1:8001` by default. Keep this port private. Terminate TLS at
   the proxy, preserve the original Host header and replace forwarded
   headers. Limit requests at the edge. Omit query strings, cookies,
   request bodies and authorization headers from logs. On Coolify enable
   the native profile and route the login host to `login` on port 8000.
6. [Bootstrap the first superadmin](native-admin.md#first-superadmin).
   Then register the other apps and approve people. An external mailbox
   or existing provider account is unnecessary for enrollment.

## Transfer one independent superadmin

Only for an installation with exactly one app user, an active local superadmin
with a reviewed external identity and no linked person. The app can already
manage people and connected accounts. No other native identities or clients
are allowed. The same app user keeps the same ID and gets a protected passkey
identity for IAM alone. The transfer never matches email or changes provisioning.

1. Verify the administrator independently and check `cli staff status`. Keep
   the external client, previous private settings and keys. Test a database
   restore in isolation. Keep server operator access throughout the switch.
2. In a maintenance window, pause automatic deployments and stop web and
   worker processes. Use steps 2–5 above with the existing database and
   application keys. Replace the old client secret with the generated one.
   Skip bootstrap. Sign-in stays locked while settings and mapping differ.
3. In a private terminal without output logging, review the user ID, email,
   source and destination against the verified account. Apply only the
   matching review hash. The transfer ends sessions. Record the returned
   revision for rollback and deliver the ten-minute code privately.

   ```sh
   docker compose exec -T web cli native plan
   docker compose exec -T web cli native apply --review HASH
   ```

4. Open `/enroll` on the login host and create a passkey. Verify the original
   superadmin in IAM, [add a spare passkey](native-admin.md#your-display-name-and-passkeys)
   and check the existing connections. If interrupted, use [operator recovery](native-admin.md#revoke-or-recover).
   Resume automatic deployments after verification.

**Rollback during the switch.** Before adding any app user, native identity
or client, or changing the staff mapping, stop the login, web and worker
processes. Stop login while the native profile is still enabled. Restore the
external settings, start web with the same image, then run:

```sh
docker compose exec -T web cli native rollback --revision UUID
```

Use the **active transfer revision**. The command checks the previous issuer,
client and assignment, revokes the transfer's passkeys and code, ends sessions
and restores the external link as a fresh revision. Verify external sign-in
and restart the worker. Before apply, restoring settings alone suffices.
A later transfer issues a new subject and requires fresh enrollment.

## Client requirements

Register one confidential client per app. Use discovery, the authorization
code flow with nonce, state and S256 PKCE, `client_secret_post` and signed
ID tokens: RS256, or the algorithm of the first signing key. Redirect addresses must match exactly. Choose only the
profile, email and groups scopes the app needs. The issuer sends a stable
subject. No account is linked by email. A client with only `openid` gets
only the subject from UserInfo. App data access requires a separate grant.

Meldgrove clients require `openid profile email groups`. Enable
`IAM_NATIVE=1` in each app. Set the same issuer, the individual client ID
and secret, and the app's local access rules. Configure the back-channel
URL on the app's origin at `/api/auth/backchannel-logout`. Check that the
login process can reach that HTTPS origin, including the IAM web origin.
In production the provider blocks connections to private, loopback and
other special-use addresses. Use the public proxy address for these
requests. Test sign-out in both directions before inviting people.

| App | Callback | After logout |
| --- | --- | --- |
| IAM, built in | `/oidc/callback/` | `/login/` |
| Hub, Helpdesk, Backup | `/api/auth/callback/oidc` | `/sign-in` |
| CRM | `/api/auth/callback/oidc` | `/login` |
| Event | `/auth/callback` | `/` |

The groups scope also carries the access revision `mg_rev` and the
protected recovery flag `mg_protected`. Require protected recovery for
privileged users before assigning administrative rights. No group can
assign those rights. Grant only the intended groups to each client.

## Sessions and continuity

The browser must verify a passkey again within 12 hours. Sensitive changes
require verification within five minutes. They include changes to
people, access, users, connections and settings, and decisions about jobs and
workflows, but not closing a task. Sign-out ends the shared browser
session. Signed back-channel events include a session ID for that browser.
A subject-only event invalidates personal access on all devices. The login
process checks for changed assignments every 30 seconds and retries failed
deliveries. After recovery or an access change, a pending account-wide
sign-out must finish before the issuer returns new claims to the affected
app. If its logout endpoint is unreachable, fix the endpoint and retry.
The issuer discards undelivered notifications after 15 minutes.
Apps also check current access with `POST /native/status`.
Only an authenticated client can check its own assignments. Include the
session ID for browser checks. A failed check cannot extend prior approval.
Meldgrove clients must stop accepting stale personal permissions within
15 minutes. Service keys have their own revocation rules. Independent
third-party apps control their own session lifetimes.

Keep the login address and all secrets with the recovery instructions.
Back up the database separately. A database restore can bring back revoked
credentials. Before reopening sign-in, reconcile the directory and
revocations, invalidate pending codes and sessions, and check one allowed
and one denied account. Review each app's stored access after a restore.
Use the [audited recovery command](native-admin.md) for a locked-out IAM
administrator. Rotate signing keys with a distinct key ID, retain prior
verification keys through the token lifetime and coordinate cache changes
with clients.

The first key in `NATIVE_SIGNING_KEYS` signs, with the algorithm it names:
`RS256`, `PS256`, `ES256` or `EdDSA`. To change the algorithm, first check
that every registered app accepts the new one, then put the new key in front of
the old one. Meldgrove apps accept all four from the release that has
`core/signing.ts`. People signed in before the change may see an error when
they sign out at the login address; their session in the app ends all the same.

Changing `NATIVE_SECRET` requires clearing stored protocol
state and ending sessions. It does not change the passkey domain.
