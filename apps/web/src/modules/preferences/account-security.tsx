import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Mail, Monitor } from "lucide-react";
import { Button } from "@meldgrove/ui/button";
import { Label } from "@meldgrove/ui/label";
import { SecretInput } from "@meldgrove/ui/secret-input";
import type { AccountSecurity } from "@iam/shared/api/access";
import { Section } from "@/components/detail";
import { ToneBadge } from "@/components/status";
import { INTL_LOCALE, useLocale, useT } from "@/i18n";
import { api, errorMessage } from "@/lib/api";
import { Passkeys } from "./passkeys";
import { messages } from "./messages";

function VerificationForm({ canSend }: { canSend: boolean }) {
  const t = useT(messages);
  const [entering, setEntering] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const change = useMutation({
    // Keep the code out of mutation variables, results and the query cache.
    mutationFn: async (action: "send" | "verify") => {
      if (action === "send") {
        await api.post("/me/email/send");
      } else {
        const code = input.current!.value.trim();
        input.current!.value = "";
        await api.post("/me/email/verify", { code });
      }
    },
    onSuccess: (_, action) => {
      if (action === "send") {
        setEntering(true);
        if (input.current) input.current.value = "";
      }
    },
    onSettled: () => input.current?.focus(),
  });
  const busy = change.isPending;
  return (
    <>
      {entering && (
        <form
          className="grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) change.mutate("verify");
          }}
        >
          {change.isSuccess && change.variables === "send" && <p role="status">{t("sent")}</p>}
          <Label htmlFor="email-code">{t("emailCode")}</Label>
          <div className="flex flex-wrap items-center gap-2">
            <SecretInput
              id="email-code"
              ref={input}
              required
              autoFocus
              autoComplete="one-time-code"
              maxLength={128}
              className="min-w-36 flex-1"
              inputClassName="font-mono"
              readOnly={busy}
            />
            <Button size="sm" type="submit" disabled={busy}>
              {t("verifyEmail")}
            </Button>
          </div>
        </form>
      )}
      <div className="flex flex-wrap gap-2">
        {canSend && (
          <Button
            size="sm"
            variant={entering ? "outline" : "default"}
            disabled={busy}
            onClick={() => change.mutate("send")}
          >
            {t(busy && change.variables === "send" ? "sending" : entering ? "resend" : "send")}
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => {
            change.reset();
            setEntering(!entering);
          }}
        >
          {t(entering ? "cancel" : "haveCode")}
        </Button>
      </div>
      {change.isError && (
        <p className="text-destructive" role="alert">
          {errorMessage(change.error)}
        </p>
      )}
    </>
  );
}

function AccountEmail({ account, canConfigure }: { account: AccountSecurity; canConfigure: boolean }) {
  const t = useT(messages);
  const { email, login, verified, delivery } = account;
  return (
    <div className="grid gap-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Mail className="text-muted-foreground size-4" aria-hidden />
        <span className="font-medium wrap-anywhere">{email}</span>
        <span role="status">
          <ToneBadge tone={verified ? "ok" : "warn"}>{t(verified ? "verified" : "unverified")}</ToneBadge>
        </span>
      </div>
      {login !== email && <p className="text-muted-foreground wrap-anywhere">{t("username", { login })}</p>}
      {!verified && delivery === "readOnly" && <p className="text-muted-foreground">{t("readOnly")}</p>}
      {!verified &&
        delivery === "unconfigured" &&
        (canConfigure ? (
          <Link className="w-fit underline" to="/admin/connections">
            {t("setup")}
          </Link>
        ) : (
          <p className="text-muted-foreground">{t("noMail")}</p>
        ))}
      {!verified && delivery !== "readOnly" && (
        <VerificationForm key={email} canSend={delivery === "available"} />
      )}
    </div>
  );
}

function BrowserPreference({ account }: { account: AccountSecurity }) {
  const t = useT(messages);
  const locale = useLocale();
  const { remembered, authenticatedAt } = account;
  const change = useMutation({
    mutationFn: () => api.post("/me/browser", { remember: !remembered }),
  });
  return (
    <div className="flex flex-wrap items-center gap-3 border-t pt-4 text-sm">
      <Monitor className="text-muted-foreground size-4" aria-hidden />
      <div className="min-w-44 flex-1">
        <p className="font-medium">
          {t("browser")}{" "}
          <time dateTime={authenticatedAt} className="text-muted-foreground text-xs font-normal">
            {t("signedIn", {
              date: new Date(authenticatedAt).toLocaleString(INTL_LOCALE[locale], {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })}
          </time>
        </p>
        <p className="text-muted-foreground">{t(remembered ? "remembered" : "rememberHint")}</p>
      </div>
      <Button size="sm" variant="outline" disabled={change.isPending} onClick={() => change.mutate()}>
        {t(remembered ? "forget" : "remember")}
      </Button>
      {change.isError && (
        <p role="alert" className="text-destructive w-full">
          {errorMessage(change.error)}
        </p>
      )}
    </div>
  );
}

/** The same controls for staff and people who only sign in to connected apps. */
export function BundledSecurity({
  issuer,
  name,
  canConfigure = false,
}: {
  issuer: string;
  name?: string;
  canConfigure?: boolean;
}) {
  const t = useT(messages);
  const security = useQuery({
    queryKey: ["account-security"],
    queryFn: () => api.get<AccountSecurity>("/me/security"),
    gcTime: 0,
    staleTime: 0,
  });
  return (
    <>
      <Section
        title={t("security")}
        description={
          name && name !== security.data?.email ? <span className="wrap-anywhere">{name}</span> : undefined
        }
      >
        {security.isPending ? (
          <p role="status" className="text-sm">
            {t("checking")}
          </p>
        ) : security.isError ? (
          <p role="alert" className="text-sm">
            {t("checkFailed")}{" "}
            <Button size="sm" variant="link" onClick={() => void security.refetch()}>
              {t("retry")}
            </Button>
          </p>
        ) : (
          <>
            <AccountEmail account={security.data} canConfigure={canConfigure} />
            <BrowserPreference account={security.data} />
          </>
        )}
      </Section>
      <Passkeys issuer={issuer} />
    </>
  );
}
