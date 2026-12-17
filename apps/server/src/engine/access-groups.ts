import { sql } from "drizzle-orm";
import { config } from "../config";
import { today } from "../core/time";
import { q } from "../db/tx";

// Use exactly the same membership test for account jobs, drift, reviews and
// sign-in. An end date includes that day, even before the worker catches up.
export const memberships = () => sql`(
  SELECT s.id,s.group_id,s.person_id,s.until,'Direct' AS via, s.id::text AS path
    FROM iam_access_source s WHERE s.person_id IS NOT NULL AND (s.until IS NULL OR s.until>=${today()})
  UNION ALL
  SELECT s.id,s.group_id,p.id,NULL,'Profile · ' || f.name,concat(s.id,'/',p.access_profile_id)
    FROM iam_access_source s JOIN iam_accessprofile f ON f.id=s.profile_id
    JOIN iam_person p ON p.access_profile_id=f.id
  UNION ALL
  SELECT s.id,s.group_id,m.person_id,NULL,'Team · ' || t.name,concat(s.id,'/',m.id)
    FROM iam_access_source s JOIN iam_team t ON t.id=s.team_id
    JOIN iam_person_teams m ON m.team_id=t.id
)`;

export async function membershipsOf(personId: number) {
  return (
    await q().execute<{ id: number; name: string; via: string; until: string | null }>(sql`
    SELECT g.id,g.name,m.via,m.until::text FROM ${memberships()} m
    JOIN iam_access_group g ON g.id=m.group_id WHERE m.person_id=${personId}
    ORDER BY g.name,m.via`)
  ).rows;
}

// Until an app is reviewed, keep its existing assignments. Independent
// operators without a managed person always use individual approval. The
// bundled_access view also checks withdrawals and emergency identities.
// After recovery a new explicit approval is required even with a matching rule.
export const assignments = () => sql`
 SELECT a.* FROM (
 SELECT b.subject,c.app,u.person_id,
 CASE WHEN managed THEN rules.labels ELSE old.groups END AS groups,
 CASE WHEN managed THEN concat('rule:',s.version,':',rules.revision,':',old.version)
      ELSE concat(b.user_id,':',old.version) END AS revision
 FROM bundled_accounts b JOIN bundled_access s USING(subject)
 JOIN iam_user u ON u.id=b.user_id AND u.oidc_subject=b.subject
 LEFT JOIN iam_person p ON p.id=u.person_id
 CROSS JOIN bundled_clients c
 LEFT JOIN iam_managed_app a ON a.app=c.app
 CROSS JOIN LATERAL (SELECT a.app IS NOT NULL AND p.id IS NOT NULL AS managed) mode
 LEFT JOIN bundled_assignments old ON old.app=c.app AND old.subject=b.subject
 LEFT JOIN LATERAL (
   SELECT array_agg(DISTINCT label ORDER BY label) FILTER (WHERE label IS NOT NULL) AS labels,
     md5(string_agg(DISTINCT concat(m.path,'/',g.version),',' ORDER BY concat(m.path,'/',g.version))) AS revision
   FROM ${memberships()} m JOIN iam_access_group g ON g.id=m.group_id
   CROSS JOIN LATERAL jsonb_array_elements(g.apps) rule
   LEFT JOIN LATERAL jsonb_array_elements_text(rule->'groups') label ON true
   WHERE m.person_id=p.id AND rule->>'app'=c.app
 ) rules ON managed
 WHERE s.issuer=${config().oidcIssuer} AND s.client=${config().OIDC_CLIENT_ID}
 AND CASE WHEN managed THEN a.client=c.client AND p.status='active' AND rules.revision IS NOT NULL
     AND (old.subject IS NOT NULL OR NOT EXISTS (SELECT FROM bundled_revocations r WHERE r.subject=b.subject))
   ELSE old.subject IS NOT NULL END
 ) a WHERE true`;

export async function signIns(personId?: number) {
  if (!config().IAM_BUNDLED) return [];
  const { rows } = await q().execute<{ person_id: number; app: string; groups: string[] | null }>(sql`
 ${assignments()} AND ${personId ? sql`a.person_id=${personId}` : sql`a.person_id IS NOT NULL`} ORDER BY a.app`);
  return rows.map((row) => ({ personId: row.person_id, app: row.app, groups: row.groups ?? [] }));
}
