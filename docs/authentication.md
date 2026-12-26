# Sign-in and roles

The sign-in provider proves who someone is. The app's own users decide what
they may do: a person signs in only when an active app user exists for them.

Start with [ZITADEL](bundled.md) for a new installation. Existing
[IAM passkey installations](native-login.md) keep their issuer. The external provider setup
and migration instructions below apply to direct external sign-in.

Opening a protected page without a local session checks the shared
login once. With an active login and access to IAM, the requested
page opens directly. Otherwise sign in or check the error shown.
The app switcher, bookmarks and direct links work the same way.

For account choices such as **Remember this account** or **My access**,
open `/login` directly. Bundled ZITADEL can show its username page when
a protected page opens without an active login. **Sign out** ends the
shared login when the provider supports it.

## Roles

| Role | May |
| --- | --- |
| Viewer | Read people, teams, access profiles and work queues. |
| Approver | Also add and edit people, start onboarding, access updates and offboarding, retry jobs, complete and cancel tasks. |
| Admin | Also manage access profiles, teams, ordinary users and lifecycle rules, and approve held removals. |
| Superadmin | Also manage superadmins and their linked people, connections, directory sync, notification settings, API keys, identity request settings, Hub connections and software updates. Only superadmins can read the audit log. |

An app user can be linked to a person. Starting that person's offboarding
turns the app user off at once. Because of that, only someone with the same
or a higher role can start it: an approver cannot offboard an admin of this
app. The same role rule applies to changing the person's work email, personal
email, username, access profile, teams, start date and end date; other details
stay editable. The schedule starts offboarding after the end date currently on
record has passed.

The link is optional. An active app user that is linked to nobody and has a
person's work email protects that person in the same way, and someone with a
lower role cannot enter that address for another person. Offboarding does not
turn such an app user off, because an address can belong to someone else: it
opens a task that names the app user, and a person decides. Link app users to
their people in Admin › Users and roles.

## Any OpenID Connect provider

1. Create a confidential client with the authorization code flow.
   - Redirect URI: `https://<host>/oidc/callback/`
   - Post-logout redirect URI: `https://<host>/login/`
   - PKCE (S256) is used; allow it if the provider asks.
2. Set `OIDC_ISSUER` (the issuer URL; the app reads
   `<issuer>/.well-known/openid-configuration`), `OIDC_CLIENT_ID` and
   `OIDC_CLIENT_SECRET`. Optionally `OIDC_PROVIDER_NAME` for the button.
3. Provide a UserInfo endpoint. Its subject must match the signed ID token.
   IAM uses the exact issuer and client-specific subject to identify each
   user. A matching email or group never creates or links an account.
   Production sign-in requires HTTPS.

The app checks the ID token's signature (keys from the provider's JWKS),
issuer and audience. Sign-out ends the provider session when the provider
publishes a valid `end_session_endpoint`. The app checks the discovery
document's issuer and sign-in endpoints before caching it. If the provider
returns invalid sign-in metadata, the app shows a sign-in unavailable page.

## Keycloak

Set `KEYCLOAK_URL` (without `/realms/...`) and `KEYCLOAK_REALM` instead of
`OIDC_ISSUER`. In the realm:

1. Create a client, e.g. `iam`: client authentication on, standard flow on,
   direct access grants off. Valid redirect URI `https://<host>/oidc/callback/`,
   valid post logout redirect URI `https://<host>/login/`.
2. For roles from groups, add a mapper to the client (Client scopes ›
   `iam-dedicated` › Add mapper › By configuration › Group Membership): token
   claim name `groups`, full group path on, add to ID token and userinfo.
3. Set `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` from the client's
   credentials tab.

People can open Keycloak's account console from **My settings** in the
user menu. Choose **Manage account** under **Account and security**.
Keycloak manages email verification and sign-in methods for those accounts.

Signing in and managing Keycloak accounts are separate: the Keycloak
*connection* in the admin section uses its own service-account client
([connections.md](connections.md)).

## The first admin

Sign-in starts locked. On an empty installation, prepare a private
`staff.json` with the exact issuer, client and administrator's subject
(`sub`) for this client. Verify the subject at the provider. The email is a
contact address only. Use example values only for testing.

```json
{
  "policy": {
    "issuer": "https://sso.example.invalid/realms/staff",
    "clientId": "iam",
    "mode": "groups",
    "maxAgeSeconds": 600
  },
  "bootstrap": {
    "subject": "verified-provider-subject",
    "email": "admin@example.invalid",
    "allowSuperadmin": true
  },
  "links": []
}
```

Choose the role source before reviewing the mapping.

- **groups** requires at least one administrator group. Use
  `OIDC_ADMIN_GROUPS` for admins and a separate `OIDC_SUPERADMIN_GROUPS`
  for superadmins. The example grants superadmin only when the verified
  subject is also in the dedicated group. Without `"allowSuperadmin": true`,
  IAM ignores that group even if a profile adds the person to it. Omit
  this field for ordinary users. Set `OIDC_APPROVER_GROUPS` and
  `OIDC_VIEWER_GROUPS` as needed.
  Each list takes comma-separated names or paths. A name such as `admins`
  matches `admins` and `/admins` only. Use the full path for `/iam/admins`.
  UserInfo must return a list of strings under `OIDC_GROUPS_CLAIM` (default
  `groups`). The highest matching role wins. Missing, malformed or unmatched
  groups deny access. Change roles at the provider.
- **local** is for providers without usable groups. The operator assigns the
  initial administrator. Remove `allowSuperadmin` and set
  `"role": "superadmin"` in `bootstrap` for a superadmin. Omitting `role`
  creates a normal admin. Admins can add users in Admin › Users and roles.
  Only superadmins can assign the superadmin role there. An operator must
  still review every account link.
  Local roles ignore group claims. Changing the mode requires a new review.
  A directory outage never selects this mode.

Run the dry run in a private terminal. Check the planned assignments, group
settings and input file against the provider records. Use the returned
`review` hash for the same file. A roster, configuration or mapping change
can invalidate the review.

```sh
docker compose exec -T web cli staff plan <staff.json
docker compose exec -T web cli staff apply --review HASH <staff.json
docker compose exec -T web cli staff status
```

Keep the mapping private. Status lists IDs, contact emails, local activation,
roles and link state. It also shows the current revision and whether the
running configuration matches it. Verify sign-in with the mapped administrator.

## Designate or recover a superadmin

Existing admins keep their role on upgrade. To grant or recover superadmin
access, use `cli staff status` on the server to identify an active account.
Verify its issuer and subject independently. Follow the review below with
the complete roster and the same app user ID. In local mode add
`"role": "superadmin"` to that link. In groups mode set
`OIDC_SUPERADMIN_GROUPS` on every instance, restart the services, grant
membership at the provider and add `"allowSuperadmin": true` to that link.
Keep this field in each subsequent review for each approved subject.
Removing it revokes approval. The provider alone cannot grant the role.

Plan and apply the mapping, sign in again and check access to the audit log.
This works without any existing superadmin session. A rollback cannot
restore a revoked designation. Use a new reviewed mapping instead.

## Upgrades and provider replacement

Before upgrading, keep a tested database backup, encryption keys, sign-in
configuration and the provider records. For an upgrade from a version without reviewed mappings, sign-in stays
locked until an operator reviews the existing users. The former email bootstrap
and `create-admin` command no longer grant access.

1. Use `cli staff status` for the app user IDs and active state. For a new
   provider, configure the destination client and issuer in the operator
   environment. Use the exact issuer, including a trailing slash if present.
2. Independently verify the old account and the destination subject for each
   user. Use email only as a review hint. Keep an existing user's ID and
   person link. When upgrading an older database and replacing the provider
   at the same time, verify the former issuer and include its exact URL as
   top-level `legacyIssuer` in the first mapping. Without that evidence IAM
   treats the legacy subjects as belonging to the configured issuer and
   rejects transfers. Different verified issuers can use the same subject
   text for different people. Replace `bootstrap` with a full roster. With
   the same `policy` as above, use these remaining fields.

   ```json
   {
     "links": [
       { "userId": 1, "subject": "administrator-subject", "allowSuperadmin": true },
       { "userId": 2, "subject": "approver-subject" }
     ],
     "unassigned": [3]
   }
   ```

3. Explicitly list each active user once in `links` or `unassigned`.
   An unassigned user cannot sign in. The same applies to a disabled user,
   even when mapped. Duplicate subjects, conflicting assignments, unknown IDs
   and stale review hashes stop the operation. For local mode, existing local
   roles carry over unless the mapping specifies a `role`. Assign one
   explicitly to each former directory user. Allowed values are `viewer`,
   `approver`, `admin` and `superadmin`. Include an active administrator. In groups mode
   omit the role and check the administrator's group at the provider.
4. Run `plan` and `apply` as above. Use the reviewed environment on every
   web instance. A mismatch in issuer, client or reviewed group rules blocks
   sign-in and existing sessions. Check the administrator, a regular user
   and a disabled user. Repeat this review when adding accounts or changing
   the provider rules.
5. To roll back a replacement, restore the previous provider settings and
   group rules. Run `cli staff rollback --revision UUID` with the **current**
   revision from status. This restores the previous mapping as a fresh
   revision. It preserves current disabled flags. If local roles changed
   after cutover, rollback stops to avoid restoring removed access. Review
   a new mapping and use plan and apply in that case, for initial setup or
   to correct a mapping.

Apply and rollback are audited and end all browser sessions and pending
sign-ins. They preserve app user IDs, person links, teams, workflows,
connected accounts and service API keys. Review service keys separately
under Admin › API keys. They authorize integration requests independently
of browser access.

## Session limits and offboarding

Each session expires at the earliest of ID token expiry, `SESSION_HOURS`
and `maxAgeSeconds` from token issue (60 to 3600 seconds). There is no
sliding extension or refresh grant. Starting another session requires a fresh
OIDC exchange and UserInfo response. A provider outage cannot extend access.
A provider-side change can take up to the reviewed limit to reach IAM.
When a new group check finds no role or a different role, IAM revokes
the user's previous sessions immediately. Local role changes, disabling the
user and offboarding their linked person also revoke sessions. A provider
login never reactivates a disabled user.

For sign-out at the provider, the session keeps the ID token, encrypted with
`ENCRYPTION_KEY`. With the [bundled login](bundled.md) it stays readable in the
database, because the recovery of a passkey checks its claims there. Treat
the database and its backups as personal data.

IAM teams and access profiles control grants to connected apps. Assign them
explicitly on a managed person, then apply access. Use the connected app's
comparison to check for drift.

## Staff roles through teams and profiles

In groups mode, a team or access profile can still lead to an IAM role: when
IAM also manages the groups of the provider it signs in with, and the team or
profile holds a group from `OIDC_ADMIN_GROUPS`, `OIDC_APPROVER_GROUPS` or
`OIDC_SUPERADMIN_GROUPS`. Nobody can hand out a role above their own this way.
For an approver, IAM refuses

- to assign such a team or profile, also the default profile, when adding or
  editing a person, adding them to a team or approving an identity request;
- to change the work email, personal email or username of a person who has
  such an assignment, because the group would reach another account;
- to start an onboarding or access update that gives the group.

Admins can do this on purpose for admin and approver groups. For an admin,
IAM refuses

- to put a superadmin group into a team or profile;
- to make a profile that has one the default for a person type;
- to change a profile so that a person gets the superadmin group of a team
  they are in.

A superadmin group that a superadmin put into a team or profile stays there
when an admin edits the rest. The schedule and the people import apply what
was saved. IAM compares the group's path and its name with
the configured groups, since a provider may send either. It recognizes the
provider's connection by the Keycloak realm, or else by the host of its URL.
Local roles and native sign-in are not affected.
