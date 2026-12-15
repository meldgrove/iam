-- Only the one-shot recovery command can consume an approval. Its caller
-- supplies a browser cookie, never a claimed role, actor ID or session ID.
CREATE ROLE pilot_recovery LOGIN PASSWORD :'recovery';
CREATE TABLE pilot_recoveries (
  issuer text NOT NULL,
  subject text NOT NULL,
  revision bigint NOT NULL,
  approved_by bigint NOT NULL,
  target bigint NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (issuer, subject, revision),
  CHECK (target <> approved_by)
);

-- Lock the exact IAM session, staff revision and both identities through
-- the provider operation. Return only the payload of the ID token that IAM
-- already validated at sign-in, never the signed token or another session.
CREATE FUNCTION pilot_approve(origin text, client_id text, cookie_hash text, requested text)
RETURNS TABLE (actor_subject text, claims text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH eligible AS (
    SELECT a.id AS actor, a.oidc_subject, t.id AS target_id, w.revision,
      split_part(s.id_token, '.', 2) AS payload
    FROM iam_session s
    JOIN iam_staff_revision r ON r.active AND r.id = s.staff_revision
    JOIN iam_user a ON a.id = s.user_id AND a.is_active AND a.role = 'superadmin'
    JOIN pilot_staff approver ON approver.id = a.id
    JOIN pilot_staff recipient ON recipient.issuer = approver.issuer
    JOIN iam_user t ON t.id = recipient.id AND t.id <> a.id AND NOT t.is_active
    JOIN pilot_revocations w ON w.issuer = recipient.issuer AND w.subject = recipient.subject
    WHERE s.id = cookie_hash AND s.expires_at > clock_timestamp()
      AND s.created_at > clock_timestamp() - interval '5 minutes'
      AND approver.issuer = origin AND approver.client = client_id
      AND recipient.subject = requested AND a.oidc_subject <> requested AND NOT w.pending
    FOR SHARE OF s,r,a,t,w
  ), decision AS (
    INSERT INTO pilot_recoveries (issuer, subject, revision, approved_by, target)
      SELECT origin, requested, revision, actor, target_id FROM eligible
      ON CONFLICT DO NOTHING RETURNING approved_by
  )
  -- A replay by an otherwise eligible approver returns no token payload.
  SELECT oidc_subject, CASE WHEN approved_by IS NOT NULL THEN payload END
    FROM eligible LEFT JOIN decision ON actor = approved_by;
$$;
REVOKE ALL ON FUNCTION pilot_approve FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pilot_approve TO pilot_recovery;
