# Passkeys with bundled ZITADEL

ZITADEL is the default and only bundled login for new installations. It verifies
passkeys and issues OpenID Connect tokens. IAM approves each numeric
subject for specific apps. The apps still enforce their own staff roles.
Existing installations keep their current issuer and sign-in method.

**Release status.** Use isolated validation systems until the selected
apps have compatible releases and the [physical passkey tests and independent
human review](bundled-validation.md) pass. Ordinary upgrades keep the
current provider. Never edit a populated installation to change issuer.

## Choose a starting point

- For a new installation, [prepare IAM](#prepare-a-fresh-installation),
  [enroll the first administrator](#first-enrollment) and
  [connect Hub and CRM](#connect-hub-and-crm). IAM also works alone.
- For existing accounts, work only on isolated restores. Start with
  [external IAM](bundled-migration.md) or the limited native IAM case
  below. If IAM is new, install it first. Then transfer
  [Hub](https://github.com/meldgrove/hub/blob/main/docs/identity-and-access.md#transfer-a-keycloak-hub)
  and [CRM](https://github.com/meldgrove/crm/blob/main/docs/staff-identity.md#transfer-an-external-crm)
  independently, using the same verified subject for each person.
  Check the source restrictions in each guide before freezing writes.
  Leave unsupported installations on the current provider.

## Transfer native IAM and Keycloak Hub

This separate command works on **isolated copies only**. It supports a
native IAM with one active, independent local superadmin, a registered
passkey, no pending enrollment and no other identities or native clients.
Managed people and connections can remain. This example uses a pinned
Keycloak directory in Hub. A normal upgrade and the fresh installer below
never transfer accounts.

1. Rehearse privately with disposable origins, passkeys and data. For
   cutover, pause updates, freeze both originals and stop writers before
   taking final backups. Preserve the source images, configurations,
   files, keys and databases for rollback. Use a matching trusted checkout
   and Docker host as below. Keep staged routes private and block outgoing
   integrations. Allow the required DNS, TLS and callback traffic.
2. Use the settings example below. Keep `iam` and `hub` at their original
   origins. Include `crm` only if connecting it too. Choose a new permanent
   HTTPS issuer on a separate hostname unless following the
   [native hostname procedure](#keep-the-native-login-hostname).
   Set `admin` to the verified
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

3. Review the original administrator ID, display name, exact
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

### Keep the native login hostname

For a standalone native IAM only, set `issuer` to the exact current HTTPS
origin and add `"retainNativeIssuer": true` to the **transfer** settings.
Omit this field for a new hostname. The review checksum covers the choice.
An external provider cannot use this option. All app origins must still
have separate hostnames.

- Check the single native administrator and absence of registered clients
  as above. The existing native subject must be a version 4 UUID and
  the client ID must be nonnumeric. ZITADEL issues numeric IDs for both.
  Wait for pending logout deliveries to finish. An earlier inactive staff
  revision on the same host blocks retention. Verify independently that
  no other services trust the old provider.
- Rehearse on an isolated network with disposable devices, separate DNS
  and no access to the live service. Test rollback. For cutover, drain
  traffic and stop the native login process before the final dump. Keep
  it stopped. Route the entire login host to the new loopback login port
  only after the checksum-approved transfer. Never split the paths across
  providers. Refresh discovery and signing key caches. Check the exact
  issuer, new authorization endpoint and retirement of the old endpoints.
- The hostname stays the same. The signing keys, clients, subjects,
  sessions and passkeys change. Enroll fresh passkeys on the same domain.
  Old credentials can still appear in a device picker. Test a new key and
  denial of old sessions before opening traffic. Keep rollback credentials
  secure until acceptance. For rollback isolate the entire new installation
  before restoring the original routes, trust settings and frozen data.

## Prepare a fresh installation

Use a trusted, clean checkout matching the IAM image, with no local
`.env`. Keep it at the same path. Use a regular operator account with
a private home, access to the local Docker Engine, Docker Compose and
Python 3.10 or later. Treat Docker access like root access. Use a
separate private parent directory for state. The installer creates its
own project and volumes. Never reuse a previous state directory.

Configure DNS for distinct permanent HTTPS names on port 443
for IAM, the issuer and each selected app
**before installing**. ZITADEL checks callback addresses during client
registration. If an app name does not resolve to an allowed public
address, setup can stop before it publishes either listener. The issuer
name binds the passkeys. All apps must reach IAM and the issuer with
trusted certificates. Allow ZITADEL to reach each app's public
`/api/auth/backchannel-logout` over HTTPS. Keep its outbound address
restrictions in place. Maintain accurate clocks on all hosts.

For guided setup run the following command from the matching release.
Run `./meldgrove install iam` without sudo to use `$HOME/.meldgrove-iam`.
To choose a different state directory, use the example below. Put an optional
`--version VERSION` last. Versioned root automation retains external OIDC.
Enter the permanent sign-in domain and IAM domain, then enter `hub crm`
for both apps, individual app names separated by spaces or a blank line
for IAM alone. Confirm the issuer independently. No other app domains
are needed.

```sh
./meldgrove install iam --bundled /srv/iam/state
```

For file-based setup, create a private JSON file such as
`/srv/iam/settings.json`. Replace every example value. Set `version` to
the exact compatible IAM container tag. It has no default.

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
    "crm": "https://crm.example.invalid"
  }
}
```

```sh
./meldgrove bundled iam install /srv/iam/state /srv/iam/settings.json
```

For a fresh installation, enter the first administrator's display name
when prompted or add `"adminName": "Ada Lovelace"` to the settings file.
If omitted, IAM and ZITADEL both use `Administrator`. Omit `adminName` for
transfers. IAM takes the name from the reviewed administrator account.

Both paths require `iam`. Any subset of `hub`, `crm`, `event`, `helpdesk`
and `backup` can join. The installer creates two databases, registers
the selected clients, disables the bootstrap human and revokes the
setup token before publishing the listeners. If setup fails, isolate that project. Keep its state private,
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
Return to IAM. In **Username**, enter the administrator's IAM email
address, then use the passkey. The enrollment page shows the exact
username. You do not need access to the mailbox. IAM and connected
apps still use the issuer and numeric subject for access decisions.

On a private device, select **Remember this account on this browser** on
IAM's sign-in page before signing in. Enter your username and use your
passkey. After signing out or restarting the browser, choose **Continue
as** and use your passkey again. IAM also supplies the username when it
asks you to verify the same account for a sensitive change.

Anyone using that browser profile can see the username for 30 days.
**Use another account** leaves the saved choice in place. **Forget this
account** clears it. Clearing IAM's cookies also clears the choice.
ZITADEL may still suggest accounts during the current browser session.
You can also remember or forget your account while signed in under
**Account and security**. Saving an account replaces the previous choice.

IAM stores one signed account ID in a separate HTTP-only cookie after
a successful sign-in. It looks up the current username and sends it to
ZITADEL as the OpenID Connect `login_hint` when you choose the account.
The cookie grants no access and does not extend any session. Sign-ins
started directly in connected apps keep their own behavior.

## Switch existing generated usernames to email

New bundled accounts use their IAM email address as the username.
Existing accounts keep their `member-…` name until the operator changes it.
This only changes the username. It does not enable email sign-in, password
resets or account linking by email.

After upgrading the bundle, notify users and pause traffic during a
maintenance window. Leave PostgreSQL and ZITADEL running. From the
release checkout, run the following command as the installation owner.

```sh
python3 -B bundled/install.py email-logins /srv/iam/state
```

The command changes generated names on active linked accounts. It skips
the offline reserve and accounts with a pending withdrawal, recovery or
unexpired enrollment code. Run it again after those operations finish.
If the provider identity differs or a username is taken, the command
stops. Investigate the conflict and rerun it. Completed changes are kept.

The old username stops working and users must sign in again. Enter the
IAM email address and use the same passkey, even if a device still shows
the old label. Verify the same numeric subject and app access before
reopening traffic.

## Verify your email address

Open **My settings** in the user menu. If you only use connected apps,
choose **My access** on IAM's sign-in page. **Account and security** shows
the address and its verification status. If your username differs from
your email address, it also shows the username to use at sign-in.

1. Check the address. If it is wrong, contact an administrator.
2. Choose **Send verification code**. Verify your passkey if prompted.
3. Enter the latest code from your inbox and choose **Verify email**.
   If you reopened the page, choose **I already have a code**. Use
   **Resend code** if needed.

Verification is optional. It confirms the address in ZITADEL. An email
code cannot sign you in, recover a passkey or grant access to an app.
IAM sends codes through its first enabled **Email (SMTP)** connection.
A superadmin can set this up under **Administration → Connections**.
Verification is unavailable in read-only mode.

## Sign out

Use **Sign out** in IAM or **My access**. Closing a tab leaves sessions
active. **Verify my passkey** can create another ZITADEL session for the
same account while other apps still use the earlier one. IAM keeps the
signed logout hints encrypted for that browser and account. A separate
cookie can complete sign-out after IAM access expires. It grants no
access or approval rights.
On sign-out IAM ends local access first, then sends each hint directly
to the bundled provider. Other browsers keep their own sessions.

If sign-out fails, choose **Retry sign-out** in the same browser and
wait for the sign-in page before leaving a shared device. IAM cannot
reconstruct earlier hints discarded by older releases.

## Add a spare passkey

You can register up to ten passkeys for the same account. Each one can
sign in independently. Use a different device, passkey manager or security
key for each spare.

1. In IAM, open **My settings**. If you only use connected apps, choose
   **My access** on the IAM sign-in page. You do not need IAM staff access.
2. Choose **Add a passkey**. If asked, verify an existing passkey and
   choose **Add a passkey** again.
3. Stay signed in. Open the displayed enrollment address on the device
   where you want to save the spare. Enter the private one-time code
   within five minutes, optionally name the key and choose **Create passkey**. Anyone with the
   code could register a key for your account. Never share it.
4. Test the new key in a separate browser session. Repeat for each spare.
   A new code invalidates any unfinished setup. Signing out of the
   session that issued the code also cancels it.

## Rename or remove a passkey

In **My settings** or **My access**, open **Passkeys**. Each registration
has a short identifier. New registrations also show the date and time.
Copies synced by a passkey manager count as one registration.

- Choose **Rename** and save a name you recognize, such as “Work laptop”.
  This changes the name in IAM only. Verify your sign-in again if prompted.
- Choose **Remove**, then **Verify and remove**. Use a different passkey
  on the same account. Removing a key prevents future sign-ins with all
  copies of that key. Copies remain on your devices. For a lost device,
  use recovery to end existing sessions.

IAM always keeps at least one key. Keys registered before this upgrade
can still sign in, be renamed and be removed, but cannot confirm a removal.
If **Remove** is missing, [add a spare](#add-a-spare-passkey) first. If you
already have ten keys and none can confirm removal, ask an administrator
for recovery. Avoid guessing which key to delete if you cannot identify it.

If you lose a device, [recover the account](#withdraw-or-recover-access).
Recovery replaces **all** previous passkeys. Add spares again after
the replacement is confirmed. The [emergency reserve](bundled-custody.md)
keeps its single offline key.

## Add staff and approve apps

1. Under **Administration → Users and roles**, save a new active local
   user. Check the display name before enrollment. IAM copies it to
   ZITADEL when it creates the account. Later edits in IAM do not
   update existing ZITADEL profiles. Choose **Verify my passkey** as needed.
   The approving superadmin needs a fresh IAM session and a verified
   passkey assertion, each less than five minutes old.
2. Choose **Issue first enrollment code**. Verify the person's identity
   independently and give them the code privately. Tell them to enter
   their IAM email address in **Username** when signing in.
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
5. To switch an app to [access groups](access.md), first review the migration
   under **Applications**. For individual approvals, in **App approvals**, set any required groups and choose **Approve**.
   An empty group list is still approval. **Withdraw** removes it.
   Replacing a grant invalidates sessions bound to its old revision.

## Connect Hub and CRM

For each selected app the installer writes `state/clients/<app>.env`.
Transfer only the matching file to that app's operator. Use its settings
for all processes. Keep independent database and encryption secrets.
Never copy IAM's state directory or share a client secret or status
token between apps.

On fresh systems, the guided installer imports these files. In the
matching checkout on each app host, use only its own command. Keep
the handoff file at mode 0600. Confirm the app, IAM and sign-in domains
against independent records. Choose separate free ports on shared hosts.

```sh
sudo ./meldgrove install hub --bundled /private/hub.env
sudo ./meldgrove install crm --bundled /private/crm.env
```

Configure HTTPS. In IAM, approve each app for the verified first
superadmin. Confirm protected recovery. Attempt Hub sign-in once to
record the subject without a role. Leave CRM empty. In each app's
checkout, run its command, enter the verified numeric subject and check
the issuer and destination before confirming the application domain.
Sign in again and verify the role.

```sh
sudo ./meldgrove first-admin hub
sudo ./meldgrove first-admin crm
```

- Hub uses the local directory and PKCE. Approve the exact subject in
  IAM, sign in once and review the local role in Hub.
- CRM and Helpdesk use their native staff mapping. Configure the
  expected group names in each app. Guided CRM uses `crm-viewers`,
  `crm-staff` and `crm-managers` for viewer, member and manager.
  Helpdesk uses its OIDC directory.
- Event accepts explicit staff subjects and optional organizer groups.
- Backup requires its own reviewed staff mapping for administrator
  access. Backup agents have separate credentials.

Use the generated issuer and client IDs. Never match by email or
change the issuer of a populated database. The apps check signed
logout notifications and recheck access independently. Allow at most
15 minutes for cached access to expire after withdrawal. Browser
sessions are capped at 12 hours from authentication. Machine
credentials have a separate lifecycle.

### Connect another app later

For a previously omitted app, prepare DNS and TLS first. From the
original IAM checkout, register the permanent domain once in a private
terminal. Check the IAM address and app, verify ownership independently
and type the exact app domain. A mismatch leaves the state unchanged.

```sh
./meldgrove bundled iam add /srv/iam/state crm https://crm.example.invalid
```

Setup reserves an empty project per omitted app. Only the offline setup
command can use its dedicated registration credential. It can manage
applications in that project. No redirect is reserved. The command
retires the credential before granting access to the new client and
writes its private handoff file. Adding Hub restarts IAM web for the
switcher. Complete the app setup above and take a new backup.

An interruption leaves registration pending. This pauses maintenance.
Repeat the **same command** with the original address. Enter the domain
to finish, or type `cancel` to abandon a mistake. Cancellation requires
a successful check that the reserved project is empty, with no saved
credentials, handoff or IAM client. It keeps the reservation available
for a new command. If the check fails, restore service connectivity
and retry. Once a client exists, only completion at the confirmed address
is supported. Never remove the marker or change the address by hand.
Earlier installations without reserved projects cannot add apps this way.

## Withdraw or recover access

Disable the IAM user and save. This stops IAM access, clears approvals
for the connected apps and queues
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

When the state directory sits on a separate disk, arrange for the host
to unlock and mount it before Docker starts. Check that the expected
filesystem is present. Keep any temporary traffic restrictions in effect
across a reboot. Test both a normal boot and a missing disk on an
isolated copy.

The bundled Compose file requires existing bind sources. If storage is
unavailable, restore the original mount before retrying. Never create
placeholder credentials. Existing containers keep their previous mount
settings until recreated from the matching Compose files during a
reviewed upgrade. An image update alone cannot change those settings.

```sh
./meldgrove bundled iam start /srv/iam/state
./meldgrove bundled iam rotate /srv/iam/state
```

Use `start` to resume the same installation. Set up [scheduled encrypted
backups, rotation and compatible signed patch updates](bundled-operations.md).
For manual operation schedule `rotate` during a maintenance window
**before** the service and unused registration tokens expire after 90 days.
Monitor the reported expiry and verify sign-in after rotation.
Rotation temporarily stops sign-in services. If interrupted, rerun
`rotate` before restarting or taking a snapshot. It reconciles the
interrupted token with the saved credential and rotates the full set.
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
  restore with the [witness on a separate host](bundled-restore.md#prepare-the-witness).
- Verify the selected apps with the intended DNS, proxy, certificates and
  release images. Check browser, personal API and AI access after
  withdrawal with logout delivery interrupted.
- Obtain an independent human security review of enrollment, approval,
  provider permissions, session handling, updates and restore. Resolve
  the findings before rollout. The [automated tests](development.md#bundled-sign-in)
  use virtual authenticators and synthetic accounts.
