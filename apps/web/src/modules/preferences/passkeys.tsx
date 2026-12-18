import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@meldgrove/ui/button";
import { SecretInput } from "@meldgrove/ui/secret-input";
import { Section } from "@/components/detail";
import { useT } from "@/i18n";
import { api, errorMessage, verifyPasskey } from "@/lib/api";
import type { OwnPasskey } from "@iam/shared/api/access";
import { RegisteredPasskeys } from "./registered-passkeys";
import { messages } from "./messages";

export function Passkeys({ issuer }: { issuer: string }) {
  const t = useT(messages);
  const [code, setCode] = useState("");
  const keys = useQuery({
    queryKey: ["own-passkeys"],
    queryFn: () => api.get<OwnPasskey[]>("/me/passkeys"),
    staleTime: 0,
    gcTime: 0,
    refetchInterval: code ? 5000 : false,
  });
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(""), 300_000);
    return () => clearTimeout(timer);
  }, [code]);
  const add = useMutation({
    // Keep the one-time code out of the mutation cache.
    mutationFn: async () => {
      const result = await api.post<{ code: string }>("/me/passkeys");
      setCode(result.code);
    },
  });
  return (
    <Section title={t("passkeys")} description={t("spareDescription")}>
      {keys.isPending ? (
        <p role="status">{t("loading")}</p>
      ) : keys.isError ? (
        <p role="alert" className="text-sm">
          {t("unavailable")}{" "}
          <Button variant="link" size="sm" onClick={() => void keys.refetch()}>
            {t("retry")}
          </Button>
        </p>
      ) : (
        <RegisteredPasskeys items={keys.data} issuer={issuer} />
      )}
      <div className="flex flex-wrap items-center gap-2">
        {code ? (
          <div className="grid w-full gap-3 text-sm" role="status">
            <p>{t("useCode")}</p>
            <SecretInput aria-label={t("code")} value={code} readOnly copyable inputClassName="font-mono" />
            <a
              className="w-fit break-all underline"
              href={issuer + "/enroll"}
              target="_blank"
              rel="noreferrer"
            >
              {issuer}/enroll
            </a>
            <Button
              className="w-fit"
              variant="outline"
              size="sm"
              onClick={() => {
                setCode("");
                void keys.refetch();
              }}
            >
              {t("dismiss")}
            </Button>
          </div>
        ) : keys.data?.length === 10 ? (
          <p className="text-sm">{t("limit")}</p>
        ) : (
          <Button
            className="w-fit"
            variant="outline"
            size="sm"
            disabled={add.isPending}
            onClick={() => add.mutate()}
          >
            {t("addPasskey")}
          </Button>
        )}
        {!code && (
          <Button variant="outline" size="sm" onClick={verifyPasskey}>
            {t("verifyPasskey")}
          </Button>
        )}
      </div>
      <p className="text-muted-foreground text-sm">{t("recovery")}</p>
      {add.isError && (
        <p role="alert" className="text-destructive text-sm">
          {errorMessage(add.error)}
        </p>
      )}
    </Section>
  );
}
