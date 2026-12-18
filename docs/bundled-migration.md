# Transfer IAM staff from an external identity provider

Use a private, offline copy. Follow the [bundled sign-in guide](bundled.md)
for release requirements, infrastructure, backups and rollback. Preserve
the original installation and rehearse the whole transfer before cutover.
Do not start a copy with the original provider's settings.

## Check the source

Use `cli staff status` in the source installation to find the original IAM
user ID of an active, independently verified superadmin with no linked
person. Review that ID against the exact issuer, client and subject. Verify
that the current staff mapping designates that superadmin. Email is only
a cross-check. A new backup administrator needs a different, unused address.

If all administrators are linked to people, prepare a separate account
before making the backup. Create a dedicated identity at the external
provider. In **Administration → Users and roles**, add a new active IAM
user without a person. Keep existing person links intact. Follow the
[superadmin mapping procedure](authentication.md#designate-or-recover-a-superadmin)
to review the full roster and assign the dedicated identity's exact subject
to the new IAM ID. Test that account independently before proceeding.

Both local and group-based external OIDC roles are supported. In groups
mode the superadmin needs a reviewed `allowSuperadmin` grant and current
group authorization. Sign in just before freezing the source. If that
authorization expires before replacement, repeat from a fresh sign-in and
backup. Never prolong a grant by editing the database.

Resolve uncertain ownership, incomplete mappings, pending access changes
and unexpected privileges first. Keep other systems from sending traffic
to the copy and block outgoing integrations.

## Review and apply on separate restores

Prepare the private bundled settings, custom-format database dump and
original encryption key file as in the bundled guide. Set `admin` to the
verified superadmin's address and `backupAdmin` to the separate address.
Select the apps to connect. Use a permanent new HTTPS login hostname.
The following example assumes that the verified IAM user ID is 42.

```sh
umask 077
python3 bundled/transfer.py /srv/iam/review /srv/iam/settings.json /srv/iam/iam.dump /srv/iam/fernet --source-admin-id 42
```

Check the private output against an independent inventory. Verify the
source subject, superadmin ID and display name, all staff IDs, subjects, roles, active
states, person links, selected apps, destinations and dump digest.
The last group-derived roles become local roles. For a provider role,
`directory_expired: true` marks a missing or expired grant. Recheck
each role with the owner before approving IAM access. If a grant
expires between review and apply, repeat the review. Only the selected
superadmin starts with IAM approval. After review, repeat with a second
new state directory and the returned checksum.

```sh
python3 bundled/transfer.py /srv/iam/state /srv/iam/settings.json /srv/iam/iam.dump /srv/iam/fernet --source-admin-id 42 --apply CHECKSUM
```

## Verify before opening access

- Enroll the first superadmin and then the independent backup administrator.
  Test each one. The copy starts with the IAM worker stopped and
  `READ_ONLY=1`. Local changes are still possible.
- Check IDs, audit history, roles, inactive accounts, people, teams,
  memberships and connection counts. Verify old sessions and app switcher
  connections have ended. Review integration keys separately.
- Previous subjects remain in the inactive mapping for audit. Other staff
  retain their original IAM accounts with no sign-in link. For each person,
  verify identity independently, enroll a new passkey on the existing
  account and check the new subject. Review the current role before
  approving IAM access. Approve other apps separately. Disabled accounts
  stay disabled. External group changes no longer remove access.
- Transfer each existing client on its own copy using its supported
  migration procedure. Verify matching subjects, app permissions, recovery,
  withdrawal, backups and rollback before opening traffic. Reconnect the
  app switcher after verifying both installations. Keep the originals
  isolated and frozen until cutover is verified.
