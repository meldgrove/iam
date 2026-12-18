import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@meldgrove/ui/button";
import { Card, CardContent } from "@meldgrove/ui/card";
import { SecretInput } from "@meldgrove/ui/secret-input";
import { Input } from "@meldgrove/ui/input";
import { ROLE_LABELS } from "@iam/shared/labels";
import type { UserRow } from "@iam/shared/api/iam";
import { ToneBadge } from "@/components/status";
import { api, errorMessage, verifyPasskey } from "@/lib/api";
import { useMe } from "@/hooks/use-me";

type Assignment = {
  app: string | null;
  managed?: boolean;
  onboarding: boolean;
  groups: string[] | null;
  subject: string | null;
  login: string | null;
  pending: boolean | null;
  recovery: string | null;
  recoveryRequired?: boolean;
};
type Decision =
  | { action: "iam"; allow: boolean; role: UserRow["role"] }
  | { action: "cancel"; revision: string }
  | { action: "enroll" | "recover" | "confirm" }
  | { action: "access"; app: string; groups: string[] | null };

export function BundledAccess({ user, issuer }: { user: UserRow; issuer: string }) {
  const me = useMe();
  const path = "/admin/bundled/" + user.id;
  const state = useQuery({ queryKey: ["bundled", user.id], queryFn: () => api.get<Assignment[]>(path) });
  const [code, setCode] = useState("");
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(""), 300000);
    return () => clearTimeout(timer);
  }, [code]);
  const decide = useMutation({
    // Returns nothing: the mutation would keep an enrollment code after it is dismissed.
    mutationFn: async (input: Decision) => {
      const result = await api.post<{ code?: string }>(path, input);
      setCode(result.code ?? "");
      if (!result.code)
        toast.success(
          input.action === "cancel"
            ? "Recovery cancelled. The account stays disabled."
            : input.action === "confirm"
              ? "Passkey confirmed. Review app access."
              : "App access updated.",
        );
    },
    onError: (error) => {
      toast.error(errorMessage(error));
    },
  });
  const busy = decide.isPending;
  function act(input: Decision) {
    if (busy) return;
    if (
      input.action === "recover" &&
      !window.confirm(
        "Remove all previous passkeys for " +
          user.email +
          "? Confirm identity independently before continuing.",
      )
    )
      return;
    if (
      input.action === "cancel" &&
      !window.confirm("Cancel recovery for " + user.email + "? The account will stay disabled.")
    )
      return;
    setCode("");
    decide.mutate(input);
  }
  const account = state.data?.[0];
  const apps = state.data?.filter((row): row is Assignment & { app: string } => row.app !== null) ?? [];
  return (
    <Card className="mt-6">
      <CardContent className="@container grid gap-4">
        <h2 className="font-semibold">Passkey and app access</h2>
        {!account ? (
          <p>{state.isError ? "Could not load sign-in settings." : "Loading sign-in settings…"}</p>
        ) : (
          <>
            {account.login && (
              <p className="break-all text-sm">
                Sign-in name <strong>{account.login}</strong>
                <br />
                Subject <code>{account.subject}</code>
              </p>
            )}
            <p className="text-muted-foreground text-sm">
              Verify your passkey within five minutes of a change. Only another superadmin can issue a first
              or recovery code. Users can add spare passkeys in My settings or My access. To recover a lost
              key, turn off access above and save first.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={verifyPasskey}>
                Verify my passkey
              </Button>
              {user.id !== me.id &&
                (account.pending ? (
                  <Button variant="outline" onClick={() => void state.refetch()}>
                    Check withdrawal
                  </Button>
                ) : user.isActive ? (
                  account.onboarding && (
                    <Button disabled={busy} onClick={() => act({ action: "enroll" })}>
                      {account.subject
                        ? "Reissue code for unfinished enrollment"
                        : "Issue first enrollment code"}
                    </Button>
                  )
                ) : (
                  account.subject && (
                    <>
                      <Button
                        disabled={busy}
                        variant="destructive"
                        onClick={() => act({ action: "recover" })}
                      >
                        Replace lost passkeys
                      </Button>
                      <Button disabled={busy} onClick={() => act({ action: "confirm" })}>
                        Confirm replacement
                      </Button>
                      {account.recovery && (
                        <>
                          <Button
                            disabled={busy}
                            variant="outline"
                            onClick={() => {
                              if (account.recovery) act({ action: "cancel", revision: account.recovery });
                            }}
                          >
                            Cancel recovery
                          </Button>
                        </>
                      )}
                    </>
                  )
                ))}
            </div>
            {code && (
              <div className="grid gap-2" role="status">
                <p>
                  Share this code privately with {user.email}. It works once for five minutes at{" "}
                  <strong>{issuer}/enroll</strong>.
                </p>
                <SecretInput
                  aria-label="Enrollment code"
                  value={code}
                  readOnly
                  copyable
                  inputClassName="font-mono"
                />
                <Button variant="outline" onClick={() => setCode("")}>
                  Dismiss code
                </Button>
              </div>
            )}
            {account.subject && (user.isActive || user.iamAccess) && (
              <>
                <h3 className="font-medium">IAM access</h3>
                <p className="text-muted-foreground text-sm">
                  {!user.isActive
                    ? "Recovery will restore access as " + ROLE_LABELS[user.role] + " unless withdrawn."
                    : user.iamAccess
                      ? "Approved as " + ROLE_LABELS[user.role] + "."
                      : "No access to IAM."}{" "}
                  Even viewers can read people, workflows and identity requests. Other apps have separate
                  approvals.
                </p>
                {user.id !== me.id && (
                  <Button
                    className="w-fit"
                    variant="outline"
                    disabled={busy}
                    onClick={() => act({ action: "iam", allow: !user.iamAccess, role: user.role })}
                  >
                    {user.iamAccess ? "Withdraw IAM access" : "Approve IAM as " + ROLE_LABELS[user.role]}
                  </Button>
                )}
              </>
            )}
            {user.isActive && account.subject && apps.length > 0 && (
              <>
                <h3 className="font-medium">App approvals</h3>
                <p className="text-muted-foreground text-sm">
                  Enter group names separated by commas. Each app also checks its own role assignments. Saving
                  replaces any previous approval and ends access under it.
                </p>
                {apps.some((row) => row.app === "hub") && (
                  <p className="text-muted-foreground text-sm">
                    For Hub, approve access here. Assign roles and teams in Hub after the first sign-in
                    attempt.
                  </p>
                )}
                {apps.some((row) => row.app === "crm") && (
                  <p className="text-muted-foreground text-sm">
                    With the guided CRM setup, use crm-viewers, crm-staff or crm-managers for ordinary access.
                    Assign administrators in CRM.
                  </p>
                )}
                {apps.map(({ app, groups, managed }) =>
                  managed ? (
                    <div key={app} className="flex items-center justify-between gap-2 text-sm">
                      <span>{app} · Managed by access groups</span>
                      {account.recoveryRequired && !groups ? (
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() => act({ action: "access", app, groups: [] })}
                        >
                          Resume rules after recovery
                        </Button>
                      ) : null}
                    </div>
                  ) : (
                    <form
                      key={app + JSON.stringify(groups)}
                      className="grid items-center gap-2 @xl:grid-cols-[12rem_1fr_auto_auto]"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const names = String(new FormData(event.currentTarget).get("groups") ?? "")
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean);
                        act({ action: "access", app, groups: names });
                      }}
                    >
                      <div className="flex items-center gap-2">
                        <label htmlFor={"groups-" + app} className="font-medium capitalize @xl:w-20">
                          {app === "crm" ? "CRM" : app}
                        </label>
                        <ToneBadge tone={groups ? "ok" : "neutral"}>
                          {groups && <Check aria-hidden="true" />}
                          <span id={"approval-" + app}>{groups ? "Approved" : "Not approved"}</span>
                        </ToneBadge>
                      </div>
                      <Input
                        id={"groups-" + app}
                        name="groups"
                        defaultValue={groups?.join(", ")}
                        aria-label={app + " groups"}
                        aria-describedby={"approval-" + app}
                        placeholder={app === "crm" ? "e.g. crm-staff" : "Groups (optional)"}
                      />
                      <Button type="submit" disabled={busy} variant="outline">
                        {groups ? "Save groups" : "Approve"}
                      </Button>
                      {groups && (
                        <Button
                          type="button"
                          disabled={busy}
                          variant="outline"
                          onClick={() => act({ action: "access", app, groups: null })}
                        >
                          Withdraw
                        </Button>
                      )}
                    </form>
                  ),
                )}
              </>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
