# Configuration

For a fresh installation with [bundled ZITADEL](bundled.md), follow its
separate setup, enrollment and recovery procedure.

Open **Administration** from the user menu or the shield in the header.
The first page is **Users and roles**.
Its sidebar lists the pages available to the signed-in person. Use the
back button or **Close the administration** to return to the previous page.

Admins manage users and lifecycle rules in this section. Superadmins
also manage connections, credentials, notifications, integration settings
and other superadmins. An operator sets connections and Admin › Settings on the server
with `cli settings` too
([deployment.md](deployment.md#settings-from-the-command-line)).
Environment variables hold only what the process needs before it can read
the database, and the sign-in settings.

## Required in production

| Variable | Meaning |
| --- | --- |
| `APP_URL` | The public address, e.g. `https://iam.example.invalid`: `https://` in production (`http://` only for `localhost`). Links, the sign-in redirect (`/oidc/callback/`) and the check of the browser's origin come from it; on HTTPS the cookies carry the `__Host-` prefix. Without it, the one entry of `CSRF_TRUSTED_ORIGINS` (Django version) without a wildcard counts; with several such entries, set `APP_URL`. |
| `AUTH_SECRET` | Random value, at least 32 characters (`openssl rand -base64 48`). Signs the sign-in's state. Without it, `DJANGO_SECRET_KEY` (Django version) counts. |
| `ENCRYPTION_KEY` | Fernet key that encrypts connection secrets: 32 url-safe base64-encoded bytes. Create one with `cli generate-key` (`docker run --rm --log-driver none ghcr.io/meldgrove/iam:0.3 cli generate-key`; without the log driver, Docker would log the key). Several comma-separated keys: the first encrypts, all decrypt (rotation below). Losing it makes the saved connection secrets unreadable. The keys of the Django version keep working. |
| `DATABASE_URL` | PostgreSQL, e.g. `postgresql://iam:password@postgres:5432/iam`. Connecting gives up after 10 seconds; TCP keepalives notice a server that went away. `sslmode` as in PostgreSQL: `require` encrypts and checks the certificate only against an `sslrootcert`, `verify-ca` checks it against `sslrootcert` but not the name, `verify-full` checks both. The CA comes only from `sslrootcert` in the URL, as a file (not `system`, `PGSSLROOTCERT` or `~/.postgresql/root.crt`; for a public CA, leave it out). `prefer` never falls back to an unencrypted connection (for a server without TLS, leave `sslmode` out), and `verify-ca` without `sslrootcert` checks like `verify-full`. |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | The sign-in client ([authentication.md](authentication.md)). |
| `OIDC_ISSUER` **or** `KEYCLOAK_URL` + `KEYCLOAK_REALM` | The sign-in provider. |

Only for existing [legacy passkey installations](native-login.md), keep `IAM_NATIVE=1` and
`COMPOSE_PROFILES=native`. `NATIVE_BRAND` names the organization on the
sign-in page. `IAM_LOGIN_PORT` defaults to 8001. Only `APP_ROLE=login`
needs `NATIVE_SECRET` and `NATIVE_SIGNING_KEYS`. The built-in client uses
`OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`.

For external sign-in, review and apply the [staff mapping](authentication.md#the-first-admin). Changes to the issuer, client or group rules also require a new review.

## Optional

| Variable | Default | Meaning |
| --- | --- | --- |
| `OIDC_PROVIDER_NAME` | `Keycloak` or `single sign-on` | Text of the sign-in button. |
| `OIDC_SCOPES` | `openid email profile` | Add `groups` if the provider needs a scope for the group claim. |
| `OIDC_SIGN_ALGO` | `RS256` | ID token signature algorithm of an external provider. |
| `OIDC_GROUPS_CLAIM` | `groups` | UserInfo claim with a list of group names or paths. |
| `OIDC_SUPERADMIN_GROUPS` | empty | Dedicated group names or paths for individually [approved superadmins](authentication.md#designate-or-recover-a-superadmin). |
| `OIDC_ADMIN_GROUPS`, `OIDC_APPROVER_GROUPS`, `OIDC_VIEWER_GROUPS` | empty | For mapped users in groups mode. Set the role groups as comma-separated lists ([authentication.md](authentication.md)). |
| `OIDC_AUTHORIZATION_ENDPOINT`, `OIDC_TOKEN_ENDPOINT`, `OIDC_USERINFO_ENDPOINT`, `OIDC_JWKS_ENDPOINT` | from discovery | Only for providers without a discovery document; they win over its values. With all four set, sign-in also works when the provider has none (sign-out then stays local). |
| `SESSION_HOURS` | `12` | Session ceiling. The ID token and reviewed staff freshness limit also apply ([authentication.md](authentication.md)). |
| `SECURE_HSTS_INCLUDE_SUBDOMAINS` | `1` | With an `https` `APP_URL`, HSTS covers subdomains too. Browsers then refuse plain HTTP for a year for *every* subdomain of the app's own host — for `iam.example.invalid`, also `mail.iam.example.invalid` and anything under it — so set `0` first if any subdomain of that host is not on HTTPS. |
| `HEALTHCHECK_TOKEN` | empty | Shows details on `/-/readyz` for requests with `X-Health-Token`. |
| `UPDATER_URL` | `http://updater:8080` | The `updater` service that the superadmins' update button and Admin › Settings › Updates talk to ([updates.md](updates.md)). Under `compose.yaml`, an empty value falls back to this default; empty switches the update button off only where the app reads its environment directly, such as `npm run dev` with `.env`. The `updater` service's own variables (`UPDATE_*`) are in updates.md. |
| `UPDATER_TOKEN` | empty | Recommended: the token the app sends to the updater. `compose.yaml` gives the updater the same value (`API_TOKEN`), and it then refuses requests without it. Make one with `openssl rand -hex 32` ([updates.md](updates.md#protect-the-update-service)). Empty: no token. |
| `READ_ONLY` | `0` | `1`: read-only mode. The app reads connected apps but changes nothing in them and sends no email; jobs only check what they would change ([architecture.md](architecture.md#read-only-mode)). Set it for web and worker alike (`compose.yaml` does). Any value other than `1`/`0` (or `true`/`false`, `yes`/`no`, `on`/`off`) stops the app from starting. |
| `TZ` | `UTC` | Time zone for dates, start and end days, and the schedule. |
| `PORT` | `8000` | Port of the web process. |
| `HOST` | `0.0.0.0` (`127.0.0.1` with `NODE_ENV=development`) | Address the web process listens on. |
| `WORKER_POLL_SECONDS` | `5` | How often an idle worker looks for jobs. |
| `WORKER_HEARTBEAT_MAX_AGE_SECONDS` | `300` | After this, the dashboard and `/-/readyz` report the worker as stale. |
| `WORKER_STALL_SECONDS` | `600` | A worker without any progress for this long is stuck: it logs that and ends, and the container restarts it ([architecture.md](architecture.md#schedule)). |
| `JOB_LEASE_SECONDS` | `300` | A running job whose worker stopped runs again after this. |
| `PROVIDER_TIMEOUT_SECONDS` | `20` | Timeout of each call to a connected app. |
| `DATABASE_POOL_SIZE` | `10` | Connections of each process. |
| `DATABASE_STATEMENT_TIMEOUT_SECONDS` | `60` | Longest database statement of web and worker; `0`: no limit. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. Logs are JSON lines without personal data: requests by their route pattern, never their query or body. |
| `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` | empty | Error reporting. Request headers, query strings, bodies, cookies, local variables, and calls to connected apps are excluded. The release defaults to `iam@<version>`. |
| `SENTRY_TRACES_SAMPLE_RATE` | `0` | Performance tracing share. |

[Bundled sign-in](bundled-operations.md) uses server maintenance for updates.
IAM disables the standalone updater connection even when Compose supplies
`UPDATER_URL` and `UPDATER_TOKEN`.

The Caddy example in [deployment.md](deployment.md) leaves proxy access
logging off. If you enable access logs on a proxy, log the request path and
omit queries and the `Referer` header there too.

**Outbound proxy:** calls to connected apps and the sign-in provider go out
directly. To send them through a proxy, set `NODE_USE_ENV_PROXY=1` with
`HTTPS_PROXY` (and `HTTP_PROXY`), and put the updater in `NO_PROXY`
(`NO_PROXY=updater,localhost,127.0.0.1`), for `web` and `worker` (for example
in a `compose.override.yaml`): Node.js then uses them for every outgoing
request. The Django version used proxy variables without the switch, and never
for the updater.

No longer read (Django version): `ALLOWED_HOSTS`, `TRUST_PROXY_HEADERS`,
`FORWARDED_ALLOW_IPS`, `SECURE_SSL_REDIRECT`, `WEB_WORKERS`, `WEB_THREADS`,
`DJANGO_DEBUG`, `DEPLOYMENT_ENV`, `STATIC_MANIFEST`.

## Development only

| Variable | Meaning |
| --- | --- |
| `NODE_ENV=development` | Development mode (`.env.example`). Without `ENCRYPTION_KEY`, a key is derived from the development secret; without `AUTH_SECRET`, a development secret is used. The image sets `NODE_ENV=production`. |
| `DEV_LOGIN=1` | Sign in as any app user without a provider (`/login/dev`). Requires `NODE_ENV=development` and a database without a staff mapping. |

## Rotating the encryption key

`ENCRYPTION_KEY` takes several keys, separated by commas. The first one
encrypts, all of them decrypt.

1. Create a new key: `docker compose exec -T web cli generate-key`.
2. Set `ENCRYPTION_KEY=<new>,<old>` and run `docker compose up -d`.
   `docker compose restart` would keep the old value.
3. Run `docker compose run --rm -T migrate cli rotate-secrets`. It encrypts
   every stored secret again. Repeat it until it reports `Encrypted again: 0`
   and nothing else to do.
4. Set `ENCRYPTION_KEY=<new>` and run `docker compose up -d` again. Keep the old
   key for as long as you keep backups made with it.

The command names what cannot be read: enter that secret again. Until then,
keep the old key.

Stored secrets name the format they were encrypted in
(`apps/server/src/core/envelope.ts`, and `fernet.ts` for the format of the
Django version). When a release changes the algorithm, its notes say so; the
same command then moves the stored secrets to it.

## Switch between Meldgrove apps

Set `HUB_ORIGIN` to the exact HTTPS origin of Hub, for example
`https://hub.example.invalid`. In Hub set `IAM_ORIGIN` to the
HTTPS origin of IAM. Use different origins without paths or trailing
slashes. Restart both apps. Keep request and response bodies out of
logs. Both servers must reach `POST /api/v1/hooks/switcher` on the other.

The same account must be an explicitly assigned superadmin in both apps.
Both clients must receive the same OpenID Connect issuer and subject.
In **Admin → Settings**, find **App switcher**, verify the Hub address
and choose **Create connection code**. Within ten minutes, enter the
code in **Hub → Administration → App switcher** for this installation.

The sidebar shows the short app name even in administration. The menu
includes only destinations that confirm current access for that person.
The servers share the issuer and subject for this check. Each destination
still checks sign-in and access. An unavailable app stays hidden.
Switching grants no access to records or AI clients. Personal session
links are no longer used.

Signing out leaves the connection in place. If previously verified
groups expire, Hub can use its existing Keycloak directory to check the
same enabled account against the app's role rules. The app must still
have an active mapping. IAM uses exact group paths. A name without a
slash can also match a top-level group. Superadmin groups count only
for people explicitly approved for that role.
Use the `groups` claim with full paths for this check.
The result only controls the shortcut. It never renews access.

A superadmin can disconnect from either app. If a server is offline,
disconnect its remaining entry before reconnecting. For more detail see
[Hub's setup guide](https://github.com/meldgrove/hub/blob/main/docs/app-switching.md).
