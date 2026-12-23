import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/client";
import { jobs, people, sessions, tasks, users } from "../db/schema";
import { approveJob, cancelTask, completeTask, rejectJob, retryJob } from "./jobs";
import { startWorkflow } from "./lifecycle";
import {
  makeConnection,
  makePerson,
  makeProfile,
  makeTeam,
  makeUser,
  standardSetup,
  useEngineFixtures,
} from "../test/fixtures";
import { request, signInWithTestHeader } from "../test/helpers";

describe("people with a higher role in this app", () => {
  useEngineFixtures();
  let restore: () => void;
  beforeAll(() => {
    restore = signInWithTestHeader();
  });
  afterAll(() => restore());

  it("are changed only by someone with that role, in every workflow", async () => {
    const { person } = await standardSetup();
    await getDb().update(people).set({ status: "active" }).where(eq(people.id, person.id));
    await makeUser("admin", "ada@example.invalid", { personId: person.id });
    const approver = await makeUser("approver");
    await expect(startWorkflow(person.id, "access_update", { actor: approver })).rejects.toThrow(
      "Ada Lovelace is an admin of this app. Only someone with that role can start the access update.",
    );
    await expect(startWorkflow(person.id, "offboarding", { actor: approver })).rejects.toThrow(
      "Only someone with that role can start the offboarding.",
    );
    const admin = await makeUser("admin", "boss@example.invalid");
    expect((await startWorkflow(person.id, "access_update", { actor: admin })).kind).toBe("access_update");
  });

  it("keep their jobs and tasks from everyone else when they are superadmins", async () => {
    const { person } = await standardSetup();
    const owner = await makeUser("superadmin", "ada@example.invalid", { personId: person.id });
    const admin = await makeUser("admin", "boss@example.invalid");
    const workflow = await startWorkflow(person.id, "onboarding", { actor: owner });
    const [job] = await getDb().select().from(jobs).where(eq(jobs.workflowId, workflow.id));
    const newTask = async (personId: number | null) =>
      (await getDb().insert(tasks).values({ kind: "change", title: "Do it", personId }).returning())[0]!.id;
    const task = await newTask(person.id);
    const jobsOnly = "Only superadmins can manage a superadmin's jobs.";
    const tasksOnly = "Only superadmins can manage a superadmin's tasks.";
    for (const change of [retryJob, approveJob, rejectJob])
      await expect(change(job!.id, { actor: admin })).rejects.toThrow(jobsOnly);
    for (const change of [completeTask, cancelTask])
      await expect(change(task, { actor: admin })).rejects.toThrow(tasksOnly);
    for (const path of ["retry", "approve", "reject"]) {
      const { status, body } = await request("POST", `/api/v1/jobs/${job!.id}/${path}`, {
        user: admin,
        body: {},
      });
      expect([status, body.error.code, body.error.message]).toEqual([403, "forbidden", jobsOnly]);
    }
    const [after] = await getDb().select().from(jobs).where(eq(jobs.id, job!.id));
    expect(after!.status).toBe("queued");
    await completeTask(task, { actor: owner });
    // A task about nobody has no one to protect.
    await completeTask(await newTask(null), { actor: admin });
  });

  it("are protected by their work email when the app user is not linked", async () => {
    const { person } = await standardSetup();
    await getDb().update(people).set({ status: "active" }).where(eq(people.id, person.id));
    const unlinked = await makeUser("admin", "Ada@Example.invalid");
    const approver = await makeUser("approver");
    for (const kind of ["access_update", "offboarding"] as const) {
      await expect(startWorkflow(person.id, kind, { actor: approver })).rejects.toThrow(
        "Ada Lovelace is an admin of this app.",
      );
    }
    // One that is off, or someone else's, protects nobody.
    await getDb().update(users).set({ isActive: false }).where(eq(users.id, unlinked.id));
    expect((await startWorkflow(person.id, "access_update", { actor: approver })).kind).toBe("access_update");
    const other = await makePerson({ firstName: "Alan", lastName: "T", workEmail: "alan@example.invalid" });
    await getDb().update(users).set({ isActive: true, personId: other.id }).where(eq(users.id, unlinked.id));
    expect((await startWorkflow(person.id, "access_update", { actor: approver })).kind).toBe("access_update");
  });

  it("keep an app user that is not linked at offboarding, and a task asks about it", async () => {
    const { person } = await standardSetup();
    await getDb().update(people).set({ status: "active" }).where(eq(people.id, person.id));
    const unlinked = await makeUser("admin", "ada@example.invalid");
    const admin = await makeUser("admin", "boss@example.invalid");
    await startWorkflow(person.id, "offboarding", { actor: admin });
    const [user] = await getDb().select().from(users).where(eq(users.id, unlinked.id));
    expect(user!.isActive).toBe(true);
    const open = () =>
      getDb()
        .select()
        .from(tasks)
        .where(and(eq(tasks.personId, person.id), isNull(tasks.jobId), eq(tasks.status, "open")));
    const [task, ...more] = await open();
    expect(more).toEqual([]);
    expect(task).toMatchObject({
      kind: "change",
      title: "Check the app user ada@example.invalid of Ada Lovelace",
    });
    expect(task!.instructions).toContain("Admin › Users and roles");
    // Offboarding again asks once.
    await startWorkflow(person.id, "offboarding", { actor: admin });
    expect(await open()).toHaveLength(1);
    const done = await request("POST", `/api/v1/tasks/${task!.id}/complete`, { user: admin, body: {} });
    expect(done.status).toBe(200);
  });

  it("do not lose their work email to a person someone with a lower role adds or edits", async () => {
    const { person, profile } = await standardSetup();
    await makeUser("admin", "Boss@Example.invalid");
    const approver = await makeUser("approver");
    const form = {
      firstName: "Alan",
      lastName: "Turing",
      workEmail: "boss@example.invalid",
      personalEmail: "",
      username: "",
      jobTitle: "",
      personType: "employee",
      teamIds: [],
      managerId: null,
      accessProfileId: profile.id,
      startDate: null,
      endDate: "2030-01-01",
      notes: "",
    };
    for (const [method, url] of [
      ["POST", "/api/v1/people"],
      ["PUT", `/api/v1/people/${person.id}`],
    ] as const) {
      const refused = await request(method, url, { user: approver, body: form });
      expect(refused.status, method).toBe(422);
      expect(Object.keys(refused.body.error.fields), method).toEqual(["workEmail"]);
    }
    const saved = await getDb().select().from(people);
    expect(saved.map((row) => [row.id, row.workEmail])).toEqual([[person.id, person.workEmail]]);

    const superadmin = await makeUser("superadmin", "root@example.invalid");
    expect((await request("POST", "/api/v1/people", { user: superadmin, body: form })).status).toBe(201);
  });

  it("keep their addresses, dates and access when someone with a lower role edits them", async () => {
    const { person, profile, team } = await standardSetup();
    const design = await makeTeam([], "Design");
    await getDb()
      .update(people)
      .set({ status: "active", workEmail: "Ada@example.invalid", teamId: null })
      .where(eq(people.id, person.id));
    await makeUser("admin", "ada@example.invalid");
    const approver = await makeUser("approver");
    const admin = await makeUser("admin", "boss@example.invalid");
    const form = {
      firstName: "Ada",
      lastName: "Lovelace",
      workEmail: "Ada@example.invalid",
      personalEmail: person.personalEmail,
      username: "",
      jobTitle: "",
      personType: "employee",
      teamIds: [team.id],
      managerId: null,
      accessProfileId: profile.id,
      startDate: null,
      endDate: null,
      notes: "",
    };
    const url = `/api/v1/people/${person.id}`;
    const save = (user: typeof admin, changes: Record<string, unknown>) =>
      request("PUT", url, { user, body: { ...form, ...changes } });

    expect((await save(approver, {})).status).toBe(200);
    // Empty stands for the default profile, which the person has.
    expect((await save(approver, { jobTitle: "Analyst", accessProfileId: null })).status).toBe(200);
    const changes = {
      workEmail: "ada.other@example.invalid",
      personalEmail: "someone@personal.example.invalid",
      username: "ada.l",
      accessProfileId: (
        await makeProfile(await makeConnection({ name: "Other app" }), [], { name: "Other", defaultFor: [] })
      ).id,
      teamIds: [team.id, design.id],
      startDate: "2026-01-01",
      endDate: "2030-01-01",
    };
    for (const [field, value] of Object.entries(changes)) {
      const refused = await save(approver, { [field]: value, jobTitle: "Refused" });
      expect(refused.status, field).toBe(422);
      expect(Object.keys(refused.body.error.fields), field).toEqual([field]);
      expect(refused.body.error.fields[field]).toMatch(/^Only an admin can change this person's /);
    }
    const added = await request("POST", `${url}/teams`, { user: approver, body: { teamId: design.id } });
    expect([added.status, added.body.error.message]).toEqual([
      403,
      "Only an admin can change this person's teams.",
    ]);
    const [saved] = await getDb().select().from(people).where(eq(people.id, person.id));
    expect([saved!.jobTitle, saved!.accessProfileId, saved!.endDate]).toEqual(["Analyst", profile.id, null]);

    // Nor does a save without changes give them the default profile.
    await getDb().update(people).set({ accessProfileId: null }).where(eq(people.id, person.id));
    expect((await save(approver, { accessProfileId: null })).status).toBe(200);
    const [without] = await getDb().select().from(people).where(eq(people.id, person.id));
    expect(without!.accessProfileId).toBeNull();

    const { workEmail: _kept, ...rest } = changes;
    expect((await save(admin, rest)).status).toBe(200);
  });

  it("lose their sessions when an admin turns them off", async () => {
    const admin = await makeUser("admin");
    const viewer = await makeUser("viewer");
    await getDb()
      .insert(sessions)
      .values({ id: "a".repeat(64), userId: viewer.id, expiresAt: new Date(Date.now() + 3600_000) });
    const response = await request("PUT", `/api/v1/users/${viewer.id}`, {
      user: admin,
      body: { email: viewer.email, displayName: "", role: "viewer", isActive: false, personId: null },
    });
    expect(response.status).toBe(200);
    expect(await getDb().select().from(sessions).where(eq(sessions.userId, viewer.id))).toEqual([]);
    const [saved] = await getDb().select().from(users).where(eq(users.id, viewer.id));
    expect(saved!.isActive).toBe(false);
  });
});
