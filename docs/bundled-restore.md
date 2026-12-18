# Cold restore for bundled sign-in

Use this procedure for a planned outage on one installation. It covers the IAM
and ZITADEL databases together. A separate SSH host, the **witness**, holds
one approval for their exact contents. A snapshot can be restored **once,
while the original writers remain stopped**. Resuming the originals permanently
retires the snapshot. A nightly copy taken before a later withdrawal or passkey
replacement cannot safely reopen sign-in.

The procedure assumes trusted operators, private installation state, a trusted
release checkout, working durable storage and a witness that cannot be rolled
back with the servers. It cannot protect against a compromised administrator,
a stolen witness key, bypassing the installer, restoring the witness itself or
a full-host rollback. It provides no automatic failover or recovery of later
writes.

## Prepare the witness

The witness must run on a different machine from IAM. An existing
**Meldgrove Backup server** works, even when one administrator manages both
hosts. Separate administration is optional. It limits the impact of losing
an administrator account. Anyone with root access to both systems can
defeat the protection.

Give each IAM installation a dedicated Unix account, SSH key and private
ledger. Store the ledger on durable local storage with SQLite locking and
sync support. Keep it outside IAM, the Backup catalogue, the repository
and all app volumes. Never mount it in an app or agent. Exclude it from
host rollbacks. Preserve its history separately. If the latest state is
uncertain, stop and reconcile. Never restore an old ledger or create a
new one for an existing installation.

### Create the client key

On IAM, create a fresh key in the installer's private state directory.
Use a simple absolute path with no spaces or shell metacharacters.

```sh
umask 077
ssh-keygen -q -t ed25519 -N '' -f /srv/iam/state/witness.key
```

Transfer only `witness.key.pub` to the witness and verify its fingerprint
independently. Keep this key separate from administrator and Backup
credentials. Choose one setup below.

### On the Backup server

For one new ledger on a Debian host, use Python 3, SQLite, util-linux
and a key-only OpenSSH server with PAM and standard authorized keys.
The installer supports ext4 and XFS. Mount an empty, dedicated filesystem
at `/srv/meldgrove-witness` with root ownership and mode 0755. Check that
the volume is independent of every Backup and IAM restore, including
full-machine snapshots. For other suitable local storage, use manual setup.

From a trusted, root-controlled **IAM checkout** on the Backup server,
run the [installer](../scripts/install_backup_witness.py) once as root.
Replace the example address with IAM's outbound IPv4 as seen by SSH.

```sh
/usr/bin/python3 -I -B scripts/install_backup_witness.py 192.0.2.11 /root/witness.key.pub
```

The installer creates the system user `iam-witness`, a root-controlled
home under `/var/lib` and a private ledger on the mount. It restricts the
key to the source address and the witness command. It leaves SSH and
Backup settings unchanged. Check host access rules separately.

If setup stops, inspect the account and the intended mounted volume.
If no ledger or authorized key ever existed, an operator may remove only
the account and home created by this failed attempt before retrying.
Preserve any existing ledger. For a move, follow the
[replacement host steps](bundled-operations.md#recover-a-held-generation).

### Manual setup on an SSH host

Create a dedicated account with the same storage and access protections.
Install the reviewed `bundled/witness.py` as a root-owned executable outside
writable data directories. As the witness user, initialize the ledger once
from a local terminal. Its parent directory must exist.

```sh
/opt/meldgrove/witness.py init /srv/witness/ledger
```

Allow only the dedicated client public key. Prefix its line in
`authorized_keys` with the following options and one space. Replace the
source address as above. Disable password login and any other access by IAM.

```text
from="192.0.2.11",restrict,command="/opt/meldgrove/witness.py /srv/witness/ledger"
```

### Pin the witness on IAM

Verify the witness's **server** Ed25519 public key through an independent
trusted channel. Save `/srv/iam/state/witness.json` with mode 0600.
Replace the example IPv4 address and key. For manual setup use the
dedicated account name. Use port 22. Omit the public key comment.

```json
{
  "host": "192.0.2.10",
  "user": "iam-witness",
  "host_key": "ssh-ed25519 REPLACE_WITH_VERIFIED_PUBLIC_KEY"
}
```

IAM pins that host key and sends a fixed command, `meldgrove-witness-v1`.
Only an operation, generation, digest and random request ID cross this
connection. Local addresses are refused. Verify physical separation
including any network address translation. Test a restore in isolation
before use. For a Backup host, restore the test Backup catalogue separately
and confirm a spent approval still fails.

## Take a snapshot

Run the commands from the installed release checkout. Keep the original
project name, image versions and three Compose files. Block public traffic
at the proxy. Stop external writers, jobs, other app instances and automated
updates. Keep them stopped until the restart checks pass. Finish pending
withdrawals. Confirm or cancel unfinished recoveries and wait for any
new withdrawals to finish. Close emergency access and finish enrollment
or let outstanding codes expire. Use an encrypted, private backup directory outside the checkout
and installation state. The snapshot path must be new.

```sh
umask 077
mkdir -m 700 /srv/iam/snapshots
./bundled/snapshot.py capture /srv/iam/state /srv/iam/snapshots/maintenance
```

Capture checks witness availability, then stops Compose writers. Only `postgres` and `identity-db` may run.
It checks the IAM policy, staff, assignments, withdrawal and recovery records,
the provider's domain and its ordered event history before and after the
dumps. It records SHA-256 digests and flushes both dumps and the manifest
before requesting approval. `snapshot.pending` blocks the installer during
the outage. The scripts never restart services.

Securely copy all three snapshot files off host. Back up private state
separately, including the pending marker, `.env`, the provider master key,
service credentials, client settings, custody public keys and witness
configuration. Keep the witness private key under separate controlled
custody. Keep custodian signing keys offline. Preserve owner and permissions.
Keep the same pins, credentials and settings throughout the outage.
Exclude live sockets. The witness stores no dump or credential.

## Choose a single outcome

**Continue on the originals.** This verifies the files and original databases,
then spends the approval before clearing the installer block.

```sh
./bundled/snapshot.py resume /srv/iam/state /srv/iam/snapshots/maintenance
```

**Restore instead.** Use the same two PostgreSQL clusters with their original
roles, passwords and permissions intact. A database dump does not contain
cluster roles. This procedure does not rebuild a lost cluster. Keep only the
two databases running. Allow extra private disk space in the state directory
for a temporary copy of each dump.

```sh
./bundled/snapshot.py restore /srv/iam/state /srv/iam/snapshots/maintenance
```

Restore checks both files, the installation binding and the remote approval.
The witness marks that restore as taken before any database is created.
Only fresh database names are accepted. Each import uses a single transaction
and the exact bytes that passed verification. The original databases stay
untouched. IAM sessions and enrollment challenges are cleared in the restored
database. The installer remains blocked.

In the private `.env`, set `BUNDLED_IAM_DB` and `BUNDLED_PROVIDER_DB` to the
printed names and change only the database name at the end of `DATABASE_URL`
to match `BUNDLED_IAM_DB`. Preserve the single quotes and all other settings.
Run the final checks.

```sh
./bundled/snapshot.py activate /srv/iam/state /srv/iam/snapshots/maintenance
```

Activation checks both new database identities, authorization and provider
digests and empty IAM sessions and challenges. It spends the approval before
clearing the installer block. Further attempts to restore or activate the
same generation fail.

If activation stops after the witness spends the approval but before
the installer clears `snapshot.pending`, both restart and replay stay
blocked. Keep traffic and writes stopped. Have the witness operator
confirm the spent generation and compare its proof with the manifest
digest. Check both database identities and secured state under
independent review.
There is no automatic continuation in that state. Never remove a
marker or issue another approval to force a restart.

## Restart checks

Keep public traffic blocked. Run `./meldgrove bundled iam start /srv/iam/state`
only after a successful `resume` or `activate`. After activation the launcher
starts the private provider and clears provider sessions for all linked or
withdrawn subjects before opening the listeners. An interruption leaves
`sessions.pending` in place. Correct the fault and retry `start`. Never
delete the marker. Resuming the originals skips this step.

Confirm that all connections use the selected databases. Verify provider
key access, the latest passkey and a known withdrawn account. Check that
the old key and withdrawn sessions fail.

Hub, CRM, Helpdesk, Event and Backup hold separate data and local access
decisions. Back up their databases, files and secrets separately. Before
restarting restored clients, invalidate browser sessions, pending sign-ins,
personal grants, API and refresh tokens. Review independent bot credentials,
local privileges and current assignments against IAM. Require a successful
fresh IAM access check and Hub roster refresh. Keep any app offline while
its state or revocation status is uncertain.

If a command fails or the SSH reply is lost, keep all writes blocked.
Check the witness, the original and restored databases and the secured
installation state under independent review. An interrupted restore can
leave a partial pair. Never use it or remove a pending marker to force a
restart. Missing, damaged or spent approvals cannot be recreated from a
backup. Never initialize another ledger for an existing installation.

## Exercise in isolation

`python3 -B tests/bundled_snapshot_test.py` uses a local substitute for SSH
and fresh witness processes. Set `RUN_BUNDLED_POSTGRES=1` to exercise real
PostgreSQL dumps and restores with synthetic records in an isolated Docker
Compose project. The test publishes no ports.
