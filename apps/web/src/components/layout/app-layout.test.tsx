import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage, stubApi } from "@/test-utils";
import { me } from "@/modules/people/fixtures";
import { AppLayout } from "./app-layout";

afterEach(() => vi.unstubAllGlobals());

const admin = {
  ...me("admin"),
  name: "Ada Admin",
  version: "0.3.0",
  accountUrl: "https://sso.example.invalid/realms/example/account/",
};

describe("app frame", () => {
  it("opens administration from the header and keeps its pages out of the main sidebar", async () => {
    stubApi({ "GET /me": { body: me("superadmin") } });
    renderPage(<AppLayout />);
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getByText("People")).toBeVisible();
    for (const name of ["Users and roles", "Connections", "API keys", "Audit log", "Settings"]) {
      expect(within(nav).queryByText(name)).toBeNull();
    }
    await userEvent.setup().click(screen.getByRole("link", { name: "Open the administration" }));
    expect(await screen.findByText("At /admin/users")).toBeVisible();
  });

  it("offers viewers no administration entry", async () => {
    stubApi({ "GET /me": { body: me("viewer") } });
    renderPage(<AppLayout />);
    await screen.findByRole("navigation", { name: "Main" });
    expect(screen.queryByRole("link", { name: "Open the administration" })).toBeNull();
  });

  it("shows no version and no account link in the frame", async () => {
    stubApi({ "GET /me": { body: admin } });
    renderPage(<AppLayout />);
    const home = await screen.findByRole("link", { name: /^Example/ });
    expect(home).toHaveTextContent("Meldgrove IAM");
    expect(home).not.toHaveTextContent("0.3.0");
    expect(screen.queryByText(/0\.3\.0/)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "My account" })).not.toBeInTheDocument();
  });

  it("offers Settings in the user menu", async () => {
    stubApi({ "GET /me": { body: admin } });
    const user = userEvent.setup();
    renderPage(<AppLayout />);
    await user.click(await screen.findByRole("button", { name: /^Ada Admin/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Settings" })).toBeVisible();
  });
});
