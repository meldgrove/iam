import { appIcons } from "@/app-icons";
import { useState } from "react";
import { createRoute, notFound, redirect } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { LogIn } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@meldgrove/ui/alert";
import { Button } from "@meldgrove/ui/button";
import { NativeSelect, NativeSelectOption } from "@meldgrove/ui/native-select";
import { Label } from "@meldgrove/ui/label";
import { SignInPage as SignInLayout } from "@meldgrove/ui/sign-in-page";
import { Spinner } from "@meldgrove/ui/spinner";
import { CheckboxField } from "@/components/form-fields";
import { authConfigQuery, DEFAULT_APP_NAME, useAuthConfig } from "@/lib/auth-config";
import { api, apiUrl, errorMessage } from "@/lib/api";
import { signingOut } from "@/lib/sign-out";
import { REPOSITORY_URL } from "@/lib/repository";
import { rootRoute } from "./root";

const TAGLINE = "People, access profiles, onboarding and offboarding across your connected apps.";

const searchSchema = z.object({
  auto: z.boolean().optional().catch(undefined),
  next: z.string().optional().catch(undefined),
  error: z.enum(["denied", "unavailable"]).optional().catch(undefined),
});

/** Only paths of this app, never another origin. */
export function safeNext(target: string | undefined): string {
  if (!target?.startsWith("/") || target.startsWith("//") || target.includes("\\")) return "/";
  const resolved = URL.parse(target, window.location.origin);
  if (
    !resolved ||
    resolved.origin !== window.location.origin ||
    resolved.pathname.startsWith("/login") ||
    resolved.pathname.startsWith("//")
  )
    return "/";
  return target;
}

/** Sends the browser away from a sign-in page when a session exists already. */
async function leaveWhenSignedIn(next: string | undefined) {
  // The public settings say whether a session came along: no 401 for people who are signed out.
  const response = await fetch(
    apiUrl("/auth-config", next === "/my-access" ? { personal: "1" } : undefined),
    {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    },
  ).catch(() => null);
  const config = response?.ok
    ? ((await response.json()) as { signedIn?: boolean; oidcEnabled?: boolean })
    : null;
  if (config?.signedIn) throw redirect({ href: safeNext(next), replace: true });
  return config?.oidcEnabled;
}

function BundledSignIn(props: { provider: string; next: string; login?: string }) {
  const [remember, setRemember] = useState(false);
  const forget = useMutation({ mutationFn: () => api.post("/auth/forget-account") });
  const choice = props.login ? "continue" : remember ? "remember" : "";
  // After forgetting, even a new opt-in must start with an empty username.
  const target = (next: string, account = choice) =>
    `/oidc/authenticate/?next=${encodeURIComponent(next)}&account=${account}${forget.isSuccess ? "&reauth=1" : ""}`;
  return (
    <form method="post" action={target(props.next)} className="flex flex-col gap-3">
      {props.login ? null : (
        <CheckboxField
          id="remember-account"
          label="Remember this account on this browser"
          hint="Only on a private device. Your username stays visible for 30 days after sign-in."
          checked={remember}
          onChange={setRemember}
        />
      )}
      <Button type="submit" className="h-auto min-h-9 whitespace-normal" disabled={forget.isPending}>
        <LogIn />
        <span className="min-w-0 wrap-anywhere">
          {props.login ? `Continue as ${props.login}` : `Sign in with ${props.provider}`}
        </span>
      </Button>
      {props.next !== "/my-access" ? (
        <Button type="submit" variant="outline" formAction={target("/my-access")} disabled={forget.isPending}>
          My access
        </Button>
      ) : null}
      {props.login ? (
        <>
          <Button
            type="submit"
            variant="outline"
            formAction={target(props.next, "other")}
            disabled={forget.isPending}
          >
            Use another account
          </Button>
          <Button type="button" variant="link" onClick={() => forget.mutate()} disabled={forget.isPending}>
            Forget this account
          </Button>
          {forget.isError ? <p role="alert">{errorMessage(forget.error)}</p> : null}
        </>
      ) : null}
    </form>
  );
}

function SignInPage() {
  const config = useAuthConfig();
  const search = signInRoute.useSearch();
  const [pending, setPending] = useState(false);
  const target = `/oidc/authenticate/?next=${encodeURIComponent(safeNext(search.next))}`;
  return (
    <SignInLayout
      app={{ name: DEFAULT_APP_NAME, icon: appIcons.iam }}
      tagline={TAGLINE}
      repositoryUrl={REPOSITORY_URL}
    >
      {search.error === "denied" ? (
        <Alert variant="destructive">
          <AlertTitle>No access</AlertTitle>
          <AlertDescription>
            Sign-in was refused. Ask an administrator to check the account mapping, active status and role.
          </AlertDescription>
        </Alert>
      ) : null}
      {search.error === "unavailable" ? (
        <Alert variant="destructive">
          <AlertTitle>Sign-in unavailable</AlertTitle>
          <AlertDescription>
            The sign-in provider cannot be reached right now. Try again in a minute. If this persists, check
            the provider and OIDC_ISSUER.
          </AlertDescription>
        </Alert>
      ) : null}
      {config && !config.oidcEnabled ? (
        <Alert>
          <AlertDescription>
            Sign-in is not set up. An operator must check the provider configuration and apply the reviewed
            staff mapping.
          </AlertDescription>
        </Alert>
      ) : config?.myAccess ? (
        <BundledSignIn
          provider={config.providerName}
          next={safeNext(search.next)}
          login={config.rememberedLogin}
        />
      ) : (
        <Button asChild disabled={pending}>
          {/* A full page load: the server redirects to the provider. */}
          <a href={target} onClick={() => setPending(true)}>
            {pending ? <Spinner /> : <LogIn />}
            {config ? `Sign in with ${config.providerName}` : "Sign in"}
          </a>
        </Button>
      )}
      {config?.devLogin ? (
        <p className="text-muted-foreground text-sm">
          <a className="underline underline-offset-4" href="/login/dev">
            Development sign-in
          </a>
        </p>
      ) : null}
    </SignInLayout>
  );
}

export const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: searchSchema,
  // With an error to show, the page stays, signed in or not (a refused switch of accounts).
  beforeLoad: async ({ search, preload }) => {
    if (search.error || preload) return;
    const enabled = await leaveWhenSignedIn(search.next);
    // Only check on the way to a protected page. Never retry a callback or sign-out.
    if (signingOut || !enabled || !search.next || !search.auto) return;
    const query = new URLSearchParams({ next: safeNext(search.next), silent: "1" });
    throw redirect({ href: "/oidc/authenticate/?" + query, reloadDocument: true, replace: true });
  },
  component: SignInPage,
});

function DevSignInPage() {
  const users = useQuery({
    queryKey: ["dev-users"],
    queryFn: () => api.get<{ email: string; role: string }[]>("/auth/dev-users"),
  });
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const chosen = email || users.data?.[0]?.email || "";
  const signIn = async () => {
    setError(null);
    try {
      await api.post("/auth/dev-login", { email: chosen });
      window.location.assign("/");
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };
  return (
    <SignInLayout
      app={{ name: DEFAULT_APP_NAME, icon: appIcons.iam }}
      tagline={TAGLINE}
      repositoryUrl={REPOSITORY_URL}
    >
      <Alert>
        <AlertDescription>Development only. Never enable DEV_LOGIN on a server.</AlertDescription>
      </Alert>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <div className="grid gap-2">
        <Label htmlFor="dev-email">App user</Label>
        <NativeSelect id="dev-email" value={chosen} onChange={(event) => setEmail(event.target.value)}>
          {(users.data ?? []).map((user) => (
            <NativeSelectOption key={user.email} value={user.email}>
              {user.email} ({user.role})
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <Button type="button" onClick={() => void signIn()} disabled={!chosen}>
        Sign in
      </Button>
    </SignInLayout>
  );
}

export const devSignInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login/dev",
  beforeLoad: async ({ context }) => {
    // Development only: elsewhere the page does not exist, as in the Django version.
    const config = await context.queryClient.ensureQueryData(authConfigQuery).catch(() => null);
    if (!config?.devLogin) throw notFound();
    await leaveWhenSignedIn(undefined);
  },
  component: DevSignInPage,
});

/** The Django version's page for a refused sign-in. */
export const deniedRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login/denied",
  beforeLoad: () => {
    throw redirect({ to: "/login", search: { error: "denied" } });
  },
});
