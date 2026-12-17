-- Each disposable app database belongs to one fixed client and issuer.
-- The listener can end a session but cannot select, start or extend one.
CREATE ROLE pilot_logout LOGIN PASSWORD :'logout';
CREATE TABLE pilot_logouts (
  sid text PRIMARY KEY CHECK (sid ~ '^[0-9]{1,32}$'),
  event_id text NOT NULL UNIQUE,
  received timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION pilot_logout(requested text, event text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(requested,0));
  INSERT INTO pilot_logouts VALUES (requested,event) ON CONFLICT DO NOTHING;
  IF FOUND THEN DELETE FROM app_sessions WHERE app_sid=requested; END IF;
END $$;
REVOKE ALL ON FUNCTION pilot_logout FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pilot_logout TO pilot_logout;

-- IAM and Hub use ordinary OIDC. Cap the session from the authentication
-- in the verified exchange. The four native clients already cap auth_time.
CREATE FUNCTION pilot_limit(claims jsonb, requested text) RETURNS timestamptz
LANGUAGE plpgsql AS $$
DECLARE authenticated timestamptz := to_timestamp((claims->>'auth_time')::bigint);
BEGIN
  IF (claims->>'sid') IS DISTINCT FROM requested OR NOT coalesce((claims->'amr') @> '["mfa"]',false)
    OR authenticated IS NULL OR authenticated > now()+interval '30 seconds'
    OR authenticated+interval '12 hours'<=clock_timestamp()
  THEN RAISE EXCEPTION 'No current passkey authentication'; END IF;
  RETURN least(authenticated+interval '12 hours',now()+interval '15 minutes');
END $$;

CREATE FUNCTION pilot_bound() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payload text; claims jsonb;
BEGIN
  IF TG_OP='UPDATE' AND OLD.app_sid IS NOT NULL THEN
    IF NEW.app_sid IS DISTINCT FROM OLD.app_sid THEN RAISE EXCEPTION 'Session identity changed'; END IF;
    IF TG_ARGV[0] IN ('iam','hub') THEN
      NEW.expires_at := least(OLD.expires_at,NEW.expires_at);
    END IF;
    RETURN NEW;
  END IF;
  IF TG_ARGV[0] IN ('iam','hub') THEN
    IF TG_ARGV[0]='iam' THEN
      NEW.id_token := pilot_token(NEW.id_token);
      payload := split_part(NEW.id_token,'.',2);
    ELSE
      SELECT split_part(id_token,'.',2) INTO STRICT payload FROM accounts
        WHERE user_id=NEW.user_id AND provider_id='oidc';
    END IF;
    claims := convert_from(decode(translate(payload,'-_','+/')||repeat('=',(4-length(payload)%4)%4),'base64'),'UTF8')::jsonb;
    IF TG_ARGV[0]='iam' THEN NEW.app_sid := claims->>'sid'; END IF;
    NEW.expires_at := least(NEW.expires_at, pilot_limit(claims, NEW.app_sid));
  END IF;
  -- CRM and Helpdesk insert an unbound row before completing the
  -- exchange. They issue a cookie only after the binding update succeeds.
  IF TG_OP='INSERT' AND TG_ARGV[0] IN ('crm','helpdesk') AND NEW.app_sid IS NULL THEN RETURN NEW; END IF;
  IF NEW.app_sid IS NULL OR NEW.app_sid !~ '^[0-9]{1,32}$' THEN RAISE EXCEPTION 'Missing session'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.app_sid,0));
  IF EXISTS (SELECT FROM pilot_logouts WHERE sid=NEW.app_sid) THEN RAISE EXCEPTION 'Session ended'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pilot_bound BEFORE INSERT OR UPDATE ON app_sessions
  FOR EACH ROW EXECUTE FUNCTION pilot_bound('app_name');

-- A recent exchange or silent SSO cannot move this cutoff forward.
DO $$
DECLARE proof jsonb := jsonb_build_object('sid','1','amr','["mfa"]'::jsonb);
BEGIN
  IF pilot_limit(proof || jsonb_build_object('auth_time', floor(extract(epoch FROM now()))-43140),'1')
    > now()+interval '60 seconds' THEN RAISE EXCEPTION 'Extended authentication'; END IF;
  BEGIN
    PERFORM pilot_limit(proof || jsonb_build_object('auth_time', floor(extract(epoch FROM now()))-43200),'1');
    RAISE EXCEPTION 'Stale SSO accepted';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'No current passkey authentication' THEN RAISE; END IF;
  END;
END $$;
