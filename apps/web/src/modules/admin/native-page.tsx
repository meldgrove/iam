import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Badge } from "@meldgrove/ui/badge";
import { Button } from "@meldgrove/ui/button";
import { Card, CardContent } from "@meldgrove/ui/card";
import { ConfirmDialog } from "@meldgrove/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@meldgrove/ui/dialog";
import { Page, PageHeader } from "@meldgrove/ui/page";
import { SecretInput } from "@meldgrove/ui/secret-input";
import { ErrorState, LoadingState } from "@meldgrove/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@meldgrove/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@meldgrove/ui/tabs";
import type { Enrollment, NativeDirectory, NativePerson } from "@iam/shared/api/native";
import { ROLE_LABELS } from "@iam/shared/labels";
import { CheckboxField, TextField } from "@/components/form-fields";
import { Empty } from "@/components/lists";
import { ToneBadge } from "@/components/status";
import { useIsSuperadmin } from "@/hooks/use-me";
import { useT } from "@/i18n";
import { api, errorMessage } from "@/lib/api";
import { useFormatter } from "@/lib/format";
import { NativeClients } from "./native-clients";
import { nativeText } from "./native-text";

export function NativePage() {
  const superadmin = useIsSuperadmin();
  const t = useT(nativeText);
  const query = useQuery({
    queryKey: ["native"],
    queryFn: () => api.get<NativeDirectory>("/admin/native"),
    gcTime: 0,
  });
  return (
    <Page className="max-w-5xl">
      <PageHeader title={t("title")} description={t("description")} />
      {query.isPending ? (
        <LoadingState />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : superadmin ? (
        <Tabs defaultValue="people" className="gap-4">
          <TabsList>
            <TabsTrigger value="people">{t("people")}</TabsTrigger>
            <TabsTrigger value="apps">{t("apps")}</TabsTrigger>
          </TabsList>
          <TabsContent value="people">
            <Directory data={query.data} superadmin />
          </TabsContent>
          <TabsContent value="apps">
            <NativeClients data={query.data} />
          </TabsContent>
        </Tabs>
      ) : (
        <Directory data={query.data} superadmin={false} />
      )}
    </Page>
  );
}

function Directory({ data, superadmin }: { data: NativeDirectory; superadmin: boolean }) {
  const t = useT(nativeText);
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState<NativePerson>();
  const visible = data.people.filter((person) =>
    (person.name + " " + person.email).toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <Card>
      <CardContent className="grid gap-4">
        <TextField id="native-search" type="search" label={t("find")} value={search} onChange={setSearch} />
        {!visible.length ? (
          <Empty>{t("empty")}</Empty>
        ) : (
          <Table scrollLabel={t("people")}>
            <TableHeader>
              <TableRow>
                <TableHead>{t("person")}</TableHead>
                <TableHead>{t("access")}</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((person) => (
                <TableRow key={person.personId ?? "initial"}>
                  <TableCell>
                    {person.name}
                    <div className="text-muted-foreground text-xs">{person.email || t("missingEmail")}</div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {person.enabled ? (
                        <ToneBadge tone="ok">{t("active")}</ToneBadge>
                      ) : (
                        <Badge variant="outline">{t(person.sub ? "revoked" : "pending")}</Badge>
                      )}
                      {person.privileged ? <Badge variant="secondary">{t("protected")}</Badge> : null}
                    </div>
                  </TableCell>
                  <TableCell className="text-right">
                    {person.own ? (
                      <span className="text-muted-foreground text-xs">{t("own")}</span>
                    ) : person.privileged && !superadmin ? (
                      <span>{t("restricted")}</span>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!person.email && !person.enabled}
                        onClick={() => setTarget(person)}
                      >
                        {t("manage")}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {target ? (
          <Manage
            person={target}
            issuer={data.issuer}
            superadmin={superadmin}
            close={() => setTarget(undefined)}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

function Manage({
  person,
  issuer,
  superadmin,
  close,
}: {
  person: NativePerson;
  issuer: string;
  superadmin: boolean;
  close: () => void;
}) {
  const t = useT(nativeText);
  const format = useFormatter();
  const [verified, setVerified] = useState(false);
  const [protectedAccess, setProtectedAccess] = useState(person.privileged);
  const [confirmation, setConfirmation] = useState<"link" | "revoke">();
  const [issued, setIssued] = useState<Enrollment>();
  const { staff, sub } = person;
  const base = "/admin/native/identities/" + sub;
  const change = useMutation({
    mutationFn: async (action: "issue" | "revoke") => {
      if (action === "issue") {
        const path = sub ? base + "/recover" : "/admin/native/people/" + person.personId + "/enroll";
        setIssued(await api.post<Enrollment>(path, { verified, privileged: protectedAccess }));
      } else {
        await api.post(base + "/revoke");
        toast.success(t("revokedNotice"));
        close();
      }
    },
    onError: (error) => {
      toast.error(errorMessage(error));
    },
  });
  const pending = change.isPending;
  // Not a mutation: linking ends every session, so leave without loading anything again.
  async function link() {
    if (!staff) return;
    try {
      await api.post(base + "/link", { verified: true, userId: staff.userId, role: staff.role });
      window.location.assign("/oidc/authenticate/?next=%2Fadmin%2Fnative");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{person.name}</DialogTitle>
          <DialogDescription>{person.email}</DialogDescription>
        </DialogHeader>
        {issued ? (
          <div className="grid gap-3">
            <h3 className="font-medium">{t("code")}</h3>
            <p className="text-muted-foreground text-sm">
              {t("codeHelp", { expires: format.dateTime(issued.expiresAt) })}
            </p>
            <SecretInput
              aria-label={t("code")}
              readOnly
              copyable
              value={issued.code}
              inputClassName="font-mono"
            />
            <TextField
              id="native-setup"
              label={t("setup")}
              readOnly
              value={issuer + "/enroll"}
              onChange={() => undefined}
            />
            <Button onClick={close}>{t("done")}</Button>
          </div>
        ) : (
          <>
            {sub ? (
              <div className="text-sm">
                {t("subject")} <code className="break-all text-xs">{sub}</code>
              </div>
            ) : null}
            {person.enabled ? <p className="text-muted-foreground text-sm">{t("warning")}</p> : null}
            {superadmin && !person.privileged ? (
              <CheckboxField
                id="native-protect"
                label={t("protect")}
                hint={t("protectHelp")}
                checked={protectedAccess}
                onChange={setProtectedAccess}
              />
            ) : null}
            <CheckboxField
              id="native-verified"
              label={t("verified")}
              checked={verified}
              onChange={setVerified}
            />
            <div className="flex flex-wrap gap-2">
              <Button disabled={!verified || pending || !person.email} onClick={() => change.mutate("issue")}>
                {t(sub ? "recover" : "enroll")}
              </Button>
              {person.enabled ? (
                <Button variant="outline" disabled={pending} onClick={() => setConfirmation("revoke")}>
                  {t("revoke")}
                </Button>
              ) : null}
            </div>
            {person.enabled && staff && !staff.linked ? (
              <div className="border-t pt-4">
                {person.privileged && !person.protectedEnrollment ? (
                  <p className="text-sm">{t("protectFirst")}</p>
                ) : (
                  <Button variant="secondary" disabled={pending} onClick={() => setConfirmation("link")}>
                    {t("link")}
                  </Button>
                )}
              </div>
            ) : null}
          </>
        )}
        {confirmation ? (
          <ConfirmDialog
            open
            onOpenChange={(open) => {
              if (!open) setConfirmation(undefined);
            }}
            title={confirmation === "link" ? t("link") : t("revokeTitle", { name: person.name })}
            description={
              confirmation === "link" && staff
                ? t("linkHelp", { id: staff.userId, email: staff.email, role: ROLE_LABELS[staff.role] })
                : t("revokeHelp")
            }
            confirmLabel={t(confirmation === "link" ? "linkConfirm" : "revoke")}
            destructive={confirmation === "revoke"}
            onConfirm={() =>
              confirmation === "link" ? link() : change.mutateAsync(confirmation).catch(() => undefined)
            }
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
