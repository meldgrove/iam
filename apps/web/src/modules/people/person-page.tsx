import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Info } from "lucide-react";
import { Alert, AlertDescription } from "@meldgrove/ui/alert";
import { Button } from "@meldgrove/ui/button";
import { ConfirmDialog } from "@meldgrove/ui/confirm-dialog";
import { Page, PageHeader } from "@meldgrove/ui/page";
import { ErrorState, LoadingState } from "@meldgrove/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@meldgrove/ui/table";
import {
  ACCOUNT_STATUS_LABELS,
  PERSON_STATUS_LABELS,
  PERSON_TYPE_LABELS,
  type WorkflowKind,
} from "@iam/shared/labels";
import type { AccessRow, PersonDetail } from "@iam/shared/api/iam";
import { useMe } from "@/hooks/use-me";
import { useAction } from "@/hooks/use-action";
import { useFormatter } from "@/lib/format";
import { useRecordTitle } from "@/app/record-name";
import { Detail, Details, Section } from "@/components/detail";
import { StatusBadge, ToneBadge } from "@/components/status";
import { Empty, EventsTable, JobsTable, TasksTable, TextLink, WorkflowsTable } from "@/components/lists";
import { personQuery } from "./api";

/** Edit, start a workflow, archive: what an approver may do now. */
function Actions({ person }: { person: PersonDetail }) {
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState<"offboarding" | "archive" | null>(null);
  // Starting a workflow leads to it, as in the Django version.
  const start = useAction({ onDone: (result) => void navigate({ to: `/workflows/${result.id}` }) });
  const archive = useAction();
  const startKind = (kind: WorkflowKind) => start.mutateAsync({ path: `/people/${person.id}/start/${kind}` });
  return (
    <>
      <Button variant="outline" asChild>
        <Link to={`/people/${person.id}/edit`}>Edit</Link>
      </Button>
      {person.can.onboard ? (
        <Button
          disabled={start.isPending}
          onClick={() => void startKind("onboarding").catch(() => undefined)}
        >
          Start onboarding
        </Button>
      ) : null}
      {person.can.update ? (
        <Button
          variant="outline"
          disabled={start.isPending}
          onClick={() => void startKind("access_update").catch(() => undefined)}
        >
          Apply access
        </Button>
      ) : null}
      {person.can.offboard ? (
        <Button variant="destructive" disabled={start.isPending} onClick={() => setConfirm("offboarding")}>
          Start offboarding
        </Button>
      ) : null}
      {person.can.archive ? (
        <Button variant="outline" disabled={archive.isPending} onClick={() => setConfirm("archive")}>
          Archive
        </Button>
      ) : null}
      <ConfirmDialog
        open={confirm === "offboarding"}
        onOpenChange={(open) => setConfirm(open ? "offboarding" : null)}
        title={`Start offboarding of ${person.name}?`}
        description="Offboarding disables every known account of the person in the connected apps and turns off their app user. It cannot be cancelled."
        confirmLabel="Start offboarding"
        destructive
        onConfirm={() => startKind("offboarding")}
      />
      <ConfirmDialog
        open={confirm === "archive"}
        onOpenChange={(open) => setConfirm(open ? "archive" : null)}
        title={`Archive ${person.name}?`}
        description="Archived people no longer show in the people list; a search or the status filter still finds them."
        confirmLabel="Archive"
        onConfirm={() => archive.mutateAsync({ path: `/people/${person.id}/archive` })}
      />
    </>
  );
}

/** Which of the HR system's dates the end date is, when it is one of them. */
function endDateSource(person: PersonDetail): string | null {
  if (person.endDate === null) return null;
  if (person.endDate === person.lastDayAtWork) return "the last day at work";
  if (person.endDate === person.terminationDate) return "the termination date";
  if (person.endDate === person.contractEndDate) return "the contract end";
  return null;
}

const OFFBOARDED_STATUSES = new Set<PersonDetail["status"]>(["offboarding", "offboarded", "archived"]);

/** The person's teams; an approver adds the one the department suggests. */
function TeamsDetail({ person, canEdit }: { person: PersonDetail; canEdit: boolean }) {
  const action = useAction();
  return (
    <Detail label="Teams">
      <span className="grid gap-1">
        <span>
          {person.teams.length === 0
            ? "—"
            : person.teams.map((team, index) => (
                <span key={team.id}>
                  {index > 0 ? ", " : ""}
                  <TextLink to={`/teams/${team.id}`}>{team.name}</TextLink>
                </span>
              ))}
        </span>
        {person.department ? (
          <span className="text-muted-foreground text-sm">Department: {person.department}</span>
        ) : null}
        {canEdit
          ? person.suggestedTeams.map((team) => (
              <span key={team.id}>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-auto max-w-full whitespace-normal"
                  disabled={action.isPending}
                  onClick={() =>
                    action.mutate({ path: `/people/${person.id}/teams`, body: { teamId: team.id } })
                  }
                >
                  Add to {team.name}
                </Button>
              </span>
            ))
          : null}
      </span>
    </Detail>
  );
}

function ProfileCard({ person, canEdit }: { person: PersonDetail; canEdit: boolean }) {
  const format = useFormatter();
  const date = (value: string | null) => (value ? format.date(value) : "—");
  const source = endDateSource(person);
  return (
    <Section title="Profile">
      <Details className="lg:grid-cols-2">
        <Detail label="Work email">{person.workEmail ?? "—"}</Detail>
        <Detail label="Login name">
          {person.loginName ? <span className="font-mono">{person.loginName}</span> : "—"}
        </Detail>
        <Detail label="Personal email">{person.personalEmail || "—"}</Detail>
        <Detail label="Manager">
          {person.manager ? (
            <TextLink to={`/people/${person.manager.id}`}>{person.manager.name}</TextLink>
          ) : (
            "—"
          )}
        </Detail>
        <TeamsDetail person={person} canEdit={canEdit} />
        <Detail label="Access profile">
          {person.accessProfile ? (
            <TextLink to={`/profiles/${person.accessProfile.id}`}>{person.accessProfile.name}</TextLink>
          ) : (
            <ToneBadge tone="warn">none</ToneBadge>
          )}
        </Detail>
        <Detail label="Start date">{date(person.startDate)}</Detail>
        {person.source ? (
          // As Personio names them; HR sets the last day at work only in an offboarding.
          <>
            <Detail label="Contract ends">{date(person.contractEndDate)}</Detail>
            <Detail label="Termination date">{date(person.terminationDate)}</Detail>
            <Detail label="Last day at work">{date(person.lastDayAtWork)}</Detail>
          </>
        ) : (
          <Detail label="End date">{date(person.endDate)}</Detail>
        )}
        <Detail label="Source">
          {person.source ? (
            <>
              {person.source.connection}{" "}
              <span className="text-muted-foreground font-mono text-xs">{person.source.id}</span>
            </>
          ) : (
            "Added in this app"
          )}
        </Detail>
      </Details>
      {person.source && person.endDate ? (
        // Also for leavers the import no longer lists, whose HR dates stay empty.
        <p className="text-muted-foreground text-sm">
          {OFFBOARDED_STATUSES.has(person.status) ? "End date: " : "Offboarding is due after "}
          {format.date(person.endDate)}
          {source ? `, ${source}` : ""}.
        </p>
      ) : null}
      {person.notes ? (
        <p className="text-muted-foreground text-sm whitespace-pre-line">{person.notes}</p>
      ) : null}
    </Section>
  );
}

function ShouldHave({ grant }: { grant: AccessRow["grant"] }) {
  if (!grant) return <span className="text-muted-foreground">No access</span>;
  return (
    <>
      Account{grant.sources?.length ? " · " + grant.sources.join(", ") : null}
      {grant.groups.length > 0 ? (
        <div className="text-muted-foreground text-xs">
          {grant.groups.map((group, index) => (
            <span key={group.label}>
              {group.label} <span title={group.reasons.join(", ")}>({group.reasons.join(", ")})</span>
              {index < grant.groups.length - 1 ? ", " : ""}
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

function AccessCard({ rows }: { rows: AccessRow[] }) {
  const format = useFormatter();
  return (
    <Section
      title="Access"
      description="What the person should have alongside the last account and group observations."
    >
      {rows.length === 0 ? (
        <Empty>No access granted and no accounts known.</Empty>
      ) : (
        <Table scrollLabel="Access">
          <TableHeader>
            <TableRow>
              <TableHead>App</TableHead>
              <TableHead>Should have</TableHead>
              <TableHead>Account</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Last seen</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.connection.id}>
                <TableCell>{row.connection.name}</TableCell>
                <TableCell className="whitespace-normal">
                  <ShouldHave grant={row.grant} />
                </TableCell>
                <TableCell className="font-mono text-xs">
                  {row.account?.label || "—"}
                  {row.account && (
                    <p className="text-muted-foreground font-sans whitespace-normal">
                      {row.account.groups?.join(", ") ||
                        (row.account.groups ? "No groups" : "Groups unknown")}
                    </p>
                  )}
                </TableCell>
                <TableCell>
                  {row.account ? (
                    <StatusBadge value={row.account.status} labels={ACCOUNT_STATUS_LABELS} />
                  ) : (
                    <span className="text-muted-foreground text-xs">none known</span>
                  )}
                </TableCell>
                <TableCell className="text-muted-foreground whitespace-nowrap">
                  {row.account?.observedAt ? format.dateTime(row.account.observedAt) : "—"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Section>
  );
}

/** /people/$personId: the person's profile, access, workflows, tasks and history. */
export function PersonPage({ id }: { id: number }) {
  const me = useMe();
  const query = useQuery(personQuery(id));
  useRecordTitle(`/people/${id}`, query.data?.name);
  if (query.isPending) return <LoadingState />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const person = query.data;
  const endDatePassed = person.endDate !== null && person.endDate < person.today && person.can.onboard;
  return (
    <Page>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {person.name} <StatusBadge value={person.status} labels={PERSON_STATUS_LABELS} />
          </span>
        }
        description={
          <>
            {PERSON_TYPE_LABELS[person.personType]}
            {person.jobTitle ? ` · ${person.jobTitle}` : ""}
            {person.teams.map((team) => (
              <span key={team.id}>
                {" · "}
                <TextLink to={`/teams/${team.id}`}>{team.name}</TextLink>
              </span>
            ))}
          </>
        }
        actions={me.isApprover ? <Actions person={person} /> : null}
      />
      {person.onboardingPaused && person.status === "planned" ? (
        <Alert>
          <Info />
          <AlertDescription>
            The last onboarding was cancelled, so the schedule does not start it again. Change the start date
            or the access profile, or start the onboarding by hand.
          </AlertDescription>
        </Alert>
      ) : null}
      {endDatePassed ? (
        <Alert variant="destructive">
          <AlertDescription>
            The end date has passed. Clear or change it before onboarding, or the schedule offboards{" "}
            {person.firstName} right after.
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ProfileCard person={person} canEdit={me.isApprover} />
        <Section title="Open work">
          <JobsTable jobs={person.openJobs} showPerson={false} />
        </Section>
      </div>
      {person.accessGroups?.length || person.signIns?.length ? (
        <Section title="Access groups and sign-in">
          {person.accessGroups?.map((label) => (
            <p key={label}>{label}</p>
          ))}
          {person.signIns?.map((label) => (
            <p key={label}>Sign in · {label}</p>
          ))}
        </Section>
      ) : null}
      <AccessCard rows={person.accessRows} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Section title="Workflows">
          <WorkflowsTable workflows={person.workflows} showPerson={false} />
        </Section>
        <Section title="Tasks">
          <TasksTable tasks={person.tasks} showPerson={false} />
        </Section>
      </div>
      {me.role === "superadmin" ? (
        <Section title="History">
          <EventsTable events={person.events} />
        </Section>
      ) : null}
    </Page>
  );
}
