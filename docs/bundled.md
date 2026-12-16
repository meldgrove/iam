# Passkeys with bundled ZITADEL

This path is opt-in. ZITADEL verifies
passkeys and issues OpenID Connect tokens. IAM approves each numeric
subject for specific apps. The apps still enforce their own staff roles.
Existing installations keep their current issuer and sign-in method.

**Release status.** Use isolated validation systems until compatible
releases of all six apps are available, physical authenticators have
passed the checks below and an independent human security review has
cleared the integration. The regular guided installer still uses an
external provider. Never switch modes by editing a running installation.

## Transfer native IAM and Keycloak Hub

This separate command works on **isolated copies only**. It supports a
native IAM with one active, independent local superadmin, a registered
passkey, no pending enrollment and no other identities or native clients.
Managed people and connections can remain. Hub must have a pinned
Keycloak directory. A normal upgrade and the fresh installer below
never transfer accounts.

1. Rehearse privately with disposable origins, passkeys and data. For
   cutover, pause updates, freeze both originals and stop writers before
   taking final backups. Preserve the source images, configurations,
   files, keys and databases for rollback. Use a matching trusted checkout
   and Docker host as below. Keep staged routes private and block outgoing
   integrations. Allow the required DNS, TLS and callback traffic.
2. Use the settings example below with **only** `iam` and `hub` in
   `origins`. Keep both app origins at cutover. Choose a new permanent
   HTTPS issuer on a separate hostname. Set `admin` to the verified
   current administrator's address. Add a top-level
   `"backupAdmin": "backup@example.invalid"` for a separate account.
   Use unoccupied loopback ports. Use a trusted full IAM `pg_dump -Fc`
   archive without cluster roles and a file containing only the original
   `ENCRYPTION_KEY` value. A database restore can execute SQL as owner.
   Keep all three files private (0600) outside Git under a private parent
   directory. Use a private terminal.

   ```sh
   umask 077
   python3 bundled/transfer.py /srv/iam/review /srv/iam/settings.json /srv/iam/iam.dump /srv/iam/fernet
   ```

3. Review the original administrator ID, exact
   subject, issuer, revision, role, connection count, dump digest and
   destinations against independent records. Email alone cannot verify
   ownership. The first command restores and migrates a copy, checks
   decryption and stops its database. It starts no provider. Use the
   returned checksum only after approval.

   ```sh
   python3 bundled/transfer.py /srv/iam/state /srv/iam/settings.json /srv/iam/iam.dump /srv/iam/fernet --apply CHECKSUM
   ```

   Apply repeats the checks with
   the same inputs in a second new project. It retains the original IAM
   ID and audit history. It replaces the sign-in link, retires old
   credentials, sessions and switcher pairings on the copy, and stages
   the backup without a subject or access. Keep failed and review
   projects isolated, including their private `.bootstrap` files and
   volumes. Retire only those projects after verifying their names.
   Never reuse state or start an interrupted installation.
4. Apply starts the bundled services and web with `READ_ONLY=1`. Leave
   the worker stopped. This flag still permits local writes. Follow
   [first enrollment](#first-enrollment) with the original administrator.
   Enroll the staged backup with a separately held passkey and explicitly
   approve IAM as superadmin. Test both. Verify each other person
   individually. Approve only Hub for Hub-only users. Never assign
   access by address or group inference.
5. Use only `state/clients/hub.env` for the
   [Hub transfer](https://github.com/meldgrove/hub/blob/main/docs/identity-and-access.md#transfer-a-keycloak-hub).
   Check both superadmins, app IDs, roles, membership, held jobs,
   history and denied access. The regular `start` command starts the
   worker too. Use it only after checking job safety and approving
   cutover. Keep the originals stopped and update backup targets.

Before opening traffic, rollback means isolating the new systems,
reconciling any withdrawals, expiring stale sessions and restoring the
original settings, routes and databases together. After writes resume,
freeze and reconcile both sides before recovery. Never point an old
issuer at the transferred database. A new transfer needs fresh reviews
and passkeys.

## Prepare a fresh installation

Use a trusted, clean checkout matching the IAM image, with no local
`.env`. Keep it at the same path. Use a regular operator account with
a private home, access to the local Docker Engine, Docker Compose and
Python 3.10 or later. Treat Docker access like root access. Use a
separate private parent directory for state. The installer creates its
own project and volumes. Never reuse a previous state directory.

Configure DNS for seven distinct permanent HTTPS names on port 443
**before installing**. ZITADEL checks callback addresses during client
registration. If an app name does not resolve to an allowed public
address, setup can stop before it publishes either listener. The issuer
name binds the passkeys. All apps must reach IAM and the issuer with
trusted certificates. Allow ZITADEL to reach each app's public
`/api/auth/backchannel-logout` over HTTPS. Keep its outbound address
restrictions in place. Maintain accurate clocks on all hosts.

Create a private JSON file such as `/srv/iam/settings.json`. Replace
every example value and set `version` to the exact compatible IAM
container tag. It has no default.

```json
{
  "version": "REPLACE_WITH_EXACT_IAM_TAG",
  "admin": "admin@example.invalid",
  "webPort": 8000,
  "loginPort": 8001,
  "issuer": "https://login.example.invalid",
  "origins": {
    "iam": "https://iam.example.invalid",
    "hub": "https://hub.example.invalid",
    "crm": "https://crm.example.invalid",
    "event": "https://event.example.invalid",
    "helpdesk": "https://helpdesk.example.invalid",
    "backup": "https://backup.example.invalid"
  }
}
```

```sh
./meldgrove bundled iam install /srv/iam/state /srv/iam/settings.json
```

The installer creates two databases, registers six clients, disables
the bootstrap human and revokes the setup token before publishing the
listeners. If setup fails, isolate that project. Keep its state private,
including any remaining bootstrap credentials. Do not start a partial
installation manually.

## First enrollment

Terminate TLS on the host. Route IAM to the loopback web port and the
issuer to the loopback login port. Preserve the expected host, set the
forwarded protocol to HTTPS and discard client-supplied forwarding
headers. Overwrite `X-Real-IP` with the connecting client's address
for enrollment rate limits. Expose only those two listeners. Never route around the
issuer proxy to Login V2, the console or the provider API. Disable
caching and request logging of query strings, cookies, authorization
headers and bodies. Use a private terminal for the first enrollment.

```sh
./meldgrove bundled iam first /srv/iam/state
```

Open `https://login.example.invalid/enroll` on the administrator's
device and enter the code. It works once for five minutes. After a
dismissed passkey prompt, choose **Try again** on the same page before
that deadline. Closing or reloading the page loses the ticket. Repeating
`first` replaces an outstanding code and stops working after enrollment.
Sign in separately at IAM with the printed sign-in name and passkey.
Keep the numeric subject for app role assignments. No password,
mailbox or provider console is needed.

## Add staff and approve apps

1. Under **Administration → Users and roles**, save a new active local
   user, reopen the record and choose **Verify my passkey** as needed.
   The approving superadmin needs a fresh IAM session and a verified
   passkey assertion, each less than five minutes old.
2. Choose **Issue first enrollment code**. Verify the person's identity
   independently and give them their sign-in name and code privately.
   Use the same enrollment page as above. Never put a code in a URL,
   issue, screenshot or log. A new code invalidates an unfinished
   enrollment. Enrollment alone grants no session. If the first account
   link fails after provisioning, wait five minutes before retrying with
   the same user and email. IAM reuses the saved provider identity.
   Changing the email while a link is pending blocks enrollment.
   Verify the original address independently before restoring it. If
   it was wrong, keep the account disabled and investigate the mismatch.
3. IAM access is off by default except for the first administrator.
   The saved role alone grants no IAM access. Even a viewer can read
   people, identity requests and workflows. For IAM staff only, check
   the role and choose **Approve IAM as** for that role. **Withdraw IAM
   access** ends their IAM sessions and leaves the other apps unchanged.
   Changing an approved user's role keeps that approval, ends the
   current IAM sessions and applies the new role at the next sign-in.
4. Enroll and approve a second independent superadmin before onboarding staff.
   Prepare [emergency custody](bundled-custody.md) and a separate
   [restore witness](bundled-restore.md).
5. In **App approvals**, set any required groups and choose **Approve**.
   An empty group list is still approval. **Withdraw** removes it.
   Replacing a grant invalidates sessions bound to its old revision.

The fresh installer generates a private `state/clients/<app>.env` for each
of Hub, CRM, Event, Helpdesk and Backup. Transfer only the matching
file to that app's operator. Merge those settings into the fresh app's
own configuration for all processes. Keep independent database and
encryption secrets. Never copy IAM's state directory or share a client
secret or status token between apps. Start each compatible app and
complete its own staff setup.

- Hub uses the local directory and PKCE. Approve the exact subject in
  IAM, sign in once and review the local role in Hub.
- CRM and Helpdesk use their native staff mapping. Configure the
  expected group names in each app. Helpdesk uses its OIDC directory.
- Event accepts explicit staff subjects and optional organizer groups.
- Backup requires its own reviewed staff mapping for administrator
  access. Backup agents have separate credentials.

Use the generated issuer and client IDs. Never match by email or
change the issuer of a populated database. The apps check signed
logout notifications and recheck access independently. Allow at most
15 minutes for cached access to expire after withdrawal. Browser
sessions are capped at 12 hours from authentication. Machine
credentials have a separate lifecycle.

## Withdraw or recover access

Disable the IAM user and save. This stops IAM access, clears approvals
for the other five apps and queues
provider deactivation and session removal. Monitor pending withdrawals.
A disconnected provider can delay completion. Keep the account
disabled until the queue drains.

For a lost passkey, a **different** superadmin verifies the person,
uses **Verify my passkey**, then **Replace lost passkeys**. Send the
new code privately. After enrollment, choose **Confirm replacement**.
IAM verifies the new key before reactivation. This restores IAM access
only if it was previously approved, with the saved role. Review that
role before confirming. To keep IAM records private after recovery,
choose **Withdraw IAM access** while the user is still disabled. New
approvals require an active account. Approve the other apps separately. If interrupted, try confirmation first. If enrollment did not
complete, use a fresh passkey sign-in before retrying recovery. Stop
on an unexpected key or subject and investigate without editing the
database. Never substitute an email match or a password reset.

If the person leaves or abandons enrollment, choose **Cancel recovery**.
It invalidates the outstanding code, queues deactivation and session
removal again and keeps the IAM account disabled. Wait until withdrawal
finishes before taking a snapshot. A later replacement needs a new
passkey sign-in by the approving superadmin.

## Operate the installation

```sh
./meldgrove bundled iam start /srv/iam/state
./meldgrove bundled iam rotate /srv/iam/state
```

Use `start` to resume the same installation. Schedule `rotate` during
a maintenance window **before** the five service tokens expire after
90 days. Monitor the reported expiry and verify sign-in after rotation.
Rotation temporarily stops sign-in services. If interrupted, rerun
`rotate` before restarting or taking a snapshot. It reconciles the
interrupted token with the saved credential and rotates all five again.
The installer records the new expiry only after success. Investigate
any unexpected extra tokens before continuing. Never delete the pending
marker or change a token file manually. Rotation leaves client secrets,
status tokens and the master key unchanged. Keep those under separate
operator control. Alert on unhealthy services, failed logins, pending
withdrawals, repeated status errors and credential expiry.

Keep the state directory private and backed up with encryption. Follow
the [cold restore procedure](bundled-restore.md) before maintenance.
It covers IAM and ZITADEL together. Coordinate the connected apps'
backups and recovery separately. A stale copy can reintroduce revoked
access. Never restart from unverified or mixed snapshots.

The host, Docker operators, database owners, IAM and provider services
remain trusted. The web and worker use a separate database role. Login
V2 can manage sessions. The recovery service can change credentials
in the members organization. The withdrawal service's provider role
also permits reactivation. Keep the internal networks, sockets,
volumes and provider management interface private.

## Before organizational use

- Repeat first enrollment, sign-in, recovery on another device and
  rejection of the old key with real platform and roaming passkeys.
  Check cancellation and user verification in supported browsers.
- Have two separate custodians rehearse emergency recovery. Verify
  expiry, refusal of duplicate signatures and closure. Rehearse a
  restore against an independently administered witness.
- Verify all six apps with the intended DNS, proxy, certificates and
  release images. Check browser, personal API and AI access after
  withdrawal with logout delivery interrupted.
- Obtain an independent human security review of enrollment, approval,
  provider permissions, session handling, updates and restore. Resolve
  the findings before rollout. The [automated tests](development.md#bundled-sign-in)
  use virtual authenticators and synthetic accounts.
