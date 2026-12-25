import { updateTransport } from "@/lib/update-transport";
import type { ReactNode } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@meldgrove/ui/card";
import { UpdatesProvider, UpdatesSettingsCard } from "@meldgrove/ui/updates";
import { useMe } from "@/hooks/use-me";
import { sessionEnded } from "@/lib/api";

/**
 * The update guide of the released version, which the Updates settings link
 * to: switching automatic updates on, and protecting the update service with
 * UPDATER_TOKEN.
 */
const UPDATES_GUIDE = "https://github.com/meldgrove/iam/blob/stable/docs/updates.md";

/**
 * The header button and settings share one poller. Bundled installations
 * use server maintenance and have no standalone updater to poll.
 */
export function AdminUpdates({ appName, children }: { appName: string; children: ReactNode }) {
  const me = useMe();
  if (me.role !== "superadmin" || me.bundledIssuer) return children;
  return (
    <UpdatesProvider
      appName={appName}
      // The systemd unit of a server set up as in docs/deployment.md (/srv/iam).
      project="iam"
      transport={updateTransport}
      guideUrl={UPDATES_GUIDE}
      // US English dates, as everywhere in the app.
      dateLocale="en-US"
      // An ended session (401, sign-in page): the app's sign-in handler, as for a 401 of any
      // API request. A lost superadmin role (403, 404) only stops the requests.
      onSignedOut={(reason) => {
        if (reason === "signed-out") sessionEnded();
      }}
    >
      {children}
    </UpdatesProvider>
  );
}

export function UpdateSettings() {
  const { bundledIssuer, version } = useMe();
  if (!bundledIssuer) return <UpdatesSettingsCard repairCommand="sudo ./meldgrove repair iam" />;
  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Updates
        </CardTitle>
        <CardDescription>
          IAM and bundled sign-in are updated together during server maintenance.
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm">
        Installed version <span className="font-medium">{version || "Development build"}</span>
      </CardContent>
    </Card>
  );
}
