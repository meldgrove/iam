import { useApplications } from "@/hooks/use-switcher";
import { useEffect } from "react";
import { Link, Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";
import { AppFrame, type FrameLink, type NavGroup, type SearchResult } from "@meldgrove/ui/app-frame";
import { Alert, AlertDescription } from "@meldgrove/ui/alert";
import { useThemePreference } from "@meldgrove/ui/theme";
import { UpdateButton } from "@meldgrove/ui/updates";
import { ROLE_LABELS } from "@iam/shared/labels";
import type { Paged, PersonRow } from "@iam/shared/api/iam";
import { useMe } from "@/hooks/use-me";
import { api } from "@/lib/api";
import { queryClient } from "@/lib/query";
import { breadcrumbsFor, navigationFor, PREFERENCES_PATH } from "@/app/navigation";
import { useRecordName } from "@/app/record-name";
import { AdminUpdates } from "@/modules/updates/updates";

/**
 * TanStack Router's link for the frame: every other prop goes on to the <a>.
 * Exact, so that the router marks only the page itself as current, not the
 * breadcrumb of its parent; the frame marks the sidebar item.
 */
const AppLink: FrameLink = ({ href, ...props }) => (
  <Link to={href} activeOptions={{ exact: true }} {...props} />
);

function Count({ value, alert }: { value: number; alert?: boolean }) {
  if (!value) return null;
  return (
    <span
      className={
        alert
          ? "bg-destructive text-destructive-foreground rounded-full px-1.5 text-xs tabular-nums"
          : "bg-muted text-muted-foreground rounded-full px-1.5 text-xs tabular-nums"
      }
    >
      {value}
    </span>
  );
}

/** People by name, email or username, for the frame's search. */
async function findPeople(query: string, signal: AbortSignal): Promise<SearchResult[]> {
  const page = await api.get<Paged<PersonRow>>("/people", { q: query }, signal);
  return page.items.slice(0, 8).map((person) => ({
    href: `/people/${person.id}`,
    title: person.name,
    kind: "Person",
  }));
}

/** The signed-in application frame: @meldgrove/ui's AppFrame with the navigation of IAM. */
export function AppLayout() {
  const me = useMe();
  const applications = useApplications();
  const router = useRouter();
  const { pathname, href } = useRouterState({ select: (state) => state.location });
  const record = useRecordName(pathname);
  const [theme, setTheme] = useThemePreference();
  const appName = me.organizationName || "Meldgrove IAM";
  useEffect(() => {
    document.title = appName;
  }, [appName]);

  const nav: NavGroup[] = navigationFor(me).map((group) => ({
    label: group.label,
    admin: group.admin,
    items: group.items.map((item) => ({
      label: item.label,
      href: item.to,
      shortcut: item.shortcut,
      badge:
        item.badge === "tasks" ? (
          <Count value={me.counts.openTasks} />
        ) : item.badge === "jobs" ? (
          <Count value={me.counts.failedJobs + me.counts.heldJobs} alert />
        ) : item.badge === "requests" ? (
          <Count value={me.counts.openRequests} />
        ) : undefined,
    })),
  }));
  const breadcrumbs = breadcrumbsFor(pathname, {
    items: nav.flatMap((group) => group.items),
    record,
    preferences: "My settings",
  });

  const signOut = async () => {
    const result = await api
      .post<{ redirect: string; idToken?: string; postLogout?: string }>("/auth/logout")
      .catch(() => ({ redirect: "/login" }));
    queryClient.clear();
    if ("idToken" in result && result.idToken && result.postLogout) {
      const form = document.createElement("form");
      form.method = "post";
      form.action = result.redirect;
      for (const [name, value] of Object.entries({
        id_token_hint: result.idToken,
        post_logout_redirect_uri: result.postLogout,
      })) {
        const field = document.createElement("input");
        Object.assign(field, { type: "hidden", name, value });
        form.append(field);
      }
      document.body.append(form);
      form.submit();
      return;
    }
    window.location.assign(result.redirect);
  };

  return (
    <AdminUpdates appName="Meldgrove IAM">
      <AppFrame
        applications={applications}
        app={{
          name: appName,
          icon: <ShieldCheck />,
          // The software under the organization's name; the frame shows no version.
          description: me.organizationName ? "Meldgrove IAM" : undefined,
        }}
        nav={nav}
        pathname={href}
        link={AppLink}
        navigate={(href) => {
          // Keep a query ("Show all results" opens /people?q=…): TanStack takes it apart.
          const url = new URL(href, window.location.origin);
          void router.navigate({ to: url.pathname, search: Object.fromEntries(url.searchParams) as never });
        }}
        user={{ name: me.name, email: me.email, detail: ROLE_LABELS[me.role] }}
        theme={theme}
        onThemeChange={setTheme}
        settingsHref={PREFERENCES_PATH}
        onSignOut={() => void signOut()}
        breadcrumbs={breadcrumbs}
        search={{ find: findPeople, allResultsHref: (query) => `/people?q=${encodeURIComponent(query)}` }}
        // The sign-in provider's account page is on the person's settings page, not here.
        headerEnd={me.updatesButton ? <UpdateButton /> : null}
      >
        {me.readOnly ? (
          <div className="mx-auto w-full max-w-7xl px-4 pt-4 md:px-6">
            <Alert>
              <AlertDescription>
                <span>
                  <strong>Read-only mode.</strong> The app reads connected apps but changes nothing in them
                  and sends no email. Workflows run as rehearsals: each job only checks what it would change.
                </span>
              </AlertDescription>
            </Alert>
          </div>
        ) : null}
        <Outlet />
      </AppFrame>
    </AdminUpdates>
  );
}
