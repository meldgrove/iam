# Meldgrove IAM

Self-hosted identity and access management for organizations that run their
own tools: one place for the people who work with you, the access each of
them should have, and the onboarding and offboarding that follow from it.

- **People** with type, teams, manager, access profile and start and end dates,
  added by hand or imported from Personio.
- **Access profiles** say which apps a kind of person gets an account in, and
  the groups there. **Teams** add their own groups.
- **Identity requests** from other apps, such as Meldgrove Helpdesk: they
  ask for a new person through an API with a key; an approver adds the
  person, links one who is already here, or rejects the request. Superadmins
  choose which person types other apps may request.
- **Workflows** carry out onboarding, access updates and offboarding. The worker
  makes each change in the connected app, retries what fails for a moment, and
  hands everything else to a person as a task.
- **Connections** to Keycloak, Google Workspace, any SCIM 2.0 app, HubSpot,
  Slack, Notion, Relution and apps without an API (manual tasks), plus
  Personio as a people source and SMTP for email. Superadmins add, test and
  configure every connection in the admin section, or an operator on the
  server with `cli settings`; credentials are stored encrypted.
- **Safety**: the app only adds and removes the groups its policy manages,
  automatic removals beyond a daily limit wait for an admin, offboarding
  never skips an app silently, account comparisons report drift without
  changing anything, and every change lands in the audit log.
- **Read-only mode** (`READ_ONLY=1`) for trying the app with real data: it
  reads every connected app but changes nothing in them and sends no email,
  and each job reports what it would have changed.
- **[Access groups](docs/access.md)** bundle app accounts, permissions and sign-in.
  Assign them directly, through a profile or team, or by approved request.
  Review the people affected before applying shared changes.
- **Sign-in** with [bundled ZITADEL](docs/bundled.md) by default. You can also
  connect an [existing OpenID Connect provider](docs/authentication.md) directly.
  Upgrades preserve the current issuer, including legacy IAM passkeys.

For shared sign-in with Hub and CRM, see [bundled ZITADEL](docs/bundled.md),
its offline transfer procedures and release requirements. Use isolated
validation systems until the release checks pass.

## Install on Linux

From a trusted release checkout on a fresh Docker server, follow the
[bundled setup](docs/bundled.md#prepare-a-fresh-installation). Run as the
operator without sudo. For your own provider, follow the
[external setup](docs/deployment.md#guided-installation).

```sh
./meldgrove install iam
```

## Quick start (development)

```sh
docker compose -f compose.dev.yaml up -d   # PostgreSQL, Keycloak, Mailpit
cp .env.example .env
npm ci
npm run db:migrate
# Once on an empty development database, with jq installed
review=$(npm run --silent cli --workspace @iam/server -- staff plan <dev/staff.json | jq -er .review)
npm run --silent cli --workspace @iam/server -- staff apply --review "$review" <dev/staff.json
npm run dev                                # web app, API and worker: http://localhost:5173
```

Sign in with `admin` / `admin` (the development Keycloak's admin user, member
of `/iam/admins`). The development Keycloak also has a ready client for the
Keycloak connection: see [docs/development.md](docs/development.md).

## Documentation

- [Deployment](docs/deployment.md): a Linux server (Debian, Ubuntu), PostgreSQL, keys, health checks, settings from the command line
- [Coolify](docs/coolify.md): running it on Coolify instead
- [Configuration](docs/configuration.md): environment variables
- [Sign-in and roles](docs/authentication.md): OpenID Connect, Keycloak, roles, first admin
- [Connections](docs/connections.md): setting up each app
- [How it works](docs/architecture.md): desired access, workflows, jobs, tasks, sync
- [API for other apps](docs/api.md): identity requests with an API key
- [Updates](docs/updates.md) and [releases](docs/releases.md)
- [Development](docs/development.md): local stack, tests, end-to-end check
- [Glossary](CONTEXT.md)

## Stack

TypeScript on Node.js 26, like the other Meldgrove apps: a Hono server
(`apps/server`, Drizzle ORM on PostgreSQL) and a React web app (`apps/web`,
Vite, TanStack Router and Query) built from the shared interface package
[`@meldgrove/ui`](https://github.com/meldgrove/ui) and its app frame. One
Docker image with three processes: `migrate` (one-time), `web` and `worker`
(jobs and schedule; no Redis or queue needed). Versions 0.1 and 0.2 were a
Django app; 0.3 takes over their database in place
([upgrade](docs/deployment.md#upgrade-from-the-django-version)).

## License

Copyright 2026 Meldgrove

Licensed under the [GNU Affero General Public License, version 3 only](LICENSE)
(`AGPL-3.0-only`).
