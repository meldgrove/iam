import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { Button } from "@meldgrove/ui/button";
import { Badge } from "@meldgrove/ui/badge";
import { Page, PageHeader } from "@meldgrove/ui/page";
import { ErrorState, LoadingState } from "@meldgrove/ui/states";
import { ConfirmDialog } from "@meldgrove/ui/confirm-dialog";
import { ordinaryGroups } from "@iam/shared/api/access";
import type { AccessGroup, GroupInput, Catalog } from "@iam/shared/api/access";
import type { ActionResult, Ref } from "@iam/shared/api/iam";
import { api, ApiError, errorMessage } from "@/lib/api";
import { shortMode } from "@/lib/text";
import { useMe } from "@/hooks/use-me";
import { Section } from "@/components/detail";
import { CheckboxField, SwitchField, TextField, TextareaField, SelectField } from "@/components/form-fields";
import { Empty } from "@/components/lists";
import { GroupChecklist } from "../policy/group-picker";
import { useReview } from "./review";

const blank: GroupInput = {
  name: "",
  description: "",
  requestable: false,
  teams: [],
  profiles: [],
  members: [],
  accounts: [],
  apps: [],
};
const title = (name: string) => (name === "crm" ? "CRM" : name[0]!.toUpperCase() + name.slice(1));
const toggle = (ids: number[], id: number) => (ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id]);
const fault = (error: unknown) => {
  if (!(error instanceof ApiError && error.code === "cancelled")) toast.error(errorMessage(error));
};

export function GroupsPage({ applications = false }: { applications?: boolean }) {
  const me = useMe();
  const review = useReview();
  const query = useQuery({ queryKey: ["access-groups"], queryFn: () => api.get<Catalog>("/access-groups") });
  const [editing, setEditing] = useState<GroupInput | AccessGroup>();
  const migrate = useMutation({
    mutationFn: (app: string) =>
      review.run((suffix) => api.post<ActionResult>("/applications/" + app + "/migrate" + suffix)),
    onSuccess: (result) => {
      toast.success(result.message);
    },
    onError: fault,
  });
  if (query.isPending) return <LoadingState />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const data = query.data;
  if (editing) return <GroupForm data={data} initial={editing} close={() => setEditing(undefined)} />;
  const canEdit = (g: AccessGroup) => me.isAdmin && (!g.apps.length || me.role === "superadmin");
  function links(match: (g: AccessGroup) => boolean) {
    const found = data.groups.filter(match);
    return found.length ? (
      <div className="flex flex-wrap gap-2">
        {found.map((g) =>
          canEdit(g) ? (
            <Button key={g.id} variant="outline" size="sm" onClick={() => setEditing(g)}>
              {g.name}
            </Button>
          ) : (
            <Badge variant="outline" key={g.id}>
              {g.name}
            </Badge>
          ),
        )}
      </div>
    ) : (
      <Empty>No access groups yet.</Empty>
    );
  }
  if (applications)
    return (
      <Page>
        <PageHeader
          title="Applications"
          description="Manage sign-in, accounts and permissions. An access group can connect both parts of an app."
          actions={
            me.role === "superadmin" ? (
              <Button asChild>
                <Link to="/admin/connections/new">Add connection</Link>
              </Button>
            ) : null
          }
        />
        {review.dialog}
        {data.backup && (
          <Section
            title="Backup"
            description="Administrator sign-in requires individual approval and a separate staff mapping in Backup."
          >
            {me.isAdmin && (
              <Link className="text-sm underline" to="/admin/users">
                Users and roles
              </Link>
            )}
          </Section>
        )}
        {data.apps.length > 0 && (
          <>
            <h2 className="font-semibold">Sign-in with ZITADEL</h2>
            <p className="text-muted-foreground text-sm">
              Review the switch for each app. For linked people, access groups replace individual approvals.
              Independent operators keep their approvals. Each app still controls administrator roles.
            </p>
            <div className="grid gap-4 lg:grid-cols-2">
              {data.apps.map(({ app, managed }) => (
                <Section
                  key={app}
                  title={title(app)}
                  description={managed ? "Managed by access groups" : "Individual approvals"}
                >
                  {links((g) => g.apps.some((a) => a.app === app))}
                  {me.role === "superadmin" && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        onClick={() => setEditing({ ...blank, apps: [{ app, groups: [] }] })}
                      >
                        Add access group
                      </Button>
                      {!managed && (
                        <Button disabled={migrate.isPending} onClick={() => migrate.mutate(app)}>
                          Review migration
                        </Button>
                      )}
                    </div>
                  )}
                </Section>
              ))}
            </div>
          </>
        )}
        <h2 className="font-semibold">Connected accounts</h2>
        {!data.connections.length ? (
          <Empty>No account connections yet.</Empty>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {data.connections.map((conn) => (
              <Section
                key={conn.id}
                title={conn.name}
                description={
                  (conn.enabled ? "" : "Off · ") +
                  shortMode(conn.mode) +
                  " · " +
                  conn.groups.length +
                  " " +
                  conn.groupLabel.toLowerCase()
                }
              >
                {links((g) => g.accounts.some((a) => a.connectionId === conn.id))}
                {data.profiles
                  .filter((p) =>
                    data.profileGrants.some((a) => a.profileId === p.id && a.connectionId === conn.id),
                  )
                  .map((p) => (
                    <Link className="text-sm underline" key={p.id} to={"/profiles/" + p.id}>
                      Profile · {p.name}
                    </Link>
                  ))}
                {data.teams
                  .filter((t) => data.teamGroups.some((a) => a.teamId === t.id && a.connectionId === conn.id))
                  .map((t) => (
                    <Link className="text-sm underline" key={t.id} to={"/teams/" + t.id}>
                      Team permissions · {t.name}
                    </Link>
                  ))}
                <div className="flex flex-wrap gap-2">
                  {me.isAdmin && (
                    <Button
                      variant="outline"
                      onClick={() =>
                        setEditing({ ...blank, accounts: [{ connectionId: conn.id, groupIds: [] }] })
                      }
                    >
                      Add access group
                    </Button>
                  )}
                  {me.role === "superadmin" && (
                    <Button variant="outline" asChild>
                      <Link to={"/admin/connections/" + conn.id}>Manage connection</Link>
                    </Button>
                  )}
                </div>
              </Section>
            ))}
          </div>
        )}
      </Page>
    );
  return (
    <Page>
      <PageHeader
        title="Access groups"
        description="Give people a set of app permissions directly or through their team or profile."
        actions={me.isAdmin ? <Button onClick={() => setEditing(blank)}>Add access group</Button> : null}
      />
      {data.groups.length === 0 ? (
        <Empty>No access groups yet.</Empty>
      ) : (
        data.groups.map((g) => (
          <Section
            key={g.id}
            title={
              <span className="flex flex-wrap items-center gap-2">
                {g.name}
                {g.requestable && <Badge variant="outline">Requestable</Badge>}
              </span>
            }
            description={g.description}
          >
            <div className="grid gap-2 text-sm sm:grid-cols-2">
              <div>
                <h3 className="text-muted-foreground mb-1">Apps and permissions</h3>
                {g.apps.map((a) => (
                  <p key={a.app}>{[title(a.app) + " sign-in", ...a.groups].join(" · ")}</p>
                ))}
                {g.accounts.map((a) => {
                  const conn = data.connections.find((c) => c.id === a.connectionId);
                  return (
                    <p key={a.connectionId}>
                      {[
                        conn?.name,
                        ...a.groupIds.map(
                          (id) => conn?.groups.find((c) => c.id === id)?.label ?? "Missing group",
                        ),
                      ].join(" · ")}
                    </p>
                  );
                })}
                {!g.apps.length && !g.accounts.length && "None"}
              </div>
              <div>
                <h3 className="text-muted-foreground mb-1">Members</h3>
                {data.profiles
                  .filter((p) => g.profiles.includes(p.id))
                  .map((p) => (
                    <p key={p.id}>Profile · {p.name}</p>
                  ))}
                {data.teams
                  .filter((t) => g.teams.includes(t.id))
                  .map((t) => (
                    <p key={t.id}>Team · {t.name}</p>
                  ))}
                {g.members.map((m) => (
                  <p key={m.personId}>
                    <Link className="underline" to={"/people/" + m.personId}>
                      {data.people.find((p) => p.id === m.personId)?.name}
                    </Link>
                    {m.until && " through " + m.until}
                  </p>
                ))}
                {!g.members.length && !g.profiles.length && !g.teams.length && "None"}
              </div>
            </div>
            {canEdit(g) && (
              <Button className="w-fit" variant="outline" onClick={() => setEditing(g)}>
                Edit group
              </Button>
            )}
          </Section>
        ))
      )}
    </Page>
  );
}

function GroupForm({
  initial,
  data,
  close,
}: {
  initial: GroupInput | AccessGroup;
  data: Catalog;
  close: () => void;
}) {
  const me = useMe();
  const review = useReview();
  const [value, setValue] = useState<GroupInput>(initial);
  const [deleting, setDeleting] = useState(false);
  const change = (patch: Partial<GroupInput>) => setValue((v) => ({ ...v, ...patch }));
  const save = useMutation({
    mutationFn: (remove: boolean) => {
      const group = remove ? null : value;
      return review.run((suffix) =>
        api.post<ActionResult>("/access-groups" + suffix, {
          ...("id" in initial ? { id: initial.id, version: initial.version } : {}),
          group,
        }),
      );
    },
    onSuccess: (result) => {
      toast.success(result.message);
      close();
    },
    onError: fault,
  });
  const choose = (key: "profiles" | "teams", refs: Ref[]) => (
    <div className="grid gap-2 sm:grid-cols-2">
      {refs.map((ref) => (
        <CheckboxField
          key={ref.id}
          id={key + ref.id}
          label={ref.name}
          checked={value[key].includes(ref.id)}
          onChange={() => change({ [key]: toggle(value[key], ref.id) })}
        />
      ))}
    </div>
  );
  return (
    <Page className="max-w-4xl">
      <PageHeader
        title={"id" in initial ? "Edit access group" : "Add access group"}
        description="Changes affecting people require review. Changing the description, name or permissions closes pending requests for the previous version."
      />
      {review.dialog}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title="Delete access group?"
        description="Everyone loses the access granted by this group."
        confirmLabel="Delete"
        destructive
        onConfirm={() => {
          setDeleting(false);
          save.mutate(true);
        }}
      />
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(false);
        }}
      >
        <Section title="Group details">
          <TextField
            id="name"
            label="Name"
            required
            value={value.name}
            maxLength={160}
            onChange={(name) => change({ name })}
          />
          <TextareaField
            id="description"
            label="Description"
            value={value.description}
            maxLength={2000}
            onChange={(description) => change({ description })}
          />
          <SwitchField
            id="requestable"
            label="Allow people to request this group"
            checked={value.requestable}
            onChange={(requestable) => change({ requestable })}
          />
        </Section>
        <Section
          title="Apps and permissions"
          description="Each selected connection grants an account. Select the additional groups to manage there."
        >
          {me.role === "superadmin" &&
            data.apps.map(({ app, managed }) => {
              const checked = value.apps.some((a) => a.app === app);
              return (
                <div key={app} className="grid gap-2 rounded-lg border p-3">
                  <CheckboxField
                    id={app}
                    label={title(app) + " sign-in"}
                    hint={
                      managed
                        ? "Access groups control sign-in"
                        : "Review the migration under Applications to activate this rule."
                    }
                    checked={checked}
                    onChange={(on) =>
                      change({
                        apps: on
                          ? [...value.apps, { app, groups: [] }]
                          : value.apps.filter((a) => a.app !== app),
                      })
                    }
                  />
                  {checked &&
                    ordinaryGroups[app].map((label) => {
                      const active = value.apps.find((a) => a.app === app)!.groups.includes(label);
                      return (
                        <CheckboxField
                          key={label}
                          id={app + "-" + label}
                          label={label}
                          checked={active}
                          onChange={(on) =>
                            change({
                              apps: value.apps.map((a) =>
                                a.app === app
                                  ? {
                                      ...a,
                                      groups: on ? [...a.groups, label] : a.groups.filter((g) => g !== label),
                                    }
                                  : a,
                              ),
                            })
                          }
                        />
                      );
                    })}
                </div>
              );
            })}
          {data.connections.map((c) => {
            const grant = value.accounts.find((a) => a.connectionId === c.id);
            const others = value.accounts.filter((a) => a.connectionId !== c.id);
            return (
              <div key={c.id} className="grid gap-3 rounded-lg border p-3">
                <CheckboxField
                  id={"connection" + c.id}
                  label={"Account in " + c.name}
                  hint={c.enabled ? shortMode(c.mode) : "Off"}
                  checked={!!grant}
                  onChange={(on) =>
                    change({ accounts: on ? [...others, { connectionId: c.id, groupIds: [] }] : others })
                  }
                />
                {grant && c.supportsGroups && (
                  <GroupChecklist
                    connection={c}
                    selected={new Set(grant.groupIds)}
                    onToggle={(id) =>
                      change({ accounts: [...others, { ...grant, groupIds: toggle(grant.groupIds, id) }] })
                    }
                    idPrefix="target"
                    emptyText="No groups listed."
                  />
                )}
              </div>
            );
          })}
          {!data.connections.length && !data.apps.length && <Empty>No applications connected yet.</Empty>}
        </Section>
        <Section title="Membership" description="People keep access while any of these assignments applies.">
          {data.profiles.length > 0 && (
            <>
              <h3 className="text-sm font-medium">Access profiles</h3>
              {choose("profiles", data.profiles)}
            </>
          )}
          {data.teams.length > 0 && (
            <>
              <h3 className="text-sm font-medium">Teams</h3>
              {choose("teams", data.teams)}
            </>
          )}
          <SelectField
            id="add-person"
            label="Direct members"
            value=""
            empty="Choose a person"
            options={data.people
              .filter((p) => !value.members.some((m) => m.personId === p.id))
              .map((p) => ({ label: p.name, value: String(p.id) }))}
            onChange={(s) => {
              if (s) change({ members: [...value.members, { personId: Number(s), until: null }] });
            }}
          />
          {value.members.map((m) => (
            <div key={m.personId} className="flex flex-wrap items-end gap-3 border-t pt-3">
              <p className="mb-2 flex-1 text-sm">{data.people.find((p) => p.id === m.personId)?.name}</p>
              <div>
                <TextField
                  type="date"
                  id={"through" + m.personId}
                  label="Through (optional)"
                  value={m.until ?? ""}
                  onChange={(s) =>
                    change({
                      members: value.members.map((row) => (m === row ? { ...row, until: s || null } : row)),
                    })
                  }
                />
              </div>
              <Button
                type="button"
                variant="outline"
                onClick={() => change({ members: value.members.filter((row) => row !== m) })}
              >
                Remove
              </Button>
            </div>
          ))}
        </Section>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {"id" in initial && (
            <Button
              type="button"
              className="mr-auto"
              variant="destructive"
              disabled={save.isPending}
              onClick={() => setDeleting(true)}
            >
              Delete
            </Button>
          )}
          <Button type="button" variant="outline" disabled={save.isPending} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" disabled={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Page>
  );
}
