-- On the isolated provider database. ZITADEL 4.22 lists active passkey IDs
-- but omits their public keys, provider hints and successful sign-in times.
-- The control service supplies both the subject and the IDs from that list.
BEGIN;
SELECT 'CREATE ROLE bundled_history LOGIN PASSWORD ' || quote_literal(:'password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='bundled_history') \gexec

CREATE OR REPLACE FUNCTION public.bundled_passkey_history(subject text, ids text[])
RETURNS TABLE(passkey text, credential bytea, public_key bytea, aaguid bytea,
              created_at timestamptz, last_used_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH registered AS MATERIALIZED (
    SELECT e.instance_id, e.payload->>'webAuthNTokenId' AS token, e.payload, e.created_at
    FROM eventstore.events2 e
    WHERE e.aggregate_type='user' AND e.aggregate_id=subject
      AND e.event_type='user.human.passwordless.token.verified'
      AND e.payload->>'webAuthNTokenId'=ANY(ids)
  ), used AS (
    SELECT r.token, r.instance_id, max(s.created_at) AS latest
    FROM registered r JOIN eventstore.events2 s
      ON s.instance_id=r.instance_id AND s.payload->>'webAuthNTokenId'=r.token
    WHERE s.aggregate_type='session' AND s.event_type='user.human.passwordless.token.signcount.changed'
      AND EXISTS (
        SELECT FROM eventstore.events2 u
        WHERE u.instance_id=s.instance_id AND u.aggregate_type='session' AND u.aggregate_id=s.aggregate_id
          AND u.event_type='session.user.checked' AND u.payload->>'userID'=subject
      )
    GROUP BY r.token, r.instance_id
  )
  SELECT r.token, decode(r.payload->>'keyId','base64'), decode(r.payload->>'publicKey','base64'),
         decode(r.payload->>'aaguid','base64'), r.created_at, used.latest
  FROM registered r LEFT JOIN used USING (token,instance_id)
$$;
REVOKE ALL ON FUNCTION public.bundled_passkey_history FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bundled_passkey_history TO bundled_history;
COMMIT;
