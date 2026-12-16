-- An emergency identity is a separate, single-use enrollment. The two
-- signing keys and the provider credential are pinned when it is armed.
ALTER TABLE bundled_reserve
  ADD UNIQUE (actor),
  ADD COLUMN fingerprints text[] NOT NULL CHECK (cardinality(fingerprints)=2 AND fingerprints[1]<>fingerprints[2]),
  ADD COLUMN passkey text NOT NULL CHECK (passkey ~ '^[0-9]{1,32}$'),
  ADD COLUMN challenge uuid UNIQUE,
  ADD COLUMN deadline timestamptz,
  ADD COLUMN opened_xid xid8,
  ADD CHECK ((challenge IS NULL) = (deadline IS NULL)),
  ADD CHECK ((nonce IS NULL) = (opened IS NULL) AND (nonce IS NULL) = (expires IS NULL)
    AND (nonce IS NULL) = (signatures IS NULL) AND (nonce IS NULL) = (opened_xid IS NULL)),
  ADD CHECK (nonce IS NULL OR (nonce=challenge AND expires=deadline AND expires>opened));
CREATE UNIQUE INDEX bundled_one_reserve ON bundled_reserve(recipient) WHERE closed IS NULL;

-- Only the transaction that consumes the permit can activate a reserve.
-- An account edit cannot make it a normal administrator or redirect recovery.
CREATE FUNCTION bundled_reserve_user() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p bundled_reserve;
BEGIN
  SELECT * INTO p FROM bundled_reserve
    WHERE actor=OLD.id OR (recipient=OLD.id AND closed IS NULL) FOR SHARE;
  IF FOUND THEN
    IF TG_OP='DELETE' OR (OLD.id,OLD.oidc_subject,OLD.role,OLD.role_source)
       IS DISTINCT FROM (NEW.id,NEW.oidc_subject,NEW.role,NEW.role_source)
      THEN RAISE EXCEPTION 'Reserved identity'; END IF;
    IF p.actor=OLD.id AND NEW.is_active AND NOT OLD.is_active AND
       (p.closed IS NOT NULL OR p.opened_xid IS DISTINCT FROM pg_current_xact_id()
        OR p.expires IS NULL OR p.expires<=clock_timestamp())
      THEN RAISE EXCEPTION 'Missing custody approval'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bundled_reserve_user BEFORE DELETE OR UPDATE OF id,oidc_subject,role,role_source,is_active
  ON iam_user FOR EACH ROW EXECUTE FUNCTION bundled_reserve_user();

CREATE FUNCTION bundled_reserve_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT FROM bundled_reserve WHERE actor=OLD.id OR (recipient=OLD.id AND closed IS NULL))
    THEN RAISE EXCEPTION 'Reserved binding'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bundled_reserve_binding BEFORE DELETE OR UPDATE OF id,issuer,subject
  ON bundled_bindings FOR EACH ROW EXECUTE FUNCTION bundled_reserve_binding();

-- Do not turn the dedicated credential into an app grant or a recovery target.
CREATE FUNCTION bundled_reserve_deny() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS(SELECT FROM bundled_reserve WHERE subject=NEW.subject)
    THEN RAISE EXCEPTION 'Reserved identity'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION bundled_reserve_deny FROM PUBLIC;
CREATE TRIGGER bundled_reserve_grant BEFORE INSERT OR UPDATE ON bundled_assignments
  FOR EACH ROW EXECUTE FUNCTION bundled_reserve_deny();
CREATE TRIGGER bundled_reserve_recovery BEFORE INSERT OR UPDATE ON bundled_recoveries
  FOR EACH ROW EXECUTE FUNCTION bundled_reserve_deny();
CREATE TRIGGER bundled_reserve_code BEFORE INSERT OR UPDATE ON bundled_codes
  FOR EACH ROW EXECUTE FUNCTION bundled_reserve_deny();

-- Normal deactivation queues provider withdrawal at commit. A reserve
-- cancelled before its first activation was already inactive in IAM.
CREATE FUNCTION bundled_close_reserve(requested text, automatic boolean)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE p bundled_reserve;
BEGIN
  UPDATE bundled_reserve SET closed=clock_timestamp()
    WHERE subject=requested AND closed IS NULL AND (NOT automatic OR expires<=clock_timestamp())
    RETURNING * INTO p;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM iam_session WHERE user_id=p.actor;
  UPDATE iam_user SET is_active=false WHERE id=p.actor AND oidc_subject=p.subject AND is_active;
  IF NOT FOUND THEN
    INSERT INTO bundled_revocations (issuer,subject)
      SELECT issuer,subject FROM bundled_staff WHERE id=p.actor AND subject=p.subject
      ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO iam_auditevent (actor_label,action,summary,target_type,target_id,details,created_at)
    VALUES (CASE WHEN automatic THEN 'Worker' ELSE 'operator' END,'bundled.reserve.closed',
      'Closed emergency access','user',p.actor::text,jsonb_build_object('recipient',p.recipient),now());
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION bundled_close_reserve FROM PUBLIC;

-- The queue worker may close expired windows only. Session expiry is
-- enforced independently by bundled_reserve_session, even if the worker stops.
CREATE FUNCTION bundled_expire_reserves() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE requested text;
BEGIN
  FOR requested IN SELECT subject FROM bundled_reserve
    WHERE closed IS NULL AND expires<=clock_timestamp() FOR UPDATE SKIP LOCKED LOOP
    PERFORM bundled_close_reserve(requested,true);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION bundled_expire_reserves FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bundled_expire_reserves TO bundled_revoker;

-- Migrations run as the owner. Web and worker may manage IAM data but
-- cannot change schemas, withdrawal state, approvals or enrollment tickets.
CREATE ROLE bundled_runtime LOGIN PASSWORD :'runtime';
CREATE FUNCTION bundled_refresh_runtime() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tableowner=current_user AND
    (left(tablename,4)='iam_' OR tablename IN ('switcher_pairs','native_artifact'))
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO bundled_runtime', t);
  END LOOP;
  FOR t IN SELECT sequencename FROM pg_sequences WHERE schemaname='public'
    AND sequenceowner=current_user AND left(sequencename,4)='iam_'
  LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE public.%I TO bundled_runtime', t);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION bundled_refresh_runtime FROM PUBLIC;
SELECT bundled_refresh_runtime();
GRANT SELECT ON bundled_clients, bundled_staff, bundled_access, bundled_revocations TO bundled_runtime;
GRANT SELECT (actor,recipient,subject,target,opened,closed,expires) ON bundled_reserve TO bundled_runtime;
GRANT SELECT, INSERT(user_id,subject,login), UPDATE(iam_access) ON bundled_accounts TO bundled_runtime;
GRANT SELECT, INSERT ON bundled_assignments TO bundled_runtime;
GRANT DELETE ON bundled_assignments TO bundled_runtime;
GRANT DELETE, SELECT(user_id,subject,email) ON bundled_provisions TO bundled_runtime;

-- Only the installed triggers may run these cross-role operations.
ALTER FUNCTION bundled_change() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION bundled_activation() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION bundled_reserve_user() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION bundled_reserve_session() SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION bundled_change(), bundled_activation(), bundled_reserve_user(),
  bundled_reserve_session() FROM PUBLIC;


-- Keep past approvals as audit evidence. Only the current withdrawal
-- can block a restore or a change to the staff binding.
CREATE VIEW bundled_open_recoveries AS
  SELECT w.issuer,w.subject,w.target,w.revision FROM bundled_revocations w
    JOIN bundled_recoveries h USING(issuer,subject,revision,target)
    WHERE h.confirmed_at IS NULL;
GRANT SELECT ON bundled_open_recoveries TO bundled_runtime;

-- Keep the target disabled. Serialize against both issuance and the final
-- WebAuthn submission, then invalidate the code and queue deactivation again.
CREATE FUNCTION bundled_cancel(origin text, client_id text, cookie_hash text, requested text,
    expected_actor bigint, expected_target bigint, expected_revision bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM bundled_approve(origin,client_id,cookie_hash,requested) a
    WHERE a.actor=expected_actor AND a.target=expected_target AND a.revision=expected_revision
    AND NOT EXISTS (SELECT FROM bundled_reserve p WHERE p.actor=a.actor))
  THEN RETURN false; END IF;
  UPDATE bundled_revocations w SET revision=w.revision+1, pending=true, attempts=0
    WHERE w.issuer=origin AND w.subject=requested AND w.target=expected_target
      AND w.revision=expected_revision AND NOT w.pending
      AND EXISTS (SELECT FROM bundled_open_recoveries h
        WHERE h.issuer=w.issuer AND h.subject=w.subject AND h.revision=w.revision);
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM bundled_codes WHERE subject=requested;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION bundled_cancel FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bundled_cancel TO bundled_runtime;
