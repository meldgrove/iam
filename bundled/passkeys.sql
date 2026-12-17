-- Also applied by the migration process to existing bundled installations.
-- First enrollment and recovery have no owner session. An additional key
-- requires the same live session at issuance, code exchange and submission.
ALTER TABLE bundled_codes ADD COLUMN IF NOT EXISTS owner_session text;

CREATE OR REPLACE FUNCTION bundled_key_owner(cookie_hash text, requested text)
RETURNS TABLE (issuer text, client text, claims text, recent boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.issuer, a.client, split_part(s.id_token,'.',2),
    s.created_at > clock_timestamp() - interval '5 minutes'
  FROM iam_session s
  JOIN iam_staff_revision r ON r.active AND r.id=s.staff_revision
  JOIN iam_user u ON u.id=s.user_id AND u.is_active AND u.oidc_subject=requested
  JOIN bundled_accounts b ON b.user_id=u.id AND b.subject=requested
  JOIN bundled_access a ON a.subject=requested
  WHERE s.id=cookie_hash AND s.expires_at>clock_timestamp()
    AND (CASE WHEN s.personal THEN u.person_id IS NULL OR EXISTS (
      SELECT FROM iam_person p WHERE p.id=u.person_id AND p.status='active')
      ELSE b.iam_access END)
    AND NOT EXISTS (SELECT FROM bundled_open_recoveries h WHERE h.subject=requested)
  FOR SHARE OF s,r,u,b
$$;
REVOKE ALL ON FUNCTION bundled_key_owner FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bundled_key_owner TO bundled_recovery;

CREATE OR REPLACE FUNCTION bundled_step(old_hash text, next_hash text)
RETURNS TABLE (subject_id text, key_id text, creation jsonb, remaining integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE item bundled_codes;
BEGIN
  SELECT * INTO item FROM bundled_codes
    WHERE CASE WHEN next_hash IS NULL THEN ticket=old_hash ELSE code=old_hash END;
  IF NOT FOUND THEN RETURN; END IF;
  IF item.owner_session IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(item.subject,0));
    IF NOT EXISTS (SELECT FROM bundled_key_owner(item.owner_session, item.subject)) THEN RETURN; END IF;
  ELSIF NOT EXISTS (SELECT FROM bundled_staff WHERE subject=item.subject)
    OR NOT bundled_handoff(
    (SELECT policy->>'issuer' FROM iam_staff_revision WHERE active),
    item.subject, item.passkey) THEN RETURN; END IF;
  IF next_hash IS NULL THEN
    DELETE FROM bundled_codes WHERE ticket=old_hash AND expires>clock_timestamp() RETURNING * INTO item;
  ELSE
    UPDATE bundled_codes SET code=NULL,ticket=next_hash
      WHERE code=old_hash AND expires>clock_timestamp() RETURNING * INTO item;
  END IF;
  IF FOUND THEN RETURN QUERY SELECT item.subject,item.passkey,item.options,
    greatest(0, floor(extract(epoch FROM item.expires-clock_timestamp())*1000)::integer); END IF;
END $$;
REVOKE ALL ON FUNCTION bundled_step FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bundled_step TO bundled_enroll;
