# Legacy passkeys and apps

Existing installations only. First-user bootstrap below is for development
fixtures. For new installations use [bundled ZITADEL](bundled.md).

Use this page after enabling `IAM_NATIVE=1`. The login process
uses a stable address such as `https://login.example.invalid`. The
administration interface runs at a different address. Keep the login hostname
when moving servers. A changed hostname can require new passkeys.

Installations with direct external OpenID Connect keep their existing
[sign-in setup](authentication.md). A [single independent superadmin](native-login.md#transfer-one-independent-superadmin)
can switch through a reviewed transfer. There is no automatic conversion. Keycloak account provisioning in
**Connections** is separate from authentication.

## First superadmin

After migration, with the web and login processes running, an operator
verifies the first superadmin independently. Run the command in the web
container. Use a private terminal without output logging. Docker can retain
the output of a one-off container, so use `exec` for commands that print codes.

```sh
printf '%s\n' '{"email":"operator@example.invalid"}' |
  docker compose exec -T web cli native bootstrap
```

This works once, before any IAM users, staff mappings or native identities
exist. It creates a local IAM superadmin without a managed person. Only IAM
itself accepts this account. The command prints the IAM user ID, stable
subject, one-time code and expiry. Keep the user ID for operator recovery.
The email identifies the account. No mailbox access is required.

Hand the code directly to the verified person or use an independent channel.
Open `https://login.example.invalid/enroll`, enter the code and create a
passkey. Then sign in from IAM and add a spare passkey.

## Your display name and passkeys

In IAM or Hub, open **My settings → Account → Edit name and passkeys**.
You can also open `https://login.example.invalid/account` on your login
host after signing in to any connected app in the same browser. You
don't need a role in the IAM administration app.

- Edit **Display name** and choose **Save**. Apps that receive your name
  get the new one at your next sign-in. The name in **People**, work
  email and access stay unchanged.
- Choose **Add a passkey**, verify an existing passkey, then choose
  where to save the new one. You can have up to ten. If you started
  in IAM, saving the passkey takes you back to **My settings** in the
  same tab. You can also choose **Back to IAM settings** at any time.
  The direct link `/add` still works with an existing passkey and
  returns you to settings if you're signed in to IAM.
- Open **Edit passkey** to give a key a name or remove it. Removal
  requires another working passkey. It stops future sign-ins with that
  key. It leaves the copy in your passkey manager and existing sessions
  in place.

If you lose all your keys or need to end sessions on a lost device,
ask an administrator for [recovery](#revoke-or-recover).

## Approve a person

1. Check that the **People** record is active and has a work email.
2. Open **Admin → Passkeys and apps → People**, find the person and choose
   **Manage**. Verify identity independently of the account being recovered.
3. For an administrator of another app, a superadmin selects **Require a
   different superadmin for recovery** before that app grants elevated
   access. IAM applies this protection automatically for its own admins.
   It persists through role changes, revocation and re-enrollment.
4. Confirm verification and select **Issue code**. Deliver the code and
   enrollment address privately. A passkey check is required for sensitive
   changes once the last verification is over five minutes old.

Codes expire after ten minutes and are consumed when enrollment begins.
An interrupted setup needs a new code. IAM stores a hash and shows the
code once. Keep codes out of links, tickets and application logs.

### Grant access to IAM itself

Add an active local user in **Users and roles** and select the same person.
Choose the role there. A superadmin reviews the subject, IAM user ID,
email and role using **Manage → Link IAM user**. This creates a new staff
mapping revision and ends current IAM sessions. The previous mapping and
approval are retained for audit. Matching email addresses never create links.

Protect existing ordinary accounts before promotion. Choose **Replace
passkeys** with protected recovery, verify the person and issue a new code.
This step also applies when linking an existing identity to an administrator.
Use the operator's reviewed staff mapping for corrections to a previous link.

### Revoke or recover

**Revoke sign-in** invalidates passkeys, codes and sessions for the identity.
**Replace passkeys** also issues a fresh code for the same subject. Offboarding
revokes the identity even if the person later returns. Re-enrollment requires
another approval. Deactivating only the local IAM user removes access to the
administration app. Revoke the identity to end access across apps.

Admins can recover ordinary people. Protected recovery requires a different
superadmin. No administrator can issue a personal recovery code. If all
superadmins are locked out, an operator verifies the person independently
and specifies their active, linked IAM admin or superadmin ID.

```sh
docker compose exec -T web cli staff status
docker compose exec -T web cli native recover --id 1
```

Substitute the approved ID from the status command. Recovery leaves roles,
mappings and unrelated accounts unchanged. Issuance, recovery, revocation
and client changes appear in the audit log without codes or secrets.

## Register an OpenID Connect app

Only superadmins can use **Passkeys and apps → OpenID Connect apps**.
The built-in IAM client comes from deployment settings. Register each other
Meldgrove or third-party application separately.

- Use the exact HTTPS sign-in callback and post-logout address supplied by
  the app, including the final slash if present. Wildcards, queries and
  fragments are rejected. Set the back-channel logout endpoint for connected
  Meldgrove apps. It uses the callback origin. Local development also accepts
  loopback addresses.
- The stable subject is always included. Approve name, work email and groups
  individually. Only explicitly mapped group names on matching rules are
  shared. Grant access to application data separately.
- Select at least one team or access profile. Membership in any selected
  entry allows sign-in. The app must approve ordinary permissions for the
  group names it receives. Keep admin and superadmin grants separate.
- Copy the client ID and one-time client secret to the app's settings. Use
  the displayed issuer, authorization code flow with PKCE and
  `client_secret_post`. The secret is encrypted with `ENCRYPTION_KEY`.
  `cli rotate-secrets` also re-encrypts registered client secrets.

Choose **Edit access** to change scopes or rules. To replace a secret or
change a callback, register a new client and disable the old one.

Saving **Edit access** signs out only the people whose rights in the app
change: those who get other groups, or lose access. They are signed out on all
devices within a minute and reconnect their AI apps and other connections
there. The same happens when someone joins or leaves a team and gets other
groups. Allowing or removing the groups scope signs everyone out of the app.
A changed app name, or another team with the same groups, signs nobody out. An
app may keep a name or work email it already received until the next sign-in.

**Disable** is permanent. It stops new sign-ins and access renewal.
A third-party app controls its own sessions after sign-in.
