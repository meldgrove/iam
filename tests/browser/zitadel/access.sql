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

-- Capture a disablement in the same commit, even if both consumers are down.
CREATE FUNCTION pilot_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE origin text;
BEGIN
  SELECT issuer INTO origin FROM pilot_staff WHERE id = NEW.id;
  -- Without a current link the local disable still has to work. Never
  -- guess a provider identity from an old link or an email address.
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF NOT NEW.is_active THEN
    INSERT INTO pilot_revocations (issuer, subject) VALUES (origin, NEW.oidc_subject)
    ON CONFLICT (issuer, subject) DO UPDATE
      SET revision = pilot_revocations.revision + 1, pending = true, attempts = 0;
  ELSIF EXISTS (SELECT FROM pilot_revocations WHERE issuer = origin
                AND subject = NEW.oidc_subject AND pending) THEN
    RAISE EXCEPTION 'Provider withdrawal still pending';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pilot_change AFTER UPDATE OF is_active ON iam_user FOR EACH ROW
  WHEN (NEW.oidc_subject IS NOT NULL AND OLD.is_active <> NEW.is_active)
  EXECUTE FUNCTION pilot_change();

CREATE VIEW pilot_access AS
  SELECT s.issuer, s.client, s.subject, concat(s.id, ':', coalesce(r.revision, 0)) AS version
  FROM pilot_staff s LEFT JOIN pilot_revocations r USING (issuer, subject)
  WHERE s.is_active AND NOT coalesce(r.pending, false);

GRANT SELECT ON pilot_access TO pilot_reader;
GRANT SELECT, UPDATE (attempts, pending) ON pilot_revocations TO pilot_revoker;
