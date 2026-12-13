import { eq } from "drizzle-orm";
import { users, sessions, staffRevisions, type StaffBinding, type StaffPolicy } from "../db/schema";
import { q } from "../db/tx";

/** Caller holds the staff mapping and app user locks inside a transaction. */
export async function activate(policy: StaffPolicy, links: StaffBinding[], previousId?: string | null) {
  // The unique subject column stores only the live assignment. Historical
  // revisions retain the old mappings so replacement and rollback are reviewed.
  await q().update(users).set({ oidcSubject: null, directoryExpiresAt: null });
  for (const link of links) {
    await q()
      .update(users)
      .set({
        oidcSubject: link.subject,
        role: link.role,
        roleSource: policy.mode === "groups" ? "provider" : "local",
      })
      .where(eq(users.id, link.userId));
  }
  await q().delete(sessions);
  const [revision] = await q()
    .insert(staffRevisions)
    .values({ policy, links, previousId })
    .returning({ id: staffRevisions.id });
  return revision!.id;
}
