# Development

## Local stack

`compose.dev.yaml` runs the services the app talks to:

| Service | Address | Login |
| --- | --- | --- |
| PostgreSQL 18 | `localhost:55438`, database `iam` | `iam` / `iam` |
| Keycloak 26 | http://localhost:8098 | console `admin` / `admin`; realm `iam`, user `admin` / `admin` (approved superadmin in `/iam/superadmins`) |
| Mailpit | http://localhost:8027, SMTP `localhost:1027` | none |

The realm (`dev/keycloak/iam-realm.json`) has the sign-in client `iam`
(secret `iam-dev-client-secret`, with a group claim), the provisioning client
`iam-provisioner` (secret `iam-dev-provisioner-secret`, service account with
the realm-management roles and the `kc-admin-api` scope the Keycloak connection
needs), groups under
`/apps`, `/teams` and `/iam`, and sends its emails to Mailpit.

```sh
docker compose -f compose.dev.yaml up -d
cp .env.example .env
npm ci                                   # Node.js 26
npm run db:migrate
# Once on an empty development database, with jq installed
review=$(npm run --silent cli --workspace @iam/server -- staff plan <dev/staff.json | jq -er .review)
npm run --silent cli --workspace @iam/server -- staff apply --review "$review" <dev/staff.json
npm run dev                              # http://localhost:5173
```

`npm run dev` starts the server (API, sign-in, worker; port 8000, reloads on
changes) and Vite with the web app on port 5173, which passes `/api`,
`/oidc` and `/-/` on to the server. The server reads `.env`; `APP_URL` is
Vite's address, which the development realm allows as a sign-in redirect.

The repository is an npm workspace:

| Folder | What |
| --- | --- |
| `apps/server` | Hono server: the API (`src/modules`), sign-in (`src/auth`, `src/http/sign-in.ts`), the engine (`src/engine`), the adapters (`src/adapters`), the worker (`src/worker`), the database (`src/db`: Drizzle schema, migrations in `drizzle/`, the takeover of a Django database in `django.ts`), operator commands (`src/cli.ts`) |
| `apps/web` | React web app: the app frame and pages from `@meldgrove/ui`, TanStack Router and Query; one folder per area in `src/modules` |
| `packages/shared` | API types and request schemas (`src/api/iam.ts`), labels of the choices (`src/labels.ts`) |

The theme, the components, the app frame, the update button and the eye
button of secret fields come from the npm package `@meldgrove/ui`, which the
Meldgrove apps share ([meldgrove/ui](https://github.com/meldgrove/ui)).

To try the app with the development Keycloak as a connection: Admin ›
Connections › Add › Keycloak with URL `http://localhost:8098`, realm `iam`,
client `iam-provisioner` and its secret. For email: Email (SMTP), host
`localhost`, port `1027`, security none.

`npm run cli --workspace @iam/server -- seed-demo` adds demo people, profiles,
teams and a manual app. For a separate development database without Keycloak,
skip the staff mapping, seed the demo and set `DEV_LOGIN=1` in `.env`.
The development shortcut at `/login/dev` is disabled after a staff mapping.
Use [the upgrade procedure](authentication.md#upgrades-and-provider-replacement)
for an existing development database. Earlier development realms may use
another subject ID. Verify it in the local Keycloak console.

A schema change: edit `apps/server/src/db/schema.ts`, then `npm run
db:generate` writes the migration. Keep the names of the Django version for
existing tables, and give a new column of an existing table a database default
(the Django version must still run after a rollback).

## Checks

CI (`.github/workflows/ci.yml`) runs the same:

```sh
npm run lint && npm run format:check && npm run typecheck
npm test                                                   # unit tests
TEST_DATABASE_URL=postgres://iam:iam@localhost:55438/iam_test npm run test:integration
npm run db:generate                                        # must leave apps/server/drizzle unchanged
node scripts/check-public-repository.mjs
```

Integration tests recreate the database of `TEST_DATABASE_URL`. Adapters are
tested against fake HTTP answers (`src/test/mock-fetch.ts`); the engine
against an in-memory adapter (`src/test/fake-adapter.ts`). One test takes over
a database of the Django version (`src/db/fixtures/django-0.2.sql`) and checks
that it ends with the schema of a new one. The update routes are tested
against the fake updater of `@meldgrove/ui/updates/testing`.

The update button needs an updater at `UPDATER_URL` (`.env.example` leaves it
empty, which hides the button). Any server that answers the updater's API
([docs/updates.md](updates.md)) works, such as a stand-in that returns a fixed
status.

## End-to-end check

`tests/browser/e2e.mjs` drives a browser through the real flow against the
local stack: sign-in through Keycloak, Keycloak and SMTP connections set up in
the admin section, a profile, a team and a person, onboarding (it checks the
Keycloak user, its groups and the setup email in Mailpit), detection of an
account disabled outside IAM, a team change (profile grants retained on
the same account), denial of staff access for an unmapped account,
offboarding (user disabled, managed groups and sessions gone), account
comparison and sign-out. It needs
the app on port 8000 and a running worker.

```sh
cd tests/browser && npm ci && npx playwright install chromium && cd ../..
node tests/browser/e2e.mjs          # screenshots in test-results/
```

CI runs it against the production image.

## Conventions

- Adapters never touch the database and never put secrets or provider
  responses in error messages.
- Every change by a person or the worker writes an audit event
  (`record` in `apps/server/src/engine/audit.ts`), never with secret values.
- Use only `example.invalid` in examples; `scripts/check-public-repository.mjs`
  rejects other hosts and credential-shaped values.

## ZITADEL pilot for IAM and Hub

Run [the pilot](../tests/browser/zitadel/pilot.mjs) on a disposable Linux
development machine with Docker Compose, OpenSSL and Node.js 26. Use a
local Docker daemon. Install Chromium and the browser dependencies as in
the end-to-end check above. The pilot builds IAM from this checkout.
It uses a pinned Hub image, ZITADEL 4.22.0 and its stock Login V2.

```sh
node tests/browser/zitadel/pilot.mjs
```

Add `--review` on a desktop to watch the browsers and pause at enrollment,
recovery and removal. Press Enter in the terminal to advance. Finish the
walkthrough within 15 minutes of the administrator signing in. The IAM
session expires then. The temporary service tokens expire one hour after
the pilot starts.

The pilot creates its own Compose project, loopback ports, TLS certificate
and three empty databases. It tears them down on exit. To reuse an IAM
image built from this checkout, set `PILOT_IAM` to its local tag. Never
supply real identities or secrets.
The automated operator applies reviewed mappings only for the two
synthetic subjects it creates. Chromium uses virtual passkeys.

### What the pilot checks

- ZITADEL is the only OpenID Connect issuer. IAM and Hub use separate
  confidential clients and local assignments. A new user gets no Hub
  session until the administrator approves the exact subject. The next
  Hub sign-in needs no second passkey prompt.
- The operator starts one passkey registration for an approved subject.
  The operator keeps the bootstrap token out of IAM, Hub and the
  enrollment service. That service gets the challenge and a code hash.
  The service consumes the code before returning the challenge. Unused
  codes expire after five minutes.
  Its service account has no assigned roles. It submits the result to
  ZITADEL for verification. A separate sign-in is still required.
- Before replacing the member's only key, the administrator removes both
  app permissions. Both apps must refuse a new sign-in while the provider
  session is still active. The operator then ends the provider sessions.
  The new device must reach the same two local accounts. The previous
  browser must stay signed out. The last step disables the member and
  checks that the administrator still has access.

The runner coordinates separate changes at IAM, Hub and ZITADEL. Disabling
a user in one system alone does not demonstrate revocation in the others.
There is no production synchronization or outage guarantee here. This
trial covers browser sessions only. Protected administrator recovery,
hardware keys, missed logout notifications and personal API and AI grants
still need separate proof. The pilot leaves existing sign-in settings
and the guided installer unchanged.

## Six-app passkey check

Use isolated development databases, a fresh IAM installation and HTTPS
origins under separate `.localhost` names. Follow [native setup](native-login.md)
and [client registration](native-admin.md). Install Playwright in
`tests/browser` with `npm ci` and install Chromium or set `CHROME` to its
executable. The test only allows local stacks. Never use a real account.

Create a disposable active person with protected recovery, access to the
five registered clients and a linked IAM staff account. Review each
app's assignments ahead of time. Export `APP_URL` (IAM), `OIDC_ISSUER`
(login), `HUB_URL`, `CRM_URL`, `HELPDESK_URL`, `EVENT_URL` and
`BACKUP_URL` as exact HTTPS origins without a trailing slash. Supply
the one-time code on standard input to `node tests/browser/native.mjs`.
The check consumes the code and discards the virtual passkey when it
finishes. It checks code reuse, access to six apps from two browser
profiles and browser-specific sign-out initiated by each app. Use recovery
to repeat.

For just [account settings](native-admin.md#your-display-name-and-passkeys),
set only `APP_URL` and `OIDC_ISSUER` and supply a disposable IAM user's
enrollment code on standard input to `node tests/browser/native.mjs --account`.
This also works with a fresh bootstrap account. The check changes the display
name, adds and renames a second virtual passkey, and removes the first one.
