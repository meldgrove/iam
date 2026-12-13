import { createRoute, useParams, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireRole } from "@/routes/app";
import { ConnectionsPage } from "./connections-page";
import { ChooseAdapterPage } from "./choose-adapter-page";
import { ConnectionFormPage } from "./connection-form-page";
import { ConnectionPage } from "./connection-page";
import { UsersPage } from "./users-page";
import { UserFormPage } from "./user-form-page";
import { SettingsPage } from "./settings-page";
import { NativePage } from "./native-page";
import { ApiKeysPage } from "./api-keys-page";

/** A route parameter of the current page. */
function useParam(name: "connectionId" | "userId" | "adapter"): string {
  const params: Record<string, string | undefined> = useParams({ strict: false });
  return params[name] ?? "";
}

const admin = { getParentRoute: () => appRoute, beforeLoad: requireRole("admin") } as const;

const superadmin = { getParentRoute: () => appRoute, beforeLoad: requireRole("superadmin") } as const;

const connectionsRoute = createRoute({
  ...superadmin,
  path: "/admin/connections",
  component: ConnectionsPage,
});
const chooseAdapterRoute = createRoute({
  ...superadmin,
  path: "/admin/connections/new",
  component: ChooseAdapterPage,
});
const connectionNewRoute = createRoute({
  ...superadmin,
  path: "/admin/connections/new/$adapter",
  component: function ConnectionNewRoute() {
    const adapter = useParam("adapter");
    return <ConnectionFormPage key={adapter} adapter={adapter} />;
  },
});
const connectionRoute = createRoute({
  ...superadmin,
  path: "/admin/connections/$connectionId",
  component: function ConnectionRoute() {
    const id = Number(useParam("connectionId"));
    return <ConnectionPage key={id} id={id} />;
  },
});
const connectionEditRoute = createRoute({
  ...superadmin,
  path: "/admin/connections/$connectionId/edit",
  component: function ConnectionEditRoute() {
    const id = Number(useParam("connectionId"));
    return <ConnectionFormPage key={id} id={id} />;
  },
});

const usersRoute = createRoute({ ...admin, path: "/admin/users", component: UsersPage });
const userNewRoute = createRoute({ ...admin, path: "/admin/users/new", component: () => <UserFormPage /> });
const userRoute = createRoute({
  ...admin,
  path: "/admin/users/$userId",
  component: function UserRoute() {
    const id = Number(useParam("userId"));
    return <UserFormPage key={id} id={id} />;
  },
});

const settingsRoute = createRoute({ ...admin, path: "/admin/settings", component: SettingsPage });
const apiKeysRoute = createRoute({ ...superadmin, path: "/admin/api-keys", component: ApiKeysPage });

/** Admins manage users and lifecycle rules. Superadmins also manage connections and API keys. */
export const routes: AnyRoute[] = [
  connectionsRoute,
  chooseAdapterRoute,
  connectionNewRoute,
  connectionRoute,
  connectionEditRoute,
  usersRoute,
  userNewRoute,
  userRoute,
  apiKeysRoute,
  createRoute({ ...admin, path: "/admin/native", component: NativePage }),
  settingsRoute,
];
