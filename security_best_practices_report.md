# Security best practices report: Meldgrove IAM

Reviewed: `t3/security-best-practices-review` at `a845ea6` (2026-11-17).
Stack: Django 5.2.19 on Python 3.13, server-rendered templates with no
JavaScript, mozilla-django-oidc 4.0.1, httpx adapters, gunicorn, Docker.
Guidance applied: `python-django-web-server-security.md` and general OIDC
practice. The frontend has no scripts, so no frontend spec applies.

## Executive summary

The codebase is well hardened. It has no Critical or High findings. Several
things are done right: CSRF on every POST, no `|safe` or `mark_safe` on
user data, a strict CSP (`script-src 'self'`), and production settings that
fail closed. Connection secrets are encrypted at rest with rotation support.
Adapters encode path segments and SCIM filters, and jobs check who owns an
account before changing it.

Three Medium findings remain. Each one weakens a promise the project
already makes:

1. **Sentry can receive connection secrets and initial passwords**, through
   captured local variables and request bodies (F-1). This breaks
   "never put secrets or provider responses into error messages" and
   "error reporting without personal data". It applies only when
   `SENTRY_DSN` is set.
2. **Group-claim role matching also matches a bare name against the last
   part of any nested group path** (F-2). Anyone who can put a person into
   a group with that name anywhere in the tree can make that person an IAM
   admin. That includes this app's own approvers, through teams and
   profiles.
3. **Saved connection secrets follow a changed URL or host** (F-3).
   Secrets are write-only in the UI, but an admin session can still send
   them to any server.

Four Low or informational findings follow. Two non-security bugs that came
up during the review are listed at the end.

---

## Medium

### F-1: Sentry events can carry connection secrets, tokens and initial passwords

- **Location:** `config/settings.py:217-224` (`sentry_sdk.init`). Events are
  produced at `iam/jobs.py:320-321`, `iam/jobs.py:329`, `iam/sync.py:42` and
  `iam/views/admin.py:143`, and by `DjangoIntegration` for any unhandled
  view exception.
- **Evidence:** `sentry_sdk.init(..., send_default_pii=False)` leaves two
  SDK defaults (sentry-sdk 2.75.0) in place:
  - `include_local_variables=True`: each stack frame's local variables are
    sent with the event.
  - Request bodies up to `max_request_body_size="medium"` are attached
    whatever `send_default_pii` says.

  The default `EventScrubber` is not recursive. It redacts a key only when
  the whole key exactly matches its denylist (`password`, `secret`,
  `token`, ...). The secrets in this app sit under keys that don't match:
  - `iam/adapters/keycloak.py:207`: `data={"client_secret": ...}`, inside
    the `kwargs` of `_send`.
  - `iam/adapters/google_workspace.py:118-120`: the locals `raw` and `info`
    hold the whole service-account private key.
  - Bearer headers inside `headers`/`kwargs`.
  - The `body` of the initial-password email (`iam/jobs.py:722-739`).
  - Connection form POST fields `cfg_client_secret`, `cfg_password` and
    `cfg_service_account_json`.

  I reproduced this with the app's exact options. A frame holding
  `client_secret` at the top level, a nested `data["client_secret"]`, and a
  nested `Authorization: Bearer …` was sent with all three values in clear
  text, after the scrubber had run.
- **Realistic trigger:** after an `ENCRYPTION_KEY` mistake,
  `ConnectionForm.__init__` raises `SecretUnreadable` at
  `iam/forms.py:154`, and `save()` does the same at `iam/forms.py:215`. An
  admin who re-enters the secrets gets a 500, and Sentry receives the POST
  body with the **new** secrets. Separately, any unexpected exception inside
  an adapter during a job or a connection test sends the frame locals.
- **Impact:** Keycloak realm-management client secrets, Google domain-wide
  delegation keys, API tokens and new users' initial passwords can reach a
  third-party SaaS, where everyone with access to the Sentry project can
  read them.
- **Fix:**

  ```python
  sentry_sdk.init(
      ...,
      send_default_pii=False,
      # Frame locals and request bodies hold decrypted connection secrets
      # and initial passwords; the default scrubber matches exact key names only.
      include_local_variables=False,
      max_request_body_size="never",
  )
  ```

  Also catch `SecretUnreadable` in `ConnectionForm`: treat it as "no saved
  secrets" and require them to be entered again. That removes the 500 that
  leads to this leak, and admins can repair a connection whose secrets
  can't be read.
- **Second-order effect:** Sentry stack traces lose variable values, which
  makes debugging harder. Tracebacks, messages and tags stay. The worker log
  still has full tracebacks, but no locals.

### F-2: Group-claim roles match the last part of any nested group path

- **Location:** `iam/auth.py:96-121` (`claim_groups`, `role_from_groups`)
  and `iam/auth.py:216-223` (`update_user`).
- **Evidence:** `claim_groups` adds `group.rsplit("/", 1)[-1]` for every
  claim, so `"/sales/admins"` produces both `"/sales/admins"` and
  `"admins"`. With `OIDC_ADMIN_GROUPS=admins`, a member of **any** group
  named `admins`, at any depth, becomes an IAM admin. The test
  `tests/test_auth.py:96-106` relies on this behaviour: the configured
  value `iam-viewers` matches the claim `/apps/iam-viewers`.
  `docs/authentication.md` tells operators that values match "a group name
  or ... the path".
- **Impact:** escalation to admin for anyone who can create or join a group
  with that name anywhere in the realm. This includes delegated Keycloak
  group managers. It also includes **this app**: when the Keycloak
  connection manages the realm used for sign-in, approvers can put any
  person (themselves included) into a team or profile whose groups include
  `/<anything>/admins` and then start an access update. An admin who adds
  `/platform/admins` to a team, to give Grafana admin rights, may not
  realise that the team now also grants IAM admin.
- **Fix:**
  - Match configured values exactly against the claim values.
  - For a configured value without a leading `/`, also accept the root path
    `/<name>`, but not leaves of nested groups.
  - In the docs, recommend full paths.
  - Defence in depth: show a warning when a catalog group used by a profile
    or team matches an `OIDC_*_GROUPS` value.
- **Regression risk:** a deployment that configured a bare name for a
  nested group would lose that role at the next sign-in. Users whose role
  came from the provider are then **turned off** (`auth.py:218-220`). Ship
  the fix with an "Upgrade steps needed" note: switch to full paths before
  upgrading.

### F-3: Saved connection secrets are sent to a changed URL or host

- **Location:** `iam/forms.py:206-224` (`ConnectionForm.save`) together
  with the URL and host fields:
  - `keycloak.py:57-60` and `allow_http` (`keycloak.py:65-68`)
  - `scim.py:53-56`
  - `relution.py:131-134`
  - `personio.py:268`
  - `smtp.py:43`, plus its `security` setting
- **Evidence:** a blank secret field keeps the saved secret
  (`if value: secrets[spec.name] = value`, lines 219-220), while
  `base_url` or `host` can change freely. Pressing **Test connection**
  (`iam/views/admin.py:133-136`) then sends the stored credential to the
  new destination:
  - Keycloak posts `client_secret` to `<base_url>/realms/.../token`
    (`keycloak.py:196-207`).
  - SMTP logs in to the new host.
  - SCIM, Relution and Personio send their bearer or API tokens.

  Turning on Keycloak's `allow_http` also lets the secret travel without
  TLS.
- **Impact:** the UI treats secrets as write-only ("never shown again"),
  but anyone who controls an admin session can extract every stored
  provider credential. A rogue admin, a stolen session or a shared
  workstation is enough. These credentials usually carry far more power
  than IAM admin, such as realm management or domain-wide delegation.
  The audit log records which settings changed, but the secret is gone by
  then.
- **Fix:**
  - Mark destination fields, for example with a `Field(...,
    guards_secrets=True)` flag on `base_url`, `host`, `security` and
    `allow_http`.
  - In `ConnectionForm.clean()`, when one of them changes on a connection
    with saved secrets, require every secret field to be entered again. The
    error could read: "Enter the secrets again when you change where they
    are sent."
  - Update the form tests.
- **Second-order effect:** admins re-enter credentials when they move a
  connection to a new URL. That is a rare action, and the extra step is
  the point.

---

## Low / informational

### F-4: OIDC token checks are incomplete

- **Location:** `iam/auth.py:156-167`. The library is
  `mozilla_django_oidc/auth.py:200-230` and `:270-282`.
- **Evidence:** the override correctly adds `iss` and `aud` checks, but
  neither the library nor the app checks the ID token's `exp`/`iat`. The
  user decision uses claims from the **userinfo** response: `sub`, `email`,
  `email_verified` and groups. Nobody compares the userinfo `sub` with the
  verified ID token's `sub`. OIDC Core §3.1.3.7 and §5.3.2 require both
  checks.
- **Impact:** low. Both tokens come straight from the configured provider
  over TLS on the back channel, with PKCE and nonce. Exploiting this would
  need a compromised provider or TLS path.
- **Fix:**
  - In `verify_token`, refuse a token with a missing or past `exp`, allowing
    a small leeway.
  - Override `get_userinfo` to raise `SuspiciousOperation` when
    `userinfo["sub"] != payload["sub"]`.

### F-5: Provider-side role removal applies only at the next sign-in

- **Location:** `config/settings.py:159` (`SESSION_COOKIE_AGE`, default
  12 h) and `iam/auth.py:207-226`.
- **Evidence:** group-claim roles, and turning off a user whose role came
  from the provider, are evaluated only in `update_user` at sign-in.
  Removing someone from the IdP admin group, or disabling them there, does
  not end an IAM session that is already open. Changes made in the app
  apply at once, because `get_user` and `has_role` re-check `is_active` and
  `role` on every request.
- **Fix (optional):**
  - Document this.
  - Recommend a shorter `SESSION_HOURS` where admins get their role from
    group claims.
  - Or add a periodic silent re-authentication, such as mozilla-django-oidc's
    `SessionRefresh` middleware with `prompt=none`.

### F-6: Approvers can act on privileged people without an admin

- **Location:**
  - `iam/forms.py:15-32` (`PersonForm` includes `personal_email`)
  - `iam/views/people.py:111-135` (`person_edit`, `@approver_required`)
  - `iam/jobs.py:722-747` (`deliver_initial_password`)
  - `iam/lifecycle.py:101-102` and `iam/lifecycle.py:140-145`
- **Evidence:**
  - An approver can change any person's `personal_email`. The next new
    account's initial password for that person then goes to that address.
    The `credentials.sent` audit event doesn't name the recipient.
  - An approver can start offboarding for the person linked to an admin app
    user, which turns that admin off at once. Doing this to every admin
    leaves only `createadmin` on the server as a way back in.
- **Impact:** insider risk inside the approver role. Both actions are
  audited, so this is about trust boundaries, not a bypass.
- **Fix (decide per trust model):**
  - Record the masked recipient (`a***@example.invalid`) in
    `credentials.sent`.
  - Consider requiring an admin to edit contact fields or start offboarding
    for a person linked to an app user whose role is higher than the actor's.

### F-7: The health token is compared with `==`

- **Location:** `iam/views/base.py:64`.
- **Evidence:** `token == settings.HEALTHCHECK_TOKEN` is not a
  constant-time comparison. The token only reveals the check states and
  the version, so the impact is negligible.
- **Fix:** `hmac.compare_digest(token.encode(), settings.HEALTHCHECK_TOKEN.encode())`.

---

## Checked and fine (no action)

- **Settings:**
  - `DEBUG` is only possible with `DEPLOYMENT_ENV=development`.
  - Without `DEBUG`, the app refuses to start unless `SECRET_KEY` (50+
    characters), `ENCRYPTION_KEY` and `ALLOWED_HOSTS` are set.
  - Cookies are Secure and HttpOnly, with `SameSite=Lax`.
  - `X_FRAME_OPTIONS=DENY`, nosniff, referrer policy, upload size limits.
  - CI runs `check --deploy --fail-level WARNING`.
- **Proxy:** `SECURE_PROXY_SSL_HEADER` applies only with
  `TRUST_PROXY_HEADERS=1`. `web` uses `expose`, not `ports`. Whether the
  edge proxy overwrites `X-Forwarded-Proto` can't be seen in the code;
  check it at the proxy.
- **Authorization:**
  - `LoginRequiredMiddleware` covers every view, and each view has a role
    decorator.
  - `has_role` re-checks `is_active`.
  - Admins can't remove their own admin access.
  - Every state change is POST-only with `{% csrf_token %}`, logout
    included.
- **OIDC:**
  - PKCE S256, state and nonce.
  - The discovery issuer is pinned.
  - The library sanitizes `next`.
  - The session key rotates on every sign-in.
  - Email linking needs `email_verified`, and Keycloak accounts the app
    creates have `emailVerified: False`.
  - Dev login needs `DEBUG` and returns 404 otherwise.
- **XSS:** no `|safe`, `autoescape off` or `mark_safe` on data.
  `format_html` in `badge`. Free text goes through `linebreaksbr`, which
  escapes. URL fields allow only `http` and `https`.
- **Injection:** no raw SQL apart from `SELECT 1`. No subprocess. Adapters
  use `quote(..., safe="")` and `path_segment` (which refuses `.` and
  `..`), escape SCIM filters, and use exact-match search with a second
  check in the app.
- **Outbound:** httpx with `follow_redirects=False` and TLS verification on.
  SMTP uses `ssl.create_default_context()`. Keycloak needs HTTPS unless
  `allow_http` is set. Errors never repeat response bodies.
- **Accounts:** `run_job` checks `other_owner` before an adapter changes
  anything, and `record_job_result` checks again.
- **Supply chain:** the Docker base images and every GitHub Action are
  pinned by digest or SHA. CI uses `contents: read` and
  `persist-credentials: false`. The container runs as a non-root user.

## Non-security bugs seen during the review

- **CSP blocks inline styles.** `style-src 'self'` (`iam/middleware.py:20`)
  blocks the 14 `style="..."` attributes in `iam/templates/`, so those
  styles never apply. Move them into `app.css`. Don't loosen the CSP.
- **A non-numeric team filter returns 500.** `/people/?team=abc` raises
  `ValueError` at `iam/views/people.py:31-32`. Only filter when
  `team.isdigit()`, as `job_list` does.
