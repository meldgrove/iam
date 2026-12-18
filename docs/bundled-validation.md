# Release checks for bundled sign-in

Use a private installation on the proposed release images. Record the
versions and digests, operating systems, browsers, authenticator models,
dates, test owners and outcomes in a private release record. Never include
codes, login links, credentials, cookies, database contents or personal
records. A failed or missing check keeps rollout on hold.

## Devices and access

1. Set up [IAM, Hub and CRM](bundled.md) with the intended proxy, HTTPS
   names and clock synchronization. Use synthetic data, two independent
   superadmins and one ordinary member. Check an existing provider still
   works on an unchanged installation.
2. On each supported browser, test a physical platform passkey and a
   roaming security key with user verification. Use independent devices
   and disable passkey sync for the lost-device test. Dismiss one prompt
   and retry in the same page. [Add two spares](bundled.md#add-a-spare-passkey)
   and sign in with the IAM email address and each of the three keys in
   separate sessions. On an upgrade, [switch a generated username to
   email](bundled.md#switch-existing-generated-usernames-to-email) and verify
   the original security key still signs in to the same account. Check
   that signing out invalidates a pending addition. Confirm that enrollment
   by itself grants no session. Reject expired and reused codes. For a retained native
   hostname, test the old key alone, then enroll a new one with the old
   credential still on the device. Only the new key may sign in. Verify
   cached clients refresh discovery and reject the retired signing keys.
3. Sign in to Hub and CRM in the same browser. Check the exact subject
   and assigned role, team and record ownership. An app-only member must
   not open IAM records. Check a user without approval is denied.
4. Disable the member while logout delivery is interrupted on the test
   network. Confirm denial on new sign-in, existing sessions, personal
   API access and Hub AI refresh within 15 minutes. Check the provider
   withdrawal completes when connectivity returns. Check separate service
   tokens against the service inventory.
5. A different administrator must verify a fresh passkey to replace
   lost keys. Check cancellation, then complete a replacement on a second
   device. Test the old device with both its old session and a new sign-in.
   Both must fail. Confirm the same account IDs and no app access until
   separately reapproved.
6. Rehearse [dual custody](bundled-custody.md) with two people, including
   invalid or expired approval and closure. Rehearse [encrypted recovery](bundled-operations.md)
   with a [witness on a separate host](bundled-restore.md#prepare-the-witness). Verify
   a spent snapshot fails, restored sessions are cleared and a withdrawn
   identity stays denied. Test a signed compatible patch and recovery from
   a failed update before enabling automatic patching.

## Independent review

Give an independent human security reviewer the candidate commits, signed
images, data flows, role definitions, test results and a disposable copy.
Cover the boundary between the public login service and provider API,
registration rights, enrollment and recovery approval, emergency custody,
issuer and subject binding, per-app approval, revocation during outages,
migration, update verification, backups and rollback. Include operator
access to Docker, databases, state, secrets and the separate witness.
Record the reviewer's findings, remediation and retest against the final
build. Require explicit human sign-off before rollout. Automated reviews
and [virtual passkey tests](development.md#bundled-sign-in) provide
supporting evidence only.
