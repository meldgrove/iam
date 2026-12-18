import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { Button } from "@meldgrove/ui/button";
import { Input } from "@meldgrove/ui/input";
import type { OwnPasskey } from "@iam/shared/api/access";
import { INTL_LOCALE, useLocale, useT } from "@/i18n";
import { api, errorMessage } from "@/lib/api";
import { messages } from "./messages";

// WebAuthn must run at the login origin. Only this frame can answer this
// request. Keep the options and assertion out of URLs and the query cache.
function verify(issuer: string, options: unknown, signal: AbortSignal) {
  return new Promise<unknown>((resolve) => {
    const frame = document.createElement("iframe");
    frame.src = issuer + "/enroll/verify";
    frame.allow = "publickey-credentials-get";
    frame.hidden = true;
    const finish = (assertion?: unknown) => {
      window.removeEventListener("message", receive);
      signal.removeEventListener("abort", cancel);
      clearTimeout(timer);
      frame.remove();
      resolve(assertion);
    };
    const cancel = () => finish();
    const receive = (event: MessageEvent) => {
      if (
        event.origin === issuer &&
        event.source === frame.contentWindow &&
        event.data?.type === "removal-proof"
      )
        finish(event.data.assertion);
    };
    const timer = setTimeout(cancel, 120000);
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel);
    window.addEventListener("message", receive);
    frame.onload = () => frame.contentWindow?.postMessage({ type: "verify-removal", options }, issuer);
    document.body.append(frame);
  });
}

function PasskeyRow({ item, issuer }: { item: OwnPasskey; issuer: string }) {
  const t = useT(messages);
  const locale = useLocale();
  const [edit, setEdit] = useState<"rename" | "remove" | null>(null);
  const [label, setLabel] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const { key, createdAt } = item;
  const short = key.slice(0, 6);
  const title = item.label || "Passkey · " + short;
  const change = useMutation({
    mutationFn: async (action: "rename" | "remove") => {
      const path = "/me/passkeys/manage";
      if (action === "rename") {
        await api.post(path, { action, key, label: label.trim() });
        return;
      }
      const pending = new AbortController();
      controller.current = pending;
      const options = await api.post(path, { action: "challenge", key });
      const assertion = await verify(issuer, options, pending.signal);
      if (!assertion || pending.signal.aborted) throw new Error(t("interrupted"));
      await api.post(path, { action, key, assertion });
    },
    onSuccess: () => setEdit(null),
  });
  const close = () => {
    setEdit(null);
    change.reset();
  };
  return (
    <li className="grid gap-3 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <KeyRound className="text-muted-foreground size-4" aria-hidden />
        <div className="mr-auto min-w-0 text-sm wrap-anywhere">
          <p className="font-medium">{title}</p>
          <p className="text-muted-foreground text-xs">
            {item.label && short + " · "}
            {createdAt ? (
              <time dateTime={createdAt}>
                {t("added", {
                  date: new Date(createdAt).toLocaleString(INTL_LOCALE[locale], {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </time>
            ) : (
              t("olderKey")
            )}
          </p>
        </div>
        {!edit && (
          <div className="flex gap-1">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setLabel(item.label ?? "");
                setEdit("rename");
              }}
            >
              {t("rename")}
            </Button>
            {item.canRemove && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                onClick={() => setEdit("remove")}
              >
                {t("remove")}
              </Button>
            )}
          </div>
        )}
      </div>
      {edit && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!change.isPending) change.mutate(edit);
          }}
        >
          {edit === "rename" ? (
            <Input
              autoFocus
              required
              aria-label={t("keyName")}
              placeholder={t("keyPlaceholder")}
              className="min-w-40 flex-1"
              maxLength={80}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
          ) : (
            <p className="w-full text-sm">{t("confirmRemoval", { name: title })}</p>
          )}
          <Button
            type="submit"
            variant={edit === "remove" ? "destructive" : "default"}
            size="sm"
            disabled={change.isPending || (edit === "rename" ? !label.trim() : !item.canRemove)}
          >
            {t(edit === "rename" ? "save" : "verifyRemove")}
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={change.isPending} onClick={close}>
            {t("cancel")}
          </Button>
          {change.isError && (
            <p role="alert" className="text-destructive w-full text-sm">
              {errorMessage(change.error)}
            </p>
          )}
        </form>
      )}
    </li>
  );
}

export function RegisteredPasskeys({ items, issuer }: { items: OwnPasskey[]; issuer: string }) {
  const t = useT(messages);
  return (
    <>
      <ul className="divide-y">
        {items.map((item) => (
          <PasskeyRow item={item} key={item.key} issuer={issuer} />
        ))}
      </ul>
      {items.some((item) => !item.canRemove) && (
        <p className="text-muted-foreground text-sm">
          {t(items.length === 1 ? "lastKey" : items.length === 10 ? "contactAdmin" : "needSpare")}
        </p>
      )}
    </>
  );
}
