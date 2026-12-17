import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { Button } from "@meldgrove/ui/button";
import { Badge } from "@meldgrove/ui/badge";
import { Page, PageHeader } from "@meldgrove/ui/page";
import { ErrorState, LoadingState } from "@meldgrove/ui/states";
import { Input } from "@meldgrove/ui/input";
import { Label } from "@meldgrove/ui/label";
import type { MyAccess, RequestRow } from "@iam/shared/api/access";
import type { ActionResult } from "@iam/shared/api/iam";
import { api, errorMessage } from "@/lib/api";
import { Section } from "@/components/detail";
import { Empty } from "@/components/lists";
import { Passkeys } from "@/modules/preferences/passkeys";
import { useMe } from "@/hooks/use-me";

function useChange() {
  return useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => api.post<ActionResult>(path, body),
    onSuccess: (result) => {
      toast.success(result.message);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
}

function Lines({ items }: { items: string[] }) {
  return (
    <ul className="grid gap-1 text-sm">
      {items.map((item, i) => (
        <li className="wrap-anywhere" key={i}>
          {item}
        </li>
      ))}
    </ul>
  );
}

export function MyAccessPage() {
  const query = useQuery({
    queryKey: ["my-access"],
    queryFn: () => api.get<MyAccess>("/my-access"),
    retry: false,
    gcTime: 0,
  });
  const logout = async () => {
    const { redirect } = await api.post<{ redirect: string }>("/auth/logout");
    window.location.assign(redirect);
  };
  if (query.isPending) return <LoadingState />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const data = query.data;
  return (
    <main className="bg-background text-foreground mx-auto grid max-w-3xl gap-5 p-4 sm:p-8">
      <header className="flex items-center justify-between">
        <div>
          <p className="text-muted-foreground text-sm">{data.name}</p>
          <h1 className="text-2xl font-semibold">My access</h1>
        </div>
        <Button variant="outline" onClick={() => void logout()}>
          Sign out
        </Button>
      </header>
      {data.bundledIssuer && <Passkeys issuer={data.bundledIssuer} />}
      {!data.passkeysOnly && <PersonalAccess data={data} />}
    </main>
  );
}

function PersonalAccess({ data }: { data: Exclude<MyAccess, { passkeysOnly: true }> }) {
  const change = useChange();
  return (
    <>
      <Section
        title="Current permissions"
        description="What IAM grants. Account changes in connected apps can take time."
      >
        {data.access.length ? <Lines items={data.access} /> : <Empty>No permissions yet.</Empty>}
      </Section>
      {data.requests.length > 0 && (
        <Section title="My requests">
          {data.requests.map((r) => (
            <div key={r.id} className="grid gap-2 text-sm">
              <div className="flex items-center gap-2">
                <strong>{r.group}</strong>
                <Badge variant="outline">{r.status}</Badge>
                {r.until && "Through " + r.until}
                {r.status === "open" && (
                  <Button
                    className="ml-auto"
                    size="sm"
                    variant="outline"
                    disabled={change.isPending}
                    onClick={() => change.mutate({ path: "/my-access", body: { cancel: r.id } })}
                  >
                    Cancel request
                  </Button>
                )}
              </div>
              {r.decision && <p>{r.decision}</p>}
            </div>
          ))}
        </Section>
      )}
      <h2 className="text-lg font-semibold">Request access</h2>
      {!data.options.length && <Empty>No other groups available to request.</Empty>}
      {data.options.map((g) => (
        <Section key={g.id} title={g.name} description={g.description}>
          <Lines items={g.permissions} />
          {data.requests.some((r) => r.group === g.name && r.status === "open") ? (
            <p className="text-muted-foreground text-sm">Waiting for review</p>
          ) : (
            <form
              className="grid items-end gap-3 sm:grid-cols-[1fr_auto_auto]"
              onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                change.mutate({
                  path: "/my-access",
                  body: { groupId: g.id, reason: form.get("reason"), until: form.get("until") || null },
                });
              }}
            >
              <div className="grid gap-2">
                <Label htmlFor={"reason" + g.id}>Why do you need access?</Label>
                <Input name="reason" id={"reason" + g.id} required maxLength={1000} />
              </div>
              <div className="grid gap-2">
                <Label htmlFor={"until" + g.id}>Through (optional)</Label>
                <Input type="date" name="until" id={"until" + g.id} />
              </div>
              <Button type="submit" disabled={change.isPending}>
                Request
              </Button>
            </form>
          )}
        </Section>
      ))}
    </>
  );
}

export function AccessRequestsPage() {
  const me = useMe();
  const query = useQuery({
    queryKey: ["access-requests"],
    queryFn: () => api.get<RequestRow[]>("/access-requests"),
  });
  const change = useChange();
  if (query.isPending) return <LoadingState />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return (
    <Page className="max-w-4xl">
      <PageHeader
        title="Access requests"
        description="Review requests for additional groups. Approval applies the permissions shown until the end date, if any."
      />
      {!query.data.length ? (
        <Empty>No open requests.</Empty>
      ) : (
        query.data.map((r) => (
          <Section
            key={r.id}
            title={r.group}
            description={
              <>
                <Link className="underline" to={"/people/" + r.personId}>
                  {r.person}
                </Link>{" "}
                · {r.until ? "Through " + r.until : "No end date"}
              </>
            }
          >
            <p className="text-sm">{r.reason}</p>
            <Lines items={r.permissions} />
            {me.isApprover && (
              <form
                className="flex flex-wrap items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = new FormData(e.currentTarget);
                  const submitter = (e.nativeEvent as SubmitEvent).submitter;
                  if (!submitter) return;
                  change.mutate({
                    path: "/access-requests/" + r.id,
                    body: {
                      allow: submitter.getAttribute("value") === "allow",
                      note: form.get("note"),
                      review: r.review,
                    },
                  });
                }}
              >
                <div className="grid flex-1 gap-2">
                  <Label htmlFor={"note" + r.id}>Message to requester (optional)</Label>
                  <Input
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.preventDefault();
                    }}
                    id={"note" + r.id}
                    name="note"
                    maxLength={1000}
                  />
                </div>
                <Button type="submit" value="reject" variant="outline" disabled={change.isPending}>
                  Reject
                </Button>
                <Button type="submit" value="allow" disabled={change.isPending}>
                  Approve
                </Button>
              </form>
            )}
          </Section>
        ))
      )}
    </Page>
  );
}
