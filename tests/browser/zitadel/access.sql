-- Installed only in the empty pilot database after IAM's normal migrations.
-- The two logins have no direct access to staff profiles or app sessions.
CREATE ROLE pilot_reader LOGIN PASSWORD :'reader';
CREATE ROLE pilot_revoker LOGIN PASSWORD :'revoker';

CREATE TABLE pilot_revocations (
  issuer text NOT NULL,
  subject text NOT NULL CHECK (subject ~ '^[0-9]{1,32}$'),
  revision bigint NOT NULL DEFAULT 1,
  pending boolean NOT NULL DEFAULT true,
  attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (issuer, subject)
);

CREATE VIEW pilot_staff AS
  SELECT r.policy->>'issuer' AS issuer, r.policy->>'clientId' AS client,
    u.id, u.oidc_subject AS subject, u.is_active
  FROM iam_staff_revision r
  CROSS JOIN LATERAL jsonb_array_elements(r.links) AS link
  JOIN iam_user u ON u.id = (link->>'userId')::bigint AND u.oidc_subject = link->>'subject'
  WHERE r.active AND r.policy->>'mode' = 'local' AND NOT (r.policy ? 'native')
    AND u.role_source = 'local';

-- Keep the previous approved bindings independent of the user and revision
-- rows. The staff CLI clears and restores subjects within one transaction.
CREATE TABLE pilot_bindings AS SELECT issuer, subject, id, is_active FROM pilot_staff;
ALTER TABLE pilot_bindings ADD PRIMARY KEY (issuer, subject);

CREATE FUNCTION pilot_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Serialize comparisons. Only the first deferred call for a roster change
  -- sees a difference, even when both tables changed many times.
  LOCK TABLE pilot_bindings IN EXCLUSIVE MODE;
  INSERT INTO pilot_revocations (issuer, subject)
    SELECT b.issuer, b.subject
    FROM pilot_bindings b LEFT JOIN pilot_staff s USING (issuer, subject, id)
    WHERE s.id IS NULL OR (b.is_active AND NOT s.is_active)
  ON CONFLICT (issuer, subject) DO UPDATE
    SET revision = pilot_revocations.revision + 1, pending = true, attempts = 0;

  -- A disabled user can keep the same link. Neither reactivation nor a
  -- transfer to another user may bypass an outstanding withdrawal.
  IF EXISTS (
    SELECT FROM pilot_staff s JOIN pilot_revocations r USING (issuer, subject)
      LEFT JOIN pilot_bindings b USING (issuer, subject, id)
    WHERE r.pending AND (s.is_active OR b.id IS NULL)
  ) THEN
    RAISE EXCEPTION 'Provider withdrawal still pending';
  END IF;

  MERGE INTO pilot_bindings b USING pilot_staff s
    ON b.issuer = s.issuer AND b.subject = s.subject AND b.id = s.id
    WHEN MATCHED AND b.is_active <> s.is_active THEN UPDATE SET is_active = s.is_active
    WHEN NOT MATCHED BY TARGET THEN INSERT VALUES (s.issuer, s.subject, s.id, s.is_active)
    WHEN NOT MATCHED BY SOURCE THEN DELETE;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER pilot_user_change
  AFTER INSERT OR DELETE OR UPDATE OF id, oidc_subject, is_active, role_source ON iam_user
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pilot_change();
CREATE CONSTRAINT TRIGGER pilot_revision_change
  AFTER INSERT OR DELETE OR UPDATE OF active, policy, links ON iam_staff_revision
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pilot_change();

CREATE VIEW pilot_access AS
  SELECT s.issuer, s.client, s.subject, concat(s.id, ':', coalesce(r.revision, 0)) AS version
  FROM pilot_staff s LEFT JOIN pilot_revocations r USING (issuer, subject)
  WHERE s.is_active AND NOT coalesce(r.pending, false);

GRANT SELECT ON pilot_access TO pilot_reader;
GRANT SELECT, UPDATE (attempts, pending) ON pilot_revocations TO pilot_revoker;
