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

## Disposable ZITADEL pilot

Run [the pilot](../tests/browser/zitadel/pilot.mjs) in a fresh, trusted
IAM checkout on a disposable Linux desktop. Use Docker Compose with a
local Docker Engine, OpenSSL, Python 3.10+, curl and Node.js 26. Install
Chromium and the browser dependencies as in the end-to-end check above.
Run as a regular user with access to the local Docker socket.

```sh
./meldgrove pilot iam
```

Add `--review` to watch Chromium and pause for review. Press Enter to
advance. Finish within 15 minutes of the first administrator sign-in.
After each recovery pause, the approving administrator signs in
again. Both the IAM session and the verified passkey assertion must
be less than five minutes old. The temporary service tokens expire
one hour after the image builds.

The launcher refuses an existing `.env`. It builds IAM from the checkout
and the other five apps from pinned commits. The runner creates a private
Compose project, loopback ports, a TLS certificate and seven empty databases.
It removes the stack and temporary files on exit. Use only the synthetic
accounts and virtual passkeys. The direct developer command
`node tests/browser/zitadel/pilot.mjs` also accepts trusted local builds in
`PILOT_IAM`, `PILOT_HUB`, `PILOT_CRM`, `PILOT_EVENT`, `PILOT_HELPDESK` and
`PILOT_BACKUP`. The launcher ignores those overrides.

### What the pilot checks

- Unmodified ZITADEL 4.22.0 and Login V2 authenticate the user. Each app
  has a separate confidential client at the same issuer. IAM and Hub
  require reviewed local assignments. CRM, Event, Helpdesk and Backup
  check the exact issuer, client and subject against IAM. The test
  supplies per-client assignments for the member and the protected
  administrator. No app can gain access by matching an email address.
- Setup prepares one registration for each of the three sign-in
  accounts. A fourth synthetic user tests unlinking without enrollment.
  Before opening sign-in, the runner disables the initial human owner,
  revokes the setup token, checks for HTTP 401 and restarts ZITADEL
  without setup.
- Each enrollment code travels in a POST body and expires in five
  minutes. The enrollment service holds a hash, the challenge and a
  service token with no assigned roles. ZITADEL verifies the result.
  Creating a passkey leaves the browser signed out. The test checks a
  wrong origin, replay and blocked password, registration and
  authenticator setup pages.
- Disabling or deleting a user, removing the link or changing its
  subject queues withdrawal of the old identity in the same commit.
  A reviewed revision that keeps the same binding leaves it alone.
  A pending withdrawal blocks reactivation and reassignment.
  Hub checks the approved subjects every five seconds. A missing
  subject or a changed revision removes the local assignment, sessions
  and personal grants. IAM and Hub must deny a new sign-in even while
  the provider session is live.
- After removal of the lost key, a new device uses the original IAM and
  Hub accounts with fresh approvals. The old browser and the previous
  AI grant stay blocked. A one-shot recovery command checks the
  caller's live IAM session and its exact, freshly verified ZITADEL
  passkey session. It requires a different active superadmin and a
  disabled target with no remaining sessions. The database records
  one approval per withdrawal. Missing, stale, ordinary member and
  self approvals must fail without changing the key.
  Backup must reject the old administrator session on recheck even
  inside its outage grace period. The replacement session must work.
- The outage test pauses the IAM reader and provider, disables the
  member and restarts the withdrawal worker. It ages the last successful
  checks in the disposable databases. Hub refuses browser access, AI
  calls and refresh at 15 minutes. The other clients refuse expired
  access. After service resumes the worker verifies provider disablement
  and drains the sessions before it acknowledges the withdrawal.
- All writers stop for two coordinated backups, before recovery and
  after withdrawal. The runner keeps a separate approval covering
  the generation and SHA-256 digest of each of the seven dumps. It
  invalidates approval before reopening writes. An old complete set,
  missing data and mixed dumps with a rewritten manifest must fail
  before restore. The current set restores to empty databases once.
  The runner checks the accounts, grants, keys, roster refresh and
  old cookies again on the restored stores.

### Limits

This is an isolated rehearsal. The SQL triggers, recovery command,
worker, status reader and fixed assignments belong to the test stack.
Keep the pilot variables scoped to its containers. CRM, Event and
Helpdesk reject an `IAM_ORIGIN` without the pilot credential.

The [pilot roles](../tests/browser/zitadel/roles.json) replace the
provider's default role mappings on this empty instance. Service
accounts live outside the organization containing the synthetic users.
The reader has only session read access there. The withdrawal worker
cannot start enrollment. The worker and recovery command both lack
permission to reactivate the human owner. Only the recovery command
has the credential for replacement challenges. Neither the apps nor
the enrollment page receive it.

Login V2 still needs broad session privileges. ZITADEL groups
deactivation and reactivation under the same user write permission.
Protect the worker, the command and the Docker host. A host
administrator can bypass these checks.

The restore approval lives only in the trusted runner's memory.
Losing it stops recovery. An older backup cannot establish which
credentials were revoked later. Production recovery still needs an
independent, durable record of current authorization and revocations.

Existing installations, the guided server install and the optional IAM
issuer are unchanged. Keep those paths pending independent review of
the remaining privileges, alternate login and recovery methods, real
hardware, signed logout notifications, upgrades and disaster recovery.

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
