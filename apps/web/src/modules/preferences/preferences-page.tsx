import { Button } from "@meldgrove/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@meldgrove/ui/card";
import { Page, PageHeader } from "@meldgrove/ui/page";
import { AboutCard, AppearanceCard, KeyboardShortcutsCard } from "@meldgrove/ui/settings-cards";
import { useThemePreference } from "@meldgrove/ui/theme";
import { useSuspenseQuery } from "@tanstack/react-query";
import { meQuery } from "@/hooks/use-me";
import { useT } from "@/i18n";
import { REPOSITORY_URL } from "@/lib/repository";
import { messages } from "./messages";

function AccountCard({ url, native }: { url: string; native: boolean }) {
  const t = useT(messages);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("account")}</CardTitle>
        <CardDescription>{t(native ? "nativeDescription" : "accountDescription")}</CardDescription>
      </CardHeader>
      <CardFooter>
        <Button variant="outline" size="sm" asChild>
          <a href={url} {...(native && { target: "_blank", rel: "noopener noreferrer" })}>
            {t(native ? "editAccount" : "manageAccount")}
          </a>
        </Button>
      </CardFooter>
    </Card>
  );
}

/** The person's own settings (Settings in the user menu): account, appearance, single-letter shortcuts (WCAG 2.1.4), about. */
export function PreferencesPage() {
  const t = useT(messages);
  // The account tab can change the name in the sidebar while this page stays open.
  const { data: me } = useSuspenseQuery({ ...meQuery, refetchOnWindowFocus: "always" });
  const [theme, setTheme] = useThemePreference();
  return (
    <Page className="max-w-3xl">
      <PageHeader title={t("title")} description={t("description")} />
      {me.accountUrl ? <AccountCard url={me.accountUrl} native={!!me.nativeSignIn} /> : null}
      <AppearanceCard value={theme} onChange={setTheme} />
      <KeyboardShortcutsCard />
      {/* The software's name, also when an installation renames the app. */}
      <AboutCard appName="Meldgrove IAM" repositoryUrl={REPOSITORY_URL} />
    </Page>
  );
}
