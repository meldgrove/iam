-- Only the one-shot recovery command can approve key replacement. The
-- enrollment page can check the handoff but cannot read or change the journal.
CREATE ROLE bundled_recovery LOGIN PASSWORD :'recovery';
CREATE ROLE bundled_enroll LOGIN PASSWORD :'enroll';

-- Pin the IAM account at withdrawal, even before the first approval. An
-- unlinked subject later assigned to someone else has no matching withdrawal.
ALTER TABLE bundled_revocations ADD COLUMN target bigint NOT NULL;
CREATE FUNCTION bundled_withdrawn_user() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT id INTO STRICT NEW.target FROM bundled_bindings
    WHERE issuer = NEW.issuer AND subject = NEW.subject;
  RETURN NEW;
END $$;
CREATE TRIGGER bundled_withdrawn_user BEFORE INSERT OR UPDATE OF revision ON bundled_revocations
  FOR EACH ROW EXECUTE FUNCTION bundled_withdrawn_user();

CREATE TABLE bundled_recoveries (
  issuer text NOT NULL,
  subject text NOT NULL,
  revision bigint NOT NULL,
  approved_by bigint NOT NULL,
  target bigint NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A cancelled replacement can leave the disabled subject with no keys.
  original_ids text[] NOT NULL,
  replacement text,
  issued_at timestamptz,
  confirmed_at timestamptz,
  confirmed_by bigint,
  PRIMARY KEY (issuer, subject, revision),
  CHECK (target <> approved_by AND target <> confirmed_by),
  CHECK (replacement <> ALL(original_ids)),
  CHECK (issued_at IS NULL OR replacement IS NOT NULL),
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL)),
  CHECK (confirmed_at IS NULL OR replacement IS NOT NULL)
);
CREATE TABLE bundled_recovery_attempts (
  attempt bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  issuer text NOT NULL,
  subject text NOT NULL,
  revision bigint NOT NULL,
  approved_by bigint NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  proof_hash text NOT NULL,
  supersedes text,
  UNIQUE (issuer, proof_hash),
  FOREIGN KEY (issuer, subject, revision) REFERENCES bundled_recoveries
);
GRANT SELECT, INSERT ON bundled_recoveries, bundled_recovery_attempts TO bundled_recovery;
GRANT UPDATE (replacement, issued_at, confirmed_at, confirmed_by) ON bundled_recoveries TO bundled_recovery;

-- The deferred roster comparison in access.sql also runs on account deletion,
-- mapping changes and staff revisions. Keep the original inactive binding intact
-- until the exact replacement is confirmed or withdrawal supersedes the recovery.
CREATE FUNCTION bundled_guard_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM bundled_recoveries JOIN bundled_revocations USING (issuer,subject,revision,target)
    WHERE issuer = OLD.issuer AND subject = OLD.subject AND target = OLD.id AND confirmed_at IS NULL)
  THEN RAISE EXCEPTION 'Recovery not confirmed'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bundled_guard_binding BEFORE UPDATE OR DELETE ON bundled_bindings
  FOR EACH ROW EXECUTE FUNCTION bundled_guard_binding();

-- Serialize issuance with enrollment, including a finish already in flight.
-- Hold the exact IAM session, staff revision and both identities throughout
-- the provider operation. Return only the payload already validated by IAM.
CREATE FUNCTION bundled_approve(origin text, client_id text, cookie_hash text, requested text)
RETURNS TABLE (actor bigint, actor_subject text, claims text, target bigint, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(requested, 0));
  RETURN QUERY
    SELECT a.id::bigint, a.oidc_subject::text, split_part(s.id_token, '.', 2), t.id::bigint, w.revision
    FROM iam_session s
    JOIN iam_staff_revision r ON r.active AND r.id = s.staff_revision
    JOIN iam_user a ON a.id = s.user_id AND a.is_active AND a.role = 'superadmin'
    JOIN bundled_staff approver ON approver.id = a.id
    JOIN bundled_staff recipient ON recipient.issuer = approver.issuer
    JOIN iam_user t ON t.id = recipient.id AND t.id <> a.id AND NOT t.is_active
    JOIN bundled_revocations w ON w.issuer = recipient.issuer AND w.subject = recipient.subject AND w.target = t.id
    WHERE s.id = cookie_hash AND s.expires_at > clock_timestamp()
      AND s.created_at > clock_timestamp() - interval '5 minutes'
      AND approver.issuer = origin AND approver.client = client_id
      AND recipient.subject = requested AND a.oidc_subject <> requested AND NOT w.pending
      AND NOT EXISTS (SELECT FROM bundled_reserve p WHERE p.actor=a.id
        AND (p.subject<>a.oidc_subject OR p.target<>requested OR p.recipient<>t.id OR p.closed IS NOT NULL OR p.expires IS NULL OR p.expires<=clock_timestamp()))
    FOR SHARE OF s,r,a,t,w;
END $$;
REVOKE ALL ON FUNCTION bundled_approve FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bundled_approve TO bundled_recovery;

CREATE FUNCTION bundled_handoff(origin text, requested text, passkey text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(requested, 0));
  -- Initial setup precedes the first withdrawal. After that, only a current,
  -- unconfirmed, unexpired challenge for this disabled account can pass.
  RETURN NOT EXISTS (SELECT FROM bundled_revocations WHERE issuer = origin AND subject = requested)
    OR EXISTS (
      SELECT FROM bundled_revocations w
      JOIN bundled_recoveries h USING (issuer, subject, revision, target)
      JOIN bundled_staff s USING (issuer, subject)
      WHERE w.issuer = origin AND w.subject = requested AND NOT w.pending
        AND s.id = w.target AND NOT s.is_active AND h.replacement = passkey
        AND h.confirmed_at IS NULL AND h.issued_at > clock_timestamp() - interval '5 minutes'
    );
END $$;
REVOKE ALL ON FUNCTION bundled_handoff FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bundled_handoff TO bundled_enroll;
