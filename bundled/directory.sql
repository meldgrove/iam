-- Dedicated to a new installation. Never applied during a normal IAM upgrade.
-- The web app stores only the digest of each client credential.
CREATE TABLE bundled_clients (
  app text PRIMARY KEY CHECK (app IN ('hub','crm','event','helpdesk','backup')),
  client text NOT NULL UNIQUE,
  digest text NOT NULL UNIQUE CHECK(length(digest)=64)
);
CREATE TABLE bundled_accounts (
  subject text PRIMARY KEY CHECK (subject ~ '^[0-9]{1,32}$'),
  login text NOT NULL UNIQUE,
  user_id bigint NOT NULL UNIQUE REFERENCES iam_user(id) ON DELETE CASCADE,
  iam_access boolean NOT NULL DEFAULT false
);
-- A lost reply from the credential service must not provision the same
-- person twice. Keep the provider ID until IAM commits the binding.
CREATE TABLE bundled_provisions (
  user_id bigint PRIMARY KEY REFERENCES iam_user(id) ON DELETE CASCADE,
  subject text UNIQUE NOT NULL, login text NOT NULL, email text NOT NULL
);
GRANT INSERT,SELECT ON bundled_provisions TO bundled_recovery;

CREATE TABLE bundled_assignments (
  subject text NOT NULL REFERENCES bundled_accounts(subject) ON DELETE CASCADE,
  app text NOT NULL REFERENCES bundled_clients(app),
  groups text[] NOT NULL,
  version bigint GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY (subject,app)
);

-- A server restart, duplicate submission or replacement must not allow a
-- challenge to be used twice. Never store a code or ticket in clear text.
CREATE TABLE bundled_codes (
  subject text PRIMARY KEY CHECK (subject ~ '^[0-9]{1,32}$'),
  passkey text NOT NULL CHECK (passkey ~ '^[0-9]{1,32}$'),
  options jsonb NOT NULL,
  code text UNIQUE,
  ticket text UNIQUE,
  expires timestamptz NOT NULL DEFAULT clock_timestamp()+interval '5 minutes',
  CHECK ((code IS NULL) <> (ticket IS NULL))
);
GRANT INSERT, UPDATE, SELECT ON bundled_codes TO bundled_recovery;

CREATE FUNCTION bundled_step(old_hash text, next_hash text)
RETURNS TABLE (subject_id text, key_id text, creation jsonb, remaining integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE item bundled_codes;
BEGIN
  SELECT * INTO item FROM bundled_codes
    WHERE CASE WHEN next_hash IS NULL THEN ticket=old_hash ELSE code=old_hash END;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM bundled_staff WHERE subject=item.subject)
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

-- Check the actual cookie, actor and target again inside the credential
-- service. Never accept a caller-provided identity, email or provider URL.
CREATE FUNCTION bundled_candidate(origin text, client_id text, cookie_hash text, requested bigint)
RETURNS TABLE (actor_subject text, claims text, subject text, email text, display_name text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.oidc_subject, split_part(s.id_token,'.',2), t.oidc_subject, t.email,t.display_name
  FROM iam_session s JOIN iam_staff_revision r ON r.active AND r.id=s.staff_revision
  JOIN iam_user a ON s.user_id=a.id AND a.is_active AND a.role='superadmin'
  JOIN bundled_staff approver ON approver.id=a.id
  JOIN iam_user t ON t.id=requested AND a.id<>t.id AND t.is_active AND t.role_source='local'
  WHERE s.id=cookie_hash AND s.expires_at>clock_timestamp()
    AND s.created_at>clock_timestamp()-interval '5 minutes'
    AND approver.issuer=origin AND approver.client=client_id
    AND NOT EXISTS (SELECT FROM bundled_reserve p WHERE p.actor IN (a.id,t.id))
    AND NOT EXISTS (SELECT FROM bundled_revocations w WHERE w.subject=t.oidc_subject)
  FOR SHARE OF s,r,a,t
$$;
REVOKE ALL ON FUNCTION bundled_candidate FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bundled_candidate TO bundled_recovery;

-- A completed withdrawal cannot be undone by the ordinary user editor.
CREATE FUNCTION bundled_activation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT OLD.is_active AND NEW.is_active AND OLD.oidc_subject IS NOT NULL AND EXISTS (
   SELECT FROM bundled_revocations w WHERE w.subject=OLD.oidc_subject AND NOT EXISTS (
     SELECT FROM bundled_recoveries h WHERE (h.issuer,h.subject,h.revision,h.target)=
       (w.issuer,w.subject,w.revision,OLD.id) AND h.confirmed_at IS NOT NULL))
 THEN RAISE EXCEPTION 'Passkey recovery required'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bundled_activation BEFORE UPDATE OF is_active ON iam_user
  FOR EACH ROW EXECUTE FUNCTION bundled_activation();

-- A withdrawn subject needs a new, explicit app grant after recovery.
CREATE FUNCTION bundled_clear() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM bundled_assignments WHERE subject=NEW.subject;
 RETURN NEW;
END $$;
CREATE TRIGGER bundled_clear AFTER INSERT OR UPDATE OF revision ON bundled_revocations
  FOR EACH ROW EXECUTE FUNCTION bundled_clear();
