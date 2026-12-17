import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@meldgrove/ui/button";
import { SecretInput } from "@meldgrove/ui/secret-input";
import { Section } from "@/components/detail";
import { useT } from "@/i18n";
import { api, errorMessage } from "@/lib/api";
import { messages } from "./messages";

export function Passkeys({ issuer }: { issuer: string }) {
  const t = useT(messages);
  const [code, setCode] = useState("");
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
      {code ? (
        <div className="grid gap-3 text-sm" role="status">
          <p>{t("useCode")}</p>
          <SecretInput aria-label={t("code")} value={code} readOnly copyable inputClassName="font-mono" />
          <a className="w-fit break-all underline" href={issuer + "/enroll"} target="_blank" rel="noreferrer">
            {issuer}/enroll
          </a>
          <Button className="w-fit" variant="outline" size="sm" onClick={() => setCode("")}>
            {t("dismiss")}
          </Button>
        </div>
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
      {add.isError && (
        <p role="alert" className="text-destructive text-sm">
          {errorMessage(add.error)}
        </p>
      )}
    </Section>
  );
}
