-- Installed on a fresh project after migrations, including a reviewed native restore.
-- The two logins have no direct access to staff profiles or app sessions.
CREATE ROLE bundled_reader LOGIN PASSWORD :'reader';
CREATE ROLE bundled_revoker LOGIN PASSWORD :'revoker';

CREATE TABLE bundled_revocations (
  issuer text NOT NULL,
  subject text NOT NULL CHECK (subject ~ '^[0-9]{1,32}$'),
  revision bigint NOT NULL DEFAULT 1,
  pending boolean NOT NULL DEFAULT true,
  attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (issuer, subject)
);

CREATE VIEW bundled_staff AS
  SELECT r.policy->>'issuer' AS issuer, r.policy->>'clientId' AS client,
    u.id, u.oidc_subject AS subject, u.is_active
  FROM iam_staff_revision r
  CROSS JOIN LATERAL jsonb_array_elements(r.links) AS link
  JOIN iam_user u ON u.id = (link->>'userId')::bigint AND u.oidc_subject = link->>'subject'
  WHERE r.active AND r.policy ? 'bundled' AND r.policy->>'mode' = 'local' AND NOT (r.policy ? 'native')
    AND u.role_source = 'local';

-- Keep the previous approved bindings independent of the user and revision
-- rows. The staff CLI clears and restores subjects within one transaction.
CREATE TABLE bundled_bindings AS SELECT issuer, subject, id, is_active FROM bundled_staff;
ALTER TABLE bundled_bindings ADD PRIMARY KEY (issuer, subject);

CREATE FUNCTION bundled_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Serialize comparisons. Only the first deferred call for a roster change
  -- sees a difference, even when both tables changed many times.
  LOCK TABLE bundled_bindings IN EXCLUSIVE MODE;
  INSERT INTO bundled_revocations (issuer, subject)
    SELECT b.issuer, b.subject
    FROM bundled_bindings b LEFT JOIN bundled_staff s USING (issuer, subject, id)
    WHERE s.id IS NULL OR (b.is_active AND NOT s.is_active)
  ON CONFLICT (issuer, subject) DO UPDATE
    SET revision = bundled_revocations.revision + 1, pending = true, attempts = 0;

  -- A disabled user can keep the same link. Neither reactivation nor a
  -- transfer to another user may bypass an outstanding withdrawal.
  IF EXISTS (
    SELECT FROM bundled_staff s JOIN bundled_revocations r USING (issuer, subject)
      LEFT JOIN bundled_bindings b USING (issuer, subject, id)
    WHERE r.pending AND (s.is_active OR b.id IS NULL)
  ) THEN
    RAISE EXCEPTION 'Provider withdrawal still pending';
  END IF;

  MERGE INTO bundled_bindings b USING bundled_staff s
    ON b.issuer = s.issuer AND b.subject = s.subject AND b.id = s.id
    WHEN MATCHED AND b.is_active <> s.is_active THEN UPDATE SET is_active = s.is_active
    WHEN NOT MATCHED BY TARGET THEN INSERT VALUES (s.issuer, s.subject, s.id, s.is_active)
    WHEN NOT MATCHED BY SOURCE THEN DELETE;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER bundled_user_change
  AFTER INSERT OR DELETE OR UPDATE OF id, oidc_subject, is_active, role_source ON iam_user
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bundled_change();
CREATE CONSTRAINT TRIGGER bundled_revision_change
  AFTER INSERT OR DELETE OR UPDATE OF active, policy, links ON iam_staff_revision
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bundled_change();

-- A cold reserve identity may sign in to IAM only in its single approved
-- window. Its sessions end with the window even if the operator stops.
CREATE TABLE bundled_reserve (
  subject text PRIMARY KEY, target text NOT NULL CHECK (subject <> target),
  actor bigint NOT NULL, recipient bigint NOT NULL CHECK (recipient <> actor),
  nonce uuid UNIQUE, signatures text[], opened timestamptz, expires timestamptz, closed timestamptz,
  CHECK (nonce IS NULL OR (cardinality(signatures)=2 AND expires <= opened + interval '5 minutes'))
);
CREATE FUNCTION bundled_reserve_session() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE permit bundled_reserve;
BEGIN
  SELECT p.* INTO permit FROM bundled_reserve p WHERE p.actor=NEW.user_id FOR SHARE;
  IF FOUND THEN
    IF permit.closed IS NOT NULL OR permit.expires IS NULL OR permit.expires <= clock_timestamp()
      OR NOT EXISTS (SELECT FROM bundled_staff WHERE id=permit.actor AND subject=permit.subject)
      THEN RAISE EXCEPTION 'No emergency approval'; END IF;
    NEW.expires_at := least(NEW.expires_at,permit.expires);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bundled_reserve_session BEFORE INSERT OR UPDATE ON iam_session
  FOR EACH ROW EXECUTE FUNCTION bundled_reserve_session();

CREATE VIEW bundled_access AS
  SELECT s.issuer, s.client, s.subject, concat(s.id, ':', coalesce(r.revision, 0)) AS version
  FROM bundled_staff s LEFT JOIN bundled_revocations r USING (issuer, subject)
  WHERE s.is_active AND NOT coalesce(r.pending, false)
    AND NOT EXISTS (SELECT FROM bundled_reserve WHERE subject=s.subject OR actor=s.id);

GRANT SELECT ON bundled_access TO bundled_reader;
CREATE ROLE bundled_gate LOGIN PASSWORD :'gate';
GRANT SELECT, UPDATE (attempts) ON bundled_revocations TO bundled_revoker;
GRANT SELECT, UPDATE (pending) ON bundled_revocations TO bundled_gate;
