# Scheduled maintenance for bundled sign-in

Use this opt-in job for a running [IAM bundle](bundled.md). It takes a
**planned sign-in outage**. Hub and CRM keep their own update and backup
jobs. Never point a second updater or a database-only backup agent at the
identity installation.

## Prepare

- Use the installation account, the original private paths and trusted
  release checkout. Set up and rehearse the [SSH witness](bundled-restore.md).
  The [Backup server](bundled-restore.md#on-the-backup-server) can host
  it on separate storage, including under the same administrator.
  The job needs both databases and every sign-in service, including the
  IAM worker, online. Keep it disabled during a migration.
- Reserve a maintenance window. Drain public traffic, APIs, integrations
  and outside writers at the proxy or scheduler. Keep them blocked until
  the job succeeds. The script stops Compose writers. It cannot stop
  independent processes or configure the proxy. Use a short window and
  alert on failures, an absent archive or approaching credential expiry.
- Keep the state directory and its parent on encrypted storage, owned by
  the installation account with mode 0700. Allow space beside the state
  for both database dumps. Use a separate private, durable directory
  for ciphertext, outside the checkout and state. Use absolute paths.
- On a separate offline computer, create a dedicated RSA encryption
  certificate with OpenSSL 3. Protect the private key with a passphrase.

  ```sh
  umask 077
  openssl req -new -x509 -newkey rsa:3072 -days 730 -subj /CN=identity-archives \
    -keyout offline.key -out recipient.pem
  openssl x509 -in recipient.pem -noout -fingerprint -sha256
  ```

  Copy only the certificate to the IAM host. Verify its fingerprint
  independently. Keep the passphrase and private key under separate custody.
  Replace the certificate before expiry. Retain the old keys for earlier
  archives. Test decryption and a witnessed restore before enabling a timer.

## Schedule

Use OpenSSL 3 and Python 3.10 or later. Run a preflight from the release
checkout. It checks the installation, witness, encryption, service token
expiry, worker and sign-in readiness without stopping writers. With
`--updates` it also queries the signed release channel. The full job
checks image compatibility before switching versions.

```sh
umask 077
mkdir -m 700 /srv/iam/archives
python3 -B bundled/maintenance.py /srv/iam/state /srv/iam/archives /srv/iam/recipient.pem --check
```

Run the same command without `--check` during each scheduled window.
For example, set up these user units under `~/.config/systemd/user` and
adjust the checkout path and schedule. Integrate the service into the
traffic drain and alerting automation before enabling it. Enable user
lingering on an unattended host.

`iam-maintenance.service`

```ini
[Unit]
Description=Back up and maintain bundled IAM

[Service]
Type=oneshot
UMask=0077
WorkingDirectory=/opt/meldgrove/iam
ExecStart=/usr/bin/python3 -B bundled/maintenance.py /srv/iam/state /srv/iam/archives /srv/iam/recipient.pem
```

`iam-maintenance.timer`

```ini
[Unit]
Description=Nightly maintenance during the reserved outage

[Timer]
OnCalendar=*-*-* 02:15:00 UTC
Persistent=false

[Install]
WantedBy=timers.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now iam-maintenance.timer
```

The job shares the installation lock. Pending operations, incomplete
withdrawals, open recoveries or an active first or recovery code block it.
A spare passkey code that a person requested does not. Within
21 days of expiry it rotates service credentials before capturing both
databases. The archive contains the sealed snapshot and private settings,
including master key, service tokens, client credentials and witness
configuration. Keep the witness SSH key separately. The job encrypts with
AES-256-GCM and RSA-OAEP. Record the printed ciphertext SHA-256 digest
independently, outside the backup store. Anyone with the public certificate
can create an archive.

A normal run spends the witness approval before resuming the originals.
Its archive is useful for **offline reconciliation only**. Never restore
a spent copy to production. If the running installation is lost after it
resumed, keep access closed. Reconstruct the latest withdrawals, changes
to credentials, roles and grants from independent records. Rebuild sign-in
on a fresh issuer, verify each identity and enroll fresh keys. There is
no automatic failover or way to recover writes made after capture.

### Optional signed patch updates

Append `--updates` to the preflight and scheduled command. Start on an
exact stable IAM version. The pinned Meldgrove Updater verifies the
release workflow signatures for IAM. Only newer stable patches in the
same major and minor series are eligible. Both signed images must agree
on the entire bundled directory, migrations and entry point. The current
web image must match the verified previous release. Deployment pins the
new digest, skips migrations and leaves the database containers intact.
Changes to the bundle, schema, Compose files or ZITADEL itself need a
separate reviewed upgrade. Keep both pinned images on disk.

The upgrade that adds [spare passkeys](bundled.md#add-a-spare-passkey)
requires the new IAM image for all bundled services. Run its `migrate`
process before restarting the services. It updates the enrollment checks
and keeps registered keys. People with a **My access** session must sign
in again because IAM now stores a digest of the personal session proof.

For [passkey management](bundled.md#rename-or-remove-a-passkey), upgrade
the bundled services together, including the Compose file. Run `migrate`
before reopening access. The enrollment and credential services need the
configured IAM origin. Allow the IAM page to embed the login host's
`/enroll/verify` page and use WebAuthn there. Keep other framing blocked.
ZITADEL remains the source of registered keys. For new registrations the
credential service can check a removal signature against the public key
from enrollment. No private keys leave the authenticator.

New installations set up passkey history automatically. To upgrade an existing
installation, use the matching checkout and Compose file. With public traffic
closed and both databases running, run `migrate`, then run the following
command as the installation owner before recreating the bundled services.

```sh
python3 -B bundled/install.py passkey-history /srv/iam/state
```

The command saves a separate password in the private settings and installs
a read-only function in the active provider database. It is safe to repeat.
Only the control service receives the new login. It can request registration
metadata, public keys and sign-in times by subject and passkey ID through
that function. It has no direct access to the event tables. This depends on
the event format of the pinned ZITADEL 4.23 build. Check the last-used times
and test an older passkey before reopening. Older keys can be tested but
still cannot authorize removal. Keep the updated settings with your backups.

The job checks service state, the IAM database and worker, and the exact
issuer in discovery. If the new code fails readiness, it retries with
the previous verified code against the same live databases. It never
rewinds data or credentials. A rejected update still permits rotation and
backup but reports failure. After interruption with `update.pending`,
keep traffic closed, check the pinned images and run
`python3 -B bundled/maintenance.py /srv/iam/state --recover-update` to
return to the previous verified code. Verify sign-in before resuming.
For interrupted rotation use [the rotation command](bundled.md#operate-the-installation).
For a failed capture keep writers stopped and inspect the private snapshot
path and independent ledger as in [cold restore](bundled-restore.md).
Never clear a pending marker manually.

### Optional preparation reports to Meldgrove Backup

On the archive source in [Backup](https://github.com/meldgrove/backup/blob/main/docs/sources.md#monitoring-and-alerts),
set a daily preparation deadline after the expected finish, in Backup's
time zone. Create a preparation token. Keep it separate from the agent
token. Create a file such as `/srv/iam/backup-report.json` owned by the
installation account with mode 0600, outside the checkout, state and
archives. Use the HTTPS origin of Backup and the full token.

```json
{"url":"https://backup.example.invalid","token":"<preparation token>"}
```

Append `--backup-report /srv/iam/backup-report.json` to both the preflight
and scheduled commands. Preflight checks the file without sending a report.
Leave the option off for holds, recovery and rebuilds.

The scheduled command reports a start before maintenance. It reports success
only after the archive is ready and the local services, IAM readiness and
issuer discovery have passed. A maintenance error reports failure. Delivery
errors produce a warning and leave the maintenance exit status unchanged.
The deadline catches a missing report, including a job that never starts.
External traffic is controlled separately. Configure Backup's public health
check for the login issuer's `/.well-known/openid-configuration` endpoint
to verify that the proxy also reopened.

### Optional off-host storage with Meldgrove Backup

Use a separate **Meldgrove app** source in Backup. Put its `BACKUP_URL`,
`BACKUP_TOKEN`, `ARCHIVE_DIR=/srv/iam/archives` and the archive owner's
numeric `ARCHIVE_UID=uid:gid` in a private file outside the archive.
Use a distinct project name per installation.

```sh
docker compose -p iam-archives --env-file /srv/iam/archive.env -f bundled/archives.yaml up -d
docker compose -p iam-archives --env-file /srv/iam/archive.env -f bundled/archives.yaml exec backup-agent backup-agent check
```

Schedule collection after maintenance. The agent sees only the encrypted
directory, without database access. Check `volumes/identity/` in a
[restored backup](https://github.com/meldgrove/backup-agent#restore).
Exclude incomplete `.partial` files from use. Monitor space and set a
retention policy for local and off-host copies.

## Recover a held generation

For planned relocation or recovery testing, disable the timer and add
`--hold` to the backup command instead of `--updates`. This leaves the
approval unspent and writers stopped. To continue on the original hosts
or intact database clusters follow [cold restore](bundled-restore.md).
Never restart the original installation after transferring authority.

For a **replacement host with empty clusters** use only the last
still-sealed generation, with the original writers permanently isolated.

1. On a private offline machine compare the ciphertext digest with the
   independent record. Decrypt into an empty private directory on
   encrypted storage. Confirm success **before** reading the tar file.

   ```sh
   umask 077
   openssl cms -decrypt -binary -inform DER -in generation.cms -recip recipient.pem \
     -inkey offline.key -out sealed.tar
   ```

2. Inspect the paths, then extract `sealed.tar` as the installation
   user under the original private parent. Set `umask 077` here too.
   Preserve modes with `tar -xpf sealed.tar`. Check that `state`,
   `snapshot` and `state/keys/login` are 0700 and both
   `state/control` and `state/reader` are 0711 so the web container can
   reach their sockets. Restore the exact checkout, user IDs, image pins
   from the archived `.env` and original paths. Keep the decrypted
   archive private. Leave the ledger on the original witness host.
   Restore the dedicated SSH client key separately. Once the original
   writers are permanently isolated, verify the replacement's outbound
   IPv4 as seen by the witness. If it changed, replace the old `from=`
   address in the witness account's `authorized_keys` before rebuilding.
   Preserve the key, forced command and all other restrictions.
3. On the isolated replacement host, with no prior project or volumes,
   start **only** the two databases from the checkout. Use a clean shell
   with no Compose or app environment overrides.

   ```sh
   docker compose --env-file /srv/iam/state/.env up -d --wait postgres identity-db
   python3 -B bundled/maintenance.py /srv/iam/state --rebuild /srv/iam/snapshot
   ```

   The command requires empty default clusters. After the witness
   authorizes the exact dumps and installation, it recreates the IAM
   login roles, restores permissions from the dumps and checks the pair.
   An interruption requires independent review. It cannot claim the
   approval twice.
4. Follow [activation and restart checks](bundled-restore.md#choose-a-single-outcome)
   from the step that sets the printed database names. Verify rejection
   of old credentials and withdrawn accounts before reopening any traffic.
