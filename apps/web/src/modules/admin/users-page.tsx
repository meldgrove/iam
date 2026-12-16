import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@meldgrove/ui/badge";
import { Button } from "@meldgrove/ui/button";
import { Card, CardContent } from "@meldgrove/ui/card";
import { Page, PageHeader } from "@meldgrove/ui/page";
import { ErrorState, LoadingState } from "@meldgrove/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@meldgrove/ui/table";
import { ROLE_LABELS, ROLE_SOURCE_LABELS } from "@iam/shared/labels";
import { useIsSuperadmin, useMe } from "@/hooks/use-me";
import { useFormatter } from "@/lib/format";
import { Empty, TextLink } from "@/components/lists";
import { ToneBadge } from "@/components/status";
import { usersQuery } from "./api";

/** Who may use this app, with which role. */
export function UsersPage() {
  const superadmin = useIsSuperadmin();
  const { nativeSignIn, bundledIssuer } = useMe();
  const format = useFormatter();
  const query = useQuery(usersQuery);
  return (
    <Page>
      <PageHeader
        title="Users and roles"
        description={
          (bundledIssuer
            ? "New users have no IAM access until a superadmin approves it. Open a user to manage passkeys and app approvals."
            : nativeSignIn
              ? "Choose the same person for the IAM user and the passkey. A superadmin reviews the link under Passkeys and apps."
              : "An operator must map each user ID to a provider account before sign-in.") +
          " Viewers read. Approvers manage people, workflows and tasks. Admins manage policy and users. Superadmins also manage integrations, updates and the audit log."
        }
        actions={
          <Button asChild>
            <Link to="/admin/users/new">Add user</Link>
          </Button>
        }
      />
      {query.isPending ? (
        <LoadingState />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <Card>
          <CardContent>
            {query.data.length === 0 ? (
              <Empty>No users yet.</Empty>
            ) : (
              <Table scrollLabel="Users">
                <TableHeader>
                  <TableRow>
                    <TableHead>Email</TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead>Role from</TableHead>
                    <TableHead>Person</TableHead>
                    <TableHead>Signed in</TableHead>
                    <TableHead>State</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {query.data.map((user) => (
                    <TableRow key={user.id}>
                      <TableCell>
                        {user.role === "superadmin" && !superadmin ? (
                          user.email
                        ) : (
                          <TextLink to={`/admin/users/${user.id}`}>{user.email}</TextLink>
                        )}
                        <div className="text-xs">User ID {user.id}</div>
                      </TableCell>
                      <TableCell>{user.displayName || "—"}</TableCell>
                      <TableCell>
                        {user.iamAccess === false ? "No IAM access" : ROLE_LABELS[user.role]}
                      </TableCell>
                      <TableCell className="text-sm">{ROLE_SOURCE_LABELS[user.roleSource]}</TableCell>
                      <TableCell>
                        {user.person ? (
                          <TextLink to={`/people/${user.person.id}`}>{user.person.name}</TextLink>
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-sm whitespace-nowrap">
                        {user.lastLogin ? format.dateTime(user.lastLogin) : "never"}
                        {user.linked ? null : <div className="text-xs">Not linked yet</div>}
                      </TableCell>
                      <TableCell>
                        {user.isActive ? (
                          <ToneBadge tone="ok">Active</ToneBadge>
                        ) : (
                          <Badge variant="outline">Off</Badge>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      )}
    </Page>
  );
}
