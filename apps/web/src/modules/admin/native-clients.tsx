import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Badge } from "@meldgrove/ui/badge";
import { Button } from "@meldgrove/ui/button";
import { Card, CardContent } from "@meldgrove/ui/card";
import { ConfirmDialog } from "@meldgrove/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@meldgrove/ui/dialog";
import { SecretInput } from "@meldgrove/ui/secret-input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@meldgrove/ui/table";
import {
  nativeClientInput,
  nativeScopes,
  type ClientInput,
  type ClientRegistration,
  type NativeDirectory,
} from "@iam/shared/api/native";
import { CheckboxField, TextField } from "@/components/form-fields";
import { Empty } from "@/components/lists";
import { useT } from "@/i18n";
import { api, errorMessage } from "@/lib/api";
import { errorAt, serverFieldErrors, validate, type FieldErrors } from "@/lib/form";
import { refresh } from "./api";
import { nativeText } from "./native-text";

type Issued = { id: string; secret: string };
const path = "/admin/native/clients";

export function NativeClients({ data }: { data: NativeDirectory }) {
  const t = useT(nativeText);
  const client = useQueryClient();
  const [editing, setEditing] = useState<ClientRegistration | "new">();
  const [disable, setDisable] = useState<ClientRegistration>();
  const [issued, setIssued] = useState<Issued>();
  const reload = () => refresh(client, [["native"], ["audit"]]);
  if (editing)
    return (
      <ClientForm
        data={data}
        registration={editing === "new" ? undefined : editing}
        close={() => setEditing(undefined)}
        save={(result) => {
          setIssued(result);
          setEditing(undefined);
          void reload();
        }}
      />
    );
  return (
    <Card>
      <CardContent className="grid gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm">
            {t("issuer")} <code>{data.issuer}</code>
          </span>
          <Button onClick={() => setEditing("new")}>{t("register")}</Button>
        </div>
        {!data.clients.length ? (
          <Empty>{t("noApps")}</Empty>
        ) : (
          <Table scrollLabel={t("apps")}>
            <TableHeader>
              <TableRow>
                <TableHead>{t("client")}</TableHead>
                <TableHead>{t("scopes")}</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.clients.map((item) => (
                <TableRow key={item.id}>
                  <TableCell>
                    {item.name}
                    <code className="text-muted-foreground block text-xs">{item.id}</code>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {item.scopes.map((scope) => (
                        <Badge key={scope} variant="outline">
                          {t(scope)}
                        </Badge>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell className="text-right">
                    {item.enabled ? (
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button size="sm" variant="outline" onClick={() => setEditing(item)}>
                          {t("edit")}
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => setDisable(item)}>
                          {t("disable")}
                        </Button>
                      </div>
                    ) : (
                      <Badge variant="secondary">{t("disabled")}</Badge>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {disable ? (
          <ConfirmDialog
            open
            destructive
            onOpenChange={(open) => {
              if (!open) setDisable(undefined);
            }}
            title={t("disableTitle", { name: disable.name })}
            description={t("disableHelp")}
            confirmLabel={t("disable")}
            onConfirm={async () => {
              try {
                await api.post(path + "/" + disable.id + "/disable");
                await reload();
              } catch (error) {
                toast.error(errorMessage(error));
                throw error;
              }
            }}
          />
        ) : null}
        {issued ? (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) setIssued(undefined);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t("secret")}</DialogTitle>
                <DialogDescription>{t("secretHelp")}</DialogDescription>
              </DialogHeader>
              <TextField
                id="native-client-id"
                label={t("clientId")}
                value={issued.id}
                readOnly
                onChange={() => undefined}
              />
              <SecretInput
                aria-label={t("secret")}
                value={issued.secret}
                readOnly
                copyable
                inputClassName="font-mono"
              />
              <Button onClick={() => setIssued(undefined)}>{t("done")}</Button>
            </DialogContent>
          </Dialog>
        ) : null}
      </CardContent>
    </Card>
  );
}

function ClientForm({
  data,
  registration,
  close,
  save,
}: {
  data: NativeDirectory;
  registration?: ClientRegistration;
  close: () => void;
  save: (result?: Issued) => void;
}) {
  const t = useT(nativeText);
  const [name, setName] = useState(registration?.name ?? "");
  const [redirect, setRedirect] = useState(registration?.redirectUri ?? "");
  const [logout, setLogout] = useState(registration?.logoutUri ?? "");
  const [backchannel, setBackchannel] = useState(registration?.backchannelUri ?? "");
  const [scopes, setScopes] = useState<ClientInput["scopes"]>(registration?.scopes ?? ["openid"]);
  const [selected, setSelected] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      registration?.rules.map((rule) => [rule.source + rule.id, rule.groups.join(", ")]) ?? [],
    ),
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [pending, setPending] = useState(false);
  const sources = [
    ...data.profiles.map((item) => ({ ...item, source: "profile" as const })),
    ...data.teams.map((item) => ({ ...item, source: "team" as const })),
  ];
  const shareGroups = scopes.includes("groups");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const body: ClientInput = {
      name,
      redirectUri: redirect,
      logoutUri: logout,
      backchannelUri: backchannel || null,
      scopes,
      rules: sources.flatMap(({ source, id }) => {
        const text = selected[source + id];
        return text === undefined
          ? []
          : [
              {
                source,
                id,
                groups: shareGroups
                  ? text
                      .split(",")
                      .map((label) => label.trim())
                      .filter(Boolean)
                  : [],
              },
            ];
      }),
    };
    const invalid = validate(nativeClientInput, body);
    if (invalid) {
      setErrors(invalid);
      return;
    }
    setPending(true);
    try {
      if (registration) {
        await api.put(path + "/" + registration.id, body);
        toast.success(t("saved"));
        save();
      } else save(await api.post<Issued>(path, body));
    } catch (error) {
      setErrors(serverFieldErrors(error));
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  };
  return (
    <Card>
      <CardContent>
        <form className="grid gap-6" onSubmit={(event) => void submit(event)}>
          <div className="grid gap-4">
            <h2 className="font-semibold">{t(registration ? "edit" : "register")}</h2>
            <TextField
              id="client-name"
              label={t("name")}
              value={name}
              onChange={setName}
              error={errors.name}
              required
              maxLength={120}
            />
            <p className="text-muted-foreground text-sm">{t("addressHelp")}</p>
            <TextField
              id="client-sign-in"
              label={t("redirectUri")}
              value={redirect}
              onChange={setRedirect}
              type="url"
              required
              readOnly={!!registration}
              error={errors.redirectUri}
            />
            <TextField
              id="client-logout"
              label={t("logoutUri")}
              value={logout}
              onChange={setLogout}
              type="url"
              required
              readOnly={!!registration}
              error={errors.logoutUri}
            />
            <TextField
              id="client-backchannel"
              label={t("backchannelUri")}
              value={backchannel}
              onChange={setBackchannel}
              type="url"
              readOnly={!!registration}
              error={errors.backchannelUri}
            />
          </div>
          <fieldset className="grid gap-3 border-t pt-4">
            <legend className="font-medium">{t("scopes")}</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {nativeScopes.map((scope) => (
                <CheckboxField
                  key={scope}
                  id={"native-" + scope}
                  label={t(scope)}
                  checked={scopes.includes(scope)}
                  disabled={scope === "openid"}
                  onChange={(value) =>
                    setScopes(value ? [...scopes, scope] : scopes.filter((item) => item !== scope))
                  }
                />
              ))}
            </div>
          </fieldset>
          <fieldset className="grid gap-3 border-t pt-4">
            <legend className="font-medium">{t("rules")}</legend>
            <p className="text-muted-foreground text-sm">
              {t("rulesHelp")} {shareGroups ? t("groupsHelp") : null}
            </p>
            {sources.length === 0 ? (
              <Empty>{t("noRules")}</Empty>
            ) : (
              sources.map((item) => {
                const key = item.source + item.id;
                const label = t(item.source === "profile" ? "profileName" : "teamName", { name: item.name });
                const groups = selected[key];
                return (
                  <div key={key} className="grid items-center gap-2 sm:grid-cols-2">
                    <CheckboxField
                      id={"source-" + key}
                      label={label}
                      checked={groups !== undefined}
                      onChange={(value) => {
                        const next = { ...selected };
                        if (value) next[key] = "";
                        else delete next[key];
                        setSelected(next);
                      }}
                    />
                    {groups !== undefined && shareGroups ? (
                      <TextField
                        id={"groups-" + key}
                        label={t("groupName", { name: item.name })}
                        value={groups}
                        onChange={(value) => setSelected({ ...selected, [key]: value })}
                      />
                    ) : null}
                  </div>
                );
              })
            )}
            {errorAt(errors, "rules") ? (
              <p role="alert" className="text-destructive text-sm">
                {errorAt(errors, "rules")}
              </p>
            ) : null}
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={pending || !sources.length}>
              {t(registration ? "save" : "register")}
            </Button>
            <Button type="button" variant="outline" onClick={close} disabled={pending}>
              {t("cancel")}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
