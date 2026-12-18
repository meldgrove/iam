import { Button } from "@meldgrove/ui/button";
import { Page, PageHeader } from "@meldgrove/ui/page";
import { AboutCard, AppearanceCard, KeyboardShortcutsCard } from "@meldgrove/ui/settings-cards";
import { useThemePreference } from "@meldgrove/ui/theme";
import { Section } from "@/components/detail";
import { useMe } from "@/hooks/use-me";
import { useT } from "@/i18n";
import { verifyPasskey } from "@/lib/api";
import { REPOSITORY_URL } from "@/lib/repository";
import { signOut } from "@/lib/sign-out";
import { BundledSecurity } from "./account-security";
import { messages } from "./messages";

export function PreferencesPage() {
  const t = useT(messages);
  const me = useMe();
  const [theme, setTheme] = useThemePreference();
  return (
    <Page className="max-w-3xl">
      <PageHeader
        title={t("title")}
        description={t("description")}
        actions={
          <Button size="sm" variant="outline" onClick={() => void signOut()}>
            {t("signOut")}
          </Button>
        }
      />
      {me.bundledIssuer ? (
        <BundledSecurity issuer={me.bundledIssuer} name={me.name} canConfigure={me.role === "superadmin"} />
      ) : (
        <Section title={t("security")} description={<span className="wrap-anywhere">{me.name}</span>}>
          {me.name !== me.email && <p className="text-sm font-medium wrap-anywhere">{me.email}</p>}
          <p className="text-muted-foreground text-sm">
            {t(
              me.nativeSignIn
                ? "nativeDescription"
                : me.accountUrl
                  ? "accountDescription"
                  : "externalDescription",
            )}
          </p>
          {me.accountUrl && (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" asChild>
                <a href={me.accountUrl}>{t(me.nativeSignIn ? "editAccount" : "manageAccount")}</a>
              </Button>
              {me.nativeSignIn && (
                <Button variant="outline" size="sm" onClick={verifyPasskey}>
                  {t("verifyPasskey")}
                </Button>
              )}
            </div>
          )}
        </Section>
      )}
      <AppearanceCard value={theme} onChange={setTheme} />
      <KeyboardShortcutsCard />
      <AboutCard appName="Meldgrove IAM" repositoryUrl={REPOSITORY_URL} />
    </Page>
  );
}
