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

## Bundled sign-in

Use the same disposable Linux environment and browser prerequisites as
the pilot below. Build IAM as `ghcr.io/meldgrove/iam:<tag>` and set
`BUNDLE_VERSION` to that local tag. Set `BUNDLE_HUB`, `BUNDLE_CRM`,
`BUNDLE_EVENT`, `BUNDLE_HELPDESK` and `BUNDLE_BACKUP` to compatible
local image references. Run `node tests/browser/bundled/run.mjs`.

The test uses the [bundled installation](bundled.md) with a fresh
Compose project, isolated DNS, temporary TLS and seven empty databases.
It drives first enrollment, an administrator's user page, a superseded
ticket, a dismissed passkey prompt and separate IAM approval. The full
test signs in with the same virtual USB key before and after switching a
generated username to the IAM email address. An app-only member uses
**My access** to remember and forget their username, receive a verification
code through the test stack's Mailpit inbox and verify their address with
ZITADEL. The test rejects an incorrect code and a replay. It adds
spares through My access and My settings, signs in with all three keys,
and checks that sign-out cancels a pending addition. All five
other apps must work while IAM records stay private. The fixture blocks
logout notifications to test withdrawal independently. It also tests
retry after an interrupted confirmation and emergency recovery with two
signatures. Chromium uses virtual passkeys. Only its test
context ignores the temporary certificate. App containers trust the
temporary CA explicitly. The test removes its stack at the end.

Run `BUNDLE_THREE=1 node tests/browser/bundled/run.mjs` with IAM, Hub
and CRM images to start with IAM and Hub, add CRM after a lost client
creation response and check both first-admin commands and withdrawal.

Run `node tests/browser/bundled/run.mjs --transfer` with the IAM image
to check a native dump, invalid source links, a changed review, a wrong
connection key, two separate administrators, automatic security key names,
per-key sign-in times, testing a legacy key, refusal of reused test signatures,
passkey renaming and removal with a different key, and the ten-key limit for
a linked member without staff access. With `BUNDLE_HUB` set
to a Hub image supporting `people bundle`, use `--transfer-hub` to also
transfer a Keycloak owner and team and verify both sign-ins in Hub.
Use `--transfer-apps` with both Hub and CRM to retain the native login
hostname, verify sign-in with an old resident credential still on the
test device and check the same CRM contact after transfer from an
external provider.

Run `RUN_BUNDLED_POSTGRES=1 python3 -B tests/bundled_snapshot_test.py -v`
with Docker to check the restore procedure on fresh databases. The test
uses a local substitute for the SSH transport. Both this test and the
custody test use small SQL fixtures. The six-app installation test runs
the actual IAM migrations and checks grants on newly created objects,
cancellation of a recovery and post-restore provider session cleanup.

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
and four clients from pinned commits. Both browser suites use the published
Event image pinned by digest in [pins.json](../tests/browser/bundled/pins.json)
because the standalone repository is archived. The runner creates a private
Compose project, loopback ports, a TLS certificate and seven empty databases.
It removes the stack and temporary files on exit. Use only the synthetic
accounts and virtual passkeys. The direct developer command
`node tests/browser/zitadel/pilot.mjs` also accepts trusted local builds in
`PILOT_IAM`, `PILOT_HUB`, `PILOT_CRM`, `PILOT_EVENT`, `PILOT_HELPDESK` and
`PILOT_BACKUP`. The launcher ignores those overrides.

The [CI workflow](../.github/workflows/zitadel.yml) runs the recovery
tests and the normal launcher. Weekly and manual runs also rehearse the upgrade.
The upgrade starts on the previous minor in a fresh stack. With the apps
stopped, it
upgrades a copy of the restored provider database, switches back to
the untouched source and upgrades that source. Each step must preserve
the withdrawal and replacement key. This only tests rollback before
reopening traffic. Login V2 stays on 4.22.0 throughout.

```sh
node tests/browser/zitadel/pilot.mjs --upgrade
```

### What the pilot checks

- Each of the six apps has its own confidential client at the same
  ZITADEL issuer. IAM and Hub require reviewed local assignments.
  CRM, Event, Helpdesk and Backup check the exact issuer, client and
  subject against IAM. No app can gain access by matching an email address.
- Setup retires the human owner and revokes the setup token before
  opening sign-in. Service accounts live outside the managed organization.
  While consumers are stopped, each service rotates its own token. The
  old tokens must return 401 and the replacements must identify the
  same accounts. The apps receive no management credentials.
- The [provider policy](../bundled/policy.mjs) requires
  user-verified WebAuthn and removes alternate factors and upstream
  providers. ZITADEL 4.22 shares a local sign-in switch between passwords
  and passkeys. The test checks the effective settings, refuses alternate
  setup pages and verifies API refusals for service accounts.
- One code authorizes one enrollment for five minutes. It travels only
  in a POST body. The enrollment service receives a hash, the challenge
  and a service token with no assigned roles. ZITADEL verifies the result.
  Enrollment alone leaves the browser signed out. A fourth synthetic
  account tests unlinking without enrollment.
- The provider and browser sessions have a twelve-hour limit from
  authentication. IAM and Hub cap each local session at fifteen minutes
  and check the MFA claim. The other four clients also require a live
  provider session with a verified passkey when checking browser access.
  Silent SSO cannot move the twelve-hour deadline.
- The provider sends [signed logout notifications](https://openid.net/specs/openid-connect-backchannel-1_0.html)
  over a private HTTPS network. A pilot listener checks the signature,
  issuer, recipient, time and event. Each separate database login can
  close only a matching session. A stored session ID blocks late sign-in
  and a repeated event cannot affect a new session. The pilot ends
  two real provider sessions, verifies delivery to all six apps and
  checks that the other account stays signed in.
- Removing a binding, changing its subject, deleting or disabling a user
  queues withdrawal in the same commit. A pending withdrawal blocks
  reactivation and reassignment. Only the private withdrawal service
  can acknowledge the queue. It accepts a subject and revision on a
  Unix socket, checks the pending row and calls fixed provider routes
  to deactivate the account and drain its sessions.
- Recovery requires a different active IAM superadmin, a recent passkey
  assertion on that same session and a disabled target with no remaining
  sessions. Before deleting a key the command commits the original key
  list, the exact binding and the proof it consumed. A lost handoff
  requires a fresh passkey assertion. A retry cannot delete a new key.
  IAM blocks reactivation and relinking until the command independently
  confirms the exact replacement. Repeating confirmation is safe.
- For loss of the administrator key the pilot uses an inactive reserve
  superadmin. Two simulated offline custodians sign one incident for
  one issuer, reserve identity and target. Missing, duplicate, altered,
  expired and replayed approvals fail. The five-minute IAM window still
  requires a passkey. The reserve identity stays off the access roster.
  The command records the signatures and opening and closing times.
  Closing disables the account, deletes its IAM sessions and queues
  provider withdrawal.
- During an outage the test pauses the IAM reader and provider,
  disables the member and restarts the retry worker. It ages the last
  successful checks in the disposable databases. Hub refuses browsers,
  AI calls and refresh at 15 minutes. The other clients refuse expired
  access. When the services resume, the queue drains and the unrelated
  administrator keeps access.
- All writers stop for two backups, before recovery and after withdrawal.
  A separate owner-only host directory records current authorizations,
  recovery history, revocations and the digest of each of the seven dumps.
  A fresh process durably consumes approval before writes resume. Old,
  mixed, incomplete or rewritten sets and missing or replayed approvals
  must fail. The latest set restores once to empty databases. The test
  checks current accounts, sessions, grants and passkeys on the restored
  stores, including a successful access check for the other administrator.

### Limits

The SQL triggers, status reader, recovery commands and fixed assignments
belong only to this disposable rehearsal. Keep its variables scoped to
the containers. CRM, Event and Helpdesk reject an `IAM_ORIGIN` without
the pilot credential. Existing installations, the guided server install
and the optional IAM issuer are unchanged.

The Docker host and runner are trusted. The runner simulates both
custodians. The [pilot roles](../bundled/roles.json) still
give Login V2 session privileges. ZITADEL bundles deactivation with
reactivation, password changes and invitations. The withdrawal service
and the one-shot recovery command hold those permissions. Only the
command can initiate replacement enrollment. Isolate these processes
and treat compromise of any of them as a security incident.

Cleanup destroys the ledger and all keys. A real operator needs
independent custody of emergency keys, off-host audit and alerting,
and storage that survives loss or rollback of the entire host. Losing
the ledger stops recovery. A backup alone cannot prove which credentials
were revoked later.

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
