# How it works

## Sign-in

New installations use [bundled ZITADEL](bundled.md) or an existing
OpenID Connect issuer. A personal ZITADEL session is scoped to the active
linked person and cannot authorize staff or recovery operations. Approved
staff who sign in to **My access** keep a staff session. A reviewed
migration switches each registered app to [access groups](access.md) for
linked people. Status and roster use the same membership calculation.

For bundled sign-in, **My settings** and **My access** share the same
account controls. The private credential service checks the session and
the provider subject under the same lock as passkey recovery. Before
requesting or confirming an email code, it checks a recent passkey and
matches the provider organization and email to the linked account.
ZITADEL generates and checks the code. IAM delivers it through the
configured email connection and reads the verified status from ZITADEL.
Verification has no effect on access, account linking or recovery.

In [legacy native mode](native-login.md) a separate Node process handles OpenID
Connect protocol state and WebAuthn ceremonies. PostgreSQL holds public
credentials, encrypted short-lived artifacts, client assignments and pending
logout notifications. The issuer has a separate origin, signing key and
cookie key. IAM web remains a relying party. The same approved subject
can receive different groups in each registered app.

## Desired access

A person's **access profile** and **access groups** grant accounts,
with groups. Each of the person's **teams** adds its groups, but only at
connections with an account grant. People who are planned,
offboarding, offboarded or archived should have no access at all.

**Managed groups** are all groups that any profile, team or access group uses. The
app adds and removes only managed groups; memberships it does not manage
stay as they are in the connected app.

The person page shows, per app, what the person should have (and whether a
group comes from a profile, team or access group) next to the account the app last
saw.

The edit form keeps the version of the editable fields and team memberships
it opened with. If another save or import changes them, IAM refuses the
stale save (409) and leaves the edits visible for copying before a reload.
A workflow changing only the status leaves the form valid. Older clients
can still save without a version.

Shared changes run in a transaction under a policy lock and ordered
person locks. The first request returns a preview and rolls back. The
confirmation repeats the calculation and checks a keyed digest of the
actor, edit, affected identities and access. It queues changes only at
affected connections. Other pending jobs keep their status and holds.

## Workflows and jobs

Starting a workflow captures the person's desired access and plans one job
per connection:

| Workflow | Starts | Person's status | Jobs |
| --- | --- | --- | --- |
| Onboarding | By an approver, or by the schedule a set number of days before the start date | Planned → Onboarding → Active | Create or update the account where access is granted |
| Access update | By an approver after changing profile, team or policy; during onboarding a full update restarts it and a scoped update keeps the existing workflow | stays Active | Create or update where granted; disable known accounts no longer granted |
| Offboarding | By an approver, or by the schedule the day after the end date | → Offboarding → Offboarded | Disable every known account (also one the last comparison no longer listed) and every entitled account |

A new workflow for the same person replaces the open one: its unfinished jobs
are cancelled. Onboarding and access updates can be cancelled; offboarding
cannot (retry or complete its steps instead). A cancelled onboarding returns
the person to planned, and the schedule does not start it again until the
start date or the access profile changes (an approver can still start it).
Onboarding refuses an end date that has passed: clear or change it first, or
the schedule would offboard the person right after. Offboarding turns off the
person's app user at once. An active app user that has the person's work email
but is not linked to anyone stays on, and a task asks a person to check it.

Planned and offboarded people can be archived, but not while this app knows
an active account of theirs (a cancelled onboarding may leave one): offboard
them first. If the account is already off in the connected app, "Compare
accounts now" on the connection records that. An archived person who still
has an active account can be offboarded, and archived again afterwards.

A cancel comes too late for a job that is already running: its change may
already have happened in the connected app. The job records the account
and hands over any initial password. A change that was made is never
shown as cancelled: the job ends as done, and its history says that the
cancel came too late. Cancelling a workflow names the jobs that were already
running, and the workflow's page names them while they run.

**Jobs.** The worker (the `worker` process) runs queued jobs. For a
connection in automatic mode it calls the adapter:

- *Create or update account*: find the account (by its saved ID, then by
  username or email), create it if missing, reactivate it if disabled, then
  add the wanted managed groups and remove the managed groups no longer
  wanted.

  An account found without its saved ID must be the person's. A user found
  by username whose email is not the person's work email (Keycloak, SCIM,
  Relution), or several users with that username or email, stop the job
  with nothing changed. The same goes for a person without a work email: a
  user with an email is not taken as theirs. Add the work email, or correct
  the username. A Google address that is an alias of another user
  is not the person's account (creating it stops the job). The job then
  changes exactly the account whose owner it checked.
- *Disable account*: remove the managed groups (unless the adapter keeps
  them, e.g. Relution) and disable the account. No account found counts as
  done.

The operations are idempotent, so a job can safely run again.

**Failures.** A read (GET) that a rate limit, a 502, 503 or 504, or a
refused connection stops is tried twice more at once, after the pause the
connected app asks for (up to 30 seconds in all) or 1 and 4 seconds;
changes are never sent twice. Timeouts, rate limits and server errors that remain retry the job
after 1, 2, 4, 8 and 16 minutes; after the sixth attempt, or at once for any
other error, the job fails and a failure task asks a person to fix the cause
and press Retry, or to make the change by hand and complete the task. Error
messages never contain credentials or provider responses.

**A stopped worker.** A job whose worker stopped mid-run (a deploy, a crash,
a lost database) runs again once its lease (`JOB_LEASE_SECONDS`) runs out,
or is cancelled if its workflow was cancelled or replaced meanwhile. A worker
that was only slow and still makes the change after that cancel ends the job
as done, and the job's history says the cancel came too late.
If the app had already created the account, the sign-in details that run
arranged are lost: when the next run finds an account the app does not know
as the person's, at an app that hands out sign-in details (Google Workspace,
Keycloak), a task asks a person to check that the person can sign in.

Groups never hold up onboarding or offboarding. When a group step fails, the
account is still created, reactivated or disabled, and a new account's
password is still sent. Passing errors run the job again for the groups; the
account change is audited before that. Once retries run out, or
at once for any other error, the job succeeds and a failure task names the
groups to fix by hand. A later workflow that plans a job at the same
connection cancels that task, because that job does the groups again. A job
cancelled while it ran is not run again for its groups: it succeeds, and a
failure task names the groups unless its workflow was cancelled or replaced
too. A cancel while a job waits to run again for its groups comes too late
for its account step as well: the job ends as done, its history says so,
and the groups stay as they are.

**Manual tasks.** A connection in manual mode, a read-only or turned-off
connection, and apps without write support (Slack, Notion, other apps) get a
task with step-by-step instructions instead of an API call. Completing the
task records the change; cancelling it drops the change. Offboarding never
skips an app silently.

**Removal limit.** Automatic removals (offboarding started by the schedule)
count per connection over 24 hours. Beyond the limit in Admin › Settings, a
removal waits as "Waiting for approval" until an admin approves or rejects
it. Removals an approver starts are never held.

**Sign-in details.** For a new account with an initial password (Google
Workspace or Keycloak), the worker saves a handover task with the account.
It keeps the password only in memory. After the commit it emails the
password to the person's personal address. On success it records the
handover in the audit log and clears the temporary task if still open.
If the worker stops before it can confirm delivery, the open task asks an
approver to check whether the person can sign in. If delivery fails, the
worker updates the task and sends a task notification. An ordinary retry or a
new workflow leaves the task open. If a retry recreates a deleted account
with a new password, a fresh task replaces the open one. A late confirmation
for the old password cannot clear it. Keycloak can also send its own setup email.
A task asks a person to help if that fails.

## Identity requests

Other apps ask for people through the API for identity requests
([api.md](api.md)), with an API key from Admin › API keys. A request is
stored, not a person: nothing reaches people, policy or connected apps
until an approver decides. Admin › Settings chooses the person types other
apps may request; other types are refused, and with none chosen every
request is. A reference (`externalId`) makes a resent request return the
one stored first; IAM keeps a fingerprint of the details, so the same
reference with other details is refused (409) rather than answered with
the first request. The inbox points out other open or approved requests that
may be for the same person.

An approver adds the person from the request (the person form, prefilled;
saving adds the person and approves the request in one transaction), links
a person already here, or rejects it with a reason. The sending app may
cancel a request while it is open. The sending app reads the outcome and,
once approved, the person's status and work email. Read-only mode stores
requests as usual and sends no notification email.

## Read-only mode

With `READ_ONLY=1` ([configuration.md](configuration.md)) the app can be
tried with real connected apps and real people without changing anything
in those apps:

- **Adapters can only read.** `Connection.build_adapter` hands out a
  wrapper that lets through only reads (tests, listings, finding an account
  and its groups) and refuses everything else, including operations added
  later, before it reaches the app.
- **No email** leaves the app: no initial passwords, no task notifications.
- **Jobs are rehearsed.** The worker finds the account and its groups as
  the job would, checks that the account is the person's, and records what
  it would change (create, reactivate, disable or delete the account; what
  else the app changes there, such as the name or the sessions; the groups
  to add and remove). The adapter decides that once, from reads alone, in
  its plan (`plan_ensure`, `plan_disable`, `plan_groups` in
  `apps/server/src/adapters/base.ts`); a real job follows the same plan, so the
  rehearsal says what the job will do. Where the job would fail (a locked
  Relution user, a Google super admin, a HubSpot user to reactivate), the
  rehearsal fails with the same message, and names the groups a disable
  would remove before it stops. At connections without automation
  it records the steps a person would get, without a task. The job ends as
  "Checked only (read-only mode)". A read that fails is a failed job, as
  always.
- **Workflows complete** once their jobs are rehearsed, so people become
  active or offboarded in this app. The schedule, imports and account
  comparisons run as usual.

Turning the mode off replays nothing: an access update applies a person's
access for real. Jobs still queued then run for real, and so do held or
failed jobs that someone approves or retries. Every page after sign-in shows
a banner while the mode is on, and the detailed `/-/readyz` answer reports
it.

## Reads from connections

None of these change anything in a connected app.

- **Group import** reads the app's groups (roles, channels, teams) into the
  catalog that profiles and teams choose from. Groups the app no longer lists
  stay, marked missing, so the policy shows what broke. The app neither adds
  nor removes memberships of a missing group until an import lists it again:
  an answer that only seems empty must not strip people of their groups.
  With the connection's Teams setting (Keycloak), the import also makes a
  team of each group directly below that path, renames the team when its
  group is renamed, and links a team made by hand with the same name. It
  never deletes a team; these are this app's own records, so this happens in
  read-only mode too.
- **Account comparison** reads all accounts, links unlinked accounts to people
  by work email or username (only on a unique match, and never by username to
  an account whose email is not the person's work email, also when the person
  has none), marks accounts it no longer sees as missing, and reports drift:
  people who should have an account but have none, and active accounts the person's access does not
  grant (including planned people, e.g. after a cancelled onboarding,
  offboarded people and archived people). Fixing drift is an access update or offboarding an
  approver starts. A scheduled comparison whose listing lacks at least 10,
  and more than half, of the accounts it saw before fails and records
  nothing: such an answer is more likely broken than true. "Compare
  accounts now" records it. A listing dates from the start of the fetch.
  A newer observation by a job, a manual task or another comparison wins,
  even when the older listing omits the account. Drift checks load the
  profiles granting an account once per connection.
- **People import** (Personio) creates planned people and updates names,
  type, department, manager and dates. It does not put anyone in a team: the
  person page offers an approver the team named like the department. It fills
  in a missing work email, never changes one, and reports an email that differs
  or that another person has. A manager who is archived is left out. It never
  offboards anyone by itself (the end date does that through the schedule) and
  reports people the HR system no longer lists.

The worker runs comparisons and imports on each connection's interval. One
read runs at a time, whoever starts it: the worker, a button or a command
(`readConnection` and `runDueSync` in `apps/server/src/engine/sync.ts` hold
the same PostgreSQL advisory lock). A button or command waits up to 5 seconds
for another read or a connection check to end, then asks to try again. A
read still listed as running while none runs was cut short, so the worker
closes it as failed.

## Schedule

Once a minute the worker:

1. starts onboarding for planned people with an access profile whose start
   date is within the lead time (Admin › Settings), unless an approver
   cancelled their last onboarding;
2. starts offboarding for people whose end date has passed (planned people
   only when they have an account or an app user);
3. completes open workflows whose jobs are all done;
4. after the queued jobs, runs the most overdue people import or account
   comparison, then one due connection check. A check records the result on
   the connection and adds an audit event when the status changes. If the
   worker stops during a check, that connection waits 15 minutes before its
   next check. An import or comparison that failed or was interrupted comes
   again after 15 minutes, then 30, 60 and so on, never later than its interval.

Both automatic starts can be turned off in Admin › Settings. The worker
checks the switch again after locking each person, just before starting a
workflow. With several workers, one at a time runs the schedule (a lock of
its own), one worker can run jobs while another reads, and a job's result
counts only from the worker that holds its current claim.

The worker writes a heartbeat each round, after each job, and during a long
read while it gets answers, which the dashboard and `/-/readyz` check. A watchdog ends a worker that made
no progress for `WORKER_STALL_SECONDS` (every answer from a connected app
counts), for example one stuck on a database connection whose server went
away. It logs that it stops, and the container's restart policy starts a
fresh worker.

## Restarts

During a restart the worker finishes the current job. If it is interrupted,
its lease expires and the next attempt checks the connected app again.
The web process stops accepting connections and finishes active requests.
It then waits up to 30 seconds for background work, including notifications
for identity requests. If time runs out it logs the number still pending.
The Compose file allows 40 seconds in total for web and two minutes for
the worker.

## Audit log

Every change by a person or the worker writes an audit event: who, what, and
for whom. Connection changes record which settings changed, never their
values.

## Adapters

Each connected app is an adapter in `apps/server/src/adapters/`. Adapters get their
configuration as a dict, never touch the database, and return plain data;
the engine (`apps/server/src/engine/jobs.ts`, `sync.ts`) records the results. See
"Writing a new adapter" in [connections.md](connections.md).
